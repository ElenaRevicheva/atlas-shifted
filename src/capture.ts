/**
 * capture.ts — Atlas AIPA, DAY 0. The only irreplaceable step.
 *
 * The dumbest thing that works: for each seed vertical, fetch the public Meta Ad
 * Library, extract every ad we can, and APPEND each as one line to an
 * append-only JSONL log with the full payload we observed. Classifier, scoring,
 * and UI all rebuild from this log later — we can re-derive features forever, but
 * we can NEVER re-fetch a day we didn't capture. So the time-series starts tonight.
 *
 * Principles (from the roadmap, non-negotiable):
 *   - Over-capture: store everything observed, slice features later.
 *   - Idempotent: dedup key = advertiser_ref + ad_ref + snapshot_date, so a
 *     double-run or restart can't double-count entrants (= fake velocity, the
 *     HubSpot duplicate-loop failure class).
 *   - Panama time (UTC-5, no DST) is THE snapshot day-boundary. One constant.
 *   - Capture must not depend on a single LLM provider — Groq→OpenAI failover,
 *     Claude skipped once its credit breaker trips.
 *
 * Run:  node dist/capture.js            (all seed + tracked verticals)
 *       node dist/capture.js solar      (one vertical id)
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, appendFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasBrightData, config } from './config.js';
import { bdAdLibraryDiscover, bdMetaAdLibraryFetch, bdSerpAds, htmlToText, bdGoogleTransparency, hasBrightDataBrowser } from './brightdata.js';
import { metaApiSearchAds } from './meta-api.js';
import { llmJson } from './llm.js';
import {
  getCaptureTargets,
  knownVerticalIds,
  orderVerticals,
  registerTrackedVertical,
  syncTrackedOrphansFromJsonl,
  verticalSlug,
  type VerticalDef,
} from './verticals.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', 'data');
const JSONL = join(DATA_DIR, 'captures.jsonl');

/**
 * Seed verticals live in verticals.ts (also user-tracked + jsonl backfill for daily cron).
 */

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const META_LIBRARY = (q: string) =>
  `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&media_type=all&q=${encodeURIComponent(
    q,
  )}&search_type=keyword_unordered`;

// Google Ads Transparency Center — public, DSA/transparency-mandated. Best-effort
// (JS-heavy, advertiser-centric), so we attempt one query per vertical and never
// let a thin Google result block the Meta spine.
// Google signal = live SEARCH ads via the SERP API (the Transparency Center is a
// JS SPA that yields nothing to a static scrape). The search URL is the evidence link.
const GOOGLE_SEARCH = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;

/** Panama (UTC-5, no DST) calendar date — the snapshot day-boundary. */
function panamaDate(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Panama',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
}

function adRef(advertiser: string, copy: string): string {
  return createHash('sha1').update(`${norm(advertiser)}::${copy.slice(0, 120).toLowerCase().trim()}`).digest('hex').slice(0, 16);
}

interface RawAd {
  advertiser: string | null;
  copy: string;
  landingUrl: string | null;
  activitySignal: string | null;
  startedRunning: string | null;
}

interface CaptureRecord {
  snapshot_date: string;
  captured_at: string;
  vertical: string;
  platform: 'meta' | 'google';
  query: string;
  advertiser_ref: string;
  advertiser_name: string;
  ad_ref: string;
  ad_text: string;
  landing_url: string | null;
  activity_signal: string | null;
  started_running: string | null;
  source_url: string;
}

/** Extract as many ads as possible from a scraped ad-library page (over-capture). */
async function extractAds(rawHtml: string, vertical: string, sourceName: string): Promise<RawAd[]> {
  const text = htmlToText(rawHtml, 30_000);
  const { value } = await llmJson<RawAd[]>(
    `Extract EVERY distinct advertisement you can find in this scraped ${sourceName} page for the vertical "${vertical}".
Return up to 40 ads. For each, a JSON object:
- advertiser: brand/page name running it (null if not visible)
- copy: the ad's primary text / headline / caption (the persuasive words)
- landingUrl: destination URL if present (else null)
- activitySignal: any "Active" / impressions / library-id text (else null)
- startedRunning: any "Started running on <date>" text (else null)

Return ONLY a JSON array. Skip nav, cookie banners, filters, and UI chrome. If none found, return [].

PAGE TEXT:
---
${text}
---`,
    { fallback: [], maxTokens: 6000 },
  );
  return Array.isArray(value) ? value : [];
}

