import { atField, fields, identifier, object, text } from "./continuity.js";
import { checkedIndexes, covers, handoff, readScope, validateToken } from "./handoff.js";
import { RelayError } from "./model.js";
import { canonical } from "./data.js";
import { MAX_PREPARE_CHANGES } from "./limits.js";
const common = { memory_written: false, execution_authority: false };
const additions = { record_state: 'state', record_question: 'question', put_knowledge: 'knowledge', put_scoped_decision: 'decision' };
export const draftActions = Object.freeze([...Object.keys(additions), 'put_task']);
export const draftLimits = Object.freeze({ max_candidates: 100, max_additions: MAX_PREPARE_CHANGES - 1 });
const progress = ['next_action', 'in_progress', 'last_completed', 'preconditions', 'goal'];
function reject(code, field, message) {
    throw new RelayError(code, message, { field });
}
// The editor gets a small, unapproved outline, never a copy of the project,
// a prior authorization, or a prepared append. Only handoff issues the token.
export function outline(v, options) {
    const o = object(options);
    fields(o, [], ['task_id', 'scope', 'requested_action']);
    const ctx = handoff(v, o);
    if (!ctx.task)
        reject('INVALID_TASK', 'task_id', 'Choose an active task with tasks and handoff context first.');
    const draft = { draft_version: '1', project_id: v.project.id, base_revision: v.revision,
        task_id: ctx.task.id, requested_action: ctx.requested_action, scope: readScope(o.scope),
        context_token: ctx.context_token, source_ref: null, review: null, candidates: [], approved_ids: [] };
    return { document: draft, report: { ...common, status: 'draft', base_revision: v.revision, task_id: ctx.task.id,
            requested_action: ctx.requested_action, blocking_count: ctx.blocking_count, context_has_more: !!ctx.next_cursor } };
}
function list(value, max) {
    if (!Array.isArray(value) || value.length > max)
        throw new RelayError('INVALID_DATA', 'Expected a list of at most ' + max + ' entries.');
    return value;
}
function identifiers(value) {
    const seen = new Set();
    return list(value, draftLimits.max_candidates).map((item, i) => atField('[' + i + ']', () => {
        identifier(item);
        if (seen.has(item))
            throw new RelayError('DUPLICATE_ID', 'An ID may appear only once.');
        seen.add(item);
        return item;
    }));
}
function evidence(value) {
    const ref = object(value);
    fields(ref, ['uri', 'anchor', 'quote']);
    for (const [key, limit] of [['uri', 4000], ['anchor', 2000], ['quote', 20000]])
        atField(key, () => text(ref[key], limit));
}
function candidate(value, index, existingIds) {
    const c = object(value);
    fields(c, ['id', 'change'], ['depends_on', 'read_refs']);
    const id = atField('id', () => { identifier(c.id); return c.id; });
    const depends = atField('depends_on', () => c.depends_on === undefined ? [] : identifiers(c.depends_on));
    const change = atField('change', () => object(c.change));
    const type = atField('change.type', () => { identifier(change.type); return change.type; });
    const refs = atField('read_refs', () => c.read_refs === undefined ? [] : list(c.read_refs, 100));
    // Unknown or destructive actions may remain visible in the review list.
    // Approval cannot make such an action writable through this route.
    const record = Object.hasOwn(additions, type) ? change[additions[type]] : undefined;
    const existing = record && typeof record === 'object' && 'id' in record && typeof record.id === 'string' && existingIds.has(record.id.toLowerCase());
    const manual = !draftActions.includes(type) || 'replaces' in change || 'supersedes' in change || !!existing ||
        (type === 'put_task' ? ('task' in change || !change.patch || typeof change.patch !== 'object' || Array.isArray(change.patch) ||
            Object.keys(change.patch).some(k => !progress.includes(k))) :
            'patch' in change || ('expected_version' in change && change.expected_version !== null));
    return { id, index, change, type, depends, refs, manual };
}
// Stable dependency order. Never select dependencies on the caller's behalf.
function selection(items, approved) {
    const byId = new Map();
    for (const item of items) {
        if (byId.has(item.id))
            reject('DUPLICATE_ID', 'candidates[' + item.index + '].id', 'Duplicate candidate ID.');
        byId.set(item.id, item);
    }
    const selected = new Set(approved);
    const done = new Set(), visiting = new Set(), ordered = [];
    function visit(c) {
        if (done.has(c.id))
            return;
        const path = 'candidates[' + c.index + ']';
        if (c.manual)
            reject('MANUAL_REVIEW_REQUIRED', path + '.change', 'Manual review only. No automatic replacement, retirement or resolution.');
        visiting.add(c.id);
        c.depends.forEach((id, i) => {
            const target = byId.get(id), field = path + '.depends_on[' + i + ']';
            if (!target || !selected.has(id))
                reject('INCOMPLETE_DEPENDENCIES', field, 'Dependency missing or not explicitly approved. Review the batch.');
            if (visiting.has(id))
                reject('INCOMPLETE_DEPENDENCIES', field, 'Dependency cycle. Review the batch.');
            if (target.type === 'put_task')
                reject('INCOMPLETE_DEPENDENCIES', field, 'The task checkpoint must be last. Review the batch order.');
            visit(target);
        });
        visiting.delete(c.id);
        done.add(c.id);
        ordered.push(c);
    }
    approved.forEach((id, i) => {
        if (!byId.has(id))
            reject('INVALID_REFERENCE', 'approved_ids[' + i + ']', 'No candidate with this ID.');
    });
    for (const item of items)
        if (selected.has(item.id))
            visit(item);
    // expandDelta always places the task checkpoint after the other changes.
    return ordered.filter(c => c.type !== 'put_task').concat(ordered.filter(c => c.type === 'put_task'));
}
function addition(c, source) {
    const { change, type } = c;
    if (change.source_ref !== undefined)
        atField('source_ref', () => evidence(change.source_ref));
    if (type === 'put_task') {
        fields(change, ['type', 'patch'], ['source_ref']);
        atField('patch', () => {
            const patch = object(change.patch);
            fields(patch, [], progress);
            if (!Object.keys(patch).length)
                throw new RelayError('INVALID_DATA', 'Expected a task progress field.');
        });
        return change;
    }
    const key = additions[type];
    const put = key === 'knowledge' || key === 'decision';
    fields(change, ['type', key], put ? ['source_ref', 'expected_version'] : ['source_ref']);
    atField(key, () => {
        const data = object(change[key]);
        atField('id', () => identifier(data.id));
        if ('source_ref' in data)
            atField('source_ref', () => {
                evidence(data.source_ref);
                if (canonical(data.source_ref) !== canonical(change.source_ref ?? source))
                    throw new RelayError('INVALID_DATA', 'Use the same original source on the change and its record.');
            });
        if (key === 'state' && Array.isArray(data.verification))
            for (const [i, result] of data.verification.entries())
                atField('verification[' + i + '].source_ref', () => evidence(object(result).source_ref));
        if (key === 'knowledge')
            atField('evidence.source_ref', () => evidence(object(data.evidence).source_ref));
    });
    // Never let delta expansion infer the current version of an existing item.
    return put ? { ...change, expected_version: null } : change;
}
export function reviewDraft(v, value, authorize) {
    const o = object(value);
    fields(o, ['draft_version', 'project_id', 'base_revision', 'task_id', 'requested_action', 'scope', 'context_token',
        'source_ref', 'review', 'candidates', 'approved_ids'], ['authorization']);
    if (o.draft_version !== '1')
        reject('INVALID_DATA', 'draft_version', 'Expected draft_version 1.');
    if (o.project_id !== v.project.id)
        reject('STALE_CONTEXT', 'project_id', 'Draft belongs to a different project.');
    if (o.base_revision !== v.revision)
        reject('STALE_REVISION', 'base_revision', 'Review the changes since this draft.');
    const scope = atField('scope', () => readScope(o.scope));
    const { task, action } = atField('context_token', () => validateToken(v, o.context_token, scope));
    if (!task || o.task_id !== task.id)
        reject('STALE_CONTEXT', 'task_id', 'The selected task differs from the original context.');
    if (o.requested_action !== action)
        reject('STALE_CONTEXT', 'requested_action', 'Review the intended action again.');
    const { rows } = checkedIndexes(v);
    // Match the compiler's record namespace. Do not fold user selections or read_refs.
    const existingIds = new Set();
    for (const id of rows.keys())
        existingIds.add(id.toLowerCase());
    const items = atField('candidates', () => list(o.candidates, draftLimits.max_candidates).map((item, i) => atField('[' + i + ']', () => candidate(item, i, existingIds))));
    const approved = atField('approved_ids', () => identifiers(o.approved_ids));
    const ordered = selection(items, approved);
    const report = { ...common, base_revision: v.revision, task_id: task.id, requested_action: action,
        approved_ids: ordered.map(c => c.id), pending_ids: items.filter(c => !c.manual && !approved.includes(c.id)).map(c => c.id),
        manual_only_ids: items.filter(c => c.manual).map(c => c.id) };
    if (approved.length && !o.authorization)
        reject('INVALID_AUTHORIZATION', 'authorization', 'Confirm the selection and exact current authorization first.');
    if (o.authorization !== undefined)
        authorize(o.authorization);
    if (!approved.length)
        return { report: { ...report, status: 'needs_review' }, document: null, ordered };
    // The delta always ends in one checkpoint, explicit or synthesized.
    if (ordered.filter(c => c.type !== 'put_task').length > draftLimits.max_additions)
        throw new RelayError('INVALID_DATA', 'Split the selection into batches of at most ' + draftLimits.max_additions + ' additions plus one task checkpoint.', { field: 'approved_ids', max_additions: draftLimits.max_additions });
    atField('source_ref', () => evidence(o.source_ref));
    atField('review', () => text(o.review, 2000));
    const read = new Set();
    const changes = ordered.map(c => atField('candidates[' + c.index + ']', () => {
        for (const [j, value] of c.refs.entries())
            atField('read_refs[' + j + ']', () => {
                const ref = object(value);
                fields(ref, ['id', 'version']);
                identifier(ref.id);
                const row = rows.get(ref.id);
                if (!row || !covers(scope, row.scopes) || row.version !== ref.version)
                    throw new RelayError('STALE_RECORD', 'Re-read the record and evidence at this revision in the authorized scope.');
                read.add(ref.id);
                if (read.size > 100)
                    throw new RelayError('INVALID_DATA', 'Review up to 100 distinct records per batch.');
                v.read(ref.id);
            });
        return atField('change', () => addition(c, o.source_ref));
    }));
    const document = { context_token: o.context_token, scope, source_ref: o.source_ref, review: o.review,
        authorization: o.authorization, changes, require_preview: true };
    return { report: { ...report, status: 'ready_for_preview', checked_records: read.size }, document, ordered };
}
// Errors from the existing delta validator refer to the selected, ordered
// subset. Point back to the editor's original list, including skipped entries.
export function draftError(error, ordered) {
    if (error instanceof RelayError && typeof error.details?.field === 'string') {
        const match = /^changes\[(\d+)\](.*)$/.exec(error.details.field);
        const item = match ? ordered[Number(match[1])] : undefined;
        if (match && item) {
            const field = 'candidates[' + item.index + '].change' + match[2];
            throw new RelayError(error.code, error.message.replace(match[0], () => field), { ...error.details, field });
        }
    }
    throw error;
}
//# sourceMappingURL=draft.js.map