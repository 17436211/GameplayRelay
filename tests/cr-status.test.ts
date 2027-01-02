import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from '../src/builder.ts';
import {Store} from '../src/store.ts';
import {PROJECTION_MIN_CLI_VERSION, PROJECTION_VERSION} from '../src/version.ts';
import type {Event, Requirement} from '../src/model.ts';
import {fixture, source, code, fileDigest} from './batch2-helpers.ts';

type Fixture = ReturnType<typeof fixture>;
const product = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const feature = 'observatory';
const module = 'layout';
const cr = 'layout-v2';
const key = 'layout-v1';
const source_ref = {...source, quote: 'TEST ONLY update Relay'};
const custom = {id: 'awaiting_ui', label: '等 UI 资源', description: '交互开发缺少 UI 资源。', unfinished: true};
const baseCapture = Object.fromEntries(['requirements', 'states', 'decisions', 'questions', 'knowledge', 'pointers']
  .map(category => [category, {status: 'unchanged', reason: 'TEST ONLY unchanged'}]));

function setStatus(requirement_version_id: string, status_id: string | null, remaining_work?: string) {
  return {type: 'set_cr_status', requirement_version_id, status_id, reason: 'TEST ONLY checked current implementation',
    ...(remaining_work ? {remaining_work} : {}), source_ref};
}

function configure(mode: string, states: unknown[], extra: Record<string, unknown> = {}) {
  return {type: 'configure_cr_status_set', feature_id: feature, mode, states, source_ref, ...extra};
}

function prepare(s: Fixture, request_id: string, changes: unknown[]) {
  return s.store.prepare(s.id, {request_id, base_revision: s.store.snapshot(s.id).revision, authorization: s.auth('write_memory'), changes});
}

function save(s: Fixture, requestId: string, changes: unknown[]) {
  return s.store.append(s.id, prepare(s, requestId, changes));
}

function addRequirement(s: Fixture, id: string, scope: {feature_id: string; module_id: string}, statement = id) {
  const {requirement_key: _key, version_number: _version, ...base} = s.store.snapshot(s.id).readModule(feature, module).requirements.find(r => r.id === cr)!;
  const requirement: Requirement = {...base, ...scope, id, statement};
  return {type: 'record_requirement', requirement, source_ref};
}

function taskChange(status: 'changed' | 'incomplete') {
  return {type: 'put_task', expected_version: null, source_ref, task: {
    id: 'cr-status-handoff', summary: 'TEST ONLY handoff', scopes: [{feature_id: feature, module_id: module}],
    requirement_refs: [{key, version_id: cr}], source_ref, code_refs: [], status: 'active', goal: '核对焦点',
    last_completed: [], in_progress: '等待实现', next_action: '核对焦点恢复', preconditions: [], record_refs: [],
    capture: {...baseCapture, cr_statuses: {status, reason: 'TEST ONLY status coverage'}},
  }};
}

