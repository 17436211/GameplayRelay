import assert from 'node:assert/strict';

type Scenario = {
  invoke: (command: string, ...args: string[]) => any;
  input: (name: string, value: unknown) => string;
  output: (name: string) => string;
  query: object;
  authorization: { project_id: string; source_ref: { uri: string; anchor: string; quote: string } };
  revision: string;
  selectedTask: string | null;
};

// Run the same acceptance case through the compiled CLI and each packaged launcher.
export function checkQuestionResume({ invoke, input, output, query, authorization, revision, selectedTask }: Scenario) {
  const source_ref = authorization.source_ref;
  const origin = { ...source_ref, anchor: 'original-question' };
  const id = 'resume-verify-question';
  const key = 'layout-drag';
  const taskId = 'resume-question-task';
  let seq = 0;
  const json = (data: unknown) => input(`待确认 ${++seq}`, data);
  const run = (command: string, data: unknown) => invoke(command, '--input', json(data));
  const append = (command: string, data: object) => {
    const file = output(`待确认 追加 ${seq}`);
    invoke(command, '--input', json({ ...data, request_id: `resume-question-${seq}`, base_revision: revision, authorization }), '--out', file);
    const result = invoke('append', '--input', file);
    assert.equal(result.changed, true);
    revision = result.revision;
  };
  const change = (change: object) => {
    const plan = run('change-plan', { change });
    assert.equal(plan.base_revision, revision);
    append('change-prepare', { change, plan_id: plan.plan_id });
  };
  const build = (requested_action: string) => invoke('build', '--query', json({
    ...query, schema_version: '0.5', raw_task: '继续', requested_action,
    selection: { project_id: authorization.project_id, revision, requirement_key: key, source_ref },
  })).context;
  const resume = (requested_action: string) => run('resume', { requested_action });
  const checkpoint = (version_id: string, expected_version: number | null) => {
    const task = {
      id: taskId, summary: '接续重连验证', scopes: [{ feature_id: 'observatory', module_id: 'layout' }],
      requirement_refs: [{ key, version_id }], source_ref, code_refs: [], status: 'active',
      goal: '确认重连', last_completed: [], in_progress: '等待实测', next_action: '核对验收项', preconditions: [], record_refs: [],
      capture: Object.fromEntries(['requirements', 'states', 'decisions', 'questions', 'knowledge', 'pointers']
        .map(k => [k, { status: 'unchanged', reason: 'TEST ONLY checkpoint' }])),
    };
    const put = { type: 'put_task', expected_version, task, source_ref };
    const select = { type: 'select_task', task_id: taskId, expected_task_id: selectedTask, source_ref };
    append('prepare', { changes: expected_version === null ? [put, select] : [put] });
  };
  const transition = (expected_status: string, status: string, current_version_id: string) =>
    change({ operation: 'transition_question', question_id: id, expected_status, status, current_version_id, reason: 'TEST ONLY reviewed', source_ref });
  const question = () => run('questions', { status: 'attention', requirement_key: key }).items.find((row: { id: string }) => row.id === id);
  const counts = () => invoke('overview', '--feature', 'observatory', '--module', 'layout').counts;
  const history = () => run('get-history', { raw_task: `历史 ${id}`, quote: `历史 ${id}`, ids: [id] }).records[0].versions;
  const assertActionGates = () => {
    const edit = resume('edit'), verify = resume('verify');
    assert.equal(build('edit').questions.blocking, 0);
    assert.equal(build('verify').questions.blocking, 1);
    assert.equal(edit.status, 'ready', JSON.stringify(edit.gaps));
    assert.equal(verify.status, 'needs_review');
    const questionGaps = (result: typeof edit) => result.gaps
      .filter((g: { message: string }) => g.message.includes(id))
      .map(({ code, blocking }: { code: string; blocking: boolean }) => ({ code, blocking }));
    assert.deepEqual(questionGaps(edit), [{ code: 'open_question', blocking: false }]);
    assert.deepEqual(questionGaps(verify), [{ code: 'open_question', blocking: true }]);
  };

  const original = build('analyze').current_requirements[0];
  assert.equal(original.id, key);
  change({ operation: 'record_question', source_ref: origin, question: {
    id, project_id: authorization.project_id, feature_id: 'observatory', module_id: 'layout', requirement_key: key,
    requirement_version_id: original.id, text: 'TEST ONLY：待确认重连手势', blocks_actions: ['verify'], source_ref: origin,
  } });
  checkpoint(original.id, null);
  assertActionGates();

  const verifiedBefore = counts().verified_requirements;
  transition('open', 'resolved', original.id);
  assert.equal(counts().open_questions, 0);
  assert.equal(counts().verified_requirements, verifiedBefore);
  const oldHistory = history();
  change({ operation: 'revise_requirement', requirement_key: key, expected_version_id: original.id,
    reason: 'TEST ONLY changed behavior', source_ref, patch: {
      statement: original.statement + ' 新版本', acceptance: original.acceptance, authority: original.authority, source_ref, effective_at: null,
    } });
  const revised = build('analyze').current_requirements[0];
  assert.notEqual(revised.id, original.id);
  assert.equal(revised.requirement_key, key);
  checkpoint(revised.id, 1);
  assert.equal(counts().questions_needing_recheck, 1);
  assert.equal(question().version_changed, true);
  const unreviewed = resume('edit');
  assert.equal(unreviewed.status, 'needs_review');
  assert.ok(unreviewed.gaps.some((g: { code: string; blocking: boolean; message: string }) =>
    g.code === 'question_version_changed' && g.blocking && g.message.includes(id)));

  transition('resolved', 'open', revised.id);
  const reviewed = question();
  assert.equal(reviewed.version_changed, false);
  assert.equal(reviewed.reviewed_version_id, revised.id);
  assert.equal(reviewed.requirement_version_id, original.id);
  assert.deepEqual(reviewed.source_ref, { uri: origin.uri, anchor: origin.anchor });
  assert.deepEqual(run('records', { ids: [id] }).items[0].source_ref, origin);
  assert.equal(counts().questions_needing_recheck, 0);
  assertActionGates();

  const reviewedHistory = history();
  assert.equal(reviewedHistory.length, 3);
  assert.deepEqual(reviewedHistory.slice(0, -1), oldHistory);
  assert.deepEqual(reviewedHistory[0].source_ref, origin);
  assert.equal(reviewedHistory[0].record.requirement_version_id, original.id);
  transition('open', 'resolved', revised.id);
  assert.equal(counts().open_questions, 0);
  assert.equal(resume('verify').status, 'ready');
  assert.equal(resume('verify').verification.find((row: { requirement_id: string }) => row.requirement_id === revised.id).completion_supported, false);
  assert.deepEqual(history().slice(0, -1), reviewedHistory);
}
