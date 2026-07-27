#!/usr/bin/env node
/**
 * Sync phone.com extensions into the phone_extensions attribution table.
 *
 * phone.com is the source of truth. Name each extension in the control panel
 * to this convention and the sync does the rest:
 *
 *   "<STUDIO> <ROLE> - <Staff Name>"
 *
 *   STUDIO: SO AH LC PO LO SB HQ      (HQ = owners/corporate, migration 002)
 *   ROLE:   MGR TSA OWNER DESK        (DESK = front-desk ring group, no name)
 *
 * Examples: "SO MGR - Jane Doe", "AH TSA - Kayla Smith", "LC DESK",
 *           "HQ OWNER - Pat Rivera". The separator is optional; "-", "–", ":"
 *           or whitespace all work.
 *
 * What a run does:
 *   - Upserts every convention-named extension (id, number, studio, staff, role).
 *   - Lists extensions that don't match the convention (rename and re-run).
 *   - Marks table rows active=false when the extension no longer exists on
 *     phone.com (offboarding). Historical call_logs rows keep their FK.
 *
 * Re-run after any staff change — or cron it ahead of the nightly sweep.
 *
 * Usage: node sync-extensions.mjs [--dry-run]
 *
 * Env: PHONECOM_VOIP_ID, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and either
 *      PHONECOM_ACCESS_TOKEN or PHONECOM_CLIENT_ID + PHONECOM_CLIENT_SECRET.
 */

import { createClient } from '@supabase/supabase-js';
import { API_BASE, fetchWithRetry, pick, requireEnv, sleep } from './lib/phonecom.mjs';

const VOIP_ID = requireEnv('PHONECOM_VOIP_ID');
const supabase = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});
const dryRun = process.argv.includes('--dry-run');

const PAGE_SIZE = 100;
const MAX_PAGES = 50;

const NAME_RE = /^(SO|AH|LC|PO|LO|SB|HQ)\s+(MGR|TSA|OWNER|DESK)\b(?:\s*[-–—:]?\s*(.+))?$/i;
const ROLE_MAP = { MGR: 'manager', TSA: 'tsa', OWNER: 'owner', DESK: 'front_desk' };

/**
 * Page through the account's extensions.
 * Same VERIFY caveat as the sweep's list call: limit/offset are the common
 * phone.com v4 pagination params but unconfirmed against a live response.
 */
async function* listExtensions() {
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${API_BASE}/accounts/${VOIP_ID}/extensions`);
    url.searchParams.set('limit', String(PAGE_SIZE));
    url.searchParams.set('offset', String(offset));
    const res = await fetchWithRetry(url);
    if (!res.ok) throw new Error(`extensions list failed: ${res.status} ${await res.text()}`);
    const body = await res.json();
    const items = body.items ?? body.data ?? [];
    yield* items;
    if (items.length < PAGE_SIZE) return;
    offset += items.length;
    await sleep(250);
  }
  throw new Error(`Exceeded ${MAX_PAGES} pages — pagination broken?`);
}

async function main() {
  if (dryRun) console.log('(dry run — no writes)');

  const matched = new Map(); // extension_id -> row
  const unmatched = [];
  for await (const ext of listExtensions()) {
    const id = String(pick(ext, ['id', 'extension_id']) ?? '');
    if (!id) continue;
    const number = pick(ext, ['extension', 'number', 'extension_number']);
    const name = String(pick(ext, ['name', 'full_name', 'label']) ?? '').trim();
    const m = name.match(NAME_RE);
    if (!m) {
      unmatched.push({ id, number, name });
      continue;
    }
    matched.set(id, {
      extension_id: id,
      extension_number: number != null ? String(number) : null,
      studio_code: m[1].toUpperCase(),
      staff_role: ROLE_MAP[m[2].toUpperCase()],
      staff_name: m[3]?.trim() || null,
      active: true,
    });
  }

  const rows = [...matched.values()].sort((a, b) =>
    `${a.studio_code}${a.staff_role}`.localeCompare(`${b.studio_code}${b.staff_role}`),
  );
  console.log(`\n${rows.length} extensions match the convention:`);
  for (const r of rows) {
    console.log(
      `  ${r.studio_code.padEnd(2)}  ${r.staff_role.padEnd(10)}  ` +
        `${(r.staff_name ?? '—').padEnd(24)}  ext ${r.extension_number ?? '?'}  (id ${r.extension_id})`,
    );
  }

  if (!dryRun && rows.length > 0) {
    const { error } = await supabase
      .from('phone_extensions')
      .upsert(rows, { onConflict: 'extension_id' });
    if (error) throw new Error(`phone_extensions upsert failed: ${error.message}`);
  }

  if (unmatched.length > 0) {
    console.log(`\n${unmatched.length} extensions do NOT match — rename in the control panel and re-run:`);
    for (const u of unmatched) {
      console.log(`  "${u.name}"  ext ${u.number ?? '?'}  (id ${u.id})`);
    }
  }

  // Offboarding: deactivate table rows whose extension is gone from phone.com.
  // Unmatched-but-present extensions are NOT deactivated (they may have been
  // mapped by hand); they're only reported above.
  const onPhonecom = new Set([...matched.keys(), ...unmatched.map((u) => u.id)]);
  const { data: existing, error: readError } = await supabase
    .from('phone_extensions')
    .select('extension_id, staff_name, active');
  if (readError) throw new Error(`phone_extensions read failed: ${readError.message}`);
  const departed = existing.filter((r) => r.active && !onPhonecom.has(r.extension_id));
  if (departed.length > 0) {
    console.log(`\n${departed.length} rows no longer exist on phone.com -> marking inactive:`);
    for (const d of departed) console.log(`  ${d.staff_name ?? d.extension_id}`);
    if (!dryRun) {
      const { error } = await supabase
        .from('phone_extensions')
        .update({ active: false })
        .in('extension_id', departed.map((d) => d.extension_id));
      if (error) throw new Error(`deactivate failed: ${error.message}`);
    }
  }

  console.log(
    `\nSync complete: ${rows.length} upserted, ${unmatched.length} unmatched, ${departed.length} deactivated` +
      (dryRun ? ' (dry run — nothing written)' : ''),
  );
}

main().catch((err) => {
  console.error(`Sync failed: ${err.stack || err}`);
  process.exit(1);
});
