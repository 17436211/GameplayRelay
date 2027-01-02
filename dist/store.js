import { candidateDigest } from "./candidate-digest.js";
import { policy } from "./maintenance.js";
import { historyCompatibility } from "./integrity.js";
import { diagnose, integrityBudget, spaceReport } from "./doctor.js";
import { handoff, compiledView, binding, checkGuard, preconditions } from "./handoff.js";
import { expandDelta, checkBoundaries, requireChangePlan } from "./prepare-delta.js";
import { draftError, outline, reviewDraft } from "./draft.js";
import { layered, previewPlan } from "./recovery-plan.js";
import { planSessionReview, prepareReviewChange, prepareReviewWithdrawal } from "./session-review.js";
import { discover as discoverMemory, candidate } from "./discovery.js";
import { resume as resumeMemory } from "./resume.js";
import { fileHash, route, primaryId, checkBaseline, nestedOwner } from "./code-baseline.js";
import { Continuity, atField, validateCodeReferences } from "./continuity.js";
import { Questions, questionSummary, relevantQuestion } from "./questions.js";
import { overviewIndex, queryOverview, queryCrStatuses, boundedPage } from "./overview.js";
import { CrStatuses, isCrStatusEvent, pinDefaultStatusTemplate, registrationStatusChanges } from "./cr-status.js";
import { canonical, hash } from "./data.js";
import { Lifecycle, routingDigest } from "./lifecycle.js";
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_VERSION, PRE_INCREMENTAL_PROJECTION, PRE_SQLITE_PROJECTION, PRE_STATUS_PROJECTION, PROJECTION_MIN_CLI_VERSION, PROJECTION_VERSION, READABLE_PROJECTIONS, SQLITE_CURRENT_SENTINEL, compareVersions, supportsContinuityCommands, supportsCrStatuses } from "./version.js";
import { SqliteProjectStore, DERIVED_INDEXES } from "./sqlite-store.js";
import { randomUUID } from 'node:crypto';
import { RelayError, moduleKey, fieldMismatch } from "./model.js";
import { REQUEST_BYTES, STREAM_BYTES, LEGACY_STREAM_BYTES, FULL_REQUEST_BYTES, FILE_BYTES, MAX_PREPARE_CHANGES } from "./limits.js";
export { PROJECTION_VERSION } from "./version.js";
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const REVISION = /^[a-f0-9]{64}$/;
const LIFECYCLE_PROJECTIONS = ['memory-0.3.0', 'memory-0.3.1', 'memory-0.4.0', PRE_STATUS_PROJECTION, PRE_SQLITE_PROJECTION, PRE_INCREMENTAL_PROJECTION, PROJECTION_VERSION];
function fail(code, message) { throw new RelayError(code, message); }
// Keep the event slot until prepare has excluded the historical prefix and
// any guard. Delta expansion and draft selection then restore the caller's slot.
function eventError(index, field, code, message) {
    const path = `events[${index}].${field}`;
    throw new RelayError(code, path + ': ' + message, { field: path });
}
function duplicateRecord(index, type, message) {
    eventError(index, type === 'code_pointer' ? 'pointer.id' : type + '.id', 'DUPLICATE_ID', message);
}
const validId = (value, label) => {
    if (typeof value !== 'string' || !ID.test(value) || value.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value))
        fail('INVALID_ID', `${label} must be a portable safe identifier (1–80 ASCII letters, digits, _, -, .).`);
    return value;
};
const obj = (value, label) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new RelayError('INVALID_DATA', `${label} must be an object.`, { field: label, ...(value === undefined ? { missing: [label] } : {}) });
    return value;
};
const fields = (value, allowed, required, label) => {
    if (Object.keys(value).every(k => allowed.includes(k)) && required.every(k => Object.hasOwn(value, k)))
        return;
    const issue = fieldMismatch(value, required, allowed, label + '.');
    // Preserve legacy first-error ordering while reporting both lists.
    const field = issue.unknown.length ? label + '.' + issue.unknown[0] : issue.field;
    throw new RelayError('INVALID_DATA', field + (issue.unknown.length ? ' is not supported.' : ' is required.'), { ...issue, field });
};
const str = (value, label, max = 20000) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
        throw new RelayError('INVALID_DATA', `${label} must be nonempty text (maximum ${max} characters).`, label.startsWith('authorization.') ? { field: label } : undefined);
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
        throw new RelayError('INVALID_DATA', `${label} must be one of: ${values.join(', ')}.`, { field: label, allowed: values });
};
export { canonical } from "./data.js";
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
function requirement(value, modern = false, eventAt = Infinity) {
    const r = obj(value, 'requirement');
    fields(r, ['id', 'feature_id', 'module_id', 'statement', 'acceptance', 'authority', 'source_ref', 'concept_groups', 'min_groups', ...(modern ? ['effective_at', 'effective_source_ref'] : [])], ['id', 'feature_id', 'module_id', 'statement', 'acceptance', 'authority', 'source_ref', 'concept_groups', 'min_groups'], 'requirement');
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
    if (modern) {
        if (!('effective_at' in r))
            fail('INVALID_DATE', 'New requirements need effective_at (UTC or null when unknown).');
        if (r.effective_at !== null) {
            if (date(r.effective_at, 'effective_at') > eventAt)
                fail('FUTURE_OBSERVATION', 'Requirement cannot take effect after recording.');
            source(r.effective_source_ref, 'effective_source_ref');
        }
        else if ('effective_source_ref' in r)
            fail('INVALID_DATA', 'Unknown effective_at must not claim a date source.');
    }
    return r;
}
function state(value, eventAt, modern = false) {
    const s = obj(value, 'state');
    if ('summary' in s && !('fact' in s))
        fail('INVALID_DATA', 'state.summary is not supported in raw events; use state.fact (resume folds identical fact into envelope summary, and prepare normalizes state.summary to state.fact).');
    fields(s, ['id', 'feature_id', 'module_id', 'requirement_id', 'fact', 'source_ref', 'observed_at', 'valid_until', 'verification_status', 'verification', 'conflicts_with'], ['id', 'feature_id', 'module_id', 'requirement_id', 'fact', 'source_ref', 'observed_at', 'verification_status', 'verification'], 'state');
    validId(s.id, 'state.id');
    validId(s.feature_id, 'state.feature_id');
    validId(s.module_id, 'state.module_id');
    if (s.requirement_id !== null)
        validId(s.requirement_id, 'state.requirement_id');
    atField('state.fact', () => str(s.fact, 'state.fact'));
    source(s.source_ref, 'state.source_ref');
    const observed = modern && s.observed_at === null ? null : date(s.observed_at, 'state.observed_at');
    if (observed !== null && observed > eventAt)
        fail('FUTURE_OBSERVATION', 'State cannot be observed after its recording event.');
    if ('valid_until' in s && (observed === null || date(s.valid_until, 'state.valid_until') <= observed))
        fail('INVALID_DATE', 'valid_until must be later than observed_at.');
    member(s.verification_status, ['user_tested', 'code_verified', 'implemented_unverified', 'needs_recheck', 'unknown'], 'state.verification_status');
    const verification = atField('state.verification', () => arr(s.verification, 'state.verification', 100));
    for (const [i, entry] of verification.entries()) {
        const slot = 'state.verification[' + i + ']';
        const v = obj(entry, slot);
        fields(v, ['criterion_id', 'outcome', 'source_ref', 'observed_at'], ['criterion_id', 'outcome', 'source_ref', 'observed_at'], slot);
        atField(slot + '.criterion_id', () => validId(v.criterion_id, 'verification.criterion_id'));
        member(v.outcome, ['passed', 'failed', 'not_run', 'blocked'], slot + '.outcome');
        source(v.source_ref, slot + '.source_ref');
        const verified = modern && v.observed_at === null ? null : atField(slot + '.observed_at', () => date(v.observed_at, 'verification.observed_at'));
        if (verified !== null && (verified > eventAt || (observed !== null && verified > observed)))
            fail('FUTURE_OBSERVATION', 'Verification cannot be observed after the enclosing State.');
    }
    unique(verification.map(v => v.criterion_id.toLowerCase()), 'verification criterion IDs');
    if (s.requirement_id === null && verification.length)
        throw new RelayError('INVALID_REFERENCE', 'Verification requires an explicit requirement version.', { field: 'state.requirement_id' });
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
function unlockFailure(error) {
    const details = error instanceof RelayError ? error.details : undefined;
    return { lock: String(details?.lock ?? 'unknown'), code: String(details?.code ?? 'unknown') };
}
function committedUnlock(details) {
    return new RelayError('COMMITTED_UNLOCK_FAILED', 'Write committed but lock release failed. Preserve the original receipt.', { ...details, phase: 'unlock', retry: 'stop' });
}
function compile(value, ownedPrefix = 0) {
    const raw = obj(value, 'stream');
    fields(raw, ['schema_version', 'project_id', 'events', 'projection_version'], ['schema_version', 'project_id', 'events'], 'stream');
    if (!['0.1', '0.2', '0.3'].includes(raw.schema_version))
        fail('INVALID_SCHEMA', 'Stream schema_version must be 0.1, 0.2 or 0.3.');
    const lifecycleStream = raw.schema_version === '0.3';
    const projection = raw.projection_version;
    const hasCrStatuses = lifecycleStream && supportsCrStatuses(projection);
    const continuityStream = lifecycleStream && (projection === 'memory-0.4.0' || supportsContinuityCommands(projection));
    const questionStream = continuityStream || (lifecycleStream && projection === 'memory-0.3.1');
    const modernStream = raw.schema_version !== '0.1';
    if (lifecycleStream !== LIFECYCLE_PROJECTIONS.includes(projection))
        fail('INVALID_SCHEMA', 'Memory 0.3 requires a supported lifecycle projection.');
    if (modernStream && !READABLE_PROJECTIONS.includes(raw.projection_version))
        fail('UNSUPPORTED_PROJECTION', 'Upgrade the projection with a supported conversion before writing.');
    if (!modernStream && 'projection_version' in raw)
        fail('INVALID_SCHEMA', 'Legacy streams cannot declare projection_version.');
    const incrementalViews = projection === PROJECTION_VERSION;
    const projectionBudget = incrementalViews ? STREAM_BYTES : REQUEST_BYTES;
    const projectId = validId(raw.project_id, 'stream.project_id');
    const events = arr(raw.events, 'stream.events', incrementalViews ? 100000 : 50000);
    const currentRules = lifecycleStream || (modernStream && projection === 'memory-0.2.1');
    const timeEvidence = new Map();
    let guarded = false, workspaceGuarded = false;
    let minimumVersion = projection === PROJECTION_VERSION ? PROJECTION_MIN_CLI_VERSION
        : projection === PRE_INCREMENTAL_PROJECTION ? '0.6.0'
            : projection === PRE_SQLITE_PROJECTION ? '0.5.0'
                : projection === PRE_STATUS_PROJECTION ? '0.4.1'
                    : continuityStream ? '0.4.0' : questionStream ? '0.3.1' : lifecycleStream ? '0.3.0' : '0.2.2';
    const eventIds = new Set();
    const recordCaseIds = new Map();
    const records = new Map();
    const recordTypes = new Map();
    const currentReq = new Set();
    const currentState = new Set();
    const currentPointer = new Set();
    const history = new Map();
    const historyLowerIds = new Set();
    const lifecycle = new Lifecycle(projectId, { records, recordTypes, currentReq, currentState, currentPointer, history, historyLowerIds });
    const questions = new Questions(lifecycle);
    const continuity = new Continuity(lifecycle, supportsContinuityCommands(projection), hasCrStatuses, incrementalViews);
    const crStatuses = hasCrStatuses ? new CrStatuses(lifecycle) : undefined;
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
    let priorClock, priorTime = 0;
    for (const [index, value] of events.entries()) {
        const e = obj(value, `events[${index}]`);
        const eventId = validId(e.id, 'event.id');
        if (eventIds.has(eventId.toLowerCase()))
            fail('DUPLICATE_EVENT', `Duplicate event ID ${eventId}.`);
        eventIds.add(eventId.toLowerCase());
        if (e.type === 'compatibility_guard') {
            if (!currentRules)
                fail('UPGRADE_REQUIRED', 'Compatibility guards require the current projection.');
            fields(e, ['id', 'type', 'source_ref', 'minimum_cli_version'], ['id', 'type', 'source_ref', 'minimum_cli_version'], 'compatibility guard');
            source(e.source_ref, 'guard.source_ref');
            if (typeof e.minimum_cli_version !== 'string' || !/^\d+\.\d+\.\d+$/.test(e.minimum_cli_version))
                fail('INVALID_DATA', 'Invalid minimum CLI version.');
            if (compareVersions(CLI_VERSION, e.minimum_cli_version) < 0)
                fail('CLI_TOO_OLD', 'This Memory requires a newer CLI.');
            if (compareVersions(e.minimum_cli_version, '1.0.0') >= 0)
                workspaceGuarded = true;
            if (compareVersions(e.minimum_cli_version, minimumVersion) > 0)
                minimumVersion = e.minimum_cli_version;
            guarded = true;
            continue;
        }
        const modern = 'recorded_at' in e;
        const clock = modern ? 'recorded_at' : 'at';
        if (modern && !modernStream)
            fail('UPGRADE_REQUIRED', 'recorded_at events require Memory 0.2; preview and apply upgrade first.');
        source(e.source_ref, 'event.source_ref');
        const timestamp = e[clock];
        const at = priorClock !== undefined && timestamp === priorClock
            ? priorTime : date(timestamp, `event.${clock}`);
        priorClock = timestamp;
        priorTime = at;
        if (!modern) {
            if (at < lastAt)
                fail('EVENT_ORDER', 'Legacy event timestamps must not decrease.');
            lastAt = at;
        }
        if (e.type === 'define_catalog') {
            fields(e, ['id', clock, 'source_ref', 'type', 'features'], ['id', clock, 'source_ref', 'type', 'features'], 'event');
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
        if (isCrStatusEvent(e.type)) {
            if (!crStatuses)
                fail('UPGRADE_REQUIRED', 'CR statuses require the current Memory projection.');
            atField(`events[${index}]`, () => crStatuses.handle(e, features));
            continue;
        }
        if (continuityStream && ['put_task', 'put_knowledge', 'put_scoped_decision'].includes(e.type)) {
            const data = (e.task ?? e.knowledge ?? e.decision);
            if (Array.isArray(data?.code_refs))
                for (const ref of data.code_refs) {
                    if (ref?.workspace_alias !== undefined || ref?.workspace_id !== undefined) {
                        if (!workspaceGuarded)
                            fail('GUARD_REQUIRED', 'Workspace identities require a preceding 1.0.0 compatibility guard.');
                        if (!ref.workspace_id)
                            fail('INVALID_WORKSPACE', 'Workspace identity is required.');
                    }
                }
        }
        if (continuityStream && atField('events[' + index + ']', () => continuity.handle(e, features, index < ownedPrefix, at)))
            continue;
        if (questionStream && atField('events[' + index + ']', () => questions.handle(e, features)))
            continue;
        if (lifecycleStream && lifecycle.handle(e))
            continue;
        let record;
        let type;
        switch (e.type) {
            case 'record_requirement':
            case 'replace_requirement': {
                const required = ['id', clock, 'source_ref', 'type', 'requirement', ...(e.type === 'replace_requirement' ? ['replaces'] : [])];
                fields(e, [...required, ...(lifecycleStream && e.type === 'replace_requirement' ? ['change_reason'] : [])], required, 'event');
                if (e.change_reason !== undefined)
                    str(e.change_reason, 'change_reason', 4000);
                record = requirement(e.requirement, modern, at);
                if (record.effective_at)
                    timeEvidence.set(record.id, { event_id: eventId, effective_at: record.effective_at, source_ref: record.effective_source_ref });
                scoped(record);
                type = 'requirement';
                if (e.type === 'replace_requirement') {
                    const replaces = validId(e.replaces, 'event.replaces');
                    const previous = ref(replaces, record);
                    if (record.effective_at && previous.effective_at && Date.parse(record.effective_at) < Date.parse(previous.effective_at))
                        fail('STALE_VERIFICATION', 'A replacement version cannot take effect before the previous version.');
                    if (replaces === record.id)
                        fail('DUPLICATE_ID', 'Replacement must use a new requirement ID.');
                    currentReq.delete(replaces);
                    const versions = history.get(replaces);
                    versions[versions.length - 1].lifecycle = 'superseded';
                    versions[versions.length - 1].replaced_by = record.id;
                }
                lifecycle.track(record, e.type === 'replace_requirement' ? e.replaces : undefined);
                currentReq.add(record.id);
                break;
            }
            case 'record_state': {
                fields(e, ['id', clock, 'source_ref', 'type', 'state', 'replaces'], ['id', clock, 'source_ref', 'type', 'state'], 'event');
                record = atField('events[' + index + ']', () => state(e.state, at, modern));
                scoped(record);
                type = 'state';
                if (record.requirement_id !== null) {
                    const requirementId = record.requirement_id;
                    const cr = atField(`events[${index}].state.requirement_id`, () => ref(requirementId, record));
                    for (const [i, v] of record.verification.entries())
                        if (!cr.acceptance.some(c => c.id === v.criterion_id))
                            eventError(index, `state.verification[${i}].criterion_id`, 'INVALID_REFERENCE', `Unknown criterion ${v.criterion_id} for ${cr.id}.`);
                    const requirementAt = modern ? (cr.effective_at ? date(cr.effective_at, 'requirement.effective_at') : null) : date(history.get(cr.id)[0].at, 'requirement.at');
                    if (requirementAt !== null) {
                        const message = 'State and verification observations cannot predate their requirement version.';
                        if (record.observed_at !== null && date(record.observed_at, 'state.observed_at') < requirementAt)
                            eventError(index, 'state.observed_at', 'STALE_VERIFICATION', message);
                        const stale = record.verification.findIndex(v => v.observed_at !== null && date(v.observed_at, 'verification.observed_at') < requirementAt);
                        if (stale !== -1)
                            eventError(index, `state.verification[${stale}].observed_at`, 'STALE_VERIFICATION', message);
                    }
                }
                for (const [i, id] of (record.conflicts_with ?? []).entries()) {
                    const previous = records.get(id);
                    if (!previous || recordTypes.get(id) !== 'state' || !sameScope(record, previous) || !currentState.has(id))
                        eventError(index, `state.conflicts_with[${i}]`, 'INVALID_REFERENCE', `State conflict ${id} is missing, inactive, or outside this scope.`);
                }
                if ('replaces' in e) {
                    const id = validId(e.replaces, 'event.replaces');
                    const previous = records.get(id);
                    if (!previous || recordTypes.get(id) !== 'state' || !sameScope(record, previous) || !currentState.has(id))
                        fail('INVALID_REFERENCE', 'State replacement must point to a current State in the same scope.');
                    if (id === record.id)
                        fail('DUPLICATE_ID', 'Replacement must use a new State ID.');
                    if (modern && record.requirement_id !== previous.requirement_id)
                        fail('INVALID_REFERENCE', 'State replacement cannot move evidence between requirement versions.');
                    if (record.observed_at !== null && previous.observed_at !== null && date(record.observed_at, 'state.observed_at') < date(previous.observed_at, 'previous.observed_at'))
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
                fields(e, ['id', clock, 'source_ref', 'type', 'decision'], ['id', clock, 'source_ref', 'type', 'decision'], 'event');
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
                fields(e, ['id', clock, 'source_ref', 'type', 'pointer', ...(modern ? ['replaces'] : [])], ['id', clock, 'source_ref', 'type', 'pointer'], 'event');
                record = pointer(e.pointer);
                scoped(record);
                type = 'code_pointer';
                for (const id of record.requirement_ids)
                    ref(id, record);
                if ('replaces' in e) {
                    const id = validId(e.replaces, 'event.replaces');
                    const old = records.get(id);
                    if (!old || recordTypes.get(id) !== 'code_pointer' || !sameScope(old, record) || !currentPointer.has(id) || id === record.id)
                        fail('INVALID_REFERENCE', 'Pointer replacement needs a current pointer in the same Module and a new ID.');
                    currentPointer.delete(id);
                    const oldVersion = history.get(id).at(-1);
                    oldVersion.lifecycle = 'superseded';
                    oldVersion.replaced_by = record.id;
                }
                currentPointer.add(record.id);
                break;
            }
            case 'retire_code_pointer': {
                if (!modern)
                    fail('UPGRADE_REQUIRED', 'Pointer retirement requires recorded_at.');
                fields(e, ['id', clock, 'source_ref', 'type', 'pointer_id'], ['id', clock, 'source_ref', 'type', 'pointer_id'], 'event');
                const id = validId(e.pointer_id, 'pointer_id');
                const old = records.get(id);
                if (!old || recordTypes.get(id) !== 'code_pointer' || !currentPointer.has(id))
                    fail('INVALID_REFERENCE', 'Pointer is missing or already retired.');
                currentPointer.delete(id);
                history.get(id).push({ event_id: eventId, at: e[clock], type: 'code_pointer', lifecycle: 'retired', source_ref: e.source_ref, record: old });
                continue;
            }
            case 'record_requirement_time': {
                if (!modern)
                    fail('UPGRADE_REQUIRED', 'Time evidence requires recorded_at.');
                fields(e, ['id', clock, 'source_ref', 'type', 'requirement_id', 'effective_at'], ['id', clock, 'source_ref', 'type', 'requirement_id', 'effective_at'], 'event');
                const id = validId(e.requirement_id, 'requirement_id');
                const old = records.get(id);
                if (!old || recordTypes.get(id) !== 'requirement' || !currentReq.has(id) || old.effective_at)
                    fail('INVALID_REFERENCE', 'Time evidence can resolve only an unknown date on a current Requirement.');
                const effective = date(e.effective_at, 'effective_at');
                if (effective > at)
                    fail('FUTURE_OBSERVATION', 'Effective date is after recording.');
                const updated = { ...old, effective_at: e.effective_at, effective_source_ref: e.source_ref };
                timeEvidence.set(id, { event_id: eventId, effective_at: e.effective_at, source_ref: e.source_ref });
                records.set(id, updated);
                history.get(id).push({ event_id: eventId, at: e[clock], type: 'requirement', lifecycle: 'active', source_ref: e.source_ref, record: updated });
                continue;
            }
            case 'correct_requirement_time': {
                if (!modern || !currentRules)
                    fail('UPGRADE_REQUIRED', 'Date corrections require the current projection and recorded_at.');
                const names = ['id', clock, 'source_ref', 'type', 'requirement_id', 'replaces_time_event_id', 'expected_effective_at', 'effective_at', 'reason'];
                fields(e, names, names, 'date correction');
                const id = validId(e.requirement_id, 'requirement_id');
                const previousId = validId(e.replaces_time_event_id, 'replaces_time_event_id');
                str(e.reason, 'correction.reason', 4000);
                const old = records.get(id);
                const previous = timeEvidence.get(id);
                if (!old || recordTypes.get(id) !== 'requirement' || !currentReq.has(id) || !previous || previous.event_id !== previousId || old.effective_at !== e.expected_effective_at)
                    fail('STALE_TIME_EVIDENCE', 'Correction must name the current date evidence and expected date on an active CR.');
                date(e.expected_effective_at, 'expected_effective_at');
                if (e.effective_at !== null && date(e.effective_at, 'effective_at') > at)
                    fail('FUTURE_OBSERVATION', 'Corrected date is after recording.');
                const { effective_source_ref: _source, ...base } = old;
                const updated = { ...base, effective_at: e.effective_at, ...(e.effective_at !== null ? { effective_source_ref: e.source_ref } : {}) };
                if (e.effective_at === null)
                    timeEvidence.delete(id);
                else
                    timeEvidence.set(id, { event_id: eventId, effective_at: e.effective_at, source_ref: e.source_ref });
                records.set(id, updated);
                history.get(id).push({ event_id: eventId, at: e[clock], type: 'requirement', lifecycle: 'active', source_ref: e.source_ref, record: updated, time_correction: { replaces_time_event_id: previousId, expected_effective_at: e.expected_effective_at, effective_at: e.effective_at, reason: e.reason } });
                continue;
            }
            default: fail('INVALID_EVENT', `Unsupported event type ${String(e.type)}.`);
        }
        if (!records.has(record.id) && historyLowerIds.has(record.id.toLowerCase()))
            duplicateRecord(index, type, 'Record ID belongs to another lifecycle record.');
        const caseId = recordCaseIds.get(record.id.toLowerCase());
        if (caseId && caseId !== record.id)
            duplicateRecord(index, type, `Record IDs may not differ only in case: ${caseId}, ${record.id}.`);
        if (records.has(record.id) && type !== 'decision')
            duplicateRecord(index, type, `Duplicate record ID ${record.id}.`);
        recordCaseIds.set(record.id.toLowerCase(), record.id);
        records.set(record.id, record);
        recordTypes.set(record.id, type);
        const versions = history.get(record.id) ?? [];
        versions.push({ event_id: eventId, at: e[clock], type, lifecycle: type === 'decision' ? record.lifecycle : 'active', source_ref: record.source_ref, record, ...(e.change_reason ? { change_reason: e.change_reason } : {}) });
        history.set(record.id, versions);
        historyLowerIds.add(record.id.toLowerCase());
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
                m.requirements.push(modernStream ? { ...record, effective_at: record.effective_at ?? null } : record);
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
            active = currentPointer.has(id) && p.requirement_ids.every(r => currentReq.has(r));
            if (active)
                m.code_pointers.push(p);
        }
        if (!active) {
            if (latest.lifecycle === 'active')
                latest.lifecycle = 'outdated_requirement';
            m.history_refs.push({ id, type, lifecycle: latest.lifecycle, source_ref: record.source_ref, ...(latest.replaced_by ? { replaced_by: latest.replaced_by } : {}) });
        }
    }
    if (lifecycleStream)
        lifecycle.project(modules, projectionBudget);
    const manifest = { schema_version: raw.schema_version, ...(modernStream ? { projection_version: raw.projection_version, ...(currentRules ? { minimum_cli_version: minimumVersion, legacy_write_guard: guarded || events.some(e => 'recorded_at' in e) } : {}) } : {}), project_id: projectId, features, ...(lifecycleStream ? { requirement_versions: [...lifecycle.versions.values()] } : {}), active_requirements: [...currentReq].map(id => { const r = records.get(id); return { id, feature_id: r.feature_id, module_id: r.module_id, ...(lifecycleStream ? { requirement_key: lifecycle.versions.get(id).requirement_key, version_number: lifecycle.versions.get(id).version_number } : {}) }; }) };
    const compiled = { manifest, modules };
    if (questionStream) {
        compiled.questions = questions.project(manifest, modules, projectionBudget);
        compiled.overview = overviewIndex(compiled, projectionBudget);
    }
    if (continuityStream)
        continuity.project(compiled);
    if (crStatuses) {
        compiled.cr_statuses = crStatuses.project(compiled.overview, projectionBudget);
        if (crStatuses.history.size) {
            // Add status history after building record versions and task references.
            const positions = new Map(events.map((event, index) => [event.id, index]));
            for (const [id, entries] of crStatuses.history) {
                const combined = [...history.get(id), ...entries];
                combined.sort((a, b) => positions.get(a.event_id) - positions.get(b.event_id));
                history.set(id, combined);
            }
        }
    }
    return { stream: raw, compiled, history, time_evidence: timeEvidence };
}
export function compileStream(stream) { return compile(stream).compiled; }
export function compileSnapshot(stream) { return compile(stream); }
function matchAuthorizationQuote(auth) {
    const quote = auth.source_ref.quote, actual = auth.user_text;
    if (quote === actual)
        return;
    let offset = 0;
    if (typeof quote === 'string')
        while (offset < quote.length && offset < actual.length && quote[offset] === actual[offset])
            offset++;
    throw new RelayError('INVALID_AUTHORIZATION', 'Keep the exact current authorization quote; user_text and source_ref.quote differ.', { field: 'authorization.source_ref.quote', mismatch_utf16_offset: offset, user_text_length: actual.length, quote_length: typeof quote === 'string' ? quote.length : null });
}
export function normalizeAuthorization(value, projectId, action) {
    const auth = structuredClone(obj(value, 'authorization'));
    fields(auth, ['action', 'project_id', 'user_text', 'source_ref'], ['action', 'project_id', 'source_ref'], 'authorization');
    if (auth.action !== action || auth.project_id !== projectId)
        throw new RelayError('INVALID_AUTHORIZATION', `Authorization must bind ${action} to this project.`, { field: auth.action !== action ? 'authorization.action' : 'authorization.project_id' });
    const { quote } = obj(auth.source_ref, 'authorization.source_ref');
    if (typeof quote !== 'string' || !quote.trim() || quote.length > 20000 || quote.includes('\0'))
        throw new RelayError('INVALID_DATA', 'An exact current authorization quote is required.', { field: 'authorization.source_ref.quote', ...(quote === undefined ? { missing: ['quote'] } : {}) });
    source(auth.source_ref, 'authorization.source_ref');
    if (auth.user_text === undefined)
        auth.user_text = quote;
    str(auth.user_text, 'authorization.user_text');
    matchAuthorizationQuote(auth);
    return auth;
}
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
// Call after safePath has rejected links. Windows hosts can spell the same
// directory with a short name or its long name, including in a missing path's parent.
function comparablePath(target) {
    if (process.platform !== 'win32')
        return target;
    let cursor = target;
    const suffix = [];
    for (;;) {
        try {
            return path.join(fs.realpathSync.native(cursor), ...suffix.reverse());
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
        const parent = path.dirname(cursor);
        if (parent === cursor)
            return target;
        suffix.push(path.basename(cursor));
        cursor = parent;
    }
}
function within(a, b) {
    const relative = path.relative(comparablePath(a), comparablePath(b));
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function sameWorkspace(a, b) {
    return comparablePath(a).toLowerCase() === comparablePath(b).toLowerCase();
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
    project(id, allowUnregistered = false, resolvedDir) {
        const dir = resolvedDir ?? this.projectDir(id);
        const target = path.join(dir, 'binding.json');
        try {
            if (fs.lstatSync(target).isSymbolicLink())
                fail('UNSAFE_PATH', `Symbolic links and junctions are not allowed in storage paths: ${target}`);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                fail('PROJECT_NOT_FOUND', `Project ${id} is not registered.`);
            throw error;
        }
        const stat = fs.statSync(target);
        if (!stat.isFile() || stat.size > FILE_BYTES)
            fail('CORRUPT_STORE', `Invalid file or stored JSON exceeds ${FILE_BYTES} bytes: ${target}`);
        let parsedBinding;
        try {
            parsedBinding = JSON.parse(fs.readFileSync(target, 'utf8'));
        }
        catch (error) {
            fail('CORRUPT_STORE', `Cannot read valid JSON from ${target}: ${error.message}`);
        }
        const p = obj(parsedBinding, 'project binding');
        if (p.id !== id || typeof p.workspace !== 'string' || !path.isAbsolute(p.workspace))
            fail('CORRUPT_STORE', 'Invalid project binding.');
        safePath(p.workspace);
        if (within(p.workspace, this.root) || within(this.root, p.workspace))
            fail('CORRUPT_STORE', 'Stored project workspace overlaps Memory storage.');
        if (p.registered !== undefined && typeof p.registered !== 'boolean')
            fail('CORRUPT_STORE', 'Invalid registration state.');
        if (p.display_name !== undefined)
            str(p.display_name, 'display_name', 500);
        if (p.binding_revision !== undefined && (typeof p.binding_revision !== 'string' || !ID.test(p.binding_revision)))
            fail('CORRUPT_STORE', 'Invalid binding revision.');
        if (p.registered === false && !allowUnregistered)
            fail('PROJECT_UNREGISTERED', 'Memory is retained; use project-plan with reregister to reactivate this ID.');
        const evidence = (p.evidence_workspaces === undefined ? [] : arr(p.evidence_workspaces, 'workspaces', 32)).map(v => {
            const w = obj(v, 'workspace');
            const location = str(w.workspace, 'workspace', 4000);
            if (!path.isAbsolute(location) || within(location, this.root) || within(this.root, location))
                fail('CORRUPT_STORE', 'Unsafe evidence workspace.');
            return { workspace: location, id: validId(w.id, 'workspace id'), alias: validId(w.alias, 'alias') };
        });
        unique(evidence.map(w => w.alias.toLowerCase()), 'workspace alias');
        unique(evidence.map(w => w.id), 'workspace identity');
        return { id, workspace: p.workspace,
            ...(evidence.length ? { evidence_workspaces: evidence } : {}),
            ...(p.primary_id !== undefined ? { primary_id: validId(p.primary_id, 'primary id') } : {}),
            ...(p.legacy_origin_unknown === true || (!p.primary_id && p.binding_revision) ? { legacy_origin_unknown: true } : {}), ...(p.display_name !== undefined ? { display_name: p.display_name } : {}), ...(p.registered !== undefined ? { registered: p.registered } : {}), ...(p.binding_revision !== undefined ? { binding_revision: p.binding_revision } : {}) };
    }
    sqliteStore(id, resolvedDir) {
        return new SqliteProjectStore(resolvedDir ?? this.projectDir(id), id, safePath, compile);
    }
    storageState(id, resolvedDir) {
        const dir = resolvedDir ?? this.projectDir(id);
        const target = path.join(dir, 'CURRENT');
        let st;
        try {
            st = fs.lstatSync(target);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return { mode: 'empty' };
            throw error;
        }
        if (st.isSymbolicLink())
            fail('UNSAFE_PATH', `Symbolic links and junctions are not allowed in storage paths: ${target}`);
        if (!st.isFile() || st.size > 100)
            fail('CORRUPT_STORE', 'Invalid CURRENT pointer.');
        const raw = fs.readFileSync(target, 'utf8').trim();
        if (raw === SQLITE_CURRENT_SENTINEL)
            return { mode: 'sqlite', sqlite: this.sqliteStore(id, dir) };
        if (!REVISION.test(raw))
            fail('CORRUPT_STORE', 'Invalid CURRENT revision.');
        return { mode: 'file', revision: raw };
    }
    current(id) {
        const state = this.storageState(id);
        if (state.mode === 'empty')
            return null;
        if (state.mode === 'file')
            return state.revision;
        return state.sqlite.currentRevision();
    }
    register(id, workspace, request) {
        const dir = this.projectDir(id);
        str(workspace, 'workspace', 4000);
        const location = safePath(workspace);
        if (!fs.existsSync(location) || !fs.statSync(location).isDirectory())
            fail('INVALID_WORKSPACE', 'Project workspace must be an existing directory.');
        if (within(location, this.root) || within(this.root, location))
            fail('STORE_OVERLAPS_WORKSPACE', 'Memory storage and the registered project workspace must be separate directories.');
        const initial = request === undefined ? undefined : this.registrationMemory(id, request);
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
            const registered = this.list(true);
            const existing = registered.find(p => p.registered !== false && sameWorkspace(p.workspace, location));
            if (existing && existing.id !== id)
                fail('PROJECT_ALREADY_BOUND', `Workspace is already bound to ${existing.id}.`);
            if (registered.some(p => p.id !== id && p.id.toLowerCase() === id.toLowerCase()))
                fail('PROJECT_ALREADY_BOUND', 'Project identifiers may not differ only in case.');
            if (fs.existsSync(path.join(dir, 'binding.json'))) {
                const project = this.project(id);
                if (!sameWorkspace(project.workspace, location))
                    fail('PROJECT_ALREADY_BOUND', `Project ${id} is already bound to another workspace.`);
                if (!initial)
                    return project;
                const audit = safePath(path.join(dir, 'audits', 'registration.json'));
                let regDigest;
                if (fs.existsSync(audit)) {
                    regDigest = readJSON(audit).request_digest;
                }
                else {
                    const state = this.storageState(id);
                    if (state.mode === 'sqlite') {
                        regDigest = state.sqlite.exportAuditReceipts().find(a => a.token === 'registration')?.request_digest;
                    }
                }
                if (regDigest !== initial.requestDigest)
                    fail('PROJECT_ALREADY_BOUND', 'Configure statuses on an existing project with prepare and append.');
                const revision = this.current(id);
                if (!revision)
                    fail('CORRUPT_STORE', 'Registration audit has no current revision.');
                return { ...project, revision };
            }
            const project = { id, workspace: location };
            if (initial)
                return this.registerWithMemory(dir, project, token, initial);
            fs.mkdirSync(dir, { recursive: true });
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
    registrationMemory(projectId, request) {
        const input = obj(request, 'registration');
        const allowed = ['features', 'status_sets', 'source_ref', 'authorization'];
        fields(input, allowed, allowed, 'registration');
        const { authorization: rawAuthorization, ...settings } = input;
        const authorization = this.authorized(rawAuthorization, projectId, 'write_memory');
        const changes = registrationStatusChanges(settings);
        const requestDigest = hash({ projectId, authorization, changes });
        const recorded_at = new Date().toISOString();
        const events = changes.map((change, index) => ({
            ...change, recorded_at, id: `registration-${hash({ requestDigest, index }).slice(0, 40)}`,
        }));
        const stream = { schema_version: '0.3', projection_version: PROJECTION_VERSION, project_id: projectId, events };
        if (Buffer.byteLength(canonical(stream), 'utf8') > STREAM_BYTES)
            fail('STREAM_TOO_LARGE', 'Registration exceeds cumulative event capacity.');
        const compiled = compile(stream);
        return { compiled, revision: hash(compiled.stream), authorization, requestDigest, recorded_at };
    }
    registerWithMemory(dir, project, token, initial) {
        if (fs.existsSync(dir))
            fail('PROJECT_ALREADY_BOUND', 'Project directory already exists. Inspect the registration before initializing Memory.');
        const stage = safePath(path.join(this.root, `.registration-${token}`));
        fs.mkdirSync(stage);
        try {
            const stageSqlite = new SqliteProjectStore(stage, project.id, safePath, compile);
            stageSqlite.stageDatabase(stageSqlite.dbPath, [{ compiled: initial.compiled, parentRevision: null }], [{
                    token: 'registration',
                    request_id: null,
                    request_digest: initial.requestDigest,
                    revision: initial.revision,
                    base_revision: null,
                    committed: 1,
                    recorded_at: initial.recorded_at,
                    authorization: initial.authorization,
                }], [], initial.revision);
            const audits = path.join(stage, 'audits');
            fs.mkdirSync(audits);
            writeJSON(path.join(audits, 'registration.json'), {
                revision: initial.revision, base_revision: null, request_digest: initial.requestDigest,
                authorization: initial.authorization, recorded_at: initial.recorded_at,
            });
            flushDir(audits);
            writeFile(path.join(stage, 'CURRENT'), `${SQLITE_CURRENT_SENTINEL}\n`);
            writeJSON(path.join(stage, 'binding.json'), project);
            flushDir(stage);
            fs.mkdirSync(path.dirname(dir), { recursive: true });
            this.beforeCommit?.();
            fs.renameSync(stage, dir);
            flushDir(path.dirname(dir));
            flushDir(this.root);
            return { ...project, revision: initial.revision };
        }
        finally {
            if (fs.existsSync(stage))
                fs.rmSync(stage, { recursive: true });
        }
    }
    list(includeUnregistered = false) {
        const dir = safePath(path.join(this.root, 'projects'));
        if (!fs.existsSync(dir))
            return [];
        return fs.readdirSync(dir, { withFileTypes: true }).filter(d => { if (d.isSymbolicLink())
            fail('UNSAFE_PATH', 'Symbolic project directory is not allowed.'); return d.isDirectory() && fs.existsSync(safePath(path.join(dir, d.name, 'binding.json'))); }).map(d => this.project(d.name, true)).filter(p => includeUnregistered || p.registered !== false).sort((a, b) => a.id.localeCompare(b.id, 'en'));
    }
    baselineProject(project) {
        // A trusted evidence root may itself be another project's primary root.
        // Only a *strict* descendant binding can take ownership of a file below it.
        // Load active primary bindings at most once per operation, only on demand.
        let roots;
        return { ...project, [nestedOwner]: (workspace, relative) => {
                roots ??= this.list().filter(p => p.id !== project.id).map(p => p.workspace)
                    .sort((a, b) => comparablePath(b).length - comparablePath(a).length);
                const file = path.resolve(workspace, relative.replaceAll('\\', '/'));
                return roots.some(child => !sameWorkspace(child, workspace) && within(workspace, child) && within(child, file));
            } };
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
            if (matches.length > 1) {
                const specificity = (p) => comparablePath(p.workspace).length;
                matches.sort((a, b) => specificity(b) - specificity(a));
                if (specificity(matches[0]) === specificity(matches[1]))
                    fail('AMBIGUOUS_PROJECT', 'Equally specific workspace bindings need an explicit ID.');
                return matches[0];
            }
            fail('PROJECT_NOT_FOUND', 'No registered project matches this workspace.');
        }
        fail('PROJECT_REQUIRED', 'Provide an explicit project ID or a bound workspace.');
    }
    validateManifestCompatibility(projectId, manifest) {
        if (!['0.1', '0.2', '0.3'].includes(manifest.schema_version))
            fail('UNSUPPORTED_SCHEMA', 'Unsupported Memory schema; use a compatible CLI or a reviewed migration. No files were modified.');
        if (manifest.schema_version !== '0.1' && !READABLE_PROJECTIONS.includes(manifest.projection_version ?? ''))
            fail('UNSUPPORTED_PROJECTION', 'Run upgrade-plan / upgrade for the supported projection rebuild.');
        if (manifest.minimum_cli_version && compareVersions(CLI_VERSION, manifest.minimum_cli_version) < 0)
            fail('CLI_TOO_OLD', 'Memory requires a newer CLI.');
        if (manifest.project_id !== projectId)
            fail('CORRUPT_STORE', 'Manifest project mismatch.');
    }
    snapshot(projectId) {
        const dir = this.projectDir(projectId);
        const project = this.project(projectId, false, dir);
        const reads = [path.join(dir, 'binding.json'), path.join(dir, 'CURRENT')];
        const state = this.storageState(projectId, dir);
        if (state.mode === 'sqlite') {
            const { revision, manifest, modulesMap } = state.sqlite.snapshotData();
            reads.push(state.sqlite.dbPath);
            const logical_reads = ['manifest'];
            this.validateManifestCompatibility(projectId, manifest);
            let selected;
            let cached;
            const readModule = (featureId, moduleId) => {
                validId(featureId, 'feature ID');
                validId(moduleId, 'module ID');
                const key = moduleKey(featureId, moduleId);
                if (!manifest.features.some(f => f.id === featureId && f.modules.some(m => m.id === moduleId)))
                    fail('INVALID_SCOPE', 'Requested Module does not exist in this snapshot.');
                if (selected && selected !== key)
                    fail('MODULE_READ_LIMIT', 'A Context snapshot may expand at most one Module.');
                if (cached)
                    return cached;
                const csum = modulesMap[key];
                if (!csum)
                    fail('CORRUPT_STORE', 'Missing Module in SQLite snapshot.');
                logical_reads.push(`module:${key}`);
                cached = state.sqlite.readPinnedModule(revision, key, csum);
                if (cached.feature_id !== featureId || cached.module_id !== moduleId)
                    fail('CORRUPT_STORE', 'Module scope mismatch.');
                selected = key;
                return cached;
            };
            return { project, revision, manifest, reads, logical_reads, readModule };
        }
        const revision = state.mode === 'file' ? state.revision : null;
        let manifest = null;
        if (revision) {
            const target = path.join(dir, 'revisions', revision, 'manifest.json');
            reads.push(target);
            manifest = readEnvelope(target);
            if (!['0.1', '0.2', '0.3'].includes(manifest.schema_version))
                fail('UNSUPPORTED_SCHEMA', 'Unsupported Memory schema; use a compatible CLI or a reviewed migration. No files were modified.');
            if (manifest.schema_version !== '0.1' && !READABLE_PROJECTIONS.includes(manifest.projection_version ?? ''))
                fail('UNSUPPORTED_PROJECTION', 'Run upgrade-plan / upgrade for the supported projection rebuild.');
            if (manifest.minimum_cli_version && compareVersions(CLI_VERSION, manifest.minimum_cli_version) < 0)
                fail('CLI_TOO_OLD', 'Memory requires a newer CLI.');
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
        const state = this.storageState(projectId);
        if (state.mode === 'empty')
            return { revision: null, stream: null };
        if (state.mode === 'sqlite') {
            const { revision, stream } = state.sqlite.exportStream();
            if (!['0.1', '0.2', '0.3'].includes(stream.schema_version))
                fail('UNSUPPORTED_SCHEMA', 'Unsupported event schema; use a compatible CLI or a reviewed migration. No files were modified.');
            return { revision, stream };
        }
        const revision = state.revision;
        const stream = readJSON(path.join(this.projectDir(projectId), 'revisions', revision, 'events.json'));
        if (!['0.1', '0.2', '0.3'].includes(stream.schema_version))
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
    commit(projectId, request, incremental, onCompiled) {
        const dir = this.projectDir(projectId);
        this.project(projectId, false, dir);
        const preflightState = this.storageState(projectId, dir);
        if (preflightState.mode === 'sqlite') {
            if (!preflightState.sqlite.hasPendingJournal()) {
                const { manifest } = preflightState.sqlite.snapshotData();
                this.validateManifestCompatibility(projectId, manifest);
            }
        }
        else if (preflightState.mode === 'file') {
            this.snapshot(projectId); // Compatibility preflight is read-only; unsupported stores never acquire a writer lock.
        }
        const input = { ...obj(request, incremental ? 'append request' : 'write request') };
        const allowed = incremental ? ['request_id', 'base_revision', 'authorization', 'events'] : ['base_revision', 'authorization', 'stream'];
        fields(input, incremental ? [...allowed, 'handoff'] : allowed, allowed, 'request');
        const guard = incremental && input.handoff !== undefined ? obj(input.handoff, 'handoff') : undefined;
        if (guard) {
            const keys = ['context_token', 'scope', 'binding', 'candidate_revision', 'baselines', 'preconditions'];
            fields(guard, keys, keys, 'handoff');
        }
        if (guard && preflightState.mode !== 'sqlite')
            fail('STALE_BINDING', 'Handoff project no longer has this store.');
        if (incremental) {
            validId(input.request_id, 'request_id');
            if (!arr(input.events, 'events', 50000).length)
                fail('INVALID_DATA', 'Append needs at least one new event.');
        }
        if (input.base_revision !== null && (typeof input.base_revision !== 'string' || !REVISION.test(input.base_revision)))
            fail('INVALID_REVISION', 'base_revision must be null or a revision SHA-256.');
        const auth = this.authorized(input.authorization, projectId, 'write_memory');
        input.authorization = auth;
        if (!incremental && Buffer.byteLength(canonical(input)) > FULL_REQUEST_BYTES)
            fail('REQUEST_TOO_LARGE', 'Full write exceeds the request budget.');
        const normalizedInputJson = incremental ? canonical(input) : undefined;
        const normalizedInputBytes = normalizedInputJson !== undefined ? Buffer.byteLength(normalizedInputJson, 'utf8') : 0;
        if (incremental && normalizedInputBytes > REQUEST_BYTES)
            fail('REQUEST_TOO_LARGE', 'Normalized append request exceeds 8 MiB.');
        // Freeze registration through publication only for writes carrying code
        // references. Actual ownership checks follow idempotency receipt lookup.
        const incoming = incremental ? input.events : input.stream?.events;
        const needsRegistry = Array.isArray(incoming) && incoming.some(e => e && baselineOwner(e)?.code_refs?.length);
        const token = randomUUID();
        const unlock = this.acquireLocks(projectId, needsRegistry, token, true);
        let staging;
        let pointerTemp;
        let tempDb;
        const publish = () => {
            const state = this.storageState(projectId, dir);
            const requestDigest = normalizedInputJson !== undefined
                ? hash(input)
                : undefined;
            if (state.mode === 'sqlite') {
                if (state.sqlite.hasPendingJournal()) {
                    state.sqlite.recoverDatabaseIfNeeded();
                }
                const receipt = state.sqlite.commit({
                    incremental,
                    requestId: incremental ? input.request_id : undefined,
                    requestDigest,
                    baseRevision: input.base_revision,
                    authorization: input.authorization,
                    token,
                    maxStreamBytes: STREAM_BYTES,
                    validateManifest: manifest => this.validateManifestCompatibility(projectId, manifest),
                    onStaleRevision: cur => this.revisionConflict(cur),
                    buildCandidate: current => {
                        if (current.stream.schema_version !== '0.1' && !supportsContinuityCommands(current.stream.projection_version))
                            fail('UPGRADE_REQUIRED', 'Run upgrade-plan and upgrade before writing this older projection.');
                        const candidate = incremental
                            ? { ...current.stream, events: [...current.stream.events, ...input.events] }
                            : input.stream;
                        if (!incremental || current.streamBytes + normalizedInputBytes + 64 > STREAM_BYTES) {
                            if (Buffer.byteLength(canonical(candidate), 'utf8') > STREAM_BYTES)
                                fail('STREAM_TOO_LARGE', `Cumulative canonical event stream exceeds ${STREAM_BYTES} bytes; existing Memory was retained.`);
                        }
                        if (guard) {
                            const view = this.handoffView(projectId);
                            if (view.revision !== current.revision)
                                this.revisionConflict(view.revision);
                            const taskId = input.events.find(e => e.type === 'put_task')?.task.id ?? null;
                            checkGuard(view, guard, input.events, candidateDigest(candidate, current.stream.events.length, current.eventsInnerJson), scope => checkBoundaries(view, scope, taskId, input.events));
                        }
                        const compiled = compile(candidate, incremental ? current.stream.events.length : 0);
                        if (compiled.stream.schema_version !== '0.1' && !compiled.compiled.manifest.legacy_write_guard)
                            fail('UPGRADE_REQUIRED', 'The v0.2 stream needs a compatibility guard; upgrade it before publishing.');
                        if (compiled.stream.project_id !== projectId)
                            fail('PROJECT_MISMATCH', 'Stream does not belong to the selected project.');
                        if (compiled.stream.events.some(e => Date.parse(e.recorded_at ?? e.at) > Date.now()))
                            fail('FUTURE_EVENT', 'An event cannot be recorded in the future.');
                        if (compiled.stream.schema_version !== current.stream.schema_version || compiled.stream.projection_version !== current.stream.projection_version)
                            fail('UPGRADE_REQUIRED', 'Use the upgrade operation to change Memory format or projection.');
                        if (!incremental) {
                            if (compiled.stream.events.length < current.stream.events.length || current.stream.events.some((event, i) => canonical(event) !== canonical(compiled.stream.events[i])))
                                fail('STREAM_NOT_APPEND_ONLY', 'The new stream must retain the canonical-content-equal committed event prefix; JSON whitespace and object key order may differ.');
                        }
                        if (needsRegistry || guard)
                            validateNewBaselines(this.baselineProject(this.project(projectId)), current.stream.events, compiled.stream.events.slice(current.stream.events.length), guard);
                        onCompiled?.(compiled);
                        return compiled;
                    },
                    beforeCommit: this.beforeCommit,
                });
                const maintenance = receipt.changed ? this.daily(projectId, state.sqlite) : undefined;
                return maintenance ? Object.assign(receipt, { maintenance }) : receipt;
            }
            this.snapshot(projectId); // Recheck after acquiring the lock for file/empty stores, before publishing anything.
            let orphanSqliteAudits = [];
            if (state.mode === 'empty') {
                const sqlite = this.sqliteStore(projectId);
                if (fs.existsSync(sqlite.dbPath)) {
                    const orphan = sqlite.inspectOrphanDatabase(sqlite.dbPath);
                    if (orphan.revisions.length !== 1 || orphan.backupIds.length || orphan.audits.some(a => a.base_revision !== null || a.token === 'registration'))
                        fail('CORRUPT_STORE', 'CURRENT is missing from an existing SQLite project. Restore its pointer before writing.');
                    orphanSqliteAudits = orphan.audits;
                }
                else if (sqlite.hasPendingJournal(sqlite.dbPath)) {
                    sqlite.recoverDatabaseIfNeeded(sqlite.dbPath);
                }
                if (incremental) {
                    for (const receipt of orphanSqliteAudits) {
                        if (receipt.request_id !== input.request_id)
                            continue;
                        if (receipt.request_digest !== requestDigest) {
                            fail('REQUEST_ID_REUSED', 'request_id already binds a different request, including its base revision and authorization.');
                        }
                    }
                }
            }
            const current = this.exportStream(projectId);
            if (current.stream && current.stream.schema_version !== '0.1' && !supportsContinuityCommands(current.stream.projection_version))
                fail('UPGRADE_REQUIRED', 'Run upgrade-plan and upgrade before writing this older projection.');
            // Audit is prepared before CURRENT; verify its event prefix is actually committed.
            if (incremental) {
                const audits = safePath(path.join(dir, 'audits'));
                if (fs.existsSync(audits))
                    for (const name of fs.readdirSync(audits).sort()) {
                        if (name === 'registration.json')
                            continue;
                        const receipt = obj(readJSON(path.join(audits, name)), 'audit');
                        if (receipt.request_id !== input.request_id)
                            continue;
                        if (receipt.request_digest !== requestDigest)
                            fail('REQUEST_ID_REUSED', 'request_id already binds a different request, including its base revision and authorization.');
                        if (typeof receipt.revision !== 'string' || !REVISION.test(receipt.revision))
                            fail('CORRUPT_STORE', 'Invalid append receipt revision.');
                        const revEventsPath = path.join(dir, 'revisions', receipt.revision, 'events.json');
                        if (fs.existsSync(safePath(revEventsPath))) {
                            const submitted = readJSON(revEventsPath);
                            if (hash(submitted) !== receipt.revision)
                                fail('CORRUPT_STORE', 'Append receipt stream checksum mismatch.');
                            if (current.stream && submitted.events.length <= current.stream.events.length && submitted.events.every((e, i) => canonical(e) === canonical(current.stream.events[i]))) {
                                return { revision: current.revision, committed_revision: receipt.revision, changed: false };
                            }
                        }
                    }
            }
            if (incremental && input.base_revision !== current.revision)
                this.revisionConflict(current.revision);
            if (state.mode === 'file' && current.stream?.projection_version === PRE_SQLITE_PROJECTION)
                fail('UPGRADE_REQUIRED', 'Upgrade this file-based Memory to SQLite before writing.');
            const newModern = incremental && !current.stream && input.events.some(e => 'recorded_at' in e);
            const candidate = incremental ? { ...(current.stream ?? { schema_version: newModern ? '0.3' : '0.1', ...(newModern ? { projection_version: PROJECTION_VERSION } : {}), project_id: projectId }), events: [...(current.stream?.events ?? []), ...input.events] } : input.stream;
            const capacity = candidate?.projection_version === PROJECTION_VERSION ? STREAM_BYTES : LEGACY_STREAM_BYTES;
            if (Buffer.byteLength(canonical(candidate), 'utf8') > capacity)
                fail('STREAM_TOO_LARGE', `Cumulative canonical event stream exceeds ${capacity} bytes; existing Memory was retained.`);
            const compiled = compile(candidate);
            if (compiled.stream.schema_version !== '0.1' && !compiled.compiled.manifest.legacy_write_guard)
                fail('UPGRADE_REQUIRED', 'The v0.2 stream needs a compatibility guard; upgrade it before publishing.');
            if (compiled.stream.project_id !== projectId)
                fail('PROJECT_MISMATCH', 'Stream does not belong to the selected project.');
            if (compiled.stream.events.some(e => Date.parse(e.recorded_at ?? e.at) > Date.now()))
                fail('FUTURE_EVENT', 'An event cannot be recorded in the future.');
            const revision = hash(compiled.stream);
            if (current.revision === revision)
                return { revision, changed: false };
            if (input.base_revision !== current.revision)
                this.revisionConflict(current.revision);
            if (current.stream) {
                if (compiled.stream.schema_version !== current.stream.schema_version || compiled.stream.projection_version !== current.stream.projection_version)
                    fail('UPGRADE_REQUIRED', 'Use the upgrade operation to change Memory format or projection.');
                if (!incremental && (compiled.stream.events.length < current.stream.events.length || current.stream.events.some((event, i) => canonical(event) !== canonical(compiled.stream.events[i]))))
                    fail('STREAM_NOT_APPEND_ONLY', 'The new stream must retain the canonical-content-equal committed event prefix; JSON whitespace and object key order may differ.');
            }
            if (needsRegistry) {
                const prior = current.stream?.events ?? [];
                validateNewBaselines(this.baselineProject(this.project(projectId)), prior, compiled.stream.events.slice(prior.length));
            }
            if (state.mode === 'empty' && compiled.stream.schema_version === '0.3' && compiled.stream.projection_version === PROJECTION_VERSION) {
                const sqlite = this.sqliteStore(projectId);
                tempDb = safePath(path.join(dir, `.memory-${token}.db`));
                sqlite.stageDatabase(tempDb, [{ compiled, parentRevision: null }], [
                    ...orphanSqliteAudits,
                    {
                        token,
                        request_id: incremental ? input.request_id : null,
                        request_digest: incremental ? (requestDigest ?? null) : null,
                        revision,
                        base_revision: null,
                        committed: 1,
                        recorded_at: new Date().toISOString(),
                        authorization: input.authorization,
                    },
                ], [], revision);
                fs.renameSync(tempDb, sqlite.dbPath);
                tempDb = undefined;
                flushDir(dir);
                pointerTemp = path.join(dir, `.CURRENT-${token}`);
                writeFile(pointerTemp, `${SQLITE_CURRENT_SENTINEL}\n`);
                this.beforeCommit?.();
                fs.renameSync(pointerTemp, path.join(dir, 'CURRENT'));
                pointerTemp = undefined;
                flushDir(dir);
                return { revision, changed: true };
            }
            if (state.mode === 'empty') {
                const orphanDbPath = this.sqliteStore(projectId).dbPath;
                if (fs.existsSync(orphanDbPath)) {
                    if (orphanSqliteAudits.length > 0) {
                        const auditsDir = safePath(path.join(dir, 'audits'));
                        fs.mkdirSync(auditsDir, { recursive: true });
                        for (const a of orphanSqliteAudits) {
                            const target = safePath(path.join(auditsDir, `${a.token}.json`));
                            if (!fs.existsSync(target)) {
                                writeJSON(target, {
                                    revision: a.revision,
                                    base_revision: a.base_revision,
                                    authorization: a.authorization,
                                    recorded_at: a.recorded_at,
                                    ...(a.request_id !== null ? { request_id: a.request_id, request_digest: a.request_digest } : {}),
                                });
                            }
                        }
                        flushDir(auditsDir);
                    }
                    fs.unlinkSync(orphanDbPath);
                }
            }
            this.persistRevision(dir, compiled, token);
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
        };
        // Keep the actual receipt (including an older replay target) before
        // releasing the lock. An unlock failure cannot undo publication.
        let receipt, primary;
        try {
            try {
                receipt = publish();
            }
            finally {
                if (tempDb && fs.existsSync(tempDb))
                    fs.unlinkSync(safePath(tempDb));
                if (staging && fs.existsSync(staging))
                    fs.rmSync(safePath(staging), { recursive: true });
                if (pointerTemp && fs.existsSync(pointerTemp))
                    fs.unlinkSync(safePath(pointerTemp));
            }
        }
        catch (error) {
            primary = error;
            throw error;
        }
        finally {
            try {
                unlock();
            }
            catch (error) {
                const unlock_error = unlockFailure(error);
                if (!receipt) {
                    // A failed unlock is not evidence of a successful or failed COMMIT.
                    const e = primary;
                    throw new RelayError(e?.code ?? 'internal_error', e?.message ?? 'Write failed.', {
                        ...(primary instanceof RelayError ? primary.details : {}), unlock_error, retry: 'stop'
                    });
                }
                // A full write of the current stream has no new audit or publication.
                // An unchanged append instead carries a previously committed receipt.
                if (!incremental && !receipt.changed)
                    throw new RelayError('LOCK_RELEASE_FAILED', 'Full write was unchanged. No new commit. Lock release failed.', {
                        revision: receipt.revision, changed: false, commit_state: 'not_committed', phase: 'unlock', unlock_error,
                        verification: { status: 'not_requested' }, retry: 'stop'
                    });
                if (!onCompiled)
                    throw committedUnlock({ ...receipt, unlock_error, commit_state: 'committed',
                        committed_revision: receipt.committed_revision ?? receipt.revision,
                        ...(incremental ? { request_id: input.request_id, replayed: !receipt.changed } : {}),
                        verification: { status: 'not_requested' } });
                // Verified append still performs its original pinned readback.
                receipt = { ...receipt, unlock_error };
            }
        }
        return receipt;
    }
    persistRevision(dir, compiled, token) {
        let staging;
        try {
            const revision = hash(compiled.stream);
            const revisions = safePath(path.join(dir, 'revisions'));
            fs.mkdirSync(revisions, { recursive: true });
            staging = path.join(revisions, `.staging-${token}`);
            fs.mkdirSync(staging);
            writeJSON(path.join(staging, 'events.json'), compiled.stream);
            writeJSON(path.join(staging, 'manifest.json'), envelope(compiled.compiled.manifest));
            for (const name of DERIVED_INDEXES)
                if (compiled.compiled[name] !== undefined)
                    writeJSON(path.join(staging, `${name}.json`), envelope(compiled.compiled[name]));
            if (compiled.compiled.current_records) {
                const recordsDir = path.join(staging, 'records');
                fs.mkdirSync(recordsDir);
                for (const r of compiled.compiled.current_records)
                    writeJSON(path.join(recordsDir, `${r.id}.json`), envelope(r));
                flushDir(recordsDir);
            }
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
                for (const name of DERIVED_INDEXES)
                    if (compiled.compiled[name] !== undefined && canonical(readEnvelope(path.join(finalDir, `${name}.json`))) !== canonical(compiled.compiled[name]))
                        fail('CORRUPT_STORE', 'Derived query index differs from events.');
                for (const r of compiled.compiled.current_records ?? [])
                    if (canonical(readEnvelope(path.join(finalDir, 'records', `${r.id}.json`))) !== canonical(r))
                        fail('CORRUPT_STORE', 'Current record differs from events.');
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
        }
        finally {
            if (staging && fs.existsSync(staging))
                fs.rmSync(safePath(staging), { recursive: true });
        }
    }
    acquireLocks(projectId, registry, token, transient = false) {
        const acquired = [];
        const locks = [...(registry ? [path.join(this.root, 'registry.lock')] : []), path.join(this.projectDir(projectId), 'writer.lock')];
        const release = () => {
            let failure;
            for (const lock of acquired.reverse()) {
                try {
                    if (fs.existsSync(lock) && readJSON(lock).token === token)
                        fs.unlinkSync(safePath(lock));
                }
                catch (error) {
                    // Do not retry a failed unlink. Still release any other lock
                    // held by this exact owner so one project cannot strand the registry.
                    failure ??= new RelayError('LOCK_RELEASE_FAILED', 'Cannot release owned lock.', {
                        lock: path.basename(lock), code: error.code ?? 'unknown'
                    });
                }
            }
            if (failure)
                throw failure;
        };
        try {
            for (const lock of locks) {
                try {
                    const owner = { token, pid: process.pid, created_at: new Date().toISOString() };
                    if (transient)
                        fs.writeFileSync(lock, canonical(owner) + '\n', { encoding: 'utf8', flag: 'wx' });
                    else
                        writeJSON(lock, owner);
                    acquired.push(lock);
                }
                catch (error) {
                    if (error.code === 'EEXIST')
                        fail(lock.endsWith('registry.lock') ? 'REGISTRY_LOCKED' : 'WRITE_LOCKED', 'Another operation holds the lock; locks are never stolen.');
                    throw error;
                }
            }
            return release;
        }
        catch (error) {
            release();
            throw error;
        }
    }
    locked(projectId, registry, action) {
        const unlock = this.acquireLocks(projectId, registry, randomUUID());
        try {
            return action();
        }
        finally {
            unlock();
        }
    }
    authorized(value, projectId, action) {
        return normalizeAuthorization(value, projectId, action);
    }
    atomicJSON(target, value) {
        const temp = `${target}.${randomUUID()}.tmp`;
        try {
            writeJSON(temp, value);
            fs.renameSync(temp, safePath(target));
            flushDir(path.dirname(target));
        }
        finally {
            if (fs.existsSync(temp))
                fs.unlinkSync(safePath(temp));
        }
    }
    switchRevision(projectId, revision) {
        const dir = this.projectDir(projectId);
        const temp = path.join(dir, `.CURRENT-${randomUUID()}`);
        try {
            writeFile(temp, `${revision}\n`);
            this.beforeCommit?.();
            fs.renameSync(temp, safePath(path.join(dir, 'CURRENT')));
            flushDir(dir);
        }
        finally {
            if (fs.existsSync(temp))
                fs.unlinkSync(safePath(temp));
        }
    }
    loadFileRevision(projectId, revision) {
        const dir = path.join(this.projectDir(projectId), 'revisions', revision);
        const stream = readJSON(path.join(dir, 'events.json'));
        const manifest = readEnvelope(path.join(dir, 'manifest.json'));
        if (!['0.1', '0.2', '0.3'].includes(stream.schema_version) || !['0.1', '0.2', '0.3'].includes(manifest.schema_version))
            fail('UNSUPPORTED_SCHEMA', 'Unknown Memory format; no migration rule is available.');
        if (hash(stream) !== revision || stream.project_id !== projectId || manifest.project_id !== projectId || manifest.schema_version !== stream.schema_version || manifest.projection_version !== stream.projection_version)
            fail('CORRUPT_STORE', 'Revision stream, manifest, checksum or project mismatch.');
        if (stream.schema_version !== '0.1' && !READABLE_PROJECTIONS.includes(stream.projection_version ?? ''))
            fail('UNSUPPORTED_PROJECTION', 'Unknown projection version; use a compatible release.');
        return { stream, manifest };
    }
    loadRevision(projectId, revision) {
        const state = this.storageState(projectId);
        if (state.mode === 'sqlite') {
            const loaded = state.sqlite.loadRevision(revision);
            if (!['0.1', '0.2', '0.3'].includes(loaded.stream.schema_version) || !['0.1', '0.2', '0.3'].includes(loaded.manifest.schema_version))
                fail('UNSUPPORTED_SCHEMA', 'Unknown Memory format; no migration rule is available.');
            if (loaded.stream.schema_version !== '0.1' && !READABLE_PROJECTIONS.includes(loaded.stream.projection_version ?? ''))
                fail('UNSUPPORTED_PROJECTION', 'Unknown projection version; use a compatible release.');
            return loaded;
        }
        return this.loadFileRevision(projectId, revision);
    }
    verifyFileRevision(projectId, revision, stream) {
        const compiled = compile(stream);
        const dir = path.join(this.projectDir(projectId), 'revisions', revision);
        if (canonical(readEnvelope(path.join(dir, 'manifest.json'))) !== canonical(compiled.compiled.manifest))
            fail('CORRUPT_STORE', 'Stored manifest differs from the event-derived view.');
        for (const name of DERIVED_INDEXES)
            if (compiled.compiled[name] !== undefined && canonical(readEnvelope(path.join(dir, `${name}.json`))) !== canonical(compiled.compiled[name]))
                fail('CORRUPT_STORE', 'Derived query index differs from events.');
        for (const r of compiled.compiled.current_records ?? [])
            if (canonical(readEnvelope(path.join(dir, 'records', `${r.id}.json`))) !== canonical(r))
                fail('CORRUPT_STORE', 'Current record differs from events.');
        for (const m of Object.values(compiled.compiled.modules))
            if (canonical(readEnvelope(path.join(dir, 'modules', m.feature_id, `${m.module_id}.json`))) !== canonical(m))
                fail('CORRUPT_STORE', 'Stored Module differs from the event-derived view.');
        for (const [id, versions] of compiled.history)
            if (canonical(readEnvelope(path.join(dir, 'history', `${id}.json`))) !== canonical(versions))
                fail('CORRUPT_STORE', 'Stored history differs from the event-derived view.');
    }
    verifyRevision(projectId, revision, stream) {
        const state = this.storageState(projectId);
        if (state.mode === 'sqlite') {
            const verified = state.sqlite.verifyRevision(revision);
            if (canonical(verified) !== canonical(stream))
                fail('CORRUPT_STORE', 'SQLite revision stream differs from expected stream.');
            return;
        }
        this.verifyFileRevision(projectId, revision, stream);
    }
    cliEntry() {
        const entry = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './cli.ts' : './cli.js', import.meta.url));
        return { cli_version: CLI_VERSION, cli_path: comparablePath(entry) };
    }
    confirmEntry(value, savedPolicy = false) {
        const expected = this.cliEntry();
        if (!value)
            throw new RelayError('ENTRY_CONFIRMATION_REQUIRED', 'First switch the Agent/Skill entry to the new installation, verify its version, then supply entry_confirmation with a real source.', { required_entry: expected });
        const entry = obj(value, 'entry_confirmation');
        fields(entry, ['cli_version', 'cli_path', 'source_ref'], ['cli_version', 'cli_path', 'source_ref'], 'entry_confirmation');
        source(entry.source_ref, 'entry_confirmation.source_ref');
        str(entry.source_ref.quote, 'entry confirmation quote', 20000);
        const version = str(entry.cli_version, 'cli_version', 40);
        const location = str(entry.cli_path, 'cli_path', 4000);
        const samePath = path.isAbsolute(location) && (process.platform === 'win32'
            ? comparablePath(safePath(location)).toLowerCase() === expected.cli_path.toLowerCase()
            : location === expected.cli_path);
        const versionOK = /^\d+\.\d+\.\d+$/.test(version) && (savedPolicy ? compareVersions(version, '0.2.2') >= 0 && compareVersions(version, CLI_VERSION) <= 0 : version === CLI_VERSION);
        if (!samePath || !versionOK)
            throw new RelayError('ENTRY_NOT_CONFIRMED', 'Confirmation does not match this CLI installation. Switch the usual Agent/Skill entry and verify again.', { required_entry: expected });
        return entry;
    }
    compatibility(projectId, options = {}) {
        this.project(projectId);
        const state = this.storageState(projectId);
        let revision = null;
        let manifest = null;
        if (state.mode === 'sqlite') {
            const snap = state.sqlite.snapshotData();
            revision = snap.revision;
            manifest = snap.manifest;
        }
        else if (state.mode === 'file') {
            revision = state.revision;
            manifest = readEnvelope(path.join(this.projectDir(projectId), 'revisions', revision, 'manifest.json'));
        }
        if (manifest && (!['0.1', '0.2', '0.3'].includes(manifest.schema_version)))
            fail('UNSUPPORTED_SCHEMA', 'Unknown Memory format.');
        if (manifest && manifest.project_id !== projectId)
            fail('CORRUPT_STORE', 'Manifest project mismatch.');
        if (manifest && manifest.schema_version !== '0.1' && !READABLE_PROJECTIONS.includes(manifest.projection_version ?? ''))
            fail('UNSUPPORTED_PROJECTION', 'Unknown projection version.');
        const supportsStatus = manifest === null || supportsCrStatuses(manifest.projection_version);
        const needsUpgrade = !!manifest && (manifest.schema_version !== '0.3' ||
            !supportsContinuityCommands(manifest.projection_version) ||
            !manifest.legacy_write_guard ||
            (manifest.projection_version === PRE_STATUS_PROJECTION ? Boolean(options.cr_statuses) : manifest.projection_version !== PROJECTION_VERSION));
        const dir = this.projectDir(projectId);
        const policyPath = path.join(dir, 'upgrade-policy.json');
        const pausePath = path.join(dir, 'upgrade-pause.json');
        const policy = fs.existsSync(safePath(policyPath)) ? obj(readEnvelope(policyPath), 'upgrade policy') : null;
        if (policy) {
            this.authorized(policy.authorization, projectId, 'configure_upgrade');
            if (typeof policy.automatic !== 'boolean')
                fail('CORRUPT_STORE', 'Invalid automatic upgrade policy.');
        }
        const paused = fs.existsSync(safePath(pausePath));
        if (paused)
            readEnvelope(pausePath);
        return { revision, supported_history_refs: ['array_checksum', 'version_checksums'],
            history_compatibility: { ...historyCompatibility, checked: false }, capabilities: ['doctor_integrity', 'doctor_review', 'draft'],
            memory_schema: manifest?.schema_version ?? null, projection_version: manifest?.projection_version ?? null, target_schema: '0.3', target_projection: PROJECTION_VERSION, upgrade_required: !!needsUpgrade, cr_status_upgrade_required: !supportsStatus, automatic: policy?.automatic === true, entry_confirmation_present: !!policy?.entry_confirmation, required_entry: this.cliEntry(), paused, read_only: true };
    }
    recoverSqliteUnderLock(projectId) {
        const state = this.storageState(projectId);
        if (state.mode === 'sqlite' && state.sqlite.hasPendingJournal()) {
            state.sqlite.recoverDatabaseIfNeeded();
        }
    }
    configureUpgrade(projectId, request) {
        this.project(projectId);
        const r = { ...obj(request, 'upgrade policy') };
        fields(r, ['automatic', 'authorization', 'entry_confirmation'], ['automatic', 'authorization'], 'policy');
        if (typeof r.automatic !== 'boolean')
            fail('INVALID_DATA', 'automatic must be boolean.');
        r.authorization = this.authorized(r.authorization, projectId, 'configure_upgrade');
        if (r.automatic === true || r.entry_confirmation !== undefined)
            this.confirmEntry(r.entry_confirmation);
        return this.locked(projectId, false, () => {
            this.project(projectId);
            this.recoverSqliteUnderLock(projectId);
            this.compatibility(projectId);
            this.atomicJSON(path.join(this.projectDir(projectId), 'upgrade-policy.json'), envelope({ ...r, updated_at: new Date().toISOString() }));
            const pause = safePath(path.join(this.projectDir(projectId), 'upgrade-pause.json'));
            if (r.automatic && fs.existsSync(pause)) {
                fs.unlinkSync(pause);
                flushDir(this.projectDir(projectId));
            }
            return { project_id: projectId, automatic: r.automatic, memory_written: false };
        });
    }
    ensureReady(projectId, options = {}) {
        this.project(projectId);
        const initialState = this.storageState(projectId);
        if (initialState.mode === 'sqlite' && initialState.sqlite.hasPendingJournal()) {
            this.locked(projectId, false, () => this.recoverSqliteUnderLock(projectId));
        }
        const c = this.compatibility(projectId, options);
        if (!c.automatic || c.paused)
            return { ...c, upgraded: false, memory_written: false };
        const policy = readEnvelope(path.join(this.projectDir(projectId), 'upgrade-policy.json'));
        this.confirmEntry(policy.entry_confirmation, true);
        if (!c.upgrade_required)
            return { ...c, upgraded: false, memory_written: false };
        const p = this.planUpgrade(projectId);
        const result = this.upgradeWithAuthorization(projectId, { base_revision: p.base_revision, plan_id: p.plan_id, authorization: policy.authorization, entry_confirmation: policy.entry_confirmation }, true);
        return { ...this.compatibility(projectId, options), upgraded: result.changed, read_only: !result.changed, memory_written: result.changed, backup_id: result.backup_id };
    }
    upgradeCandidate(projectId) {
        const revision = this.current(projectId);
        if (!revision)
            fail('NO_MEMORY', 'No committed Memory needs migration.');
        const previous = this.loadRevision(projectId, revision);
        const guard = { id: `compatibility-${hash({ projectId, revision }).slice(0, 40)}`, type: 'compatibility_guard', minimum_cli_version: '0.6.0', source_ref: { uri: 'relay:compatibility', anchor: `original-revision:${revision}` } };
        const needsGuard = previous.stream.projection_version !== PROJECTION_VERSION && previous.stream.projection_version !== PRE_INCREMENTAL_PROJECTION && !previous.stream.events.some(e => e.type === 'compatibility_guard');
        const stream = { ...previous.stream, schema_version: '0.3', projection_version: PROJECTION_VERSION, events: [...previous.stream.events, ...(needsGuard ? [guard] : [])] };
        if (Buffer.byteLength(canonical(stream), 'utf8') > STREAM_BYTES)
            fail('STREAM_TOO_LARGE', 'Migration metadata would exceed cumulative capacity; old Memory is retained.');
        const compiled = compile(stream);
        if (canonical(compiled.compiled.manifest.active_requirements.map(({ id, feature_id, module_id }) => ({ id, feature_id, module_id }))) !== canonical(previous.manifest.active_requirements.map(({ id, feature_id, module_id }) => ({ id, feature_id, module_id }))))
            fail('MIGRATION_INVARIANT', 'Migration would change active CR IDs or scopes.');
        this.verifyRevision(projectId, revision, previous.stream);
        return { revision, previous, compiled, guard_event_id: needsGuard ? guard.id : null };
    }
    planUpgrade(projectId) {
        this.project(projectId);
        const { revision, previous, compiled } = this.upgradeCandidate(projectId);
        const target = hash(compiled.stream);
        const plan = { project_id: projectId, base_revision: revision, target_revision: target, from_schema: previous.stream.schema_version, to_schema: '0.3', projection_version: PROJECTION_VERSION, events: compiled.stream.events.length, current_requirements: compiled.compiled.manifest.active_requirements.length, unknown_effective_dates: Object.values(compiled.compiled.modules).flatMap(m => m.requirements).filter(r => r.effective_at === null).length, old_event_content_preserved: true, source_uris_preserved: true, required_entry: this.cliEntry(), entry_confirmation_required: true, instructions: ['First switch the Agent/Skill entry to this CLI path and verify its version.', 'Confirm that no other Agent continues using an old installation.'], changed: target !== revision, identity_mapping: { total: compiled.compiled.manifest.requirement_versions.length, sample: compiled.compiled.manifest.requirement_versions.slice(0, 3), derivation: 'explicit replacement chains only' }, lifecycle: { total: Object.values(compiled.compiled.modules).reduce((n, m) => n + (m.lifecycle?.items.length ?? 0), 0), pending: Object.values(compiled.compiled.modules).flatMap(m => m.lifecycle?.items ?? []).filter(i => i.status === 'needs_review').length, follow_up: 'Use reviews with an explicit Feature/Module after migration.' } };
        return { ...plan, plan_id: hash(plan), memory_written: false };
    }
    upgrade(projectId, request) { return this.upgradeWithAuthorization(projectId, request, false); }
    upgradeWithAuthorization(projectId, request, automatic) {
        this.project(projectId);
        const r = { ...obj(request, 'upgrade') };
        fields(r, ['base_revision', 'plan_id', 'authorization', 'entry_confirmation'], ['base_revision', 'plan_id', 'authorization'], 'upgrade');
        r.authorization = this.authorized(r.authorization, projectId, automatic ? 'configure_upgrade' : 'upgrade_memory');
        this.confirmEntry(r.entry_confirmation, automatic);
        if (typeof r.plan_id !== 'string' || !REVISION.test(r.plan_id))
            fail('STALE_PLAN', 'plan_id must be the SHA-256 from upgrade-plan.');
        return this.locked(projectId, false, () => {
            this.project(projectId);
            this.recoverSqliteUnderLock(projectId);
            if (automatic) {
                const policy = readEnvelope(path.join(this.projectDir(projectId), 'upgrade-policy.json'));
                if (!policy.automatic || canonical(this.authorized(policy.authorization, projectId, 'configure_upgrade')) !== canonical(r.authorization))
                    fail('STALE_POLICY', 'Upgrade policy changed; retry preflight.');
            }
            const receiptPath = safePath(path.join(this.projectDir(projectId), 'backups', `upgrade-${r.plan_id}.json`));
            if (fs.existsSync(receiptPath)) {
                const receipt = obj(readEnvelope(receiptPath), 'upgrade receipt');
                if (receipt.kind === 'upgrade' && receipt.project_id === projectId && receipt.plan_id === r.plan_id && receipt.before_revision === r.base_revision && receipt.after_revision === this.current(projectId) && canonical(receipt.authorization) === canonical(r.authorization)) {
                    const target = this.loadRevision(projectId, receipt.after_revision);
                    this.verifyRevision(projectId, receipt.after_revision, target.stream);
                    return { revision: receipt.after_revision, changed: false, backup_id: `upgrade-${r.plan_id}` };
                }
            }
            const plan = this.planUpgrade(projectId);
            if (r.base_revision !== plan.base_revision)
                this.revisionConflict(plan.base_revision);
            if (r.plan_id !== plan.plan_id)
                fail('STALE_PLAN', 'Upgrade preview changed; run upgrade-plan again.');
            if (!plan.changed) {
                const pause = safePath(path.join(this.projectDir(projectId), 'upgrade-pause.json'));
                if (fs.existsSync(pause)) {
                    fs.unlinkSync(pause);
                    flushDir(this.projectDir(projectId));
                }
                return { revision: plan.base_revision, changed: false, backup_id: null };
            }
            const { previous, compiled, guard_event_id } = this.upgradeCandidate(projectId);
            const dir = this.projectDir(projectId);
            const backupId = `upgrade-${plan.plan_id}`;
            const backupDir = safePath(path.join(dir, 'backups'));
            fs.mkdirSync(backupDir, { recursive: true });
            const backupPath = path.join(backupDir, `${backupId}.json`);
            const backupPayload = { kind: 'upgrade', project_id: projectId, before_revision: plan.base_revision, after_revision: plan.target_revision, plan_id: plan.plan_id, guard_event_id, recorded_at: new Date().toISOString(), authorization: r.authorization, entry_confirmation: r.entry_confirmation };
            // Immutable source revision is the retained backup; this durable receipt pins its exact hash.
            if (!fs.existsSync(backupPath)) {
                writeJSON(backupPath, envelope(backupPayload));
                flushDir(backupDir);
            }
            else {
                const b = obj(readEnvelope(backupPath), 'backup');
                if (b.before_revision !== plan.base_revision || b.after_revision !== plan.target_revision)
                    fail('CORRUPT_STORE', 'Backup does not match migration.');
            }
            const state = this.storageState(projectId);
            if (state.mode === 'sqlite') {
                state.sqlite.commitUpgradeInSqlite({
                    baseRevision: plan.base_revision,
                    targetRevision: plan.target_revision,
                    backupId,
                    backupPayload: obj(readEnvelope(backupPath), 'backup'),
                    compiled,
                    beforeCommit: this.beforeCommit,
                });
            }
            else {
                const sqlite = this.sqliteStore(projectId);
                let reuseExistingDb = false;
                if (fs.existsSync(sqlite.dbPath)) {
                    const orphan = sqlite.inspectOrphanDatabase(sqlite.dbPath);
                    if (orphan.currentRevision === plan.target_revision &&
                        orphan.revisions.includes(plan.base_revision) &&
                        orphan.backupIds.includes(backupId)) {
                        reuseExistingDb = true;
                    }
                }
                else if (sqlite.hasPendingJournal(sqlite.dbPath)) {
                    sqlite.recoverDatabaseIfNeeded(sqlite.dbPath);
                }
                if (!reuseExistingDb) {
                    const { revisionsToImport, auditsToImport, backupsToImport } = this.collectLegacyMigrationData(projectId, plan.base_revision, previous.stream, compiled);
                    const tempDb = safePath(path.join(dir, `.memory-${randomUUID()}.db`));
                    try {
                        sqlite.stageDatabase(tempDb, revisionsToImport, auditsToImport, backupsToImport, plan.target_revision);
                        fs.renameSync(tempDb, sqlite.dbPath);
                        flushDir(dir);
                    }
                    finally {
                        if (fs.existsSync(tempDb))
                            fs.unlinkSync(tempDb);
                    }
                }
                this.switchRevision(projectId, SQLITE_CURRENT_SENTINEL);
            }
            const pause = safePath(path.join(dir, 'upgrade-pause.json'));
            if (fs.existsSync(pause)) {
                fs.unlinkSync(pause);
                flushDir(dir);
            }
            return { revision: plan.target_revision, changed: true, backup_id: backupId };
        });
    }
    collectLegacyMigrationData(projectId, baseRevision, baseStream, targetCompiled) {
        const dir = this.projectDir(projectId);
        const candidateStreams = new Map();
        candidateStreams.set(baseRevision, baseStream);
        const baseEventCanonicals = baseStream.events.map(canonical);
        const prefixOfBase = new Set([baseRevision]);
        const fullProjectionRevs = new Set([baseRevision]);
        const tryLoadCommittedFileStream = (rev) => {
            if (!REVISION.test(rev))
                return null;
            const existing = candidateStreams.get(rev);
            if (existing)
                return existing;
            const eventsPath = path.join(dir, 'revisions', rev, 'events.json');
            if (!fs.existsSync(safePath(eventsPath)))
                return null;
            const loaded = readJSON(eventsPath);
            if (hash(loaded) !== rev || loaded.project_id !== projectId)
                fail('CORRUPT_STORE', `Corrupt historical revision ${rev} during migration.`);
            return loaded;
        };
        const auditsToImport = [];
        const auditsDir = safePath(path.join(dir, 'audits'));
        if (fs.existsSync(auditsDir)) {
            for (const name of fs.readdirSync(auditsDir).sort()) {
                if (!name.endsWith('.json'))
                    continue;
                const receipt = obj(readJSON(path.join(auditsDir, name)), 'audit');
                const token = name.slice(0, -5);
                const rev = typeof receipt.revision === 'string' ? receipt.revision : '';
                if (!REVISION.test(rev))
                    fail('CORRUPT_STORE', 'Invalid audit receipt revision.');
                let committed = 0;
                const sub = tryLoadCommittedFileStream(rev);
                if (sub) {
                    candidateStreams.set(rev, sub);
                    if (prefixOfBase.has(rev)) {
                        committed = 1;
                    }
                    else if (sub.events.length <= baseEventCanonicals.length &&
                        sub.events.every((e, i) => canonical(e) === baseEventCanonicals[i])) {
                        committed = 1;
                        prefixOfBase.add(rev);
                    }
                }
                auditsToImport.push({
                    token,
                    request_id: typeof receipt.request_id === 'string' ? receipt.request_id : null,
                    request_digest: typeof receipt.request_digest === 'string' ? receipt.request_digest : null,
                    revision: rev,
                    base_revision: typeof receipt.base_revision === 'string' ? receipt.base_revision : null,
                    committed,
                    recorded_at: typeof receipt.recorded_at === 'string' ? receipt.recorded_at : new Date().toISOString(),
                    authorization: receipt.authorization ?? null,
                });
            }
        }
        const backupsToImport = [];
        const backupsDir = safePath(path.join(dir, 'backups'));
        if (fs.existsSync(backupsDir)) {
            for (const name of fs.readdirSync(backupsDir).sort()) {
                if (!name.endsWith('.json') || !name.startsWith('upgrade-'))
                    continue;
                const backupId = name.slice(0, -5);
                const b = obj(readEnvelope(path.join(backupsDir, name)), 'upgrade backup');
                if (b.kind !== 'upgrade' || b.project_id !== projectId || typeof b.before_revision !== 'string' || typeof b.after_revision !== 'string') {
                    fail('CORRUPT_STORE', 'Invalid upgrade backup in backups directory.');
                }
                backupsToImport.push({
                    backup_id: backupId,
                    kind: 'upgrade',
                    before_revision: b.before_revision,
                    after_revision: b.after_revision,
                    payload: b,
                });
                for (const refRev of [b.before_revision, b.after_revision]) {
                    fullProjectionRevs.add(refRev);
                    const sub = tryLoadCommittedFileStream(refRev);
                    if (sub) {
                        candidateStreams.set(refRev, sub);
                        if (!prefixOfBase.has(refRev) &&
                            sub.events.length <= baseEventCanonicals.length &&
                            sub.events.every((e, i) => canonical(e) === baseEventCanonicals[i])) {
                            prefixOfBase.add(refRev);
                        }
                    }
                }
            }
        }
        // Order collected historical revisions by event count so prefix lineage chains naturally.
        // Only baseRevision and backup-referenced revisions need full compiled views; historical audit revisions store delta streams only!
        const ordered = [...candidateStreams.entries()].sort((a, b) => a[1].events.length - b[1].events.length);
        const revisionsToImport = [];
        let lastMainPrefixRev = null;
        for (let i = 0; i < ordered.length; i++) {
            const [rev, st] = ordered[i];
            let parentRev = null;
            let prefixVerified = false;
            if (prefixOfBase.has(rev)) {
                parentRev = lastMainPrefixRev;
                prefixVerified = parentRev !== null;
                lastMainPrefixRev = rev;
            }
            else {
                for (let j = i - 1; j >= 0; j--) {
                    const [prevRev, prevSt] = ordered[j];
                    if (prevSt.events.length <= st.events.length &&
                        prevSt.events.every((ev, idx) => canonical(ev) === canonical(st.events[idx]))) {
                        parentRev = prevRev;
                        prefixVerified = true;
                        break;
                    }
                }
            }
            if (fullProjectionRevs.has(rev)) {
                const comp = rev === baseRevision ? compile(baseStream) : compile(st);
                revisionsToImport.push({ kind: 'full', compiled: comp, parentRevision: parentRev, prefixVerified });
            }
            else {
                // Validate historical stream is well-formed (or compilable if needed); stream hash was already verified on load
                revisionsToImport.push({ kind: 'stream_only', stream: st, parentRevision: parentRev, prefixVerified });
            }
        }
        const targetRev = hash(targetCompiled.stream);
        if (!candidateStreams.has(targetRev) || !fullProjectionRevs.has(targetRev)) {
            revisionsToImport.push({ kind: 'full', compiled: targetCompiled, parentRevision: baseRevision, prefixVerified: true });
        }
        return { revisionsToImport, auditsToImport, backupsToImport };
    }
    rollbackUpgrade(projectId, request) {
        this.project(projectId);
        const r = { ...obj(request, 'rollback') };
        fields(r, ['backup_id', 'base_revision', 'authorization'], ['backup_id', 'base_revision', 'authorization'], 'rollback');
        r.authorization = this.authorized(r.authorization, projectId, 'rollback_upgrade');
        const backupId = validId(r.backup_id, 'backup_id');
        return this.locked(projectId, false, () => {
            this.project(projectId);
            this.recoverSqliteUnderLock(projectId);
            const dir = this.projectDir(projectId);
            const state = this.storageState(projectId);
            const backupFile = safePath(path.join(dir, 'backups', `${backupId}.json`));
            const rawBackup = fs.existsSync(backupFile)
                ? obj(readEnvelope(backupFile), 'backup')
                : state.mode === 'sqlite' ? state.sqlite.readBackup(backupId) : null;
            if (!rawBackup)
                fail('CORRUPT_STORE', `Missing migration backup ${backupId}.`);
            const b = obj(rawBackup, 'backup');
            if (b.kind !== 'upgrade' || b.project_id !== projectId || typeof b.before_revision !== 'string' || !REVISION.test(b.before_revision) || typeof b.after_revision !== 'string' || !REVISION.test(b.after_revision))
                fail('CORRUPT_STORE', 'Invalid migration backup.');
            const revision = this.current(projectId);
            if (r.base_revision !== revision)
                this.revisionConflict(revision);
            if (revision !== b.after_revision)
                fail('ROLLBACK_HAS_NEW_WRITES', 'CURRENT changed after migration. Keep the newer Memory; direct rollback could discard progress.');
            const old = this.loadRevision(projectId, b.before_revision);
            const current = this.loadRevision(projectId, b.after_revision);
            this.verifyRevision(projectId, b.before_revision, old.stream);
            this.verifyRevision(projectId, b.after_revision, current.stream);
            const extra = current.stream.events.slice(old.stream.events.length);
            if (canonical(old.stream.events) !== canonical(current.stream.events.slice(0, old.stream.events.length)) || (extra.length && !(extra.length === 1 && extra[0].type === 'compatibility_guard' && extra[0].id === b.guard_event_id)))
                fail('ROLLBACK_HAS_NEW_WRITES', 'Rollback would discard or change business events.');
            const beforeIsLegacyFile = old.stream.schema_version !== '0.3' || old.stream.projection_version !== PRE_INCREMENTAL_PROJECTION && old.stream.projection_version !== PROJECTION_VERSION;
            if (state.mode === 'sqlite' && beforeIsLegacyFile) {
                const ensureLegacyRevisionOnDisk = (rev, stream) => {
                    const revDir = safePath(path.join(dir, 'revisions', rev));
                    if (fs.existsSync(revDir)) {
                        this.verifyFileRevision(projectId, rev, stream);
                    }
                    else {
                        this.persistRevision(dir, compile(stream), randomUUID());
                        this.verifyFileRevision(projectId, rev, stream);
                    }
                };
                ensureLegacyRevisionOnDisk(b.before_revision, old.stream);
                const backupDir = safePath(path.join(dir, 'backups'));
                fs.mkdirSync(backupDir, { recursive: true });
                if (!fs.existsSync(backupFile)) {
                    this.atomicJSON(backupFile, envelope(b));
                }
                for (const bk of state.sqlite.exportBackups()) {
                    const bkFile = safePath(path.join(backupDir, `${bk.backup_id}.json`));
                    if (!fs.existsSync(bkFile)) {
                        this.atomicJSON(bkFile, envelope(bk.payload));
                    }
                    else {
                        const existingBk = obj(readEnvelope(bkFile), 'backup');
                        if (existingBk.before_revision !== bk.before_revision || existingBk.after_revision !== bk.after_revision) {
                            fail('CORRUPT_STORE', 'On-disk backup does not match SQLite backup.');
                        }
                    }
                    if (bk.backup_id !== backupId) {
                        for (const refRev of [bk.before_revision, bk.after_revision]) {
                            if (state.sqlite.hasRevision(refRev)) {
                                const refStream = state.sqlite.exportStream(refRev).stream;
                                if (refStream.schema_version !== '0.3' || refStream.projection_version !== PRE_INCREMENTAL_PROJECTION && refStream.projection_version !== PROJECTION_VERSION) {
                                    ensureLegacyRevisionOnDisk(refRev, refStream);
                                }
                            }
                        }
                    }
                }
                flushDir(backupDir);
                const exportedAudits = state.sqlite.exportAuditReceipts();
                const auditsDir = safePath(path.join(dir, 'audits'));
                if (exportedAudits.length > 0) {
                    fs.mkdirSync(auditsDir, { recursive: true });
                }
                for (const a of exportedAudits) {
                    const auditFile = safePath(path.join(auditsDir, `${a.token}.json`));
                    const expectedReceipt = a.token === 'registration'
                        ? {
                            revision: a.revision,
                            base_revision: a.base_revision,
                            ...(a.request_digest !== null ? { request_digest: a.request_digest } : {}),
                            authorization: a.authorization,
                            recorded_at: a.recorded_at,
                        }
                        : {
                            revision: a.revision,
                            base_revision: a.base_revision,
                            authorization: a.authorization,
                            recorded_at: a.recorded_at,
                            ...(a.request_id !== null ? { request_id: a.request_id, request_digest: a.request_digest } : {}),
                        };
                    if (!fs.existsSync(auditFile)) {
                        this.atomicJSON(auditFile, expectedReceipt);
                    }
                    else {
                        const existingReceipt = obj(readJSON(auditFile), 'audit');
                        if (existingReceipt.revision !== a.revision ||
                            (existingReceipt.request_id ?? null) !== a.request_id ||
                            (existingReceipt.request_digest ?? null) !== a.request_digest) {
                            fail('CORRUPT_STORE', `On-disk audit receipt ${a.token}.json differs from SQLite audit_log.`);
                        }
                    }
                    if (a.token !== 'registration' && state.sqlite.hasRevision(a.revision)) {
                        const auditStream = state.sqlite.exportStream(a.revision).stream;
                        ensureLegacyRevisionOnDisk(a.revision, auditStream);
                    }
                }
                if (fs.existsSync(auditsDir)) {
                    for (const name of fs.readdirSync(auditsDir).sort()) {
                        if (!name.endsWith('.json') || name === 'registration.json')
                            continue;
                        const onDisk = obj(readJSON(path.join(auditsDir, name)), 'audit');
                        if (typeof onDisk.revision === 'string' && state.sqlite.hasRevision(onDisk.revision)) {
                            const auditStream = state.sqlite.exportStream(onDisk.revision).stream;
                            ensureLegacyRevisionOnDisk(onDisk.revision, auditStream);
                        }
                    }
                    flushDir(auditsDir);
                }
                this.atomicJSON(path.join(dir, 'upgrade-pause.json'), envelope({ revision: b.before_revision, backup_id: backupId, authorization: r.authorization }));
                this.switchRevision(projectId, b.before_revision);
                if (fs.existsSync(state.sqlite.dbPath))
                    fs.unlinkSync(state.sqlite.dbPath);
                flushDir(dir);
                return { revision: b.before_revision, changed: true, automatic_upgrade_paused: true };
            }
            this.atomicJSON(path.join(dir, 'upgrade-pause.json'), envelope({ revision: b.before_revision, backup_id: backupId, authorization: r.authorization }));
            if (state.mode === 'sqlite') {
                state.sqlite.switchCurrentRevisionInSqlite(b.before_revision, this.beforeCommit);
            }
            else {
                this.switchRevision(projectId, b.before_revision);
            }
            return { revision: b.before_revision, changed: true, automatic_upgrade_paused: true };
        });
    }
    // One explicit catch-up batch uses the existing policy authorization and
    // the same budgets as a daily batch. It cannot enable a disabled policy.
    runMaintenance(projectId) {
        this.project(projectId);
        return this.locked(projectId, false, () => {
            this.project(projectId);
            const settings = this.activeMaintenancePolicy(projectId);
            if (!settings)
                fail('MAINTENANCE_DISABLED', 'Enable a maintenance policy with manage_project authorization first.');
            const state = this.storageState(projectId);
            if (state.mode !== 'sqlite')
                fail('UPGRADE_REQUIRED', 'Maintenance requires a SQLite project.');
            this.recoverSqliteUnderLock(projectId);
            return { project_id: projectId, maintenance: state.sqlite.maintain(settings, true), business_written: false };
        });
    }
    maintenancePolicy(projectId, value) {
        this.project(projectId);
        const file = safePath(path.join(this.projectDir(projectId), 'maintenance-policy.json'));
        const load = () => fs.existsSync(file) ? obj(readEnvelope(file), 'maintenance policy') : null;
        if (value === undefined)
            return { policy: load()?.policy ?? null, memory_written: false };
        const { authorization, ...settings } = obj(value, 'policy');
        const auth = this.authorized(authorization, projectId, 'manage_project');
        return this.locked(projectId, false, () => {
            this.project(projectId);
            const current = settings.state === 'revoked' ? null : load();
            const next = policy({ ...current?.policy, ...settings });
            if (!Object.hasOwn(settings, 'state'))
                fail('INVALID_DATA', 'Policy state is required.');
            this.atomicJSON(file, envelope({ policy: next, authorization: auth, recorded_at: new Date().toISOString() }));
            return { policy: next, memory_written: false };
        });
    }
    activeMaintenancePolicy(projectId) {
        const file = safePath(path.join(this.projectDir(projectId), 'maintenance-policy.json'));
        if (!fs.existsSync(file))
            return;
        const input = obj(readEnvelope(file), 'maintenance policy');
        const settings = policy(input.policy);
        if (settings.state !== 'enabled')
            return;
        this.authorized(input.authorization, projectId, 'manage_project');
        return settings;
    }
    daily(projectId, sqlite) {
        try {
            const settings = this.activeMaintenancePolicy(projectId);
            if (settings)
                return sqlite.maintain(settings);
        }
        catch (e) {
            return { status: 'failed', code: e.code ?? 'MAINTENANCE_FAILED' };
        }
    }
    planCompact(projectId, request = {}) {
        this.project(projectId);
        const input = obj(request, 'compact plan');
        fields(input, ['prune_legacy_layout', 'no_vacuum'], [], 'compact plan');
        if (input.no_vacuum !== undefined && typeof input.no_vacuum !== 'boolean')
            fail('INVALID_DATA', 'no_vacuum must be boolean.');
        if (input.prune_legacy_layout !== undefined && typeof input.prune_legacy_layout !== 'boolean') {
            fail('INVALID_DATA', 'prune_legacy_layout must be boolean.');
        }
        const pruneLegacy = input.prune_legacy_layout === true;
        const state = this.storageState(projectId);
        if (state.mode !== 'sqlite') {
            fail('UPGRADE_REQUIRED', 'Upgrade to the SQLite Memory projection before running compact-plan or compact.');
        }
        const info = state.sqlite.inspectCompaction(pruneLegacy);
        const consequences = [];
        if (info.legacyRollbackWindowOpen && pruneLegacy) {
            consequences.push(`Removes on-disk legacy directory revisions/${info.protectedLegacyRevision} and legacy audits/*.json while the pre-write rollback window is open. Older <=0.5.0 CLIs cannot open this store directly unless rollback-upgrade is run in >=0.6.0 first to reconstruct revisions/ and audits/ from memory.db.`);
        }
        else if (info.legacyRollbackWindowOpen) {
            consequences.push(`Retains on-disk legacy directory revisions/${info.protectedLegacyRevision} and legacy audits/*.json while the pre-write rollback window remains open; rollback-upgrade in >=0.6.0 also reconstructs any pruned historical audit revision snapshots before handing back to <=0.5.0.`);
        }
        const summary = {
            project_id: projectId,
            base_revision: info.currentRevision,
            prune_legacy_layout: pruneLegacy,
            lossless: true,
            pinned_revisions: { total: info.pinnedRevisions.length, sample: info.pinnedRevisions.slice(0, 5) },
            removable_db_revisions: info.removableDbRevisions.length,
            unreferenced_blobs: info.unreferencedBlobCount,
            legacy_rollback_window_open: info.legacyRollbackWindowOpen,
            retained_legacy_revision: info.legacyRollbackWindowOpen && !pruneLegacy ? info.protectedLegacyRevision : null,
            removable_legacy_revisions: info.removableLegacyRevisionDirs.length,
            removable_legacy_audits: info.removableLegacyAuditFiles.length,
            estimated_legacy_reclaim_bytes: info.estimatedLegacyBytes,
            db_bytes_before: info.dbBytesBefore, no_vacuum: input.no_vacuum === true,
            logical_reclaimable_bytes: info.logicalBytes, new_baseline_bytes: info.newBaselineBytes,
            net_logical_reclaimable_bytes: info.logicalBytes - info.newBaselineBytes, actual_db_shrink_bytes: null,
            freelist_bytes_before: info.freeBytes, prunable_projection_revisions: info.prunableProjectionRevisions.length,
            protected_digest: hash([info.fullPinnedRevisions, info.streamOnlyPinnedRevisions, info.prunableProjectionRevisions]),
            consequences,
        };
        return { ...summary, plan_id: hash(summary), memory_written: false };
    }
    compact(projectId, request) {
        this.project(projectId);
        const r = { ...obj(request, 'compact') };
        fields(r, ['base_revision', 'plan_id', 'prune_legacy_layout', 'no_vacuum', 'authorization'], ['base_revision', 'plan_id', 'authorization'], 'compact');
        if (r.prune_legacy_layout !== undefined && typeof r.prune_legacy_layout !== 'boolean') {
            fail('INVALID_DATA', 'prune_legacy_layout must be boolean.');
        }
        const pruneLegacy = r.prune_legacy_layout === true;
        r.authorization = this.authorized(r.authorization, projectId, 'manage_project');
        if (typeof r.plan_id !== 'string' || !REVISION.test(r.plan_id)) {
            fail('STALE_PLAN', 'plan_id must be the SHA-256 from compact-plan.');
        }
        return this.locked(projectId, false, () => {
            this.project(projectId);
            this.recoverSqliteUnderLock(projectId);
            const plan = this.planCompact(projectId, { prune_legacy_layout: pruneLegacy, no_vacuum: r.no_vacuum });
            if (r.base_revision !== plan.base_revision)
                this.revisionConflict(plan.base_revision);
            if (r.plan_id !== plan.plan_id)
                fail('STALE_PLAN', 'Store state or compaction options changed since preview; run compact-plan again.');
            const result = this.sqliteStore(projectId).executeCompaction(pruneLegacy, this.beforeCommit, r.no_vacuum === true);
            return { project_id: projectId, ...result, lossless: true };
        });
    }
    changeData(projectId, request) {
        this.project(projectId);
        const input = obj(request, 'change plan');
        fields(input, ['change', 'cursor', 'max_bytes'], ['change'], 'change plan');
        if (this.compatibility(projectId).upgrade_required)
            fail('UPGRADE_REQUIRED', 'Switch CLI entry and upgrade before lifecycle changes.');
        const current = this.exportStream(projectId);
        if (!current.stream || !current.revision)
            fail('NO_MEMORY', 'No committed Memory.');
        const before = compile(current.stream), c = obj(input.change, 'change');
        const operation = str(c.operation, 'operation');
        source(c.source_ref, 'change.source_ref');
        const common = { id: `change-${hash({ revision: current.revision, change: c }).slice(0, 40)}`, recorded_at: new Date().toISOString(), source_ref: c.source_ref };
        let event;
        if (operation === 'amend_routing' || operation === 'revise_requirement') {
            fields(c, ['operation', 'requirement_key', 'expected_version_id', 'patch', 'reason', 'source_ref'], ['operation', 'requirement_key', 'expected_version_id', 'patch', 'reason', 'source_ref'], 'change');
            str(c.reason, 'reason', 4000);
            const key = validId(c.requirement_key, 'requirement_key');
            const row = before.compiled.manifest.active_requirements.find(r => r.requirement_key === key);
            if (!row || row.id !== c.expected_version_id)
                fail('STALE_REQUIREMENT', 'Key and expected current version must match this project.');
            const old = before.compiled.modules[moduleKey(row.feature_id, row.module_id)].requirements.find(r => r.id === row.id);
            const patch = obj(c.patch, 'patch');
            if (operation === 'amend_routing') {
                fields(patch, ['concept_groups', 'min_groups'], ['concept_groups', 'min_groups'], 'routing patch');
                event = { ...common, type: 'amend_requirement_routing', requirement_id: old.id, expected_routing_digest: routingDigest(old), ...patch, reason: c.reason };
            }
            else {
                fields(patch, ['statement', 'acceptance', 'authority', 'source_ref', 'concept_groups', 'min_groups', 'effective_at', 'effective_source_ref'], ['statement', 'acceptance', 'authority', 'source_ref', 'effective_at'], 'requirement patch');
                const { requirement_key: _key, version_number: _version, effective_source_ref: _time, ...base } = old;
                event = { ...common, type: 'replace_requirement', replaces: old.id, change_reason: c.reason, requirement: { ...base, ...patch, id: `cr-${hash({ revision: current.revision, change: c }).slice(0, 40)}` } };
            }
        }
        else {
            const allowed = ['record_requirement_relation', 'review_requirement_relation', 'retire_requirement_relation', 'review_prior_work', 'review_association', 'record_question', 'transition_question'];
            if (!allowed.includes(operation))
                fail('INVALID_EVENT', 'Unsupported change operation.');
            for (const field of ['id', 'type', 'recorded_at', 'at'])
                if (field in c)
                    fail('INVALID_DATA', `${field} is generated by change-prepare, not accepted in change.`);
            const { operation: _operation, ...payload } = c;
            if (operation === 'record_question' && payload.question && typeof payload.question === 'object' && !Array.isArray(payload.question) && !('project_id' in payload.question)) {
                payload.question = { ...payload.question, project_id: projectId };
            }
            event = { ...payload, ...common, type: operation };
        }
        const candidate = { ...current.stream, events: [...current.stream.events, event] };
        if (Buffer.byteLength(canonical(candidate), 'utf8') > STREAM_BYTES)
            fail('STREAM_TOO_LARGE', 'Change exceeds cumulative event capacity; Memory was retained.');
        const after = compile(candidate);
        const oldItems = new Map(Object.values(before.compiled.modules).flatMap(m => m.lifecycle?.items ?? []).map(i => [i.id, canonical(i)]));
        const afterItems = Object.values(after.compiled.modules).flatMap(m => m.lifecycle?.items ?? []);
        const impacts = afterItems.filter(i => oldItems.get(i.id) !== canonical(i));
        const afterIds = new Set(afterItems.map(i => i.id)), removed = [...oldItems.keys()].filter(id => !afterIds.has(id));
        const oldQuestions = new Map((before.compiled.questions ?? []).map(q => [q.id, canonical(q)]));
        const questionImpacts = (after.compiled.questions ?? []).filter(q => oldQuestions.get(q.id) !== canonical(q)).map(q => ({ id: q.id, status: q.status, version_changed: q.version_changed, current_version_id: q.current_version_id }));
        const planId = hash({ projectId, revision: current.revision, change: c });
        const result = this.lifecyclePage(impacts, { project_id: projectId, base_revision: current.revision, plan_id: planId, operation, question_impacts: { total: questionImpacts.length, sample: questionImpacts.slice(0, 3) }, change_summary: { requirement_key: c.requirement_key ?? null, expected_version_id: c.expected_version_id ?? null, record_id: c.record_id ?? c.state_id ?? c.relation_id ?? null, changed_fields: c.patch ? Object.keys(obj(c.patch, 'patch')) : [], source_ref: { uri: c.source_ref.uri, anchor: c.source_ref.anchor } }, removed_items: { total: removed.length, sample: removed.slice(0, 3) }, new_version_id: event.type === 'replace_requirement' ? event.requirement.id : null, default_policy: 'needs_review', verification_inherited: false, memory_written: false }, input, planId);
        return { plan: result, event, current, planId };
    }
    planChange(projectId, request) { return this.changeData(projectId, request).plan; }
    prepareChange(projectId, request) {
        const input = { ...obj(request, 'change prepare') };
        fields(input, ['change', 'request_id', 'base_revision', 'plan_id', 'authorization'], ['change', 'request_id', 'base_revision', 'plan_id', 'authorization'], 'change prepare');
        const requestId = validId(input.request_id, 'request_id');
        input.authorization = this.authorized(input.authorization, projectId, 'write_memory');
        const { event, current, planId } = this.changeData(projectId, { change: input.change });
        if (input.base_revision !== current.revision)
            this.revisionConflict(current.revision);
        if (input.plan_id !== planId)
            fail('STALE_PLAN', 'Change or Memory differs from preview; rerun change-plan.');
        return { request_id: requestId, base_revision: current.revision, authorization: input.authorization, events: [event] };
    }
    lifecyclePage(items, summary, input, key) {
        const budget = input.max_bytes ?? 16384;
        if (!Number.isSafeInteger(budget) || budget < 512 || budget > 65536)
            fail('INVALID_BUDGET', 'max_bytes must be 512–65536.');
        let offset = 0;
        if (input.cursor !== undefined) {
            const cursor = str(input.cursor, 'cursor', 512);
            let decoded;
            try {
                decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
            }
            catch {
                fail('INVALID_CURSOR', 'Malformed lifecycle cursor.');
            }
            if (decoded.key !== key || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0 || decoded.offset >= items.length)
                fail('INVALID_CURSOR', 'Cursor belongs to another revision, plan or filter. Restart the query.');
            offset = decoded.offset;
        }
        const compact = (i) => ({ ...i, source_ref: { uri: i.source_ref.uri, anchor: i.source_ref.anchor }, ...(i.review_source_ref ? { review_source_ref: { uri: i.review_source_ref.uri, anchor: i.review_source_ref.anchor } } : {}) });
        const selected = items.slice(offset, offset + 20).map(compact);
        const make = () => ({ ...summary, total: items.length, pending: items.filter(i => i.status === 'needs_review').length, items: selected, next_cursor: offset + selected.length < items.length ? Buffer.from(JSON.stringify({ key, offset: offset + selected.length })).toString('base64url') : null });
        while (Buffer.byteLength(JSON.stringify(make())) > budget && selected.length)
            selected.pop();
        const result = make();
        if ((!selected.length && offset < items.length) || Buffer.byteLength(JSON.stringify(result)) > budget)
            fail('BUDGET_TOO_SMALL', 'A lifecycle item cannot fit this budget; increase max_bytes.');
        return result;
    }
    reviews(projectId, request) {
        const input = obj(request, 'reviews');
        fields(input, ['feature_id', 'module_id', 'requirement_key', 'kind', 'cursor', 'max_bytes'], ['feature_id', 'module_id'], 'reviews');
        const feature = validId(input.feature_id, 'feature_id'), module = validId(input.module_id, 'module_id');
        if (input.kind !== undefined)
            member(input.kind, ['prior_work', 'association', 'relation', 'text_reference'], 'kind');
        const snapshot = this.snapshot(projectId);
        if (snapshot.manifest?.schema_version !== '0.3')
            fail('UPGRADE_REQUIRED', 'Lifecycle reviews require Memory 0.3.');
        if (!snapshot.manifest.features.some(f => f.id === feature && f.modules.some(m => m.id === module)))
            fail('INVALID_SCOPE', 'Unknown review scope.');
        if (input.requirement_key !== undefined && !snapshot.manifest.active_requirements.some(r => r.requirement_key === input.requirement_key && r.feature_id === feature && r.module_id === module))
            fail('INVALID_REFERENCE', 'Requirement key is outside this current scope.');
        const memory = snapshot.readModule(feature, module), items = (memory.lifecycle?.items ?? []).filter(i => (!input.kind || i.kind === input.kind) && (!input.requirement_key || i.requirement_key === input.requirement_key));
        const key = hash({ projectId, revision: snapshot.revision, feature, module, kind: input.kind ?? null, requirement_key: input.requirement_key ?? null });
        return this.lifecyclePage(items, { project_id: projectId, revision: snapshot.revision, feature_id: feature, module_id: module, reads: snapshot.reads, ...(snapshot.logical_reads ? { logical_reads: snapshot.logical_reads } : {}) }, input, key);
    }
    buildSqliteSnapshotHandle(project, sqlite, revision, manifest, modulesMap, reads, logical_reads) {
        if (!['0.1', '0.2', '0.3'].includes(manifest.schema_version))
            fail('UNSUPPORTED_SCHEMA', 'Unsupported Memory schema; use a compatible CLI or a reviewed migration. No files were modified.');
        if (manifest.schema_version !== '0.1' && !READABLE_PROJECTIONS.includes(manifest.projection_version ?? ''))
            fail('UNSUPPORTED_PROJECTION', 'Run upgrade-plan / upgrade for the supported projection rebuild.');
        if (manifest.minimum_cli_version && compareVersions(CLI_VERSION, manifest.minimum_cli_version) < 0)
            fail('CLI_TOO_OLD', 'Memory requires a newer CLI.');
        if (manifest.project_id !== project.id)
            fail('CORRUPT_STORE', 'Manifest project mismatch.');
        let selected;
        let cached;
        const readModule = (featureId, moduleId) => {
            validId(featureId, 'feature ID');
            validId(moduleId, 'module ID');
            const key = moduleKey(featureId, moduleId);
            if (!manifest.features.some(f => f.id === featureId && f.modules.some(m => m.id === moduleId)))
                fail('INVALID_SCOPE', 'Requested Module does not exist in this snapshot.');
            if (selected && selected !== key)
                fail('MODULE_READ_LIMIT', 'A Context snapshot may expand at most one Module.');
            if (cached)
                return cached;
            const csum = modulesMap[key];
            if (!csum)
                fail('CORRUPT_STORE', 'Missing Module in SQLite snapshot.');
            logical_reads.push(`module:${key}`);
            cached = sqlite.readPinnedModule(revision, key, csum);
            if (cached.feature_id !== featureId || cached.module_id !== moduleId)
                fail('CORRUPT_STORE', 'Module scope mismatch.');
            selected = key;
            return cached;
        };
        return { project, revision, manifest, reads, logical_reads, readModule };
    }
    queryIndex(projectId, name) {
        const project = this.project(projectId);
        const dir = this.projectDir(projectId);
        const state = this.storageState(projectId);
        if (state.mode === 'sqlite') {
            const { revision, manifest, modulesMap, data } = state.sqlite.queryDerivedIndex(name);
            const reads = [
                path.join(dir, 'binding.json'),
                path.join(dir, 'CURRENT'),
                state.sqlite.dbPath,
            ];
            const logical_reads = ['manifest', `index:${name}`];
            const snapshot = this.buildSqliteSnapshotHandle(project, state.sqlite, revision, manifest, modulesMap, reads, logical_reads);
            const projection = manifest.projection_version;
            if (name === 'cr_statuses' ? !supportsCrStatuses(projection) : !supportsContinuityCommands(projection))
                fail('UPGRADE_REQUIRED', name === 'cr_statuses' ? 'Upgrade to the current projection before using CR status filters.' : 'Upgrade Memory before reading this index.');
            return { snapshot, data };
        }
        const snapshot = this.snapshot(projectId);
        const projection = snapshot.manifest?.projection_version;
        if (name === 'cr_statuses' ? !supportsCrStatuses(projection) : !supportsContinuityCommands(projection))
            fail('UPGRADE_REQUIRED', name === 'cr_statuses' ? 'Upgrade to the current projection before using CR status filters.' : 'Upgrade Memory before reading this index.');
        const file = path.join(dir, 'revisions', snapshot.revision, `${name}.json`);
        snapshot.reads.push(file);
        return { snapshot, data: readEnvelope(file) };
    }
    questions(projectId, request) {
        const input = obj(request, 'questions');
        fields(input, ['feature_id', 'module_id', 'requirement_key', 'status', 'cursor', 'max_bytes'], [], 'questions');
        for (const k of ['feature_id', 'module_id', 'requirement_key'])
            if (k in input)
                validId(input[k], k);
        const status = input.status ?? 'open';
        member(status, ['open', 'resolved', 'dismissed', 'all', 'attention'], 'status');
        const { snapshot, data } = this.queryIndex(projectId, 'questions'), manifest = snapshot.manifest;
        if (!Array.isArray(data) || data.some(q => !q || q.project_id !== projectId))
            fail('CORRUPT_STORE', 'Question index project mismatch.');
        if (input.module_id && !input.feature_id)
            fail('INVALID_SCOPE', 'Module requires Feature.');
        if (input.feature_id && !manifest.features.some(f => f.id === input.feature_id && (!input.module_id || f.modules.some(m => m.id === input.module_id))))
            fail('INVALID_SCOPE', 'Unknown question query scope.');
        if (input.requirement_key && !manifest.active_requirements.some(r => r.requirement_key === input.requirement_key && (!input.feature_id || r.feature_id === input.feature_id) && (!input.module_id || r.module_id === input.module_id)))
            fail('INVALID_REFERENCE', 'Key is outside query scope.');
        const selected = input.requirement_key ? manifest.active_requirements.find(r => r.requirement_key === input.requirement_key) : undefined;
        const rows = data.filter(q => (!input.feature_id || q.feature_id === null || q.feature_id === input.feature_id) && (!input.module_id || q.module_id === null || q.module_id === input.module_id) &&
            (!selected || relevantQuestion(q, selected.feature_id, selected.module_id, selected.requirement_key)) &&
            (status === 'all' || (status === 'attention' ? (q.status === 'open' || q.version_changed) : q.status === status))).map(questionSummary);
        const key = hash({ projectId, revision: snapshot.revision, feature: input.feature_id ?? null, module: input.module_id ?? null, key: input.requirement_key ?? null, status });
        return boundedPage(rows, { project_id: projectId, revision: snapshot.revision, status, reads: snapshot.reads, ...(snapshot.logical_reads ? { logical_reads: snapshot.logical_reads } : {}) }, input, key);
    }
    overview(projectId, request) {
        const input = obj(request, 'overview');
        fields(input, ['feature_id', 'module_id', 'as_of', 'cursor', 'max_bytes', 'status_id', 'status_mode', 'requirement_key'], [], 'overview');
        for (const field of ['feature_id', 'module_id', 'status_id', 'requirement_key'])
            if (field in input)
                validId(input[field], field);
        if (['status_id', 'status_mode', 'requirement_key'].some(field => field in input)) {
            const { snapshot, data } = this.queryIndex(projectId, 'cr_statuses');
            const index = data;
            if (index.project_id !== projectId || index.schema_version !== '0.1')
                fail('CORRUPT_STORE', 'Invalid CR status index.');
            return queryCrStatuses(index, snapshot.revision, input, snapshot.reads, snapshot.logical_reads);
        }
        const { snapshot, data } = this.queryIndex(projectId, 'overview');
        const index = data;
        if (index.project_id !== projectId || index.schema_version !== '0.1')
            fail('CORRUPT_STORE', 'Overview project or schema mismatch.');
        return queryOverview(index, snapshot.revision, input, snapshot.reads, snapshot.logical_reads);
    }
    memoryReader(projectId, includeContinuity = false) {
        const project = this.project(projectId);
        const dir = this.projectDir(projectId);
        const state = this.storageState(projectId);
        if (state.mode === 'sqlite') {
            const pinned = state.sqlite.pinnedMemoryReader(includeContinuity);
            const reads = [
                path.join(dir, 'binding.json'),
                path.join(dir, 'CURRENT'),
                state.sqlite.dbPath,
            ];
            const logical_reads = ['manifest', 'index:discovery'];
            const snapshot = this.buildSqliteSnapshotHandle(project, state.sqlite, pinned.revision, pinned.manifest, pinned.modulesMap, reads, logical_reads);
            if (!supportsContinuityCommands(pinned.manifest.projection_version))
                fail('UPGRADE_REQUIRED', 'Upgrade Memory before reading this index.');
            const index = pinned.index;
            if (index.project_id !== projectId || index.schema_version !== '0.1' || !Array.isArray(index.rows))
                fail('CORRUPT_STORE', 'Invalid discovery index.');
            if (includeContinuity) {
                logical_reads.push('index:continuity');
            }
            const read = (id) => {
                validId(id, 'record_id');
                const row = index.rows.find(r => r.id === id);
                if (!row)
                    fail('RECORD_NOT_FOUND', `No current record ${id}.`);
                logical_reads.push(`record:${id}`);
                const record = pinned.readRecord(id);
                if (record.id !== id || record.version !== row.version || record.kind !== row.kind || record.lifecycle !== row.lifecycle)
                    fail('CORRUPT_STORE', 'Current record and discovery index differ.');
                return record;
            };
            return { snapshot, index, continuity: pinned.continuity, read };
        }
        const { snapshot, data } = this.queryIndex(projectId, 'discovery'), index = data;
        if (index.project_id !== projectId || index.schema_version !== '0.1' || !Array.isArray(index.rows))
            fail('CORRUPT_STORE', 'Invalid discovery index.');
        let continuity;
        if (includeContinuity) {
            const file = path.join(dir, 'revisions', snapshot.revision, 'continuity.json');
            continuity = readEnvelope(file);
            snapshot.reads.push(file);
        }
        const read = (id) => { validId(id, 'record_id'); const row = index.rows.find(r => r.id === id); if (!row)
            fail('RECORD_NOT_FOUND', `No current record ${id}.`); const file = path.join(dir, 'revisions', snapshot.revision, 'records', `${id}.json`); snapshot.reads.push(file); const record = readEnvelope(file); if (record.id !== id || record.version !== row.version || record.kind !== row.kind || record.lifecycle !== row.lifecycle)
            fail('CORRUPT_STORE', 'Current record and discovery index differ.'); return record; };
        return { snapshot, index, continuity, read };
    }
    discover(projectId, input) { const { snapshot, index } = this.memoryReader(projectId); return discoverMemory(index, snapshot.revision, input, snapshot.reads, snapshot.logical_reads); }
    records(projectId, request) {
        const input = obj(request, 'records');
        fields(input, ['ids', 'max_bytes', 'cursor', 'limit'], ['ids'], 'records');
        const selected = ids(input.ids, 'ids', 100);
        const { snapshot, index, read } = this.memoryReader(projectId);
        const missing = selected.filter(id => !index.rows.some(r => r.id === id));
        const rows = selected.filter(id => !missing.includes(id)).map(read);
        return boundedPage(rows, { schema_version: '0.1', project_id: projectId, revision: snapshot.revision, missing, reads: snapshot.reads, ...(snapshot.logical_reads ? { logical_reads: snapshot.logical_reads } : {}) }, { ...input, max_bytes: input.max_bytes ?? 20000 }, hash({ revision: snapshot.revision, ids: selected }));
    }
    sessionReview(projectId, input) {
        const { snapshot, index } = this.memoryReader(projectId);
        return planSessionReview(snapshot.project, { revision: snapshot.revision, rows: index.rows }, input);
    }
    prepareSessionReview(projectId, input, withdraw = false) {
        const { snapshot, index } = this.memoryReader(projectId);
        const memory = { revision: snapshot.revision, rows: index.rows };
        const normalized = { ...obj(input, 'session review prepare') };
        normalized.authorization = this.authorized(normalized.authorization, projectId, 'write_memory');
        const request = withdraw ? prepareReviewWithdrawal(memory, normalized) : prepareReviewChange(snapshot.project, memory, normalized);
        return this.prepare(projectId, request);
    }
    tasks(projectId, request) {
        const input = obj(request, 'tasks');
        fields(input, ['status', 'cursor', 'max_bytes', 'limit'], [], 'tasks');
        if (input.status !== undefined)
            member(input.status, ['active', 'paused', 'completed', 'all'], 'status');
        const { snapshot, index, continuity } = this.memoryReader(projectId, true);
        if (!continuity || continuity.project_id !== projectId || continuity.schema_version !== '0.1')
            fail('CORRUPT_STORE', 'Invalid continuity index.');
        const rows = index.rows.filter(r => r.kind === 'task' && r.lifecycle === 'active' && (input.status === 'all' || (input.status ? r.status === input.status : r.status !== 'completed'))).map(candidate);
        return boundedPage(rows, { schema_version: '0.1', project_id: projectId, revision: snapshot.revision, active_task_id: continuity.active_task_id, reads: snapshot.reads, ...(snapshot.logical_reads ? { logical_reads: snapshot.logical_reads } : {}) }, input, hash({ revision: snapshot.revision, status: input.status ?? 'unfinished' }));
    }
    resume(projectId, input) {
        const { snapshot, index, continuity, read } = this.memoryReader(projectId, true);
        if (!continuity || continuity.project_id !== projectId || continuity.schema_version !== '0.1')
            fail('CORRUPT_STORE', 'Invalid continuity index.');
        return resumeMemory(input, { project_id: projectId, revision: snapshot.revision, workspace: snapshot.project.workspace, project: this.baselineProject(snapshot.project), manifest: snapshot.manifest, index, continuity, read, reads: snapshot.reads, ...(snapshot.logical_reads ? { logical_reads: snapshot.logical_reads } : {}) });
    }
    handoffView(projectId) {
        const project = this.baselineProject(this.project(projectId)), state = this.storageState(projectId);
        if (state.mode !== 'sqlite')
            fail(state.mode === 'empty' ? 'NO_MEMORY' : 'UPGRADE_REQUIRED', 'Use handoff on a populated SQLite project.');
        const p = state.sqlite.pinnedMemoryReader(true, true);
        this.validateManifestCompatibility(projectId, p.manifest);
        if (!p.statuses || !p.questions || !p.overview || !p.continuity || [p.index, p.statuses, p.overview, p.continuity].some(x => x.project_id !== projectId))
            fail('CORRUPT_STORE', 'Incomplete handoff projections.');
        const dir = this.projectDir(projectId), cache = new Map();
        const rows = new Map(p.index.rows.map(r => [r.id, r]));
        const logical_reads = ['manifest', 'index:continuity', 'index:discovery', 'index:questions', 'index:cr_statuses', 'index:overview'];
        return { project, root: this.root, revision: p.revision, projectionDigest: p.projectionDigest, manifest: p.manifest, index: p.index, continuity: p.continuity,
            statuses: p.statuses, questions: p.questions, overview: p.overview, logical_reads,
            reads: [path.join(dir, 'binding.json'), path.join(dir, 'CURRENT'), state.sqlite.dbPath],
            read(id) {
                const old = cache.get(id);
                if (old)
                    return old;
                const row = rows.get(id);
                if (!row)
                    fail('RECORD_NOT_FOUND', 'No current record with this id.');
                const r = p.readRecord(id);
                if (r.id !== id || r.version !== row.version || r.kind !== row.kind || r.lifecycle !== row.lifecycle)
                    fail('CORRUPT_STORE', 'Current record differs from index.');
                cache.set(id, r);
                logical_reads.push('record:' + id);
                return r;
            } };
    }
    doctor(projectId, input = {}) {
        const project = this.project(projectId), state = this.storageState(projectId);
        if (state.mode !== 'sqlite')
            fail(state.mode === 'empty' ? 'NO_MEMORY' : 'UPGRADE_REQUIRED', 'Diagnostics require populated SQLite Memory.');
        const budget = integrityBudget(input);
        const result = budget === undefined
            ? diagnose(project, this.root, input, state.sqlite.maintenanceSnapshot(), () => this.handoffView(projectId))
            : state.sqlite.diagnoseIntegrity(budget);
        this.sameBinding(project);
        return result;
    }
    maintain(projectId, input = {}, run = false) {
        const r = obj(input, 'maintain');
        if (typeof run !== 'boolean')
            fail('INVALID_DATA', 'maintain run must be a boolean.');
        fields(r, run ? ['base_revision', 'plan_id', 'authorization'] : [], [], 'maintain');
        this.project(projectId);
        const action = () => {
            const project = this.project(projectId), state = this.storageState(projectId);
            if (state.mode !== 'sqlite')
                fail(state.mode === 'empty' ? 'NO_MEMORY' : 'UPGRADE_REQUIRED', 'Maintenance requires populated SQLite Memory.');
            // Only --run owns writer.lock. Recover before opening any read-only
            // snapshot so our own lock cannot mask a crashed writer's hot journal.
            if (run)
                this.recoverSqliteUnderLock(projectId);
            // A corrupt stored authorization must not produce an executable plan.
            const active = this.activeMaintenancePolicy(projectId);
            const raw = active ?? this.maintenancePolicy(projectId).policy;
            const configured = raw === null ? undefined : policy(raw);
            if (!active && configured?.state === 'enabled')
                fail('STALE_POLICY', 'Review the changed maintenance policy.');
            const settings = configured ?? policy({ state: 'enabled' });
            const { state: policy_state, ...budget } = settings;
            const space = spaceReport(state.sqlite.maintenanceSnapshot());
            const summary = { project_id: projectId, base_revision: space.revision, space, budget,
                policy_state: configured ? policy_state : 'unset', authorization_required: !configured,
                upgrade_required: space.projection_version !== PROJECTION_VERSION, business_written: false };
            const plan_id = hash(['maintain', binding(project, this.root), summary]);
            const next_step = summary.upgrade_required ? 'upgrade-plan' : space.maintenance_dirty ? 'compact-plan' :
                policy_state !== 'enabled' ? 'maintenance-policy' : null;
            if (!run)
                return { ...summary, plan_id, status: next_step ? 'blocked' : 'planned', next_step, memory_written: false };
            if (summary.upgrade_required)
                fail('UPGRADE_REQUIRED', 'Upgrade Memory before maintenance.');
            if (policy_state !== 'enabled')
                fail('MAINTENANCE_DISABLED', 'Maintenance is paused or revoked. Review maintenance-policy first.');
            if (space.maintenance_dirty)
                fail('STALE_MAINTENANCE', 'Index invalidated. Review compact-plan first.');
            // Recheck persisted approval and the plan under the write lock. A one-shot
            // authorization never enables the policy or overrides a configured budget.
            if (!active && !('authorization' in r))
                fail('INVALID_AUTHORIZATION', 'A one-shot maintenance plan requires manage_project approval.');
            if (!active || 'authorization' in r)
                this.authorized(r.authorization, projectId, 'manage_project');
            if (!active || 'base_revision' in r || 'plan_id' in r) {
                if (!('base_revision' in r) || !('plan_id' in r))
                    fail('INVALID_DATA', 'Include both base_revision and plan_id from maintain.');
                if (r.base_revision !== space.revision)
                    fail('STALE_REVISION', 'Memory changed. Review the current maintenance plan.');
                if (r.plan_id !== plan_id)
                    fail('STALE_PLAN', 'Review the current maintenance plan before executing a batch.');
            }
            const maintenance = state.sqlite.maintain(settings, true);
            return { ...summary, plan_id, status: maintenance.status, maintenance, space_after: spaceReport(state.sqlite.maintenanceSnapshot()) };
        };
        return run ? this.locked(projectId, false, action) : action();
    }
    sameBinding(project) {
        if (binding(project, this.root) !== binding(this.project(project.id), this.root))
            fail('STALE_BINDING', 'Workspace binding changed.');
    }
    handoff(projectId, input = {}) {
        this.project(projectId);
        if (this.storageState(projectId).mode === 'empty')
            return { status: 'missing_memory', base_revision: null, execution_authority: false };
        const view = this.handoffView(projectId), result = handoff(view, input);
        this.sameBinding(view.project);
        return result;
    }
    layered(projectId, input = {}) {
        const v = this.handoffView(projectId), result = layered(v, input);
        this.sameBinding(v.project);
        return result;
    }
    draft(projectId, options = {}, input) {
        const v = this.handoffView(projectId);
        if (input === undefined) {
            const result = outline(v, options);
            this.sameBinding(v.project);
            return result;
        }
        fields(obj(options, 'draft options'), [], [], 'draft options');
        const { report, document, ordered } = reviewDraft(v, input, auth => this.authorized(auth, projectId, 'write_memory'));
        if (document) {
            // Validate with the native compiler and token checks. The temporary
            // request and its IDs are never exposed, saved or submitted.
            try {
                const result = this.prepareHandoff(projectId, document, true);
                if (!result.request || result.report.noops.length)
                    throw new RelayError('INVALID_DATA', 'Review unchanged candidates before exporting the selection.', { field: 'approved_ids' });
            }
            catch (error) {
                draftError(error, ordered);
            }
        }
        this.sameBinding(v.project);
        return { report, document };
    }
    prepareHandoff(projectId, value, preview = true) {
        const input = { ...obj(value, 'prepare') };
        const fromDraft = 'require_preview' in input;
        if (fromDraft) {
            if (!preview || input.require_preview !== true || !('context_token' in input))
                throw new RelayError('PREVIEW_REQUIRED', 'Use the original draft delta with prepare --preview-resume.', { field: 'require_preview' });
            delete input.require_preview;
        }
        this.authorized(structuredClone(input.authorization), projectId, 'write_memory');
        const isDelta = 'context_token' in input;
        const v = isDelta ? this.handoffView(projectId) : undefined;
        const project = v?.project ?? this.project(projectId);
        const current = this.exportStream(projectId);
        if (v && v.revision !== current.revision)
            this.revisionConflict(current.revision);
        const delta = v ? expandDelta(v, input, current.stream.events) : undefined;
        const { preview: previewInput, ...legacy } = input;
        const pv = previewInput === undefined ? {} : obj(previewInput, 'preview');
        fields(pv, ['task_id', 'requested_action', 'max_bytes', 'as_of'], [], 'preview');
        if (fromDraft && pv.requested_action !== undefined && pv.requested_action !== delta?.action)
            throw new RelayError('INVALID_ACTION', 'Preserve the draft’s original action for preview.', { field: 'preview.requested_action' });
        if (delta && pv.task_id !== undefined && pv.task_id !== delta.taskId)
            fail('INVALID_TASK', 'Preview task differs from checkpoint.');
        const opts = { ...pv, ...(delta ? { task_id: delta.taskId, scope: delta.scope, requested_action: pv.requested_action ?? delta.action } : {}) };
        if (delta && !delta.request.changes.length) {
            this.sameBinding(project);
            return { request: null, report: { status: 'noop', request_id: delta.request.request_id, base_revision: v.revision, candidate_revision: v.revision,
                    noops: delta.noops, memory_written: false, ...(preview ? { preview: previewPlan(v, opts, false) } : {}) } };
        }
        let compiled;
        const baselines = [];
        let request;
        try {
            request = this.prepare(projectId, delta?.request ?? legacy, { current, project, baselines, compiled: c => { compiled = c; } });
        }
        catch (error) {
            if (delta)
                delta.rethrow(error);
            throw error;
        }
        const candidate_revision = hash(compiled.stream);
        if (delta)
            request.handoff = { context_token: input.context_token, scope: delta.scope, binding: binding(project, this.root), candidate_revision, baselines, preconditions: preconditions(v, request.events) };
        if (Buffer.byteLength(canonical(request) + '\n') > REQUEST_BYTES)
            fail('REQUEST_TOO_LARGE', 'Prepared append exceeds 8 MiB.');
        let previewResult;
        if (preview) {
            const view = compiledView(this.baselineProject(project), this.root, candidate_revision, compiled.compiled);
            previewResult = previewPlan(view, opts);
        }
        this.sameBinding(project);
        return { request, report: { status: 'prepared', request_id: request.request_id, base_revision: request.base_revision, candidate_revision,
                events: request.events.length, event_count: request.events.length, effects: request.events.map(e => e.type), noops: delta?.noops ?? [], memory_written: false, ...(preview ? { preview: previewResult } : {}) } };
    }
    beforeVerify;
    appendVerified(projectId, value) {
        const input = obj(value, 'append');
        const auth = this.authorized(structuredClone(input.authorization), projectId, 'write_memory');
        const digest = hash({ ...input, authorization: auth });
        const state = this.storageState(projectId);
        if (state.mode === 'file')
            fail('UPGRADE_REQUIRED', 'Verified append requires SQLite.');
        if (state.mode === 'empty' && !(Array.isArray(input.events) && input.events.some(e => e?.recorded_at)))
            fail('UPGRADE_REQUIRED', 'Verified append requires modern events.');
        let expected;
        if (Buffer.byteLength(canonical(input), 'utf8') > REQUEST_BYTES)
            fail('REQUEST_TOO_LARGE', 'Append request exceeds the single-request limit.');
        const receipt = this.commit(projectId, value, true, c => { expected = c; });
        const committed_revision = receipt.committed_revision ?? receipt.revision;
        const base = { ...receipt, committed_revision, request_id: input.request_id, replayed: !receipt.changed, commit_state: 'committed' };
        let verification;
        try {
            this.beforeVerify?.();
            verification = this.sqliteStore(projectId).verifyReceipt(committed_revision, input.request_id, digest, input.events, expected);
        }
        catch (err) {
            throw new RelayError('COMMITTED_VERIFY_FAILED', 'The write committed. Check the original request, do not prepare another.', {
                ...base, phase: 'verify', verification: { status: 'failed', code: err.code ?? 'unavailable' },
                retry: receipt.unlock_error ? 'stop' : 'same_request_only'
            });
        }
        if (receipt.unlock_error)
            throw committedUnlock({ ...base, verification });
        return { ...base, verification };
    }
    prepare(projectId, request, options) {
        const input = obj(request, 'prepare');
        fields(input, ['request_id', 'base_revision', 'authorization', 'changes', 'capture_code_baselines'], ['request_id', 'base_revision', 'authorization', 'changes'], 'prepare');
        validId(input.request_id, 'request_id');
        if (input.capture_code_baselines !== undefined && typeof input.capture_code_baselines !== 'boolean')
            fail('INVALID_DATA', 'capture_code_baselines must be boolean.');
        const project = this.baselineProject(options?.project ?? this.project(projectId)), current = options?.current ?? this.exportStream(projectId);
        if (current.revision !== input.base_revision)
            this.revisionConflict(current.revision);
        if (current.stream && (current.stream.projection_version === PRE_INCREMENTAL_PROJECTION || !supportsContinuityCommands(current.stream.projection_version)))
            fail('UPGRADE_REQUIRED', 'Upgrade before preparing current Memory.');
        const auth = this.authorized(input.authorization, projectId, 'write_memory');
        const at = new Date().toISOString(), changes = arr(input.changes, 'changes', MAX_PREPARE_CHANGES);
        if (!changes.length)
            fail('INVALID_DATA', 'At least one change is required.');
        let requiresGuard = false;
        const events = changes.map((value, i) => atField('changes[' + i + ']', () => {
            const change = structuredClone(obj(value, 'change'));
            requireChangePlan(change, true);
            if (['id', 'recorded_at', 'at'].some(k => k in change))
                fail('INVALID_DATA', 'prepare generates event IDs and recorded_at; supply actual observed/effective dates inside records only.');
            if (!('type' in change) && 'operation' in change) {
                atField('type', () => fail('INVALID_DATA', `prepare changes require "type" (not change-plan's "operation"; e.g. use "type": ${JSON.stringify(change.operation)}).`));
            }
            source(change.source_ref, 'change.source_ref');
            if (change.type === 'record_state' && change.state && typeof change.state === 'object' && !Array.isArray(change.state)) {
                const st = change.state;
                if ('summary' in st) {
                    if (!('fact' in st)) {
                        st.fact = st.summary;
                        delete st.summary;
                    }
                    else if (st.fact === st.summary) {
                        delete st.summary;
                    }
                    else {
                        atField('state.summary', () => fail('INVALID_DATA', 'Conflicting state.fact and state.summary; supply fact only (or identical text).'));
                    }
                }
            }
            if (change.type === 'record_question' && change.question && typeof change.question === 'object' && !Array.isArray(change.question)) {
                const q = change.question;
                if (!('project_id' in q))
                    q.project_id = projectId;
            }
            pinDefaultStatusTemplate(change);
            for (const key of ['knowledge', 'decision', 'task'])
                if (change[key] && 'code_refs' in obj(change[key], key)) {
                    const record = obj(change[key], key);
                    atField(key + '.code_refs', () => {
                        const refs = arr(record.code_refs, 'code_refs', 30);
                        const prior = input.capture_code_baselines && refs.length ? previousBaselines(current.stream?.events ?? [], record.id) : [];
                        const inherited = (b) => prior.some(old => old.sha256 !== null && canonical(old) === canonical(b));
                        for (const [j, baseline] of refs.entries())
                            atField('[' + j + ']', () => {
                                const b = obj(baseline, 'baseline');
                                if (inherited(b))
                                    return;
                                if (b.workspace_alias !== undefined || b.workspace_id !== undefined || input.capture_code_baselines) {
                                    const alias = b.workspace_alias === undefined ? undefined : validId(b.workspace_alias, 'workspace_alias');
                                    if (b.workspace_id === undefined) {
                                        if (!input.capture_code_baselines)
                                            fail('INVALID_WORKSPACE', 'New evidence workspace refs require explicit baseline capture.');
                                        b.workspace_id = route(project, alias).id;
                                    }
                                    requiresGuard = true;
                                }
                                if (b.scope !== undefined) {
                                    atField('scope', () => { if (b.scope !== 'file')
                                        fail('INVALID_DATA', 'Expected scope="file" for an explicit whole-file reference.'); });
                                    atField('symbol', () => { if (b.symbol !== undefined && b.symbol !== '@file')
                                        fail('INVALID_DATA', 'For scope="file", omit symbol or use the @file marker.'); });
                                    delete b.scope;
                                    b.symbol = '@file';
                                }
                            });
                        validateCodeReferences(refs, Date.parse(at));
                        if (input.capture_code_baselines)
                            for (const [j, baseline] of refs.entries())
                                atField('[' + j + ']', () => {
                                    const b = obj(baseline, 'baseline');
                                    if (inherited(b))
                                        return;
                                    atField('sha256', () => { if (b.sha256 !== null)
                                        fail('INVALID_DATA', 'Automatic baseline capture requires a null hash input.'); });
                                    atField('observed_at', () => { if (b.observed_at !== null)
                                        fail('INVALID_DATA', 'Automatic baseline capture requires a null date input.'); });
                                    b.sha256 = atField('path', () => {
                                        try {
                                            const selected = route(project, b.workspace_alias);
                                            if (b.workspace_id !== undefined && selected.id !== b.workspace_id)
                                                fail('STALE_BINDING', 'Workspace identity differs.');
                                            if (project[nestedOwner]?.(selected.workspace, b.path))
                                                fail('INVALID_WORKSPACE', 'A nested project owns that file.');
                                            return fileHash(selected.workspace, b.path);
                                        }
                                        catch (error) {
                                            if (error instanceof RelayError)
                                                throw error;
                                            throw new RelayError('CODE_BASELINE_UNAVAILABLE', 'Cannot read a stable regular file for this baseline; check the path and workspace.');
                                        }
                                    });
                                    b.observed_at = at;
                                    options?.baselines.push(b);
                                });
                    }, { record_id: record.id });
                }
            const id = `capture-${hash({ request: input.request_id, index: i }).slice(0, 40)}`;
            return { ...change, id, recorded_at: at };
        }));
        if (requiresGuard && !current.stream?.events.some(e => e.type === 'compatibility_guard' && compareVersions(e.minimum_cli_version, '1.0.0') >= 0)) {
            events.unshift({ id: 'workspace-guard-' + hash(input.request_id).slice(0, 32), type: 'compatibility_guard', minimum_cli_version: '1.0.0', source_ref: { uri: 'relay:compatibility', anchor: 'workspace-identity' } });
        }
        const candidate = { ...(current.stream ?? { schema_version: '0.3', projection_version: PROJECTION_VERSION, project_id: projectId }), events: [...(current.stream?.events ?? []), ...events] };
        if (Buffer.byteLength(canonical(candidate), 'utf8') > STREAM_BYTES)
            fail('STREAM_TOO_LARGE', 'Prepared change exceeds cumulative event capacity.');
        try {
            const result = compile(candidate);
            options?.compiled(result);
        }
        catch (error) {
            if (error instanceof RelayError && typeof error.details?.field === 'string') {
                // The last N events are exactly the N submitted changes. Exclude
                // historical events and a possible prepended workspace guard.
                const prefix = /^events\[(\d+)\]/.exec(error.details.field);
                if (prefix) {
                    const index = Number(prefix[1]) - (candidate.events.length - changes.length);
                    if (index >= 0 && index < changes.length) {
                        const change = 'changes[' + index + ']';
                        throw new RelayError(error.code, error.message.replace(prefix[0], change), { ...error.details, field: error.details.field.replace(prefix[0], change) });
                    }
                }
            }
            throw error;
        }
        const kinds = { record_requirement_time: 'requirements', correct_requirement_time: 'requirements', amend_requirement_routing: 'requirements', retire_code_pointer: 'pointers', record_requirement: 'requirements', replace_requirement: 'requirements', record_state: 'states', put_scoped_decision: 'decisions', record_decision: 'decisions', record_question: 'questions', transition_question: 'questions', put_knowledge: 'knowledge', record_code_pointer: 'pointers', set_cr_status: 'cr_statuses', configure_cr_status_set: 'cr_statuses' };
        const priorRows = current.stream && events.some(e => e.type === 'retire_memory') ? this.memoryReader(projectId).index.rows : [];
        const changed = new Set(events.map(e => e.type === 'retire_memory' ? { knowledge: 'knowledge', scoped_decision: 'decisions' }[priorRows.find(r => r.id === e.record_id)?.kind ?? ''] : kinds[e.type]).filter(Boolean));
        for (const e of events)
            if (e.type === 'put_task')
                for (const [category, review] of Object.entries(e.task.capture)) {
                    if (review.status === 'changed' && !changed.has(category))
                        fail('CAPTURE_MISMATCH', `${category} marked changed without a corresponding event.`);
                    if (changed.has(category) && ['unchanged', 'not_applicable'].includes(review.status))
                        fail('CAPTURE_MISMATCH', `${category} contains changes but was declared ${review.status}.`);
                }
        const prepared = { request_id: input.request_id, base_revision: current.revision, authorization: auth, events };
        if (Buffer.byteLength(canonical(prepared)) > REQUEST_BYTES)
            fail('REQUEST_TOO_LARGE', 'Prepared append exceeds 8 MiB.');
        return prepared;
    }
    timePlanData(projectId, request) {
        this.project(projectId);
        const input = obj(request, 'time changes');
        fields(input, ['changes', 'max_bytes'], ['changes'], 'time changes');
        const budget = input.max_bytes ?? 20000;
        if (!Number.isSafeInteger(budget) || budget < 512 || budget > 65536)
            fail('INVALID_BUDGET', 'time-plan max_bytes must be 512–65536.');
        const compatibility = this.compatibility(projectId);
        if (compatibility.upgrade_required)
            fail('UPGRADE_REQUIRED', 'Confirm the new CLI entry and upgrade before preparing dates.');
        const current = this.exportStream(projectId);
        if (!current.stream || !current.revision)
            fail('NO_MEMORY', 'There is no committed Memory.');
        const compiled = compile(current.stream);
        const rawChanges = arr(input.changes, 'changes', 100);
        if (!rawChanges.length)
            fail('INVALID_DATA', 'Date batch must not be empty.');
        const requirements = new Map(Object.values(compiled.compiled.modules).flatMap(m => m.requirements).map(r => [r.id, r]));
        const ids = rawChanges.map(raw => validId(obj(raw, 'change').requirement_id, 'requirement_id'));
        unique(ids.map(id => id.toLowerCase()), 'change requirement IDs');
        const changes = rawChanges.map(raw => {
            const change = obj(raw, 'change');
            fields(change, ['requirement_id', 'effective_at', 'source_ref', 'reason'], ['requirement_id', 'effective_at', 'source_ref'], 'change');
            const id = change.requirement_id;
            const requirement = requirements.get(id);
            if (!requirement)
                fail('INVALID_REFERENCE', `Requirement ${id} is missing or no longer current in this project.`);
            source(change.source_ref, 'change.source_ref');
            if (change.effective_at !== null && date(change.effective_at, 'effective_at') > Date.now())
                fail('FUTURE_OBSERVATION', 'Effective dates cannot come from the future.');
            const before = requirement.effective_at ?? null;
            const evidence = compiled.time_evidence.get(id);
            if (before === null && change.effective_at === null)
                fail('NO_DATE_CHANGE', `Requirement ${id} already has an unknown date.`);
            if (before !== null) {
                if (!evidence)
                    fail('CORRUPT_STORE', 'Known date has no event evidence.');
                str(change.reason, 'correction.reason', 4000);
            }
            else if (change.reason !== undefined)
                str(change.reason, 'reason', 4000);
            const states = compiled.compiled.modules[moduleKey(requirement.feature_id, requirement.module_id)].states.filter(s => s.requirement_id === id);
            const threshold = change.effective_at === null ? null : Date.parse(change.effective_at);
            const observations = states.flatMap(s => s.verification);
            return { change, requirement, before, evidence, summary: { requirement_id: id, feature_id: requirement.feature_id, module_id: requirement.module_id, operation: before === null ? 'record_requirement_time' : 'correct_requirement_time', from_effective_at: before, to_effective_at: change.effective_at, current_time_event_id: evidence?.event_id ?? null, source_ref: { uri: change.source_ref.uri, anchor: change.source_ref.anchor }, ...(change.reason !== undefined ? { reason: change.reason } : {}), effects: { states_before_new_date: threshold === null ? 0 : states.filter(s => s.observed_at !== null && Date.parse(s.observed_at) < threshold).length, verification_before_new_date: threshold === null ? 0 : observations.filter(v => v.observed_at !== null && Date.parse(v.observed_at) < threshold).length, passed_before_new_date: threshold === null ? 0 : observations.filter(v => v.outcome === 'passed' && v.observed_at !== null && Date.parse(v.observed_at) < threshold).length, unknown_observation_dates: states.filter(s => s.observed_at === null).length + observations.filter(v => v.observed_at === null).length } } };
        });
        const summary = { project_id: projectId, base_revision: current.revision, changes: changes.map(c => c.summary), verification_results_rewritten: false };
        const plan = { ...summary, plan_id: hash({ projectId, revision: current.revision, changes: rawChanges }), memory_written: false };
        if (Buffer.byteLength(JSON.stringify(plan), 'utf8') > budget)
            fail('BUDGET_TOO_SMALL', 'Date preview exceeds max_bytes; use a smaller batch or increase the explicit budget. No history body was returned.');
        return { plan, changes, current };
    }
    planTimeChanges(projectId, request) { return this.timePlanData(projectId, request).plan; }
    prepareTimeChanges(projectId, request) {
        const input = { ...obj(request, 'time prepare') };
        fields(input, ['changes', 'max_bytes', 'request_id', 'base_revision', 'plan_id', 'authorization'], ['changes', 'request_id', 'base_revision', 'plan_id', 'authorization'], 'time prepare');
        const requestId = validId(input.request_id, 'request_id');
        input.authorization = this.authorized(input.authorization, projectId, 'write_memory');
        const { plan, changes, current } = this.timePlanData(projectId, { changes: input.changes, ...(input.max_bytes !== undefined ? { max_bytes: input.max_bytes } : {}) });
        if (input.base_revision !== plan.base_revision)
            this.revisionConflict(plan.base_revision);
        if (input.plan_id !== plan.plan_id)
            fail('STALE_PLAN', 'Date changes or Memory differ from the preview; run time-plan again.');
        const recorded = new Date().toISOString();
        const events = changes.map((c, index) => {
            const common = { id: `time-${hash({ requestId, revision: current.revision, index, change: c.change }).slice(0, 40)}`, recorded_at: recorded, source_ref: c.change.source_ref };
            return c.before === null
                ? { ...common, type: 'record_requirement_time', requirement_id: c.requirement.id, effective_at: c.change.effective_at }
                : { ...common, type: 'correct_requirement_time', requirement_id: c.requirement.id, replaces_time_event_id: c.evidence.event_id, expected_effective_at: c.before, effective_at: c.change.effective_at, reason: c.change.reason };
        });
        const result = { request_id: requestId, base_revision: plan.base_revision, authorization: input.authorization, events };
        if (Buffer.byteLength(canonical(result), 'utf8') > REQUEST_BYTES)
            fail('REQUEST_TOO_LARGE', 'Prepared date append exceeds the single-request limit; reduce the batch.');
        const candidate = { ...current.stream, events: [...current.stream.events, ...events] };
        if (Buffer.byteLength(canonical(candidate), 'utf8') > STREAM_BYTES)
            fail('STREAM_TOO_LARGE', 'Date batch would exceed cumulative capacity.');
        compile(candidate);
        return result;
    }
    planProject(projectId, request) {
        const before = this.project(projectId, true);
        const r = obj(request, 'project operation');
        fields(r, ['operation', 'workspace', 'display_name', 'backup_id', 'workspace_alias'], ['operation'], 'project operation');
        member(r.operation, ['rename', 'rebind', 'unregister', 'reregister', 'rollback', 'trust_workspace', 'untrust_workspace'], 'operation');
        const expectedFields = { trust_workspace: ['operation', 'workspace_alias', 'workspace'], untrust_workspace: ['operation', 'workspace_alias'], rename: ['operation', 'display_name'], rebind: ['operation', 'workspace'], unregister: ['operation'], reregister: ['operation'], rollback: ['operation', 'backup_id'] };
        fields(r, expectedFields[r.operation], expectedFields[r.operation], 'project operation');
        let after = { ...before };
        if (r.operation === 'trust_workspace' || r.operation === 'untrust_workspace') {
            const alias = validId(r.workspace_alias, 'workspace_alias');
            const entries = before.evidence_workspaces ?? [];
            const old = entries.find(w => w.alias.toLowerCase() === alias.toLowerCase());
            if (r.operation === 'trust_workspace') {
                const workspace = safePath(str(r.workspace, 'workspace', 4000));
                if (old || entries.length >= 32 || !fs.statSync(workspace).isDirectory())
                    fail('INVALID_WORKSPACE', 'Use a new alias and an existing directory.');
                after.evidence_workspaces = [...entries, { alias, workspace, id: hash([before.id, before.binding_revision ?? null, alias, workspace]) }];
            }
            else {
                if (!old || old.alias !== alias)
                    fail('UNTRUSTED_WORKSPACE', 'Unknown alias.');
                after.evidence_workspaces = entries.filter(w => w.alias !== alias);
                if (!after.evidence_workspaces.length)
                    delete after.evidence_workspaces;
            }
        }
        if (r.operation === 'rename')
            after.display_name = str(r.display_name, 'display_name', 500);
        if (r.operation === 'rebind')
            after.workspace = safePath(str(r.workspace, 'workspace', 4000));
        if (r.operation === 'unregister')
            after.registered = false;
        if (r.operation === 'reregister')
            after.registered = true;
        if (r.operation === 'rollback') {
            const id = validId(r.backup_id, 'backup_id');
            const backup = obj(readEnvelope(path.join(this.projectDir(projectId), 'backups', `${id}.json`)), 'binding backup');
            if (backup.kind !== 'binding' || backup.project_id !== projectId || canonical(backup.after) !== canonical(before))
                fail('STALE_BINDING', 'Binding changed since this backup; preview a new operation.');
            after = { ...obj(backup.before, 'previous binding') };
        }
        if (after.id !== projectId)
            fail('PROJECT_MISMATCH', 'Stable project IDs cannot be renamed.');
        if ((r.operation === 'rebind' || r.operation === 'reregister' || r.operation === 'rollback') && (!fs.existsSync(after.workspace) || !fs.statSync(safePath(after.workspace)).isDirectory()))
            fail('INVALID_WORKSPACE', 'Target workspace must be an existing directory.');
        if (within(after.workspace, this.root) || within(this.root, after.workspace))
            fail('STORE_OVERLAPS_WORKSPACE', 'Workspace must remain separate from Memory storage.');
        const registry = this.list(true);
        for (const w of after.evidence_workspaces ?? []) {
            const roots = [this.root, after.workspace, ...(after.evidence_workspaces ?? []).filter(v => v !== w).map(v => v.workspace)];
            if (roots.some(r => within(r, w.workspace) || within(w.workspace, r)))
                fail('INVALID_WORKSPACE', 'Evidence roots must not overlap this project workspace, Memory or one another.');
        }
        if (after.registered !== false && registry.some(p => p.id !== projectId && p.registered !== false && sameWorkspace(p.workspace, after.workspace)))
            fail('PROJECT_ALREADY_BOUND', 'Target workspace is registered to another ID.');
        const revision = this.current(projectId);
        let checked = 0;
        const missing = [];
        if (revision && after.workspace !== before.workspace) {
            const { stream } = this.loadRevision(projectId, revision);
            const compiled = compile(stream);
            for (const m of Object.values(compiled.compiled.modules))
                for (const p of m.code_pointers) {
                    checked++;
                    if (!fs.existsSync(safePath(path.join(after.workspace, p.path))))
                        missing.push(p.id);
                }
        }
        const plan = { project_id: projectId, operation: r.operation, before, after, memory_revision: revision, source_uris_preserved: true, code_pointer_check: { checked, missing_count: missing.length, missing_ids: missing.slice(0, 3), source_reachability: 'not_verified' } };
        return { ...plan, plan_id: hash({ plan, registry }), memory_written: false };
    }
    manageProject(projectId, request) {
        this.project(projectId, true);
        const r = { ...obj(request, 'project apply') };
        fields(r, ['change', 'plan_id', 'authorization'], ['change', 'plan_id', 'authorization'], 'project apply');
        r.authorization = this.authorized(r.authorization, projectId, 'manage_project');
        return this.locked(projectId, true, () => {
            this.recoverSqliteUnderLock(projectId);
            const plan = this.planProject(projectId, r.change);
            if (plan.plan_id !== r.plan_id)
                fail('STALE_PLAN', 'Registry, binding or Memory changed since preview; run project-plan again.');
            if (canonical(plan.before) === canonical(plan.after))
                return { project: plan.before, changed: false, backup_id: null };
            const token = randomUUID();
            const after = { ...plan.after, binding_revision: token };
            const backupId = `binding-${token}`;
            if (plan.operation !== 'rollback') {
                const moved = plan.before.workspace !== after.workspace || plan.operation === 'reregister';
                after.primary_id = moved ? token : primaryId(plan.before);
                if (moved)
                    after.legacy_origin_unknown = true;
            }
            const dir = this.projectDir(projectId);
            const backupDir = safePath(path.join(dir, 'backups'));
            fs.mkdirSync(backupDir, { recursive: true });
            writeJSON(path.join(backupDir, `${backupId}.json`), envelope({ kind: 'binding', project_id: projectId, before: plan.before, after, authorization: r.authorization, memory_revision: plan.memory_revision }));
            flushDir(backupDir);
            this.beforeCommit?.();
            this.atomicJSON(path.join(dir, 'binding.json'), after);
            return { project: after, changed: true, backup_id: backupId, memory_revision: plan.memory_revision };
        });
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
        const result = { project: snapshot.project, revision: snapshot.revision, compatibility: { memory_schema: snapshot.manifest?.schema_version ?? null, supported: ['0.1', '0.2', '0.3'], migration_required: !!snapshot.manifest && (snapshot.manifest.schema_version !== '0.3' || !supportsContinuityCommands(snapshot.manifest.projection_version) || !snapshot.manifest.legacy_write_guard || (snapshot.manifest.projection_version !== PRE_STATUS_PROJECTION && snapshot.manifest.projection_version !== PROJECTION_VERSION)) }, records, missing, reads: snapshot.reads, ...(snapshot.logical_reads ? { logical_reads: snapshot.logical_reads } : {}) };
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
        const state = this.storageState(projectId);
        if (state.mode === 'empty')
            fail('NO_MEMORY', 'No committed Memory is available.');
        let revision;
        let sqliteEntries;
        if (state.mode === 'sqlite') {
            const pinned = state.sqlite.readPinnedHistory(requested);
            revision = pinned.revision;
            sqliteEntries = pinned.entries;
        }
        else {
            revision = state.revision;
        }
        const records = requested.map(id => ({ id, versions: [], truncated: false, omitted_versions: 0 }));
        const result = { revision, records, bytes: 0, budget_bytes: budget };
        const fits = () => Buffer.byteLength(JSON.stringify(result), 'utf8') + 32 <= budget;
        for (const entry of records) {
            const id = entry.id;
            let versions;
            if (sqliteEntries) {
                const found = sqliteEntries.get(id);
                if (!found) {
                    entry.missing = true;
                    continue;
                }
                versions = found;
            }
            else {
                const target = path.join(this.projectDir(projectId), 'revisions', revision, 'history', `${id}.json`);
                safePath(target);
                if (!fs.existsSync(target)) {
                    entry.missing = true;
                    continue;
                }
                versions = readEnvelope(target);
            }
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
function baselineOwner(e) {
    return e.type === 'put_task' ? e.task : e.type === 'put_knowledge' ? e.knowledge : e.type === 'put_scoped_decision' ? e.decision : undefined;
}
function previousBaselines(history, id) {
    const event = history.findLast(e => baselineOwner(e)?.id === id);
    return event ? baselineOwner(event)?.code_refs ?? [] : [];
}
// Check new observations, never reinterpret a carried-forward historical observation
// as a fresh capture. This also covers older prepare/append requests without a token.
function validateNewBaselines(project, history, events, guard) {
    const checked = new Set();
    function check(b, explicitCapture) {
        const key = canonical(b);
        if (checked.has(key))
            return;
        const entry = route(project, b.workspace_alias);
        if (b.workspace_id !== undefined && entry.id !== b.workspace_id)
            fail('STALE_BINDING', 'Evidence workspace identity differs.');
        if (project[nestedOwner]?.(entry.workspace, b.path))
            fail('INVALID_WORKSPACE', 'A nested project owns that file.');
        if ((explicitCapture || b.workspace_id !== undefined) && checkBaseline(entry.workspace, b).status !== 'unchanged')
            fail('BASELINE_CHANGED', 'A captured file has changed.');
        checked.add(key);
    }
    for (const e of events) {
        const owner = baselineOwner(e);
        if (!owner?.code_refs.length)
            continue;
        const prior = new Set(previousBaselines(history, owner.id).map(b => canonical(b)));
        for (const b of owner.code_refs) {
            if (!prior.has(canonical(b)))
                check(b, false);
        }
    }
    if (guard)
        for (const b of guard.baselines)
            check(b, true);
}
//# sourceMappingURL=store.js.map