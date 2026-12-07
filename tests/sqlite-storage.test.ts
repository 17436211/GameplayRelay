import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../src/builder.ts';
import { canonical, hash } from '../src/data.ts';
import { SqliteProjectStore } from '../src/sqlite-store.ts';
import { Store, PROJECTION_VERSION, compileSnapshot } from '../src/store.ts';
import { CLI_VERSION, SQLITE_CURRENT_SENTINEL } from '../src/version.ts';
import { code, fileDigest, fixture, now, source, state } from './batch2-helpers.ts';

const cliEntryPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

async function loadV050Store() {
  const origin = JSON.parse(fs.readFileSync(new URL('fixtures/v050-cli/origin.json', import.meta.url), 'utf8'));
  for (const [name, expected] of Object.entries(origin.sha256 as Record<string, string>)) {
    const actual = createHash('sha256')
      .update(fs.readFileSync(new URL(`fixtures/v050-cli/${name}`, import.meta.url)))
      .digest('hex');
    assert.equal(actual, expected, `Frozen v0.5.0 fixture mismatch on ${name}`);
  }
  const mod = await import(new URL('fixtures/v050-cli/store.js', import.meta.url).href);
  return mod.Store as typeof Store;
}

test('0.5.0 file stores require upgrade before a new append or full write', async t => {
  const s = fixture(t);
  const OldStore = await loadV050Store();
  const old = new OldStore(s.store.root);
  const plan = old.planUpgrade(s.id);
  old.upgrade(s.id, {
    base_revision: plan.base_revision, plan_id: plan.plan_id, authorization: s.auth('upgrade_memory'),
    entry_confirmation: { ...old.cliEntry(), source_ref: source },
  });
  const { revision, stream } = old.exportStream(s.id);
  const prepared = old.prepare(s.id, {
    request_id: 'legacy-status', base_revision: revision, authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-v2', status_id: 'implemented', reason: 'test', source_ref: source }],
  });
  const before = fileDigest(s.projectDir);
  assert.throws(() => s.store.append(s.id, prepared), code('UPGRADE_REQUIRED'));
  assert.throws(() => s.store.write(s.id, {
    base_revision: revision, authorization: prepared.authorization, stream: { ...stream, events: [...stream!.events, ...prepared.events] },
  }), code('UPGRADE_REQUIRED'));
  assert.equal(fileDigest(s.projectDir), before);
});

test('SQLite record and history maps handle IDs that match Object properties', t => {
  const s = fixture(t);
  s.upgrade();
  const quote = 'history constructor and toString';
  const result = s.store.history(s.id, { raw_task: quote, quote, ids: ['constructor', 'toString'] }) as { records: { missing?: boolean }[] };
  assert.deepEqual(result.records.map(record => record.missing), [true, true]);
  const sqlite = new SqliteProjectStore(s.projectDir, s.id, p => p, compileSnapshot);
  const before = sqlite.pinnedMemoryReader();
  assert.throws(() => before.readRecord('constructor'), /Current record constructor missing from pinned records_map/);

  const ids = ['constructor', 'toString'];
  for (const id of ids) {
    s.append([{ id: `event-${id}`, at: now, type: 'record_state', source_ref: source, state: state(id) }]);
  }
  const after = sqlite.pinnedMemoryReader();
  const { entries } = sqlite.readPinnedHistory(ids);
  for (const id of ids) {
    assert.equal(after.readRecord(id).id, id);
    assert.deepEqual(entries.get(id)?.map(version => version.event_id), [`event-${id}`]);
  }
  sqlite.verifyRevision(after.revision);
  s.append([{ id: 'replace-state', at: now, type: 'record_state', replaces: 'constructor', source_ref: source, state: state('next-state') }]);
  const updated = sqlite.pinnedMemoryReader();
  assert.equal(sqlite.readPinnedHistory(['constructor']).entries.get('constructor')?.at(-1)?.replaced_by, 'next-state');
  assert.equal(updated.readRecord('next-state').id, 'next-state');
  assert.equal(updated.readRecord('toString').id, 'toString');
  sqlite.verifyRevision(updated.revision);
});

test('Windows migration opens both staged and final SQLite files beyond MAX_PATH', { skip: process.platform !== 'win32' }, t => {
  const s = fixture(t);
  let root = s.dir;
  while (root.length < 255) root = path.join(root, 'long-storage-path');
  const store = new Store(root);
  store.register(s.id, s.workspace);
  const project = path.join(root, 'projects', s.id);
  fs.cpSync(path.join(s.projectDir, 'revisions'), path.join(project, 'revisions'), { recursive: true });
  fs.copyFileSync(path.join(s.projectDir, 'CURRENT'), path.join(project, 'CURRENT'));
  const plan = store.planUpgrade(s.id);
  const result = store.upgrade(s.id, {
    base_revision: plan.base_revision, plan_id: plan.plan_id, authorization: s.auth('upgrade_memory'),
    entry_confirmation: { ...store.cliEntry(), source_ref: source },
  });
  assert.equal(store.exportStream(s.id).revision, result.revision);
});

test('branched revision lineage reconstructs divergent streams [A,G] and [A,B] independently and preserves existing guards', t => {
  const s = fixture(t);
  // Seed a v0.5.0-like stream that ALREADY has a compatibility_guard [A]
  const baseEvents = s.store.exportStream(s.id).stream!.events;
  const existingGuard = {
    id: 'existing-guard-verbatim',
    type: 'compatibility_guard' as const,
    minimum_cli_version: '0.5.0',
    source_ref: { uri: 'relay:compatibility', anchor: 'original-guard-anchor', quote: 'keep verbatim' },
  };
  const preStore = new Store(path.join(s.dir, 'branch-store'));
  preStore.register(s.id, s.workspace);
  const revA = preStore.write(s.id, {
    base_revision: null,
    authorization: s.auth('write_memory'),
    stream: {
      schema_version: '0.3',
      projection_version: 'memory-0.5.0',
      project_id: s.id,
      events: [...baseEvents, existingGuard],
    },
  }).revision;

  // Upgrade [A] -> R_upg (existing compatibility_guard must stay verbatim; no second guard added)
  const plan = preStore.planUpgrade(s.id);
  const upg = preStore.upgrade(s.id, {
    base_revision: plan.base_revision,
    plan_id: plan.plan_id,
    authorization: s.auth('upgrade_memory'),
    entry_confirmation: { ...preStore.cliEntry(), source_ref: source },
  });
  const upgradedStream = preStore.exportStream(s.id).stream!;
  assert.equal(upgradedStream.projection_version, PROJECTION_VERSION);
  assert.deepEqual(upgradedStream.events, [...baseEvents, existingGuard]);

  // Now test divergent sibling branches directly inside SQLite:
  // From R_upg, append B1 -> R_branch1; switch back to R_upg and append B2 -> R_branch2!
  const p1 = preStore.prepare(s.id, {
    request_id: 'branch-1',
    base_revision: upg.revision,
    authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-v2', status_id: 'partially_implemented', reason: 'Branch 1 work', source_ref: source }],
  });
  const branch1 = preStore.append(s.id, p1);

  const projectDir = path.join(preStore.root, 'projects', s.id);
  const sqlite = new SqliteProjectStore(projectDir, s.id, p => p, compileSnapshot);
  sqlite.switchCurrentRevisionInSqlite(upg.revision);
  assert.equal(preStore.snapshot(s.id).revision, upg.revision);

  const p2 = preStore.prepare(s.id, {
    request_id: 'branch-2',
    base_revision: upg.revision,
    authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-drag', status_id: 'implemented', reason: 'Branch 2 work', source_ref: source }],
  });
  const branch2 = preStore.append(s.id, p2);
  assert.notEqual(branch1.revision, branch2.revision);

  // Both divergent revisions R_branch1 and R_branch2 must reconstruct their exact distinct streams!
  const stream1 = sqlite.exportStream(branch1.revision).stream;
  const stream2 = sqlite.exportStream(branch2.revision).stream;
  assert.equal(hash(stream1), branch1.revision);
  assert.equal(hash(stream2), branch2.revision);
  assert.equal((stream1.events.at(-1) as any).requirement_version_id, 'layout-v2');
  assert.equal((stream2.events.at(-1) as any).requirement_version_id, 'layout-drag');

  // Also verify [A] -> upgrade [A,G] -> rollback [A] -> write [A,B] on a fresh v0.1 store
  const s2 = fixture(t);
  const upg2 = s2.upgrade();
  s2.store.rollbackUpgrade(s2.id, {
    backup_id: upg2.backup_id!,
    base_revision: upg2.revision,
    authorization: s2.auth('rollback_upgrade'),
  });
  assert.equal(s2.store.snapshot(s2.id).revision, s2.meta.revision);
  const biz = s2.append([{ id: 'post-rollback-biz', at: now, type: 'record_state', source_ref: source, state: state('biz-state') }]);
  assert.notEqual(biz.revision, upg2.revision);
  assert.equal(s2.store.exportStream(s2.id).stream!.events.at(-1)?.id, 'post-rollback-biz');
  assert.ok(revA);
});

