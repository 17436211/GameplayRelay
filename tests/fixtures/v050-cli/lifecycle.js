import { RelayError, moduleKey, bytes } from "./model.js";
import { canonical, hash } from "./data.js";
export const routingDigest = (r) => hash({ concept_groups: r.concept_groups, min_groups: r.min_groups });
function fail(code, message) { throw new RelayError(code, message); }
function object(v) { if (!v || typeof v !== 'object' || Array.isArray(v))
    fail('INVALID_DATA', 'Expected an object.'); return v; }
function fields(v, names) { for (const k of Object.keys(v))
    if (!names.includes(k))
        fail('INVALID_DATA', `Unsupported lifecycle field ${k}.`); for (const k of names)
    if (!(k in v))
        fail('INVALID_DATA', `Missing lifecycle field ${k}.`); }
function text(v, max = 4000) { if (typeof v !== 'string' || !v.trim() || v.length > max || v.includes('\0'))
    fail('INVALID_DATA', 'Invalid lifecycle text.'); }
function id(v) { text(v, 80); if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(v) || v.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(v))
    fail('INVALID_ID', 'Invalid lifecycle ID.'); }
function source(v) { const s = object(v); if (Object.keys(s).some(k => !['uri', 'anchor', 'quote'].includes(k)))
    fail('INVALID_DATA', 'Invalid source fields.'); text(s.uri, 4000); text(s.anchor, 2000); if (s.quote !== undefined)
    text(s.quote, 20000); }
const excerpt = (value) => ({ excerpt: [...value].slice(0, 240).join(''), excerpt_truncated: [...value].length > 240 });
const outcome = (v) => { if (!['confirmed_applicable', 'needs_changes', 'not_applicable'].includes(v))
    fail('INVALID_DATA', 'Invalid review outcome.'); return v; };
