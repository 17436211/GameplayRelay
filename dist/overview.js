import { RelayError, bytes } from "./model.js";
import { assessCriterion, stateEligibility, dateValue } from "./evidence.js";
import { hash } from "./data.js";
import { crStatusDefinitions, UNSET_CR_STATUS_BUCKET } from "./cr-status.js";
export function overviewIndex(compiled, budget = 8 * 1024 * 1024) {
    const requirements = Object.values(compiled.modules).flatMap(m => m.requirements.map(r => {
        const items = m.lifecycle?.items.filter(i => i.target_version_id === r.id) ?? [];
        return { id: r.id, requirement_key: r.requirement_key, version_number: r.version_number, feature_id: r.feature_id, module_id: r.module_id, excerpt: [...r.statement].slice(0, 160).join(''), excerpt_truncated: [...r.statement].length > 160, effective_at: r.effective_at ?? null, criterion_ids: r.acceptance.map(c => c.id),
            states: m.states.filter(s => s.requirement_id === r.id).map(s => ({ id: s.id, requirement_id: s.requirement_id, observed_at: s.observed_at, ...(s.valid_until ? { valid_until: s.valid_until } : {}), verification_status: s.verification_status, ...(s.conflicts_with ? { conflicts_with: s.conflicts_with } : {}), verification: s.verification.map(({ source_ref: _, ...v }) => v) })),
            pending_reviews: items.filter(i => i.status === 'needs_review').length, needs_changes: items.filter(i => i.status === 'needs_changes').length, invalid_associations: items.filter(i => (i.kind === 'relation' || i.kind === 'association') && i.status === 'needs_review').length, prior_work: items.filter(i => i.kind === 'prior_work').length };
    })).sort((a, b) => a.id.localeCompare(b.id, 'en'));
    const result = { schema_version: '0.1', project_id: compiled.manifest.project_id, features: compiled.manifest.features.map(f => ({ id: f.id, name: f.name, modules: f.modules.map(m => ({ id: m.id, name: m.name })) })), requirements, questions: (compiled.questions ?? []).map(({ id, feature_id, module_id, requirement_key, status, version_changed }) => ({ id, feature_id, module_id, requirement_key, status, version_changed })) };
    if (bytes(result) > budget)
        throw new RelayError('OVERVIEW_CAPACITY', 'Overview index exceeds the projection budget; Memory retained.');
    return result;
}
export function overviewStats(row, now) {
    const requirement = { id: row.id, effective_at: row.effective_at, acceptance: row.criterion_ids.map(id => ({ id })) };
    const eligible = row.states.filter(s => ['usable', 'unknown'].includes(stateEligibility(s, requirement, now))), usable = eligible.filter(s => stateEligibility(s, requirement, now) === 'usable');
    const criteria = requirement.acceptance.map(c => assessCriterion(c, requirement, usable, now));
    const failed = criteria.some(c => c.gaps.some(g => g.code === 'verification_failed')) || eligible.some(s => s.observed_at === null && s.verification.some(v => v.outcome === 'failed'));
    const conflict = criteria.some(c => c.conflict) || eligible.some(s => s.conflicts_with?.length);
    const passed = criteria.length > 0 && criteria.every(c => c.passed) && !conflict && !eligible.some(s => s.observed_at === null);
    const observed = eligible.map(s => s.observed_at).filter((x) => x !== null).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
    return { current_requirements: 1, with_current_state: eligible.length ? 1 : 0, current_state_records: eligible.length, verified_requirements: passed ? 1 : 0, verification_failed: failed ? 1 : 0, unverified_requirements: passed ? 0 : 1, conflicted_requirements: conflict ? 1 : 0, unverified_criteria: criteria.filter(c => !c.passed).length, pending_reviews: row.pending_reviews, needs_changes: row.needs_changes, invalid_associations: row.invalid_associations, prior_work: row.prior_work, last_observed_at: observed };
}
export function boundedPage(items, summary, input, key, extraCursor = {}) {
    const budget = input.max_bytes ?? 16384;
    if (!Number.isSafeInteger(budget) || budget < 512 || budget > 65536)
        throw new RelayError('INVALID_BUDGET', 'max_bytes must be 512–65536.', { field: 'max_bytes' });
    // Page size and byte budget may change on continuation. Only the query
    // and revision determine which ordered result set the offset belongs to.
    const limit = input.limit === undefined ? 20 : input.limit;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 20)
        throw new RelayError('INVALID_DATA', 'limit must be an integer from 1 to 20.', { field: 'limit' });
    let offset = 0;
    if (input.cursor !== undefined) {
        const decoded = decodeCursor(input.cursor);
        if (decoded.key !== key || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0 || decoded.offset >= items.length)
            throw new RelayError('INVALID_CURSOR', 'Cursor changed scope, filter, revision or time; restart.');
        offset = decoded.offset;
    }
    const selected = items.slice(offset, offset + limit);
    const make = () => ({ ...summary, total: items.length, items: selected, next_cursor: offset + selected.length < items.length ? Buffer.from(JSON.stringify({ ...extraCursor, key, offset: offset + selected.length })).toString('base64url') : null });
    while (bytes(make()) > budget && selected.length)
        selected.pop();
    const result = make();
    if ((!selected.length && items.length > offset) || bytes(result) > budget)
        throw new RelayError('BUDGET_TOO_SMALL', 'A row and metadata cannot fit; increase max_bytes.');
    return result;
}
export function decodeCursor(cursor) {
    if (typeof cursor !== 'string' || cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor))
        throw new RelayError('INVALID_CURSOR', 'Invalid cursor.');
    try {
        const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (!value || typeof value !== 'object')
            throw Error();
        return value;
    }
    catch {
        throw new RelayError('INVALID_CURSOR', 'Malformed cursor.');
    }
}
export function queryOverview(index, revision, input, reads, logical_reads) {
    const asOf = input.as_of ?? (input.cursor ? decodeCursor(input.cursor).as_of : undefined) ?? new Date().toISOString();
    const now = typeof asOf === 'string' ? dateValue(asOf) : null;
    if (now === null || now > Date.now())
        throw new RelayError('INVALID_TIME', 'as_of must be a valid nonfuture UTC Z timestamp.');
    if (input.module_id && !input.feature_id)
        throw new RelayError('INVALID_SCOPE', 'module_id requires feature_id.');
    const feature = index.features.find(f => f.id === input.feature_id);
    if (input.feature_id && !feature)
        throw new RelayError('INVALID_SCOPE', 'Feature does not exist.');
    if (input.module_id && !feature.modules.some(m => m.id === input.module_id))
        throw new RelayError('INVALID_SCOPE', 'Module does not exist.');
    const stats = new Map(index.requirements.map(r => [r.id, overviewStats(r, now)]));
    const count = (rows, featureId, moduleId) => {
        const totals = { current_requirements: 0, with_current_state: 0, current_state_records: 0, verified_requirements: 0, verification_failed: 0, unverified_requirements: 0, conflicted_requirements: 0, unverified_criteria: 0, pending_reviews: 0, needs_changes: 0, invalid_associations: 0, prior_work: 0 };
        let last = null;
        for (const r of rows) {
            const st = stats.get(r.id);
            for (const k of Object.keys(totals))
                totals[k] += st[k];
            if (st.last_observed_at && (!last || Date.parse(st.last_observed_at) > Date.parse(last)))
                last = st.last_observed_at;
        }
        const questions = index.questions.filter(q => (!featureId || q.feature_id === null || q.feature_id === featureId) && (!moduleId || q.module_id === null || q.module_id === moduleId));
        return { ...totals, open_questions: questions.filter(q => q.status === 'open').length, questions_needing_recheck: questions.filter(q => q.version_changed).length, last_observed_at: last };
    };
    const scopeRows = index.requirements.filter(r => (!input.feature_id || r.feature_id === input.feature_id) && (!input.module_id || r.module_id === input.module_id));
    const questionCount = (r) => index.questions.filter(q => (q.feature_id === null || q.feature_id === r.feature_id) && (q.module_id === null || q.module_id === r.module_id) && (q.requirement_key === null || q.requirement_key === r.requirement_key));
    const rows = input.module_id ? scopeRows.map(r => ({ type: 'requirement', id: r.id, requirement_key: r.requirement_key, version_number: r.version_number, excerpt: r.excerpt, excerpt_truncated: r.excerpt_truncated, counts: { ...stats.get(r.id), open_questions: questionCount(r).filter(q => q.status === 'open').length, questions_needing_recheck: questionCount(r).filter(q => q.version_changed).length }, selection: { project_id: index.project_id, revision, feature_id: r.feature_id, module_id: r.module_id, requirement_key: r.requirement_key } })) :
        feature ? feature.modules.map(m => ({ type: 'module', id: m.id, name: m.name, counts: count(scopeRows.filter(r => r.module_id === m.id), feature.id, m.id), query: { feature_id: feature.id, module_id: m.id } })) :
            index.features.map(f => ({ type: 'feature', id: f.id, name: f.name, counts: count(scopeRows.filter(r => r.feature_id === f.id), f.id), query: { feature_id: f.id } }));
    const key = hash({ project: index.project_id, revision, feature: input.feature_id ?? null, module: input.module_id ?? null, as_of: asOf });
    return boundedPage(rows, { project_id: index.project_id, revision, as_of: asOf, counts: count(scopeRows, input.feature_id, input.module_id), counting_note: 'Counts overlap. with_current_state means a recorded current fact, not proven implementation. Ancestor questions appear in child scopes; do not sum child question counts. No completion percentage.', reads, ...(logical_reads ? { logical_reads } : {}) }, input, key, { as_of: asOf });
}
export function queryCrStatuses(index, revision, input, reads, logical_reads) {
    const { feature_id, module_id, status_id, requirement_key } = input;
    const mode = input.status_mode === undefined ? 'all' : input.status_mode;
    if (!['all', 'unfinished', 'unset', 'definitions'].includes(mode))
        throw new RelayError('INVALID_DATA', 'status_mode must be all, unfinished, unset or definitions.');
    if (status_id !== undefined && input.status_mode !== undefined)
        throw new RelayError('INVALID_DATA', 'Use status_id or status_mode.');
    if (input.as_of !== undefined)
        throw new RelayError('INVALID_DATA', 'CR status filters query the current revision. Omit as_of.');
    const feature = index.features.find(item => item.id === feature_id);
    if (feature_id !== undefined && !feature)
        throw new RelayError('INVALID_SCOPE', 'Unknown Feature.');
    if (module_id !== undefined && !feature?.modules.includes(module_id))
        throw new RelayError('INVALID_SCOPE', 'Module requires its Feature and must belong to it.');
    const cursorKey = hash({ project: index.project_id, revision, feature_id: feature_id ?? null, module_id: module_id ?? null,
        requirement_key: requirement_key ?? null, status_id: status_id ?? null, mode });
    const summary = { project_id: index.project_id, revision, feature_id: feature_id ?? null, module_id: module_id ?? null, reads, ...(logical_reads ? { logical_reads } : {}) };
    if (mode === 'definitions') {
        if (!feature || module_id !== undefined || requirement_key !== undefined)
            throw new RelayError('INVALID_SCOPE', 'Status definitions require a Feature only.');
        return boundedPage([...crStatusDefinitions(feature)], {
            ...summary, status_mode: 'definitions', status_set: feature.customstate ? 'customstate' : 'default',
        }, input, cursorKey);
    }
    if (status_id !== undefined) {
        if (!feature)
            throw new RelayError('INVALID_SCOPE', 'An exact status ID requires a Feature.');
        if (!crStatusDefinitions(feature).some(state => state.id === status_id))
            throw new RelayError('UNKNOWN_CR_STATUS', 'Status is outside this Feature’s effective set.');
    }
    const selected = typeof requirement_key === 'string' && Object.hasOwn(index.rows, requirement_key) ? index.rows[requirement_key] : undefined;
    if (requirement_key !== undefined && (!selected || (feature && feature.id !== selected.feature_id) || (module_id && module_id !== selected.module_id)))
        throw new RelayError('INVALID_REFERENCE', 'Requirement key is outside the current scope.');
    const features = feature ? [feature] : index.features;
    let unsetCount = 0;
    const withoutUnfinishedStates = [];
    const rows = features.flatMap(scope => {
        if (selected && scope.id !== selected.feature_id)
            return [];
        const definitions = crStatusDefinitions(scope);
        const byId = new Map(definitions.map(state => [state.id, state]));
        const unfinished = definitions.filter(state => state.unfinished).map(state => state.id);
        if (mode === 'unfinished' && !unfinished.length)
            withoutUnfinishedStates.push(scope.id);
        const buckets = scope.by_status;
        const keysFor = (id) => Object.hasOwn(buckets, id) ? buckets[id] : [];
        const unsetKeys = keysFor(UNSET_CR_STATUS_BUCKET);
        if (selected)
            unsetCount += selected.assignment ? 0 : 1;
        else if (module_id === undefined)
            unsetCount += unsetKeys.length;
        else
            unsetCount += unsetKeys.filter(key => index.rows[key].module_id === module_id).length;
        let statusIds;
        if (status_id !== undefined)
            statusIds = [status_id];
        else if (mode === 'unfinished')
            statusIds = unfinished;
        else if (mode === 'unset')
            statusIds = [UNSET_CR_STATUS_BUCKET];
        else
            statusIds = Object.keys(buckets);
        const keys = selected
            ? (statusIds.includes(selected.assignment?.status_id ?? UNSET_CR_STATUS_BUCKET) ? [selected.requirement_key] : [])
            : statusIds.flatMap(keysFor);
        return keys.filter(key => module_id === undefined || index.rows[key].module_id === module_id).map(key => {
            const { assignment, ...row } = index.rows[key];
            const definition = assignment ? byId.get(assignment.status_id) : undefined;
            if (assignment && !definition)
                throw new RelayError('CORRUPT_STORE', 'Indexed CR status is outside its effective set.');
            return { type: 'requirement', ...row, cr_status: assignment ? { ...assignment, label: definition.label } : null,
                selection: { project_id: index.project_id, revision, feature_id: row.feature_id, module_id: row.module_id, requirement_key: key } };
        });
    }).sort((a, b) => a.id.localeCompare(b.id, 'en'));
    const filter = status_id !== undefined ? { status_id } : { status_mode: mode };
    return boundedPage(rows, { ...summary, ...filter, unset_count: unsetCount,
        ...(mode === 'unfinished' ? { features_without_unfinished_states: { total: withoutUnfinishedStates.length, sample: withoutUnfinishedStates.slice(0, 3) } } : {}),
    }, input, cursorKey);
}
//# sourceMappingURL=overview.js.map