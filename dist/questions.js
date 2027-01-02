import { RelayError, bytes, moduleKey, fieldMismatch } from "./model.js";
import { atField } from "./continuity.js";
function fail(code, message) { throw new RelayError(code, message); }
function object(v) { if (!v || typeof v !== 'object' || Array.isArray(v))
    fail('INVALID_DATA', 'Expected question object.'); return v; }
function fields(v, keys) {
    if (Object.keys(v).every(k => keys.includes(k)) && keys.every(k => Object.hasOwn(v, k)))
        return;
    const issue = fieldMismatch(v, keys, keys);
    throw new RelayError('INVALID_DATA', 'Missing or unsupported question field.', { ...issue, field: issue.unknown[0] ?? issue.field });
}
function text(v, max = 4000) { if (typeof v !== 'string' || !v.trim() || v.length > max || v.includes('\0'))
    fail('INVALID_DATA', 'Invalid question text.'); }
function id(v) { text(v, 80); if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(v) || v.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(v))
    fail('INVALID_ID', 'Invalid question identifier.'); }
function source(v) { const s = object(v); if (Object.keys(s).some(k => !['uri', 'anchor', 'quote'].includes(k)))
    fail('INVALID_DATA', 'Invalid source.'); text(s.uri); text(s.anchor, 2000); if ('quote' in s)
    text(s.quote, 20000); }
