import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { Store, compileStream, canonical } from '../src/store.ts';
import { RelayError } from '../src/model.ts';
import type { Event, Stream, Requirement, StateRecord, Decision } from '../src/model.ts';

const source = { uri: 'fixture:store-tests', anchor: 'approved-fixture', quote: 'Controlled test data only.' };
const at = '2026-01-01T00:00:00Z';
const later = '2026-01-02T00:00:00Z';
const baseEvent = (id: string) => ({ id, at, source_ref: source });
function requirement(id = 'CR1'): Requirement {
  return { id, feature_id: 'news', module_id: 'economy', statement: 'The first day starts with eight coins.', source_ref: source,
    authority: { kind: 'user_confirmed', source_ref: source }, concept_groups: [['first day', 'day one'], ['coins', 'money']], min_groups: 2,
    acceptance: [{ id: 'C1', precondition: 'New game', action: 'Start day one', expected: 'Coins equal eight', method: 'automated', source_ref: source }] };
}
function catalogEvent(): Event {
  return { ...baseEvent('E1'), type: 'define_catalog', features: [{ id: 'news', name: 'News', terms: ['news'], source_ref: source, modules: [
    { id: 'economy', name: 'Economy', terms: ['coins'], entities: ['Gold'], source_ref: source },
    { id: 'layout', name: 'Layout', terms: ['grid'], entities: ['Board'], source_ref: source }
  ] }] };
}
function stream(): Stream { return { schema_version: '0.1', project_id: 'demo', events: [catalogEvent(), { ...baseEvent('E2'), type: 'record_requirement', requirement: requirement() }] }; }
function state(id = 'S1'): StateRecord { return { id, feature_id: 'news', module_id: 'economy', requirement_id: 'CR1', fact: 'Observed eight coins.', source_ref: source, observed_at: at, verification_status: 'user_tested', verification: [{ criterion_id: 'C1', outcome: 'passed', source_ref: source, observed_at: at }] }; }
function decision(id = 'D1'): Decision { return { id, feature_id: 'news', module_id: 'economy', requirement_ids: ['CR1'], lifecycle: 'active', recorded_status: 'approved', summary: 'Initialize once', body: 'Initialize the first day coin count only once.', source_ref: source }; }
function request(value: Stream, base_revision: string | null = null) { const user_text = '请将已审阅测试事实写入 demo 的 Memory。'; return { base_revision, authorization: { action: 'write_memory' as const, project_id: 'demo', user_text, source_ref: { ...source, quote: user_text } }, stream: value }; }
function setup(t: test.TestContext) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-store-test-')); const workspace = path.join(temp, 'code'); fs.mkdirSync(workspace);
  const store = new Store(path.join(temp, 'memory')); store.register('demo', workspace);
  t.after(() => fs.rmSync(temp, { recursive: true, force: true })); return { store, temp, workspace };
}
function code(expected: string) { return (error: unknown) => error instanceof RelayError && error.code === expected; }

test('catalog only compiles to an empty deterministic Current snapshot', () => {
  const value = stream(); value.events.pop();
  assert.deepEqual(compileStream(value).manifest.active_requirements, []);
  assert.equal(canonical(compileStream(value)), canonical(compileStream(JSON.parse(JSON.stringify(value)))));
});

test('requirements and independent states preserve separate meaning; decision body stays out of Current', () => {
  const value = stream(); value.events.push({ ...baseEvent('E3'), type: 'record_state', state: state() }, { ...baseEvent('E4'), type: 'record_decision', decision: decision() });
  const memory = compileStream(value).modules['news/economy'];
  assert.equal(memory.requirements[0].statement, requirement().statement); assert.equal(memory.states[0].fact, 'Observed eight coins.'); assert.equal('body' in memory.decision_refs[0], false);
});