test('status writes and indexed queries preserve existing overview, build and record identity', t => {
  const s = fixture(t);
  s.upgrade();
  const before = s.store.overview(s.id, {feature_id: feature, module_id: module});
  const built = build({...s.store.snapshot(s.id), query: s.selected(cr)}).context;
  const oldRecord = s.store.records(s.id, {ids: [cr]}).items[0];
  const definitions = s.store.overview(s.id, {feature_id: feature, status_mode: 'definitions'});
  assert.equal(definitions.status_set, 'default');
  assert.deepEqual(definitions.items.map(item => item.id), ['not_implemented', 'partially_implemented', 'implemented', 'needs_review']);
  assert.equal(s.store.overview(s.id, {requirement_key: key}).items[0].cr_status, null);
  assert.throws(() => prepare(s, 'unknown-status', [setStatus(cr, 'missing')]), code('UNKNOWN_CR_STATUS'));

  const request = prepare(s, 'known-gap', [
    setStatus(cr, 'partially_implemented', '缺原物料的手柄焦点恢复'),
    taskChange('changed'),
    {type: 'select_task', task_id: 'cr-status-handoff', expected_task_id: null, source_ref},
  ]);
  const result = s.store.append(s.id, request);
  assert.equal(s.store.append(s.id, request).changed, false);
  const pending = s.store.overview(s.id, {feature_id: feature, status_mode: 'unfinished'});
  assert.equal(pending.total, 1);
  assert.ok(pending.unset_count > 0);
  assert.equal(pending.items[0].requirement_key, key);
  assert.equal(pending.items[0].cr_status?.remaining_work, '缺原物料的手柄焦点恢复');
  assert.equal(pending.items[0].selection.revision, result.revision);
  assert.deepEqual(pending.reads.map(path => path.split(/[\\/]/).at(-1)), ['binding.json', 'CURRENT', 'memory.db']);
  assert.deepEqual(pending.logical_reads, ['manifest', 'index:cr_statuses']);
  assert.equal(s.store.overview(s.id, {feature_id: feature, status_id: 'implemented'}).total, 0);
  assert.equal(s.store.overview(s.id, {feature_id: feature, status_id: 'partially_implemented', requirement_key: key}).total, 1);
  const after = s.store.overview(s.id, {feature_id: feature, module_id: module, as_of: before.as_of});
  assert.deepEqual(after.counts, before.counts);
  assert.deepEqual(build({...s.store.snapshot(s.id), query: s.selected(cr)}).context, built);
  assert.deepEqual(s.store.records(s.id, {ids: [cr]}).items[0], oldRecord);
  const resumed = s.store.resume(s.id, {});
  assert.ok('verification' in resumed);
  assert.equal(resumed.verification.find(row => row.requirement_id === cr)?.completion_supported, false);

  const history = s.store.history(s.id, {ids: [cr], raw_task: `查看历史 ${cr}`, quote: `查看历史 ${cr}`}) as {
    records: {versions: {type: string; record: {status_id?: string}}[]}[];
  };
  assert.equal(history.records[0].versions.at(-1)?.type, 'cr_status');
  assert.equal(history.records[0].versions.at(-1)?.record.status_id, 'partially_implemented');
  assert.throws(() => s.store.append(s.id, {...request, request_id: 'stale-status'}), code('STALE_REVISION'));
});

