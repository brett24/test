-- =============================================================================
-- HOTWORX San Antonio — call recording pipeline schema
-- Tables: phone_extensions, call_logs, call_transcripts
-- Target: Supabase (Postgres 15+). Apply via `supabase db push` or the
-- Supabase MCP apply_migration tool.
--
-- Pipeline recap:
--   webhook (phone.com integrations/events) --> insert call_logs row
--   download worker / nightly sweep         --> archive audio to Storage
--   transcription worker                    --> call_transcripts row
--   member matcher                          --> call_logs.member_id
-- =============================================================================

-- Six studios, fixed for now. Adding a studio later: ALTER TYPE ... ADD VALUE.
create type studio_code as enum ('SO', 'AH', 'LC', 'PO', 'LO', 'SB');

-- -----------------------------------------------------------------------------
-- normalize_us_phone: canonicalize any US number representation to E.164.
-- Used by the pipeline and usable in an expression index on the members table
-- for the join (e.g. create index on members (normalize_us_phone(phone))).
-- Returns null when the input can't be confidently normalized.
-- -----------------------------------------------------------------------------
create or replace function normalize_us_phone(raw text)
returns text
language sql
immutable
strict
as $$
  select case
    when d = '' then null
    when length(d) = 10 then '+1' || d
    when length(d) = 11 and left(d, 1) = '1' then '+' || d
    when left(raw, 1) = '+' and length(d) between 8 and 15 then '+' || d
    else null
  end
  from (select regexp_replace(raw, '\D', '', 'g') as d) t
$$;

create or replace function set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- phone_extensions: one phone.com extension per TSA/manager. This is the
-- attribution table — both the webhook handler and the reconciliation sweep
-- resolve extension_id -> studio + staff through it. Managed by ops, not code.
-- -----------------------------------------------------------------------------
create table phone_extensions (
  extension_id     text primary key,        -- phone.com extension id
  extension_number text,                    -- dialable extension number
  studio_code      studio_code not null,
  staff_name       text,
  staff_role       text,                    -- 'TSA', 'manager', ...
  active           boolean not null default true,
  notes            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create trigger phone_extensions_updated_at
  before update on phone_extensions
  for each row execute function set_updated_at();

-- -----------------------------------------------------------------------------
-- call_logs: one row per call, keyed to phone.com's CDR id. Rows arrive from
-- the webhook (ingest_source = 'webhook'); the nightly sweep inserts anything
-- the webhook missed ('sweep') and historical pulls use 'backfill'.
-- -----------------------------------------------------------------------------
create table call_logs (
  id                   uuid primary key default gen_random_uuid(),
  phonecom_call_id     text not null unique,      -- dedup/reconciliation key
  voip_account_id      text not null,
  extension_id         text references phone_extensions (extension_id),
  studio_code          studio_code,               -- null when extension unmapped; ops fixes
  direction            text not null check (direction in ('inbound', 'outbound')),

  from_number          text,
  to_number            text,
  remote_number_e164   text,                      -- far-end party, normalized; member join key

  started_at           timestamptz not null,
  answered_at          timestamptz,
  ended_at             timestamptz,
  duration_seconds     integer,
  disposition          text,                      -- answered / missed / voicemail / busy, as reported

  -- recording lifecycle -------------------------------------------------------
  recording_available    boolean not null default false,
  recording_storage_path text,                    -- Supabase Storage object path once archived
  recording_bytes        bigint,
  recording_sha256       text,
  recording_downloaded_at timestamptz,
  download_attempts      integer not null default 0,
  last_download_error    text,
  -- phone.com purges recordings ~13 months out; anything not archived by then
  -- is gone. The sweep/backfill can prioritize by this column.
  recording_expires_at   timestamptz generated always as (started_at + interval '13 months') stored,

  -- transcription queue state (denormalized so the worker needs no join) ------
  transcription_status text not null default 'pending'
    check (transcription_status in ('pending', 'processing', 'complete', 'failed', 'skipped')),

  -- member join ---------------------------------------------------------------
  member_id            uuid,                      -- promote to FK once members table lands
  member_match_method  text check (member_match_method in ('phone_exact', 'manual')),
  member_matched_at    timestamptz,

  -- provenance ----------------------------------------------------------------
  ingest_source        text not null check (ingest_source in ('webhook', 'sweep', 'backfill')),
  raw_cdr              jsonb,                     -- full phone.com payload, for forensics

  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

comment on table call_logs is
  'One row per phone.com call across the six SA studios. Audio archived to the '
  'call-recordings Storage bucket at recording_storage_path. Retention policy for '
  'audio vs transcript is TBD — do not build purge jobs until it is decided.';
comment on column call_logs.remote_number_e164 is
  'The non-studio party (member/prospect), E.164. Join to members via '
  'normalize_us_phone(members.phone).';

create trigger call_logs_updated_at
  before update on call_logs
  for each row execute function set_updated_at();

create index call_logs_started_at_idx        on call_logs (started_at desc);
create index call_logs_studio_started_idx    on call_logs (studio_code, started_at desc);
create index call_logs_remote_number_idx     on call_logs (remote_number_e164);
create index call_logs_member_idx            on call_logs (member_id) where member_id is not null;

-- Worker queues (partial indexes keep them cheap):
create index call_logs_download_pending_idx on call_logs (started_at desc)
  where recording_available and recording_storage_path is null;
create index call_logs_transcribe_pending_idx on call_logs (started_at)
  where recording_storage_path is not null and transcription_status = 'pending';

-- -----------------------------------------------------------------------------
-- call_transcripts: diarized transcript per call. Multiple rows per call are
-- allowed (re-runs with a better engine/model); exactly one is is_current.
-- -----------------------------------------------------------------------------
create table call_transcripts (
  id                     uuid primary key default gen_random_uuid(),
  call_log_id            uuid not null references call_logs (id) on delete cascade,
  engine                 text not null,           -- 'deepgram', 'assemblyai', 'whisperx', ...
  engine_version         text,
  language               text not null default 'en',
  status                 text not null default 'complete'
    check (status in ('complete', 'failed')),

  transcript_text        text,                    -- full plain text, for search/review
  segments               jsonb,                   -- [{speaker, start_s, end_s, text, confidence}]
  speaker_map            jsonb,                   -- {"spk_0": "staff", "spk_1": "member"}
  word_count             integer,
  audio_duration_seconds numeric,
  avg_confidence         numeric,
  error                  text,

  is_current             boolean not null default true,
  created_at             timestamptz not null default now()
);

comment on table call_transcripts is
  'Transcription output only. "Human touch" QA scoring belongs in a later '
  'call_reviews table keyed to call_log_id, not here.';

create unique index call_transcripts_current_uq on call_transcripts (call_log_id)
  where is_current;
create index call_transcripts_call_idx on call_transcripts (call_log_id);
create index call_transcripts_fts_idx on call_transcripts
  using gin (to_tsvector('english', coalesce(transcript_text, '')));

-- -----------------------------------------------------------------------------
-- RLS: deny-all for anon/authenticated. The pipeline (webhook handler, sweep,
-- workers) runs with the service-role key, which bypasses RLS. Add read
-- policies deliberately when a review UI exists — call audio/transcripts are
-- sensitive member data.
-- -----------------------------------------------------------------------------
alter table phone_extensions enable row level security;
alter table call_logs        enable row level security;
alter table call_transcripts enable row level security;