test('requirement replacement removes old associated evidence from Current and preserves history links', () => {
  const value = stream(); value.events.push({ ...baseEvent('E3'), type: 'record_state', state: state() }, { ...baseEvent('E4'), type: 'record_decision', decision: decision() }, { ...baseEvent('E5'), type: 'replace_requirement', replaces: 'CR1', requirement: requirement('CR2') });
  const compiled = compileStream(value); const memory = compiled.modules['news/economy'];
  assert.deepEqual(compiled.manifest.active_requirements.map(r => r.id), ['CR2']); assert.equal(memory.states.length, 0); assert.equal(memory.decision_refs.length, 0);
  assert.deepEqual(memory.history_refs.map(r => [r.id, r.lifecycle]), [['CR1', 'superseded'], ['S1', 'outdated_requirement'], ['D1', 'outdated_requirement']]); assert.equal(memory.history_refs[0].replaced_by, 'CR2');
});

test('state replacements are separate events and cannot move backwards in observation time', () => {
  const value = stream(); value.events.push({ ...baseEvent('E3'), at: later, type: 'record_state', state: { ...state(), observed_at: later } }, { ...baseEvent('E4'), at: later, type: 'record_state', replaces: 'S1', state: { ...state('S2'), observed_at: later, fact: 'Retested.' } });
  const memory = compileStream(value).modules['news/economy']; assert.deepEqual(memory.states.map(s => s.id), ['S2']); assert.equal(memory.history_refs[0].replaced_by, 'S2');
  (value.events[3] as { state: StateRecord }).state.observed_at = at; assert.throws(() => compileStream(value), code('STALE_STATE'));
});

test('decision lifecycle version can retire an active decision without rewriting its content', () => {
  const value = stream(); value.events.push({ ...baseEvent('E3'), type: 'record_decision', decision: decision() }, { ...baseEvent('E4'), type: 'record_decision', decision: { ...decision(), lifecycle: 'rejected', recorded_status: 'rejected after review' } });
  const memory = compileStream(value).modules['news/economy']; assert.equal(memory.decision_refs.length, 0); assert.equal(memory.history_refs[0].lifecycle, 'rejected');
  (value.events[3] as { decision: Decision }).decision.body = 'Changed content'; assert.throws(() => compileStream(value), code('INVALID_TRANSITION'));
});

test('catalog updates can add scopes and revise routing terms without removing bound IDs', () => {
  const value = stream(); const update = catalogEvent(); update.id = 'E3';
  if (update.type !== 'define_catalog') throw Error(); update.features[0].terms.push('observatory'); update.features[0].modules.push({ id: 'publication', name: 'Publication', terms: ['publish'], entities: [], source_ref: source });
  value.events.push(update); assert.equal(Object.keys(compileStream(value).modules).length, 3);
  update.features[0].modules = update.features[0].modules.filter(m => m.id !== 'economy'); assert.throws(() => compileStream(value), code('CATALOG_REMOVAL'));
});

test('strict schema rejects silent unknown fields, unsafe IDs, ungrounded acceptance and duplicate records', () => {
  assert.throws(() => compileStream({ ...stream(), surprising: true }), code('INVALID_DATA'));
  for (const id of ['../bad', '..', 'CON', 'nul.json', 'trailing.']) { const value = stream(); (value.events[1] as { requirement: Requirement }).requirement.id = id; assert.throws(() => compileStream(value), code('INVALID_ID')); }
  const noContract = stream(); (noContract.events[1] as { requirement: Requirement }).requirement.acceptance = []; assert.throws(() => compileStream(noContract), code('MISSING_VERIFICATION_CONTRACT'));
  const duplicate = stream(); duplicate.events.push({ ...baseEvent('E3'), type: 'record_requirement', requirement: requirement('cr1') }); assert.throws(() => compileStream(duplicate), code('DUPLICATE_ID'));
});

test('future observations, invalid dates and stale copied verification fail closed', () => {
  const future = stream(); future.events.push({ ...baseEvent('E3'), type: 'record_state', state: { ...state(), observed_at: later } }); assert.throws(() => compileStream(future), code('FUTURE_OBSERVATION'));
  const invalid = stream(); invalid.events[0].at = '2026-02-30T00:00:00Z'; assert.throws(() => compileStream(invalid), code('INVALID_DATE'));
  const stale = stream(); stale.events[1].at = later; stale.events.push({ ...baseEvent('E3'), at: later, type: 'record_state', state: { ...state(), observed_at: later } }); assert.throws(() => compileStream(stale), code('STALE_VERIFICATION'));
});

