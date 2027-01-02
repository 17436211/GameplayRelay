import { RelayError, bytes, fieldMismatch } from "./model.js";
import { dateValue } from "./evidence.js";
export const DISCOVERY_SUMMARY_CODE_POINTS = 500;
export function invalid(code, message) { throw new RelayError(code, message); }
export function atField(field, validate, details = {}) {
    try {
        return validate();
    }
    catch (error) {
        if (!(error instanceof RelayError))
            throw error;
        const child = typeof error.details?.field === 'string' ? error.details.field : '';
        const path = child ? field + (child.startsWith('[') ? '' : '.') + child : field;
        const reason = child && error.message.startsWith(child + ': ') ? error.message.slice(child.length + 2) : error.message;
        throw new RelayError(error.code, path + ': ' + reason, { ...error.details, ...details, field: path });
    }
}
export function object(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        invalid('INVALID_DATA', 'Expected an object.');
    return value;
}
export function fields(value, required, optional = []) {
    if (required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k)))
        return;
    const issue = fieldMismatch(value, required, [...required, ...optional]);
    const reason = issue.missing.length ? 'Required field is missing.' : 'Unsupported field.';
    throw new RelayError('INVALID_DATA', issue.field + ': ' + reason, issue);
}
export function text(value, max = 4000) {
    if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
        invalid('INVALID_DATA', `Expected nonempty text, at most ${max} characters.`);
}
export function identifier(value) {
    text(value, 80);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(value) || value.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value))
        invalid('INVALID_ID', 'Invalid portable identifier.');
}
function list(value, max = 100) {
    if (!Array.isArray(value) || value.length > max)
        invalid('INVALID_DATA', `Expected at most ${max} items.`);
    return value;
}
function texts(value) { for (const v of list(value))
    text(v, 2000); }
function source(value) {
    const r = object(value);
    fields(r, ['uri', 'anchor'], ['quote']);
    text(r.uri);
    text(r.anchor, 2000);
    if (r.quote !== undefined)
        text(r.quote, 20000);
}
function enumeration(value, choices) { if (!choices.includes(value))
    invalid('INVALID_DATA', `Expected ${choices.join(', ')}.`); }
