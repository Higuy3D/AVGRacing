// ingest_bot.js — Upland → Google Sheets (Apps Script) ingester
// ------------------------------------------------------------
// Requirements:
//   - Node 18+
//   - npm i dotenv node-fetch
//   - .env in this folder with:
//       GAS_URL=https://script.google.com/macros/s/XXXX/exec
//       GAS_API_KEY=your-long-random-key
//       POLL_INTERVAL_MS=15000
//       API_LOBBIES=https://api.prod.upland.me/interactive-race/api/lobbies
//       API_LOBBY_DETAIL=https://api.prod.upland.me/interactive-race/api/lobbies
//       CHAIN_HISTORY_URL=https://chain-history.upland.me/v2/history/get_actions
//       ESCROW_ACCT=upldevescrow

import 'dotenv/config';
import fetch from 'node-fetch';

// -------------------------
// Env + basic validation
// -------------------------
const {
  GAS_URL,
  GAS_API_KEY,
  POLL_INTERVAL_MS = '15000',
  API_LOBBIES = 'https://api.prod.upland.me/interactive-race/api/lobbies',
  API_LOBBY_DETAIL = 'https://api.prod.upland.me/interactive-race/api/lobbies',
  CHAIN_HISTORY_URL = 'https://chain-history.upland.me/v2/history/get_actions',
  ESCROW_ACCT = 'upldevescrow',
} = process.env;

console.log('[BOOT] Node', process.versions.node);
console.log('[BOOT] POLL_INTERVAL_MS =', POLL_INTERVAL_MS);
console.log('[BOOT] GAS_URL present?', Boolean(GAS_URL));
console.log('[BOOT] GAS_API_KEY present?', Boolean(GAS_API_KEY));

if (!GAS_URL || !/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(GAS_URL)) {
  console.error('[FATAL] GAS_URL is missing or not an /exec URL. Fix .env and retry.');
  process.exit(1);
}
if (!GAS_API_KEY) {
  console.error('[FATAL] GAS_API_KEY is missing. Add it to .env and retry.');
  process.exit(1);
}

// Robust global error guards
process.on('unhandledRejection', (e) => console.error('[FATAL] UnhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('[FATAL] UncaughtException:', e));

// -------------------------
// Small helpers
// -------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jget(url, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      console.warn(`[WARN] GET ${url} failed (try ${i}/${tries}):`, err.message);
      if (i === tries) throw err;
      await sleep(500 * i);
    }
  }
}

