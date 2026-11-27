import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, validateQuery } from '../src/builder.ts';
import { bytes, RelayError } from '../src/model.ts';
import type { BuildInput, CodePointer, FeatureDefinition, Manifest, ModuleMemory, Query, Requirement, StateRecord } from '../src/model.ts';

const ref = (anchor = 'section-1') => ({ uri: 'fixture://news/spec', anchor });
const now = '2026-10-02T12:00:00.000Z';
const query = (raw_task = '轨道观测站转接，非法移动应保留原位', patch: Partial<Query> = {}): Query => ({
  schema_version: '0.2', raw_task, conversation_scope: [], task_type: 'bug', requested_action: 'analyze',
  project_hint: 'news', feature_hints: [], module_hints: [], anchors: [], explicit_history_request: null, ...patch,
});
const requirement = (id = 'r-move', statement = '非法移动保留原位'): Requirement => ({
  id, feature_id: 'news', module_id: 'board', statement,
  acceptance: [{ id: 'ac-position', precondition: '探头已放置', action: '移动到非法位置', expected: '探头保持原位', method: 'automated', source_ref: ref('test') }],
  authority: { kind: 'approved_document', source_ref: ref() }, source_ref: ref(),
  concept_groups: [['非法', '无效', 'invalid'], ['移动', 'move'], ['原位', '位置', 'position']], min_groups: 2,
});
const features = (): FeatureDefinition[] => [
  { id: 'news', name: '轨道观测站', terms: ['监测站'], source_ref: ref(), modules: [
    { id: 'board', name: '采样器', terms: ['转接', '重连'], entities: ['SamplerController', 'SharedActor', 'UI'], source_ref: ref() },
    { id: 'economy', name: '经济', terms: ['金币'], entities: ['Wallet', 'SharedActor'], source_ref: ref() },
  ] },
  { id: 'ability', name: '技能', terms: ['能力系统'], source_ref: ref(), modules: [
    { id: 'combat', name: '战斗', terms: ['伤害'], entities: ['GAS', 'SharedActor'], source_ref: ref() },
  ] },
];
const state = (id = 's-board', patch: Partial<StateRecord> = {}): StateRecord => ({
  id, feature_id: 'news', module_id: 'board', requirement_id: 'r-move', fact: '移动测试已执行', source_ref: ref('run'),
  observed_at: '2026-10-01T12:00:00.000Z', verification_status: 'code_verified', verification: [], ...patch,
});
const fixture = (task: Query = query(), patch: Partial<BuildInput> = {}, edit?: (memory: ModuleMemory, manifest: Manifest) => void) => {
  const manifest: Manifest = { schema_version: '0.1', project_id: 'news', features: features(), active_requirements: [{ id: 'r-move', feature_id: 'news', module_id: 'board' }] };
  const memory: ModuleMemory = { feature_id: 'news', module_id: 'board', requirements: [requirement()], states: [state()], decision_refs: [], code_pointers: [], history_refs: [] };
  edit?.(memory, manifest);
  const reads = ['manifest.json'];
  const calls: string[] = [];
  const result = build({ project: { id: 'news', workspace: 'fixture' }, revision: 'revision-1', manifest, query: task, now, reads,
    readModule: (feature, module) => { calls.push(`${feature}/${module}`); reads.push(`${feature}/${module}.json`); return memory; }, ...patch });
  return { result, reads, calls, memory, manifest };
};
const expectError = (action: () => unknown, code = 'invalid_query') => assert.throws(action, (error: unknown) => error instanceof RelayError && error.code === code);

test('Query rejects coercion, unknown fields, fabricated raw hints and incomplete source provenance', () => {
  expectError(() => validateQuery({ ...query(), task_type: 'repair' }));
  expectError(() => validateQuery({ ...query(), surprise: true }));
  expectError(() => validateQuery({ ...query(), raw_task: 42 }));
  expectError(() => validateQuery({ ...query(), feature_hints: [{ origin: 'raw_task', value: '经济', quote: '轨道观测站' }] }));
  expectError(() => validateQuery({ ...query(), anchors: [{ origin: 'raw_task', value: '轨道观测站', quote: '虚构轨道观测站' }] }));
  expectError(() => validateQuery({ ...query(), active_requirement_ref: { id: 'r-move', source_ref: { uri: 'fixture://x' } } }));
  expectError(() => validateQuery({ ...query(), conversation_scope: [{ text: '采样器', source_ref: { ...ref(), secret: true } }] }));
  assert.equal(validateQuery(query('轨道观测站转接', { feature_hints: [{ origin: 'raw_task', value: '轨道观测站', quote: '轨道观测站转接' }] })).raw_task, '轨道观测站转接');
});

