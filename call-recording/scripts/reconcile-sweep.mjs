#!/usr/bin/env node
/**
 * Nightly reconciliation sweep for the HOTWORX call recording pipeline.
 *
 * What it does, in order:
 *   1. Pages phone.com GET /accounts/{voip_id}/call-logs for the lookback window.
 *   2. Inserts any CDRs missing from call_logs (webhook misses), ingest_source='sweep'.
 *   3. Flags existing rows where phone.com now reports a recording we haven't seen.
 *   4. Downloads every recording still missing from Supabase Storage (bounded
 *      retries, sequential with a polite delay — rate limits are unverified).
 *
 * Usage:
 *   node reconcile-sweep.mjs [--lookback-hours 48] [--since ISO --until ISO] [--dry-run]
 *
 * Required env:
 *   PHONECOM_VOIP_ID
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *   PHONECOM_ACCESS_TOKEN  — or —  PHONECOM_CLIENT_ID + PHONECOM_CLIENT_SECRET
 *
 * Optional env:
 *   RECORDINGS_BUCKET        (default: call-recordings)
 *   SWEEP_PAGE_SIZE          (default: 100)
 *   SWEEP_REQUEST_DELAY_MS   (default: 250)
 *   MAX_DOWNLOAD_ATTEMPTS    (default: 8)
 *   MAX_DOWNLOADS_PER_RUN    (default: 500)
 */

import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const API_BASE = 'https://api.phone.com/v4';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env var: ${name}`);
    process.exit(1);
  }
  return v;
}

const VOIP_ID = requireEnv('PHONECOM_VOIP_ID');
const SUPABASE_URL = requireEnv('SUPABASE_URL');
const SUPABASE_KEY = requireEnv('SUPABASE_SERVICE_ROLE_KEY');
const BUCKET = process.env.RECORDINGS_BUCKET || 'call-recordings';
const PAGE_SIZE = Number(process.env.SWEEP_PAGE_SIZE || 100);
const REQUEST_DELAY_MS = Number(process.env.SWEEP_REQUEST_DELAY_MS || 250);
const MAX_DOWNLOAD_ATTEMPTS = Number(process.env.MAX_DOWNLOAD_ATTEMPTS || 8);
const MAX_DOWNLOADS_PER_RUN = Number(process.env.MAX_DOWNLOADS_PER_RUN || 500);
const MAX_PAGES = 200; // hard safety cap against a runaway pagination loop

function parseArgs(argv) {
  const args = { lookbackHours: 48, dryRun: false, since: null, until: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--lookback-hours') args.lookbackHours = Number(argv[++i]);
    else if (a === '--since') args.since = new Date(argv[++i]);
    else if (a === '--until') args.until = new Date(argv[++i]);
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  const until = args.until ?? new Date();
  const since = args.since ?? new Date(until.getTime() - args.lookbackHours * 3600_000);
  if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime()) || since >= until) {
    console.error('Invalid time window: --since must be before --until');
    process.exit(1);
  }
  return { since, until, dryRun: args.dryRun };
}

const { since, until, dryRun } = parseArgs(process.argv);
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// phone.com API
// ---------------------------------------------------------------------------

let accessToken = process.env.PHONECOM_ACCESS_TOKEN || null;

async function getAccessToken() {
  if (accessToken) return accessToken;
  const clientId = requireEnv('PHONECOM_CLIENT_ID');
  const clientSecret = requireEnv('PHONECOM_CLIENT_SECRET');
  const res = await fetch(`${API_BASE}/oauth/access-token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!res.ok) {
    throw new Error(`phone.com auth failed: ${res.status} ${await res.text()}`);
  }
  const body = await res.json();
  accessToken = body.access_token;
  if (!accessToken) throw new Error('phone.com auth response had no access_token');
  return accessToken;
}

/**
 * fetch with retry/backoff for 429 and 5xx. Backoff: 2s, 4s, 8s, 16s
 * (honors Retry-After on 429 when present). 4xx other than 429 do not retry.
 */
async function fetchWithRetry(url, options = {}, attempts = 5) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const token = await getAccessToken();
      const res = await fetch(url, {
        ...options,
        headers: { ...options.headers, authorization: `Bearer ${token}` },
      });
      if (res.ok) return res;
      if (res.status === 401 && i === 0) {
        accessToken = null; // token expired mid-run; re-auth once
        continue;
      }
      if (res.status !== 429 && res.status < 500) return res; // caller handles hard 4xx
      const retryAfter = Number(res.headers.get('retry-after')) * 1000;
      lastErr = new Error(`HTTP ${res.status} from ${url}`);
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 2000 * 2 ** i);
    } catch (err) {
      lastErr = err;
      await sleep(2000 * 2 ** i);
    }
  }
  throw lastErr;
}

/**
 * Page through the account-level call-logs list for the window.
 *
 * >>> VERIFY BEFORE FIRST RUN <<<
 * The pagination and filter parameter names below are the common phone.com v4
 * conventions but have not been confirmed against a live response. Check one
 * real request and adjust this function only — nothing else depends on the
 * wire format (mapCdr is defensive about field names).
 */