test('pinned reads keep manifest, Module, records, history and derived indexes on the same revision across concurrent commits', t => {
  const s = fixture(t);
  s.upgrade();
  const baseCapture = Object.fromEntries(
    ['requirements', 'states', 'decisions', 'questions', 'knowledge', 'pointers', 'cr_statuses'].map(k => [
      k,
      { status: 'unchanged', reason: 'checked' },
    ])
  );
  const p1 = s.store.prepare(s.id, {
    request_id: 'seed-pinned',
    base_revision: s.store.snapshot(s.id).revision,
    authorization: s.auth('write_memory'),
    changes: [
      { type: 'record_state', state: state('state-v1-only'), source_ref: source },
      {
        type: 'put_knowledge',
        expected_version: null,
        source_ref: source,
        knowledge: {
          id: 'k-pin',
          summary: 'v1 knowledge summary',
          scopes: [{ feature_id: 'observatory', module_id: 'layout' }],
          requirement_refs: [{ key: 'layout-v1', version_id: 'layout-v2' }],
          source_ref: source,
          code_refs: [],
          kind: 'architecture',
          body: 'v1 body content',
          applies_when: ['v1'],
          not_for: [],
          aliases: [],
          evidence: { kind: 'user_confirmed', source_ref: source, observed_at: null },
        },
      },
      {
        type: 'put_task',
        expected_version: null,
        source_ref: source,
        task: {
          id: 'task-pin',
          summary: 'v1 task',
          scopes: [{ feature_id: 'observatory', module_id: 'layout' }],
          requirement_refs: [{ key: 'layout-v1', version_id: 'layout-v2' }],
          source_ref: source,
          code_refs: [],
          status: 'active',
          goal: 'test pinning',
          last_completed: [],
          in_progress: 'step 1',
          next_action: 'step 2',
          preconditions: [],
          record_refs: [{ id: 'k-pin', version: 1 }],
          capture: { ...baseCapture, knowledge: { status: 'changed', reason: 'added k-pin' }, states: { status: 'changed', reason: 'added state-v1-only' } },
        },
      },
      { type: 'select_task', task_id: 'task-pin', expected_task_id: null, source_ref: source },
    ],
  });
  const rev1 = s.store.append(s.id, p1).revision;

  // Take pinned snapshot and pinned SQLite reader BEFORE rev2 is committed
  const snap1 = s.store.snapshot(s.id);
  const sqlite = new SqliteProjectStore(s.projectDir, s.id, p => p, compileSnapshot);
  const pinnedReader = sqlite.pinnedMemoryReader(true);
  const deferredSnapshot = s.store.snapshot(s.id);
  const deferredReader = sqlite.pinnedMemoryReader(true);

  // Now commit rev2 modifying knowledge, module state, and history!
  const p2 = s.store.prepare(s.id, {
    request_id: 'update-pinned',
    base_revision: rev1,
    authorization: s.auth('write_memory'),
    changes: [
      {
        type: 'put_knowledge',
        expected_version: 1,
        source_ref: source,
        knowledge: {
          id: 'k-pin',
          summary: 'v2 knowledge summary',
          scopes: [{ feature_id: 'observatory', module_id: 'layout' }],
          requirement_refs: [{ key: 'layout-v1', version_id: 'layout-v2' }],
          source_ref: source,
          code_refs: [],
          kind: 'architecture',
          body: 'v2 updated body content',
          applies_when: ['v2'],
          not_for: [],
          aliases: [],
          evidence: { kind: 'user_confirmed', source_ref: source, observed_at: null },
        },
      },
      {
        type: 'record_state',
        source_ref: source,
        state: {
          id: 'state-v2-only',
          feature_id: 'observatory',
          module_id: 'layout',
          requirement_id: 'layout-v2',
          summary: 'New state added in rev2',
          source_ref: source,
          observed_at: now,
          verification_status: 'implemented_unverified',
          verification: [],
        },
      },
    ],
  });
  const rev2 = s.store.append(s.id, p2).revision;
  assert.notEqual(rev1, rev2);

  // Pinned snap1 & pinnedReader MUST still read pure rev1 without mixing rev2!
  const mod1 = snap1.readModule('observatory', 'layout');
  assert.equal(mod1.states.some(st => st.id === 'state-v2-only'), false);
  const rec1 = pinnedReader.readRecord('k-pin');
  assert.equal(rec1.version, 1);
  assert.equal(rec1.summary, 'v1 knowledge summary');

  // Fresh reader sees rev2
  const rec2 = s.store.records(s.id, { ids: ['k-pin'] }).items[0];
  assert.equal(rec2.version, 2);
  assert.equal(rec2.summary, 'v2 knowledge summary');

  const plan = s.store.planCompact(s.id);
  s.store.compact(s.id, { plan_id: plan.plan_id, base_revision: rev2, authorization: s.auth('manage_project') });
  const compacted = fileDigest(s.projectDir);
  assert.deepEqual(deferredSnapshot.readModule('observatory', 'layout'), mod1);
  assert.deepEqual(deferredReader.readRecord('k-pin'), rec1);
  assert.equal(fileDigest(s.projectDir), compacted);
});