test('verification must belong to a current requirement and a declared criterion', () => {
  const value = stream(); const s = state(); s.verification[0].criterion_id = 'Unknown'; value.events.push({ ...baseEvent('E3'), type: 'record_state', state: s }); assert.throws(() => compileStream(value), code('INVALID_REFERENCE'));
  s.verification[0].criterion_id = 'C1'; s.verification_status = 'implemented_unverified'; assert.throws(() => compileStream(value), code('INVALID_VERIFICATION'));
  s.verification_status = 'user_tested'; s.requirement_id = null; assert.throws(() => compileStream(value), code('INVALID_REFERENCE'));
});

test('references and replacement are constrained to the same feature/module scope', () => {
  const value = stream(); const replacement = requirement('CR2'); replacement.module_id = 'layout'; value.events.push({ ...baseEvent('E3'), type: 'replace_requirement', replaces: 'CR1', requirement: replacement }); assert.throws(() => compileStream(value), code('INVALID_REFERENCE'));
  value.events.pop(); value.events.push({ ...baseEvent('E3'), type: 'record_state', state: { ...state(), module_id: 'layout' } }); assert.throws(() => compileStream(value), code('INVALID_REFERENCE'));
});

test('register/list/resolve enforce explicit binding and separate storage', t => {
  const { store, workspace, temp } = setup(t); assert.equal(store.list().length, 1); assert.equal(store.register('demo', workspace).workspace, workspace); assert.equal(store.resolveProject(undefined, workspace).id, 'demo');
  assert.throws(() => store.resolveProject(), code('PROJECT_REQUIRED')); assert.throws(() => store.register('duplicate', workspace), code('PROJECT_ALREADY_BOUND'));
  assert.throws(() => new Store(path.join(workspace, 'memory')).register('bad', workspace), code('STORE_OVERLAPS_WORKSPACE'));
  assert.throws(() => store.resolveProject('demo', temp), code('PROJECT_MISMATCH'));
});

test('write creates an immutable snapshot, separates authorization audit, and supports exact idempotency', t => {
  const { store } = setup(t); const result = store.write('demo', request(stream())); assert.equal(result.changed, true);
  assert.deepEqual(store.write('demo', request(stream())), { revision: result.revision, changed: false });
  assert.deepEqual(store.exportStream('demo').stream, stream());
  const revisionPath = path.join(store.root, 'projects', 'demo', 'revisions', result.revision);
  assert.equal(fs.readFileSync(path.join(revisionPath, 'events.json'), 'utf8').includes('user_text'), false); assert.equal(fs.readdirSync(path.join(store.root, 'projects', 'demo', 'audits')).length, 1);
});

test('snapshot reads no event history, expands at most one module, and is pinned to a committed revision', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream())); const snapshot = store.snapshot('demo');
  const newer = stream(); newer.events.push({ ...baseEvent('E3'), type: 'replace_requirement', replaces: 'CR1', requirement: requirement('CR2') }); store.write('demo', request(newer, first.revision));
  assert.equal(snapshot.readModule('news', 'economy').requirements[0].id, 'CR1'); assert.equal(snapshot.readModule('news', 'economy').requirements[0].id, 'CR1');
  assert.throws(() => snapshot.readModule('news', 'layout'), code('MODULE_READ_LIMIT')); assert.equal(snapshot.reads.filter(p => p.includes(`${path.sep}modules${path.sep}`)).length, 1); assert.equal(snapshot.reads.some(p => /events\.json|history/.test(p)), false);
});

test('stale base revision and historical prefix mutation cannot commit', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream())); const next = stream(); next.events.push({ ...baseEvent('E3'), type: 'record_state', state: state() });
  assert.throws(() => store.write('demo', request(next)), code('STALE_REVISION'));
  (next.events[1] as { requirement: Requirement }).requirement.statement = 'Rewritten in place'; assert.throws(() => store.write('demo', request(next, first.revision)), code('STREAM_NOT_APPEND_ONLY')); assert.equal(store.snapshot('demo').revision, first.revision);
});