test('new and existing Features support default, extend, rename and replacement with explicit migrations', t => {
  const s = fixture(t);
  s.upgrade();
  const catalog = structuredClone(s.store.snapshot(s.id).manifest!.features);
  const second = {feature_id: 'alchemy', module_id: 'dialog'};
  catalog.push({id: second.feature_id, name: '炼金', terms: ['炼金'], source_ref,
    modules: [{id: second.module_id, name: '弹窗', terms: ['弹窗'], entities: [], source_ref}]});
  save(s, 'two-features', [{type: 'define_catalog', features: catalog, source_ref},
    addRequirement(s, 'alchemy-dialog', second), configure('extend', [custom]),
    setStatus(cr, custom.id, '资源未接入'), setStatus('layout-drag', 'implemented'), setStatus('alchemy-dialog', 'not_implemented')]);

  const definitions = (id = feature) => s.store.overview(s.id, {feature_id: id, status_mode: 'definitions'});
  const lookup = (requirement_key: string) => s.store.overview(s.id, {requirement_key}).items[0];
  assert.equal(definitions().status_set, 'customstate');
  assert.equal(definitions().total, 5);
  assert.equal(definitions(second.feature_id).status_set, 'default');
  assert.throws(() => prepare(s, 'cross-feature', [setStatus('alchemy-dialog', custom.id)]), {
    code: 'UNKNOWN_CR_STATUS', details: {field: 'changes[0].status_id', allowed: definitions(second.feature_id).items.map(item => item.id)},
  });

  save(s, 'rename-then-extend', [configure('rename', [{id: custom.id, label: '等待 UI'}]),
    configure('extend', [{id: 'in_progress', label: '开发中', unfinished: true}])]);
  assert.equal(lookup(key).cr_status?.label, '等待 UI');
  assert.equal(definitions().total, 6);
  const revision = s.store.snapshot(s.id).revision;
  assert.throws(() => prepare(s, 'duplicate-state', [configure('extend', [{id: 'AWAITING_UI', label: '重复 ID'}])]), code('DUPLICATE_ID'));
  assert.throws(() => prepare(s, 'duplicate-label', [configure('extend', [{id: 'new_ui', label: '等待 UI'}])]), code('DUPLICATE_LABEL'));
  assert.throws(() => prepare(s, 'bad-map', [configure('replace', [{id: 'staged', label: '待联调'}],
    {mappings: [{from_status_id: custom.id, to_status_id: 'unknown'}]})]), code('UNKNOWN_CR_STATUS'));
  assert.equal(s.store.snapshot(s.id).revision, revision);

  const replace = prepare(s, 'new-set', [
    configure('replace', [{id: 'ready_to_integrate', label: '待联调', unfinished: true},
      {id: 'implemented', label: '另一工作流中的已交付'}],
    {mappings: [{from_status_id: custom.id, to_status_id: 'ready_to_integrate'}]}),
  ]);
  s.store.beforeCommit = () => {throw Error('TEST ONLY publish interruption');};
  assert.throws(() => s.store.append(s.id, replace), /publish interruption/);
  delete s.store.beforeCommit;
  assert.equal(s.store.snapshot(s.id).revision, revision);
  assert.equal(lookup(key).cr_status?.status_id, custom.id);
  s.store.append(s.id, replace);
  assert.equal(s.store.append(s.id, replace).changed, false);
  assert.deepEqual(definitions().items.map(item => item.id), ['ready_to_integrate', 'implemented']);
  assert.equal(lookup(key).cr_status?.status_id, 'ready_to_integrate');
  assert.equal(lookup(key).cr_status?.remaining_work, '资源未接入');
  assert.equal(lookup('layout-drag').cr_status, null);
  assert.deepEqual(lookup('layout-drag').status_review, {reason: 'status_removed', previous_status_id: 'implemented'});
  assert.equal(lookup('alchemy-dialog').cr_status?.status_id, 'not_implemented');
  assert.deepEqual(s.store.overview(s.id, {status_mode: 'unfinished'}).items.map(item => item.requirement_key), ['alchemy-dialog', key]);
  save(s, 'configure-no-group', [configure('replace', [{id: 'later', label: '日后决定'}])]);
  assert.deepEqual(s.store.overview(s.id, {feature_id: feature, status_mode: 'unfinished'}).features_without_unfinished_states,
    {total: 1, sample: [feature]});
});

test('status history stays on the exact CR version and current filters flag revisions for review', t => {
  const s = fixture(t);
  s.upgrade();
  save(s, 'old-gap', [setStatus(cr, 'not_implemented', '旧版缺口')]);
  const current = s.store.snapshot(s.id).readModule(feature, module).requirements.find(r => r.id === cr)!;
  const change = {operation: 'revise_requirement', requirement_key: key, expected_version_id: cr, source_ref, reason: '交互改版',
    patch: {statement: current.statement + ' 后来改变了交互', acceptance: current.acceptance, authority: current.authority, source_ref, effective_at: null}};
  const plan = s.store.planChange(s.id, {change});
  const request = s.store.prepareChange(s.id, {change, plan_id: plan.plan_id, base_revision: plan.base_revision, request_id: 'revise-cr', authorization: s.auth('write_memory')});
  s.store.append(s.id, request);
  const row = s.store.overview(s.id, {requirement_key: key}).items[0];
  assert.equal(row.id, plan.new_version_id);
  assert.equal(row.cr_status, null);
  assert.deepEqual(row.status_review, {reason: 'requirement_revised', previous_version_id: cr});
  assert.equal(s.store.overview(s.id, {feature_id: feature, status_mode: 'unfinished'}).total, 0);
  assert.throws(() => prepare(s, 'stale-version', [setStatus(cr, 'implemented')]), code('INVALID_REFERENCE'));
  save(s, 'new-gap', [setStatus(row.id, 'not_implemented', '当前版本新增焦点规则')]);
  assert.equal(s.store.overview(s.id, {feature_id: feature, status_mode: 'unfinished'}).items[0].cr_status?.remaining_work, '当前版本新增焦点规则');
  save(s, 'explicit-clear', [setStatus(row.id, null)]);
  assert.equal(s.store.overview(s.id, {requirement_key: key}).items[0].status_review, undefined);
});