test('migration interruption when memory.db is in place before CURRENT switches recovers or rejects corruption', async t => {
  const OldStore = await loadV050Store();
  const s = fixture(t);
  const old = new OldStore(s.store.root);
  const oldPlan = old.planUpgrade(s.id);
  old.upgrade(s.id, {
    base_revision: oldPlan.base_revision,
    plan_id: oldPlan.plan_id,
    authorization: s.auth('upgrade_memory'),
    entry_confirmation: { ...old.cliEntry(), source_ref: source },
  });
  const v050Rev = old.snapshot(s.id).revision!;

  // Interrupt 0.6.0 upgrade right before CURRENT is switched (memory.db is already renamed into place!)
  const plan = s.store.planUpgrade(s.id);
  const req = {
    base_revision: plan.base_revision,
    plan_id: plan.plan_id,
    authorization: s.auth('upgrade_memory'),
    entry_confirmation: s.entry,
  };
  s.store.beforeCommit = () => {
    throw new Error('interrupted after memory.db rename before CURRENT switch');
  };
  assert.throws(() => s.store.upgrade(s.id, req), /interrupted after memory\.db rename/);
  s.store.beforeCommit = undefined;

  // Verify memory.db IS in place while CURRENT still points to v050Rev
  const dbPath = path.join(s.projectDir, 'memory.db');
  assert.equal(fs.existsSync(dbPath), true);
  assert.equal(fs.readFileSync(path.join(s.projectDir, 'CURRENT'), 'utf8').trim(), v050Rev);
  assert.equal(old.snapshot(s.id).revision, v050Rev);
  assert.equal(s.store.snapshot(s.id).revision, v050Rev);

  // Subcase A: Corrupt the orphan memory.db -> retry MUST fail closed with CORRUPT_STORE and leave CURRENT untouched!
  const backupBytes = fs.readFileSync(dbPath);
  {
    const db = new DatabaseSync(dbPath);
    db.exec("UPDATE store_meta SET value = 'wrong' WHERE key = 'project_id'");
    db.close();
  }
  assert.throws(() => s.store.upgrade(s.id, req), code('CORRUPT_STORE'));
  assert.equal(fs.readFileSync(path.join(s.projectDir, 'CURRENT'), 'utf8').trim(), v050Rev);

  // Subcase B: Restore valid orphan memory.db -> retry recognizes, verifies, and completes switching CURRENT!
  fs.writeFileSync(dbPath, backupBytes);
  const completed = s.store.upgrade(s.id, req);
  assert.equal(completed.revision, plan.target_revision);
  assert.equal(fs.readFileSync(path.join(s.projectDir, 'CURRENT'), 'utf8').trim(), SQLITE_CURRENT_SENTINEL);
  assert.equal(s.store.snapshot(s.id).revision, plan.target_revision);
});

test('audit receipts: lost-response retry succeeds, same ID different payload rejects, and 0.5.0 uncommitted orphan receipt never causes false success', async t => {
  const OldStore = await loadV050Store();
  const s = fixture(t);
  const old = new OldStore(s.store.root);
  const oldPlan = old.planUpgrade(s.id);
  old.upgrade(s.id, {
    base_revision: oldPlan.base_revision,
    plan_id: oldPlan.plan_id,
    authorization: s.auth('upgrade_memory'),
    entry_confirmation: { ...old.cliEntry(), source_ref: source },
  });
  const rev0 = old.snapshot(s.id).revision!;

  // 1) Committed receipt in 0.5.0 that FIRST crashed in beforeCommit (creating duplicate request_id files in audits/!)
  const prepRetried = old.prepare(s.id, {
    request_id: 'legacy-retried',
    base_revision: rev0,
    authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-v2', status_id: 'not_implemented', reason: 'initial', source_ref: source }],
  });
  old.beforeCommit = () => {
    throw new Error('crash 1');
  };
  assert.throws(() => old.append(s.id, prepRetried), /crash 1/);
  old.beforeCommit = undefined;
  const rev1 = old.append(s.id, prepRetried).revision;

  // 2) Purely UNCOMMITTED orphan receipt in 0.5.0 (crashed before CURRENT switch, never retried before upgrade!)
  const prepOrphan = old.prepare(s.id, {
    request_id: 'legacy-orphan',
    base_revision: rev1,
    authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-drag', status_id: 'implemented', reason: 'never committed', source_ref: source }],
  });
  old.beforeCommit = () => {
    throw new Error('crash orphan');
  };
  assert.throws(() => old.append(s.id, prepOrphan), /crash orphan/);
  old.beforeCommit = undefined;

  // Upgrade from 0.5.0 -> 0.6.0 (Note: since rev1 already had a compatibility_guard, target_revision === rev1!)
  const upgPlan = s.store.planUpgrade(s.id);
  const upg = s.store.upgrade(s.id, {
    base_revision: upgPlan.base_revision,
    plan_id: upgPlan.plan_id,
    authorization: s.auth('upgrade_memory'),
    entry_confirmation: s.entry,
  });

  // Verify audit_log imported legacy-retried with committed=1 and legacy-orphan with committed=0
  {
    const db = new DatabaseSync(path.join(s.projectDir, 'memory.db'), { readOnly: true });
    const orphanRows = db.prepare('SELECT committed FROM audit_log WHERE request_id = ?').all('legacy-orphan') as { committed: number }[];
    assert.equal(orphanRows.length, 1);
    assert.equal(orphanRows[0].committed, 0);
    const retriedRows = db.prepare('SELECT committed FROM audit_log WHERE request_id = ?').all('legacy-retried') as { committed: number }[];
    assert.equal(retriedRows.length, 2);
    assert.ok(retriedRows.some(r => r.committed === 1));
    db.close();
  }

  // Case A: Committed request retried -> idempotent changed: false
  const retryCommitted = s.store.append(s.id, prepRetried);
  assert.equal(retryCommitted.changed, false);
  assert.equal(retryCommitted.committed_revision, rev1);

  // Case B: Reusing legacy-orphan or legacy-retried request_id with DIFFERENT payload -> REQUEST_ID_REUSED!
  assert.throws(
    () =>
      s.store.append(s.id, {
        ...prepOrphan,
        base_revision: upg.revision,
        events: [{ ...prepOrphan.events[0], reason: 'tampered reason' } as any],
      }),
    code('REQUEST_ID_REUSED')
  );

  // Case C: Uncommitted orphan receipt NEVER produces a false { changed: false } success!
  // Because base_revision changed from rev1 to upg.revision, submitting prepOrphan verbatim MUST fail with STALE_REVISION (not false success!).
  assert.throws(() => s.store.append(s.id, prepOrphan), code('STALE_REVISION'));
  assert.equal(s.store.overview(s.id, { requirement_key: 'layout-drag' }).items[0].cr_status, null);

  // Even if an orphan committed=0 row has base_revision === current_revision and matching request_digest, it commits for real (changed: true)!
  const nativePrep = s.store.prepare(s.id, {
    request_id: 'synthetic-uncommitted-at-head',
    base_revision: upg.revision,
    authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-drag', status_id: 'implemented', reason: 'real commit', source_ref: source }],
  });
  {
    const normalizedInput = { ...nativePrep };
    const digest = hash(normalizedInput);
    const db = new DatabaseSync(path.join(s.projectDir, 'memory.db'));
    db.prepare(
      'INSERT INTO audit_log (token, request_id, request_digest, revision, base_revision, committed, recorded_at, authorization_json) VALUES (?, ?, ?, ?, ?, 0, ?, ?)'
    ).run('orphan-head-token', nativePrep.request_id, digest, 'f'.repeat(64), upg.revision, now, canonical(nativePrep.authorization));
    db.close();
  }
  const realCommit = s.store.append(s.id, nativePrep);
  assert.equal(realCommit.changed, true);
  assert.equal(s.store.overview(s.id, { requirement_key: 'layout-drag' }).items[0].cr_status?.status_id, 'implemented');

  // Native 0.6.0 lost-response retry & different-payload rejection
  assert.deepEqual(s.store.append(s.id, nativePrep), {
    revision: realCommit.revision,
    committed_revision: realCommit.revision,
    changed: false,
  });
  assert.throws(
    () =>
      s.store.append(s.id, {
        ...nativePrep,
        events: [{ ...nativePrep.events[0], reason: 'different' } as any],
      }),
    code('REQUEST_ID_REUSED')
  );
});

