import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkFieldFeedback } from './field-feedback-scenario.ts';
import { fixture, source, fileDigest } from './batch2-helpers.ts';
import { bytes } from '../src/model.ts';

const capture = Object.fromEntries(['requirements','states','decisions','questions','knowledge','pointers']
  .map(k => [k, { status: 'unchanged', reason: 'TEST ONLY existing capture' }]));
const common = (id: string) => ({ id, summary: 'TEST ONLY ' + id, scopes: [], requirement_refs: [], source_ref: source, code_refs: [] });
const decision = (id: string, size = 30) => ({ ...common(id), status: 'accepted', rationale: '有效决定理由'.repeat(size), alternatives: ['未采用的替代方案'] });
const task = (id = 'field-task') => ({ ...common(id), status: 'active', goal: '接续实际开发', last_completed: [], in_progress: '等待实测',
  next_action: '准备触屏测试', preconditions: ['尚未 UE/PIE 实测'], record_refs: [], capture });
const seed = (s: ReturnType<typeof fixture>, changes: unknown[], request_id: string) => {
  const prepared = s.store.prepare(s.id, { request_id, base_revision: s.store.snapshot(s.id).revision, authorization: s.auth('write_memory'), changes });
  return { prepared, result: s.store.append(s.id, prepared) };
};

test('0.4.1 budget gate: 22 necessary records restore in one call; explicit limits and hard ceiling still block omission', t => {
  const s = fixture(t); s.upgrade();
  const changes = Array.from({ length: 21 }, (_, i) => ({ type: 'put_scoped_decision', expected_version: null, decision: decision('field-decision-' + i, 80), source_ref: source }));
  seed(s, [...changes, { type: 'put_task', expected_version: null, task: { ...task(), capture: { ...capture, decisions: { status: 'changed', reason: 'TEST ONLY saved decisions' } } }, source_ref: source },
    { type: 'select_task', task_id: 'field-task', expected_task_id: null, source_ref: source }], 'field-budget');
  const unchanged = fileDigest(s.store.root);
  const one: any = s.store.resume(s.id, {});
  assert.equal(one.status, 'ready'); assert.equal(one.required_count, 22); assert.equal(one.restored_count, 22);
  assert.equal(one.budget.auto_expanded_from, 20000);
  assert.ok(one.budget.limit_bytes > 20000 && one.budget.limit_bytes <= 65536);
  assert.equal(one.budget.used_bytes, bytes(one)); assert.ok(bytes(one) <= one.budget.limit_bytes);
  for (const max_bytes of [8000, 20000]) {
    const limited: any = s.store.resume(s.id, { max_bytes });
    assert.equal(limited.status, 'incomplete'); assert.equal(limited.restored_count, 0);
    assert.equal(limited.budget.limit_bytes, max_bytes); assert.ok(bytes(limited) <= max_bytes);
  }
  assert.equal(fileDigest(s.store.root), unchanged);
  seed(s, Array.from({ length: 21 }, (_, i) => ({ type: 'put_scoped_decision', expected_version: 1, decision: decision('field-decision-' + i, 700), source_ref: source })), 'field-over-ceiling');
  const oversized: any = s.store.resume(s.id, {});
  assert.equal(oversized.status, 'incomplete'); assert.equal(oversized.restored_count, 0); assert.equal(oversized.ready_for_requested_action, false);
  assert.ok(bytes(oversized) <= 65536);
});