export class Lifecycle {
    versions = new Map();
    relations = new Map();
    priorReviews = new Map();
    associationReviews = new Map();
    projectId;
    input;
    constructor(projectId, input) { this.projectId = projectId; this.input = input; }
    track(r, replaces) { const previous = replaces ? this.versions.get(replaces) : undefined; if (replaces && !previous)
        fail('INVALID_REFERENCE', 'Replacement lineage is missing.'); this.versions.set(r.id, { id: r.id, requirement_key: previous?.requirement_key ?? r.id, version_number: (previous?.version_number ?? 0) + 1, feature_id: r.feature_id, module_id: r.module_id, ...(replaces ? { replaces } : {}) }); }
    current(key) { return [...this.versions.values()].find(v => v.requirement_key === key && this.input.currentReq.has(v.id)); }
    requireCurrent(value) { id(value); const v = this.versions.get(value); if (!v || !this.input.currentReq.has(v.id))
        fail('INVALID_REFERENCE', 'Expected a current requirement version in this project.'); return v; }
    sameKey(a, b) { return this.versions.get(a)?.requirement_key === this.versions.get(b)?.requirement_key; }
    recordActive(recordId) { const r = this.input.records.get(recordId), type = this.input.recordTypes.get(recordId); return !!r && ((type === 'decision' && r.lifecycle === 'active') || (type === 'code_pointer' && this.input.currentPointer.has(recordId))); }
    history(id, e, type, record, status) { const rows = this.input.history.get(id) ?? []; rows.push({ event_id: e.id, at: e.recorded_at, type, lifecycle: status, source_ref: e.source_ref, record: structuredClone(record), ...(e.reason ? { change_reason: e.reason } : {}) }); this.input.history.set(id, rows); }
    handle(e) {
        const names = { amend_requirement_routing: ['requirement_id', 'expected_routing_digest', 'concept_groups', 'min_groups', 'reason'], record_requirement_relation: ['relation'], review_requirement_relation: ['relation_id', 'expected_from_version_id', 'expected_to_version_id', 'from_version_id', 'to_version_id', 'reason'], retire_requirement_relation: ['relation_id', 'reason'], review_prior_work: ['state_id', 'target_version_id', 'outcome', 'reason'], review_association: ['record_id', 'target_version_id', 'expected_requirement_ids', 'outcome', 'reason'] };
        if (!names[e.type])
            return false;
        fields(e, ['id', 'type', 'recorded_at', 'source_ref', ...names[e.type]]);
        if (['review_prior_work', 'review_association'].includes(e.type) && [...this.input.history.keys()].some(k => k.toLowerCase() === e.id.toLowerCase()))
            fail('DUPLICATE_ID', 'Review ID collides with an existing history record.');
        source(e.source_ref);
        if ('reason' in e)
            text(e.reason);
        if (e.type === 'amend_requirement_routing') {
            const v = this.requireCurrent(e.requirement_id), r = this.input.records.get(v.id);
            if (e.expected_routing_digest !== routingDigest(r))
                fail('STALE_ROUTING', 'Routing changed since preview.');
            if (!Array.isArray(e.concept_groups) || !e.concept_groups.length || e.concept_groups.length > 100)
                fail('INVALID_DATA', 'Routing groups must contain 1–100 groups.');
            for (const group of e.concept_groups) {
                if (!Array.isArray(group) || !group.length || group.length > 200)
                    fail('INVALID_DATA', 'Invalid routing group.');
                for (const term of group)
                    text(term, 1000);
                if (new Set(group.map(t => t.toLowerCase())).size !== group.length)
                    fail('DUPLICATE_ID', 'Duplicate routing terms.');
            }
            if (!Number.isSafeInteger(e.min_groups) || e.min_groups < 1 || e.min_groups > e.concept_groups.length)
                fail('INVALID_DATA', 'Invalid routing threshold.');
            const updated = { ...r, concept_groups: e.concept_groups, min_groups: e.min_groups };
            this.input.records.set(v.id, updated);
            this.history(v.id, e, 'requirement', updated, 'active');
        }
        else if (e.type === 'record_requirement_relation') {
            const raw = object(e.relation);
            fields(raw, ['id', 'project_id', 'from_version_id', 'to_requirement_key', 'to_version_id', 'kind', 'source_ref']);
            id(raw.id);
            source(raw.source_ref);
            if (raw.project_id !== this.projectId)
                fail('PROJECT_MISMATCH', 'Relation endpoints must belong to this project.');
            const from = this.requireCurrent(raw.from_version_id), to = this.requireCurrent(raw.to_version_id);
            if (raw.to_requirement_key !== to.requirement_key)
                fail('INVALID_REFERENCE', 'Target key/version mismatch.');
            if (from.requirement_key === to.requirement_key || !['depends_on', 'related_to'].includes(raw.kind))
                fail('INVALID_REFERENCE', 'Relation needs distinct requirements and a supported kind.');
            if (this.relations.has(raw.id) || [...this.input.history.keys(), ...this.input.records.keys()].some(k => k.toLowerCase() === raw.id.toLowerCase()))
                fail('DUPLICATE_ID', 'Relation ID already exists.');
            if (this.relations.size >= 2000)
                fail('LIFECYCLE_CAPACITY', 'At most 2000 relation records are supported per project.');
            const r = raw;
            this.relations.set(r.id, { record: r, active: true });
            this.history(r.id, e, 'requirement_relation', r, 'active');
        }
        else if (e.type === 'review_requirement_relation' || e.type === 'retire_requirement_relation') {
            id(e.relation_id);
            const r = this.relations.get(e.relation_id);
            if (!r?.active)
                fail('INVALID_REFERENCE', 'Relation is missing or retired.');
            if (e.type === 'retire_requirement_relation') {
                r.active = false;
                this.history(r.record.id, e, 'requirement_relation', r.record, 'retired');
            }
            else {
                const from = this.requireCurrent(e.from_version_id), to = this.requireCurrent(e.to_version_id);
                if (e.expected_from_version_id !== r.record.from_version_id || e.expected_to_version_id !== r.record.to_version_id || !this.sameKey(from.id, r.record.from_version_id) || to.requirement_key !== r.record.to_requirement_key)
                    fail('STALE_RELATION', 'Relation review must name the stored endpoints and their current versions.');
                r.record = { ...r.record, from_version_id: from.id, to_version_id: to.id, source_ref: e.source_ref };
                this.history(r.record.id, e, 'requirement_relation', r.record, 'active');
            }
        }
        else if (e.type === 'review_prior_work') {
            id(e.state_id);
            const target = this.requireCurrent(e.target_version_id), s = this.input.records.get(e.state_id);
            if (!s || this.input.recordTypes.get(s.id) !== 'state' || !this.input.currentState.has(s.id) || !s.requirement_id || s.requirement_id === target.id || !this.sameKey(s.requirement_id, target.id))
                fail('INVALID_REFERENCE', 'Review must identify prior implementation of this logical requirement.');
            const review = { event_id: e.id, source_ref: e.source_ref, outcome: outcome(e.outcome), reason: e.reason };
            this.priorReviews.set(`${s.id}:${target.id}`, review);
            this.history(e.id, e, 'prior_work_review', e, review.outcome);
        }
        else {
            id(e.record_id);
            const target = this.requireCurrent(e.target_version_id), r = this.input.records.get(e.record_id);
            if (!r || !this.recordActive(e.record_id) || r.feature_id !== target.feature_id || r.module_id !== target.module_id || !r.requirement_ids.some(v => this.sameKey(v, target.id)))
                fail('INVALID_REFERENCE', 'Association review must bind an active record to a related current version in the same Module.');
            if (canonical(e.expected_requirement_ids) !== canonical(r.requirement_ids))
                fail('STALE_ASSOCIATION', 'Original association IDs differ from the preview.');
            // Confirmation observes all jointly referenced current versions. A later change invalidates it.
            const expected_ids = r.requirement_ids.map(v => this.current(this.versions.get(v).requirement_key).id);
            const review = { event_id: e.id, source_ref: e.source_ref, outcome: outcome(e.outcome), reason: e.reason, expected_ids };
            this.associationReviews.set(`${r.id}:${target.id}`, review);
            this.history(e.id, e, 'association_review', e, review.outcome);
        }
        if (this.priorReviews.size + this.associationReviews.size > 10000)
            fail('LIFECYCLE_CAPACITY', 'Review index exceeds 10000 entries.');
        return true;
    }
    project(modules) {
        for (const m of Object.values(modules)) {
            m.lifecycle = { items: [] };
            m.requirements = m.requirements.map(r => ({ ...r, requirement_key: this.versions.get(r.id).requirement_key, version_number: this.versions.get(r.id).version_number }));
        }
        const push = (target, item) => {
            // Current summaries retain locators, not source quotes or historical bodies.
            const { uri, anchor } = item.source_ref;
            modules[moduleKey(target.feature_id, target.module_id)].lifecycle.items.push({ ...item, source_ref: { uri, anchor }, ...(item.review_source_ref ? { review_source_ref: { uri: item.review_source_ref.uri, anchor: item.review_source_ref.anchor } } : {}) });
        };
        for (const [recordId, r] of this.input.records) {
            if (this.input.recordTypes.get(recordId) === 'state') {
                const s = r;
                if (!s.requirement_id || !this.input.currentState.has(s.id))
                    continue;
                const old = this.versions.get(s.requirement_id), target = this.current(old.requirement_key);
                if (!target || target.id === s.requirement_id)
                    continue;
                const review = this.priorReviews.get(`${s.id}:${target.id}`);
                push(target, { id: `prior:${s.id}:${target.id}`, kind: 'prior_work', requirement_key: target.requirement_key, target_version_id: target.id, from_version_id: s.requirement_id, record_id: s.id, status: review?.outcome ?? 'needs_review', source_ref: s.source_ref, ...excerpt(s.fact), observed_at: s.observed_at, outcomes: [...new Set(s.verification.map(v => v.outcome))], ...(review ? { review_event_id: review.event_id, review_source_ref: review.source_ref, reason: review.reason } : {}) });
            }
            else if (this.recordActive(recordId)) {
                const record = r, invalid = record.requirement_ids.filter(id => !this.input.currentReq.has(id));
                if (!invalid.length)
                    continue;
                const targets = new Map(record.requirement_ids.map(id => { const target = this.current(this.versions.get(id).requirement_key); return [target.id, target]; }));
                for (const target of targets.values()) {
                    const rawReview = this.associationReviews.get(`${record.id}:${target.id}`);
                    const expected = record.requirement_ids.map(v => this.current(this.versions.get(v).requirement_key).id);
                    const review = rawReview && canonical(rawReview.expected_ids) === canonical(expected) ? rawReview : undefined;
                    push(target, { id: `association:${record.id}:${target.id}`, kind: 'association', requirement_key: target.requirement_key, target_version_id: target.id, record_id: record.id, status: review?.outcome ?? 'needs_review', source_ref: record.source_ref, record_type: this.input.recordTypes.get(recordId), ...excerpt('summary' in record ? record.summary : `${record.path} :: ${record.symbol}`), original_requirement_ids: record.requirement_ids, invalid_requirement_ids: invalid, ...(review ? { review_event_id: review.event_id, review_source_ref: review.source_ref, reason: review.reason } : {}) });
                    if (review?.outcome === 'confirmed_applicable') {
                        const m = modules[moduleKey(target.feature_id, target.module_id)];
                        if ('body' in record) {
                            let d = m.decision_refs.find(d => d.id === record.id);
                            if (!d) {
                                const { body: _, ...ref } = record;
                                d = { ...ref, requirement_ids: [] };
                                m.decision_refs.push(d);
                            }
                            if (!d.requirement_ids.includes(target.id))
                                d.requirement_ids.push(target.id);
                        }
                        else {
                            let p = m.code_pointers.find(p => p.id === record.id);
                            if (!p) {
                                p = { ...record, requirement_ids: [] };
                                m.code_pointers.push(p);
                            }
                            if (!p.requirement_ids.includes(target.id))
                                p.requirement_ids.push(target.id);
                        }
                    }
                }
            }
        }
        const graph = new Map();
        for (const { record: r, active } of this.relations.values())
            if (active && r.kind === 'depends_on') {
                const key = this.versions.get(r.from_version_id).requirement_key;
                graph.set(key, [...(graph.get(key) ?? []), r.to_requirement_key]);
            }
        const reaches = (start, end) => { const seen = new Set(), stack = [start]; while (stack.length) {
            const next = stack.pop();
            if (next === end)
                return true;
            if (seen.has(next))
                continue;
            seen.add(next);
            stack.push(...(graph.get(next) ?? []));
        } return false; };
        for (const { record: r, active } of this.relations.values())
            if (active) {
                const from = this.current(this.versions.get(r.from_version_id).requirement_key), to = this.current(r.to_requirement_key);
                push(from, { id: `relation:${r.id}`, kind: 'relation', record_id: r.id, requirement_key: from.requirement_key, target_version_id: from.id, from_version_id: r.from_version_id, current_target_version_id: to.id, original_requirement_ids: [r.from_version_id, r.to_version_id], status: from.id === r.from_version_id && to.id === r.to_version_id ? 'confirmed_applicable' : 'needs_review', source_ref: r.source_ref, relation_kind: r.kind, cycle: r.kind === 'depends_on' && reaches(to.requirement_key, from.requirement_key) });
            }
        // Only explicit, known IDs are diagnosed. No fuzzy NLP dependency inference.
        const obsolete = new Map([...this.versions.values()].filter(v => !this.input.currentReq.has(v.id)).map(v => [v.id, v]));
        for (const m of Object.values(modules))
            for (const r of m.requirements) {
                const text = [r.statement, ...r.acceptance.flatMap(c => [c.precondition, c.action, c.expected])].join('\n');
                const tokens = new Set((text.match(/[A-Za-z0-9][A-Za-z0-9_.-]*/g) ?? []).map(t => t.replace(/\.+$/, '')));
                for (const token of tokens) {
                    const v = obsolete.get(token);
                    if (v)
                        push(this.versions.get(r.id), { id: `text:${r.id}:${token}`, kind: 'text_reference', requirement_key: r.requirement_key, target_version_id: r.id, from_version_id: token, current_target_version_id: this.current(v.requirement_key).id, status: 'needs_review', source_ref: r.source_ref });
                }
            }
        for (const m of Object.values(modules))
            m.lifecycle.items.sort((a, b) => a.id.localeCompare(b.id, 'en'));
        if (bytes([...this.versions.values()]) + Object.values(modules).reduce((n, m) => n + bytes(m.lifecycle), 0) > 8 * 1024 * 1024)
            fail('LIFECYCLE_CAPACITY', 'Lifecycle derived indexes exceed 8 MiB; old Memory was retained.');
    }
}
//# sourceMappingURL=lifecycle.js.map