const locator = (s) => ({ uri: s.uri, anchor: s.anchor });
const excerpt = (s) => ({ excerpt: [...s].slice(0, 240).join(''), excerpt_truncated: [...s].length > 240 });
export const questionSummary = (q) => { const { text: body, resolution, ...rest } = q; return { ...rest, source_ref: locator(q.source_ref), ...excerpt(body), ...(resolution ? { resolution: { ...excerpt(resolution.reason), source_ref: locator(resolution.source_ref) } } : {}) }; };
export function relevantQuestion(q, feature, module, key) { return (q.feature_id === null || q.feature_id === feature) && (q.module_id === null || q.module_id === module) && (q.requirement_key === null || q.requirement_key === key); }
export class Questions {
    lifecycle;
    records = new Map();
    lowerIds = new Set();
    constructor(lifecycle) { this.lifecycle = lifecycle; }
    handle(e, features) {
        if (!['record_question', 'transition_question'].includes(e.type))
            return false;
        fields(e, ['id', 'type', 'recorded_at', 'source_ref', ...(e.type === 'record_question' ? ['question'] : ['question_id', 'expected_status', 'status', 'current_version_id', 'reason'])]);
        let q;
        if (e.type === 'record_question') {
            const raw = atField('question', () => object(e.question));
            atField('question', () => fields(raw, ['id', 'project_id', 'feature_id', 'module_id', 'requirement_key', 'requirement_version_id', 'text', 'blocks_actions', 'source_ref']));
            const questionId = atField('question.id', () => { id(raw.id); return raw.id; });
            atField('question.text', () => text(raw.text));
            atField('question.source_ref', () => source(raw.source_ref));
            if (raw.project_id !== this.lifecycle.projectId)
                fail('PROJECT_MISMATCH', 'Question belongs to another project.');
            for (const field of ['feature_id', 'module_id', 'requirement_key', 'requirement_version_id'])
                if (raw[field] !== null)
                    atField('question.' + field, () => id(raw[field]));
            const feature = features.find(f => f.id === raw.feature_id);
            if ((raw.feature_id !== null && !feature) || (raw.module_id !== null && (!feature || !feature.modules.some(m => m.id === raw.module_id))))
                fail('INVALID_SCOPE', 'Unknown question scope.');
            if ((raw.requirement_key === null) !== (raw.requirement_version_id === null))
                fail('INVALID_REFERENCE', 'Question key and version must both be specified or both null.');
            if (raw.requirement_key !== null) {
                const r = this.lifecycle.requireCurrent(raw.requirement_version_id);
                if (r.requirement_key !== raw.requirement_key || r.feature_id !== raw.feature_id || r.module_id !== raw.module_id)
                    fail('INVALID_REFERENCE', 'Question scope and current requirement identity differ.');
            }
            if (!Array.isArray(raw.blocks_actions) || raw.blocks_actions.some(a => !['edit', 'verify'].includes(a)) || new Set(raw.blocks_actions).size !== raw.blocks_actions.length)
                throw new RelayError('INVALID_DATA', 'blocks_actions accepts distinct edit/verify values.', { field: 'question.blocks_actions', allowed: ['edit', 'verify'] });
            if (this.lowerIds.has(questionId.toLowerCase()))
                fail('DUPLICATE_ID', `Question ID ${raw.id} already exists. Use transition_question to resolve, dismiss, or reopen an existing question; to revise question wording, dismiss the old question and record a new ID.`);
            if (this.lifecycle.hasHistoryIdCaseInsensitive(questionId))
                fail('DUPLICATE_ID', 'Question ID belongs to an existing record.');
            if (this.records.size >= 2000)
                fail('QUESTION_CAPACITY', 'At most 2000 question records per project.');
            q = { ...raw, status: 'open', created_at: e.recorded_at, updated_at: e.recorded_at, latest_event_id: e.id, reviewed_version_id: raw.requirement_version_id, current_version_id: raw.requirement_version_id, version_changed: false };
        }
        else {
            id(e.question_id);
            const old = this.records.get(e.question_id);
            if (!old)
                fail('INVALID_REFERENCE', 'Question does not exist.');
            text(e.reason);
            if (e.expected_status !== old.status)
                fail('STALE_QUESTION', 'Question status changed; inspect it and prepare again.');
            if (!(old.status === 'open' ? ['resolved', 'dismissed'].includes(e.status) : e.status === 'open'))
                fail('INVALID_TRANSITION', 'Open questions can resolve/dismiss; closed questions can reopen.');
            const current = old.requirement_key ? this.lifecycle.current(old.requirement_key).id : null;
            if (e.current_version_id !== current)
                fail('STALE_QUESTION', 'A transition must acknowledge the current linked version (or null for unlinked questions).');
            q = { ...old, status: e.status, updated_at: e.recorded_at, latest_event_id: e.id, reviewed_version_id: current, current_version_id: current, version_changed: false, resolution: { reason: e.reason, source_ref: e.source_ref } };
        }
        this.records.set(q.id, q);
        this.lowerIds.add(q.id.toLowerCase());
        const history = this.lifecycle.input.history.get(q.id) ?? [];
        history.push({ event_id: e.id, at: e.recorded_at, type: 'question', lifecycle: q.status, source_ref: e.source_ref, record: structuredClone(q) });
        this.lifecycle.input.history.set(q.id, history);
        this.lifecycle.input.historyLowerIds.add(q.id.toLowerCase());
        return true;
    }
    project(manifest, modules, budget = 8 * 1024 * 1024) {
        manifest.scope_questions = [];
        for (const m of Object.values(modules))
            m.questions = [];
        const rows = [...this.records.values()].map(q => { const current = q.requirement_key ? this.lifecycle.current(q.requirement_key).id : null; return { ...q, current_version_id: current, version_changed: current !== q.reviewed_version_id }; }).sort((a, b) => a.id.localeCompare(b.id, 'en'));
        for (const q of rows) {
            const summary = questionSummary(q);
            if (q.module_id !== null)
                modules[moduleKey(q.feature_id, q.module_id)].questions.push(summary);
            else
                manifest.scope_questions.push(summary);
        }
        if (bytes(rows) + bytes(manifest.scope_questions) + Object.values(modules).reduce((n, m) => n + bytes(m.questions), 0) > budget)
            fail('QUESTION_CAPACITY', 'Question derived indexes exceed the projection budget; Memory retained.');
        return rows;
    }
}
//# sourceMappingURL=questions.js.map