test('0.4.1 legacy decision gate: atomic cross-format supersession keeps original provenance and exposes replacement', t => {
  const s = fixture(t); s.upgrade();
  const before = s.store.exportStream(s.id).stream!.events;
  const old: any = s.store.records(s.id, { ids: ['layout-current-decision'] }).items[0];
  const replacement = { ...decision('field-new-decision'), scopes: old.scopes, requirement_refs: old.requirement_refs, rationale: '用户确认新的输入决定，保留原有说明作为历史' };
  seed(s, [{ type: 'put_task', expected_version: null, task: { ...task(), record_refs: [{ id: old.id, version: old.version }] }, source_ref: source },
    { type: 'select_task', task_id: 'field-task', expected_task_id: null, source_ref: source }], 'field-stale-ref');
  const change = { type: 'put_scoped_decision', expected_version: null, decision: replacement, supersedes: old.id, source_ref: source };
  const request = s.store.prepare(s.id, { request_id: 'field-replace', base_revision: s.store.snapshot(s.id).revision, authorization: s.auth('write_memory'), changes: [change] });
  s.store.beforeCommit = () => { throw Error('TEST ONLY atomic failure'); };
  assert.throws(() => s.store.append(s.id, request), /atomic failure/);
  delete s.store.beforeCommit;
  assert.equal(s.store.snapshot(s.id).revision, request.base_revision);
  assert.equal(s.store.records(s.id, { ids: [old.id] }).items[0].lifecycle, 'active');
  assert.deepEqual(s.store.records(s.id, { ids: [replacement.id] }).missing, [replacement.id]);
  s.store.append(s.id, request);
  assert.equal(s.store.append(s.id, request).changed, false);
  const rows: any[] = s.store.records(s.id, { ids: [old.id, replacement.id] }).items;
  assert.equal(rows[0].lifecycle, 'superseded'); assert.equal(rows[0].replaced_by, replacement.id);
  assert.equal(rows[0].data.body, old.data.body); assert.deepEqual(rows[0].source_ref, old.source_ref);
  assert.equal(rows[1].lifecycle, 'active'); assert.equal(rows[1].data.rationale, replacement.rationale);
  assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0, before.length), before);
  const module = s.store.snapshot(s.id).readModule('observatory', 'layout');
  assert.ok(!module.decision_refs.some(d => d.id === old.id && d.lifecycle === 'active'));
  const history: any = s.store.history(s.id, { raw_task: '历史 ' + old.id, quote: '历史 ' + old.id, ids: [old.id] });
  assert.deepEqual(history.records[0].versions[0].record, old.data);
  assert.equal(history.records[0].versions.at(-1).replaced_by, replacement.id);
  const resumed: any = s.store.resume(s.id, {});
  assert.equal(resumed.status, 'needs_review');
  assert.ok(resumed.required_records.some((r: any) => r.id === replacement.id));
  assert.ok(resumed.gaps.some((g: any) => g.code === 'record_changed'));
  assert.throws(() => seed(s, [{ ...change, decision: decision('cannot-retire-twice') }], 'twice'), { code: 'INVALID_REFERENCE' });
});

test('0.4.1 helper gate: oral authorization is copied exactly, mismatch rejected, file-level reference uses a declared marker', t => {
  const s = fixture(t); s.upgrade();
  const quote = '这一块可以记录成项目知识点吧';
  const authorization = { action: 'write_memory', project_id: s.id, source_ref: { ...source, quote } };
  const file = join(s.workspace, 'WholeFile.cpp'); writeFileSync(file, '// TEST ONLY file baseline\n');
  const d = { ...decision('field-file-ref'), code_refs: [{ path: 'WholeFile.cpp', scope: 'file', sha256: null, observed_at: null }] };
  const input = { request_id: 'field-file', base_revision: s.store.snapshot(s.id).revision, authorization, capture_code_baselines: true,
    changes: [{ type: 'put_scoped_decision', expected_version: null, decision: d, source_ref: source }] };
  const p = s.store.prepare(s.id, input);
  assert.equal(p.authorization.user_text, quote); assert.equal(p.authorization.source_ref.quote, quote);
  assert.equal(p.events[0].type, 'compatibility_guard');
  const code = p.events.find(e => e.type === 'put_scoped_decision')!.decision.code_refs[0];
  assert.ok(code.workspace_id);
  assert.equal(code.symbol, '@file'); assert.equal(Object.hasOwn(code, 'scope'), false);
  assert.equal(code.sha256, createHash('sha256').update(readFileSync(file)).digest('hex'));
  s.store.append(s.id, p);
  assert.throws(() => s.store.prepare(s.id, { ...input, base_revision: s.store.snapshot(s.id).revision,
    authorization: { ...authorization, user_text: '我授权记录项目知识' } }), { code: 'INVALID_AUTHORIZATION' });
  assert.throws(() => seed(s, [{ type: 'put_scoped_decision', expected_version: null,
    decision: { ...decision('invalid-empty'), code_refs: [{ path: 'WholeFile.cpp', symbol: '', sha256: null, observed_at: null }] }, source_ref: source }], 'empty-symbol'));
});

test('0.4.1 completed handoff gate: no_task stays non-executable and shows recent completion without selecting it', t => {
  const s = fixture(t); s.upgrade();
  seed(s, [{ type: 'put_task', expected_version: null, task: task(), source_ref: source },
    { type: 'select_task', task_id: 'field-task', expected_task_id: null, source_ref: source }], 'task-a');
  seed(s, [{ type: 'put_task', expected_version: 1, task: { ...task(), status: 'completed',
    last_completed: ['修改已经用户实测确认'], next_action: '另外一项尚待用户决定' }, source_ref: source }], 'task-b');
  const baseline = fileDigest(s.store.root);
  const result: any = s.store.resume(s.id, {});
  assert.equal(result.status, 'no_task'); assert.equal(result.ready_for_requested_action, false); assert.equal(result.execution_authority, false);
  assert.equal(result.recent_completed[0].id, 'field-task'); assert.equal(result.recent_completed[0].status, 'completed');
  assert.equal(result.recent_completed[0].handoff_next_action, '另外一项尚待用户决定');
  assert.deepEqual(result.recent_completed[0].detail_query, { ids: ['field-task'] });
  assert.equal(result.total_tasks, 0); assert.equal(s.store.tasks(s.id, {}).active_task_id, null);
  assert.equal(fileDigest(s.store.root), baseline);
});