test('status pages bind revision, scope and filter without consulting other indexes or CR bodies', t => {
  const s = fixture(t);
  s.upgrade();
  const scope = {feature_id: feature, module_id: module};
  const additions = Array.from({length: 25}, (_, i) => 'status-cr-' + i);
  save(s, 'seed-pages', additions.flatMap(id => [addRequirement(s, id, scope), setStatus(id, 'not_implemented', '缺失片段')]));
  const filter = {...scope, status_id: 'not_implemented', max_bytes: 4600};
  const first = s.store.overview(s.id, filter);
  assert.equal(first.total, additions.length);
  assert.ok(first.next_cursor);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= filter.max_bytes);
  const seen = first.items.map(item => item.id);
  let cursor: string | null = first.next_cursor;
  while (cursor) {
    const next: typeof first = s.store.overview(s.id, {...filter, cursor});
    assert.ok(Buffer.byteLength(JSON.stringify(next)) <= filter.max_bytes);
    seen.push(...next.items.map(item => item.id));
    cursor = next.next_cursor;
  }
  assert.deepEqual(seen, additions.toSorted((a, b) => a.localeCompare(b, 'en')));
  assert.throws(() => s.store.overview(s.id, {...filter, status_id: 'partially_implemented', cursor: first.next_cursor}), code('INVALID_CURSOR'));
  assert.throws(() => s.store.overview(s.id, {...filter, feature_id: undefined}), code('INVALID_ID'));
  assert.throws(() => s.store.overview(s.id, {status_id: filter.status_id}), code('INVALID_SCOPE'));
  assert.throws(() => s.store.overview(s.id, {...filter, status_mode: 'unset'}), code('INVALID_DATA'));
  assert.throws(() => s.store.overview(s.id, {...filter, as_of: new Date().toISOString()}), code('INVALID_DATA'));
  save(s, 'move-off-first-page', [setStatus(additions[0], 'implemented')]);
  assert.throws(() => s.store.overview(s.id, {...filter, cursor: first.next_cursor}), code('INVALID_CURSOR'));
});