test('authorization is required, scoped to project, and never inferred from Memory sources', t => {
  const { store } = setup(t); const value: any = request(stream()); delete value.authorization; assert.throws(() => store.write('demo', value), code('INVALID_DATA'));
  value.authorization = { ...request(stream()).authorization, project_id: 'other' }; assert.throws(() => store.write('demo', value), code('INVALID_AUTHORIZATION')); assert.equal(store.snapshot('demo').revision, null);
  value.authorization = { ...request(stream()).authorization, source_ref: source }; assert.throws(() => store.write('demo', value), code('INVALID_AUTHORIZATION'));
});

test('future event metadata cannot be committed', t => {
  const { store } = setup(t); const value = stream(); value.events[1].at = '2999-01-01T00:00:00Z'; assert.throws(() => store.write('demo', request(value)), code('FUTURE_EVENT')); assert.equal(store.snapshot('demo').revision, null);
});

test('failure before pointer switch exposes no partial update and releases only own lock', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream())); const next = stream(); next.events.push({ ...baseEvent('E3'), type: 'record_state', state: state() });
  store.beforeCommit = () => { assert.equal(store.snapshot('demo').revision, first.revision); throw new Error('injected crash before commit'); };
  assert.throws(() => store.write('demo', request(next, first.revision)), /injected crash/); assert.equal(store.snapshot('demo').revision, first.revision); assert.equal(fs.existsSync(path.join(store.root, 'projects', 'demo', 'writer.lock')), false);
  store.beforeCommit = undefined; const second = store.write('demo', request(next, first.revision)); assert.equal(second.changed, true); assert.equal(store.snapshot('demo').readModule('news', 'economy').states[0].id, 'S1');
});

test('concurrent writer is refused while readers retain old committed snapshot', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream())); const next = stream(); next.events.push({ ...baseEvent('E3'), type: 'record_state', state: state() }); const other = new Store(store.root); let checked = false;
  store.beforeCommit = () => { assert.throws(() => other.write('demo', request(next, first.revision)), code('WRITE_LOCKED')); assert.equal(other.snapshot('demo').revision, first.revision); checked = true; };
  store.write('demo', request(next, first.revision)); assert.equal(checked, true);
});

test('preexisting stale writer lock is never automatically stolen', t => {
  const { store } = setup(t); const lock = path.join(store.root, 'projects', 'demo', 'writer.lock'); fs.writeFileSync(lock, '{"token":"somebody-else","pid":9999999}');
  assert.throws(() => store.write('demo', request(stream())), code('WRITE_LOCKED')); assert.match(fs.readFileSync(lock, 'utf8'), /somebody-else/);
});

test('history requires exact current-user quote, explicit IDs, and bounded output', t => {
  const { store } = setup(t); const value = stream(); value.events.push({ ...baseEvent('E3'), type: 'replace_requirement', replaces: 'CR1', requirement: requirement('CR2') }); store.write('demo', request(value));
  assert.throws(() => store.history('demo', { raw_task: 'Build current context', quote: 'Find history CR1', ids: ['CR1'] }), code('HISTORY_NOT_AUTHORIZED'));
  assert.throws(() => store.history('demo', { raw_task: '查历史', quote: '查历史', ids: ['CR1'] }), code('HISTORY_NOT_AUTHORIZED'));
  assert.throws(() => store.history('demo', { raw_task: '查历史 CR10', quote: '查历史 CR10', ids: ['CR1'] }), code('HISTORY_NOT_AUTHORIZED'));
  const history: any = store.history('demo', { raw_task: '请查历史 CR1', quote: '查历史 CR1', ids: ['CR1'], max_bytes: 4096 }); assert.equal(history.records[0].versions[0].lifecycle, 'superseded'); assert.equal(history.records[0].versions[0].replaced_by, 'CR2'); assert.equal(history.records[0].versions[0].record.id, 'CR1'); assert.ok(Buffer.byteLength(JSON.stringify(history), 'utf8') <= 4096);
  const small: any = store.history('demo', { raw_task: '查历史 CR1', quote: '查历史 CR1', ids: ['CR1'], max_bytes: 512 }); assert.ok(Buffer.byteLength(JSON.stringify(small), 'utf8') <= 512); assert.equal(small.records[0].truncated, true);
});