async function* listCallLogs() {
  const sinceEpoch = Math.floor(since.getTime() / 1000);
  const untilEpoch = Math.floor(until.getTime() / 1000);
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${API_BASE}/accounts/${VOIP_ID}/call-logs`);
    url.searchParams.set('limit', String(PAGE_SIZE));
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('filters[start_time]', `between:${sinceEpoch},${untilEpoch}`);

    const res = await fetchWithRetry(url);
    if (!res.ok) throw new Error(`call-logs list failed: ${res.status} ${await res.text()}`);
    const body = await res.json();
    const items = body.items ?? body.data ?? [];
    yield* items;
    if (items.length < PAGE_SIZE) return;
    offset += items.length;
    await sleep(REQUEST_DELAY_MS);
  }
  throw new Error(`Exceeded ${MAX_PAGES} pages — window too large or pagination broken`);
}

// ---------------------------------------------------------------------------
// CDR mapping
// ---------------------------------------------------------------------------

/** First present value among dotted key paths. */
function pick(obj, keys) {
  for (const k of keys) {
    const v = k.split('.').reduce((o, p) => (o == null ? undefined : o[p]), obj);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function toIso(v) {
  if (v === undefined) return null;
  const d = typeof v === 'number' ? new Date(v * 1000) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** US-centric E.164 normalizer; mirrors normalize_us_phone() in the schema. */
function normalizeUsPhone(raw) {
  if (!raw) return null;
  const d = String(raw).replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  if (String(raw).startsWith('+') && d.length >= 8 && d.length <= 15) return `+${d}`;
  return null;
}

function mapCdr(cdr, extensionMap) {
  const phonecomCallId = String(pick(cdr, ['id', 'call_id', 'uuid']) ?? '');
  const startedAt = toIso(pick(cdr, ['start_time', 'created_at', 'call_start', 'timestamp']));
  if (!phonecomCallId || !startedAt) return null; // unusable CDR; counted by caller

  const rawDirection = String(pick(cdr, ['direction', 'call_direction', 'type']) ?? '').toLowerCase();
  const direction = rawDirection.startsWith('out') ? 'outbound' : 'inbound';

  const fromNumber = pick(cdr, ['caller_id', 'from', 'from_number', 'source']);
  const toNumber = pick(cdr, ['called_number', 'to', 'to_number', 'destination', 'dialed_number']);
  const remoteRaw = direction === 'inbound' ? fromNumber : toNumber;

  const extensionId = pick(cdr, ['extension.id', 'extension_id', 'extension']);
  const ext = extensionId !== undefined ? extensionMap.get(String(extensionId)) : undefined;

  const hasRecording = Boolean(
    pick(cdr, ['recording.url', 'recording_url', 'call_recording', 'recording', 'recorded']),
  );

  return {
    phonecom_call_id: phonecomCallId,
    voip_account_id: String(VOIP_ID),
    extension_id: ext ? String(extensionId) : null, // only if mapped, to satisfy the FK
    studio_code: ext?.studio_code ?? null,
    direction,
    from_number: fromNumber != null ? String(fromNumber) : null,
    to_number: toNumber != null ? String(toNumber) : null,
    remote_number_e164: normalizeUsPhone(remoteRaw),
    started_at: startedAt,
    answered_at: toIso(pick(cdr, ['answered_at', 'answer_time'])),
    ended_at: toIso(pick(cdr, ['end_time', 'ended_at', 'call_end'])),
    duration_seconds: Number(pick(cdr, ['call_duration', 'duration', 'duration_seconds', 'seconds'])) || null,
    disposition: pick(cdr, ['disposition', 'call_status', 'status']) ?? null,
    recording_available: hasRecording,
    ingest_source: 'sweep',
    raw_cdr: cdr,
  };
}

// ---------------------------------------------------------------------------
// Recording download + archive
// ---------------------------------------------------------------------------

const EXT_BY_CONTENT_TYPE = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
};

async function downloadAndArchive(row) {
  const url = `${API_BASE}/accounts/${VOIP_ID}/call-logs/${encodeURIComponent(row.phonecom_call_id)}/recording/download`;
  const res = await fetchWithRetry(url);
  if (!res.ok) {
    // 404 usually means the recording isn't ready yet (or the call had none);
    // the attempt counter caps how long we keep trying.
    throw new Error(`download HTTP ${res.status}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length === 0) throw new Error('download returned 0 bytes');

  const contentType = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0];
  const ext = EXT_BY_CONTENT_TYPE[contentType] || 'bin';
  const d = new Date(row.started_at);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const path = `${row.studio_code ?? 'UNK'}/${yyyy}/${mm}/${row.phonecom_call_id}.${ext}`;

  const { error: uploadError } = await supabase.storage
    .from(BUCKET)
    .upload(path, buffer, { contentType, upsert: true });
  if (uploadError) throw new Error(`storage upload failed: ${uploadError.message}`);

  const { error: updateError } = await supabase
    .from('call_logs')
    .update({
      recording_storage_path: path,
      recording_bytes: buffer.length,
      recording_sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      recording_downloaded_at: new Date().toISOString(),
      last_download_error: null,
    })
    .eq('id', row.id);
  if (updateError) throw new Error(`call_logs update failed: ${updateError.message}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(
    `Sweep window ${since.toISOString()} .. ${until.toISOString()}` + (dryRun ? ' (dry run)' : ''),
  );

  const { data: extensions, error: extError } = await supabase
    .from('phone_extensions')
    .select('extension_id, studio_code');
  if (extError) throw new Error(`loading phone_extensions failed: ${extError.message}`);
  const extensionMap = new Map(extensions.map((e) => [String(e.extension_id), e]));

  // 1. Pull the window from phone.com.
  const cdrs = new Map(); // phonecom_call_id -> mapped row
  let unusable = 0;
  for await (const cdr of listCallLogs()) {
    const mapped = mapCdr(cdr, extensionMap);
    if (mapped) cdrs.set(mapped.phonecom_call_id, mapped);
    else unusable++;
  }
  console.log(`phone.com returned ${cdrs.size} usable CDRs (${unusable} unusable)`);

  // 2. Diff against call_logs.
  const ids = [...cdrs.keys()];
  const existing = new Map(); // phonecom_call_id -> {id, recording_available}
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const { data, error } = await supabase
      .from('call_logs')
      .select('id, phonecom_call_id, recording_available')
      .in('phonecom_call_id', chunk);
    if (error) throw new Error(`call_logs lookup failed: ${error.message}`);
    for (const row of data) existing.set(row.phonecom_call_id, row);
  }

  const missing = ids.filter((id) => !existing.has(id));
  console.log(`${missing.length} calls missed by the webhook -> inserting`);
  if (!dryRun && missing.length > 0) {
    for (let i = 0; i < missing.length; i += 100) {
      const rows = missing.slice(i, i + 100).map((id) => cdrs.get(id));
      // ignoreDuplicates guards the race where a webhook lands between diff and insert
      const { error } = await supabase
        .from('call_logs')
        .upsert(rows, { onConflict: 'phonecom_call_id', ignoreDuplicates: true });
      if (error) throw new Error(`call_logs insert failed: ${error.message}`);
    }
  }

  // 3. Existing rows where phone.com now reports a recording we haven't flagged
  //    (recording became available after the webhook fired).
  const lateRecordings = ids.filter(
    (id) => existing.get(id) && !existing.get(id).recording_available && cdrs.get(id).recording_available,
  );
  console.log(`${lateRecordings.length} rows gained a recording since ingest -> flagging`);
  if (!dryRun && lateRecordings.length > 0) {
    for (let i = 0; i < lateRecordings.length; i += 100) {
      const chunk = lateRecordings.slice(i, i + 100);
      const { error } = await supabase
        .from('call_logs')
        .update({ recording_available: true })
        .in('phonecom_call_id', chunk);
      if (error) throw new Error(`recording flag update failed: ${error.message}`);
    }
  }

  // 4. Download everything still missing audio (includes older failed rows,
  //    bounded by the per-row attempt cap and the per-run limit).
  const { data: pending, error: pendingError } = await supabase
    .from('call_logs')
    .select('id, phonecom_call_id, studio_code, started_at, download_attempts')
    .eq('recording_available', true)
    .is('recording_storage_path', null)
    .lt('download_attempts', MAX_DOWNLOAD_ATTEMPTS)
    .order('started_at', { ascending: false })
    .limit(MAX_DOWNLOADS_PER_RUN);
  if (pendingError) throw new Error(`pending-download query failed: ${pendingError.message}`);
  console.log(`${pending.length} recordings pending download`);

  let downloaded = 0;
  let failed = 0;
  if (!dryRun) {
    for (const row of pending) {
      try {
        await downloadAndArchive(row);
        downloaded++;
      } catch (err) {
        failed++;
        console.warn(`  download failed for ${row.phonecom_call_id}: ${err.message}`);
        await supabase
          .from('call_logs')
          .update({
            download_attempts: row.download_attempts + 1,
            last_download_error: String(err.message).slice(0, 500),
          })
          .eq('id', row.id);
      }
      await sleep(REQUEST_DELAY_MS);
    }
  }

  console.log('--- sweep summary ---');
  console.log(`window:            ${since.toISOString()} .. ${until.toISOString()}`);
  console.log(`cdrs seen:         ${cdrs.size} (+${unusable} unusable)`);
  console.log(`inserted (missed): ${dryRun ? `${missing.length} (dry run)` : missing.length}`);
  console.log(`late recordings:   ${lateRecordings.length}`);
  console.log(`downloads ok:      ${downloaded}`);
  console.log(`downloads failed:  ${failed} (will retry next run, cap ${MAX_DOWNLOAD_ATTEMPTS})`);
}

main().catch((err) => {
  console.error(`Sweep failed: ${err.stack || err}`);
  process.exit(1);
});