/** Fetch Meta Ad Library HTML with retries + pause between attempts. */
async function fetchMetaHtml(verticalId: string, query: string, url: string): Promise<string | null> {
  const retries = config.metaFetchRetries;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const html = await bdMetaAdLibraryFetch(url);
    if (html && html.length > 800) return html;
    console.warn(`  [${verticalId}] meta "${query}" attempt ${attempt}/${retries} — no usable HTML`);
    if (attempt < retries) await sleep(config.metaFetchPauseMs);
  }
  return null;
}

/** Load dedup keys already present for a given snapshot_date (idempotency). */
function existingKeysForDate(snapshotDate: string): Set<string> {
  const keys = new Set<string>();
  if (!existsSync(JSONL)) return keys;
  const lines = readFileSync(JSONL, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as CaptureRecord;
      if (r.snapshot_date === snapshotDate) keys.add(`${r.advertiser_ref}::${r.ad_ref}::${r.snapshot_date}`);
    } catch {
      /* skip malformed line — never let one bad line stop capture */
    }
  }
  return keys;
}

async function captureVertical(
  v: { id: string; queries: string[] },
  snapshotDate: string,
  seenKeys: Set<string>,
): Promise<{ found: number; written: number; dupes: number }> {
  let found = 0;
  let written = 0;
  let dupes = 0;
  const capturedAt = new Date().toISOString();
  const metaLinks: string[] = []; // where this lane's Meta ads send people: the advertisers looked up on Google below

  // Sources: Meta spine (all queries) + Google Ads Transparency (best-effort, first
  // query only so a slow/thin Google scrape never blocks the Meta capture).
  const sources: Array<{ platform: 'meta' | 'google'; name: string; query: string; url: string }> = [
    ...v.queries.map((q) => ({ platform: 'meta' as const, name: 'Meta Ad Library', query: q, url: META_LIBRARY(q) })),
    // Comparison-intent query surfaces Google's paid block far more reliably than
    // the bare keyword (empirically: "compare auto insurance" returns ads, "auto
    // insurance" often returns none). Still best-effort — Google's ad block is auction-timed.
    ...(v.queries[0] ? [{ platform: 'google' as const, name: 'Google Search Ads', query: `compare ${v.queries[0]}`, url: GOOGLE_SEARCH(`compare ${v.queries[0]}`) }] : []),
  ];

  for (const src of sources) {
    let ads: RawAd[];
    if (src.platform === 'google') {
      // Google's paid block is auction-timed and intermittently returned — retry
      // a few times so we catch it when present (best-effort by design).
      let serp: Awaited<ReturnType<typeof bdSerpAds>> = [];
      for (let attempt = 0; attempt < 3 && serp.length === 0; attempt++) {
        serp = await bdSerpAds(src.query).catch(() => []);
      }
      ads = serp.map((s) => ({
        advertiser: s.advertiser,
        copy: [s.title, s.description].filter(Boolean).join(' — '),
        landingUrl: s.link || null,
        activitySignal: 'Google search ad',
        startedRunning: null,
      }));
      console.log(`  [${v.id}] google: ${ads.length} search ads`);
    } else {
      // Official API first (structured; works for political/EU commercial — US affiliate often empty).
      const apiAds = await metaApiSearchAds(src.query);
      // 21 Oct 2026: Bright Data's own Ad Library scraper — real ads with Library IDs, no KYC (the page fetch below needs it).
      const discovered = apiAds.length > 0 ? [] : await bdAdLibraryDiscover(src.query, 'US', 30, 360_000).catch(() => []);
      if (apiAds.length > 0) {
        ads = apiAds;
        console.log(`  [${v.id}] meta-api: ${ads.length} ads for "${src.query}"`);
      } else if (discovered.length > 0) {
        ads = discovered.map((a) => ({
          advertiser: a.advertiser_name || null,
          copy: [a.title, a.description || a.caption].filter(Boolean).join(' — '),
          landingUrl: a.link_url || null,
          activitySignal: `${a.is_active === false ? 'Inactive' : 'Active'} Library ID: ${a.library_id}`,
          // Meta's own wording ("Nov 10, 2025"): classify.ts parseStarted reads only that form for the launch signal.
          startedRunning: a.start_date && !Number.isNaN(Date.parse(a.start_date))
            ? `Started running on ${new Date(a.start_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`
            : null,
        }));
        console.log(`  [${v.id}] meta-adlib: ${ads.length} ads for "${src.query}"`);
      } else {
        const html = await fetchMetaHtml(v.id, src.query, src.url);
        if (!html) {
          console.warn(`  [${v.id}] no HTML for ${src.platform} "${src.query}" after ${config.metaFetchRetries} attempts`);
          continue;
        }
        ads = await extractAds(html, v.id, src.name);
        console.log(`  [${v.id}] meta-scrape: ${ads.length} ads for "${src.query}"`);
      }
      // Stagger Meta calls so Bright Data isn't hammered back-to-back.
      await sleep(config.metaFetchPauseMs);
    }
    ads = ads.filter((a) => a && typeof a.copy === 'string' && a.copy.trim().length > 8);
    if (src.platform === 'meta') for (const a of ads) if (a.landingUrl) metaLinks.push(String(a.landingUrl));
    found += ads.length;

    for (const a of ads) {
      const advertiserName = (a.advertiser || 'unknown').toString().slice(0, 120);
      const copy = a.copy.toString().slice(0, 1000);
      const advertiser_ref = norm(advertiserName) || 'unknown';
      const ad_ref = adRef(advertiserName, copy);
      const key = `${advertiser_ref}::${ad_ref}::${snapshotDate}`;
      if (seenKeys.has(key)) {
        dupes++;
        continue;
      }
      seenKeys.add(key);
      const rec: CaptureRecord = {
        snapshot_date: snapshotDate,
        captured_at: capturedAt,
        vertical: v.id,
        platform: src.platform,
        query: src.query,
        advertiser_ref,
        advertiser_name: advertiserName,
        ad_ref,
        ad_text: copy,
        landing_url: a.landingUrl?.toString().slice(0, 500) || null,
        activity_signal: a.activitySignal?.toString().slice(0, 200) || null,
        started_running: a.startedRunning?.toString().slice(0, 80) || null,
        source_url: src.url,
      };
      appendFileSync(JSONL, JSON.stringify(rec) + '\n');
      written++;
    }
  }
  // Best-effort and additive: a Google failure never touches the Meta capture above.
  await recordGooglePresence(v.id, snapshotDate, metaLinks).catch((e) =>
    console.warn(`  [${v.id}] google-transparency skipped:`, (e as Error).message),
  );
  return { found, written, dupes };
}

