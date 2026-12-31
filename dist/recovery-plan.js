import { hash, canonical } from "./data.js";
import { bytes } from "./model.js";
import { actionOf, binding, budgetOf, covers, readScope, selectedTask } from "./handoff.js";
import { fields, invalid, object, text } from "./continuity.js";
import { requiredForTask } from "./resume.js";
import { checkBaseline } from "./code-baseline.js";
import { dateValue } from "./evidence.js";
import { overviewStats } from "./overview.js";
function digest(x) { return Buffer.from(hash(x), 'hex').toString('base64url'); }
function pageBudget(limit) {
    return { limit_bytes: limit, used_bytes: 0, by_section: { core: 0, records: 0, evidence: 0, sources: 0, envelope: 0 } };
}
export function layered(v, input) {
    const o = object(input);
    fields(o, [], ['task_id', 'requested_action', 'scope', 'max_bytes', 'continuation', 'as_of']);
    const limit = budgetOf(o.max_bytes), action = actionOf(o.requested_action), scope = readScope(o.scope);
    let pos = 0, offset = 0, time = Date.now(), signature = '', chain = '';
    if (o.continuation !== undefined) {
        text(o.continuation, 512);
        const parts = o.continuation.split('.');
        if (parts.length !== 5)
            invalid('INVALID_CURSOR', 'Malformed continuation.');
        [pos, offset, time] = parts.slice(0, 3).map(Number);
        [chain, signature] = parts.slice(3);
        if (![pos, offset, time].every(x => Number.isSafeInteger(x) && x >= 0) || time > Date.now() || !(pos || offset))
            invalid('INVALID_CURSOR', 'Invalid position.');
    }
    if (o.as_of !== undefined) {
        text(o.as_of);
        const stamp = dateValue(o.as_of);
        if (stamp === null || stamp > Date.now() || o.continuation && time !== stamp)
            invalid('INVALID_TIME', 'Invalid or changed as_of.');
        time = stamp;
    }
    const t = selectedTask(v, o.task_id, scope);
    if (!t) {
        if (o.continuation)
            invalid('STALE_CURSOR', 'Task selection changed.');
        const needs = v.index.rows.some(r => r.kind === 'task' && r.lifecycle === 'active' && r.status !== 'completed' && covers(scope, r.scopes));
        return { revision: v.revision, status: needs ? 'task_selection_required' : 'no_task', ready_for_requested_action: false, execution_authority: false, continuation: null };
    }
    const task = t.data;
    const { required, gaps, gap, current } = requiredForTask(v, t.id, task);
    const rows = new Map(v.index.rows.map(r => [r.id, r]));
    const questions = new Map(v.questions.map(q => [q.id, q]));
    const blockers = [], origins = new Map();
    const evidence = new Map(v.overview.requirements.map(r => [r.id, r]));
    const ids = [];
    const verification = { verified: 0, unverified: 0, failed: 0 };
    for (const id of required) {
        const r = rows.get(id);
        if (!r) {
            gap('record_missing', id);
            continue;
        }
        if (!covers(scope, r.scopes)) {
            gap('scope_blocked', 'Required record outside scope.');
            continue;
        }
        ids.push(id);
        const q = questions.get(id);
        if (q?.version_changed)
            gap('question_version_changed', id);
        if (q?.status === 'open' && q.blocks_actions.some(a => a === action)) {
            blockers.push(id);
            gap('open_question', id);
        }
        if (r.kind !== 'question' && r.requirement_refs.some(ref => current.get(ref.key)?.id !== ref.version_id))
            gap('association_stale', id);
        if (r.kind === 'knowledge' && r.status === 'hypothesis')
            gap('knowledge_unconfirmed', id);
        const cr = evidence.get(id);
        if (cr) {
            const now = Date.now(), stats = overviewStats(cr, time);
            verification.verified += stats.verified_requirements;
            verification.unverified += stats.unverified_requirements;
            verification.failed += stats.verification_failed;
            if (stats.conflicted_requirements)
                gap('state_conflict', id);
            if (cr.states.some(s => s.valid_until && Date.parse(s.valid_until) <= now))
                gap('evidence_expired', id);
        }
    }
    const blocking = new Set(blockers);
    const order = (id) => id === t.id ? 0 : blocking.has(id) ? 1 : rows.get(id)?.kind === 'requirement' ? 2 : rows.get(id)?.kind?.includes('decision') ? 3 : 4;
    ids.sort((a, b) => order(a) - order(b) || a.localeCompare(b, 'en'));
    const identity = digest([binding(v.project, v.root), v.revision, t.id, t.version, scope, action, time, ids]);
    const sign = (i, j, c) => digest([identity, i, j, c]);
    if (o.continuation && (pos >= ids.length || signature !== sign(pos, offset, chain)))
        invalid('STALE_CURSOR', 'Restart the task from the current revision.');
    // Discovery already carries every code reference. Never reopen prior pages of bodies.
    const checkFiles = () => {
        for (const id of ids)
            for (const b of rows.get(id).code_refs) {
                const key = hash(b);
                if (!origins.has(key))
                    origins.set(key, checkBaseline(v.project.workspace, b, v.project).status);
                if (origins.get(key) !== 'unchanged')
                    gap('code_' + origins.get(key), id);
            }
    };
    checkFiles();
    const core = { verification, goal: task.goal.slice(0, 200), next_action: task.next_action.slice(0, 200), preconditions: task.preconditions.slice(0, 3).map(x => x.slice(0, 160)),
        blockers: blockers.slice(0, 4), gaps: gaps.slice(0, 6).map(x => ({ code: x.code, blocking: x.blocking, message: x.message.slice(0, 140) })) };
    const page = [];
    // Price each full record once. Count source/evidence values separately, leaving
    // their JSON keys and punctuation in records. Chunks count as wire text.
    const costs = new WeakMap();
    function cost(item) {
        const old = costs.get(item);
        if (old)
            return old;
        const c = { bytes: bytes(item), sources: 0, evidence: 0 };
        const visit = (node) => {
            if (!node || typeof node !== 'object')
                return;
            for (const [key, value] of Object.entries(node)) {
                if (key === 'source_ref')
                    c.sources += bytes(value);
                else if (key === 'verification' || key === 'evidence' || key === 'code_refs')
                    c.evidence += bytes(value);
                else
                    visit(value);
            }
        };
        visit(item);
        costs.set(item, c);
        return c;
    }
    const result = { revision: v.revision, task_id: t.id, as_of: new Date(time).toISOString(), requested_action: action,
        status: 'incomplete', ready_for_requested_action: false, execution_authority: false, core, blocking_count: gaps.filter(g => g.blocking).length,
        required_count: required.size, delivered_count: pos, remaining_count: required.size - pos, page, continuation: null, budget: pageBudget(limit) };
    function size() {
        const b = result.budget, split = b.by_section;
        split.core = bytes(core);
        split.evidence = 0;
        split.sources = 0;
        let body = Math.max(0, page.length - 1);
        for (const item of page) {
            const c = cost(item);
            body += c.bytes;
            split.sources += c.sources;
            split.evidence += c.evidence;
        }
        split.records = 2 + body - split.sources - split.evidence;
        const measure = () => bytes({ ...result, page: [] }) + body;
        for (let k = 0; k < 6; k++) {
            const n = measure();
            if (b.used_bytes === n)
                break;
            b.used_bytes = n;
            split.envelope = n - body - 2 - split.core;
        }
        return measure();
    }
    const token = () => [pos, offset, time, chain, sign(pos, offset, chain)].join('.');
    const update = () => {
        result.delivered_count = pos;
        result.remaining_count = required.size - pos;
        result.continuation = pos < ids.length ? token() : null;
        const done = !result.continuation && result.remaining_count === 0;
        result.ready_for_requested_action = done && !result.blocking_count;
        result.status = result.ready_for_requested_action ? 'ready' : result.continuation ? 'incomplete' : 'needs_review';
        return size();
    };
    while (update() + 128 > limit) {
        if (core.gaps.length > 1)
            core.gaps.pop();
        else if (core.preconditions.length)
            core.preconditions.pop();
        else if (core.goal || core.next_action) {
            core.goal = '';
            core.next_action = '';
        }
        else if (core.blockers.length)
            core.blockers.pop();
        else
            invalid('BUDGET_TOO_SMALL', 'Increase max_bytes to include a page and the recovery metadata.');
    }
    // Budget checks operate on at most one page. A large body is split on Unicode code points.
    while (pos < ids.length && page.length < 100) {
        const record = ids[pos] === t.id ? t : v.read(ids[pos]);
        const prior = chain, at = pos, from = offset;
        if (!from) {
            page.push(record);
            pos++;
            chain = digest([prior, record]);
            if (update() <= limit)
                continue;
            page.pop();
            pos = at;
            chain = prior;
            if (page.length)
                break;
        }
        const points = [...canonical(record)], record_digest = digest(record);
        if (from >= points.length)
            invalid('INVALID_CURSOR', 'Invalid record offset.');
        let lo = 0, hi = Math.min(points.length - from, limit);
        const put = (n) => {
            const chunk = { id: record.id, record_digest, offset: from, total: points.length, part: points.slice(from, from + n).join('') };
            page[0] = chunk;
            offset = from + n;
            pos = at;
            if (offset === points.length) {
                pos++;
                offset = 0;
            }
            chain = digest([prior, chunk]);
            return update();
        };
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (put(mid) <= limit)
                lo = mid;
            else
                hi = mid - 1;
        }
        if (!lo)
            invalid('BUDGET_TOO_SMALL', 'Cannot fit a record segment.');
        put(lo);
        break;
    }
    if (update() > limit)
        invalid('BUDGET_TOO_SMALL', 'Cannot fit recovery page.');
    return result;
}
// Forecast with the same page builder, without returning a cursor into an
// uncommitted stream. Only the in-memory candidate needs full byte attribution.
export function previewPlan(v, opts, inMemory = true) {
    const completed = opts.task_id && v.index.rows.some(r => r.id === opts.task_id && r.kind === 'task' && r.status === 'completed');
    const result = layered(v, completed ? { ...opts, task_id: null } : opts);
    if (!('page' in result))
        return { ...result, more_required: false };
    const { page, continuation, ...summary } = result;
    const more_required = Boolean(continuation);
    if (!page || !result.task_id)
        return { ...summary, more_required };
    const task = v.read(result.task_id), scope = readScope(opts.scope);
    const { required } = requiredForTask(v, task.id, task.data);
    const items = inMemory ? v.index.rows.filter(r => required.has(r.id) && covers(scope, r.scopes))
        .map(r => ({ id: r.id, kind: r.kind, bytes: bytes(v.read(r.id)) })).sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id, 'en')) : [];
    const total = items.reduce((n, x) => n + x.bytes, 2 + Math.max(0, items.length - 1));
    return { ...summary, more_required, missing_required: result.remaining_count, first_page_bytes: result.budget.used_bytes,
        full_required_bytes: items.length === required.size ? total : null, largest_items: items.slice(0, 5),
        next_step: more_required ? 'resume --layered' : result.ready_for_requested_action ? 'ready' : 'review_gaps' };
}
//# sourceMappingURL=recovery-plan.js.map