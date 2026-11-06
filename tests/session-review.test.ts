import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, fileDigest, source } from './batch2-helpers.ts';

const feedback = [
  ['整体进度与交接', '缺少查看整体进度和交接的入口'],
  ['决策可见性', '跨模块找不到之前的决定'],
  ['路由歧义', '多意图表述经常路由到错误模块'],
  ['State过期', '代码变动后旧 State 没有过期提示'],
  ['改需求的代价', '需求小改就换 ID，原进度丢失'],
  ['写入难度', '更新记忆不应手写复杂事件'],
  ['待确认事项', '未定口径没有存放位置'],
  ['输出噪音', 'build 输出有重复 gap 和元数据'],
] as const;
const rules = [
  ['更新检查', '保存记忆时检查需求、状态、决定等记录是否齐全'],
  ['写入回执', '每次更新记忆后给出写入回执，说明写了什么和还缺什么'],
  ['新会话接续', '用全新会话验证是否能接续'],
] as const;

function setup(t: TestContext) {
  const s = fixture(t);
  s.upgrade();
  const session_id = 'b9e285a2-c951-4788-8b34-c4a7eb1bf1e4';
  const file = join(s.dir, `${session_id}.jsonl`);
  const session = { file, session_id };
  const row = (uuid: string, text: string, actor = 'user') => ({
    type: actor, uuid, sessionId: session_id, cwd: s.workspace,
    timestamp: '2026-01-02T00:00:00Z', message: { role: actor, content: text },
  });
  const write = (rows: ReturnType<typeof row>[]) => writeFileSync(file, rows.map(x => JSON.stringify(x) + '\n').join(''));
  const authorization = s.auth('write_memory');
  const revision = () => s.store.snapshot(s.id).revision;
  const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  let seq = 0;
  const cli = (command: string, input?: unknown, out?: string, error?: string) => {
    const args = [cliPath, command, '--store', s.store.root, '--project', s.id];
    if (input !== undefined) {
      const path = join(s.dir, `请求 ${++seq}.json`);
      writeFileSync(path, JSON.stringify(input), { flag: 'wx' });
      args.push('--input', path);
    }
    if (out) args.push('--out', out);
    const run = spawnSync(process.execPath, args, { encoding: 'utf8' });
    const result = JSON.parse(run.stdout);
    assert.equal(run.status, error ? 1 : 0, JSON.stringify(result) + run.stderr);
    if (error) assert.equal(result.error.code, error, run.stdout);
    return result;
  };
  const commit = (changes: unknown[], request_id: string) => s.store.append(s.id, s.store.prepare(s.id, {
    base_revision: revision(), request_id, authorization, changes,
  }));
  return { ...s, session, file, row, write, authorization, revision, cli, commit };
}