test('lossless compact preserves pinned revisions and protects 0.5.0 rollback window (both retained layout and reverse materialization)', async t => {
  const OldStore = await loadV050Store();
  const s = fixture(t);
  const old = new OldStore(s.store.root);
  const oldPlan = old.planUpgrade(s.id);
  old.upgrade(s.id, {
    base_revision: oldPlan.base_revision,
    plan_id: oldPlan.plan_id,
    authorization: s.auth('upgrade_memory'),
    entry_confirmation: { ...old.cliEntry(), source_ref: source },
  });

  // Create 3 committed legacy revisions + 1 uncommitted orphan receipt in 0.5.0
  const legacyPreps: ReturnType<typeof old.prepare>[] = [];
  const legacyRevs: string[] = [];
  for (let i = 1; i <= 3; i++) {
    const p = old.prepare(s.id, {
      request_id: `old-step-${i}`,
      base_revision: old.snapshot(s.id).revision,
      authorization: s.auth('write_memory'),
      changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-v2', status_id: 'partially_implemented', reason: `step ${i}`, source_ref: source }],
    });
    legacyPreps.push(p);
    legacyRevs.push(old.append(s.id, p).revision);
  }
  const lastV050Rev = old.snapshot(s.id).revision!;
  const orphanPrep = old.prepare(s.id, {
    request_id: 'old-step-orphan',
    base_revision: lastV050Rev,
    authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-drag', status_id: 'implemented', reason: 'interrupted v050 append', source_ref: source }],
  });
  old.beforeCommit = () => {
    throw new Error('interrupted v050 append');
  };
  assert.throws(() => old.append(s.id, orphanPrep), /interrupted v050 append/);
  old.beforeCommit = undefined;
  assert.ok(fs.readdirSync(path.join(s.projectDir, 'revisions')).length >= 5);

  // Upgrade to 0.6.0
  const upg = s.upgrade();
  assert.throws(() => old.snapshot(s.id));

  // 1) Default compact-plan / compact while rollback window is OPEN: retains revisions/<lastV050Rev> AND audits/*.json!
  const cPlan1 = s.store.planCompact(s.id);
  assert.equal(cPlan1.legacy_rollback_window_open, true);
  assert.equal(cPlan1.retained_legacy_revision, lastV050Rev);
  assert.equal(cPlan1.removable_legacy_audits, 0);
  assert.ok(cPlan1.removable_legacy_revisions >= 4);

  const cRes1 = s.store.compact(s.id, {
    base_revision: cPlan1.base_revision,
    plan_id: cPlan1.plan_id,
    authorization: s.auth('manage_project'),
  });
  assert.equal(cRes1.lossless, true);
  assert.equal(cRes1.removed_legacy_audits, 0);
  assert.deepEqual(fs.readdirSync(path.join(s.projectDir, 'revisions')), [lastV050Rev]);
  assert.ok(fs.readdirSync(path.join(s.projectDir, 'audits')).length >= 4);

  // Rollback to 0.5.0 -> restores audit-referenced historical revisions so BOTH 0.5.0 and 0.6.0 preserve old request receipts!
  s.store.rollbackUpgrade(s.id, {
    backup_id: upg.backup_id!,
    base_revision: upg.revision,
    authorization: s.auth('rollback_upgrade'),
  });
  assert.equal(old.snapshot(s.id).revision, lastV050Rev);
  assert.equal(old.overview(s.id, { requirement_key: 'layout-v1' }).items[0].cr_status?.reason, 'step 3');
  // Verify committed legacy receipt retry & reuse protection in BOTH 0.5.0 and 0.6.0 after default compact + rollback!
  assert.deepEqual(old.append(s.id, legacyPreps[0]), {
    revision: lastV050Rev,
    committed_revision: legacyRevs[0],
    changed: false,
  });
  assert.deepEqual(s.store.append(s.id, legacyPreps[1]), {
    revision: lastV050Rev,
    committed_revision: legacyRevs[1],
    changed: false,
  });
  assert.throws(
    () => old.append(s.id, { ...legacyPreps[0], events: [{ ...legacyPreps[0].events[0], reason: 'tampered' } as any] }),
    code('REQUEST_ID_REUSED')
  );
  assert.throws(
    () => old.append(s.id, { ...orphanPrep, events: [{ ...orphanPrep.events[0], reason: 'tampered' } as any] }),
    code('REQUEST_ID_REUSED')
  );

  // 2) Re-upgrade to 0.6.0, run compact with prune_legacy_layout: true via CLI (deleting revisions/ AND audits/), then rollback via reverse materialization!
  const upg2 = s.upgrade();
  const planIn = path.join(s.dir, 'compact-plan-in.json');
  fs.writeFileSync(planIn, JSON.stringify({ prune_legacy_layout: true }));
  const cliPlanRun = spawnSync(
    process.execPath,
    [cliEntryPath, 'compact-plan', '--store', s.store.root, '--project', s.id, '--input', planIn],
    { encoding: 'utf8' }
  );
  assert.equal(cliPlanRun.status, 0, cliPlanRun.stdout + cliPlanRun.stderr);
  const cPlan2 = JSON.parse(cliPlanRun.stdout);
  assert.equal(cPlan2.prune_legacy_layout, true);
  assert.ok(cPlan2.removable_legacy_audits >= 4);
  assert.ok(cPlan2.consequences.some((msg: string) => msg.includes(lastV050Rev)));

  const compactIn = path.join(s.dir, 'compact-in.json');
  fs.writeFileSync(
    compactIn,
    JSON.stringify({
      base_revision: cPlan2.base_revision,
      plan_id: cPlan2.plan_id,
      prune_legacy_layout: true,
      authorization: s.auth('manage_project'),
    })
  );
  const cliCompactRun = spawnSync(
    process.execPath,
    [cliEntryPath, 'compact', '--store', s.store.root, '--project', s.id, '--input', compactIn],
    { encoding: 'utf8' }
  );
  assert.equal(cliCompactRun.status, 0, cliCompactRun.stdout + cliCompactRun.stderr);
  assert.equal(fs.existsSync(path.join(s.projectDir, 'revisions')), false);
  assert.equal(fs.existsSync(path.join(s.projectDir, 'audits')), false);

  // Rollback-upgrade reconstructs and verifies revisions/* and audits/*.json from memory.db so 0.5.0 CLI STILL preserves all receipts!
  s.store.rollbackUpgrade(s.id, {
    backup_id: upg2.backup_id!,
    base_revision: upg2.revision,
    authorization: s.auth('rollback_upgrade'),
  });
  assert.equal(fs.existsSync(path.join(s.projectDir, 'revisions', lastV050Rev, 'manifest.json')), true);
  assert.equal(old.snapshot(s.id).revision, lastV050Rev);
  assert.deepEqual(old.append(s.id, legacyPreps[0]), {
    revision: lastV050Rev,
    committed_revision: legacyRevs[0],
    changed: false,
  });
  assert.throws(
    () => old.append(s.id, { ...legacyPreps[2], events: [{ ...legacyPreps[2].events[0], reason: 'tampered' } as any] }),
    code('REQUEST_ID_REUSED')
  );
  assert.throws(
    () => old.append(s.id, { ...orphanPrep, events: [{ ...orphanPrep.events[0], reason: 'tampered' } as any] }),
    code('REQUEST_ID_REUSED')
  );
  // Retrying the previously uncommitted orphanPrep verbatim in 0.5.0 now commits cleanly!
  const orphanCommitted = old.append(s.id, orphanPrep);
  assert.equal(orphanCommitted.changed, true);
  const oldNext = old.prepare(s.id, {
    request_id: 'old-after-reconstructed-rollback',
    base_revision: orphanCommitted.revision,
    authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-v2', status_id: 'implemented', reason: 'v050 resumed', source_ref: source }],
  });
  assert.equal(old.append(s.id, oldNext).changed, true);
});