// Hosts that are platforms, not the advertiser's own site: Google's library has nothing to say about them.
const NOT_AN_ADVERTISER = /(^|\.)(facebook\.com|fb\.me|fb\.com|instagram\.com|messenger\.com|whatsapp\.com|wa\.me|youtube\.com|youtu\.be|google\.com|g\.page|linktr\.ee|skool\.com|bit\.ly|tiktok\.com|apple\.com|play\.google\.com)$/i;
const GOOGLE_PRESENCE = join(DATA_DIR, 'google-presence.json');
const GOOGLE_PER_LANE = Number(process.env.WHITESPACE_GOOGLE_PER_LANE ?? 3);

/**
 * 25 Dec 2026 (Elena): Meta AND Google for Atlas. For the lane's top advertiser websites (by how many of this week's
 * Meta ads point to them), read Google's Ads Transparency Center: verified by Google? how many ads? links to them.
 * A site checked in the last 6 days is reused, never bought twice. WHITESPACE_GOOGLE_PER_LANE=0 turns it off.
 * Written to data/google-presence.json (latest per lane, read by /api/atlas) + one history line in .jsonl.
 */
async function recordGooglePresence(vertical: string, snapshotDate: string, links: string[]): Promise<void> {
  if (!GOOGLE_PER_LANE || !hasBrightDataBrowser()) return;
  const count = new Map<string, number>();
  for (const l of links) {
    try {
      const host = new URL(l).hostname.replace(/^www\./, '').toLowerCase();
      if (host && !NOT_AN_ADVERTISER.test(host)) count.set(host, (count.get(host) || 0) + 1);
    } catch { /* not a URL */ }
  }
  const top = [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, GOOGLE_PER_LANE).map(([d]) => d);
  if (!top.length) {
    console.log(`  [${vertical}] google-transparency: no advertiser website in this week's Meta ads`);
    return;
  }
  let store: Record<string, { snapshot_date: string; checked_at: string; sites: Array<Record<string, unknown>> }> = {};
  try { if (existsSync(GOOGLE_PRESENCE)) store = JSON.parse(readFileSync(GOOGLE_PRESENCE, 'utf8')); } catch { store = {}; }
  const recent = new Map<string, Record<string, unknown>>();
  for (const lane of Object.values(store)) {
    for (const s of lane.sites || []) {
      if (Date.now() - Date.parse(String(s.checked_at || '')) < 6 * 86_400_000) recent.set(String(s.domain), s);
    }
  }
  const sites: Array<Record<string, unknown>> = [];
  for (const d of top) {
    const hit = recent.get(d);
    if (hit) { sites.push(hit); continue; }
    const g = await bdGoogleTransparency(d);
    if (!g) { console.warn(`  [${vertical}] google-transparency: ${d} did not load`); continue; }
    sites.push({ ...g, meta_ads: count.get(d) || 0, checked_at: new Date().toISOString() });
    console.log(`  [${vertical}] google-transparency: ${d} → ${g.adsEstimate ?? 'no'} Google ads · ${g.verifiedAdvertisers.length} verified advertiser(s)`);
  }
  store[vertical] = { snapshot_date: snapshotDate, checked_at: new Date().toISOString(), sites };
  writeFileSync(GOOGLE_PRESENCE, JSON.stringify(store, null, 1));
  appendFileSync(join(DATA_DIR, 'google-presence.jsonl'), JSON.stringify({ vertical, snapshot_date: snapshotDate, sites }) + '\n');
}

