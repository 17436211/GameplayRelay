import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { RelayError, moduleKey } from "./model.js";
import { REQUEST_BYTES, STREAM_BYTES, FILE_BYTES } from "./limits.js";
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const REVISION = /^[a-f0-9]{64}$/;
function fail(code, message) { throw new RelayError(code, message); }
const validId = (value, label) => {
    if (typeof value !== 'string' || !ID.test(value) || value.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value))
        fail('INVALID_ID', `${label} must be a portable safe identifier (1–80 ASCII letters, digits, _, -, .).`);
    return value;
};
const obj = (value, label) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        fail('INVALID_DATA', `${label} must be an object.`);
    return value;
};
const fields = (value, allowed, required, label) => {
    for (const name of Object.keys(value))
        if (!allowed.includes(name))
            fail('INVALID_DATA', `${label}.${name} is not supported.`);
    for (const name of required)
        if (!(name in value))
            fail('INVALID_DATA', `${label}.${name} is required.`);
};
const str = (value, label, max = 20000) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
        fail('INVALID_DATA', `${label} must be nonempty text (maximum ${max} characters).`);
    return value;
};
const arr = (value, label, max = 10000) => {
    if (!Array.isArray(value) || value.length > max)
        fail('INVALID_DATA', `${label} must be an array with at most ${max} items.`);
    return value;
};
const unique = (values, label) => {
    if (new Set(values).size !== values.length)
        fail('DUPLICATE_ID', `${label} contains duplicates.`);
};
const strings = (value, label, max = 200) => {
    const result = arr(value, label, max).map((v, i) => str(v, `${label}[${i}]`, 1000));
    unique(result.map(v => v.toLowerCase()), label);
    return result;
};
const ids = (value, label, max = 200) => {
    const result = arr(value, label, max).map((v, i) => validId(v, `${label}[${i}]`));
    unique(result.map(v => v.toLowerCase()), label);
    return result;
};
const date = (value, label) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))
        fail('INVALID_DATE', `${label} must be a UTC ISO timestamp.`);
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 19) !== value.slice(0, 19))
        fail('INVALID_DATE', `${label} is not a real date.`);
    return timestamp;
};
const member = (value, values, label) => {
    if (typeof value !== 'string' || !values.includes(value))
        fail('INVALID_DATA', `${label} must be one of: ${values.join(', ')}.`);
};
export function canonical(value) {
    if (Array.isArray(value))
        return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    const json = JSON.stringify(value);
    if (json === undefined)
        fail('INVALID_DATA', 'Undefined data cannot be persisted.');
    return json;
}
const hash = (value) => createHash('sha256').update(canonical(value)).digest('hex');
const source = (value, label) => {
    const s = obj(value, label);
    fields(s, ['uri', 'anchor', 'quote'], ['uri', 'anchor'], label);
    str(s.uri, `${label}.uri`, 4000);
    str(s.anchor, `${label}.anchor`, 2000);
    if ('quote' in s)
        str(s.quote, `${label}.quote`, 20000);
};
function catalog(value, label) {
    const features = arr(value, label, 500);
    for (const [i, value] of features.entries()) {
        const f = obj(value, `${label}[${i}]`);
        fields(f, ['id', 'name', 'terms', 'modules', 'source_ref'], ['id', 'name', 'terms', 'modules', 'source_ref'], label);
        validId(f.id, 'feature.id');
        str(f.name, 'feature.name', 500);
        strings(f.terms, 'feature.terms');
        source(f.source_ref, 'feature.source_ref');
        const modules = arr(f.modules, 'feature.modules', 500);
        for (const value of modules) {
            const m = obj(value, 'module');
            fields(m, ['id', 'name', 'terms', 'entities', 'source_ref'], ['id', 'name', 'terms', 'entities', 'source_ref'], 'module');
            validId(m.id, 'module.id');
            str(m.name, 'module.name', 500);
            strings(m.terms, 'module.terms');
            strings(m.entities, 'module.entities');
            source(m.source_ref, 'module.source_ref');
        }
        unique(modules.map(m => m.id.toLowerCase()), 'module IDs within a Feature');
    }
    unique(features.map(f => f.id.toLowerCase()), 'Feature IDs');
    return features;
}
function requirement(value) {
    const r = obj(value, 'requirement');
    fields(r, ['id', 'feature_id', 'module_id', 'statement', 'acceptance', 'authority', 'source_ref', 'concept_groups', 'min_groups'], ['id', 'feature_id', 'module_id', 'statement', 'acceptance', 'authority', 'source_ref', 'concept_groups', 'min_groups'], 'requirement');
    validId(r.id, 'requirement.id');
    validId(r.feature_id, 'requirement.feature_id');
    validId(r.module_id, 'requirement.module_id');
    str(r.statement, 'requirement.statement');
    source(r.source_ref, 'requirement.source_ref');
    const a = obj(r.authority, 'requirement.authority');
    fields(a, ['kind', 'source_ref'], ['kind', 'source_ref'], 'authority');
    member(a.kind, ['user_confirmed', 'approved_document'], 'authority.kind');
    source(a.source_ref, 'authority.source_ref');
    const acceptance = arr(r.acceptance, 'requirement.acceptance', 100);
    if (!acceptance.length)
        fail('MISSING_VERIFICATION_CONTRACT', 'Every requirement needs at least one acceptance criterion.');
    for (const value of acceptance) {
        const c = obj(value, 'criterion');
        fields(c, ['id', 'precondition', 'action', 'expected', 'method', 'source_ref'], ['id', 'precondition', 'action', 'expected', 'method', 'source_ref'], 'criterion');
        validId(c.id, 'criterion.id');
        str(c.precondition, 'criterion.precondition');
        str(c.action, 'criterion.action');
        str(c.expected, 'criterion.expected');
        member(c.method, ['automated', 'manual', 'inspection'], 'criterion.method');
        source(c.source_ref, 'criterion.source_ref');
    }
    unique(acceptance.map(c => c.id.toLowerCase()), 'criterion IDs');
    const groups = arr(r.concept_groups, 'requirement.concept_groups', 100);
    for (const group of groups)
        if (!strings(group, 'concept group', 100).length)
            fail('INVALID_DATA', 'Concept groups must not be empty.');
    if (!Number.isSafeInteger(r.min_groups) || r.min_groups < 1 || r.min_groups > groups.length)
        fail('INVALID_DATA', 'min_groups must be between 1 and the number of concept groups.');
    return r;
}
function state(value, eventAt) {
    const s = obj(value, 'state');
    fields(s, ['id', 'feature_id', 'module_id', 'requirement_id', 'fact', 'source_ref', 'observed_at', 'valid_until', 'verification_status', 'verification', 'conflicts_with'], ['id', 'feature_id', 'module_id', 'requirement_id', 'fact', 'source_ref', 'observed_at', 'verification_status', 'verification'], 'state');
    validId(s.id, 'state.id');
    validId(s.feature_id, 'state.feature_id');
    validId(s.module_id, 'state.module_id');
    if (s.requirement_id !== null)
        validId(s.requirement_id, 'state.requirement_id');
    str(s.fact, 'state.fact');
    source(s.source_ref, 'state.source_ref');
    const observed = date(s.observed_at, 'state.observed_at');
    if (observed > eventAt)
        fail('FUTURE_OBSERVATION', 'State cannot be observed after its recording event.');
    if ('valid_until' in s && date(s.valid_until, 'state.valid_until') <= observed)
        fail('INVALID_DATE', 'valid_until must be later than observed_at.');
    member(s.verification_status, ['user_tested', 'code_verified', 'implemented_unverified', 'needs_recheck', 'unknown'], 'state.verification_status');
    const verification = arr(s.verification, 'state.verification', 100);
    for (const value of verification) {
        const v = obj(value, 'verification');
        fields(v, ['criterion_id', 'outcome', 'source_ref', 'observed_at'], ['criterion_id', 'outcome', 'source_ref', 'observed_at'], 'verification');
        validId(v.criterion_id, 'verification.criterion_id');
        member(v.outcome, ['passed', 'failed', 'not_run', 'blocked'], 'verification.outcome');
        source(v.source_ref, 'verification.source_ref');
        if (date(v.observed_at, 'verification.observed_at') > observed)
            fail('FUTURE_OBSERVATION', 'Verification cannot be observed after the enclosing State.');
    }
    unique(verification.map(v => v.criterion_id.toLowerCase()), 'verification criterion IDs');
    if (s.requirement_id === null && verification.length)
        fail('INVALID_REFERENCE', 'Verification requires an explicit requirement version.');
    if (['implemented_unverified', 'needs_recheck', 'unknown'].includes(s.verification_status) && verification.some(v => v.outcome === 'passed'))
        fail('INVALID_VERIFICATION', 'Unverified or recheck State cannot declare a passed criterion.');
    if ('conflicts_with' in s)
        ids(s.conflicts_with, 'state.conflicts_with');
    return s;
}
function decision(value) {
    const d = obj(value, 'decision');
    fields(d, ['id', 'feature_id', 'module_id', 'requirement_ids', 'lifecycle', 'recorded_status', 'summary', 'body', 'source_ref'], ['id', 'feature_id', 'module_id', 'requirement_ids', 'lifecycle', 'recorded_status', 'summary', 'body', 'source_ref'], 'decision');
    validId(d.id, 'decision.id');
    validId(d.feature_id, 'decision.feature_id');
    validId(d.module_id, 'decision.module_id');
    ids(d.requirement_ids, 'decision.requirement_ids');
    member(d.lifecycle, ['active', 'superseded', 'rejected'], 'decision.lifecycle');
    str(d.recorded_status, 'decision.recorded_status', 1000);
    str(d.summary, 'decision.summary', 4000);
    str(d.body, 'decision.body', 100000);
    source(d.source_ref, 'decision.source_ref');
    return d;
}
function pointer(value) {
    const p = obj(value, 'pointer');
    fields(p, ['id', 'feature_id', 'module_id', 'requirement_ids', 'path', 'symbol', 'source_ref'], ['id', 'feature_id', 'module_id', 'requirement_ids', 'path', 'symbol', 'source_ref'], 'pointer');
    validId(p.id, 'pointer.id');
    validId(p.feature_id, 'pointer.feature_id');
    validId(p.module_id, 'pointer.module_id');
    ids(p.requirement_ids, 'pointer.requirement_ids');
    str(p.path, 'pointer.path', 4000);
    str(p.symbol, 'pointer.symbol', 1000);
    source(p.source_ref, 'pointer.source_ref');
    if (path.isAbsolute(p.path) || p.path.split(/[\\/]/).some(v => v === '..') || /[:\x00-\x1f]/.test(p.path))
        fail('UNSAFE_PATH', 'CodePointer path must be relative to its project workspace without traversal.');
    return p;
}
function compile(value) {
    const raw = obj(value, 'stream');
    fields(raw, ['schema_version', 'project_id', 'events'], ['schema_version', 'project_id', 'events'], 'stream');
    if (raw.schema_version !== '0.1')
        fail('INVALID_SCHEMA', 'Stream schema_version must be 0.1.');
    const projectId = validId(raw.project_id, 'stream.project_id');
    const events = arr(raw.events, 'stream.events', 50000);
    const eventIds = new Set();
    const recordCaseIds = new Map();
    const records = new Map();
    const recordTypes = new Map();
    const currentReq = new Set();
    const currentState = new Set();
    const history = new Map();
    let features = [];
    let scopes = new Set();
    let hasCatalog = false;
    let lastAt = -Infinity;
    const scoped = (r) => {
        if (!scopes.has(moduleKey(r.feature_id, r.module_id)))
            fail('INVALID_SCOPE', `Unknown scope ${r.feature_id}/${r.module_id}.`);
    };
    const sameScope = (a, b) => a.feature_id === b.feature_id && a.module_id === b.module_id;
    const ref = (id, r, active = true) => {
        const target = records.get(id);
        if (!target || recordTypes.get(id) !== 'requirement' || !sameScope(r, target) || (active && !currentReq.has(id)))
            fail('INVALID_REFERENCE', `Requirement ${id} is missing, inactive, or outside this scope.`);
        return target;
    };
    for (const [index, value] of events.entries()) {
        const e = obj(value, `events[${index}]`);
        const eventId = validId(e.id, 'event.id');
        if (eventIds.has(eventId.toLowerCase()))
            fail('DUPLICATE_EVENT', `Duplicate event ID ${eventId}.`);
        eventIds.add(eventId.toLowerCase());
        source(e.source_ref, 'event.source_ref');
        const at = date(e.at, 'event.at');
        if (at < lastAt)
            fail('EVENT_ORDER', 'Event timestamps must not decrease.');
        lastAt = at;
        if (e.type === 'define_catalog') {
            fields(e, ['id', 'at', 'source_ref', 'type', 'features'], ['id', 'at', 'source_ref', 'type', 'features'], 'event');
            const next = catalog(e.features, 'event.features');
            const nextScopes = new Set(next.flatMap(f => f.modules.map(m => moduleKey(f.id, m.id))));
            if (features.some(f => !next.some(n => n.id === f.id)) || [...scopes].some(s => !nextScopes.has(s)))
                fail('CATALOG_REMOVAL', 'Catalog updates cannot remove existing Feature or Module IDs.');
            features = next;
            scopes = nextScopes;
            hasCatalog = true;
            continue;
        }
        if (!hasCatalog)
            fail('MISSING_CATALOG', 'The stream must define its catalog before recording facts.');
        let record;
        let type;
        switch (e.type) {
            case 'record_requirement':
            case 'replace_requirement': {
                const required = ['id', 'at', 'source_ref', 'type', 'requirement', ...(e.type === 'replace_requirement' ? ['replaces'] : [])];
                fields(e, required, required, 'event');
                record = requirement(e.requirement);
                scoped(record);
                type = 'requirement';
                if (e.type === 'replace_requirement') {
                    const replaces = validId(e.replaces, 'event.replaces');
                    ref(replaces, record);
                    if (replaces === record.id)
                        fail('DUPLICATE_ID', 'Replacement must use a new requirement ID.');
                    currentReq.delete(replaces);
                    const versions = history.get(replaces);
                    versions[versions.length - 1].lifecycle = 'superseded';
                    versions[versions.length - 1].replaced_by = record.id;
                }
                currentReq.add(record.id);
                break;
            }
            case 'record_state': {
                fields(e, ['id', 'at', 'source_ref', 'type', 'state', 'replaces'], ['id', 'at', 'source_ref', 'type', 'state'], 'event');
                record = state(e.state, at);
                scoped(record);
                type = 'state';
                if (record.requirement_id !== null) {
                    const cr = ref(record.requirement_id, record);
                    for (const v of record.verification)
                        if (!cr.acceptance.some(c => c.id === v.criterion_id))
                            fail('INVALID_REFERENCE', `Unknown criterion ${v.criterion_id} for ${cr.id}.`);
                    const requirementAt = date(history.get(cr.id)[0].at, 'requirement.at');
                    if (date(record.observed_at, 'state.observed_at') < requirementAt || record.verification.some(v => date(v.observed_at, 'verification.observed_at') < requirementAt))
                        fail('STALE_VERIFICATION', 'State and verification observations cannot predate their requirement version.');
                }
                for (const id of record.conflicts_with ?? []) {
                    const previous = records.get(id);
                    if (!previous || recordTypes.get(id) !== 'state' || !sameScope(record, previous) || !currentState.has(id))
                        fail('INVALID_REFERENCE', `State conflict ${id} is missing, inactive, or outside this scope.`);
                }
                if ('replaces' in e) {
                    const id = validId(e.replaces, 'event.replaces');
                    const previous = records.get(id);
                    if (!previous || recordTypes.get(id) !== 'state' || !sameScope(record, previous) || !currentState.has(id))
                        fail('INVALID_REFERENCE', 'State replacement must point to a current State in the same scope.');
                    if (id === record.id)
                        fail('DUPLICATE_ID', 'Replacement must use a new State ID.');
                    if (date(record.observed_at, 'state.observed_at') < date(previous.observed_at, 'previous.observed_at'))
                        fail('STALE_STATE', 'A replacement State cannot carry an older observation.');
                    currentState.delete(id);
                    const versions = history.get(id);
                    versions[versions.length - 1].lifecycle = 'superseded';
                    versions[versions.length - 1].replaced_by = record.id;
                }
                currentState.add(record.id);
                break;
            }
            case 'record_decision': {
                fields(e, ['id', 'at', 'source_ref', 'type', 'decision'], ['id', 'at', 'source_ref', 'type', 'decision'], 'event');
                record = decision(e.decision);
                scoped(record);
                type = 'decision';
                for (const id of record.requirement_ids)
                    ref(id, record, record.lifecycle === 'active');
                const previous = records.get(record.id);
                if (previous) {
                    if (recordTypes.get(record.id) !== 'decision')
                        fail('DUPLICATE_ID', `Record ID ${record.id} already belongs to another type.`);
                    const d = previous;
                    if (d.lifecycle !== 'active' || record.lifecycle === 'active' || !sameScope(record, d) || canonical(record.requirement_ids) !== canonical(d.requirement_ids) || record.summary !== d.summary || record.body !== d.body)
                        fail('INVALID_TRANSITION', 'Decision versions may only transition active to superseded/rejected while retaining scope, requirements, summary and body.');
                }
                break;
            }
            case 'record_code_pointer': {
                fields(e, ['id', 'at', 'source_ref', 'type', 'pointer'], ['id', 'at', 'source_ref', 'type', 'pointer'], 'event');
                record = pointer(e.pointer);
                scoped(record);
                type = 'code_pointer';
                for (const id of record.requirement_ids)
                    ref(id, record);
                break;
            }
            default: fail('INVALID_EVENT', `Unsupported event type ${String(e.type)}.`);
        }
        const caseId = recordCaseIds.get(record.id.toLowerCase());
        if (caseId && caseId !== record.id)
            fail('DUPLICATE_ID', `Record IDs may not differ only in case: ${caseId}, ${record.id}.`);
        if (records.has(record.id) && type !== 'decision')
            fail('DUPLICATE_ID', `Duplicate record ID ${record.id}.`);
        recordCaseIds.set(record.id.toLowerCase(), record.id);
        records.set(record.id, record);
        recordTypes.set(record.id, type);
        const versions = history.get(record.id) ?? [];
        versions.push({ event_id: eventId, at: e.at, type, lifecycle: type === 'decision' ? record.lifecycle : 'active', source_ref: record.source_ref, record });
        history.set(record.id, versions);
    }
    if (!hasCatalog)
        fail('MISSING_CATALOG', 'The stream must contain a catalog.');
    const modules = Object.create(null);
    for (const f of features)
        for (const m of f.modules)
            modules[moduleKey(f.id, m.id)] = { feature_id: f.id, module_id: m.id, requirements: [], states: [], decision_refs: [], code_pointers: [], history_refs: [] };
    for (const [id, record] of records) {
        const m = modules[moduleKey(record.feature_id, record.module_id)];
        const type = recordTypes.get(id);
        const versions = history.get(id);
        const latest = versions[versions.length - 1];
        let active = true;
        if (type === 'requirement') {
            active = currentReq.has(id);
            if (active)
                m.requirements.push(record);
        }
        else if (type === 'state') {
            const s = record;
            active = currentState.has(id) && (s.requirement_id === null || currentReq.has(s.requirement_id));
            if (active)
                m.states.push(s);
        }
        else if (type === 'decision') {
            const d = record;
            active = d.lifecycle === 'active' && d.requirement_ids.every(r => currentReq.has(r));
            if (active) {
                const { body: _body, ...reference } = d;
                m.decision_refs.push(reference);
            }
        }
        else {
            const p = record;
            active = p.requirement_ids.every(r => currentReq.has(r));
            if (active)
                m.code_pointers.push(p);
        }
        if (!active) {
            if (latest.lifecycle === 'active')
                latest.lifecycle = 'outdated_requirement';
            m.history_refs.push({ id, type, lifecycle: latest.lifecycle, source_ref: record.source_ref, ...(latest.replaced_by ? { replaced_by: latest.replaced_by } : {}) });
        }
    }
    const manifest = { schema_version: '0.1', project_id: projectId, features, active_requirements: [...currentReq].map(id => { const r = records.get(id); return { id, feature_id: r.feature_id, module_id: r.module_id }; }) };
    return { stream: raw, compiled: { manifest, modules }, history };
}
export function compileStream(stream) { return compile(stream).compiled; }
function safePath(target) {
    const absolute = path.resolve(target);
    let cursor = path.parse(absolute).root;
    for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        try {
            if (fs.lstatSync(cursor).isSymbolicLink())
                fail('UNSAFE_PATH', `Symbolic links and junctions are not allowed in storage paths: ${cursor}`);
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
    }
    return absolute;
}
function within(a, b) {
    const relative = path.relative(a, b);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function readJSON(target) {
    safePath(target);
    try {
        const stat = fs.statSync(target);
        if (!stat.isFile() || stat.size > FILE_BYTES)
            fail('CORRUPT_STORE', `Invalid file or stored JSON exceeds ${FILE_BYTES} bytes: ${target}`);
        return JSON.parse(fs.readFileSync(target, 'utf8'));
    }
    catch (error) {
        if (error instanceof RelayError)
            throw error;
        fail('CORRUPT_STORE', `Cannot read valid JSON from ${target}: ${error.message}`);
    }
}
function flushDir(target) {
    let fd;
    try {
        fd = fs.openSync(target, 'r');
        fs.fsyncSync(fd);
    }
    catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EINVAL', 'EISDIR', 'ENOTSUP'].includes(error.code ?? ''))
            throw error;
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
function writeFile(target, contents) {
    safePath(target);
    const fd = fs.openSync(target, 'wx');
    try {
        fs.writeFileSync(fd, contents, 'utf8');
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
}
function writeJSON(target, value) {
    const contents = `${canonical(value)}\n`;
    if (Buffer.byteLength(contents, 'utf8') > FILE_BYTES)
        fail('STORAGE_TOO_LARGE', `Stored JSON exceeds ${FILE_BYTES} bytes including envelope and newline; CURRENT was not switched.`);
    writeFile(target, contents);
}
const envelope = (value) => ({ checksum: hash(value), payload: value });
function readEnvelope(target) {
    const value = obj(readJSON(target), 'snapshot envelope');
    if (typeof value.checksum !== 'string' || !('payload' in value) || hash(value.payload) !== value.checksum)
        fail('CORRUPT_STORE', `Snapshot checksum mismatch: ${target}`);
    return value.payload;
}
export class Store {
    root;
    /** Programmatic fault injection only; never supplied through the CLI or persisted input. */
    beforeCommit;
    constructor(root) { str(root, 'store root', 4000); this.root = safePath(root); }
    projectDir(id) { return safePath(path.join(this.root, 'projects', validId(id, 'project ID'))); }
    project(id) {
        const target = path.join(this.projectDir(id), 'binding.json');
        if (!fs.existsSync(target))
            fail('PROJECT_NOT_FOUND', `Project ${id} is not registered.`);
        const p = obj(readJSON(target), 'project binding');
        if (p.id !== id || typeof p.workspace !== 'string' || !path.isAbsolute(p.workspace))
            fail('CORRUPT_STORE', 'Invalid project binding.');
        safePath(p.workspace);
        if (within(p.workspace, this.root) || within(this.root, p.workspace))
            fail('CORRUPT_STORE', 'Stored project workspace overlaps Memory storage.');
        return { id, workspace: p.workspace };
    }
    current(id) {
        const target = path.join(this.projectDir(id), 'CURRENT');
        safePath(target);
        if (!fs.existsSync(target))
            return null;
        if (fs.statSync(target).size > 100)
            fail('CORRUPT_STORE', 'Invalid CURRENT pointer.');
        const revision = fs.readFileSync(target, 'utf8').trim();
        if (!REVISION.test(revision))
            fail('CORRUPT_STORE', 'Invalid CURRENT revision.');
        return revision;
    }
    register(id, workspace) {
        const dir = this.projectDir(id);
        str(workspace, 'workspace', 4000);
        const location = safePath(workspace);
        if (!fs.existsSync(location) || !fs.statSync(location).isDirectory())
            fail('INVALID_WORKSPACE', 'Project workspace must be an existing directory.');
        if (within(location, this.root) || within(this.root, location))
            fail('STORE_OVERLAPS_WORKSPACE', 'Memory storage and the registered project workspace must be separate directories.');
        fs.mkdirSync(safePath(this.root), { recursive: true });
        const token = randomUUID();
        const lock = path.join(this.root, 'registry.lock');
        try {
            writeJSON(lock, { token, pid: process.pid, created_at: new Date().toISOString() });
        }
        catch (error) {
            if (error.code === 'EEXIST')
                fail('REGISTRY_LOCKED', 'Project registry is locked by another operation. Existing locks are never stolen.');
            throw error;
        }
        const temporary = path.join(dir, `.binding-${token}.json`);
        try {
            const registered = this.list();
            const existing = registered.find(p => p.workspace.toLowerCase() === location.toLowerCase());
            if (existing && existing.id !== id)
                fail('PROJECT_ALREADY_BOUND', `Workspace is already bound to ${existing.id}.`);
            if (registered.some(p => p.id !== id && p.id.toLowerCase() === id.toLowerCase()))
                fail('PROJECT_ALREADY_BOUND', 'Project identifiers may not differ only in case.');
            if (fs.existsSync(path.join(dir, 'binding.json'))) {
                const p = this.project(id);
                if (p.workspace.toLowerCase() !== location.toLowerCase())
                    fail('PROJECT_ALREADY_BOUND', `Project ${id} is already bound to another workspace.`);
                return p;
            }
            fs.mkdirSync(dir, { recursive: true });
            const project = { id, workspace: location };
            writeJSON(temporary, project);
            fs.renameSync(temporary, path.join(dir, 'binding.json'));
            flushDir(dir);
            flushDir(path.dirname(dir));
            return project;
        }
        finally {
            if (fs.existsSync(temporary))
                fs.unlinkSync(safePath(temporary));
            if (fs.existsSync(lock) && readJSON(lock).token === token)
                fs.unlinkSync(lock);
        }
    }
    list() {
        const dir = safePath(path.join(this.root, 'projects'));
        if (!fs.existsSync(dir))
            return [];
        return fs.readdirSync(dir, { withFileTypes: true }).filter(d => { if (d.isSymbolicLink())
            fail('UNSAFE_PATH', 'Symbolic project directory is not allowed.'); return d.isDirectory() && fs.existsSync(safePath(path.join(dir, d.name, 'binding.json'))); }).map(d => this.project(d.name)).sort((a, b) => a.id.localeCompare(b.id, 'en'));
    }
    resolveProject(id, workspace) {
        if (id) {
            const project = this.project(id);
            if (workspace && !within(project.workspace, safePath(workspace)))
                fail('PROJECT_MISMATCH', 'Requested workspace is outside the explicit project binding.');
            return project;
        }
        if (workspace) {
            const location = safePath(workspace);
            const matches = this.list().filter(p => within(p.workspace, location));
            if (matches.length === 1)
                return matches[0];
            if (matches.length > 1)
                fail('AMBIGUOUS_PROJECT', 'Workspace matches multiple registered projects; provide an explicit ID.');
            fail('PROJECT_NOT_FOUND', 'No registered project matches this workspace.');
        }
        fail('PROJECT_REQUIRED', 'Provide an explicit project ID or a bound workspace.');
    }
    snapshot(projectId) {
        const project = this.project(projectId);
        const dir = this.projectDir(projectId);
        const reads = [path.join(dir, 'binding.json'), path.join(dir, 'CURRENT')];
        const revision = this.current(projectId);
        let manifest = null;
        if (revision) {
            const target = path.join(dir, 'revisions', revision, 'manifest.json');
            reads.push(target);
            manifest = readEnvelope(target);
            if (manifest.schema_version !== '0.1')
                fail('UNSUPPORTED_SCHEMA', 'Unsupported Memory schema; use a compatible CLI or a reviewed migration. No files were modified.');
            if (manifest.project_id !== projectId)
                fail('CORRUPT_STORE', 'Manifest project mismatch.');
        }
        let selected;
        let cached;
        const readModule = (featureId, moduleId) => {
            validId(featureId, 'feature ID');
            validId(moduleId, 'module ID');
            const key = moduleKey(featureId, moduleId);
            if (!revision || !manifest?.features.some(f => f.id === featureId && f.modules.some(m => m.id === moduleId)))
                fail('INVALID_SCOPE', 'Requested Module does not exist in this snapshot.');
            if (selected && selected !== key)
                fail('MODULE_READ_LIMIT', 'A Context snapshot may expand at most one Module.');
            if (cached)
                return cached;
            const target = path.join(dir, 'revisions', revision, 'modules', featureId, `${moduleId}.json`);
            reads.push(target);
            cached = readEnvelope(target);
            if (cached.feature_id !== featureId || cached.module_id !== moduleId)
                fail('CORRUPT_STORE', 'Module scope mismatch.');
            selected = key;
            return cached;
        };
        return { project, revision, manifest, reads, readModule };
    }
    exportStream(projectId) {
        this.project(projectId);
        const revision = this.current(projectId);
        if (!revision)
            return { revision: null, stream: null };
        const stream = readJSON(path.join(this.projectDir(projectId), 'revisions', revision, 'events.json'));
        if (stream.schema_version !== '0.1')
            fail('UNSUPPORTED_SCHEMA', 'Unsupported event schema; use a compatible CLI or a reviewed migration. No files were modified.');
        if (hash(stream) !== revision || stream.project_id !== projectId)
            fail('CORRUPT_STORE', 'Canonical event stream checksum/project mismatch.');
        return { revision, stream };
    }
    write(projectId, request) {
        return this.commit(projectId, request, false);
    }
    append(projectId, request) {
        if (Buffer.byteLength(canonical(request), 'utf8') > REQUEST_BYTES)
            fail('REQUEST_TOO_LARGE', `Append request exceeds ${REQUEST_BYTES} bytes; split the new event batch.`);
        return this.commit(projectId, request, true);
    }
    commit(projectId, request, incremental) {
        this.snapshot(projectId); // Compatibility preflight is read-only; unsupported stores never acquire a writer lock.
        this.project(projectId);
        const input = obj(request, incremental ? 'append request' : 'write request');
        const allowed = incremental ? ['request_id', 'base_revision', 'authorization', 'events'] : ['base_revision', 'authorization', 'stream'];
        fields(input, allowed, allowed, 'request');
        if (incremental) {
            validId(input.request_id, 'request_id');
            if (!arr(input.events, 'events', 50000).length)
                fail('INVALID_DATA', 'Append needs at least one new event.');
        }
        if (input.base_revision !== null && (typeof input.base_revision !== 'string' || !REVISION.test(input.base_revision)))
            fail('INVALID_REVISION', 'base_revision must be null or a revision SHA-256.');
        const auth = obj(input.authorization, 'authorization');
        fields(auth, ['action', 'project_id', 'user_text', 'source_ref'], ['action', 'project_id', 'user_text', 'source_ref'], 'authorization');
        if (auth.action !== 'write_memory' || auth.project_id !== projectId)
            fail('INVALID_AUTHORIZATION', 'Authorization must explicitly bind write_memory to this project.');
        str(auth.user_text, 'authorization.user_text');
        source(auth.source_ref, 'authorization.source_ref');
        if (auth.source_ref.quote !== auth.user_text)
            fail('INVALID_AUTHORIZATION', 'authorization.source_ref.quote must exactly equal the current user authorization text.');
        const dir = this.projectDir(projectId);
        const lock = path.join(dir, 'writer.lock');
        const token = randomUUID();
        try {
            writeJSON(lock, { token, pid: process.pid, created_at: new Date().toISOString() });
        }
        catch (error) {
            if (error.code === 'EEXIST')
                fail('WRITE_LOCKED', 'A writer lock exists. Confirm that its process has stopped before manually recovering it; locks are never stolen automatically.');
            throw error;
        }
        let staging;
        let pointerTemp;
        try {
            this.snapshot(projectId); // Recheck after acquiring the lock, before publishing anything.
            const current = this.exportStream(projectId);
            const requestDigest = incremental ? hash(input) : undefined;
            // Audit is prepared before CURRENT; verify its event prefix is actually committed.
            if (incremental) {
                const audits = safePath(path.join(dir, 'audits'));
                if (fs.existsSync(audits))
                    for (const name of fs.readdirSync(audits).sort()) {
                        const receipt = obj(readJSON(path.join(audits, name)), 'audit');
                        if (receipt.request_id !== input.request_id)
                            continue;
                        if (receipt.request_digest !== requestDigest)
                            fail('REQUEST_ID_REUSED', 'request_id already binds a different request, including its base revision and authorization.');
                        if (typeof receipt.revision !== 'string' || !REVISION.test(receipt.revision))
                            fail('CORRUPT_STORE', 'Invalid append receipt revision.');
                        const submitted = readJSON(path.join(dir, 'revisions', receipt.revision, 'events.json'));
                        if (hash(submitted) !== receipt.revision)
                            fail('CORRUPT_STORE', 'Append receipt stream checksum mismatch.');
                        if (current.stream && submitted.events.length <= current.stream.events.length && submitted.events.every((e, i) => canonical(e) === canonical(current.stream.events[i]))) {
                            return { revision: current.revision, committed_revision: receipt.revision, changed: false };
                        }
                    }
            }
            if (incremental && input.base_revision !== current.revision)
                this.revisionConflict(current.revision);
            const candidate = incremental ? { schema_version: '0.1', project_id: projectId, events: [...(current.stream?.events ?? []), ...input.events] } : input.stream;
            if (Buffer.byteLength(canonical(candidate), 'utf8') > STREAM_BYTES)
                fail('STREAM_TOO_LARGE', `Cumulative canonical event stream exceeds ${STREAM_BYTES} bytes; existing Memory was retained.`);
            const compiled = compile(candidate);
            if (compiled.stream.project_id !== projectId)
                fail('PROJECT_MISMATCH', 'Stream does not belong to the selected project.');
            if (compiled.stream.events.some(e => Date.parse(e.at) > Date.now()))
                fail('FUTURE_EVENT', 'An event cannot be recorded in the future.');
            const revision = hash(compiled.stream);
            if (current.revision === revision)
                return { revision, changed: false };
            if (input.base_revision !== current.revision)
                this.revisionConflict(current.revision);
            if (current.stream) {
                if (compiled.stream.events.length < current.stream.events.length || current.stream.events.some((event, i) => canonical(event) !== canonical(compiled.stream.events[i])))
                    fail('STREAM_NOT_APPEND_ONLY', 'The new stream must retain the canonical-content-equal committed event prefix; JSON whitespace and object key order may differ.');
            }
            const revisions = safePath(path.join(dir, 'revisions'));
            fs.mkdirSync(revisions, { recursive: true });
            staging = path.join(revisions, `.staging-${token}`);
            fs.mkdirSync(staging);
            writeJSON(path.join(staging, 'events.json'), compiled.stream);
            writeJSON(path.join(staging, 'manifest.json'), envelope(compiled.compiled.manifest));
            const modulesDir = path.join(staging, 'modules');
            fs.mkdirSync(modulesDir);
            for (const memory of Object.values(compiled.compiled.modules)) {
                const featureDir = path.join(modulesDir, memory.feature_id);
                fs.mkdirSync(featureDir, { recursive: true });
                writeJSON(path.join(featureDir, `${memory.module_id}.json`), envelope(memory));
                flushDir(featureDir);
            }
            flushDir(modulesDir);
            const historyDir = path.join(staging, 'history');
            fs.mkdirSync(historyDir);
            for (const [id, versions] of compiled.history)
                writeJSON(path.join(historyDir, `${id}.json`), envelope(versions));
            flushDir(historyDir);
            flushDir(staging);
            const finalDir = safePath(path.join(revisions, revision));
            if (fs.existsSync(finalDir)) {
                const existing = readJSON(path.join(finalDir, 'events.json'));
                if (hash(existing) !== revision || canonical(readEnvelope(path.join(finalDir, 'manifest.json'))) !== canonical(compiled.compiled.manifest))
                    fail('CORRUPT_STORE', 'An existing revision differs from its canonical stream or compiled manifest.');
                for (const memory of Object.values(compiled.compiled.modules))
                    if (canonical(readEnvelope(path.join(finalDir, 'modules', memory.feature_id, `${memory.module_id}.json`))) !== canonical(memory))
                        fail('CORRUPT_STORE', 'An existing revision has a different compiled Module.');
                for (const [id, versions] of compiled.history)
                    if (canonical(readEnvelope(path.join(finalDir, 'history', `${id}.json`))) !== canonical(versions))
                        fail('CORRUPT_STORE', 'An existing revision has different history entries.');
                fs.rmSync(safePath(staging), { recursive: true });
                staging = undefined;
            }
            else {
                fs.renameSync(staging, finalDir);
                staging = undefined;
            }
            flushDir(revisions);
            const auditsDir = safePath(path.join(dir, 'audits'));
            fs.mkdirSync(auditsDir, { recursive: true });
            writeJSON(path.join(auditsDir, `${token}.json`), { revision, base_revision: current.revision, authorization: input.authorization, recorded_at: new Date().toISOString(), ...(incremental ? { request_id: input.request_id, request_digest: requestDigest } : {}) });
            flushDir(auditsDir);
            pointerTemp = path.join(dir, `.CURRENT-${token}`);
            writeFile(pointerTemp, `${revision}\n`);
            this.beforeCommit?.();
            fs.renameSync(pointerTemp, path.join(dir, 'CURRENT'));
            pointerTemp = undefined;
            flushDir(dir);
            return { revision, changed: true };
        }
        finally {
            if (staging && fs.existsSync(staging))
                fs.rmSync(safePath(staging), { recursive: true });
            if (pointerTemp && fs.existsSync(pointerTemp))
                fs.unlinkSync(safePath(pointerTemp));
            if (fs.existsSync(lock) && readJSON(lock).token === token)
                fs.unlinkSync(lock);
        }
    }
    revisionConflict(revision) {
        throw new RelayError('STALE_REVISION', 'base_revision differs from CURRENT. Run inspect for the current revision and related current records, review changes, then prepare a new request ID and base revision. Use export --out FILE only for full-stream recovery.', { current_revision: revision, recovery: ['inspect --store DIR --project ID [--input FILE]', 'export --store DIR --project ID --out FILE'] });
    }
    inspect(projectId, request = {}) {
        const input = obj(request, 'inspect');
        fields(input, ['feature_id', 'module_id', 'ids', 'max_bytes'], [], 'inspect');
        if ((input.feature_id === undefined) !== (input.module_id === undefined))
            fail('INVALID_SCOPE', 'inspect needs both feature_id and module_id, or neither.');
        const requested = input.ids === undefined ? [] : ids(input.ids, 'inspect.ids', 3);
        if (requested.length && input.feature_id === undefined)
            fail('INVALID_SCOPE', 'Record inspection requires one explicit Module.');
        const budget = input.max_bytes ?? 16000;
        if (!Number.isSafeInteger(budget) || budget < 512 || budget > 65536)
            fail('INVALID_BUDGET', 'inspect max_bytes must be 512–65536.');
        const snapshot = this.snapshot(projectId);
        const records = [];
        const missing = [];
        if (input.feature_id !== undefined) {
            const memory = snapshot.readModule(validId(input.feature_id, 'feature_id'), validId(input.module_id, 'module_id'));
            const rows = [...memory.requirements, ...memory.states, ...memory.decision_refs, ...memory.code_pointers];
            for (const id of requested) {
                const item = rows.find(r => r.id === id);
                if (item)
                    records.push(item);
                else
                    missing.push(id);
            }
        }
        const result = { project: snapshot.project, revision: snapshot.revision, compatibility: { memory_schema: snapshot.manifest ? '0.1' : null, supported: ['0.1'], migration_required: false }, records, missing, reads: snapshot.reads };
        if (Buffer.byteLength(JSON.stringify(result), 'utf8') > budget)
            fail('BUDGET_TOO_SMALL', 'Current record inspection exceeds max_bytes; narrow IDs or increase budget. No history was read.');
        return result;
    }
    history(projectId, request) {
        this.snapshot(projectId); // Check the active format before interpreting any historical payload.
        this.project(projectId);
        const input = obj(request, 'history request');
        fields(input, ['raw_task', 'quote', 'ids', 'max_bytes'], ['raw_task', 'quote', 'ids'], 'history request');
        const raw = str(input.raw_task, 'history.raw_task');
        const quote = str(input.quote, 'history.quote');
        const requested = ids(input.ids, 'history.ids', 3);
        const named = (id) => new RegExp(`(?<![A-Za-z0-9_.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_.-])`).test(quote);
        if (!requested.length || !raw.includes(quote) || !requested.every(named) || !/(历史|原文|追溯|旧|记录|决策|history|historical|previous|decision|past)/i.test(quote))
            fail('HISTORY_NOT_AUTHORIZED', 'History needs an exact quote from the current user request that asks for history and names every requested ID (maximum 3).');
        const budget = input.max_bytes ?? 16000;
        if (!Number.isSafeInteger(budget) || budget < 512 || budget > 65536)
            fail('INVALID_BUDGET', 'History max_bytes must be an integer between 512 and 65536.');
        const revision = this.current(projectId);
        if (!revision)
            fail('NO_MEMORY', 'No committed Memory is available.');
        const records = requested.map(id => ({ id, versions: [], truncated: false, omitted_versions: 0 }));
        const result = { revision, records, bytes: 0, budget_bytes: budget };
        const fits = () => Buffer.byteLength(JSON.stringify(result), 'utf8') + 32 <= budget;
        for (const entry of records) {
            const id = entry.id;
            const target = path.join(this.projectDir(projectId), 'revisions', revision, 'history', `${id}.json`);
            safePath(target);
            if (!fs.existsSync(target)) {
                entry.missing = true;
                continue;
            }
            const versions = readEnvelope(target);
            for (let i = versions.length - 1; i >= 0; i--) {
                const version = structuredClone(versions[i]);
                entry.versions.unshift(version);
                if (!fits()) {
                    const original = canonical(version.record);
                    entry.truncated = true;
                    entry.omitted_versions = i;
                    const excerpt = { excerpt: '', truncated: true };
                    version.record = excerpt;
                    if (!fits()) {
                        entry.versions.shift();
                        entry.omitted_versions = i + 1;
                        break;
                    }
                    let low = 0;
                    let high = original.length;
                    while (low < high) {
                        const midpoint = Math.ceil((low + high) / 2);
                        excerpt.excerpt = original.slice(0, midpoint);
                        if (fits())
                            low = midpoint;
                        else
                            high = midpoint - 1;
                    }
                    excerpt.excerpt = original.slice(0, low);
                    break;
                }
            }
        }
        // Reserve bookkeeping before admitting records. Never return a payload above the exact UTF-8 budget.
        result.bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
        while (Buffer.byteLength(JSON.stringify(result), 'utf8') > budget) {
            const entry = [...records].reverse().find(r => r.versions.length);
            if (!entry)
                fail('BUDGET_TOO_SMALL', 'History metadata alone exceeds max_bytes.');
            entry.versions.shift();
            entry.truncated = true;
            entry.omitted_versions++;
            result.bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
        }
        for (let i = 0; i < 3; i++)
            result.bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
        return result;
    }
}
//# sourceMappingURL=store.js.map