test('history retrieves decision lifecycle versions and returns clear missing ID results', t => {
  const { store } = setup(t); const value = stream(); value.events.push({ ...baseEvent('E3'), type: 'record_decision', decision: decision() }, { ...baseEvent('E4'), type: 'record_decision', decision: { ...decision(), lifecycle: 'superseded' } }); store.write('demo', request(value));
  const result: any = store.history('demo', { raw_task: '查历史 D1 Unknown', quote: '查历史 D1 Unknown', ids: ['D1', 'Unknown'] }); assert.deepEqual(result.records[0].versions.map((v: any) => v.lifecycle), ['active', 'superseded']); assert.equal(result.records[1].missing, true);
});

test('source URIs are references only, while unsafe pointer paths and storage traversal are rejected', t => {
  const { store } = setup(t); const value = stream(); (value.events[1] as { requirement: Requirement }).requirement.source_ref = { uri: 'file:///nonexistent/secret.txt', anchor: 'L1' }; store.write('demo', request(value));
  assert.equal(store.snapshot('demo').readModule('news', 'economy').requirements.length, 1); assert.throws(() => store.snapshot('../escape'), code('INVALID_ID'));
  value.events.push({ ...baseEvent('E3'), type: 'record_code_pointer', pointer: { id: 'P1', feature_id: 'news', module_id: 'economy', requirement_ids: ['CR1'], path: '../escape.ts', symbol: 'escape', source_ref: source } }); assert.throws(() => compileStream(value), code('UNSAFE_PATH'));
});

test('snapshot corruption is reported without falling back to another revision', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream())); const target = path.join(store.root, 'projects', 'demo', 'revisions', first.revision, 'manifest.json'); const envelope = JSON.parse(fs.readFileSync(target, 'utf8')); envelope.payload.project_id = 'other'; fs.writeFileSync(target, JSON.stringify(envelope)); assert.throws(() => store.snapshot('demo'), code('CORRUPT_STORE'));
});

test('storage roots reject directory junctions and symbolic links', t => {
  const { temp, workspace } = setup(t); const link = path.join(temp, 'linked');
  try { fs.symlinkSync(workspace, link, process.platform === 'win32' ? 'junction' : 'dir'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('Environment does not permit creating symlinks.'); return; } throw error; }
  assert.throws(() => new Store(path.join(link, 'memory')), code('UNSAFE_PATH'));
});

test('registry lock prevents concurrent registration and leaves existing bindings intact', t => {
  const { store, workspace } = setup(t); const lock = path.join(store.root, 'registry.lock'); fs.writeFileSync(lock, '{"token":"other-registration"}');
  assert.throws(() => store.register('other', workspace), code('REGISTRY_LOCKED')); assert.equal(store.list()[0].id, 'demo'); assert.match(fs.readFileSync(lock, 'utf8'), /other-registration/);
});

test('corrupted orphan snapshot from an interrupted commit cannot be republished by retry', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream())); const next = stream(); next.events.push({ ...baseEvent('E3'), type: 'record_state', state: state() });
  store.beforeCommit = () => { throw new Error('abort'); }; assert.throws(() => store.write('demo', request(next, first.revision)), /abort/); store.beforeCommit = undefined;
  const revisions = path.join(store.root, 'projects', 'demo', 'revisions'); const orphan = fs.readdirSync(revisions).find(id => id !== first.revision)!;
  const target = path.join(revisions, orphan, 'modules', 'news', 'economy.json'); fs.writeFileSync(target, '{"checksum":"wrong","payload":{}}');
  assert.throws(() => store.write('demo', request(next, first.revision)), code('CORRUPT_STORE')); assert.equal(store.snapshot('demo').revision, first.revision);
});