/** Run the Google step alone for an existing snapshot (no Meta re-capture): `node dist/capture.js --google-only`. */
export async function backfillGooglePresence(snapshotDate: string): Promise<void> {
  const byLane = new Map<string, string[]>();
  for (const line of readFileSync(JSONL, 'utf8').split('\n')) {
    if (!line.includes(snapshotDate)) continue;
    try {
      const r = JSON.parse(line) as { snapshot_date: string; platform: string; vertical: string; landing_url: string | null };
      if (r.snapshot_date === snapshotDate && r.platform === 'meta' && r.landing_url) {
        byLane.set(r.vertical, [...(byLane.get(r.vertical) || []), r.landing_url]);
      }
    } catch { /* skip */ }
  }
  for (const [lane, links] of byLane) await recordGooglePresence(lane, snapshotDate, links);
}

/** Slug for ad-hoc verticals typed in the UI (not in seed list). Re-exported for API consumers. */
export { verticalSlug } from './verticals.js';

/** Capture one UI-typed vertical into today's snapshot (Meta + Google best-effort). */
export async function captureAdHoc(label: string): Promise<{ id: string; found: number; written: number; dupes: number }> {
  if (!hasBrightData()) throw new Error('Bright Data not configured');
  const q = label.trim();
  if (!q) throw new Error('empty vertical');
  registerTrackedVertical(q);
  mkdirSync(DATA_DIR, { recursive: true });
  const snapshotDate = panamaDate();
  const id = verticalSlug(q);
  const v = getCaptureTargets(id)[0] ?? { id, queries: [q] };
  const seenKeys = existingKeysForDate(snapshotDate);
  let r = await captureVertical(v, snapshotDate, seenKeys);
  if (r.written === 0) {
    await sleep(config.metaVerticalPauseMs * 2);
    r = await captureVertical(v, snapshotDate, seenKeys);
  }
  return { id: v.id, ...r };
}