test('0.4.1 upgrade gate: unmodified 0.4.0 writer rejects the new projection; history and modern records survive with rollback protection', async t => {
  const s = fixture(t);
  const origin = JSON.parse(readFileSync(new URL('fixtures/v040-cli/origin.json', import.meta.url), 'utf8'));
  for (const [file, digest] of Object.entries(origin.sha256))
    assert.equal(createHash('sha256').update(readFileSync(new URL('fixtures/v040-cli/' + file, import.meta.url))).digest('hex'), digest);
  const { Store: Old } = await import(new URL('fixtures/v040-cli/store.js', import.meta.url).href);
  const old = new Old(s.store.root);
  const plan = old.planUpgrade(s.id);
  old.upgrade(s.id, { base_revision: plan.base_revision, plan_id: plan.plan_id, authorization: s.auth('upgrade_memory'),
    entry_confirmation: { ...old.cliEntry(), source_ref: source } });
  const saved = old.prepare(s.id, { request_id: 'old040-data', base_revision: old.snapshot(s.id).revision,
    authorization: s.auth('write_memory'), changes: [
      { type: 'put_scoped_decision', expected_version: null, decision: decision('old040-decision'), source_ref: source },
      { type: 'put_task', expected_version: null, task: { ...task(), capture: { ...capture, decisions: { status: 'changed', reason: 'saved decision' } } }, source_ref: source },
      { type: 'select_task', task_id: 'field-task', expected_task_id: null, source_ref: source },
    ] });
  old.append(s.id, saved);
  const before = s.store.exportStream(s.id), original = fileDigest(s.store.root);
  assert.equal(s.store.compatibility(s.id).upgrade_required, true);
  assert.throws(() => s.store.resume(s.id, {}), { code: 'UPGRADE_REQUIRED' });
  assert.equal(fileDigest(s.store.root), original);
  const p = s.store.planUpgrade(s.id), up = s.upgrade();
  assert.equal(up.revision, p.target_revision);
  assert.deepEqual(s.store.exportStream(s.id).stream!.events, before.stream!.events);
  assert.equal(s.store.records(s.id, { ids: ['old040-decision'] }).items[0].data.rationale, decision('old040-decision').rationale);
  assert.equal((s.store.resume(s.id, {}) as any).task.id, 'field-task');
  const stable = fileDigest(s.store.root);
  assert.throws(() => old.snapshot(s.id));
  assert.throws(() => old.append(s.id, { ...saved, request_id: 'old040-rejected', base_revision: up.revision }));
  assert.equal(fileDigest(s.store.root), stable);
  s.store.rollbackUpgrade(s.id, { backup_id: up.backup_id, base_revision: up.revision, authorization: s.auth('rollback_upgrade') });
  assert.equal(old.snapshot(s.id).revision, before.revision);
  const second = s.upgrade();
  seed(s, [{ type: 'put_scoped_decision', expected_version: null, decision: decision('new041-data'), source_ref: source }], 'new041-write');
  const current = s.store.snapshot(s.id).revision;
  assert.throws(() => s.store.rollbackUpgrade(s.id, { backup_id: second.backup_id, base_revision: current, authorization: s.auth('rollback_upgrade') }), { code: 'ROLLBACK_HAS_NEW_WRITES' });
  assert.equal(s.store.snapshot(s.id).revision, current);
});


test('0.4.1 shared packaged acceptance also passes through fresh compiled CLI processes', t => {
  const s=fixture(t);s.upgrade();
  seed(s,[{type:'put_task',expected_version:null,task:task('another-unfinished-task'),source_ref:source},
    {type:'select_task',task_id:'another-unfinished-task',expected_task_id:null,source_ref:source}],'pre-existing-task');
  checkFieldFeedback({
    root:s.dir,workspace:s.workspace,revision:s.store.snapshot(s.id).revision!,selectedTask:'another-unfinished-task',authorization:s.auth('write_memory'),
    input:(name,value)=>{const file=join(s.dir,name+'.json');writeFileSync(file,JSON.stringify(value),{flag:'wx'});return file;},
    invoke:(command,...args)=>{
      const result=spawnSync(process.execPath,[fileURLToPath(new URL('../dist/cli.js',import.meta.url)),command,'--store',s.store.root,'--project',s.id,...args],{encoding:'utf8'});
      assert.equal(result.status,0,result.stdout+result.stderr);return JSON.parse(result.stdout);
    },
  });
});