test('UX format fixes: state.summary normalization, optional question.project_id, operation-vs-type hint, and transition_question duplicate guidance', t => {
  const s = fixture(t);
  s.upgrade();

  // 1) record_state.state.summary normalized to canonical fact; conflicting summary/fact rejected
  const prepState = s.store.prepare(s.id, {
    request_id: 'ux-state-summary',
    base_revision: s.store.snapshot(s.id).revision,
    authorization: s.auth('write_memory'),
    changes: [
      {
        type: 'record_state',
        source_ref: source,
        state: {
          id: 'ux-state-1',
          feature_id: 'observatory',
          module_id: 'layout',
          requirement_id: 'layout-v2',
          summary: 'Summary text from resume style payload',
          source_ref: source,
          observed_at: now,
          verification_status: 'code_verified',
          verification: [],
        },
      },
      // 2) record_question without question.project_id auto-fills current project
      {
        type: 'record_question',
        source_ref: source,
        question: {
          id: 'ux-q-1',
          feature_id: 'observatory',
          module_id: 'layout',
          requirement_key: 'layout-v1',
          requirement_version_id: 'layout-v2',
          text: 'Should drag cancel on right click?',
          blocks_actions: ['edit'],
          source_ref: source,
        },
      },
    ],
  });
  const stateEvent = prepState.events[0] as any;
  assert.equal(stateEvent.state.fact, 'Summary text from resume style payload');
  assert.equal('summary' in stateEvent.state, false);
  const questionEvent = prepState.events[1] as any;
  assert.equal(questionEvent.question.project_id, s.id);

  const committed = s.store.append(s.id, prepState);
  assert.equal(committed.changed, true);

  // Conflicting state.fact and state.summary rejected
  assert.throws(
    () =>
      s.store.prepare(s.id, {
        request_id: 'ux-conflict',
        base_revision: committed.revision,
        authorization: s.auth('write_memory'),
        changes: [
          {
            type: 'record_state',
            source_ref: source,
            state: {
              id: 'ux-state-2',
              feature_id: 'observatory',
              module_id: 'layout',
              requirement_id: 'layout-v2',
              fact: 'Fact A',
              summary: 'Fact B',
              source_ref: source,
              observed_at: now,
              verification_status: 'code_verified',
              verification: [],
            },
          },
        ],
      }),
    { code: 'INVALID_DATA', details: { field: 'changes[0].state.summary' } }
  );

  // Misusing change-plan's "operation" inside prepare gives exact changes[0].type hint
  assert.throws(
    () =>
      s.store.prepare(s.id, {
        request_id: 'ux-op-vs-type',
        base_revision: committed.revision,
        authorization: s.auth('write_memory'),
        changes: [{ operation: 'transition_question', question_id: 'ux-q-1', source_ref: source }],
      }),
    (err: any) => err?.code === 'INVALID_DATA' && err?.details?.field === 'changes[0].type' && /prepare changes require "type"/.test(err.message)
  );

  // 3) Duplicate record_question ID guides caller to transition_question
  assert.throws(
    () =>
      s.store.prepare(s.id, {
        request_id: 'ux-dup-q',
        base_revision: committed.revision,
        authorization: s.auth('write_memory'),
        changes: [
          {
            type: 'record_question',
            source_ref: source,
            question: {
              id: 'UX-Q-1',
              feature_id: 'observatory',
              module_id: 'layout',
              requirement_key: 'layout-v1',
              requirement_version_id: 'layout-v2',
              text: 'Attempted overwrite',
              blocks_actions: [],
              source_ref: source,
            },
          },
        ],
      }),
    (err: any) => err?.code === 'DUPLICATE_ID' && /transition_question/.test(err.message)
  );

  // Resolving via transition_question inside prepare succeeds cleanly; change-plan also auto-fills question.project_id
  const resolvePrep = s.store.prepare(s.id, {
    request_id: 'ux-resolve-q',
    base_revision: committed.revision,
    authorization: s.auth('write_memory'),
    changes: [
      {
        type: 'transition_question',
        question_id: 'ux-q-1',
        expected_status: 'open',
        status: 'resolved',
        current_version_id: 'layout-v2',
        reason: 'Confirmed right click cancels drag.',
        source_ref: source,
      },
    ],
  });
  const res2 = s.store.append(s.id, resolvePrep);
  assert.equal(s.store.questions(s.id, { status: 'resolved' }).items[0].id, 'ux-q-1');

  const changePlan = s.store.planChange(s.id, {
    change: {
      operation: 'record_question',
      source_ref: source,
      question: {
        id: 'ux-q-2',
        feature_id: null,
        module_id: null,
        requirement_key: null,
        requirement_version_id: null,
        text: 'Project-wide question without explicit project_id',
        blocks_actions: [],
        source_ref: source,
      },
    },
  });
  assert.equal(changePlan.base_revision, res2.revision);
});

