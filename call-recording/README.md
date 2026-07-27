# HOTWORX San Antonio — Call Recording Pipeline

Every inbound and outbound call across the six San Antonio studios (SO, AH,
LC, PO, LO, SB) recorded, logged, transcribed, and joined to member records —
for training and to measure "human touch" quality. Texas-only operations
(one-party consent). Phone system: phone.com (v4 API).

## Architecture

1. **All-call recording** enabled per extension in the phone.com control panel
   (not API-settable). One extension per TSA/manager for attribution — mapped
   in the `phone_extensions` table.
2. **Webhook** (`POST /accounts/{voip_id}/integrations/events/overview` sets up
   listener + callback + subscription) fires on call events → insert into
   `call_logs`.
3. **Recording download** with retry → audio stored in the Supabase Storage
   bucket `call-recordings` at `{studio}/{yyyy}/{mm}/{call_id}.{ext}`.
4. **Nightly reconciliation sweep** (`scripts/reconcile-sweep.mjs`) diffs the
   phone.com call-logs list against `call_logs` to catch webhook misses, and
   retries any recording downloads that haven't succeeded.
5. **Transcription** (external — phone.com has no transcription endpoint) with
   diarization → `call_transcripts`.
6. **Member join**: far-end number normalized to E.164
   (`call_logs.remote_number_e164`), matched against member records via
   `normalize_us_phone()`.

## Contents

| Path | What |
| --- | --- |
| `migrations/001_call_recording_schema.sql` | `phone_extensions`, `call_logs`, `call_transcripts`, helpers, RLS |
| `scripts/reconcile-sweep.mjs` | Nightly reconciliation sweep (Node 20+, `@supabase/supabase-js` only) |

## Setup

1. Apply the migration to the Supabase project.
2. Create a **private** Storage bucket `call-recordings`.
3. Populate `phone_extensions` (extension_id → studio + staff). Unmapped
   extensions still ingest, with `studio_code` null, for ops to fix.
4. `cd scripts && npm install`.

## Running the sweep

```sh
export PHONECOM_VOIP_ID=...
export PHONECOM_CLIENT_ID=... PHONECOM_CLIENT_SECRET=...   # or PHONECOM_ACCESS_TOKEN
export SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=...

node reconcile-sweep.mjs                      # default: last 48h
node reconcile-sweep.mjs --lookback-hours 72
node reconcile-sweep.mjs --since 2026-06-01T00:00:00Z --until 2026-07-01T00:00:00Z   # windowed backfill
node reconcile-sweep.mjs --dry-run            # report only, no writes
```

The 48h default deliberately overlaps nightly runs; everything is idempotent
(dedup on `phonecom_call_id`, storage uploads use upsert). Cron example
(nightly at 3:30am Central = 08:30/09:30 UTC):

```
30 8 * * * cd /opt/hotworx/call-recording/scripts && node reconcile-sweep.mjs >> /var/log/call-sweep.log 2>&1
```

Failed downloads retry on subsequent runs, capped at `MAX_DOWNLOAD_ATTEMPTS`
(default 8) per call. The script exits non-zero only on fatal errors (auth,
API, DB); per-recording failures are counted in the summary and retried next
night — point monitoring at the summary or at
`call_logs where recording_available and recording_storage_path is null`.

## Verify before first run

- **List endpoint wire format**: pagination (`limit`/`offset`) and the filter
  param (`filters[start_time]=between:epoch,epoch`) in `listCallLogs()` follow
  common phone.com v4 conventions but were not confirmed against a live
  response. Check one real request; only that function needs adjusting — CDR
  field mapping (`mapCdr`) is defensive about field names and keeps the full
  payload in `raw_cdr`.
- **OAuth grant**: the script uses `client_credentials` against
  `POST /v4/oauth/access-token`; confirm the app's grant type, or supply
  `PHONECOM_ACCESS_TOKEN` directly.
- **Rate limits** (open item): unpublished/unverified. The sweep is
  deliberately sequential with a 250ms delay (`SWEEP_REQUEST_DELAY_MS`) and
  backs off on 429/5xx. Size `SWEEP_PAGE_SIZE` / `MAX_DOWNLOADS_PER_RUN` after
  checking real limits.

## Open items

- **13-month expiry**: phone.com purges recordings ~13 months out, so the
  archive must be ours. `call_logs.recording_expires_at` (generated column)
  supports prioritizing backfill. For the initial historical pull, prefer
  `GET /accounts/{voip_id}/async-call-logs` (bulk files) over paging the list;
  the sweep's `--since/--until` works for smaller windows.
- **Coverage hole**: TSA personal-cell outbound calls are invisible unless the
  TSA uses the phone.com app. Policy decision, not solvable here.
- **Retention**: audio vs. transcript retention policy undecided — no purge
  jobs until it is. The schema notes this on `call_logs`.
- **QA scoring**: "human touch" scoring belongs in a future `call_reviews`
  table keyed to `call_log_id`; `call_transcripts` stays pure transcription
  output.

## Compliance note

Texas is one-party consent, and the business is a party to its own calls.
Two cautions worth a policy decision anyway: (1) inbound callers may be
physically in all-party-consent states (e.g. California), where Texas law may
not control — a brief recording disclosure on inbound greetings removes the
question entirely; (2) recordings and transcripts contain member PII — the
tables ship RLS-enabled with no policies (deny-all except service role), and
the storage bucket must stay private.