test('RV01/RV03/RV04: recover missed project decisions and feedback, reject conflicts, replay and withdraw with history', t => {
  const s = setup(t);
  const decision = (id: string, summary: string) => ({
    type: 'put_scoped_decision', expected_version: null, source_ref: source,
    decision: { id, summary, rationale: summary, status: 'accepted', scopes: [], requirement_refs: [], code_refs: [], alternatives: [], source_ref: source },
  });
  const question = (id: string, text: string) => ({
    type: 'record_question', source_ref: source, question: {
      id, text, project_id: s.id, feature_id: null, module_id: null, requirement_key: null,
      requirement_version_id: null, source_ref: source, blocks_actions: [],
    },
  });
  s.commit([
    ...rules.flatMap(([topic, statement], i) => i === 1 ? [] : [decision(`existing-rule-${i}`, `${topic}：${statement}`)]),
    ...feedback.slice(0, 7).map(([topic, statement], i) => question(`existing-feedback-${i}`, `${topic}：${statement}`)),
  ], 'initial-review-memory');
  const rows = [
    ...feedback.map(([topic, statement], i) => s.row(`feedback-${i}`, `反馈：${topic}：${statement}`)),
    ...rules.map(([topic, statement], i) => s.row(`rule-${i}`, `确认：${topic}：${statement}`)),
    s.row('agent', '确认：自动覆盖旧决定：以后遇到冲突直接覆盖', 'assistant'),
    s.row('example', '这是示例格式：\n确认：伪示例：不要当成已确认决定'),
    s.row('old-policy', '决定：验证入口：只读摘要即可'),
    s.row('later-correction', '更正：验证入口：验证时必须核对原始消息'),
  ];
  s.write(rows);
  const before = fileDigest(s.store.root);
  const first = s.cli('session-review', s.session);
  assert.equal(first.execution_authority, false);
  assert.equal(first.coverage.scanned_bytes, Buffer.byteLength(readFileSync(s.file)));
  assert.deepEqual(first.gaps, []);
  assert.equal(first.candidates.filter((x: { status: string }) => x.status === 'duplicate').length, 9);
  assert.deepEqual(first.candidates.filter((x: { status: string }) => x.status === 'conflict').map((x: { source: { message_id: string } }) => x.source.message_id), ['old-policy', 'later-correction']);
  assert.deepEqual(first.candidates.filter((x: { status: string }) => x.status === 'missing').map((x: { topic: string }) => x.topic), ['输出噪音', '写入回执']);
  assert.ok(first.candidates.every((x: { source: { message_id: string } }) => x.source.message_id !== 'agent'));
  assert.equal(fileDigest(s.store.root), before);
  const missing = first.candidates.find((x: { topic: string }) => x.topic === '写入回执');
  assert.equal(missing.source_ref.quote, rows.find(r => r.uuid === 'rule-1')!.message.content);
  assert.match(missing.source_ref.anchor, /^rule-1:user@\d+-\d+#[a-f0-9]{64}$/u);
  const prepare = (report: typeof first, candidate_id: string, request_id: string, extra = {}) => ({
    source: s.session, review_id: report.review_id, candidate_id, request_id, authorization: s.authorization, ...extra,
  });
  const denied = join(s.dir, 'refused.json');
  s.cli('session-review-prepare', prepare(first, first.candidates.find((x: { status: string }) => x.status === 'conflict').id, 'conflict'), denied, 'SESSION_REVIEW_NOT_READY');
  s.cli('session-review-prepare', prepare(first, missing.id, 'no-auth', { authorization: null }), denied, 'INVALID_DATA');
  s.cli('session-review-prepare', prepare(first, missing.id, 'old-auth', { authorization: {
    ...s.authorization, user_text: missing.source_ref.quote, source_ref: missing.source_ref,
  } }), denied, 'INVALID_AUTHORIZATION');
  // Omitting the duplicated text must not bypass the historical-text self-authorization guard.
  s.cli('session-review-prepare', prepare(first, missing.id, 'short-old-auth', { authorization: {
    action: 'write_memory', project_id: s.id,
    source_ref: { ...s.authorization.source_ref, quote: missing.source_ref.quote },
  } }), denied, 'INVALID_AUTHORIZATION');
  assert.equal(existsSync(denied), false);

  const prepared = join(s.dir, '补录决定.json');
  const shortAuth={ ...s.authorization };
  delete (shortAuth as Partial<typeof s.authorization>).user_text;
  assert.equal(s.cli('session-review-prepare', prepare(first, missing.id, 'review-recover', { authorization: shortAuth }), prepared).memory_written, false);
  assert.equal(JSON.parse(readFileSync(prepared, 'utf8')).authorization.user_text, s.authorization.source_ref.quote);
  assert.equal(fileDigest(s.store.root), before);
  assert.equal(s.cli('append', undefined, undefined, 'invalid_arguments').error.code, 'invalid_arguments');
  const append = (file: string) => s.cli('append', JSON.parse(readFileSync(file, 'utf8')));
  const receipt = append(prepared);
  assert.equal(receipt.changed, true);
  assert.equal(append(prepared).changed, false);
  const rereview = s.cli('session-review', s.session);
  assert.equal(rereview.candidates.find((x: { id: string }) => x.id === missing.id).status, 'duplicate');
  s.cli('session-review-prepare', prepare(first, missing.id, 'stale-review'), denied, 'STALE_SESSION_REVIEW');
  s.cli('session-review-prepare', prepare(rereview, missing.id, 'duplicate-review'), denied, 'SESSION_REVIEW_NOT_READY');

  const feedbackCandidate = rereview.candidates.find((x: { topic: string }) => x.topic === '输出噪音');
  const feedbackPrepared = join(s.dir, '补录反馈.json');
  s.cli('session-review-prepare', prepare(rereview, feedbackCandidate.id, 'feedback-recover'), feedbackPrepared);
  append(feedbackPrepared);
  const questions = s.cli('questions', {});
  const recoveredFeedback = questions.items.find((x: { id: string }) => x.id === feedbackCandidate.record_id);
  assert.deepEqual(recoveredFeedback.blocks_actions, []);

  // A fresh CLI receives only a natural question; then a fresh resume starts from the stored task.
  const found = s.cli('discover', { query: '保存记忆完了要给什么回执？', kinds: ['scoped_decision'] });
  assert.ok(found.items.slice(0, 5).some((x: { id: string }) => x.id === missing.record_id));
  const data = s.cli('records', { ids: [missing.record_id] }).items[0].data;
  assert.equal(data.rationale, rules[1][1]);
  assert.deepEqual(data.source_ref, missing.source_ref);
  const capture = Object.fromEntries(['requirements', 'states', 'decisions', 'questions', 'knowledge', 'pointers']
    .map(k => [k, { status: 'unchanged', reason: 'TEST ONLY current records already saved' }]));
  const task = {
    id: 'cold-task', summary: '接着更新记忆', status: 'active', scopes: [], requirement_refs: [], source_ref: source, code_refs: [],
    goal: '保存新的开发进度', last_completed: [], in_progress: '等待核对回执规则', next_action: '按规则核对写入回执',
    preconditions: [], record_refs: [], capture,
  };
  s.commit([{ type: 'put_task', expected_version: null, task, source_ref: source },
    { type: 'select_task', task_id: task.id, expected_task_id: null, source_ref: source }], 'review-task');
  const cold = s.cli('resume', { requested_action: 'edit' });
  assert.equal(cold.status, 'ready');
  assert.ok(cold.required_records.some((x: { id: string }) => x.id === missing.record_id));
  assert.ok(cold.required_records.every((x: { id: string }) => !first.candidates.some((y: { status: string; record_id: string }) => y.status === 'conflict' && y.record_id === x.id)));

  const withdraw = (record_id: string, name: string) => {
    const out = join(s.dir, `${name}.json`);
    s.cli('session-review-withdraw', { record_id, expected_version: 1, reason: 'TEST ONLY 撤回补录',
      base_revision: s.revision(), authorization: s.authorization, request_id: name }, out);
    append(out);
  };
  const lookup = (id: string) => s.cli('get-history', { raw_task: `历史 ${id}`, quote: `历史 ${id}`, ids: [id] }).records[0].versions;
  withdraw(missing.record_id, 'withdraw-decision');
  withdraw(feedbackCandidate.record_id, 'withdraw-feedback');
  const history = lookup(missing.record_id);
  assert.deepEqual(history.map((x: { lifecycle: string }) => x.lifecycle), ['active', 'retired']);
  assert.deepEqual(history[0].source_ref, missing.source_ref);
  assert.equal(history[1].record.reason, 'TEST ONLY 撤回补录');
  assert.deepEqual(lookup(feedbackCandidate.record_id).map((x: { lifecycle: string }) => x.lifecycle), ['open', 'dismissed']);
  assert.ok(s.cli('resume', { requested_action: 'edit' }).required_records.every((x: { id: string }) => x.id !== missing.record_id));
  const after = s.cli('session-review', s.session);
  assert.equal(after.candidates.find((x: { id: string }) => x.id === missing.id).status, 'withdrawn');
  assert.equal(after.candidates.find((x: { id: string }) => x.id === feedbackCandidate.id).status, 'withdrawn');
  s.cli('session-review-prepare', prepare(after, missing.id, 'no-resurrection'), denied, 'SESSION_REVIEW_NOT_READY');
});

test('RV02/RV03: missing, partial or changed source and unverified quotes cannot be prepared', t => {
  const s = setup(t);
  const first = s.cli('session-review', s.session);
  assert.deepEqual(first.gaps, ['source_unavailable']);
  assert.deepEqual(first.candidates, []);
  const actual = s.row('raw', '写入回执得给用户看清楚写了什么。');
  const fake = s.row('agent', '写入回执以后自动写就好。', 'assistant');
  const missing = { message_id: actual.uuid, quote: actual.message.content, kind: 'decision', topic: '写入回执' };
  s.write([actual, fake]);
  const request = { ...s.session, selections: [missing] };
  const exact = s.cli('session-review', request);
  assert.equal(exact.candidates[0].source_ref.quote, actual.message.content);
  const fabricated = s.cli('session-review', { ...s.session, selections: [{ ...missing, message_id: fake.uuid, quote: fake.message.content }] });
  assert.deepEqual(fabricated.gaps, ['unverified_selection']);
  assert.deepEqual(fabricated.candidates, []);
  const out = join(s.dir, 'unwritten.json');
  appendFileSync(s.file, '{ partial');
  const partial = s.cli('session-review', request);
  assert.deepEqual(partial.gaps, ['unterminated_last_line']);
  assert.equal(partial.candidates[0].status, 'source_gap');
  const prepare = (report: typeof exact) => ({ source: request, review_id: report.review_id,
    candidate_id: exact.candidates[0].id, request_id: 'no-write-from-gap', authorization: s.authorization });
  s.cli('session-review-prepare', prepare(exact), out, 'STALE_SESSION_REVIEW');
  s.cli('session-review-prepare', prepare(partial), out, 'SESSION_REVIEW_NOT_READY');
  assert.equal(existsSync(out), false);
  s.write([actual, { ...fake, message: { ...fake.message, content: fake.message.content.replace('自动', '手动') } }]);
  s.cli('session-review-prepare', prepare(exact), out, 'STALE_SESSION_REVIEW');
  rmSync(s.file);
  s.cli('session-review-prepare', prepare(exact), out, 'STALE_SESSION_REVIEW');
});

test('a late correction after the first page and an existing opposite decision block historical candidates', t => {
  const s = setup(t);
  const summary = '确认：写入回执：旧口径是不用汇报';
  const rows = [s.row('old', summary), ...Array.from({ length: 50 }, (_, i) => s.row(`other-${i}`, '后续讨论', 'assistant')),
    s.row('correction', '更正：写入回执：每次都汇报实际写入')];
  s.write(rows);
  const review = s.store.sessionReview(s.id, s.session);
  assert.equal(review.coverage.pages, 2);
  assert.deepEqual(review.candidates.map(x => x.status), ['conflict', 'conflict']);
  s.commit([{ type: 'put_scoped_decision', expected_version: null, source_ref: source,
    decision: { id: 'current-receipt', summary: '写入回执：每次都汇报实际写入', status: 'accepted',
      rationale: '用户已经确认', scopes: [], requirement_refs: [], code_refs: [], source_ref: source, alternatives: [] } }], 'receipt-current');
  s.write([rows[0]]);
  const againstMemory = s.store.sessionReview(s.id, s.session);
  assert.equal(againstMemory.candidates[0].status, 'conflict');
  assert.deepEqual(againstMemory.candidates[0].related_records.map(x => x.id), ['current-receipt']);
});