test('1,111-event / 1,310-object scale benchmark: single append runs under 250ms, DB stays compact, and reads are side-effect free', t => {
  const s = fixture(t);
  const isolated = new Store(path.join(s.dir, 'scale-store'));
  isolated.register('scale', s.workspace);
  const auth = { action: 'write_memory' as const, project_id: 'scale', user_text: source.quote, source_ref: source };
  const srcRef = { uri: 'doc:scale', anchor: 'sec-1', quote: 'Scale specification '.repeat(4) };

  const features = Array.from({ length: 3 }, (_, fi) => ({
    id: `feat-${fi}`,
    name: `Feature ${fi}`,
    terms: [`feat${fi}`],
    source_ref: srcRef,
    modules: Array.from({ length: 3 }, (_, mi) => ({
      id: `mod-${mi}`,
      name: `Module ${mi}`,
      terms: [`mod${mi}`],
      entities: [`Sys${fi}_${mi}`],
      source_ref: srcRef,
    })),
  }));

  const events: any[] = [{ id: 'ev-0', recorded_at: '2026-01-01T00:00:00Z', source_ref: srcRef, type: 'define_catalog', features }];
  let evIdx = 1;
  const nextTime = () => new Date(Date.parse('2026-01-01T00:01:00Z') + evIdx * 1000).toISOString();

  for (let i = 1; i <= 150; i++) {
    const fi = i % 3;
    const mi = Math.floor(i / 3) % 3;
    events.push(
      {
        id: `ev-${evIdx++}`,
        recorded_at: nextTime(),
        source_ref: srcRef,
        type: 'record_requirement',
        requirement: {
          id: `cr-old-${i}`,
          feature_id: `feat-${fi}`,
          module_id: `mod-${mi}`,
          statement: `Initial CR ${i}: ` + '玩法需求规格说明。'.repeat(6),
          acceptance: [{ id: 'c1', precondition: 'p', action: 'a', expected: 'e', method: 'manual', source_ref: srcRef }],
          authority: { kind: 'user_confirmed', source_ref: srcRef },
          source_ref: srcRef,
          concept_groups: [[`term-${i}`]],
          min_groups: 1,
          effective_at: '2026-01-01T00:00:00Z',
          effective_source_ref: srcRef,
        },
      },
      {
        id: `ev-${evIdx++}`,
        recorded_at: nextTime(),
        source_ref: srcRef,
        type: 'replace_requirement',
        replaces: `cr-old-${i}`,
        change_reason: 'revise',
        requirement: {
          id: `cr-${i}`,
          feature_id: `feat-${fi}`,
          module_id: `mod-${mi}`,
          statement: `Revised CR ${i}: ` + '更新后的玩法需求规格说明。'.repeat(6),
          acceptance: [{ id: 'c1', precondition: 'p', action: 'a', expected: 'e2', method: 'manual', source_ref: srcRef }],
          authority: { kind: 'user_confirmed', source_ref: srcRef },
          source_ref: srcRef,
          concept_groups: [[`term-${i}`]],
          min_groups: 1,
          effective_at: nextTime(),
          effective_source_ref: srcRef,
        },
      }
    );
  }

  for (let i = 1; i <= 140; i++) {
    const fi = i % 3;
    const mi = Math.floor(i / 3) % 3;
    for (const [sid, rep] of [['a', undefined], ['b', 'a'], ['c', 'b']] as const) {
      const tNow = nextTime();
      events.push({
        id: `ev-${evIdx++}`,
        recorded_at: tNow,
        source_ref: srcRef,
        type: 'record_state',
        ...(rep ? { replaces: `st-${rep}-${i}` } : {}),
        state: {
          id: `st-${sid}-${i}`,
          feature_id: `feat-${fi}`,
          module_id: `mod-${mi}`,
          requirement_id: `cr-${i}`,
          fact: `State progress ${sid}-${i}: ` + '实现事实记录。'.repeat(5),
          source_ref: srcRef,
          observed_at: tNow,
          verification_status: 'implemented_unverified',
          verification: [],
        },
      });
    }
  }

  for (let i = 1; i <= 151; i++) {
    const fi = i % 3;
    const mi = Math.floor(i / 3) % 3;
    events.push({
      id: `ev-${evIdx++}`,
      recorded_at: nextTime(),
      source_ref: srcRef,
      type: 'put_knowledge',
      expected_version: null,
      knowledge: {
        id: `know-${i}`,
        summary: `Architecture note ${i}`,
        scopes: [{ feature_id: `feat-${fi}`, module_id: `mod-${mi}` }],
        requirement_refs: [{ key: `cr-old-${i > 150 ? 1 : i}`, version_id: `cr-${i > 150 ? 1 : i}` }],
        source_ref: srcRef,
        code_refs: [],
        kind: 'architecture',
        body: '架构细节与边界约束说明。'.repeat(12),
        applies_when: ['combat'],
        not_for: ['lobby'],
        aliases: [`k-${i}`],
        evidence: { kind: 'user_confirmed', source_ref: srcRef, observed_at: null },
      },
    });
  }

  while (events.length < 1110) {
    const idx = (events.length % 150) + 1;
    events.push({
      id: `ev-${evIdx++}`,
      recorded_at: nextTime(),
      source_ref: srcRef,
      type: 'set_cr_status',
      requirement_version_id: `cr-${idx}`,
      status_id: 'partially_implemented',
      reason: 'in progress',
      remaining_work: 'edge cases',
    });
  }

  let rev: string | null = null;
  const revHistory: string[] = [];
  let cursor = 0;
  for (let b = 0; b < 104; b++) {
    const remainingBatches = 104 - b;
    const take = Math.ceil((events.length - cursor) / remainingBatches);
    const slice = events.slice(cursor, cursor + take);
    cursor += take;
    rev = isolated.append('scale', {
      request_id: `seed-batch-${b + 1}`,
      base_revision: rev,
      authorization: auth,
      events: slice,
    }).revision;
    revHistory.push(rev);
  }

  const tPrep0 = performance.now();
  const prepared = isolated.prepare('scale', {
    request_id: 'append-1111',
    base_revision: rev,
    authorization: auth,
    changes: [{ type: 'set_cr_status', requirement_version_id: 'cr-1', status_id: 'implemented', reason: 'done', source_ref: srcRef }],
  });
  const tPrep1 = performance.now();
  rev = isolated.append('scale', prepared).revision;
  const tApp1 = performance.now();
  revHistory.push(rev);
  assert.equal(revHistory.length, 105);

  const appendMs = tApp1 - tPrep1;
  const prepareMs = tPrep1 - tPrep0;
  const projectDir = path.join(isolated.root, 'projects', 'scale');
  const dbPath = path.join(projectDir, 'memory.db');
  const dbBytesBeforeCompact = fs.statSync(dbPath).size;

  const cPlan = isolated.planCompact('scale');
  isolated.compact('scale', {
    base_revision: cPlan.base_revision,
    plan_id: cPlan.plan_id,
    authorization: { action: 'manage_project', project_id: 'scale', user_text: source.quote, source_ref: source },
  });
  const dbBytes = fs.statSync(dbPath).size;

  // Verify all 105 revisions reconstruct their exact canonical event stream hashes after compact!
  const scaleSqlite = new SqliteProjectStore(projectDir, 'scale', p => p, compileSnapshot);
  for (const expectedRev of revHistory) {
    const { stream } = scaleSqlite.exportStream(expectedRev);
    assert.equal(hash(stream), expectedRev);
  }

  t.diagnostic(
    JSON.stringify({
      cli_version: CLI_VERSION,
      revisions: revHistory.length,
      events: 1111,
      prepare_ms: Math.round(prepareMs * 10) / 10,
      append_ms: Math.round(appendMs * 10) / 10,
      db_before_compact_kb: Math.round(dbBytesBeforeCompact / 1024),
      db_after_compact_kb: Math.round(dbBytes / 1024),
    })
  );

  assert.ok(appendMs < 150, `Expected single append < 150ms on 1,111 events, got ${appendMs.toFixed(1)}ms`);
  assert.ok(dbBytes < 10 * 1024 * 1024, `Expected 105-revision compacted memory.db < 10 MiB, got ${dbBytes} bytes`);

  // Verify read-only commands create zero -wal/-shm sidecar files and mutate zero bytes on disk
  const beforeReads = fileDigest(isolated.root);
  isolated.overview('scale', { status_mode: 'unfinished' });
  isolated.discover('scale', { query: '架构细节' });
  isolated.records('scale', { ids: ['know-1', 'cr-1'] });
  assert.equal(fileDigest(isolated.root), beforeReads);
  assert.deepEqual(fs.readdirSync(projectDir).sort(), ['CURRENT', 'binding.json', 'memory.db']);
});

