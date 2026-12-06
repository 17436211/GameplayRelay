export const dateValue = (value) => {
    if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value))
        return null;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : null;
};
export function stateEligibility(state, requirement, now) {
    const observed = dateValue(state.observed_at), expiry = dateValue(state.valid_until);
    if (state.observed_at === null)
        return 'unknown';
    if (requirement?.effective_at && observed !== null && observed < Date.parse(requirement.effective_at))
        return 'stale';
    if (observed === null || observed > now || (state.valid_until !== undefined && expiry === null))
        return 'invalid';
    if (expiry !== null && expiry <= now)
        return 'expired';
    return 'usable';
}
/** Shared by Context and overview: all states passed here belong to the current version. */
export function assessCriterion(criterion, requirement, states, now) {
    const gaps = [];
    const gap = (code, message, source_ref, blocking = false) => gaps.push({ code, message, blocking, ...(source_ref ? { source_ref } : {}) });
    const results = [];
    for (const state of states)
        for (const result of state.verification.filter(v => v.criterion_id === criterion.id)) {
            const time = dateValue(result.observed_at);
            if (result.observed_at === null) {
                gap('unknown_verification_time', `Criterion ${criterion.id} has an unknown test date; completion needs recheck`, result.source_ref);
                if (result.outcome === 'failed')
                    gap('verification_failed', `Criterion ${criterion.id} records a failure at an unknown date`, result.source_ref);
                continue;
            }
            if (requirement.effective_at && time !== null && time < Date.parse(requirement.effective_at)) {
                gap('stale_verification_evidence', `Criterion ${criterion.id} predates this requirement version`, result.source_ref);
                continue;
            }
            if (time === null || time > now) {
                gap('invalid_verification_evidence', `Criterion ${criterion.id} has an invalid or future verification timestamp`, result.source_ref);
                continue;
            }
            results.push({ result, time, reliable: requirement.effective_at !== null && !['needs_recheck', 'unknown', 'implemented_unverified'].includes(state.verification_status) });
        }
    const latestTime = Math.max(-Infinity, ...results.map(r => r.time)), latest = results.filter(r => r.time === latestTime);
    let passed = false;
    if (!latest.length)
        gap('verification_not_run', `Criterion ${criterion.id} has no current valid verification result; do not claim completion`, criterion.source_ref);
    else if (new Set(latest.map(r => r.result.outcome)).size > 1)
        gap('verification_conflict', `Criterion ${criterion.id} has contradictory equally recent verification results`, criterion.source_ref, true);
    else if (latest.some(r => !r.reliable) && latest[0].result.outcome === 'passed') {
        gap('verification_needs_recheck', `Criterion ${criterion.id} has a recent pass in unverified or stale state; recheck it and do not claim completion`, latest[0].result.source_ref);
        gap('verification_not_run', `Criterion ${criterion.id} has no current reliable passing verification; older passes cannot override the latest state`, criterion.source_ref);
    }
    else if (latest[0].result.outcome !== 'passed')
        gap(`verification_${latest[0].result.outcome}`, `Criterion ${criterion.id} is ${latest[0].result.outcome}; do not claim completion`, latest[0].result.source_ref);
    else
        passed = true;
    // Unknown/future/stale evidence remains a diagnostic even beside a known pass.
    return { gaps, passed: passed && !gaps.length, conflict: gaps.some(g => g.code === 'verification_conflict') };
}
//# sourceMappingURL=evidence.js.map