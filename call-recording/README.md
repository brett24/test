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
| `migrations/002_add_hq_studio.sql` | Adds `HQ` (owners/corporate) to the `studio_code` enum |
| `scripts/reconcile-sweep.mjs` | Nightly reconciliation sweep (Node 20+, `@supabase/supabase-js` only) |
| `scripts/sync-extensions.mjs` | Syncs phone.com extensions → `phone_extensions` via naming convention |
| `scripts/lib/phonecom.mjs` | Shared auth + retry helpers for the scripts |

## Setup

1. Apply the migrations (001, then 002) to the Supabase project.
2. Create a **private** Storage bucket `call-recordings`.
3. Set up extensions and populate `phone_extensions` — see the next section.
   Unmapped extensions still ingest, with `studio_code` null, for ops to fix.
4. `cd scripts && npm install`.

## Extension & staff setup

Roster: per studio, one front-desk ring group, one manager, and 2–3 TSAs; plus
six owners under the corporate `HQ` bucket (migration 002). If an owner is
really tied to one studio, name them under that studio instead — the
convention below handles both.

Suggested numbering (first digit = studio; attribution depends only on the
extension *names*, so the numbers are just for sanity):

| Studio | Front desk | Manager | TSAs |
| --- | --- | --- | --- |
| SO | 100 | 101 | 111–113 |
| AH | 200 | 201 | 211–213 |
| LC | 300 | 301 | 311–313 |
| PO | 400 | 401 | 411–413 |
| LO | 500 | 501 | 511–513 |
| SB | 600 | 601 | 611–613 |
| Owners (HQ) | — | — | 901–906 |

In the phone.com control panel:

1. Create one extension per person plus one DESK group per studio
   (≈ 6 desk + 6 managers + 12–18 TSAs + 6 owners = ~30–36 seats; phone.com
   bills per user/extension, so check the plan tier first).
2. Name every extension to the convention `"<STUDIO> <ROLE> - <Name>"` —
   `SO MGR - Jane Doe`, `AH TSA - Kayla Smith`, `LC DESK`,
   `HQ OWNER - Pat Rivera`. Roles: `MGR`, `TSA`, `OWNER`, `DESK`.
3. Enable all-call recording on **every** extension — including the DESK ring
   groups and owner extensions (recording is not API-settable, so this is the
   one manual step that silently breaks coverage if skipped for a new hire).
4. Set each extension's outbound caller ID to its studio's main number so
   members always see one consistent number per studio.
5. Route each studio's main number to its DESK ring group (manager + TSAs).
6. Install the phone.com app on every staff phone and make it policy that
   member calls go through the app — that closes the personal-cell coverage
   hole for outbound.

Then populate the table from the API:

```sh
node sync-extensions.mjs --dry-run   # preview what would be written
node sync-extensions.mjs
```

The sync upserts every convention-named extension, lists any that don't match
(rename in the control panel, re-run), and deactivates rows whose extension no
longer exists on phone.com (offboarding — historical call_logs keep their FK).
Re-run after any staff change, or cron it just before the nightly sweep.

**Verify ring-group attribution before trusting per-TSA inbound stats**: place
a test call to a studio main number, answer it from a TSA extension, and check
which extension the CDR reports. If phone.com attributes the call to the DESK
group rather than the answering person, studio-level attribution still works
(DESK rows carry the studio) but person-level inbound attribution needs the
call-leg detail. Outbound attribution is always person-level.

Manual alternative if renaming extensions is undesirable — insert rows by hand:

```sql
insert into phone_extensions (extension_id, extension_number, studio_code, staff_name, staff_role)
values ('123456', '101', 'SO', 'Jane Doe', 'manager');
```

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
