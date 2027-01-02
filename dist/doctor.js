import { checkBaseline } from "./code-baseline.js";
import { DISCOVERY_SUMMARY_CODE_POINTS, fields, invalid, object } from "./continuity.js";
import { canonical, hash } from "./data.js";
import { binding, checkedIndexes } from "./handoff.js";
import { LEGACY_STREAM_BYTES, REQUEST_BYTES, STREAM_BYTES } from "./limits.js";
import { boundedPage } from "./overview.js";
import { reviewClusters } from "./review-clusters.js";
import { PROJECTION_VERSION } from "./version.js";
const checks = ['baselines', 'references', 'overlap', 'space'];
const excerpt = (s) => [...s].slice(0, 120).join('');
const selectable = (r) => r.lifecycle === 'open' || (r.lifecycle === 'active' && r.status !== 'completed');
export function spaceReport(sample) {
    const stream_limit_bytes = sample.projection_version === PROJECTION_VERSION ? STREAM_BYTES : LEGACY_STREAM_BYTES;
    return { ...sample, stream_limit_bytes, remaining_stream_bytes: Math.max(0, stream_limit_bytes - sample.stream_bytes) };
}
// A shared label is only a reason for review. Keep one representative per
// label so a heavily reused term yields linear, not pairwise, diagnostics.
function overlaps(v, report) {
    const first = new Map();
    function add(kind, value, owner, scope = '') {
        const label = value.normalize('NFKC').trim().toLowerCase();
        if (!label)
            return;
        const key = canonical([kind, scope, label]);
        const prior = first.get(key);
        if (!prior)
            first.set(key, owner);
        else if (prior !== owner)
            report('overlap', 'candidate_overlap', { kind, label: excerpt(label), candidate: owner, other_candidate: prior }, key);
    }
    const unique = (terms) => new Set(terms.map(t => t.normalize('NFKC').trim().toLowerCase()));
    for (const f of v.manifest.features) {
        for (const term of unique([f.id, f.name, ...f.terms]))
            add('feature_term', term, f.id);
        for (const m of f.modules) {
            const owner = f.id + '/' + m.id;
            for (const term of unique([m.id, m.name, ...m.terms]))
                add('module_term', term, owner);
            for (const entity of unique(m.entities))
                add('module_entity', entity, owner);
        }
    }
    for (const r of v.index.rows)
        if (selectable(r)) {
            const scope = canonical(r.scopes.map(s => s.feature_id + '/' + (s.module_id ?? '')).sort());
            // Discovery has no truncation flag. At the cap, normalize the full
            // record from this pinned view. Short summaries need no extra read.
            const capped = r.summary.length >= DISCOVERY_SUMMARY_CODE_POINTS && [...r.summary].length >= DISCOVERY_SUMMARY_CODE_POINTS;
            add(r.kind, capped ? v.read(r.id).summary : r.summary, r.id, scope);
        }
}
function inspect(v, selected, report, { rows, questions } = checkedIndexes(v)) {
    const observed = new Map();
    const current = new Map(v.manifest.active_requirements.map(r => [r.requirement_key ?? r.id, r.id]));
    for (const row of rows.values()) {
        const record_id = row.id;
        if (row.kind === 'question' && questions.get(record_id)?.version_changed && selected.has('references'))
            report('references', 'question_version_changed', { record_id, current_version_id: questions.get(record_id).current_version_id });
        if (!selectable(row))
            continue;
        if (selected.has('baselines'))
            for (const [i, b] of row.code_refs.entries()) {
                const key = canonical([b.workspace_id ?? null, b.workspace_alias ?? null, b.path, b.sha256]);
                const result = observed.get(key) ?? checkBaseline(v.project.workspace, b, v.project);
                observed.set(key, result);
                if (result.status !== 'unchanged')
                    report('baselines', 'code_' + result.status, { record_id, code_ref_index: i, path: excerpt(b.path), workspace_alias: b.workspace_alias ?? null });
            }
        if (!selected.has('references'))
            continue;
        for (const ref of row.refs) {
            const target = rows.get(ref.id);
            if (!target || target.version !== ref.version || !['active', 'open', 'resolved', 'dismissed'].includes(target.lifecycle))
                report('references', target ? 'record_changed' : 'record_missing', { record_id, target_id: ref.id, expected_version: ref.version, current_version: target?.version ?? null, lifecycle: target?.lifecycle ?? null });
        }
        // Question requirement refs describe their immutable origin. The reviewed
        // version is tracked by version_changed, including for closed questions.
        if (row.kind !== 'question')
            for (const ref of row.requirement_refs) {
                const actual = current.get(ref.key);
                if (actual !== ref.version_id)
                    report('references', actual ? 'requirement_changed' : 'requirement_missing', { record_id, requirement_key: ref.key, expected_version_id: ref.version_id, current_version_id: actual ?? null });
            }
    }
    if (selected.has('overlap'))
        overlaps(v, report);
    return [...observed.values()].map(b => b.current_sha256);
}
// Explicit only. Do not add integrity to the default, fast check set.
export function integrityBudget(input) {
    const o = object(input);
    if (!Array.isArray(o.checks) || !o.checks.includes('integrity'))
        return;
    fields(o, ['checks'], ['max_bytes']);
    if (o.checks.length !== 1)
        invalid('INVALID_DATA', 'Run integrity as a separate check.');
    const budget = o.max_bytes ?? 16384;
    if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 512 || budget > 65536)
        invalid('INVALID_BUDGET', 'max_bytes must be 512–65536.');
    return budget;
}
export function diagnose(project, root, input, space, read) {
    const o = object(input);
    fields(o, [], ['checks', 'max_bytes', 'cursor']);
    const identity = binding(project, root);
    function view() {
        const v = read();
        if (space.revision !== v.revision)
            invalid('STALE_REVISION', 'Memory changed during diagnosis. Restart doctor.');
        if (identity !== binding(v.project, root))
            invalid('STALE_BINDING', 'Workspace binding changed during diagnosis.');
        return v;
    }
    if (Array.isArray(o.checks) && o.checks.includes('review')) {
        if (o.checks.length !== 1)
            invalid('INVALID_DATA', 'Run review as a separate check.');
        const v = view(), indexes = checkedIndexes(v);
        return reviewClusters(v, identity, o, indexes.rows, report => inspect(v, new Set(['baselines', 'references', 'overlap']), report, indexes));
    }
    if (o.checks !== undefined && (!Array.isArray(o.checks) || !o.checks.length || o.checks.length > checks.length ||
        new Set(o.checks).size !== o.checks.length || o.checks.some(c => !checks.includes(c))))
        invalid('INVALID_DATA', 'Choose distinct checks from baselines, references, overlap and space.');
    const selected = new Set((o.checks ?? checks));
    const findings = [];
    const counts = { baselines: 0, references: 0, overlap: 0, space: 0 };
    const report = (check, code, details) => { counts[check]++; findings.push({ check, code, ...details }); };
    let observations = [];
    // A space-only probe never loads discovery or opens workspace files.
    if (selected.size > 1 || !selected.has('space')) {
        observations = inspect(view(), selected, report);
    }
    const storage = selected.has('space') ? spaceReport(space) : undefined;
    if (storage?.maintenance_dirty)
        report('space', 'stale_maintenance', { next_step: 'compact-plan' });
    if (storage && storage.projection_version !== PROJECTION_VERSION)
        report('space', 'upgrade_required', { next_step: 'upgrade-plan' });
    if (storage && storage.remaining_stream_bytes < REQUEST_BYTES)
        report('space', 'low_stream_capacity', { remaining_stream_bytes: storage.remaining_stream_bytes });
    // Reusable pages do not imply corruption or a need to run VACUUM.
    if (storage && storage.freelist_bytes >= 16 * 1024 * 1024 && storage.freelist_bytes * 4 >= storage.db_bytes)
        report('space', 'reusable_free_pages', { freelist_bytes: storage.freelist_bytes, db_bytes: storage.db_bytes,
            free_percent: Math.floor(100 * storage.freelist_bytes / storage.db_bytes), next_step: 'compact-plan' });
    const summary = { project_id: project.id, revision: space.revision, status: findings.length ? 'needs_review' : 'ok',
        checks: checks.filter(c => selected.has(c)), counts, ...(storage ? { space: storage } : {}), memory_written: false, execution_authority: false };
    // A file may drift without a Memory commit. Include the actual observations
    // and current workspace binding, not just the revision, in the cursor key.
    const key = hash(['doctor', identity, summary, findings, observations]);
    return boundedPage(findings, summary, o, key);
}
//# sourceMappingURL=doctor.js.map