export function validatePath(value) {
    text(value, 4000);
    if (/^[\\/]|[:\x00-\x1f]/.test(value) || value.split(/[\\/]/).some(x => x === '..' || x === '.' || x === ''))
        invalid('UNSAFE_PATH', 'Code paths must be workspace relative without traversal.');
}
export function validateCodeReferences(value, at) {
    const paths = new Set();
    for (const [index, item] of list(value, 30).entries())
        atField(`[${index}]`, () => {
            const ref = object(item);
            fields(ref, [], ['path', 'symbol', 'sha256', 'observed_at', 'workspace_alias', 'workspace_id']);
            if (ref.workspace_alias !== undefined)
                atField('workspace_alias', () => identifier(ref.workspace_alias));
            if (ref.workspace_id !== undefined)
                atField('workspace_id', () => identifier(ref.workspace_id));
            const key = JSON.stringify([ref.workspace_id ?? ref.workspace_alias ?? null, typeof ref.path === 'string' ? ref.path.replaceAll('\\', '/') : null]);
            atField('path', () => { validatePath(ref.path); if (paths.has(key))
                invalid('DUPLICATE_ID', 'Repeated code baseline.'); paths.add(key); });
            atField('symbol', () => {
                if (typeof ref.symbol !== 'string' || !ref.symbol.trim() || ref.symbol.length > 1000 || ref.symbol.includes('\0'))
                    invalid('INVALID_DATA', 'Expected a nonempty symbol (at most 1000 characters); for a whole file, use scope="file" and omit symbol in prepare.');
            });
            atField('sha256', () => { if (ref.sha256 !== null && (typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256)))
                invalid('INVALID_DATA', 'Expected SHA-256 or null.'); });
            atField('observed_at', () => {
                if (ref.sha256 === null) {
                    if (ref.observed_at !== null)
                        invalid('INVALID_DATA', 'Unknown hash must have unknown observation time.');
                }
                else if (typeof ref.observed_at !== 'string' || dateValue(ref.observed_at) === null || dateValue(ref.observed_at) > at)
                    invalid('INVALID_DATA', 'A known baseline requires an actual, nonfuture observation time.');
            });
        });
}
function validateShared(r, features, lifecycle, at) {
    identifier(r.id);
    text(r.summary, 1000);
    source(r.source_ref);
    const seen = new Set();
    for (const value of list(r.scopes, 30)) {
        const s = object(value);
        fields(s, ['feature_id', 'module_id']);
        identifier(s.feature_id);
        if (s.module_id !== null)
            identifier(s.module_id);
        const f = features.find(f => f.id === s.feature_id);
        if (!f || (s.module_id !== null && !f.modules.some(m => m.id === s.module_id)))
            invalid('INVALID_SCOPE', 'Unknown memory scope.');
        const key = `${s.feature_id}/${s.module_id}`;
        if (seen.has(key))
            invalid('DUPLICATE_ID', 'Duplicate scope.');
        seen.add(key);
    }
    const keys = new Set();
    for (const value of list(r.requirement_refs, 30)) {
        const ref = object(value);
        fields(ref, ['key', 'version_id']);
        identifier(ref.key);
        identifier(ref.version_id);
        const current = lifecycle.requireCurrent(ref.version_id);
        if (current.requirement_key !== ref.key)
            invalid('INVALID_REFERENCE', 'Requirement key and current version differ.');
        if (keys.has(ref.key))
            invalid('DUPLICATE_ID', 'Repeated requirement reference.');
        keys.add(ref.key);
    }
    atField('code_refs', () => validateCodeReferences(r.code_refs, at));
}
/** Append-only semantic records; event validation is also applied to direct append. */
export class Continuity {
    records = new Map();
    activeTask = null;
    lifecycle;
    currentProjection;
    supportsCrStatuses;
    incrementalViews;
    constructor(lifecycle, currentProjection = true, supportsCrStatuses = false, incrementalViews = false) {
        this.incrementalViews = incrementalViews;
        this.lifecycle = lifecycle;
        this.currentProjection = currentProjection;
        this.supportsCrStatuses = supportsCrStatuses;
    }
    // During an SQLite append only, prior events are private, freshly parsed
    // JSON. These versions are immutable: changes install a new record. Keep
    // the clone for public compilation and all caller-supplied events.
    recordHistory(r, event, owned = false) {
        const history = this.lifecycle.input.history.get(r.id) ?? [];
        history.push({ event_id: event.id, at: event.recorded_at, type: r.kind, lifecycle: r.lifecycle, source_ref: event.source_ref, record: owned ? r : structuredClone(r), ...(r.replaced_by ? { replaced_by: r.replaced_by } : {}) });
        this.lifecycle.input.history.set(r.id, history);
        this.lifecycle.input.historyLowerIds.add(r.id.toLowerCase());
    }
    handle(e, features, owned = false, at) {
        if (!['put_knowledge', 'put_scoped_decision', 'put_task', 'retire_memory', 'select_task'].includes(e.type))
            return false;
        const base = ['id', 'type', 'recorded_at', 'source_ref'];
        if (e.type === 'select_task') {
            fields(e, [...base, 'task_id', 'expected_task_id']);
            if (e.expected_task_id !== this.activeTask)
                invalid('STALE_TASK', 'Active task changed; inspect before selecting.');
            if (e.task_id !== null) {
                identifier(e.task_id);
                const task = this.records.get(e.task_id);
                if (!task || task.kind !== 'task' || task.lifecycle !== 'active' || task.data.status === 'completed')
                    invalid('INVALID_REFERENCE', 'Select an existing unfinished task.');
            }
            this.activeTask = e.task_id;
            return true;
        }
        if (e.type === 'retire_memory') {
            fields(e, [...base, 'record_id', 'expected_version', 'reason']);
            identifier(e.record_id);
            text(e.reason);
            const old = this.records.get(e.record_id);
            if (!old || old.lifecycle !== 'active' || old.version !== e.expected_version)
                invalid('STALE_RECORD', 'Record changed or is not active.');
            if (Date.parse(e.recorded_at) < Date.parse(old.updated_at))
                invalid('STALE_RECORD', 'Retirement cannot predate the current record.');
            const next = { ...old, version: old.version + 1, lifecycle: 'retired', updated_at: e.recorded_at, reason: e.reason };
            this.records.set(old.id, next);
            this.recordHistory(next, e);
            if (this.activeTask === old.id)
                this.activeTask = null;
            return true;
        }
        const kind = e.type === 'put_knowledge' ? 'knowledge' : e.type === 'put_task' ? 'task' : 'scoped_decision';
        const payload = kind === 'scoped_decision' ? 'decision' : kind;
        fields(e, [...base, 'expected_version', payload], kind === 'scoped_decision' ? ['supersedes'] : []);
        const r = atField(payload, () => object(e[payload]));
        const shared = ['id', 'summary', 'scopes', 'requirement_refs', 'source_ref', 'code_refs'];
        atField(payload, () => fields(r, [...shared, ...(kind === 'knowledge' ? ['kind', 'body', 'applies_when', 'not_for', 'aliases', 'evidence'] : kind === 'task' ? ['status', 'goal', 'last_completed', 'in_progress', 'next_action', 'preconditions', 'record_refs', 'capture'] : ['status', 'rationale', 'alternatives'])]), { record_id: r.id });
        atField(payload, () => validateShared(r, features, this.lifecycle, at ?? Date.parse(e.recorded_at)), { record_id: r.id });
        const old = this.records.get(r.id);
        if (old) {
            if (old.kind !== kind || old.lifecycle !== 'active' || old.version !== e.expected_version)
                invalid('STALE_RECORD', 'Record type, lifecycle or expected version differs.');
            if (e.recorded_at !== old.updated_at && (at ?? Date.parse(e.recorded_at)) < Date.parse(old.updated_at))
                invalid('STALE_RECORD', 'Cannot replace a record with an earlier observation.');
        }
        else {
            if (e.expected_version !== null)
                invalid('STALE_RECORD', 'New records require expected_version=null.');
            if (this.lifecycle.hasHistoryIdCaseInsensitive(r.id))
                invalid('DUPLICATE_ID', 'Record ID belongs to another record.');
            const limit = this.incrementalViews ? 50000 : 3000;
            if (this.records.size >= limit)
                invalid('CONTINUITY_CAPACITY', `At most ${limit} continuity records.`);
        }
        if (kind === 'knowledge') {
            enumeration(r.kind, ['capability', 'architecture', 'solution', 'constraint']);
            text(r.body, 20000);
            texts(r.applies_when);
            texts(r.not_for);
            texts(r.aliases);
            const ev = object(r.evidence);
            fields(ev, ['kind', 'source_ref', 'observed_at']);
            source(ev.source_ref);
            enumeration(ev.kind, ['user_confirmed', 'code_inspected', 'tested', 'hypothesis']);
            if (ev.observed_at !== null && (dateValue(ev.observed_at) === null || dateValue(ev.observed_at) > Date.parse(e.recorded_at)))
                invalid('INVALID_DATE', 'Invalid knowledge evidence time.');
            if (['code_inspected', 'tested'].includes(ev.kind) && ev.observed_at === null)
                invalid('INVALID_DATE', 'Inspected/tested knowledge requires an actual observation date.');
        }
        else if (kind === 'scoped_decision') {
            enumeration(r.status, ['accepted', 'proposed', 'rejected']);
            text(r.rationale, 12000);
            texts(r.alternatives);
            if (e.supersedes !== undefined) {
                identifier(e.supersedes);
                const previous = this.records.get(e.supersedes);
                if (old || e.supersedes === r.id)
                    invalid('INVALID_REFERENCE', 'Supersession requires a new decision ID.');
                if (previous) {
                    if (previous.kind !== kind || previous.lifecycle !== 'active')
                        invalid('INVALID_REFERENCE', 'Supersession requires an active prior decision.');
                    if (Date.parse(e.recorded_at) < Date.parse(previous.updated_at))
                        invalid('STALE_RECORD', 'Supersession cannot predate the current decision.');
                    const retired = { ...previous, version: previous.version + 1, lifecycle: 'superseded', updated_at: e.recorded_at, replaced_by: r.id };
                    this.records.set(previous.id, retired);
                    this.recordHistory(retired, e);
                }
                else {
                    const input = this.lifecycle.input, legacy = input.records.get(e.supersedes);
                    const history = input.history.get(e.supersedes), latest = history?.at(-1);
                    if (!this.currentProjection || input.recordTypes.get(e.supersedes) !== 'decision' || legacy?.lifecycle !== 'active' || latest?.type !== 'decision')
                        invalid('INVALID_REFERENCE', 'Supersession requires an active decision in this project.');
                    if (Date.parse(e.recorded_at) < Date.parse(latest.at))
                        invalid('STALE_RECORD', 'Supersession cannot predate the current decision.');
                    const retired = { ...legacy, lifecycle: 'superseded' };
                    input.records.set(legacy.id, retired);
                    history.push({ event_id: e.id, at: e.recorded_at, type: 'decision', lifecycle: 'superseded', source_ref: e.source_ref, record: structuredClone(retired), replaced_by: r.id });
                }
            }
        }
        else {
            enumeration(r.status, ['active', 'paused', 'completed']);
            text(r.goal);
            text(r.in_progress);
            text(r.next_action);
            texts(r.last_completed);
            texts(r.preconditions);
            const refIds = new Set();
            for (const value of list(r.record_refs, 100)) {
                const ref = object(value);
                fields(ref, ['id', 'version']);
                identifier(ref.id);
                if (refIds.has(ref.id) || !Number.isSafeInteger(ref.version) || ref.version < 1)
                    invalid('INVALID_REFERENCE', 'Invalid/repeated task reference.');
                refIds.add(ref.id);
                const linked = this.records.get(ref.id);
                const history = this.lifecycle.input.history.get(ref.id);
                if (linked?.kind === 'task' || (!linked && !history) || (linked ? linked.version : history.length) !== ref.version)
                    invalid('INVALID_REFERENCE', 'Task references require an existing record and its current version; task cycles are not allowed.');
            }
            const capture = object(r.capture);
            const categories = ['requirements', 'states', 'decisions', 'questions', 'knowledge', 'pointers'];
            fields(capture, categories, this.supportsCrStatuses ? ['cr_statuses'] : []);
            for (const value of Object.values(capture)) {
                const review = object(value);
                fields(review, ['status', 'reason']);
                enumeration(review.status, ['changed', 'unchanged', 'not_applicable', 'incomplete']);
                text(review.reason, 2000);
            }
        }
        const next = { id: r.id, kind, version: (old?.version ?? 0) + 1, lifecycle: 'active', updated_at: e.recorded_at, data: r };
        this.records.set(next.id, next);
        this.recordHistory(next, e, owned);
        if (kind === 'task' && r.status === 'completed' && this.activeTask === r.id)
            this.activeTask = null;
        return true;
    }
    project(compiled) {
        const records = [];
        const add = (r) => records.push(r);
        const requirementRef = (id) => ({ key: this.lifecycle.versions.get(id)?.requirement_key ?? id, version_id: id });
        for (const m of Object.values(compiled.modules)) {
            const scopes = [{ feature_id: m.feature_id, module_id: m.module_id }];
            for (const r of m.requirements)
                add({ id: r.id, kind: 'requirement', version: this.lifecycle.input.history.get(r.id).length, lifecycle: 'active', summary: r.statement, scopes, requirement_refs: [requirementRef(r.id)], source_ref: r.source_ref, data: { ...r } });
            for (const r of m.states)
                add({ id: r.id, kind: 'state', version: this.lifecycle.input.history.get(r.id).length, lifecycle: 'active', summary: r.fact, scopes, requirement_refs: r.requirement_id ? [requirementRef(r.requirement_id)] : [], source_ref: r.source_ref, data: { ...r } });
            for (const r of m.code_pointers)
                add({ id: r.id, kind: 'code_pointer', version: this.lifecycle.input.history.get(r.id).length, lifecycle: 'active', summary: `${r.path} ${r.symbol}`, scopes, requirement_refs: r.requirement_ids.map(requirementRef), source_ref: r.source_ref, data: { ...r } });
        }
        // Read current decision versions even when the old single-CR projection hides them.
        for (const [id, history] of this.lifecycle.input.history) {
            const latest = history.at(-1);
            if (latest.type !== 'decision')
                continue;
            const r = latest.record;
            add({ id, kind: 'decision', version: history.length, lifecycle: r.lifecycle, summary: r.summary, scopes: [{ feature_id: r.feature_id, module_id: r.module_id }], requirement_refs: r.requirement_ids.map(requirementRef), source_ref: r.source_ref, data: { ...r }, ...(latest.replaced_by ? { replaced_by: latest.replaced_by } : {}) });
        }
        for (const q of compiled.questions ?? [])
            add({ id: q.id, kind: 'question', version: this.lifecycle.input.history.get(q.id).length, lifecycle: q.status, summary: q.text, scopes: q.feature_id ? [{ feature_id: q.feature_id, module_id: q.module_id }] : [], requirement_refs: q.requirement_key ? [{ key: q.requirement_key, version_id: q.requirement_version_id }] : [], source_ref: q.source_ref, data: { ...q } });
        for (const r of this.records.values())
            add({ id: r.id, kind: r.kind, version: r.version, lifecycle: r.lifecycle, summary: r.data.summary, scopes: r.data.scopes, requirement_refs: r.data.requirement_refs, source_ref: r.data.source_ref, data: { ...r.data }, ...(r.replaced_by ? { replaced_by: r.replaced_by } : {}) });
        records.sort((a, b) => a.id.localeCompare(b.id, 'en'));
        const featureTerms = new Map();
        const moduleTerms = new Map();
        for (const f of compiled.manifest.features) {
            featureTerms.set(f.id, [f.name, ...f.terms]);
            for (const m of f.modules) {
                moduleTerms.set(`${f.id}\0${m.id}`, [m.name, ...m.terms, ...m.entities]);
            }
        }
        const capCodePoints = (s, limit) => (s.length <= limit ? s : [...s].slice(0, limit).join(''));
        const extraKeys = ['applies_when', 'not_for', 'aliases', 'goal', 'in_progress', 'next_action', 'alternatives', 'rationale', 'body', 'fact', 'path', 'symbol', 'concept_groups'];
        const rows = records.map(({ data, ...record }) => {
            const terms = [];
            for (const f of compiled.manifest.features) {
                if (!record.scopes.some(s => s.feature_id === f.id))
                    continue;
                terms.push(...featureTerms.get(f.id));
                for (const m of f.modules) {
                    if (record.scopes.some(s => s.feature_id === f.id && s.module_id === m.id)) {
                        terms.push(...moduleTerms.get(`${f.id}\0${m.id}`));
                    }
                }
            }
            const searchParts = [record.summary];
            for (const k of extraKeys) {
                const v = data[k];
                if (v)
                    searchParts.push(Array.isArray(v) ? v.join(' ') : String(v));
            }
            const codeRefs = (data.code_refs ?? []);
            for (const c of codeRefs)
                searchParts.push(`${c.path} ${c.symbol}`);
            const searchText = searchParts.join(' ');
            return { ...record, summary: capCodePoints(record.summary, DISCOVERY_SUMMARY_CODE_POINTS), source_ref: { uri: record.source_ref.uri, anchor: record.source_ref.anchor }, search_text: capCodePoints(searchText, 8000), terms, status: String(data.status ?? data.evidence?.kind ?? ''), code_refs: codeRefs, refs: (data.record_refs ?? []), ...(data.version_changed === true ? { version_changed: true } : {}) };
        });
        const discovery = { schema_version: '0.1', project_id: compiled.manifest.project_id, rows };
        if (!this.incrementalViews && (bytes(discovery) > 8 * 1024 * 1024 || bytes(records) > 16 * 1024 * 1024))
            invalid('CONTINUITY_CAPACITY', 'Derived memory indexes exceed capacity.');
        compiled.discovery = discovery;
        compiled.current_records = records;
        compiled.continuity = { schema_version: '0.1', project_id: compiled.manifest.project_id, active_task_id: this.activeTask, task_ids: [...this.records.values()].filter(r => r.kind === 'task' && r.lifecycle === 'active').map(r => r.id),
            ...(this.currentProjection ? { recent_completed_task_ids: [...this.records.values()].filter(r => r.kind === 'task' && r.lifecycle === 'active' && r.data.status === 'completed')
                    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id)).slice(0, 3).map(r => r.id) } : {}) };
    }
}
export function scopesOverlap(a, b) {
    return !a.length || !b.length || a.some(x => b.some(y => x.feature_id === y.feature_id && (x.module_id === null || y.module_id === null || x.module_id === y.module_id)));
}
//# sourceMappingURL=continuity.js.map