async function jpost(url, body, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} :: ${text}`);
      try {
        return JSON.parse(text);
      } catch {
        return { ok: true, raw: text };
      }
    } catch (err) {
      console.warn(`[WARN] POST ${url} failed (try ${i}/${tries}):`, err.message);
      if (i === tries) throw err;
      await sleep(500 * i);
    }
  }
}

// -------------------------
// API wrappers
// -------------------------
const fetchLobbies = async () => (await jget(API_LOBBIES)) || [];
const fetchLobbyDetail = async (id) =>
  (await jget(`${API_LOBBY_DETAIL}/${id}`)) || null;

const fetchRecentActions = async (limit = 100) => {
  const qs = new URLSearchParams({
    account_name: 'upxtokenacct',
    action_name: 'transfer',
    with_data: 'true',
    limit: String(limit),
  });
  try {
    const data = await jget(`${CHAIN_HISTORY_URL}?${qs}`);
    return data.actions ?? [];
  } catch (e) {
    console.warn('[WARN] fetchRecentActions failed:', e.message);
    return [];
  }
};

const extractIndex = (memo) => ((memo || '').match(/^(\d+)/)?.[1] ?? null) | 0;

function buildStakeMap(actions) {
  const map = new Map();
  for (const a of actions) {
    const d = a?.data ?? a?.act?.data ?? a?.action_trace?.act?.data;
    if (!d || d.to !== ESCROW_ACCT) continue;
    const idx = extractIndex(d.memo ?? '');
    const qty = parseFloat(d.quantity);
    if (idx && !isNaN(qty)) map.set(idx, qty);
  }
  return map;
}

// -------------------------
// Mapping helpers
// -------------------------
const usernameOf = (o) => o?.driverUsername || o?.userAccount?.username || 'Unknown';
const carTitleOf = (o) => o?.driverCar?.modelTitle || 'Unknown car';
const puListOf = (o) =>
  (o?.driverCar?.powerUpsUsed ?? []).map((p) => p?.metadata?.displayName || p?.tokenName || 'PU');

function mapQualifyingRows(detail) {
  const race = detail?.activeRace;
  const comps = race?.competitors ?? [];

  // Qualifying order from positionAtStart; time field varies by payloads
  return comps
    .slice()
    .sort((a, b) => (a.positionAtStart ?? 0) - (b.positionAtStart ?? 0))
    .map((c) => ({
  race_id: String(detail.id),
  user_id: String(c?.userAccount?.id ?? c?.driverId ?? usernameOf(c)),
  username: usernameOf(c),
  car_model: carTitleOf(c),
  qual_pos: c?.positionAtStart ?? '',
  // Try common keys; if not present, leave empty (we still store order)
  qual_time: c?.qualifyingTime ?? c?.qualifierTime ?? '',
  ingested_at: new Date().toISOString(),
}
));
}

function mapResultsRows(detail) {
  const comps = detail?.activeRace?.competitors ?? [];
  return comps
    .map((p) => ({
  race_id: String(detail.id),
  user_id: String(p?.userAccount?.id ?? p?.driverId ?? usernameOf(p)),
  username: usernameOf(p),
  car_model: carTitleOf(p),
  start_pos: p?.positionAtStart ?? '',
  finish_pos: p?.positionAtEnd ?? '',
  finish_time: p?.finishTime ?? '',
  powerups: puListOf(p).join(', '),
  ingested_at: new Date().toISOString(),   // ← ADD THIS LINE
}
))
    .filter((r) => r.finish_pos && r.finish_time && r.finish_time !== '0:00:00')
    .sort((a, b) => Number(a.finish_pos) - Number(b.finish_pos));
}

// -------------------------
// State + ingest calls
// -------------------------
const seen = new Map(); // lobbyId -> OPEN|STARTED|FINISHED
const sentQual = new Set();
const postedFinish = new Set();

// [PATCH #P-SINGLE-LOOP-001] Track which qualifiers we've already sent per race
const qualSeenByRace = new Map(); // raceId -> Set(username)
async function ingestRaceHeader(detail) {
  const race = detail?.activeRace;
  if (!race) return;
  const payload = {
    api_key: GAS_API_KEY,
    type: 'race',
    race_id: String(detail.id),
    track_id: String(race?.track?.id ?? ''),
    track_name: race?.track?.name ?? '',
    started_at: race?.startedAt ?? '',
    finished_at: race?.finishedAt ?? '',
    stake_upx: '', // optionally enrich from stake map or tournament
    state: race?.state ?? '',
    ingested_at: new Date().toISOString(),     // ← ADD THIS LINE

  };
  const res = await jpost(GAS_URL, payload);
  if (!res?.ok) console.warn('[WARN] race upsert returned non-ok:', res);
  else console.log('[INGEST] race header upserted', detail.id, '-', payload.track_name);
}

// [PATCH #P-SINGLE-LOOP-001] Upsert qualifying rows during OPEN
async function sendQualifying(detail) {
  const rows = mapQualifyingRows(detail);
  if (!rows.length) return;

  const raceId = String(detail.id);
  const seenSet = qualSeenByRace.get(raceId) || new Set();

  // Only send rows for usernames we haven't sent yet
  const newRows = rows.filter(r => {
    const key = r.username || r.user_id;
    if (seenSet.has(key)) return false;
    seenSet.add(key);
    return true;
  });

  if (!newRows.length) {
    return; // nothing new this tick
  }

  // Optional: store a raw snapshot the first time only
  if (!sentQual.has(raceId)) {
    await jpost(GAS_URL, {
      api_key: GAS_API_KEY,
      type: 'raw_event',
      race_id: raceId,
      kind: 'start_blob',
      captured_at: new Date().toISOString(),
      payload_json: JSON.stringify(detail),
    }).catch(()=>{});
  }

  const res = await jpost(GAS_URL, { api_key: GAS_API_KEY, type: 'qualifying', rows: newRows });
  if (!res?.ok) console.warn('[WARN] qualifying write returned non-ok:', res);
  else console.log('[INGEST] qualifying upserts:', newRows.length, 'for race', raceId);

  qualSeenByRace.set(raceId, seenSet);
  sentQual.add(raceId); // marks we've at least begun writing for this race
}


async function sendResults(detail) {
  if (postedFinish.has(detail.id)) return;
  await ingestRaceHeader(detail);
  const rows = mapResultsRows(detail);
  if (!rows.length) {
    console.log('[INFO] results not complete yet for', detail.id);
    return;
  }
  const res = await jpost(GAS_URL, { api_key: GAS_API_KEY, type: 'race_results', rows });
  if (!res?.ok) console.warn('[WARN] results write returned non-ok:', res);
  else console.log('[INGEST] results rows:', rows.length, 'for race', detail.id);

  postedFinish.add(detail.id);
}

function resultsReady(detail) {
  const comps = detail?.activeRace?.competitors ?? [];
  if (!comps.length) return false;
  return comps.every(
    (c) => c?.positionAtEnd > 0 && c?.finishTime && c.finishTime !== '0:00:00'
  );
}

// -------------------------
// Main poll loop
// -------------------------
async function pollOnce() {
  console.debug('[DEBUG] poll tick', new Date().toISOString());

  // Get lobbies + chain actions to compute stake map (optional enrichment)
  const [lobbies, actions] = await Promise.all([fetchLobbies(), fetchRecentActions()]);
  const stakeMap = buildStakeMap(actions);

  for (const lobby of lobbies) {
    const prev = seen.get(lobby.id) || 'OPEN';
    let detail = null;
    try {
      detail = await fetchLobbyDetail(lobby.id);
    } catch (e) {
      console.warn('[WARN] fetchLobbyDetail failed for', lobby.id, e.message);
      continue;
    }
    if (!detail?.activeRace) {
      seen.set(lobby.id, 'OPEN');
      continue;
    }
    // [PATCH #P-SINGLE-LOOP-001] While still OPEN (no startedAt), upsert qualifying
if (!detail.activeRace?.startedAt) {
  await sendQualifying(detail).catch(e => console.warn('[WARN] qual OPEN:', e.message));
}


    const startedAt = detail.activeRace?.startedAt;
    const finishedAt = detail.activeRace?.finishedAt;

    // started
    if (startedAt && prev === 'OPEN') {
      seen.set(lobby.id, 'STARTED');
      await ingestRaceHeader(detail).catch((e) => console.warn('[WARN] header:', e.message));
      await sendQualifying(detail).catch((e) => console.warn('[WARN] qual:', e.message));
    }

    // finished
    if (finishedAt && resultsReady(detail)) {
      seen.set(lobby.id, 'FINISHED');
      await sendResults(detail).catch((e) => console.warn('[WARN] results:', e.message));
    }
  }
}

async function main() {
  console.log('Ingestion bot v1 started. Polling every', POLL_INTERVAL_MS, 'ms');
  // quick smoke tests
  try {
    const test = await jget(GAS_URL + '?route=races');
    console.log('[SMOKE] GAS reachable, header length:', String(test?.rows?.[0]?.length || 0));
  } catch (e) {
    console.warn('[WARN] GAS GET /races failed:', e.message);
  }

  // first poll immediately, then interval
  await pollOnce().catch((e) => console.error('[ERR] initial poll failed:', e.message));
  setInterval(() => {
    pollOnce().catch((e) => console.error('[ERR] poll failed:', e.message));
  }, Number(POLL_INTERVAL_MS));
}

main().catch((e) => console.error('[FATAL] main crashed:', e));
