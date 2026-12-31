import { hash, canonical } from "./data.js";
import { bytes } from "./model.js";
import { actionOf, binding, budgetOf, checkedIndexes, covers, readScope, segmentWindow, selectedTask } from "./handoff.js";
import { fields, invalid, object, text } from "./continuity.js";
import { requiredForTask } from "./resume.js";
import { checkBaseline } from "./code-baseline.js";
import { dateValue } from "./evidence.js";
import { overviewStats } from "./overview.js";
function digest(x) { return Buffer.from(hash(x), 'hex').toString('base64url'); }
function pageBudget(limit) {
    return { limit_bytes: limit, used_bytes: 0, by_section: { core: 0, records: 0, evidence: 0, sources: 0, envelope: 0 } };
}
// Values are local to one page. Keep a running UTF-8 size over the empty array
// so fitting a new record never serializes all earlier quotes again.
function dictionary() {
    const values = [], keys = [];
    const index = new Map();
    let extra = 0;
    function intern(value) {
        const key = canonical(value), seen = index.get(key);
        if (seen !== undefined)
            return seen;
        const id = values.length;
        index.set(key, id);
        keys.push(key);
        values.push(value);
        extra += bytes(value) + (id ? 1 : 0);
        return id;
    }
    function rewind(length) {
        while (values.length > length) {
            index.delete(keys.pop());
            extra -= bytes(values.pop()) + (values.length ? 1 : 0);
        }
    }
    return { values, intern, rewind, get extra() { return extra; } };
}
function pageEncoder() {
    const quotes = dictionary();
    const sources = dictionary();
    const scopes = dictionary(), requirements = dictionary();
    const tables = [quotes, sources, scopes, requirements];
    const shared = { quotes: quotes.values, sources: sources.values, scopes: scopes.values, requirements: requirements.values };
    const summaries = new Map(), bodies = new Map();
    const sourceId = ({ uri, anchor, quote }) => sources.intern({ uri, anchor, ...(quote === undefined ? {} : { quote_ref: quotes.intern(quote) }) });
    function foldSources(value) {
        if (!value || typeof value !== 'object')
            return;
        if (Array.isArray(value)) {
            for (const child of value)
                foldSources(child);
            return;
        }
        const row = value;
        for (const [key, child] of Object.entries(row)) {
            if ((key === 'source_ref' || key.endsWith('_source_ref')) && child) {
                row[key + '_id'] = sourceId(child);
                delete row[key];
            }
            else
                foldSources(child);
        }
    }
    function pack(record, ordinal) {
        const lengths = tables.map(t => t.values.length);
        const { source_ref, scopes: scope, requirement_refs, data: original, ...rest } = record;
        const data = structuredClone(original);
        for (const key of ['id', 'summary', 'source_ref', 'scopes', 'requirement_refs'])
            if (key in data && canonical(data[key]) === canonical(record[key]))
                delete data[key];
        for (const key of ['statement', 'fact', 'text'])
            if (data[key] === record.summary)
                delete data[key];
        const wire = { ...rest, scope_ref: scopes.intern(scope), requirement_refs_ref: requirements.intern(requirement_refs),
            source_ref_id: sourceId(source_ref), data };
        foldSources(data);
        const summary = summaries.get(record.summary), body = typeof data.body === 'string' ? bodies.get(data.body) : undefined;
        if (summary !== undefined) {
            wire.summary_ref = summary;
            delete wire.summary;
        }
        if (body !== undefined) {
            data.body_ref = body;
            delete data.body;
        }
        // Only point at earlier accepted records. A rejected trial must leave no
        // source or text from the next page in this page's response.
        return { wire, accept() {
                if (summary === undefined)
                    summaries.set(record.summary, ordinal);
                if (typeof data.body === 'string')
                    bodies.set(data.body, ordinal);
            }, reject() { tables.forEach((table, i) => table.rewind(lengths[i])); } };
    }
    return { shared, pack, get sourceBytes() { return quotes.extra + sources.extra; }, get scopeBytes() { return scopes.extra + requirements.extra; } };
}
export function layered(v, input) {
    const o = object(input);
    fields(o, [], ['task_id', 'requested_action', 'scope', 'max_bytes', 'continuation', 'as_of']);
    const limit = budgetOf(o.max_bytes), action = actionOf(o.requested_action), scope = readScope(o.scope);
    const now = Date.now();
    let pos = 0, offset = 0, origin = now, signature = '', chain = '', mode = o.as_of === undefined ? 'L' : 'F';
    if (o.continuation !== undefined) {
        text(o.continuation, 512);
        const parts = o.continuation.split('.');
        if (parts.length !== 6 || !['F', 'L'].includes(parts[3]))
            invalid('INVALID_CURSOR', 'Malformed continuation.');
        [pos, offset, origin] = parts.slice(0, 3).map(Number);
        [mode, chain, signature] = parts.slice(3);
        if (![pos, offset, origin].every((x, i) => Number.isSafeInteger(x) && x >= 0 && parts[i] === String(x)) || origin > now || !(pos || offset))
            invalid('INVALID_CURSOR', 'Invalid position.');
    }
    if (o.as_of !== undefined) {
        text(o.as_of);
        const stamp = dateValue(o.as_of);
        if (stamp === null || stamp > now || mode !== 'F' || o.continuation && origin !== stamp)
            invalid('INVALID_TIME', 'Invalid or changed as_of.');
        origin = stamp;
    }
    // Explicit historical reads remain frozen. Live pages re-evaluate every
    // criterion and expiry against one clock sample, including the final page.
    const time = mode === 'F' ? origin : now;
    const { rows, questions } = checkedIndexes(v);
    const t = selectedTask(v, o.task_id, scope, o.continuation !== undefined);
    if (!t) {
        if (o.continuation)
            invalid('STALE_CURSOR', 'Task selection changed.');
        const needs = v.index.rows.some(r => r.kind === 'task' && r.lifecycle === 'active' && r.status !== 'completed' && covers(scope, r.scopes));
        return { revision: v.revision, status: needs ? 'task_selection_required' : 'no_task', ready_for_requested_action: false, execution_authority: false, continuation: null };
    }
    const task = t.data;
    const { required, gaps, gap, current } = requiredForTask(v, t.id, task, rows);
    // Filter the serialized view only. All original dependencies still gate
    // readiness, even when the requested scope hides their identity.
    let taskView = t;
    if (scope) {
        const visible = (id) => { const row = rows.get(id); return !!row && covers(scope, row.scopes); };
        const requirement_refs = task.requirement_refs.filter(ref => visible(current.get(ref.key)?.id ?? ref.version_id));
        const record_refs = task.record_refs.filter(ref => visible(ref.id));
        taskView = { ...t, requirement_refs, data: { ...task, record_refs, requirement_refs } };
    }
    const blockers = [], origins = new Map();
    const evidence = new Map(v.overview.requirements.map(r => [r.id, r]));
    const ids = [];
    const verification = { verified: 0, unverified: 0, failed: 0 };
    for (const id of required) {
        const r = rows.get(id);
        if (!r) {
            gap('record_missing', scope ? 'Required record unavailable.' : id);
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
            const stats = overviewStats(cr, time);
            verification.verified += stats.verified_requirements;
            verification.unverified += stats.unverified_requirements;
            verification.failed += stats.verification_failed;
            if (stats.conflicted_requirements)
                gap('state_conflict', id);
            if (cr.states.some(s => s.valid_until && Date.parse(s.valid_until) <= time))
                gap('evidence_expired', id);
        }
    }
    const blocking = new Set(blockers);
    const order = (id) => id === t.id ? 0 : blocking.has(id) ? 1 : rows.get(id)?.kind === 'requirement' ? 2 : rows.get(id)?.kind?.includes('decision') ? 3 : 4;
    ids.sort((a, b) => order(a) - order(b) || a.localeCompare(b, 'en'));
    const identity = digest([binding(v.project, v.root), v.revision, t.id, t.version, scope, action, origin, mode, ids,
        v.projectionDigest ?? ids.filter(id => questions.has(id)).map(id => questions.get(id))]);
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
    const prefix = (s, max) => [...s].slice(0, max).join('');
    const core = { verification, goal: prefix(task.goal, 200), next_action: prefix(task.next_action, 200), preconditions: task.preconditions.slice(0, 3).map(x => prefix(x, 160)),
        blockers: blockers.slice(0, 4), gaps: gaps.slice(0, 6).map(x => ({ code: x.code, blocking: x.blocking, message: scope && ['record_changed', 'requirement_changed'].includes(x.code)
                ? 'Review changed associations using a full context without scope.' : prefix(x.message, 140) })) };
    const page = [];
    const encoder = pageEncoder();
    const emptyShared = { quotes: [], sources: [], scopes: [], requirements: [] };
    // Price each full record once. Count source/evidence values separately, leaving
    // their JSON keys and punctuation in records. Chunks count as wire text.
    const costs = new WeakMap();
    function cost(item) {
        const old = costs.get(item);
        if (old)
            return old;
        const c = { bytes: bytes(item), evidence: 0 };
        const visit = (node) => {
            if (!node || typeof node !== 'object')
                return;
            for (const [key, value] of Object.entries(node)) {
                if (key === 'verification' || key === 'evidence' || key === 'code_refs')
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
        required_count: required.size, delivered_count: pos, remaining_count: required.size - pos, page, shared: encoder.shared,
        continuation: null, budget: pageBudget(limit) };
    function size() {
        const b = result.budget, split = b.by_section;
        split.core = bytes(core);
        split.evidence = 0;
        split.sources = 4 + encoder.sourceBytes;
        let body = Math.max(0, page.length - 1);
        for (const item of page) {
            const c = cost(item);
            body += c.bytes;
            split.evidence += c.evidence;
        }
        split.records = 2 + body + 4 + encoder.scopeBytes - split.evidence;
        const measure = () => bytes({ ...result, page: [], shared: emptyShared }) + body + encoder.sourceBytes + encoder.scopeBytes;
        for (let k = 0; k < 6; k++) {
            const n = measure();
            if (b.used_bytes === n)
                break;
            b.used_bytes = n;
            split.envelope = n - split.records - split.sources - split.evidence - split.core;
        }
        return measure();
    }
    const token = () => [pos, offset, origin, mode, chain, sign(pos, offset, chain)].join('.');
    const update = () => {
        result.delivered_count = pos;
        result.remaining_count = required.size - pos;
        result.continuation = pos < ids.length ? token() : null;
        const done = !result.continuation && result.remaining_count === 0;
        result.ready_for_requested_action = done && !result.blocking_count;
        result.status = result.ready_for_requested_action ? 'ready' : result.continuation ? 'incomplete' : 'needs_review';
        return size();
    };
    function trimCore() {
        if (core.goal || core.next_action) {
            const max = Math.floor(Math.max([...core.goal].length, [...core.next_action].length) / 2);
            core.goal = prefix(core.goal, max);
            core.next_action = prefix(core.next_action, max);
        }
        else if (core.preconditions.length)
            core.preconditions.pop();
        else if (core.gaps.length > 1)
            core.gaps.pop();
        else if (core.blockers.length > 1)
            core.blockers.pop();
        else if (core.gaps[0]?.message)
            core.gaps[0].message = '';
        else if (core.blockers.length)
            core.blockers.pop();
        else
            invalid('BUDGET_TOO_SMALL', 'Increase max_bytes to include a page and the recovery metadata.');
    }
    while (update() > limit)
        trimCore();
    // Budget checks operate on at most one page. A large body is split on Unicode code points.
    while (pos < ids.length && page.length < 100) {
        const record = ids[pos] === t.id ? taskView : v.read(ids[pos]);
        if (record.kind === 'question' && canonical(record.data) !== canonical(questions.get(record.id)))
            invalid('CORRUPT_STORE', 'Required question body differs from its question index entry.');
        const prior = chain, at = pos, from = offset;
        if (!from) {
            const packed = encoder.pack(record, page.length);
            page.push(packed.wire);
            pos++;
            chain = digest([prior, record]);
            if (update() <= limit) {
                packed.accept();
                continue;
            }
            packed.reject();
            page.pop();
            pos = at;
            chain = prior;
            if (page.length)
                break;
        }
        const { points, total } = segmentWindow(canonical(record), from, limit), record_digest = digest(record);
        if (from >= total)
            invalid('INVALID_CURSOR', 'Invalid record offset.');
        const put = (n) => {
            const chunk = { id: record.id, record_digest, offset: from, total, part: points.slice(0, n).join('') };
            page[0] = chunk;
            offset = from + n;
            pos = at;
            if (offset === total) {
                pos++;
                offset = 0;
            }
            chain = digest([prior, chunk]);
            return update();
        };
        // Measure the actual chunk, including escaped JSON, digest and cursor.
        // An estimated overhead can fail after a long core consumed the page.
        if (put(points.length) <= limit)
            break;
        // A one-character page can require thousands of round trips. Prefer
        // at least a quarter-page payload over repeating long task excerpts.
        const reserve = Math.min(512, Math.floor(limit / 4));
        while (put(1) > limit - reserve && (core.goal || core.next_action || core.preconditions.length || core.gaps.length > 1 || core.blockers.length > 1))
            trimCore();
        while (put(1) > limit)
            trimCore();
        // Trimming may have made the shorter final envelope fit.
        if (from + points.length === total && at + 1 === ids.length && put(points.length) <= limit)
            break;
        let lo = 1, hi = points.length;
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (put(mid) <= limit)
                lo = mid;
            else
                hi = mid - 1;
        }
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
    const { page, continuation, shared, ...summary } = result;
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