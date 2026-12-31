import { bytes } from "./model.js";
import { fields, identifier, object, invalid, text } from "./continuity.js";
import { hash } from "./data.js";
import { rank, candidate } from "./discovery.js";
import { crStatusDefinitions } from "./cr-status.js";
export function compiledView(project, root, revision, data) {
    const records = new Map(data.current_records?.map(r => [r.id, r]));
    if (!data.discovery || !data.continuity || !data.cr_statuses || !data.questions)
        invalid('UPGRADE_REQUIRED', 'Use the SQLite projection.');
    return { project, root, revision, manifest: data.manifest, index: data.discovery, continuity: data.continuity, statuses: data.cr_statuses, overview: data.overview, questions: data.questions,
        read(id) { const r = records.get(id); if (!r)
            invalid('RECORD_NOT_FOUND', 'Current record unavailable.'); return r; }, reads: [], logical_reads: [] };
}
export function readScope(value) {
    if (value === undefined || value === null)
        return null;
    const o = object(value);
    fields(o, ['feature_id'], ['module_id']);
    identifier(o.feature_id);
    if (o.module_id != null)
        identifier(o.module_id);
    return { feature_id: o.feature_id, module_id: (o.module_id ?? null) };
}
export function covers(scope, scopes, writing = false) {
    if (!scope)
        return true;
    if (!scopes.length)
        return !writing;
    return scopes.every(s => s.feature_id === scope.feature_id && (scope.module_id === null || s.module_id === scope.module_id || (!writing && s.module_id === null)));
}
export function actionOf(v) {
    const a = v === undefined ? 'analyze' : v;
    if (typeof a !== 'string' || !['analyze', 'propose', 'edit', 'verify'].includes(a))
        invalid('INVALID_ACTION', 'Unknown action.');
    return a;
}
export function budgetOf(v) {
    if (v === undefined)
        return 65536;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 512 || v > 65536)
        invalid('INVALID_BUDGET', 'Expected 512–65536 bytes.');
    return v;
}
export function binding(p, root) { return hash({ root, project: p }); }
export function selectedTask(view, id, scope) {
    const key = id === undefined ? view.continuity.active_task_id : id;
    if (key === null)
        return null;
    identifier(key);
    const row = view.index.rows.find(r => r.id === key && r.kind === 'task' && r.lifecycle === 'active' && r.status !== 'completed');
    if (!row || !covers(scope, row.scopes))
        invalid('INVALID_TASK', 'Select a current task in scope.');
    return view.read(row.id);
}
const TTL = 30 * 60 * 1000;
const actions = ['analyze', 'propose', 'edit', 'verify'];
function issue(v, task, action, scope, until = Date.now() + TTL) {
    const parts = [until, action, task?.id ?? null];
    const digest = hash([parts, v.revision, binding(v.project, v.root), task?.version ?? null, v.continuity.active_task_id, scope]);
    return [until.toString(36), actions.indexOf(action), task?.id ?? '', Buffer.from(digest, 'hex').toString('base64url')].join('~');
}
export function validateToken(v, token, scope) {
    text(token, 512);
    const parts = token.split('~'), until = parseInt(parts[0], 36), action = actions[Number(parts[1])], id = parts[2] || null;
    if (parts.length !== 4 || !action || !Number.isSafeInteger(until))
        invalid('INVALID_CONTEXT', 'Malformed context_token.');
    if (until <= Date.now())
        invalid('CONTEXT_EXPIRED', 'Request a new context and review changes.');
    const task = selectedTask(v, id, scope);
    if (issue(v, task, actionOf(action), scope, until) !== token)
        invalid('STALE_CONTEXT', 'Project, revision, task, binding or scope changed. Recheck context.');
    return { task, action };
}
export function handoff(v, value) {
    const o = object(value);
    fields(o, [], ['task_id', 'scope', 'requested_action', 'query', 'max_bytes', 'cursor']);
    const scope = readScope(o.scope), task = selectedTask(v, o.task_id, scope), action = actionOf(o.requested_action);
    const limit = budgetOf(o.max_bytes), t = task?.data;
    if (o.query !== undefined)
        text(o.query);
    const rows = v.index.rows.filter(r => covers(scope, r.scopes));
    const requested = t?.requirement_refs ?? [];
    const crs = requested.map(({ key, version_id }) => {
        const r = v.statuses.rows[key];
        if (!r || !covers(scope, [r]))
            return { key, unavailable: true };
        return { key, version_id: r.id, version_number: r.version_number, feature_id: r.feature_id, module_id: r.module_id,
            changed: r.id !== version_id, excerpt: r.excerpt, assignment: r.assignment ?? null, status_review: r.status_review ?? null };
    });
    const features = new Set(crs.map(r => r.feature_id).filter(Boolean));
    for (const s of t?.scopes ?? [])
        features.add(s.feature_id);
    if (scope)
        features.add(scope.feature_id);
    const sets = v.statuses.features.filter(f => features.has(f.id)).map(f => ({ feature_id: f.id, definitions: crStatusDefinitions(f) }));
    const applies = (s) => !t?.scopes.length || t.scopes.some(x => x.feature_id === s.feature_id && (!x.module_id || !s.module_id || x.module_id === s.module_id));
    const questions = v.questions.filter(q => (q.status === 'open' || q.version_changed) && (!q.feature_id ||
        (covers(scope, [{ feature_id: q.feature_id, module_id: q.module_id }]) && applies({ feature_id: q.feature_id, module_id: q.module_id }))) &&
        (!q.requirement_key || !t || requested.some(r => r.key === q.requirement_key))).map(q => ({ id: q.id, status: q.status, text: q.text, blocks_actions: q.blocks_actions, current_version_id: q.current_version_id, version_changed: q.version_changed }));
    const explicit = new Set(t?.record_refs.map(r => r.id));
    const linked = rows.filter(r => explicit.has(r.id) || r.requirement_refs.some(ref => requested.some(cr => cr.key === ref.key)));
    const matches = o.query ? rank({ ...v.index, rows }, o.query).map(x => x.r) : [];
    const candidates = [...new Set([...linked, ...matches])].filter(r => !['task', 'requirement', 'question'].includes(r.kind)).map(candidate);
    const tasks = task ? [] : rows.filter(r => r.kind === 'task' && r.lifecycle === 'active' && r.status !== 'completed').map(candidate);
    const token = issue(v, task, action, scope);
    const groups = { questions, requirements: crs, status_sets: sets, tasks, candidates };
    const flat = Object.entries(groups).flatMap(([k, items]) => items.map(item => ({ k, item })));
    const key = hash([v.revision, binding(v.project, v.root), scope, task?.id ?? null, action, o.query ?? null]);
    let start = 0;
    if (o.cursor !== undefined) {
        text(o.cursor, 120);
        const [pos, tag] = o.cursor.split('.');
        start = Number(pos);
        if (!Number.isSafeInteger(start) || start <= 0 || start >= flat.length || tag !== hash([key, start]))
            invalid('STALE_CURSOR', 'Restart this context.');
    }
    const page = { requirements: [], status_sets: [], candidates: [], questions: [], tasks: [] };
    const gaps = crs.filter(r => r.changed || r.unavailable).map(r => ({ code: 'requirement_changed', key: r.key }));
    const out = { budget: { limit_bytes: limit, used_bytes: 0 }, as_of: new Date().toISOString(), contract_version: '1.0', project_id: v.project.id, base_revision: v.revision, context_token: token,
        execution_authority: false, status: task ? 'selected' : tasks.length ? 'task_selection_required' : 'no_task', requested_action: action,
        task: t ? { id: task.id, version: task.version, goal: t.goal, in_progress: t.in_progress, next_action: t.next_action, preconditions: t.preconditions, scopes: t.scopes, capture: t.capture } : null,
        ...page, gaps, blocking_count: questions.filter(q => q.status === 'open' && q.blocks_actions.some(a => a === action)).length,
        total: Object.fromEntries(Object.entries(groups).map(([k, a]) => [k, a.length])), next_cursor: null, reads: v.reads, logical_reads: v.logical_reads };
    let end = start;
    for (; end < flat.length && end < start + 100; end++) {
        const { k, item } = flat[end];
        page[k].push(item);
        if (bytes(out) + 84 > limit) {
            page[k].pop();
            break;
        }
    }
    if (end < flat.length)
        out.next_cursor = end + '.' + hash([key, end]);
    for (let i = 0; i < 5; i++) {
        const n = bytes(out);
        if (out.budget.used_bytes === n)
            break;
        out.budget.used_bytes = n;
    }
    if (bytes(out) > limit || (start === end && end < flat.length))
        invalid('BUDGET_TOO_SMALL', 'Increase the context budget.');
    return out;
}
// Derived from committed projections, never supplied by the host. The base
// revision pins the whole stream, these checks bind its materialized read view.
export function preconditions(v, events) {
    const ids = new Set(), features = new Set();
    for (const event of events) {
        const e = event;
        const data = (e.task ?? e.knowledge ?? e.decision ?? e.question ?? e.pointer ?? e.state ?? e.requirement ?? {});
        for (const id of [data.id, data.requirement_id, data.requirement_version_id, e.question_id, e.replaces, e.supersedes, e.pointer_id, e.requirement_version_id])
            if (typeof id === 'string')
                ids.add(id);
        if (typeof data.feature_id === 'string')
            features.add(data.feature_id);
        if (event.type === 'put_task') {
            for (const r of event.task.requirement_refs)
                ids.add(r.version_id);
            for (const r of event.task.record_refs)
                ids.add(r.id);
            for (const s of event.task.scopes)
                features.add(s.feature_id);
        }
    }
    const records = v.index.rows.filter(r => ids.has(r.id)).map(r => {
        for (const s of r.scopes)
            features.add(s.feature_id);
        return [r.id, r.kind, r.version, r.lifecycle, r.requirement_refs];
    });
    const statuses = Object.values(v.statuses.rows).filter(r => ids.has(r.id));
    const questions = v.questions.filter(q => ids.has(q.id));
    return { active_task_id: v.continuity.active_task_id, records: hash(records), questions: hash(questions),
        cr_statuses: hash([statuses, v.statuses.features.filter(f => features.has(f.id))]) };
}
export function checkGuard(v, g, events, candidate) {
    if (g.binding !== binding(v.project, v.root))
        invalid('STALE_BINDING', 'The workspace binding changed.');
    const { task } = validateToken(v, g.context_token, readScope(g.scope));
    if (g.candidate_revision !== candidate)
        invalid('CANDIDATE_MISMATCH', 'Prepared revision differs from candidate.');
    if (!g.preconditions || hash(g.preconditions) !== hash(preconditions(v, events)))
        invalid('STALE_PRECONDITIONS', 'Prepared record, question or CR prerequisites differ.');
    if (!Array.isArray(g.baselines))
        invalid('INVALID_DATA', 'Missing baseline checks.');
    if (task && !events.some(e => e.type === 'put_task' && e.task.id === task.id && e.task.capture.cr_statuses))
        invalid('CAPTURE_MISMATCH', 'Expected seven-category task checkpoint.');
}
//# sourceMappingURL=handoff.js.map