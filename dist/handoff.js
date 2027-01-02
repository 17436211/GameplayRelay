import { bytes, RelayError } from "./model.js";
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
export function selectedTask(view, id, scope, resuming = false) {
    const key = id === undefined ? view.continuity.active_task_id : id;
    if (key === null)
        return null;
    identifier(key);
    const row = view.index.rows.find(r => r.id === key && r.kind === 'task' && r.lifecycle === 'active' && r.status !== 'completed');
    if (!row || !covers(scope, row.scopes)) {
        if (resuming)
            invalid('STALE_CURSOR', 'Task selection or scope changed.');
        invalid('INVALID_TASK', 'Select a current task in scope.');
    }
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
// Keep scratch allocation proportional to a single page even when the
// serialized task contains hundreds of thousands of Unicode code points.
export function segmentWindow(serialized, offset, limit) {
    let total = 0, start = 0, end = serialized.length;
    for (let i = 0; i < serialized.length;) {
        if (total === offset)
            start = i;
        if (total === offset + limit)
            end = i;
        i += serialized.codePointAt(i) > 0xffff ? 2 : 1;
        total++;
    }
    return { total, points: offset >= total ? [] : [...serialized.slice(start, end)] };
}
function contextBudgetError(message) {
    throw new RelayError('BUDGET_TOO_SMALL', message, { command: 'handoff context', field: 'max_bytes' });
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
    const scope = readScope(o.scope), task = selectedTask(v, o.task_id, scope, o.cursor !== undefined), action = actionOf(o.requested_action);
    const limit = budgetOf(o.max_bytes), t = task?.data;
    if (o.query !== undefined)
        text(o.query);
    const rows = v.index.rows.filter(r => covers(scope, r.scopes));
    const visible = new Set(rows.map(r => r.id));
    const dependencies = t ? requiredForTask(v, t.id, t, all) : undefined;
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
    const candidates = [...new Set([...linked, ...matches])].filter(r => !['task', 'requirement', 'question'].includes(r.kind));
    const tasks = task ? [] : rows.filter(r => r.kind === 'task' && r.lifecycle === 'active' && r.status !== 'completed');
    const details = t ? { goal: t.goal, in_progress: t.in_progress, next_action: t.next_action, last_completed: t.last_completed,
        preconditions: t.preconditions, scopes: t.scopes, capture: t.capture } : null;
    // Keep common checkpoints inline. Reserve room for a cursor and at least
    // one slice even when many references, changed keys or paths fill the header.
    const refs = t?.record_refs.filter(r => visible.has(r.id)).map(({ id, version }) => ({ id, version })) ?? [];
    let refsPaged = bytes(refs) > limit / 3;
    let detailsPaged = details !== null && bytes(details) > limit / 3;
    const header = () => t && task ? { id: task.id, version: task.version, status: t.status,
        ...(refsPaged ? { record_refs_paged: true, record_refs_offset: 0, record_refs: [] } : { record_refs: refs }),
        ...(detailsPaged ? { details_paged: true } : details) } : null;
    const page = { requirements: [], status_sets: [], candidates: [], questions: [], tasks: [] };
    const total = { questions: questions.length, requirements: crs.length, status_sets: sets.length,
        tasks: tasks.length, candidates: candidates.length };
    const out = { budget: { limit_bytes: limit, used_bytes: 0 }, as_of: new Date().toISOString(), contract_version: '1.0',
        project_id: v.project.id, base_revision: v.revision, context_token: issue(v, task, action, scope),
        execution_authority: false, status: task ? 'selected' : tasks.length ? 'task_selection_required' : 'no_task', requested_action: action,
        task: header(), ...page, gaps, blocking_count: blockers.length + gaps.reduce((n, g) => n + (g.blocking ? (g.count ?? 1) : 0), 0),
        total, next_cursor: null, segment: null, reads: v.reads, logical_reads: v.logical_reads };
    const crowded = () => bytes(out) + 256 > limit;
    if (details && !detailsPaged && crowded()) {
        detailsPaged = true;
        out.task = header();
    }
    if (refs.length && !refsPaged && crowded()) {
        refsPaged = true;
        out.task = header();
    }
    if (refsPaged)
        total.record_refs = refs.length;
    if (crowded()) {
        // The requirements themselves still carry the changed flag for each key.
        const changed = gaps.filter(g => g.code === 'requirement_changed');
        if (changed.length > 1) {
            out.gaps = gaps.filter(g => g.code !== 'requirement_changed');
            out.gaps.push({ code: 'requirement_changed', blocking: true, count: changed.length });
        }
    }
    if (crowded() && out.reads.length) {
        out.reads = [];
        Object.assign(out, { reads_omitted: true });
    }
    // Group offsets avoid constructing or copying candidates on later pages.
    // Paged refs come first, in checkpoint order; their offset counts visible refs.
    const groups = { record_refs: refsPaged ? refs : [], questions, requirements: crs,
        status_sets: sets, tasks, task: detailsPaged ? [details] : [], candidates };
    const length = Object.values(groups).reduce((n, items) => n + items.length, 0);
    const key = hash([v.revision, v.projectionDigest ?? null, binding(v.project, v.root), scope, task?.id ?? null,
        action, o.query ?? null, explicit, limit, refsPaged, detailsPaged]);
    const { position, offset, until, encode } = pagePosition(o.cursor, key, length);
    out.as_of = new Date(until - TTL).toISOString();
    out.context_token = issue(v, task, action, scope, until);
    if (out.task && 'record_refs_offset' in out.task)
        out.task.record_refs_offset = Math.min(position, refs.length);
    // Price each item once. The envelope starts with empty arrays, a null
    // segment and cursor, and one decimal digit for used_bytes.
    const envelope = bytes(out);
    let added = 0;
    function fits(next, at = 0, extra = added) {
        const cursor = next < length ? encode(next, at, until) : null;
        const n = envelope + extra + (cursor ? cursor.length - 2 : 0);
        const sized = n + String(n).length - 1;
        if (n + String(sized).length - 1 > limit)
            return false;
        out.next_cursor = cursor;
        return true;
    }
    if (!fits(position, offset))
        contextBudgetError('Increase the context budget for task metadata.');
    let start = 0;
    groupsLoop: for (const [group, items] of Object.entries(groups)) {
        const end = start + items.length;
        for (let i = Math.max(start, position); i < end; i++) {
            if (i >= position + 100)
                break groupsLoop;
            const index = i - start;
            const item = group === 'tasks' || group === 'candidates' ? candidate(items[index]) : items[index];
            if ((i > position || !offset) && group !== 'task') {
                const target = group === 'record_refs' ? out.task.record_refs : page[group];
                const cost = bytes(item) + (target.length ? 1 : 0);
                if (fits(i + 1, 0, added + cost)) {
                    target.push(item);
                    added += cost;
                    continue;
                }
            }
            if (i > position)
                break groupsLoop;
            const { points, total } = segmentWindow(JSON.stringify(item), offset, limit);
            if (offset >= total)
                invalid('STALE_CURSOR', 'Invalid context offset.');
            const put = (n) => {
                const segment = { group, index, offset, total, part: points.slice(0, n).join('') };
                const cost = bytes(segment) - 4;
                if (!(offset + n === total ? fits(i + 1, 0, cost) : fits(i, offset + n, cost)))
                    return false;
                out.segment = segment;
                return true;
            };
            // The last chunk can fit despite a smaller one overflowing because it
            // may drop the cursor. Check that boundary before the monotonic search.
            if (put(points.length))
                break groupsLoop;
            let lo = 0, hi = points.length - 1;
            while (lo < hi) {
                const mid = Math.ceil((lo + hi) / 2);
                if (put(mid))
                    lo = mid;
                else
                    hi = mid - 1;
            }
            if (!lo)
                contextBudgetError('Increase the context budget for a segment.');
            put(lo);
            break groupsLoop;
        }
        start = end;
    }
    for (let i = 0; i < 4; i++) {
        const n = bytes(out);
        if (n > limit)
            contextBudgetError('Increase the context budget.');
        if (out.budget.used_bytes === n)
            break;
        out.budget.used_bytes = n;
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