test('bounded history retains explicit truncation and exact byte count for long decision bodies', t => {
  const { store } = setup(t); const value = stream(); value.events.push({ ...baseEvent('E3'), type: 'record_decision', decision: { ...decision(), body: 'Large decision evidence. '.repeat(1000) } }); store.write('demo', request(value));
  const result: any = store.history('demo', { raw_task: '查历史 D1', quote: '查历史 D1', ids: ['D1'], max_bytes: 1600 });
  assert.equal(result.records[0].truncated, true); assert.equal(result.records[0].versions[0].lifecycle, 'active'); assert.equal(result.records[0].versions[0].record.truncated, true); assert.ok(result.records[0].versions[0].record.excerpt.length > 0); assert.equal(result.bytes, Buffer.byteLength(JSON.stringify(result), 'utf8')); assert.ok(result.bytes <= 1600);
});

test('a distinct Node process cannot cross an active writer lock or commit a stale CAS revision', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream())); const next = stream(); next.events.push({ ...baseEvent('E3'), type: 'record_state', state: state() });
  const sourceURL = new URL('../src/store.ts', import.meta.url).href;
  const program = `import { Store } from ${JSON.stringify(sourceURL)}; const store = new Store(process.argv[1]); try { store.write('demo', JSON.parse(process.argv[2])); process.stdout.write('unexpected-success'); } catch (error) { process.stdout.write(error.code ?? error.message); }`;
  const run = (value: ReturnType<typeof request>) => execFileSync(process.execPath, ['--input-type=module', '-e', program, store.root, JSON.stringify(value)], { encoding: 'utf8' });
  store.beforeCommit = () => { assert.equal(run(request(next, first.revision)), 'WRITE_LOCKED'); };
  const second = store.write('demo', request(next, first.revision)); store.beforeCommit = undefined;
  const stale = structuredClone(next); stale.events.push({ ...baseEvent('E4'), type: 'record_state', replaces: 'S1', state: state('S2') });
  assert.equal(run(request(stale, first.revision)), 'STALE_REVISION'); assert.equal(store.snapshot('demo').revision, second.revision);
});