async function main() {
  if (!hasBrightData()) {
    console.error('FATAL: Bright Data not configured (BRIGHTDATA_API_TOKEN + BRIGHTDATA_ZONE). Cannot capture.');
    process.exit(1);
  }
  mkdirSync(DATA_DIR, { recursive: true });

  const orphanSync = syncTrackedOrphansFromJsonl();
  if (orphanSync > 0) console.log(`ATLAS CAPTURE · synced ${orphanSync} tracked vertical(s) from captures.jsonl`);

  const snapshotDate = panamaDate();
  if (process.argv[2] === '--google-only') {
    // 25 Dec 2026: Google step alone on an existing snapshot (date = argv[3] or today), no Meta re-capture.
    await backfillGooglePresence(process.argv[3]?.trim() || snapshotDate);
    return;
  }
  const only = process.argv[2]?.trim();
  const targets = orderVerticals(only ? getCaptureTargets(only) : getCaptureTargets());
  if (targets.length === 0) {
    console.error(`unknown vertical "${only}". Known: ${knownVerticalIds().join(', ')}`);
    process.exit(1);
  }

  const seenKeys = existingKeysForDate(snapshotDate);
  console.log(
    `ATLAS CAPTURE · snapshot_date=${snapshotDate} (Panama) · ${targets.length} verticals (${targets.map((v) => v.id).join(', ')}) · ${seenKeys.size} rows already today`,
  );

  let totalFound = 0;
  let totalWritten = 0;
  let totalDupes = 0;
  const zeroWriteVerticals: VerticalDef[] = [];

  for (const v of targets) {
    try {
      const before = seenKeys.size;
      const r = await captureVertical(v, snapshotDate, seenKeys);
      totalFound += r.found;
      totalWritten += r.written;
      totalDupes += r.dupes;
      console.log(`  [${v.id}] found=${r.found} written=${r.written} dupes=${r.dupes}`);
      if (!only && r.written === 0 && seenKeys.size === before) zeroWriteVerticals.push(v);
      if (!only) await sleep(config.metaVerticalPauseMs);
    } catch (e) {
      console.error(`  [${v.id}] ERROR: ${(e as Error).message?.slice(0, 160)}`);
      if (!only) zeroWriteVerticals.push(v);
    }
  }

  // Second pass: Meta timeouts often hit one vertical per run — retry empties after a cool-down.
  if (!only && zeroWriteVerticals.length > 0) {
    console.log(
      `RETRY PASS · ${zeroWriteVerticals.length} vertical(s) wrote 0 today: ${zeroWriteVerticals.map((v) => v.id).join(', ')}`,
    );
    await sleep(config.metaVerticalPauseMs * 2);
    for (const v of zeroWriteVerticals) {
      try {
        const r = await captureVertical(v, snapshotDate, seenKeys);
        totalFound += r.found;
        totalWritten += r.written;
        totalDupes += r.dupes;
        console.log(`  [${v.id}] retry found=${r.found} written=${r.written} dupes=${r.dupes}`);
        await sleep(config.metaVerticalPauseMs);
      } catch (e) {
        console.error(`  [${v.id}] retry ERROR: ${(e as Error).message?.slice(0, 160)}`);
      }
    }
  }

  const totalRows = existsSync(JSONL) ? readFileSync(JSONL, 'utf8').split('\n').filter((l) => l.trim()).length : 0;
  const sizeKb = existsSync(JSONL) ? Math.round(statSync(JSONL).size / 1024) : 0;
  // ACTION line — verify from logs, not config.
  console.log(
    `ATLAS CAPTURE DONE · found=${totalFound} written=${totalWritten} dupes=${totalDupes} · jsonl=${totalRows} rows (${sizeKb}KB) · ${JSONL}`,
  );

  // Outage guard (July 9 2026, earned from the Jul 6-9 Bright Data account-invalid
  // incident): found=0 across ALL verticals on a full run is an outage signature
  // (dead Bright Data balance/zone), not a quiet market — the cron exits 0 either
  // way, so without this alert the radar goes stale silently. Fail-open.
  if (!only && totalFound === 0) {
    try {
      const { sendTelegramMessage } = await import('./telegram.js');
      const sent = await sendTelegramMessage(
        [
          '⚠️ ATLAS CAPTURE OUTAGE — 0 ads found across ALL verticals',
          `snapshot ${snapshotDate} · radar will go stale if this repeats`,
          'Likely cause: Bright Data balance/account suspended (Web Unlocker 401/403).',
          'Diagnose: curl "api.brightdata.com/zone?zone=$BRIGHTDATA_ZONE" -H "Authorization: Bearer $BRIGHTDATA_API_TOKEN"',
          '401/403/422 "invalid status" = add funds + reactivate at brightdata.com/cp (small top-up now lasts months in cheap-mode).',
        ].join('\n'),
      );
      console.log(sent ? '  Telegram: outage alert sent ✓' : '  Telegram: outage alert NOT sent (no creds or API fail)');
    } catch (e) {
      console.warn('  Telegram outage alert failed:', (e as Error).message?.slice(0, 120));
    }
  }
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
