import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type LegacyTrial = 'v021' | 'v022';
export const trialSource = { uri: 'fixture:trial-upgrade-only', anchor: 'synthetic', quote: 'TEST ONLY isolated trial authorization' };
type Trial = {
  oldVersion: LegacyTrial; root: string; workspace: string; memory: string;
  invoke: (command: string, args: string[], expectedError?: string) => any;
  audit: (before: string, after: string, plan: string, shouldFail?: boolean) => any;
  snapshot: () => string;
  afterSeed?: (project: string, revision: string) => void;
  interrupt?: (project: string, request: unknown) => void;
  checkOld?: (project: string, revision: string, writable: boolean) => void;
};

export function trialFixtureInfo(oldVersion: LegacyTrial) {
  return JSON.parse(readFileSync(new URL(`fixtures/${oldVersion}/metadata.json`, import.meta.url), 'utf8')) as {
    project_id: string; revision: string; synthetic_only: boolean;
  };
}

export function runTrialUpgrade({ oldVersion, root, workspace, memory, invoke, audit, snapshot, afterSeed, interrupt, checkOld }: Trial) {
  const meta = trialFixtureInfo(oldVersion);
  assert.equal(meta.synthetic_only, true);
  const project = meta.project_id;
  const input = (name: string, value: unknown) => {
    const file = join(root, `${name}.json`);
    writeFileSync(file, JSON.stringify(value), { flag: 'wx' });
    return file;
  };
  const out = (name: string) => join(root, `${name}.json`);
  const run = (command: string, args: string[] = [], error?: string) => invoke(command, ['--store', memory, '--project', project, ...args], error);
  const auth = (action: string) => ({ action, project_id: project, user_text: trialSource.quote, source_ref: trialSource });
  mkdirSync(workspace);
  run('register', ['--workspace', workspace]);
  const projectDir = join(memory, 'projects', project);
  cpSync(new URL(`fixtures/${oldVersion}/revision`, import.meta.url), join(projectDir, 'revisions', meta.revision), { recursive: true });
  writeFileSync(join(projectDir, 'CURRENT'), meta.revision + '\n');
  afterSeed?.(project, meta.revision);
  checkOld?.(project, meta.revision, true);
  const original = snapshot();
  const compatibility = run('compatibility');
  assert.equal(compatibility.revision, meta.revision);
  assert.equal(compatibility.upgrade_required, true);
  const plan = run('upgrade-plan');
  assert.equal(plan.base_revision, meta.revision);
  assert.equal(plan.memory_written, false);
  const before = out('旧事件导出');
  run('export', ['--out', before]);
  assert.equal(snapshot(), original, 'Plan and baseline export must leave Memory unchanged.');
  if (compatibility.automatic) {
    run('ensure-ready', [], 'ENTRY_NOT_CONFIRMED');
    assert.equal(snapshot(), original, 'Old entry confirmation must fail without touching the copy.');
    run('upgrade-policy', ['--input', input('暂停复制库自动升级', { automatic: false, authorization: auth('configure_upgrade') })]);
    assert.equal(run('compatibility').revision, meta.revision);
  }
  const request = { base_revision: plan.base_revision, plan_id: plan.plan_id, authorization: auth('upgrade_memory'),
    entry_confirmation: { ...plan.required_entry, source_ref: trialSource } };
  const wrong = { ...request, entry_confirmation: { ...request.entry_confirmation, cli_path: join(root, 'old entry.js') } };
  const beforeInvalid = snapshot();
  run('upgrade', ['--input', input('错误入口', wrong)], 'ENTRY_NOT_CONFIRMED');
  assert.equal(snapshot(), beforeInvalid);
  interrupt?.(project, request);
  if (interrupt) {
    assert.equal(run('compatibility').revision, meta.revision, 'Interrupted publication must keep the old revision readable.');
    checkOld?.(project, meta.revision, true);
  }
  const upgradeFile = input('批准升级', request);
  const upgraded = run('upgrade', ['--input', upgradeFile]);
  assert.equal(upgraded.revision, plan.target_revision);
  assert.equal(upgraded.changed, true);
  assert.ok(upgraded.backup_id);
  assert.equal(run('upgrade', ['--input', upgradeFile]).changed, false);
  const after = out('新事件导出');
  run('export', ['--out', after]);
  const planFile = input('迁移预览', plan);
  const report = audit(before, after, planFile);
  const oldEvents = JSON.parse(readFileSync(before, 'utf8')).stream.events;
  assert.equal(report.preserved_events, oldEvents.length);
  assert.ok(report.by_type.record_requirement > 0);
  assert.ok(report.by_type.record_decision > 0);
  const changed = JSON.parse(readFileSync(after, 'utf8'));
  changed.stream.events[0].source_ref.anchor = 'tampered';
  assert.equal(audit(before, input('对账反例', changed), planFile, true).status, 'fail');
  const published = snapshot();
  checkOld?.(project, upgraded.revision, false);
  assert.equal(snapshot(), published, 'Refused legacy reads/writes must not change the migrated copy.');
  const rollback = (base_revision: string, suffix: string) => input(`回退-${suffix}`, {
    backup_id: upgraded.backup_id, base_revision, authorization: auth('rollback_upgrade'),
  });
  assert.equal(run('rollback-upgrade', ['--input', rollback(upgraded.revision, '无新写入')]).revision, meta.revision);
  checkOld?.(project, meta.revision, true);
  assert.equal(run('upgrade', ['--input', upgradeFile]).revision, upgraded.revision);
  assert.equal(run('ensure-ready').upgraded, false);
  assert.equal(run('resume').status, 'no_task', 'Migrated data alone must not invent a current task.');

  const tracked = join(workspace, 'DragRules.cpp');
  writeFileSync(tracked, '// TEST ONLY: first draft\n');
  const a = { ...trialSource, anchor: 'session-a' }, b = { ...trialSource, anchor: 'session-b' };
  const decision = { id: 'trial-input-decision', summary: '重连只从共享入口消费输入', scopes: [], requirement_refs: [],
    source_ref: a, code_refs: [], status: 'accepted', rationale: '同一手势只能消费一次，避免视图重复处理。', alternatives: ['各个视图各自绑定'] };
  const question = { id: 'trial-verify-question', project_id: project, feature_id: 'observatory', module_id: 'layout',
    requirement_key: 'layout-drag', requirement_version_id: 'layout-drag', text: '触屏操作尚未验证', blocks_actions: ['verify'], source_ref: a };
  const capture = (changed: string[]) => Object.fromEntries(['requirements','states','decisions','questions','knowledge','pointers']
    .map(k => [k, { status: changed.includes(k) ? 'changed' : 'unchanged', reason: 'TEST ONLY read the current records' }]));
  const task = { id: 'trial-drag-task', summary: '接续重连输入开发', scopes: [{ feature_id: 'observatory', module_id: 'layout' }],
    requirement_refs: [{ key: 'layout-drag', version_id: 'layout-drag' }], source_ref: a, code_refs: [
      { path: 'DragRules.cpp', symbol: 'drag', sha256: null, observed_at: null },
    ], status: 'active', goal: '统一重连输入', last_completed: [], in_progress: '等待核对共享入口',
    next_action: '检查重复消费路径', preconditions: ['未进行设备实测'], record_refs: [{ id: decision.id, version: 1 }, { id: question.id, version: 1 }],
    capture: capture(['decisions','questions']) };
  const append = (request_id: string, base_revision: string, changes: unknown[]) => {
    const output = out(`准备-${request_id}`);
    run('prepare', ['--input', input(`输入-${request_id}`, { request_id, base_revision, changes,
      authorization: auth('write_memory'), capture_code_baselines: true }), '--out', output]);
    const result = run('append', ['--input', output]);
    assert.equal(result.changed, true);
    return result.revision as string;
  };
  const revisionA = append('trial-session-a', upgraded.revision, [
    { type: 'put_scoped_decision', expected_version: null, decision, source_ref: a },
    { type: 'record_question', question, source_ref: a },
    { type: 'put_task', expected_version: null, task, source_ref: a },
    { type: 'select_task', task_id: task.id, expected_task_id: null, source_ref: a },
  ]);
  const readAction = (requested_action: string, name: string) => run('resume', ['--input', input(name, { requested_action })]);
  const freshB = readAction('edit', 'B 只读恢复');
  assert.equal(freshB.status, 'ready', JSON.stringify(freshB.gaps));
  assert.equal(freshB.revision, revisionA);
  assert.equal(freshB.task.data.next_action, task.next_action);
  assert.equal(freshB.required_records.find((r: { id: string }) => r.id === decision.id).data.rationale, decision.rationale);
  assert.equal(readAction('verify', 'B 验证阻塞').status, 'needs_review');
  writeFileSync(tracked, '// TEST ONLY: revised input path, not device tested\n');
  const changedCode = readAction('edit', 'B 代码外部改变');
  assert.equal(changedCode.status, 'needs_review');
  assert.ok(changedCode.gaps.some((g: { code: string }) => g.code === 'code_changed'));
  const revisionB = append('trial-session-b', revisionA, [
    { type: 'put_task', expected_version: 1, source_ref: b, task: { ...task, source_ref: b,
      last_completed: ['已核对共享入口的代码改动；未做设备实测'], in_progress: '等待触屏验证', next_action: '准备本地触屏验证',
      capture: capture([]) } },
  ]);
  const stable = snapshot();
  const freshC = readAction('edit', 'C 只读恢复');
  assert.equal(freshC.status, 'ready', JSON.stringify(freshC.gaps));
  assert.equal(freshC.revision, revisionB);
  assert.equal(freshC.task.version, 2);
  assert.equal(freshC.task.data.next_action, '准备本地触屏验证');
  assert.equal(freshC.shared.sources[freshC.task.source_ref_id].anchor, 'session-b');
  assert.ok(freshC.required_records.some((r: { id: string }) => r.id === decision.id));
  assert.ok(freshC.required_records.some((r: { id: string }) => r.id === question.id));
  assert.ok(freshC.verification.every((v: { completion_supported: boolean }) => !v.completion_supported));
  assert.ok(freshC.reads.every((path: string) => !/events\.json$|(?:^|\/)history\//u.test(path)));
  assert.ok(Buffer.byteLength(JSON.stringify(freshC), 'utf8') <= 20_000);
  assert.equal(readAction('verify', 'C 验证仍阻塞').status, 'needs_review');
  run('rollback-upgrade', ['--input', rollback(revisionB, '已有新进度')], 'ROLLBACK_HAS_NEW_WRITES');
  assert.equal(snapshot(), stable, 'Refused rollback and cold resume must not change new progress.');
  const final = out('保留新进度');
  run('export', ['--out', final]);
  const finalEvents = JSON.parse(readFileSync(final, 'utf8')).stream.events;
  assert.deepEqual(finalEvents.slice(0, oldEvents.length), oldEvents);
  const added = finalEvents.slice(plan.events);
  assert.deepEqual(added.map((event: { type: string }) => event.type), [
    'compatibility_guard', 'put_scoped_decision', 'record_question', 'put_task', 'select_task', 'put_task',
  ]);
  assert.equal(added[0].minimum_cli_version, '1.0.0');
  assert.ok(added[3].task.code_refs[0].workspace_id);
  assert.equal(added[5].task.code_refs[0].workspace_id, added[3].task.code_refs[0].workspace_id);
  return { preserved: oldEvents.length, before: meta.revision, after: upgraded.revision, sessionA: revisionA, sessionB: revisionB };
}
