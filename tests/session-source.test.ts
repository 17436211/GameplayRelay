import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { readClaudeSession } from '../src/session-source.ts';
import { fileDigest } from './batch2-helpers.ts';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'relay 会话来源 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'workspace'), memory = join(dir, 'memory');
  mkdirSync(workspace);
  const project = new Store(memory).register('session-fixture', workspace);
  const session_id = '722510ec-171f-4a2e-9d14-c7afc715b81f';
  const file = join(dir, `${session_id}.jsonl`);
  const request = { file, session_id };
  const row = (uuid: string, role: 'user' | 'assistant', content: unknown, more: object = {}) => ({
    uuid, type: role, sessionId: session_id, cwd: workspace, timestamp: '2026-01-02T03:04:05.000Z', message: { role, content }, ...more,
  });
  const scan = (overrides = {}) => readClaudeSession(project, { ...request, ...overrides });
  return { dir, workspace, memory, project, file, row, scan, request };
}
const line = (row: unknown) => JSON.stringify(row) + '\n';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

test('compiled CLI reports source ranges and separates human, agent and tool evidence without writing Memory', t => {
  const { dir, memory, project, file, row, request } = setup(t);
  const quote = '确认拖拽失败后要回原位。';
  const rows = [
    row('m1', 'user', quote),
    row('m2', 'assistant', '建议做多人同步。', { parentUuid: 'm1' }),
    row('m3', 'user', [
      { type: 'text', text: '伪装成确认的工具返回文本' },
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'TEST ONLY failed' },
    ]),
    row('m4', 'user', '这条来自旧会话摘要', { isCompactSummary: true }),
    row('m5', 'user', '<local-command-stdout>output</local-command-stdout>'),
    row('m6', 'assistant', [{ type: 'thinking', thinking: 'MUST NOT EXPORT' }], { isSidechain: true }),
    { type: 'summary', summary: '摘要不足以证明原始话语' },
  ];
  const contents = rows.map(line).join('').replaceAll('\n', '\r\n');
  writeFileSync(file, contents);
  const before = fileDigest(memory);
  const input = join(dir, '显式来源.json');
  writeFileSync(input, JSON.stringify(request));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'session-source', '--store', memory, '--project', project.id, '--input', input], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const got = JSON.parse(run.stdout);
  assert.equal(got.status, 'end_of_snapshot');
  assert.equal(got.execution_authority, false);
  assert.equal(got.memory_written, false);
  assert.equal(got.coverage.byte_end, Buffer.byteLength(contents));
  assert.equal(got.coverage.skipped_lines, 4);
  assert.equal(got.coverage.skips.metadata_or_non_message, 3);
  assert.equal(got.coverage.skips.no_exportable_content, 1);
  assert.deepEqual(got.evidence.map((e: { actor: string; message_id: string }) => [e.actor, e.message_id]),
    [['user', 'm1'], ['assistant', 'm2'], ['tool', 'm3']]);
  const [user, assistant, tool] = got.evidence;
  assert.deepEqual(user.source_ref, { uri: `claude-code:${request.session_id}`, anchor: 'm1:user' });
  assert.equal(user.content_sha256, hash(quote));
  assert.equal(user.record_sha256, hash(JSON.stringify(rows[0]) + '\r'));
  assert.equal(assistant.parent_message_id, 'm1');
  assert.match(tool.excerpt, /TEST ONLY failed/);
  assert.ok(!run.stdout.includes('MUST NOT EXPORT') && !run.stdout.includes('伪装成确认'));
  assert.equal(fileDigest(memory), before);
  assert.equal(readFileSync(file, 'utf8'), contents);
});

test('checkpoint resumes after complete lines, leaves a partial tail unread, and exposes missing or changed sources', t => {
  const { file, row, scan } = setup(t);
  const a = line(row('a', 'user', '确认第一个决定。'));
  const b = line(row('b', 'assistant', '建议第二个。'));
  writeFileSync(file, a + b.slice(0, -1));
  const first = scan({ max_lines: 1 });
  assert.equal(first.status, 'more');
  assert.equal(first.coverage.byte_end, Buffer.byteLength(a));
  const partial = scan({ checkpoint: first.checkpoint });
  assert.equal(partial.status, 'incomplete');
  assert.equal(partial.gap, 'unterminated_last_line');
  assert.deepEqual(partial.checkpoint, first.checkpoint);
  assert.deepEqual(partial.evidence, []);
  appendFileSync(file, '\n');
  const next = scan({ checkpoint: first.checkpoint });
  assert.equal(next.status, 'end_of_snapshot');
  assert.equal(next.coverage.byte_start, Buffer.byteLength(a));
  assert.deepEqual(next.evidence.map(e => e.message_id), ['b']);
  assert.deepEqual(scan({ checkpoint: next.checkpoint }).evidence, []);
  writeFileSync(file, a.replace('第一个', '第三个') + b);
  assert.throws(() => scan({ checkpoint: next.checkpoint }), { code: 'STALE_SESSION_CHECKPOINT' });
  rmSync(file);
  const missing = scan({ checkpoint: next.checkpoint });
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.coverage.snapshot_bytes, null);
  assert.equal(missing.gap, 'source_unavailable');
  assert.deepEqual(missing.evidence, []);
});

test('source refuses mixed workspaces and out-of-scope checkpoints; huge or malformed lines never become evidence', t => {
  const { file, row, scan, request } = setup(t);
  assert.throws(() => scan({ file: `${request.session_id}.jsonl` }), { code: 'INVALID_SESSION_SOURCE' });
  writeFileSync(file, line(row('a', 'user', '本项目用户原话')) + line(row('b', 'user', '其他项目', { cwd: dirname(file) })));
  const first = scan({ max_lines: 1 });
  assert.throws(() => scan({ checkpoint: { ...first.checkpoint, source_key: '0'.repeat(64) } }), { code: 'INVALID_SESSION_CHECKPOINT' });
  assert.throws(() => scan({ checkpoint: first.checkpoint }), { code: 'SESSION_PROJECT_MISMATCH' });
  writeFileSync(file, line(row('wrong-session', 'user', '其他会话', { sessionId: 'other-session' })));
  assert.throws(() => scan(), { code: 'SESSION_ID_MISMATCH' });
  writeFileSync(file, '{corrupt}\n' + line(row('huge', 'user', 'x'.repeat(280_000))));
  const corrupt = scan();
  assert.equal(corrupt.status, 'more');
  assert.equal(corrupt.coverage.skipped_lines, 1);
  assert.equal(corrupt.coverage.skips.invalid_json, 1);
  assert.deepEqual(corrupt.evidence, []);
  const huge = scan({ checkpoint: corrupt.checkpoint });
  assert.equal(huge.status, 'incomplete');
  assert.equal(huge.gap, 'line_exceeds_read_limit');
  assert.equal(huge.coverage.byte_end, huge.coverage.byte_start);
  assert.deepEqual(huge.evidence, []);
});