test('Query caps conversation by Unicode characters and serialized UTF-8 bytes, and caps active ref bytes', () => {
  assert.equal(validateQuery(query('继续', { conversation_scope: [{ text: 'a'.repeat(512), source_ref: ref() }] })).conversation_scope.length, 1);
  expectError(() => validateQuery(query('继续', { conversation_scope: [{ text: 'a'.repeat(513), source_ref: ref() }] })));
  expectError(() => validateQuery(query('继续', { conversation_scope: Array.from({ length: 4 }, () => ({ text: 'a', source_ref: ref() })) })));
  expectError(() => validateQuery(query('继续', { conversation_scope: [{ text: '😀'.repeat(512), source_ref: ref() }] })));
  expectError(() => validateQuery(query('继续', { active_requirement_ref: { id: 'r-move', source_ref: ref('a'.repeat(512)) } })));
});

test('one Module is read, current Requirement selected by groups, trace measures exact context bytes', () => {
  const { result, calls, reads } = fixture();
  assert.equal(result.context.status, 'ready');
  assert.deepEqual(calls, ['news/board']);
  assert.deepEqual(result.trace.reads, reads);
  assert.deepEqual(result.context.current_requirements.map(row => row.id), ['r-move']);
  assert.equal(result.trace.budget.used_bytes, bytes(result.context));
  assert.equal(result.trace.budget.token_count, null);
  assert.equal(result.context.gaps.some(row => row.code === 'verification_not_run'), true);
  assert.equal(result.trace.entries.some(row => row.stage === 'requirement_concepts' && row.score === 3), true);
});

test('inferred hints cannot override visible route and constraints never inherit conversation text', () => {
  const { result } = fixture(query(undefined, {
    feature_hints: [{ value: '技能', origin: 'inferred' }], module_hints: [{ value: '经济', origin: 'inferred' }],
    conversation_scope: [{ text: '所有功能都要重做，经济金币伤害技能', source_ref: ref('previous-turn') }],
  }));
  assert.equal(result.context.scope.module_id, 'board');
  assert.equal(result.context.task_constraints, query().raw_task);
  assert.equal(result.trace.entries.some(row => row.stage.includes('conversation_fallback')), false);
});

test('multiple Features and Modules remain ambiguous with no Module expansion, capped metadata', () => {
  const multiFeature = fixture(query('轨道观测站技能都处理'));
  assert.equal(multiFeature.result.context.status, 'ambiguous');
  assert.equal(multiFeature.calls.length, 0);
  const multiModule = fixture(query('轨道观测站转接和金币都有问题'));
  assert.equal(multiModule.result.context.status, 'ambiguous');
  assert.deepEqual(multiModule.calls, []);
  assert.ok(multiModule.result.context.candidates.length <= 3);
});

test('shared entities alone cannot route; unique entities route; short acronyms respect boundaries', () => {
  const shared = fixture(query('轨道观测站SharedActor有问题'));
  assert.equal(shared.result.context.status, 'incomplete');
  assert.equal(shared.calls.length, 0);
  const unique = fixture(query('SamplerController非法移动'));
  assert.equal(unique.result.context.scope.module_id, 'board');
  assert.equal(unique.calls.length, 1);
  const substring = fixture(query('轨道观测站BUILD非法移动'));
  assert.equal(substring.calls.length, 0, 'UI must not match BUILD');
  const chineseBoundary = fixture(query('轨道观测站UI非法移动'));
  assert.equal(chineseBoundary.calls.length, 1, 'ASCII acronym next to Chinese remains a real entity');
});

test('conversation fallback identifies scope but cannot select CR from old task words', () => {
  const old = [{ text: query().raw_task, source_ref: ref('prior-turn') }];
  const result = fixture(query('继续', { conversation_scope: old })).result;
  assert.equal(result.context.scope.module_id, 'board');
  assert.equal(result.context.current_requirements.length, 0);
  assert.equal(result.context.status, 'incomplete');
  const explicitFeature = fixture(query('轨道观测站继续', { conversation_scope: old }));
  assert.equal(explicitFeature.calls.length, 0, 'explicit Feature prevents Module fallback to old conversation');
});

