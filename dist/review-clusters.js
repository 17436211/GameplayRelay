// Optional, read-only review. These are leads for reading the originals,
// never a proposed merge, a decision about validity or a write permission.
import { invalid } from "./continuity.js";
import { canonical, hash } from "./data.js";
import { assessCriterion, dateValue, stateEligibility } from "./evidence.js";
import { bytes, RelayError } from "./model.js";
import { decodeCursor } from "./overview.js";
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const scopeId = (s) => s.feature_id + '/' + (s.module_id ?? '');
export function reviewClusters(v, identity, input, rows, inspect) {
    const budget = input.max_bytes ?? 16384;
    if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 512 || budget > 65536)
        throw new RelayError('INVALID_BUDGET', 'max_bytes must be 512–65536.', { field: 'max_bytes' });
    const groups = new Map();
    const counts = { baselines: 0, references: 0, overlap: 0, state_conflicts: 0, verification_conflicts: 0 };
    function group(code, kind, scopes, label, key = label) {
        const sorted = scopes.slice().sort((a, b) => order(scopeId(a), scopeId(b)));
        const index = canonical([sorted.map(scopeId), code, kind, key]);
        let value = groups.get(index);
        if (!value) {
            value = { cluster_id: hash(index), code, kind, scopes: sorted, label, members: [] };
            groups.set(index, value);
        }
        return value.members;
    }
    const observations = inspect((check, code, details, overlapKey) => {
        if (check === 'space')
            return;
        counts[check]++;
        if (check === 'overlap') {
            const kind = String(details.kind);
            const catalog = ['feature_term', 'module_term', 'module_entity'].includes(kind);
            const member = (id) => ({ id, version: catalog ? null : rows.get(id).version });
            const owner = String(details.other_candidate);
            // Keep the full normalized key. Excerpts can be identical for distinct
            // labels. The flat check emits one edge from each later owner to the first.
            const members = group('candidate_overlap', kind, catalog ? [] : rows.get(owner).scopes, String(details.label), overlapKey);
            if (!members.length)
                members.push(member(owner));
            members.push(member(String(details.candidate)));
        }
        else {
            const { record_id, ...data } = details;
            const row = rows.get(String(record_id));
            group('record_attention', row.kind, row.scopes, null).push({ id: row.id, version: row.version, finding: { check, code, ...data } });
        }
    });
    // Overview only contains States bound to current requirements. Read
    // other active States explicitly on this opt-in route.
    function explicit(id, scopes, conflicts) {
        if (conflicts === undefined)
            return;
        if (!Array.isArray(conflicts) || conflicts.some(c => typeof c !== 'string'))
            invalid('CORRUPT_STORE', 'Invalid conflict list in a State.');
        if (!conflicts.length)
            return;
        counts.state_conflicts++;
        const members = group('state_conflict', 'state', scopes, id);
        for (const key of new Set([id, ...conflicts]))
            members.push({ id: key, version: rows.get(key)?.version ?? null });
    }
    const indexed = new Set();
    for (const cr of v.overview.requirements)
        for (const state of cr.states) {
            indexed.add(state.id);
            explicit(state.id, [{ feature_id: cr.feature_id, module_id: cr.module_id }], state.conflicts_with);
        }
    for (const r of rows.values())
        if (r.kind === 'state' && r.lifecycle === 'active' && !indexed.has(r.id))
            explicit(r.id, r.scopes, v.read(r.id).data.conflicts_with);
    // Use the same eligibility and tie rule as overview. An old failing
    // observation followed by a newer pass is not a simultaneous conflict.
    const now = Date.now();
    for (const cr of v.overview.requirements) {
        const requirement = { id: cr.id, effective_at: cr.effective_at, acceptance: cr.criterion_ids.map(id => ({ id })) };
        const active = cr.states.filter(s => s.verification.length && stateEligibility(s, requirement, now) === 'usable');
        if (active.length < 2)
            continue;
        for (const criterion of requirement.acceptance) {
            if (!assessCriterion(criterion, requirement, active, now).conflict)
                continue;
            const scope = { feature_id: cr.feature_id, module_id: cr.module_id };
            const members = group('verification_conflict', 'state', [scope], cr.id + '/' + criterion.id);
            counts.verification_conflicts++;
            let latest = -Infinity;
            for (const state of active) {
                const result = state.verification.find(r => r.criterion_id === criterion.id);
                const time = dateValue(result?.observed_at);
                if (time === null || time > now || time < latest)
                    continue;
                if (time > latest) {
                    members.length = 0;
                    latest = time;
                }
                members.push({ id: state.id, version: rows.get(state.id)?.version ?? null });
            }
        }
    }
    const clusters = [...groups].sort(([a], [b]) => order(a, b)).map(([, value]) => value);
    const summary = { project_id: v.project.id, revision: v.revision, checks: ['review'], counts, total: clusters.length,
        status: clusters.length ? 'needs_review' : 'ok', memory_written: false, execution_authority: false, manual_review_required: true };
    // Compute membership before paging. Bind actual observations too: files
    // can drift again without changing either the revision or the finding code.
    const key = hash(['doctor-review', identity, summary, clusters, observations]);
    const cursor = (offset) => Buffer.from(JSON.stringify({ offset, key: hash([key, offset]) })).toString('base64url');
    let start = 0;
    if (input.cursor !== undefined) {
        const c = decodeCursor(input.cursor);
        if (!Number.isSafeInteger(c.offset) || c.offset < 1 || c.key !== hash([key, c.offset]))
            invalid('INVALID_CURSOR', 'Review, revision or observations changed. Restart review.');
        start = c.offset;
    }
    const totalMembers = clusters.reduce((n, c) => n + c.members.length, 0);
    if (start && start >= totalMembers)
        invalid('INVALID_CURSOR', 'Invalid review position.');
    let skip = start, used = 0;
    const items = [];
    for (const c of clusters) {
        if (skip >= c.members.length) {
            skip -= c.members.length;
            continue;
        }
        const members = c.members.slice(skip, skip + 20 - used);
        items.push({ ...c, members, member_count: c.members.length, member_offset: skip, complete: skip + members.length === c.members.length });
        used += members.length;
        skip = 0;
        if (items.length === 5 || used === 20)
            break;
    }
    // A large cluster can span pages. Shrink by member, never drop the rest of
    // a cluster or skip it in favor of a smaller one later in the list.
    while (used || !totalMembers) {
        const page = { ...summary, items, next_cursor: start + used < totalMembers ? cursor(start + used) : null };
        if (bytes(page) <= budget)
            return page;
        if (!used)
            break;
        const tail = items.at(-1);
        tail.members.pop();
        tail.complete = false;
        used--;
        if (!tail.members.length)
            items.pop();
    }
    invalid('BUDGET_TOO_SMALL', 'A review member and metadata cannot fit. Increase max_bytes.');
}
//# sourceMappingURL=review-clusters.js.map