test('interrupted SQLite writes: hot rollback journal and uncommitted orphan memory.db recover cleanly via append and ensure-ready', async t => {
  const OldStore = await loadV050Store();
  const s = fixture(t);
  const upg = s.upgrade();
  const dbPath = path.join(s.projectDir, 'memory.db');
  const journalPath = `${dbPath}-journal`;

  const crashWriterWithHotJournal = () => {
    const crashScript = `
      import { DatabaseSync } from 'node:sqlite';
      import * as fs from 'node:fs';
      const dbPath = process.argv[1];
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1; BEGIN IMMEDIATE;');
      const ins = db.prepare('INSERT OR REPLACE INTO blobs (checksum, payload_json) VALUES (?, ?)');
      for (let i = 0; i < 120; i++) {
        ins.run(String(i).padStart(64, 'a'), JSON.stringify({ pad: 'x'.repeat(16384), i }));
      }
      if (!fs.existsSync(dbPath + '-journal')) throw new Error('expected hot journal on disk');
      process.exit(42);
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', crashScript, dbPath], { encoding: 'utf8' });
    assert.equal(child.status, 42, child.stderr);
    assert.equal(fs.existsSync(journalPath), true);
  };

  // 1) Prepare an append while DB is clean, then crash a writer leaving a hot rollback journal on disk!
  const prepAfterCrash = s.store.prepare(s.id, {
    request_id: 'recover-via-append',
    base_revision: upg.revision,
    authorization: s.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-v2', status_id: 'partially_implemented', reason: 'recovered via append', source_ref: source }],
  });

  crashWriterWithHotJournal();

  // Read-only commands must NOT mutate disk and must report WRITE_RECOVERY_REQUIRED (or WRITE_LOCKED if writer.lock exists) instead of CORRUPT_STORE
  const digestWithJournal = fileDigest(s.store.root);
  assert.throws(() => s.store.snapshot(s.id), code('WRITE_RECOVERY_REQUIRED'));
  assert.equal(fileDigest(s.store.root), digestWithJournal);

  const lockFile = path.join(s.projectDir, 'writer.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ token: 'active-writer', pid: 999999 }));
  assert.throws(() => s.store.snapshot(s.id), code('WRITE_LOCKED'));
  assert.throws(() => s.store.append(s.id, prepAfterCrash), code('WRITE_LOCKED'));
  fs.unlinkSync(lockFile);

  // append recovers the hot rollback journal under writer.lock, discards the crashed writer's uncommitted pages, and commits cleanly!
  const recoveredCommit = s.store.append(s.id, prepAfterCrash);
  assert.equal(recoveredCommit.changed, true);
  assert.equal(fs.existsSync(journalPath), false);
  assert.equal(s.store.snapshot(s.id).revision, recoveredCommit.revision);

  // Crash again and verify ensure-ready also recovers the hot rollback journal cleanly!
  crashWriterWithHotJournal();
  const ready = s.store.ensureReady(s.id);
  assert.equal(ready.revision, recoveredCommit.revision);
  assert.equal(fs.existsSync(journalPath), false);

  // 2) Empty project initial append interrupted after memory.db rename before CURRENT is created
  const emptyWorkspace = path.join(s.dir, 'empty-ws');
  fs.mkdirSync(emptyWorkspace, { recursive: true });
  const emptyStore = new Store(path.join(s.dir, 'empty-store'));
  emptyStore.register('fresh', emptyWorkspace);
  const freshAuth = { action: 'write_memory' as const, project_id: 'fresh', user_text: source.quote, source_ref: source };
  const freshDir = path.join(emptyStore.root, 'projects', 'fresh');
  const freshDb = path.join(freshDir, 'memory.db');

  const catalogChange = {
    type: 'define_catalog',
    source_ref: source,
    features: [
      {
        id: 'combat',
        name: 'Combat',
        terms: ['combat'],
        source_ref: source,
        modules: [{ id: 'melee', name: 'Melee', terms: ['melee'], entities: ['Sword'], source_ref: source }],
      },
    ],
  };

  const initPrep1 = emptyStore.prepare('fresh', {
    request_id: 'init-attempt-1',
    base_revision: null,
    authorization: freshAuth,
    changes: [catalogChange],
  });
  emptyStore.beforeCommit = () => {
    throw new Error('crash before initial CURRENT creation');
  };
  assert.throws(() => emptyStore.append('fresh', initPrep1), /crash before initial CURRENT creation/);
  emptyStore.beforeCommit = undefined;

  assert.equal(fs.existsSync(freshDb), true);
  assert.equal(fs.existsSync(path.join(freshDir, 'CURRENT')), false);
  assert.equal(emptyStore.snapshot('fresh').revision, null);

  // (a) Reusing init-attempt-1 with different events MUST reject with REQUEST_ID_REUSED!
  assert.throws(
    () =>
      emptyStore.append('fresh', {
        ...initPrep1,
        events: [{ ...initPrep1.events[0], id: 'tampered-id' } as any],
      }),
    code('REQUEST_ID_REUSED')
  );

  // (b) Corrupting orphan memory.db MUST fail closed with CORRUPT_STORE!
  const cleanOrphanBytes = fs.readFileSync(freshDb);
  {
    const db = new DatabaseSync(freshDb);
    db.exec("UPDATE store_meta SET value = 'corrupted' WHERE key = 'project_id'");
    db.close();
  }
  assert.throws(() => emptyStore.append('fresh', initPrep1), code('CORRUPT_STORE'));
  fs.writeFileSync(freshDb, cleanOrphanBytes);

  // (c) Brand-new prepare + append (producing a DIFFERENT revision R2 != R1) recovers cleanly instead of failing!
  const initPrep2 = emptyStore.prepare('fresh', {
    request_id: 'init-attempt-2',
    base_revision: null,
    authorization: freshAuth,
    changes: [
      catalogChange,
      {
        type: 'record_question',
        source_ref: source,
        question: {
          id: 'q-fresh',
          feature_id: 'combat',
          module_id: 'melee',
          requirement_key: null,
          requirement_version_id: null,
          text: 'Combo window frames?',
          blocks_actions: [],
          source_ref: source,
        },
      },
    ],
  });
  const freshCommitted = emptyStore.append('fresh', initPrep2);
  assert.equal(freshCommitted.changed, true);
  assert.equal(emptyStore.snapshot('fresh').revision, freshCommitted.revision);
  // Carried-over uncommitted init-attempt-1 still guards against payload reuse without manufacturing false success!
  assert.throws(
    () =>
      emptyStore.append('fresh', {
        ...initPrep1,
        events: [{ ...initPrep1.events[0], id: 'tampered-id' } as any],
      }),
    code('REQUEST_ID_REUSED')
  );
  assert.throws(() => emptyStore.append('fresh', initPrep1), code('STALE_REVISION'));

  // A missing pointer on an established database must not turn a new initial append into a replacement.
  emptyStore.append('fresh', emptyStore.prepare('fresh', {
    request_id: 'another-revision', base_revision: freshCommitted.revision,
    authorization: freshAuth, changes: [catalogChange],
  }));
  fs.unlinkSync(path.join(freshDir, 'CURRENT'));
  const intactDatabase = fs.readFileSync(freshDb);
  assert.throws(() => emptyStore.append('fresh', initPrep1), code('CORRUPT_STORE'));
  assert.deepEqual(fs.readFileSync(freshDb), intactDatabase);

  // 3) Legacy 0.5.0 upgrade interrupted leaving orphan memory.db, followed by new 0.5.0 write before re-upgrading!
  const s3 = fixture(t);
  const old3 = new OldStore(s3.store.root);
  const old3Plan = old3.planUpgrade(s3.id);
  old3.upgrade(s3.id, {
    base_revision: old3Plan.base_revision,
    plan_id: old3Plan.plan_id,
    authorization: s3.auth('upgrade_memory'),
    entry_confirmation: { ...old3.cliEntry(), source_ref: source },
  });
  const pUpg1 = s3.store.planUpgrade(s3.id);
  s3.store.beforeCommit = () => {
    throw new Error('interrupted upgrade 1');
  };
  assert.throws(
    () =>
      s3.store.upgrade(s3.id, {
        base_revision: pUpg1.base_revision,
        plan_id: pUpg1.plan_id,
        authorization: s3.auth('upgrade_memory'),
        entry_confirmation: s3.entry,
      }),
    /interrupted upgrade 1/
  );
  s3.store.beforeCommit = undefined;

  // Now advance CURRENT in 0.5.0 while orphan memory.db from pUpg1 still sits on disk!
  const newOldPrep = old3.prepare(s3.id, {
    request_id: 'v050-after-interrupted-upgrade',
    base_revision: old3.snapshot(s3.id).revision,
    authorization: s3.auth('write_memory'),
    changes: [{ type: 'set_cr_status', requirement_version_id: 'layout-v2', status_id: 'implemented', reason: 'wrote more in v050', source_ref: source }],
  });
  const newOldRev = old3.append(s3.id, newOldPrep).revision;

  const pUpg2 = s3.store.planUpgrade(s3.id);
  assert.equal(pUpg2.base_revision, newOldRev);
  const finalUpg = s3.store.upgrade(s3.id, {
    base_revision: pUpg2.base_revision,
    plan_id: pUpg2.plan_id,
    authorization: s3.auth('upgrade_memory'),
    entry_confirmation: s3.entry,
  });
  assert.equal(finalUpg.revision, pUpg2.target_revision);
  assert.deepEqual(s3.store.append(s3.id, newOldPrep), {
    revision: finalUpg.revision,
    committed_revision: newOldRev,
    changed: false,
  });
});


test('SQLite read traces report existing physical files and bounded logical reads before and after compact', t => {
  const s = fixture(t);
  const legacy = s.store.snapshot(s.id);
  legacy.readModule('observatory', 'layout');
  assert.ok(legacy.reads.every(p => fs.existsSync(p)));
  assert.ok(legacy.reads.some(p => p.endsWith(path.join('modules', 'observatory', 'layout.json'))));
  assert.equal(legacy.logical_reads, undefined);
  s.upgrade();
  const check = () => {
    const before = fileDigest(s.projectDir);
    const result = build({ ...s.store.snapshot(s.id), query: s.selected('layout-v2') });
    assert.equal(result.context.current_requirements[0].id, 'layout-v2');
    assert.equal(result.trace.budget.used_bytes, Buffer.byteLength(JSON.stringify(result.context), 'utf8'));
    const expected = ['binding.json', 'CURRENT', 'memory.db'].map(p => path.join(s.projectDir, p));
    assert.deepEqual(result.trace.reads, expected);
    assert.deepEqual(result.trace.logical_reads, ['manifest', 'module:observatory/layout']);
    const snapshot = s.store.snapshot(s.id);
    assert.deepEqual(snapshot.logical_reads, ['manifest']);
    snapshot.readModule('observatory', 'layout');
    snapshot.readModule('observatory', 'layout');
    assert.deepEqual(snapshot.logical_reads, ['manifest', 'module:observatory/layout']);
    const queryPath = path.join(s.dir, 'sqlite-trace-query.json');
    fs.writeFileSync(queryPath, JSON.stringify(s.selected('layout-v2')));
    const cli = spawnSync(process.execPath, [cliEntryPath, 'build', '--store', s.store.root, '--project', s.id, '--query', queryPath], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const cliResult = JSON.parse(cli.stdout);
    assert.deepEqual(cliResult.trace.reads, expected);
    assert.deepEqual(cliResult.trace.logical_reads, result.trace.logical_reads);
    assert.equal(cliResult.context.current_requirements[0].id, 'layout-v2');
    for (const [page, logical] of [
      [s.store.overview(s.id, {}), 'index:overview'],
      [s.store.overview(s.id, { status_mode: 'unfinished' }), 'index:cr_statuses'],
      [s.store.questions(s.id, {}), 'index:questions'],
      [s.store.discover(s.id, { query: 'layout' }), 'index:discovery'],
      [s.store.records(s.id, { ids: ['layout-v2'] }), 'record:layout-v2'],
      [s.store.tasks(s.id, {}), 'index:continuity'],
      [s.store.reviews(s.id, { feature_id: 'observatory', module_id: 'layout' }), 'module:observatory/layout'],
    ] as const) {
      assert.deepEqual(page.reads, expected);
      assert.ok(page.logical_reads?.includes(logical));
      assert.ok(page.reads.every(p => fs.existsSync(p)));
    }
    assert.equal(fileDigest(s.projectDir), before);
  };
  check();
  const plan = s.store.planCompact(s.id, { prune_legacy_layout: true });
  s.store.compact(s.id, { base_revision: plan.base_revision, plan_id: plan.plan_id, prune_legacy_layout: true, authorization: s.auth('manage_project') });
  check();
});