function appendRequest(events: Event[], base_revision: string | null, request_id = 'batch-1') {
  return { request_id, base_revision, authorization: request(stream()).authorization, events };
}
test('append adds State/Decision/CodePointer without returning old history and preserves the canonical prefix', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream()));
  const events: Event[] = [
    { ...baseEvent('E3'), type: 'record_state', state: { ...state(), verification: [{ ...state().verification[0], outcome: 'failed' }] } },
    { ...baseEvent('E4'), type: 'record_decision', decision: decision() },
    { ...baseEvent('E5'), type: 'record_code_pointer', pointer: { id: 'P1', feature_id: 'news', module_id: 'economy', requirement_ids: ['CR1'], path: 'Source/Wallet.cpp', symbol: 'Wallet', source_ref: source } }
  ];
  const input = appendRequest(events, first.revision); const result = store.append('demo', input);
  assert.equal(result.changed, true); assert.equal('stream' in result, false);
  assert.equal(canonical(store.exportStream('demo').stream!.events.slice(0, 2)), canonical(stream().events));
  const current = store.snapshot('demo').readModule('news', 'economy');
  assert.equal(current.states[0].verification[0].outcome, 'failed'); assert.equal(current.decision_refs[0].id, 'D1'); assert.equal(current.code_pointers[0].id, 'P1');
  assert.equal(store.append('demo', input).changed, false);
  const next = store.append('demo', appendRequest([{ ...baseEvent('E6'), type: 'record_state', replaces: 'S1', state: state('S2') }], result.revision, 'batch-2'));
  assert.deepEqual(store.append('demo', input), { revision: next.revision, committed_revision: result.revision, changed: false });
  assert.throws(() => store.append('demo', { ...input, events: [{ ...baseEvent('E7'), type: 'record_state', state: state('S3') }] }), code('REQUEST_ID_REUSED'));
  const inspected: any = store.inspect('demo', { feature_id: 'news', module_id: 'economy', ids: ['CR1', 'S2', 'D1'] });
  assert.equal(inspected.records.length, 3); assert.equal('body' in inspected.records[2], false); assert.ok(!inspected.reads.some((p: string) => /events.json|history/.test(p)));
});
test('append rejects stale bases, duplicate events, invalid scope, unknown fields and fabricated authorization', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream()));
  const event: Event = { ...baseEvent('E3'), type: 'record_state', state: state() };
  assert.throws(() => store.append('demo', appendRequest([event], null)), (e: unknown) => e instanceof RelayError && e.code === 'STALE_REVISION' && e.details?.current_revision === first.revision);
  assert.throws(() => store.append('demo', appendRequest([{ ...event, id: 'E2' }], first.revision)), code('DUPLICATE_EVENT'));
  assert.throws(() => store.append('demo', appendRequest([{ ...event, state: { ...state(), module_id: 'missing' } }], first.revision)), code('INVALID_SCOPE'));
  assert.throws(() => store.append('demo', { ...appendRequest([event], first.revision), stream: stream() }), code('INVALID_DATA'));
  assert.throws(() => store.append('demo', { ...appendRequest([event], first.revision), authorization: { ...request(stream()).authorization, project_id: 'other' } }), code('INVALID_AUTHORIZATION'));
  assert.equal(store.snapshot('demo').revision, first.revision);
});
test('append lock, pre-CURRENT failure and orphan receipts cannot manufacture successful commits', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream()));
  const input = appendRequest([{ ...baseEvent('E3'), type: 'record_state', state: state() }], first.revision);
  store.beforeCommit = () => {
    assert.throws(() => new Store(store.root).append('demo', input), code('WRITE_LOCKED'));
    assert.equal(store.snapshot('demo').revision, first.revision); throw Error('controlled interruption');
  };
  assert.throws(() => store.append('demo', input), /controlled interruption/); assert.equal(store.snapshot('demo').revision, first.revision);
  store.beforeCommit = undefined;
  assert.equal(store.append('demo', input).changed, true); assert.equal(store.append('demo', input).changed, false);
});
test('current inspect never resurrects superseded records and enforces its byte budget', t => {
  const { store } = setup(t); const first = store.write('demo', request(stream()));
  const second = store.append('demo', appendRequest([{ ...baseEvent('E3'), type: 'replace_requirement', replaces: 'CR1', requirement: requirement('CR2') }], first.revision));
  const result: any = store.inspect('demo', { feature_id: 'news', module_id: 'economy', ids: ['CR1', 'CR2'] });
  assert.equal(result.revision, second.revision); assert.deepEqual(result.missing, ['CR1']); assert.equal(result.records[0].id, 'CR2');
  assert.throws(() => store.inspect('demo', { feature_id: 'news', module_id: 'economy', ids: ['CR2'], max_bytes: 512 }), code('BUDGET_TOO_SMALL'));
});

test('32 MiB cumulative canonical boundary can be reopened; exceeding it refuses append without switching CURRENT', t => {
  const { store } = setup(t); const value = stream();
  for (let i = 0; i < 330; i++) value.events.push({ ...baseEvent(`bulk-event-${i}`), type: 'record_decision', decision: { ...decision(`bulk-${i}`), body: 'x'.repeat(100000) } });
  const target = 32 * 1024 * 1024;
  let i = 330;
  while (Buffer.byteLength(canonical(value), 'utf8') < target) {
    const event: Event = { ...baseEvent(`bulk-event-${i}`), type: 'record_decision', decision: { ...decision(`bulk-${i}`), body: '' } }; i++;
    value.events.push(event); const remaining = target - Buffer.byteLength(canonical(value), 'utf8');
    assert.ok(remaining > 0); event.decision.body = 'x'.repeat(Math.min(100000, remaining));
  }
  assert.equal(Buffer.byteLength(canonical(value)), target);
  const result = store.write('demo', request(value)); const reopened = new Store(store.root);
  assert.equal(reopened.exportStream('demo').revision, result.revision); assert.equal(reopened.snapshot('demo').readModule('news', 'economy').requirements[0].id, 'CR1');
  assert.throws(() => reopened.append('demo', appendRequest([{ ...baseEvent('overflow'), type: 'record_state', state: state() }], result.revision)), code('STREAM_TOO_LARGE'));
  assert.equal(reopened.snapshot('demo').revision, result.revision);
});
