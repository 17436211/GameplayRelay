import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { hash as digest } from '../dist/data.js';

const REVISION = /^[0-9a-f]{64}$/u;
const fail = message => { throw new Error(message); };
export function auditTrialUpgrade(before, after, plan) {
  if (![before?.revision, after?.revision, plan?.base_revision, plan?.target_revision].every(x => typeof x === 'string' && REVISION.test(x)) ||
      before.revision !== plan.base_revision || after.revision !== plan.target_revision)
    fail('Export revisions do not match the migration plan.');
  const old = before.stream, migrated = after.stream;
  if (!old || !migrated || typeof plan.project_id !== 'string' || old.project_id !== plan.project_id || migrated.project_id !== plan.project_id ||
      !Array.isArray(old.events) || !Array.isArray(migrated.events))
    fail('Exported streams are missing or belong to another project.');
  if (digest(old) !== before.revision || digest(migrated) !== after.revision) fail('Export stream checksum differs from its revision.');
  if (old.schema_version !== plan.from_schema || migrated.schema_version !== plan.to_schema ||
      migrated.projection_version !== plan.projection_version || migrated.events.length !== plan.events)
    fail('Export format or event count differs from the plan.');
  const mismatch = old.events.findIndex((event, i) => !isDeepStrictEqual(event, migrated.events[i]));
  if (mismatch !== -1) fail(`Existing event changed or disappeared at position ${mismatch + 1}.`);
  const extra = migrated.events.slice(old.events.length);
  if (extra.length > 1 || extra.some(event => event?.type !== 'compatibility_guard' ||
      event.source_ref?.uri !== 'relay:compatibility' || event.source_ref?.anchor !== `original-revision:${before.revision}`))
    fail('Migration added an unexpected event.');
  const by_type = Object.fromEntries(Object.entries(old.events.reduce((counts, event) => {
    counts[event.type] = (counts[event.type] ?? 0) + 1; return counts;
  }, Object.create(null))).sort(([a], [b]) => a.localeCompare(b, 'en')));
  return { status: 'pass', project_id: plan.project_id, from_revision: before.revision, to_revision: after.revision,
    preserved_events: old.events.length, migration_guards_added: extra.length, by_type };
}

function read(file) {
  const st = statSync(file);
  if (!st.isFile() || st.size > 40 * 1024 * 1024) fail('Audit input must be a regular JSON file no larger than 40 MiB.');
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 3) fail('Usage: node audit-trial-upgrade.mjs BEFORE_EXPORT AFTER_EXPORT UPGRADE_PLAN');
    console.log(JSON.stringify(auditTrialUpgrade(...args.map(read))));
  } catch (error) {
    console.log(JSON.stringify({ status: 'fail', error: error.message }));
    process.exitCode = 1;
  }
}