test('short continuation requires a sourced active ref and rejects stale or superseded refs', () => {
  const active_requirement_ref = { id: 'r-move', source_ref: ref('previous-context') };
  const continued = fixture(query('继续修复这个', { active_requirement_ref }));
  assert.equal(continued.result.context.current_requirements[0].id, 'r-move');
  assert.equal(continued.result.context.task_constraints, '继续修复这个');
  const english = fixture(query('continue fixing it', { active_requirement_ref }));
  assert.equal(english.result.context.current_requirements[0].id, 'r-move');
  const unrelated = fixture(query('普通故障', { active_requirement_ref }));
  assert.equal(unrelated.calls.length, 0, 'shortness alone does not authorize continuation');
  const stale = fixture(query(undefined, { active_requirement_ref: { ...active_requirement_ref, id: 'r-old' } }));
  assert.equal(stale.result.context.gaps[0].code, 'invalid_active_requirement_ref');
  assert.equal(stale.calls.length, 0);
  const conflict = fixture(query('轨道观测站金币继续', { active_requirement_ref }), {}, (memory) => { memory.module_id = 'economy'; memory.requirements = []; memory.states = []; });
  assert.equal(conflict.result.context.scope.module_id, 'economy');
  assert.equal(conflict.result.context.current_requirements.length, 0);
});

test('CR matching enforces group threshold and unique high score; ties cannot fall back to active ref', () => {
  const below = fixture(query('轨道观测站转接非法'));
  assert.equal(below.result.context.current_requirements.length, 0);
  const tied = fixture(query(undefined, { active_requirement_ref: { id: 'r-move', source_ref: ref() } }), {}, (memory, manifest) => {
    memory.requirements.push(requirement('r-other'));
    manifest.active_requirements.push({ id: 'r-other', feature_id: 'news', module_id: 'board' });
  });
  assert.equal(tied.result.context.status, 'ambiguous');
  assert.equal(tied.calls.length, 1);
  assert.equal(tied.result.context.current_state.length, 0);
});

test('unrelated current facts, decisions, pointers and history bodies are not injected', () => {
  const { result } = fixture(query(), {}, (memory) => {
    memory.states.push(state('s-other', { requirement_id: 'r-other', fact: 'UNRELATED' }));
    memory.states.push(state('s-module', { requirement_id: null, fact: 'MODULE_UNRELATED' }));
    memory.decision_refs = [
      { id: 'd-yes', feature_id: 'news', module_id: 'board', requirement_ids: ['r-move'], lifecycle: 'active', recorded_status: 'accepted', summary: 'keep location', source_ref: ref() },
      { id: 'd-no', feature_id: 'news', module_id: 'board', requirement_ids: ['r-other'], lifecycle: 'active', recorded_status: 'accepted', summary: 'UNRELATED', source_ref: ref() },
    ];
    const pointer: CodePointer = { id: 'p-yes', feature_id: 'news', module_id: 'board', requirement_ids: ['r-move'], path: 'board.lua', symbol: 'Move', source_ref: ref() };
    memory.code_pointers = [pointer, { ...pointer, id: 'p-no', requirement_ids: ['r-other'], path: 'UNRELATED' }];
    memory.history_refs = [{ id: 'r-old', type: 'requirement', lifecycle: 'superseded', source_ref: ref('HISTORY') }];
  });
  assert.deepEqual(result.context.current_state.map(row => row.id), ['s-board']);
  assert.deepEqual(result.context.decision_refs.map(row => row.id), ['d-yes']);
  assert.deepEqual(result.context.code_pointers.map(row => row.id), ['p-yes']);
  assert.equal(JSON.stringify(result.context).includes('UNRELATED'), false);
  assert.equal(JSON.stringify(result.context).includes('HISTORY'), false);
  assert.equal(result.trace.entries.some(row => row.id === 'r-old'), false, 'uninspected history is not traced as inspected');
});

test('missing CR permits Module-state bug analysis but blocks new requirements and changes', () => {
  const edit = (memory: ModuleMemory) => { memory.requirements = []; memory.states = [state('module-state', { requirement_id: null })]; };
  assert.equal(fixture(query(), {}, edit).result.context.status, 'ready');
  for (const task_type of ['new_requirement', 'requirement_change', 'design_adjustment'] as const) {
    assert.equal(fixture(query(undefined, { task_type }), {}, edit).result.context.status, 'incomplete');
  }
});