test('compiled CLI can register a custom set, save a handoff and list gaps in fresh processes', t => {
  const s = fixture(t);
  const workspace = join(s.dir, 'separate workspace');
  mkdirSync(workspace);
  const auth = {...s.auth('write_memory'), project_id: 'custom-setup'};
  const store = new Store(join(s.dir, 'registration-memory'));
  const invoke = (command: string, ...flags: string[]) => {
    const run = spawnSync(process.execPath, [product, command, '--store', store.root, '--project', auth.project_id, ...flags], {encoding: 'utf8'});
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return JSON.parse(run.stdout);
  };
  const input = (name: string, data: unknown) => {
    const file = join(s.dir, name + '.json');
    writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const catalog = s.store.snapshot(s.id).manifest!.features;
  const registration = {features: catalog, authorization: auth, source_ref, status_sets: [{feature_id: feature, mode: 'replace', states: [custom]}]};
  store.beforeCommit = () => {throw Error('TEST ONLY registration interruption');};
  assert.throws(() => store.register(auth.project_id, workspace, registration), /registration interruption/);
  assert.equal(store.list().length, 0);
  delete store.beforeCommit;
  const registrationPath = input('注册状态', registration);
  const registered = invoke('register', '--workspace', workspace, '--input', registrationPath);
  assert.equal(invoke('register', '--workspace', workspace, '--input', registrationPath).revision, registered.revision);
  assert.deepEqual(invoke('overview', '--feature', feature, '--status-mode', 'definitions').items.map((item: {id: string}) => item.id), [custom.id]);

  const scope = {feature_id: feature, module_id: module};
  const {id: _oldId, ...layout} = s.store.snapshot(s.id).readModule(feature, module).requirements.find(r => r.id === cr)!;
  const requirement = { ...layout, ...scope, id: cr, effective_at: null };
  const first = join(s.dir, 'first-append.json');
  invoke('prepare', '--input', input('新增需求', {request_id: 'new-requirement', base_revision: registered.revision, authorization: auth,
    changes: [{type: 'record_requirement', requirement, source_ref}]}), '--out', first);
  const revision = invoke('append', '--input', first).revision;
  const handoff = taskChange('changed');
  handoff.task.requirement_refs[0].key = cr;
  const out = join(s.dir, 'handoff-append.json');
  const receipt = invoke('prepare', '--input', input('更新 Relay', {request_id: 'save-handoff', base_revision: revision, authorization: auth,
    changes: [setStatus(cr, custom.id, '缺少弹窗的输入绑定'), handoff]}), '--out', out);
  assert.equal(receipt.counts.set_cr_status, 1);
  assert.equal(receipt.task_capture[0].capture.cr_statuses.status, 'changed');
  invoke('append', '--input', out);
  const fresh = invoke('overview', '--feature', feature, '--status-mode', 'unfinished');
  assert.equal(fresh.total, 1);
  assert.equal(fresh.items[0].cr_status.remaining_work, '缺少弹窗的输入绑定');
  assert.equal(invoke('overview', '--feature', feature, '--status', custom.id).items[0].id, cr);
  assert.equal(invoke('overview', '--requirement-key', cr).items[0].cr_status.status_id, custom.id);
  assert.throws(() => store.register(auth.project_id, workspace, {...registration, status_sets: [{feature_id: feature, mode: 'extend', states: [custom]}]}),
    code('PROJECT_ALREADY_BOUND'));
});

test('capture reports missing status work without inventing validation evidence', t => {
  const s = fixture(t);
  s.upgrade();
  assert.throws(() => prepare(s, 'misleading-capture', [taskChange('changed')]), code('CAPTURE_MISMATCH'));
  save(s, 'partial-capture', [taskChange('incomplete'), {type: 'select_task', task_id: 'cr-status-handoff', expected_task_id: null, source_ref}]);
  const result = s.store.resume(s.id, {});
  assert.ok('gaps' in result);
  assert.ok(result.gaps.some(gap => gap.code === 'capture_incomplete' && gap.message.startsWith('cr_statuses:') && !gap.blocking));
  assert.equal(s.store.overview(s.id, {requirement_key: key}).items[0].cr_status, null);
});

test('a pre-status projection retains its original commands and upgrades without rewriting business events', t => {
  const s = fixture(t);
  const initial = s.store.exportStream(s.id).stream!;
  const compatibility = {
    id: 'status-compatibility-fixture', type: 'compatibility_guard', minimum_cli_version: '0.4.1', source_ref,
  };
  const previousStore = new Store(join(s.dir, 'pre-status-memory'));
  previousStore.register(s.id, s.workspace);
  const old = previousStore.write(s.id, {base_revision: null, authorization: s.auth('write_memory'),
    stream: {...initial, schema_version: '0.3', projection_version: 'memory-0.4.1', events: [...initial.events, compatibility]}});
  const oldProject = join(previousStore.root, 'projects', s.id);
  cpSync(join(oldProject, 'revisions', old.revision), join(s.projectDir, 'revisions', old.revision), {recursive: true});
  writeFileSync(join(s.projectDir, 'CURRENT'), old.revision + '\n');

  const oldOverview = s.store.overview(s.id, {feature_id: feature});
  assert.equal(s.store.ensureReady(s.id).upgrade_required, false);
  assert.equal(s.store.ensureReady(s.id).cr_status_upgrade_required, true);
  assert.equal(s.store.ensureReady(s.id, {cr_statuses: true}).upgrade_required, true);
  assert.equal(s.store.snapshot(s.id).revision, old.revision);
  assert.equal(s.store.resume(s.id, {}).status, 'no_task');
  assert.throws(() => s.store.overview(s.id, {requirement_key: key}), code('UPGRADE_REQUIRED'));
  assert.throws(() => prepare(s, 'needs-upgrade', [setStatus(cr, 'implemented')]), code('UPGRADE_REQUIRED'));
  save(s, 'old-commands-still-write', [addRequirement(s, 'before-status-upgrade', {feature_id: feature, module_id: module})]);
  const sourceStream = s.store.exportStream(s.id).stream!;
  const before = s.store.overview(s.id, {feature_id: feature, as_of: oldOverview.as_of});
  const previous = s.store.snapshot(s.id).revision!;
  const bytes = readFileSync(join(s.projectDir, 'revisions', previous, 'events.json'));
  const upgraded = s.upgrade();
  assert.equal(s.store.snapshot(s.id).manifest!.projection_version, PROJECTION_VERSION);
  assert.equal(s.store.snapshot(s.id).manifest!.minimum_cli_version, PROJECTION_MIN_CLI_VERSION);
  assert.deepEqual(s.store.exportStream(s.id).stream!.events, sourceStream.events);
  assert.deepEqual(readFileSync(join(s.projectDir, 'revisions', previous, 'events.json')), bytes);
  assert.deepEqual(s.store.overview(s.id, {feature_id: feature, as_of: before.as_of}).counts, before.counts);
  assert.equal(s.store.overview(s.id, {feature_id: feature, status_mode: 'unfinished'}).total, 0);
  assert.equal(s.store.overview(s.id, {requirement_key: key}).items[0].cr_status, null);
  save(s, 'post-upgrade-status', [setStatus(cr, 'implemented')]);
  assert.throws(() => s.store.rollbackUpgrade(s.id, {
    backup_id: upgraded.backup_id, base_revision: s.store.snapshot(s.id).revision, authorization: s.auth('rollback_upgrade'),
  }), code('ROLLBACK_HAS_NEW_WRITES'));
});

test('an automatic policy on 0.4.1 projection only upgrades to CR statuses when requested', t => {
  const s = fixture(t);
  const legacy = s.store.exportStream(s.id).stream!;
  const oldStore = new Store(join(s.dir, 'old-automatic'));
  oldStore.register(s.id, s.workspace);
  const written = oldStore.write(s.id, {base_revision: null, authorization: s.auth('write_memory'),
    stream: {...legacy, schema_version: '0.3', projection_version: 'memory-0.4.1',
      events: [...legacy.events, {id: 'compatibility-test', type: 'compatibility_guard', minimum_cli_version: '0.4.1', source_ref}]}});
  oldStore.configureUpgrade(s.id, {automatic: true, authorization: s.auth('configure_upgrade'), entry_confirmation: s.entry});
  const unchanged = fileDigest(oldStore.root);
  assert.equal(oldStore.ensureReady(s.id).upgraded, false);
  assert.equal(fileDigest(oldStore.root), unchanged);
  const result = oldStore.ensureReady(s.id, {cr_statuses: true});
  assert.equal(result.upgraded, true);
  assert.equal(result.cr_status_upgrade_required, false);
  assert.notEqual(result.revision, written.revision);
  assert.equal(oldStore.ensureReady(s.id, {cr_statuses: true}).upgraded, false);
});
