import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, source, fileDigest } from './batch2-helpers.ts';

const common = (id: string) => ({ id, summary: 'TEST ONLY ' + id, scopes: [], requirement_refs: [], code_refs: [], source_ref: source });
const capture = Object.fromEntries(['requirements','states','decisions','questions','knowledge','pointers']
  .map(k => [k, { status: 'unchanged', reason: 'TEST ONLY' }]));
const payload = (kind: string, id: string): any => kind === 'decision'
  ? { ...common(id), status: 'accepted', rationale: '已确认理由', alternatives: [] }
  : kind === 'knowledge' ? { ...common(id), kind: 'solution', body: '已确认的项目知识', applies_when: [], not_for: [], aliases: [], evidence: { kind: 'user_confirmed', observed_at: null, source_ref: source } }
  : { ...common(id), status: 'active', goal: '核对输入', last_completed: [], in_progress: '待测', next_action: '等待确认', preconditions: [], record_refs: [], capture };
const type = (kind: string) => kind === 'decision' ? 'put_scoped_decision' : 'put_' + kind;
const codeRef = () => ({ path: 'missing-but-not-read.cpp', symbol: 'SomeFunction', sha256: null, observed_at: null });

function failure(work: () => unknown, field: string, record: string) {
  let thrown: any;
  try { work(); } catch (error) { thrown = error; }
  assert.ok(thrown, 'Invalid input must fail.');
  assert.equal(thrown.code, 'INVALID_DATA');
  assert.equal(thrown.details?.field, field);
  assert.equal(thrown.details?.record_id, record);
  assert.ok(thrown.message.startsWith(field + ': '), thrown.message);
  assert.ok(/symbol|scope=file|scope="file"/u.test(thrown.message), thrown.message);
  return thrown;
}

test('prepare pinpoints missing/null/empty symbols in mixed knowledge/decision/task batches, before filesystem reads', t => {
  const s = fixture(t); s.upgrade();
  const before = fileDigest(s.store.root);
  for (const kind of ['knowledge', 'decision', 'task']) {
    for (const bad of ['absent', null, '', '   ', 12]) {
      for (const capture_code_baselines of [false, true]) {
        const target = payload(kind, 'bad-' + kind);
        const ref: any = { ...codeRef(), path: 'second-missing.cpp' };
        if (bad === 'absent') delete ref.symbol; else ref.symbol = bad;
        target.code_refs = [codeRef(), ref];
        const changes = [
          { type: 'put_scoped_decision', expected_version: null, decision: payload('decision', 'good-record'), source_ref: source },
          { type: type(kind), expected_version: null, [kind]: target, source_ref: source },
        ];
        failure(() => s.store.prepare(s.id, { request_id: 'bad-input', base_revision: s.store.snapshot(s.id).revision,
          authorization: s.auth('write_memory'), capture_code_baselines, changes }), `changes[1].${kind}.code_refs[1].symbol`, target.id);
      }
    }
  }
  assert.equal(fileDigest(s.store.root), before);
  t.diagnostic('30 invalid-symbol combinations checked; failed prepare neither commits the valid prefix nor reads missing baseline files.');
});

test('direct append reports the absolute event and code reference field without switching CURRENT', t => {
  const s = fixture(t); s.upgrade();
  const count = s.store.exportStream(s.id).stream!.events.length;
  const before = fileDigest(s.store.root);
  const item = payload('decision', 'direct-bad');
  item.code_refs = [{ ...codeRef(), symbol: null }];
  failure(() => s.store.append(s.id, { request_id: 'bad-direct', base_revision: s.store.snapshot(s.id).revision,
    authorization: s.auth('write_memory'), events: [{ id: 'bad-direct-event', type: 'put_scoped_decision',
      recorded_at: new Date().toISOString(), source_ref: source, expected_version: null, decision: item }] }),
    `events[${count}].decision.code_refs[0].symbol`, item.id);
  assert.equal(fileDigest(s.store.root), before);
});

test('baseline diagnostics also locate conflicting scope, malformed hashes/dates and unavailable files', t => {
  const s=fixture(t);s.upgrade();
  const before=fileDigest(s.store.root);
  const cases=[
    {ref:{...codeRef(),scope:'function'},field:'scope',code:'INVALID_DATA'},
    {ref:{...codeRef(),scope:'file'},field:'symbol',code:'INVALID_DATA'},
    {ref:{...codeRef(),sha256:'not-a-hash'},field:'sha256',code:'INVALID_DATA'},
    {ref:{...codeRef(),observed_at:'2026-01-01T00:00:00Z'},field:'observed_at',code:'INVALID_DATA'},
    {ref:{...codeRef(),sha256:'a'.repeat(64),observed_at:'not-a-date'},field:'observed_at',code:'INVALID_DATA'},
    {ref:codeRef(),field:'path',code:'CODE_BASELINE_UNAVAILABLE',capture:true},
  ];
  for(const item of cases){
    const target=payload('decision','baseline-error');target.code_refs=[item.ref];
    assert.throws(()=>s.store.prepare(s.id,{request_id:'bad-baseline',base_revision:s.store.snapshot(s.id).revision,
      authorization:s.auth('write_memory'),capture_code_baselines:item.capture??false,
      changes:[{type:'put_scoped_decision',expected_version:null,source_ref:source,decision:target}]}),
      {code:item.code,details:{field:'changes[0].decision.code_refs[0].'+item.field,record_id:target.id}});
  }
  assert.equal(fileDigest(s.store.root),before);
});

test('compiled CLI emits the same structured path and no prepared output file for null symbol', t => {
  const s = fixture(t); s.upgrade();
  const target = payload('decision', 'cli-null-symbol'); target.code_refs = [{ ...codeRef(), symbol: null }];
  const file = join(s.dir, 'input.json'), out = join(s.dir, 'not-created.json');
  writeFileSync(file, JSON.stringify({ request_id: 'null-cli', base_revision: s.store.snapshot(s.id).revision,
    authorization: s.auth('write_memory'), changes: [{ type: 'put_scoped_decision', expected_version: null, decision: target, source_ref: source }] }));
  const before = fileDigest(s.store.root);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'prepare', '--store', s.store.root,
    '--project', s.id, '--input', file, '--out', out], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  const error = JSON.parse(result.stdout).error;
  assert.equal(error.details?.field, 'changes[0].decision.code_refs[0].symbol');
  assert.equal(error.details?.record_id, target.id);
  assert.ok(error.message.startsWith(error.details.field + ': '));
  assert.equal(existsSync(out), false);
  assert.equal(fileDigest(s.store.root), before);
});