test('failed, blocked and unexecuted criteria never become passing verification', () => {
  for (const outcome of ['failed', 'blocked', 'not_run'] as const) {
    const { result } = fixture(query(), {}, (memory) => {
      memory.states[0].verification = [{ criterion_id: 'ac-position', outcome, source_ref: ref('evidence'), observed_at: '2026-10-01T12:00:00.000Z' }];
    });
    assert.equal(result.context.status, 'ready', 'failed evidence can be sufficient to start a bug task');
    assert.ok(result.context.gaps.some(row => row.code === `verification_${outcome}`));
  }
});

test('expired and future evidence cannot satisfy a Verification Contract', () => {
  for (const patch of [
    { valid_until: '2026-10-02T11:00:00.000Z' },
    { observed_at: '2026-10-03T11:00:00.000Z' },
    { verification_status: 'needs_recheck' as const },
  ]) {
    const { result } = fixture(query(), {}, (memory) => {
      memory.states = [state('stale', { ...patch, verification: [{ criterion_id: 'ac-position', outcome: 'passed', source_ref: ref('old-result'), observed_at: '2026-10-01T12:00:00.000Z' }] })];
    });
    assert.ok(result.context.gaps.some(row => row.code === 'verification_not_run'));
  }
});

test('explicit conflicts and equal-time contradictory results have conflict status', () => {
  const conflict = fixture(query(), {}, (memory) => { memory.states[0].conflicts_with = ['r-move']; });
  assert.equal(conflict.result.context.status, 'conflict');
  const contradictory = fixture(query(), {}, (memory) => {
    memory.states = ['passed', 'failed'].map((outcome, index) => state(`s-${index}`, { verification: [{ criterion_id: 'ac-position', outcome: outcome as 'passed' | 'failed', source_ref: ref(), observed_at: '2026-10-01T12:00:00.000Z' }] }));
  });
  assert.equal(contradictory.result.context.status, 'conflict');
  assert.ok(contradictory.result.context.gaps.some(row => row.code === 'verification_conflict'));
});

test('old Requirement passes never transfer to a replacement even when criterion ids are reused', () => {
  const { result } = fixture(query(), {}, (memory, manifest) => {
    memory.requirements = [requirement('r-new')];
    manifest.active_requirements = [{ id: 'r-new', feature_id: 'news', module_id: 'board' }];
    memory.states[0].verification = [{ criterion_id: 'ac-position', outcome: 'passed', source_ref: ref('old-pass'), observed_at: '2026-10-01T12:00:00.000Z' }];
  });
  assert.equal(result.context.current_requirements[0].id, 'r-new');
  assert.equal(result.context.current_state.length, 0);
  assert.ok(result.context.gaps.some(row => row.code === 'verification_not_run'));
});

test('newer failed or needs-recheck verification takes precedence over an older pass', () => {
  for (const verification_status of ['code_verified', 'needs_recheck'] as const) {
    const { result } = fixture(query(), {}, (memory) => {
      memory.states = [
        state('s-old', { verification: [{ criterion_id: 'ac-position', outcome: 'passed', source_ref: ref('old-pass'), observed_at: '2026-09-30T12:00:00.000Z' }] }),
        state('s-new', { verification_status, verification: [{ criterion_id: 'ac-position', outcome: verification_status === 'needs_recheck' ? 'passed' : 'failed', source_ref: ref('new-result'), observed_at: '2026-10-01T12:00:00.000Z' }] }),
      ];
    });
    assert.ok(result.context.gaps.some(row => row.code === (verification_status === 'needs_recheck' ? 'verification_needs_recheck' : 'verification_failed')));
  }
});

test('malformed current Requirement authority is rejected at the build boundary', () => {
  expectError(() => fixture(query(), {}, (memory) => { memory.requirements[0].authority.source_ref.anchor = ''; }), 'invalid_snapshot');
});

test('serialized byte budgets expose omitted decision constraints, never truncate essential facts, and tiny envelopes fail explicitly', () => {
  const full = fixture().result;
  const limit = bytes(full.context) + 30;
  const trimmed = fixture(query(), { budgetBytes: limit }, (memory) => {
    memory.decision_refs.push({ id: 'large-optional', feature_id: 'news', module_id: 'board', requirement_ids: ['r-move'], lifecycle: 'active', recorded_status: 'accepted', summary: '决策'.repeat(500), source_ref: ref() });
  }).result;
  assert.equal(trimmed.context.status, 'incomplete');
  assert.ok(trimmed.context.gaps.some(g => g.blocking && ['decision_context_omitted','budget_limit'].includes(g.code)));
  assert.equal(trimmed.context.decision_refs.length, 0);
  assert.ok(trimmed.trace.budget.used_bytes <= limit);
  assert.ok(trimmed.trace.entries.some(row => row.stage === 'budget' && row.id === 'large-optional'));
  const overflow = fixture(query(), { budgetBytes: 700 }).result;
  assert.equal(overflow.context.status, 'incomplete');
  assert.equal(overflow.context.current_requirements.length, 0);
  assert.equal(overflow.context.gaps[0].code, 'budget_limit');
  assert.ok(bytes(overflow.context) <= 700);
  expectError(() => fixture(query(), { budgetBytes: 100 }), 'budget_too_small');
});

