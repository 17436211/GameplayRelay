import { bytes } from "./model.js";
import { atField, fields, identifier, object, invalid, text } from "./continuity.js";
import { hash } from "./data.js";
import { questionsForRequirements, requiredForTask } from "./resume.js";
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
function requirementKeys(value) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value))
        invalid('INVALID_DATA', 'requirement_keys must be an array of identifiers.');
    const keys = new Set();
    value.forEach((item, i) => atField('requirement_keys[' + i + ']', () => { identifier(item); keys.add(item); }));
    return [...keys];
}
// The query is stateless. The continuation pins both its parameters and the
// first token's expiration, so reading another page cannot renew a stale token.
function pagePosition(cursor, key, length) {
    const now = Date.now();
    const encode = (position, offset, until) => [position, offset, until, hash([key, position, offset, until])].join('.');
    if (cursor === undefined)
        return { position: 0, offset: 0, until: now + TTL, encode };
    text(cursor, 120);
    const [position, offset, until] = cursor.split('.').slice(0, 3).map(Number);
    if (![position, offset, until].every(n => Number.isSafeInteger(n) && n >= 0) || position >= length ||
        !(position || offset) || cursor !== encode(position, offset, until))
        invalid('STALE_CURSOR', 'Restart this context.');
    if (until <= now)
        invalid('CONTEXT_EXPIRED', 'Request a new context and review changes.');
    return { position, offset, until, encode };
}
// Validate both projections before scope filtering or task selection. A stale
// discovery pointer can omit a blocker entirely, even with a valid checksum.
export function checkedIndexes(v) {
    const questions = new Map(v.questions.map(q => [q.id, q]));
    const rows = new Map(v.index.rows.map(r => [r.id, r]));
    if (questions.size !== v.questions.length || rows.size !== v.index.rows.length)
        invalid('CORRUPT_STORE', 'Duplicate discovery or question index entry.');
    let count = 0;
    for (const row of rows.values()) {
        if (row.kind !== 'question')
            continue;
        count++;
        const q = questions.get(row.id);
        if (!q || q.status !== row.lifecycle || q.status !== row.status || q.version_changed !== (row.version_changed ?? false) ||
            !Array.isArray(q.blocks_actions))
            invalid('CORRUPT_STORE', 'Question and discovery indexes disagree.');
        // Routing is determined from discovery, using the original CR association.
        const scopes = row.scopes, refs = row.requirement_refs;
        const sameScope = Array.isArray(scopes) && (q.feature_id === null ? scopes.length === 0 :
            scopes.length === 1 && scopes[0]?.feature_id === q.feature_id && scopes[0].module_id === q.module_id);
        const sameRef = Array.isArray(refs) && (q.requirement_key === null ? refs.length === 0 :
            refs.length === 1 && refs[0]?.key === q.requirement_key && refs[0].version_id === q.requirement_version_id);
        if (!sameScope || !sameRef)
            invalid('CORRUPT_STORE', 'Question routing differs from discovery.');
    }
    // Every discovery question matched a unique index entry. Equal counts
    // establish the reverse direction without fetching any record bodies.
    if (count !== questions.size)
        invalid('CORRUPT_STORE', 'Question missing from discovery.');
    return { rows, questions };
}
export function handoff(v, value) {
    const { rows: all } = checkedIndexes(v);
    const o = object(value);
    fields(o, [], ['task_id', 'scope', 'requested_action', 'query', 'requirement_keys', 'max_bytes', 'cursor']);
    const scope = readScope(o.scope), task = selectedTask(v, o.task_id, scope), action = actionOf(o.requested_action);
    const limit = budgetOf(o.max_bytes), t = task?.data;
    if (o.query !== undefined)
        text(o.query);
    const rows = v.index.rows.filter(r => covers(scope, r.scopes));
    const visible = new Set(rows.map(r => r.id));
    const dependencies = t ? requiredForTask(v, t.id, t) : undefined;
    const required = dependencies?.required ?? new Set();
    const gaps = [];
    // Aggregation keeps the header bounded and does not expose out-of-scope IDs.
    function addGap(code, blocking = true) {
        const gap = gaps.find(g => g.code === code && g.blocking === blocking && g.count !== undefined);
        if (gap?.count !== undefined)
            gap.count++;
        else
            gaps.push({ code, blocking, count: 1 });
    }
    for (const id of required) {
        const row = all.get(id);
        if (!row)
            addGap('record_missing');
        else if (!visible.has(id))
            addGap('scope_blocked');
    }
    for (const g of dependencies?.gaps ?? [])
        if (g.code !== 'requirement_changed')
            addGap(g.code, g.blocking);
    // Keep the checkpoint version even when the same key was also requested.
    const explicit = requirementKeys(o.requirement_keys);
    const checkpoint = new Map(t?.requirement_refs.map(ref => [ref.key, ref.version_id]));
    const requested = new Set([...checkpoint.keys(), ...explicit]);
    const available = new Set(), features = new Set();
    const crs = [];
    for (const key of requested) {
        const r = Object.hasOwn(v.statuses.rows, key) ? v.statuses.rows[key] : undefined;
        if (!r || !covers(scope, [r])) {
            if (!r || !checkpoint.has(key))
                addGap('requirement_unavailable');
            continue;
        }
        available.add(key);
        features.add(r.feature_id);
        const changed = checkpoint.has(key) && r.id !== checkpoint.get(key);
        if (changed)
            gaps.push({ code: 'requirement_changed', key, blocking: true });
        crs.push({ key, version_id: r.id, version_number: r.version_number, feature_id: r.feature_id, module_id: r.module_id,
            changed, excerpt: r.excerpt, assignment: r.assignment ?? null, status_review: r.status_review ?? null });
    }
    for (const s of t?.scopes ?? [])
        features.add(s.feature_id);
    if (scope)
        features.add(scope.feature_id);
    const sets = v.statuses.features.filter(f => features.has(f.id)).map(f => ({ feature_id: f.id, definitions: crStatusDefinitions(f) }));
    const related = questionsForRequirements(crs);
    const questions = v.questions.filter(q => {
        if (q.status !== 'open' && !q.version_changed)
            return false;
        if (q.feature_id && !covers(scope, [{ feature_id: q.feature_id, module_id: q.module_id }]))
            return false;
        return required.has(q.id) || (explicit.length ? related(q) : !task);
    }).map(q => ({ id: q.id, status: q.status, text: q.text, blocks_actions: q.blocks_actions, current_version_id: q.current_version_id, version_changed: q.version_changed }));
    for (const q of questions)
        if (q.version_changed)
            addGap('question_version_changed');
    const blockers = questions.filter(q => q.status === 'open' && q.blocks_actions.some(a => a === action));
    const linked = rows.filter(r => required.has(r.id) || r.requirement_refs.some(ref => available.has(ref.key)));
    const matches = o.query ? rank({ ...v.index, rows }, o.query).map(x => x.r) : [];
    const candidates = [...new Set([...linked, ...matches])].filter(r => !['task', 'requirement', 'question'].includes(r.kind)).map(candidate);
    const tasks = task ? [] : rows.filter(r => r.kind === 'task' && r.lifecycle === 'active' && r.status !== 'completed').map(candidate);
    const details = t ? { goal: t.goal, in_progress: t.in_progress, next_action: t.next_action, last_completed: t.last_completed,
        preconditions: t.preconditions, scopes: t.scopes, capture: t.capture } : null;
    // Long fields cannot be part of every page. Keep small checkpoints inline
    // and reserve most of the budget for CRs, questions and candidate records.
    const paged = details !== null && bytes(details) > limit / 3;
    const header = t && task ? { id: task.id, version: task.version, status: t.status,
        record_refs: t.record_refs.filter(r => visible.has(r.id)).map(({ id, version }) => ({ id, version })),
        ...(paged ? { details_paged: true } : details) } : null;
    const groups = { questions, requirements: crs, status_sets: sets, tasks, candidates };
    const flat = [];
    const ordered = { questions, requirements: crs, status_sets: sets, tasks, task: paged ? [details] : [], candidates };
    for (const [group, items] of Object.entries(ordered))
        items.forEach((item, index) => flat.push({ group, index, item }));
    const key = hash([v.revision, binding(v.project, v.root), scope, task?.id ?? null, action, o.query ?? null, explicit, limit]);
    const { position, offset, until, encode } = pagePosition(o.cursor, key, flat.length);
    const page = { requirements: [], status_sets: [], candidates: [], questions: [], tasks: [] };
    const out = { budget: { limit_bytes: limit, used_bytes: 0 }, as_of: new Date(until - TTL).toISOString(), contract_version: '1.0',
        project_id: v.project.id, base_revision: v.revision, context_token: issue(v, task, action, scope, until),
        execution_authority: false, status: task ? 'selected' : tasks.length ? 'task_selection_required' : 'no_task', requested_action: action,
        task: header, ...page, gaps, blocking_count: blockers.length + gaps.reduce((n, g) => n + (g.blocking ? (g.count ?? 1) : 0), 0),
        total: Object.fromEntries(Object.entries(groups).map(([k, a]) => [k, a.length])), next_cursor: null,
        segment: null, reads: v.reads, logical_reads: v.logical_reads };
    function fits(next, at = 0) {
        out.next_cursor = next < flat.length ? encode(next, at, until) : null;
        for (let i = 0; i < 5; i++) {
            const n = bytes(out);
            if (out.budget.used_bytes === n)
                return n <= limit;
            out.budget.used_bytes = n;
        }
        return false;
    }
    if (!fits(position, offset))
        invalid('BUDGET_TOO_SMALL', 'Increase the context budget for task metadata.');
    for (let i = position; i < flat.length && i < position + 100; i++) {
        const { group, index, item } = flat[i];
        if (!offset && group !== 'task') {
            page[group].push(item);
            if (fits(i + 1))
                continue;
            page[group].pop();
        }
        if (i > position) {
            fits(i);
            break;
        }
        // A single valid item (including the task body) can exceed even 64 KiB.
        // Split only between Unicode code points, including JSON wire escaping.
        const points = [...JSON.stringify(item)];
        if (offset >= points.length)
            invalid('STALE_CURSOR', 'Invalid context offset.');
        const put = (n) => {
            out.segment = { group, index, offset, total: points.length, part: points.slice(offset, offset + n).join('') };
            return offset + n === points.length ? fits(i + 1) : fits(i, offset + n);
        };
        let lo = 0, hi = Math.min(limit, points.length - offset);
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (put(mid))
                lo = mid;
            else
                hi = mid - 1;
        }
        if (!lo)
            invalid('BUDGET_TOO_SMALL', 'Increase the context budget for a segment.');
        put(lo);
        break;
    }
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
export function checkGuard(v, g, events, candidate, validateBoundaries) {
    if (g.binding !== binding(v.project, v.root))
        invalid('STALE_BINDING', 'The workspace binding changed.');
    const scope = readScope(g.scope), { task } = validateToken(v, g.context_token, scope);
    // Report a forbidden reference change before the resulting digest mismatch.
    validateBoundaries(scope);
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