import { randomUUID } from 'node:crypto';
import { MAX_PREPARE_CHANGES } from "./limits.js";
import { canonical } from "./data.js";
import { RelayError } from "./model.js";
import { atField, fields, identifier, invalid, object, text } from "./continuity.js";
import { covers, readScope, validateToken } from "./handoff.js";
const categories = ['requirements', 'states', 'decisions', 'questions', 'knowledge', 'pointers', 'cr_statuses'];
const category = {
    record_requirement: 'requirements', record_state: 'states', put_scoped_decision: 'decisions', record_decision: 'decisions',
    record_question: 'questions', transition_question: 'questions', put_knowledge: 'knowledge', record_code_pointer: 'pointers',
    retire_code_pointer: 'pointers', set_cr_status: 'cr_statuses'
};
const patchFields = {
    put_task: ['summary', 'goal', 'last_completed', 'in_progress', 'next_action', 'preconditions', 'record_refs', 'status', 'code_refs', 'requirement_refs'],
    put_knowledge: ['summary', 'body', 'applies_when', 'not_for', 'aliases', 'evidence', 'code_refs'],
    put_scoped_decision: ['summary', 'status', 'rationale', 'alternatives', 'code_refs']
};
// A lifecycle plan allocates the new CR identity and previews dependencies.
// Keep fully specified, raw legacy replacement events backwards compatible.
export function requireChangePlan(change, legacy = false) {
    const field = 'type' in change ? 'type' : 'operation';
    const kind = change[field];
    if (legacy && change.type === 'replace_requirement' && 'requirement' in change && 'replaces' in change)
        return;
    if (kind !== 'revise_requirement' && kind !== 'replace_requirement' && kind !== 'amend_routing' &&
        !(kind === 'record_requirement' && 'replaces' in change))
        return;
    const operation = kind === 'amend_routing' ? 'amend_routing' : 'revise_requirement';
    throw new RelayError('INVALID_EVENT', 'Use change-plan and change-prepare for ' + operation + ', then append --verify.', { field, route: 'change-plan', operation });
}
// Store.prepare checks expanded events after no-op removal and moving the
// checkpoint to the end. Map its diagnostics back to the caller's slots.
const containers = { checkpoint: 'task', new_question: 'question', new_state: 'state' };
const statusFields = ['requirement_version_id', 'status_id', 'reason', 'remaining_work', 'source_ref'];
function inputError(error, indices, short, submitted) {
    if (!(error instanceof RelayError) || typeof error.details?.field !== 'string')
        throw error;
    const original = error.details.field;
    const match = /^changes\[(\d+)\](.*)$/.exec(original);
    if (!match)
        throw error;
    const index = indices[Number(match[1])];
    if (index === undefined)
        throw error;
    const name = index === -1 ? 'checkpoint' : short[index];
    const container = '.' + containers[name];
    let suffix = match[2];
    if (containers[name] && (suffix === container || suffix.startsWith(container + '.')))
        suffix = suffix.slice(container.length);
    const originalChange = submitted[index];
    if (!name && originalChange && typeof originalChange === 'object' && 'patch' in originalChange)
        suffix = suffix.replace(/^\.(task|knowledge|decision)(?=\.|$)/, '.patch');
    const field = (name ?? 'changes[' + index + ']') + suffix;
    // The scope guard identifies the protected task array in both prepare
    // and append. Keep that contract and also identify the submitted patch.
    if (error.code === 'INVALID_SCOPE' && !name && field !== original)
        throw new RelayError(error.code, error.message, { ...error.details, input_field: field });
    // Only remap the shorthand's own structural errors. Keep value choices
    // (such as the Feature's status IDs) and nested source fields intact.
    const statusShape = name === 'set_status' && error.code === 'INVALID_DATA' && statusFields.includes(suffix.slice(1));
    const details = { ...error.details, field, ...(statusShape ? { allowed: statusFields } : {}) };
    throw new RelayError(error.code, error.message.replace(original, () => field), details);
}
export function checkBoundaries(v, scope, taskId, changes) {
    const rows = new Map(v.index.rows.map(r => [r.id, r]));
    const created = new Set();
    for (const [i, c] of changes.entries())
        atField('changes[' + i + ']', () => {
            const type = String(c.type);
            if (type === 'compatibility_guard')
                return;
            if (type === 'select_task') {
                if (c.task_id !== taskId)
                    invalid('INVALID_TASK', 'Select only the stated task.');
                return;
            }
            if (type !== 'put_task' && !Object.hasOwn(category, type))
                invalid('INVALID_EVENT', 'Use a dedicated command for this change.');
            const r = object(c.task ?? c.knowledge ?? c.decision ?? c.state ?? c.question ?? c.pointer ?? c.requirement ?? c);
            if (type === 'put_task' && r.id !== taskId)
                invalid('INVALID_TASK', 'Do not switch tasks in a checkpoint.');
            if (!scope)
                return;
            const check = (items) => { if (!covers(scope, items, true))
                invalid('INVALID_SCOPE', 'Write is outside the selected scope.'); };
            if (Array.isArray(r.scopes))
                check(r.scopes);
            else if ('feature_id' in r)
                check([r]);
            if (type === 'put_task') {
                // Compare the complete checkpoint at base_revision, never its filtered
                // context. A CR's old version may already have left discovery.
                const previous = taskId && rows.has(taskId) ? v.read(taskId).data : undefined;
                for (const field of ['record_refs', 'requirement_refs'])
                    atField('task.' + field, () => {
                        const external = (values) => {
                            const refs = [];
                            for (const item of Array.isArray(values) ? values : []) {
                                const ref = object(item);
                                const id = (field === 'record_refs' ? ref.id : ref.version_id);
                                const row = rows.get(id);
                                const cr = field === 'requirement_refs' && typeof ref.key === 'string' && Object.hasOwn(v.statuses.rows, ref.key)
                                    ? v.statuses.rows[ref.key] : undefined;
                                if ((row && !covers(scope, row.scopes, true)) || (cr && !covers(scope, [cr], true)) || (!row && !cr && !created.has(id)))
                                    refs.push(canonical(ref));
                            }
                            return canonical(refs.sort());
                        };
                        if (external(previous?.[field]) !== external(r[field]))
                            invalid('INVALID_SCOPE', 'Keep all out-of-scope references and versions unchanged. Review the full context without scope before editing them.');
                    });
            }
            else if (r !== c && typeof r.id === 'string' && !rows.has(r.id) && (Array.isArray(r.scopes) || 'feature_id' in r)) {
                // Earlier in-scope creations can be linked by the same batch.
                created.add(r.id);
            }
            const ids = [r.id, c.replaces, c.supersedes, c.requirement_version_id, c.question_id, c.pointer_id, r.requirement_id, r.requirement_version_id,
                ...(Array.isArray(r.requirement_ids) ? r.requirement_ids : []),
                ...(type !== 'put_task' && Array.isArray(r.requirement_refs) ? r.requirement_refs.map(x => object(x).version_id) : [])];
            for (const key of ids) {
                const row = rows.get(key);
                if (row)
                    check(row.scopes);
            }
        });
}
function capture(o, changed) {
    const result = Object.create(null);
    if (o.review !== undefined) {
        text(o.review, 2000);
        if (o.capture_groups !== undefined)
            invalid('INVALID_DATA', 'Choose review or capture_groups.');
        for (const k of categories)
            result[k] = { status: changed.has(k) ? 'changed' : 'unchanged', reason: o.review };
    }
    else {
        if (!Array.isArray(o.capture_groups))
            invalid('CAPTURE_MISMATCH', 'Review all seven categories or provide capture_groups.');
        for (const group of o.capture_groups) {
            const g = object(group);
            fields(g, ['categories', 'reason', 'status']);
            text(g.reason, 2000);
            text(g.status);
            if (!Array.isArray(g.categories))
                invalid('INVALID_DATA', 'Expected categories.');
            for (const k of g.categories) {
                if (!categories.includes(k) || result[k])
                    invalid('CAPTURE_MISMATCH', 'Unknown or repeated category.');
                result[k] = { status: g.status, reason: g.reason };
            }
        }
        if (categories.some(k => !result[k]))
            invalid('CAPTURE_MISMATCH', 'All seven categories must be reviewed.');
    }
    for (const k of categories) {
        const s = result[k].status;
        if (!['changed', 'unchanged', 'not_applicable', 'incomplete'].includes(s) || (s !== 'incomplete' && changed.has(k) !== (s === 'changed')))
            invalid('CAPTURE_MISMATCH', k + ' does not match effective changes.');
    }
    return result;
}
export function expandDelta(v, input, history) {
    const o = { ...object(input) };
    fields(o, ['context_token', 'authorization'], ['changes', 'new_state', 'new_question', 'set_status', 'checkpoint', 'source_ref', 'sources', 'request_id', 'scope', 'review', 'capture_groups', 'capture_code_baselines', 'preview', 'mode', 'contract_version']);
    if (o.mode !== undefined && o.mode !== 'delta' || o.contract_version !== undefined && o.contract_version !== '1.0')
        invalid('INVALID_DATA', 'Unsupported delta version.');
    const scope = readScope(o.scope), { task, action } = atField('context_token', () => validateToken(v, o.context_token, scope));
    const short = ['new_state', 'set_status', 'new_question', 'checkpoint'].filter(k => k in o);
    if (short.length) {
        if ('changes' in o)
            invalid('INVALID_DATA', 'Use changes or named fields, not both.');
        o.changes = short.map(k => atField(k, () => {
            const value = object(o[k]);
            if (k === 'checkpoint')
                return { type: 'put_task', patch: value };
            if (k === 'new_state')
                return { type: 'record_state', state: { verification: [], ...value } };
            if (k === 'set_status') {
                fields(value, [], statusFields);
                return { type: 'set_cr_status', ...value };
            }
            const q = { ...value };
            if (typeof q.requirement_version_id === 'string') {
                const r = v.index.rows.find(r => r.id === q.requirement_version_id && r.kind === 'requirement');
                if (!r)
                    throw new RelayError('INVALID_REFERENCE', 'Specify the current requirement version.', { field: 'requirement_version_id' });
                return { type: 'record_question', question: { ...r.scopes[0], requirement_key: r.requirement_refs[0].key, ...q } };
            }
            return { type: 'record_question', question: q };
        }));
    }
    if (!Array.isArray(o.changes) || o.changes.length > MAX_PREPARE_CHANGES)
        invalid('INVALID_DATA', 'Expected at most ' + MAX_PREPARE_CHANGES + ' changes.');
    const aliases = new Map();
    if (o.sources !== undefined) {
        if (!Array.isArray(o.sources) || o.sources.length > 100)
            invalid('INVALID_DATA', 'Expected at most 100 sources.');
        for (const item of o.sources) {
            const s = object(item);
            identifier(s.alias);
            if (aliases.has(s.alias))
                invalid('DUPLICATE_ID', 'Duplicate source alias.');
            if (s.from !== undefined) {
                fields(s, ['alias', 'from']);
                const f = object(s.from);
                fields(f, ['id', 'version', 'slot']);
                identifier(f.id);
                const r = v.read(f.id);
                if (r.version !== f.version || !covers(scope, r.scopes))
                    invalid('STALE_RECORD', 'Source scope or version differs.');
                const ev = r.data.evidence;
                const refs = r.data.verification;
                const match = /^verification\[(\d+)\]\.source_ref$/.exec(String(f.slot));
                const src = f.slot === 'source_ref' ? r.source_ref : f.slot === 'evidence.source_ref' ? ev?.source_ref : match ? refs?.[Number(match[1])]?.source_ref : undefined;
                if (!src)
                    invalid('INVALID_REFERENCE', 'Unknown source slot.');
                aliases.set(s.alias, src);
            }
            else {
                fields(s, ['alias', 'source_ref']);
                aliases.set(s.alias, s.source_ref);
            }
        }
    }
    const resolve = (x, depth = 0) => {
        if (depth > 40)
            invalid('INVALID_DATA', 'Delta nesting limit exceeded.');
        if (!x || typeof x !== 'object')
            return x;
        if (Array.isArray(x))
            return x.map(item => resolve(item, depth + 1));
        const r = object(x);
        if ('source_alias' in r) {
            fields(r, ['source_alias']);
            identifier(r.source_alias);
            if (!aliases.has(r.source_alias))
                invalid('INVALID_REFERENCE', 'Unknown source alias.');
            return structuredClone(aliases.get(r.source_alias));
        }
        return Object.fromEntries(Object.entries(r).map(([k, val]) => [k, resolve(val, depth + 1)]));
    };
    // Explicitly reuse the current message for a fact stated in that same message.
    // This never populates a criterion result or authorizes a write from historical evidence.
    const source = o.source_ref === 'same_message' ? object(o.authorization).source_ref : resolve(o.source_ref);
    const changes = [], noops = [], indices = [], affected = new Set();
    const seen = new Set();
    let checkpoint, taskIndex = -1;
    const rows = new Map(v.index.rows.map(r => [r.id, r]));
    const unchanged = (a, b) => canonical(a) === canonical(b);
    const priorSource = (key) => history.findLast(e => {
        const obj = e;
        return [obj.task, obj.knowledge, obj.decision].some(r => r?.id === key);
    })?.source_ref;
    for (const [i, raw] of o.changes.entries())
        atField(short[i] ?? 'changes[' + i + ']', () => {
            let c = object(resolve(raw));
            requireChangePlan(c);
            const type = c.type;
            text(type, 64);
            if (type !== 'put_task' && !Object.hasOwn(category, type))
                invalid('INVALID_EVENT', 'Unsupported delta change.');
            if (c.source_ref === undefined)
                c.source_ref = source;
            if (!c.source_ref)
                invalid('INVALID_DATA', 'Provide a change source.');
            if (Object.hasOwn(patchFields, type)) {
                const key = type === 'put_task' ? 'task' : type === 'put_knowledge' ? 'knowledge' : 'decision';
                if (c.patch !== undefined) {
                    fields(c, ['type', 'source_ref', 'patch'], ['id', 'expected_version']);
                    const id = c.id ?? (key === 'task' ? task?.id : undefined);
                    identifier(id);
                    const old = v.read(id), patch = object(c.patch);
                    if (short[i])
                        fields(patch, [], patchFields[type]);
                    else
                        atField('patch', () => fields(patch, [], patchFields[type]));
                    if (old.kind !== (key === 'decision' ? 'scoped_decision' : key) || old.lifecycle !== 'active' || (c.expected_version !== undefined && c.expected_version !== old.version))
                        invalid('STALE_RECORD', 'Incorrect patch target or version.');
                    c = { type, expected_version: old.version, source_ref: c.source_ref, [key]: { ...old.data, ...patch, source_ref: c.source_ref } };
                }
                const r = object(c[key]);
                identifier(r.id);
                r.source_ref ??= c.source_ref;
                const old = rows.get(r.id);
                if (seen.has(r.id))
                    invalid('DUPLICATE_ID', 'Use a single update per record.');
                seen.add(r.id);
                if (!('expected_version' in c))
                    c.expected_version = old?.version ?? null;
                if (c.expected_version !== (old?.version ?? null))
                    invalid('STALE_RECORD', 'Record version differs.');
                if (key === 'task') {
                    if (checkpoint || task && task.id !== r.id || !task && old)
                        invalid('INVALID_TASK', 'Select the existing task first.');
                    checkpoint = c;
                    taskIndex = i;
                    return;
                }
                if (old && old.lifecycle === 'active' && Object.keys(c).every(k => ['type', 'expected_version', 'source_ref', key].includes(k)) && unchanged(r, v.read(r.id).data) && unchanged(c.source_ref, priorSource(r.id) ?? null)) {
                    noops.push(i);
                    return;
                }
            }
            if (type === 'set_cr_status') {
                const key = atField('requirement_version_id', () => { identifier(c.requirement_version_id); return c.requirement_version_id; });
                if (seen.has('status:' + key))
                    invalid('DUPLICATE_ID', 'Repeated status assignment.');
                seen.add('status:' + key);
                const prev = history.findLast(e => e.type === 'set_cr_status' && e.requirement_version_id === key ||
                    e.type === 'configure_cr_status_set' && e.feature_id === rows.get(key)?.scopes[0]?.feature_id);
                if (prev?.type === 'set_cr_status') {
                    const { id, recorded_at, ...data } = prev;
                    if (unchanged(c, data)) {
                        noops.push(i);
                        return;
                    }
                }
            }
            if (type === 'record_question')
                object(c.question).source_ref ??= c.source_ref;
            if (type === 'record_code_pointer' && c.replaces !== undefined) {
                identifier(c.replaces);
                const old = v.read(c.replaces), target = object(c.pointer);
                if (old.kind !== 'code_pointer' || old.lifecycle !== 'active' || !Array.isArray(target.requirement_ids) ||
                    !unchanged([...target.requirement_ids].sort(), old.requirement_refs.map(r => r.version_id).sort()))
                    invalid('INVALID_REFERENCE', 'Pointer replacement must preserve exact CR references.');
            }
            if (type === 'transition_question') {
                const q = v.questions.find(q => q.id === c.question_id);
                if (!q)
                    invalid('INVALID_REFERENCE', 'Unknown question.');
                if (!('expected_status' in c))
                    c.expected_status = q.status;
                atField('current_version_id', () => {
                    if (!('current_version_id' in c) && !q.version_changed)
                        c.current_version_id = q.current_version_id;
                    if (c.current_version_id !== q.current_version_id)
                        invalid('STALE_QUESTION', 'Review the linked requirement and explicitly acknowledge its current version.');
                });
            }
            if (type === 'record_state') {
                const state = object(c.state);
                state.source_ref ??= c.source_ref;
                if (typeof state.requirement_id === 'string') {
                    const row = rows.get(state.requirement_id);
                    if (!row || row.kind !== 'requirement')
                        throw new RelayError('INVALID_REFERENCE', 'Use an exact current requirement ID.', { field: short[i] ? 'requirement_id' : 'state.requirement_id' });
                    for (const [k, val] of Object.entries(row.scopes[0]))
                        if (!(k in state))
                            state[k] = val;
                }
                // An independent ID is never folded into another observation. Compare
                // every field including criterion evidence, dates, source and replacement.
                const previous = history.findLast(e => e.type === 'record_state' && e.state.id === state.id);
                if (previous && rows.get(String(state.id))?.lifecycle === 'active') {
                    const { id, recorded_at, ...body } = previous;
                    if (unchanged(c, body)) {
                        noops.push(i);
                        return;
                    }
                }
                if (c.replaces !== undefined) {
                    identifier(c.replaces);
                    const old = v.read(c.replaces);
                    if (old.kind !== 'state' || old.lifecycle !== 'active')
                        invalid('STALE_RECORD', 'State must be active.');
                    if (old.data.requirement_id !== state.requirement_id || old.data.feature_id !== state.feature_id || old.data.module_id !== state.module_id)
                        invalid('INVALID_REFERENCE', 'State replacement must name the same module and exact requirement version.');
                }
            }
            changes.push(c);
            indices.push(i);
            affected.add(category[type]);
        });
    const reviewed = capture(o, affected);
    const cp = checkpoint ?? { type: 'put_task', expected_version: task?.version, task: task?.data, source_ref: source };
    if (!cp.task || !cp.source_ref)
        invalid('INVALID_TASK', 'A checkpoint and a source are required.');
    const data = { ...object(cp.task), source_ref: cp.source_ref, capture: reviewed };
    cp.task = data;
    const taskId = object(data).id;
    identifier(taskId);
    if (!changes.length && task && unchanged(data, task.data) && unchanged(cp.source_ref, priorSource(task.id) ?? null)) {
        if (taskIndex >= 0)
            noops.push(taskIndex);
    }
    else {
        changes.push(cp);
        indices.push(taskIndex);
    }
    const submitted = o.changes;
    const rethrow = (error) => inputError(error, indices, short, submitted);
    try {
        checkBoundaries(v, scope, taskId, changes);
    }
    catch (error) {
        rethrow(error);
    }
    return { scope, taskId, action, noops, rethrow, request: { base_revision: v.revision, authorization: o.authorization, request_id: o.request_id ?? randomUUID(), changes, capture_code_baselines: o.capture_code_baselines ?? false } };
}
//# sourceMappingURL=prepare-delta.js.map