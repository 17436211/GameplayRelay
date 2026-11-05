import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';

export function checkFieldFeedback({ invoke, input, root, workspace, authorization, revision, selectedTask }: {
  invoke: (command: string, ...args: string[]) => any;
  input: (name: string, value: unknown) => string;
  root: string; workspace: string; authorization: any; revision: string; selectedTask: string | null;
}) {
  const source_ref = authorization.source_ref, out = (name: string) => join(root, name + '.json');
  let seq = 0;
  const record = (id: string) => ({ id, summary: '包内反馈回归 ' + id, scopes: [], requirement_refs: [], code_refs: [], source_ref });
  const capture = (changed = false) => Object.fromEntries(['requirements','states','decisions','questions','knowledge','pointers']
    .map(k => [k, { status: changed && k === 'decisions' ? 'changed' : 'unchanged', reason: 'TEST ONLY packaged acceptance' }]));
  const task = { ...record('packaged-field-task'), status: 'active', goal: '核对反馈修复', last_completed: [],
    in_progress: '等待验证', next_action: '核对项目决定', preconditions: ['没有 UE 实测'], record_refs: [], capture: capture(true) };
  const save = (changes: unknown[], shortAuth = false) => {
    const file = out('字段回归追加-' + ++seq);
    const auth = { ...authorization }; if (shortAuth) delete auth.user_text;
    invoke('prepare', '--input', input('字段回归请求-' + seq, {
      request_id: 'packaged-fields-' + seq, base_revision: revision, authorization: auth, changes, capture_code_baselines: true,
    }), '--out', file);
    revision = invoke('append', '--input', file).revision;
  };
  writeFileSync(join(workspace, 'FieldRules.cpp'), '// TEST ONLY full file baseline\n', { flag: 'wx' });
  save([
    ...Array.from({ length: 21 }, (_, i) => ({ type: 'put_scoped_decision', expected_version: null, source_ref,
      decision: { ...record('packaged-field-' + i), status: 'accepted', rationale: '真实决定的理由'.repeat(75), alternatives: [],
        code_refs: i === 0 ? [{ path: 'FieldRules.cpp', scope: 'file', sha256: null, observed_at: null }] : [] } })),
    { type: 'put_task', expected_version: null, task, source_ref },
    { type: 'select_task', task_id: task.id, expected_task_id: selectedTask, source_ref },
  ], true);
  const restored = invoke('resume');
  assert.equal(restored.status, 'ready'); assert.ok(restored.required_count >= 22); assert.equal(restored.restored_count, restored.required_count);
  assert.equal(restored.budget.auto_expanded_from, 20000); assert.ok(restored.budget.used_bytes <= 65536);
  const explicit = invoke('resume', '--input', input('显式两万限制', { max_bytes: 20000 }));
  assert.equal(explicit.status, 'incomplete');
  const baseline = invoke('records', '--input', input('文件级引用核对', { ids: ['packaged-field-0'] })).items[0];
  assert.equal(baseline.data.code_refs[0].symbol, '@file'); assert.ok(baseline.data.code_refs[0].sha256);
  const old = invoke('records', '--input', input('旧决定核对', { ids: ['layout-current-decision'] })).items[0];
  save([{ type: 'put_scoped_decision', expected_version: null, supersedes: old.id, source_ref,
    decision: { ...record('packaged-replaces-legacy'), scopes: old.scopes, requirement_refs: old.requirement_refs,
      status: 'accepted', rationale: '新版决定明确替代原有口径', alternatives: [] } }]);
  const retired = invoke('records', '--input', input('替代结果核对', { ids: [old.id] })).items[0];
  assert.equal(retired.lifecycle, 'superseded'); assert.equal(retired.replaced_by, 'packaged-replaces-legacy');
  assert.deepEqual(retired.source_ref, old.source_ref);
  save([{ type: 'put_task', expected_version: 1, source_ref, task: { ...task, status: 'completed',
    capture: capture(), last_completed: ['本轮检查已做完'], next_action: '等待用户选择下一项' } }]);
  const done = invoke('resume');
  assert.equal(done.status, selectedTask === null ? 'no_task' : 'task_selection_required'); assert.equal(done.ready_for_requested_action, false); assert.equal(done.execution_authority, false);
  assert.equal(done.recent_completed[0].id, task.id);
  assert.equal(done.recent_completed[0].handoff_next_action, '等待用户选择下一项');
}