test('query hash and results are deterministic, caller memory is not mutated, history request does not read history', () => {
  const task = query('轨道观测站转接非法移动，查看历史 r-old', { explicit_history_request: { quote: '查看历史 r-old', ids: ['r-old'] } });
  const first = fixture(task);
  const reversed = Object.fromEntries(Object.entries(task).reverse());
  const second = fixture(reversed as Query);
  assert.deepEqual(first.result, second.result);
  assert.equal(first.memory.requirements.length, 1);
  assert.equal(first.result.trace.entries.some(row => row.stage === 'history' && row.decision === 'excluded'), true);
  assert.deepEqual(first.calls, ['news/board']);
});


const selectionRevision = 'a'.repeat(64);
const selectedQuery = (raw_task: string, selected: Partial<NonNullable<Query['selection']>> = {}, patch: Partial<Query> = {}): Query => query(raw_task, {
  schema_version: '0.3', selection: { project_id: 'news', revision: selectionRevision, requirement_id: 'r-move', source_ref: { ...ref('current-selection'), quote: '选择 r-move' }, ...selected }, ...patch
});
const selectedFixture = (q: Query, edit?: Parameters<typeof fixture>[2]) => fixture(q, { revision: selectionRevision }, edit);
test('explicit current CR selection resolves ties, works for long tasks and supersedes stale continuation refs', () => {
  const q = selectedQuery(query().raw_task + '。请分析原因并提出修改建议，不要改代码。', {}, { active_requirement_ref: { id: 'superseded-old', source_ref: ref() } });
  const { result, calls } = selectedFixture(q, (memory, manifest) => {
    memory.requirements.push(requirement('r-other')); manifest.active_requirements.push({ id: 'r-other', feature_id: 'news', module_id: 'board' });
  });
  assert.equal(result.context.status, 'ready'); assert.deepEqual(result.context.current_requirements.map(r => r.id), ['r-move']); assert.deepEqual(calls, ['news/board']);
});
test('explicit Feature and Module selection resolves routing ambiguity without reading rejected Modules', () => {
  const q = selectedQuery('轨道观测站转接非法移动', { requirement_id: undefined, feature_id: 'news', module_id: 'board' });
  delete q.selection!.requirement_id;
  const result = selectedFixture(q, (_memory, manifest) => manifest.features[0].modules[1].terms.push('转接'));
  assert.equal(result.result.context.status, 'ready'); assert.deepEqual(result.calls, ['news/board']);
  const f = selectedQuery('轨道观测站技能转接非法移动', { requirement_id: undefined, feature_id: 'news' }); delete f.selection!.requirement_id;
  assert.equal(selectedFixture(f).result.context.scope.feature_id, 'news');
});
test('selected project, current revision, source, active validity and scope conflicts are enforced', () => {
  for (const [patch, expected] of [[{ project_id: 'other' }, 'selection_project_mismatch'], [{ revision: 'b'.repeat(64) }, 'stale_selection'], [{ requirement_id: 'superseded' }, 'invalid_selected_requirement']] as const) {
    const r = selectedFixture(selectedQuery(query().raw_task, patch)); assert.equal(r.calls.length, 0); assert.ok(r.result.context.gaps.some(g => g.code === expected));
  }
  for (const q of [selectedQuery('轨道观测站金币有问题'), selectedQuery('技能伤害有问题'), selectedQuery('轨道观测站非法移动', { module_id: 'economy' })]) {
    const r = selectedFixture(q); assert.equal(r.calls.length, 0); assert.equal(r.result.context.status, 'conflict');
  }
  expectError(() => validateQuery(selectedQuery('继续', { source_ref: ref() })));
  expectError(() => validateQuery({ ...selectedQuery('继续'), schema_version: '0.2' }));
  const r = selectedFixture(selectedQuery(query().raw_task), (m, mf) => {
    m.requirements[0].min_groups = 3; m.requirements[0].concept_groups = [['not mentioned'], ['absent'], ['missing']];
    m.requirements.push(requirement('r-other')); mf.active_requirements.push({ id: 'r-other', feature_id: 'news', module_id: 'board' });
  });
  assert.equal(r.result.context.status, 'conflict'); assert.equal(r.result.context.current_requirements.length, 0);
});
test('candidate paging is bounded, pinned to query/project/stage/revision, and never reads all candidate Modules', () => {
  const q = query('共享非法移动', { schema_version: '0.3' });
  const edit: Parameters<typeof fixture>[2] = (_m, mf) => {
    mf.features = Array.from({ length: 7 }, (_, i) => ({ id: `feature-${i}`, name: `Feature ${i}`, terms: ['共享'], source_ref: ref(), modules: [] }));
  };
  const first = fixture(q, { revision: selectionRevision }, edit); assert.equal(first.calls.length, 0); assert.equal(first.result.context.candidates.length, 3);
  const cursor = first.result.context.candidate_page!.next_cursor!;
  const second = fixture({ ...q, candidate_cursor: cursor }, { revision: selectionRevision }, edit);
  assert.deepEqual(second.result.context.candidates.map(c => c.id), ['feature-3', 'feature-4', 'feature-5']); assert.equal(second.calls.length, 0);
  const third = fixture({ ...q, candidate_cursor: second.result.context.candidate_page!.next_cursor! }, { revision: selectionRevision }, edit);
  assert.equal(third.result.context.candidates.length, 1); assert.equal(third.result.context.candidate_page!.next_cursor, null);
  expectError(() => fixture({ ...q, candidate_cursor: cursor }, { revision: 'b'.repeat(64) }, edit), 'invalid_cursor');
  expectError(() => fixture({ ...q, raw_task: '共享另一任务', candidate_cursor: cursor }, { revision: selectionRevision }, edit), 'invalid_cursor');
  expectError(() => fixture({ ...q, candidate_cursor: 'malformed' }, { revision: selectionRevision }, edit), 'invalid_cursor');
});
test('CR and Module candidate pages allow selecting later candidates with one Module expansion', () => {
  const q = query(query().raw_task, { schema_version: '0.3' });
  const edit: Parameters<typeof fixture>[2] = (m, mf) => {
    m.requirements = Array.from({ length: 7 }, (_, i) => requirement(`r-${i}`)); mf.active_requirements = m.requirements.map(r => ({ id: r.id, feature_id: r.feature_id, module_id: r.module_id }));
  };
  const first = fixture(q, { revision: selectionRevision }, edit);
  const next = fixture({ ...q, candidate_cursor: first.result.context.candidate_page!.next_cursor! }, { revision: selectionRevision }, edit);
  assert.deepEqual(next.result.context.candidates.map(c => c.id), ['r-3', 'r-4', 'r-5']); assert.equal(next.calls.length, 1);
  const selected = selectedFixture(selectedQuery(q.raw_task, { requirement_id: 'r-4' }), edit); assert.equal(selected.result.context.current_requirements[0].id, 'r-4');
  const modules: Parameters<typeof fixture>[2] = (_m, mf) => { mf.features[0].modules = Array.from({ length: 7 }, (_, i) => ({ id: `m-${i}`, name: `M ${i}`, terms: ['共享模块'], entities: [], source_ref: ref() })); };
  const mq = query('轨道观测站共享模块', { schema_version: '0.3' });
  const mp = fixture(mq, { revision: selectionRevision }, modules); const mn = fixture({ ...mq, candidate_cursor: mp.result.context.candidate_page!.next_cursor! }, { revision: selectionRevision }, modules);
  assert.deepEqual(mn.result.context.candidates.map(c => c.id), ['m-3', 'm-4', 'm-5']); assert.equal(mn.calls.length, 0);
});
test('single-character concepts and overlapping module words expose actual matches without forced ranking', () => {
  const { result } = fixture(query('轨道观测站转接非法移动'), {}, (m, mf) => {
    mf.features[0].modules[1].terms.push('转接'); m.requirements[0].concept_groups[0] = ['非'];
  });
  assert.equal(result.context.status, 'ambiguous'); assert.ok(result.context.gaps.some(g => g.code === 'overlapping_module_terms'));
  const single = fixture(query('轨道观测站转接非法移动'), {}, m => { m.requirements[0].concept_groups[0] = ['非']; });
  assert.ok(single.result.context.gaps.some(g => g.code === 'single_character_concept')); assert.ok(single.result.trace.entries.some(e => e.matches?.includes('非')));
});
