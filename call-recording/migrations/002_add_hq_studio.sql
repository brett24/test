-- Owners aren't tied to a single studio: give them a corporate 'HQ' bucket in
-- the studio_code enum. Owner calls land in call_logs with studio_code = 'HQ';
-- for per-studio reporting, re-attribute those via the matched member's home
-- studio at analysis time.
--
-- Kept as its own migration on purpose: ALTER TYPE ... ADD VALUE may run
-- inside a transaction (PG12+) but the new value cannot be USED in the same
-- transaction, so any seed/backfill referencing 'HQ' must live in a later
-- migration.
alter type studio_code add value if not exists 'HQ';
