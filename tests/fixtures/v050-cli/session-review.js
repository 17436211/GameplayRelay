import { createHash } from 'node:crypto';
import { RelayError, bytes } from "./model.js";
import { fields, identifier, object, text } from "./continuity.js";
import { readClaudeSession } from "./session-source.js";
const PAGE_LIMIT = 8;
const CANDIDATE_LIMIT = 24;
const idPattern = /^review-[a-f0-9]{40}$/u;
const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const norm = (value) => value.normalize('NFC').replace(/\s+/gu, ' ').trim().replaceAll('：', ':');
const fail = (code, message) => { throw new RelayError(code, message); };
const DECLARATION = /^(确认|决定|反馈|更正|纠正|撤回)\s*[:：]\s*([^:：\n]{2,48})\s*[:：]\s*(\S.{0,320})$/u;
const UNSPECIFIED_CORRECTION = /^(?:(?:我|这里|刚才|上面|前面)\s*)?(?:更正|纠正|撤回|说错了|改口|之前.*(?:不对|作废)|correction\b|retract\b)/iu;
function readSelections(input) {
    if (input === undefined)
        return [];
    if (!Array.isArray(input) || input.length > 12)
        return fail('INVALID_SESSION_REVIEW', 'Select at most 12 exact user quotes.');
    return input.map(value => {
        const row = object(value);
        fields(row, ['message_id', 'quote', 'kind', 'topic']);
        identifier(row.message_id);
        text(row.quote, 360);
        text(row.topic, 48);
        if (row.kind !== 'decision' && row.kind !== 'feedback')
            return fail('INVALID_SESSION_REVIEW', 'Selection kind must be decision or feedback.');
        if (!row.quote.includes(row.topic) || norm(row.topic).length < 2)
            return fail('INVALID_SESSION_REVIEW', 'Selection topic must occur in the exact quote.');
        return { message_id: row.message_id, quote: row.quote, kind: row.kind, topic: row.topic };
    });
}
export function planSessionReview(project, memory, request) {
    const req = object(request);
    fields(req, ['file', 'session_id'], ['selections']);
    const selections = readSelections(req.selections);
    const seenSelections = new Set(), gaps = new Set();
    const drafts = [];
    const snapshot = { bytes: null, scanned_bytes: 0, pages: 0, skipped_lines: 0 };
    const pageHashes = [];
    const draftKeys = new Set(), userMessages = new Map();
    let last;
    let unknownCorrection = false;
    const add = (draft) => {
        if (norm(draft.topic).length < 2 || !norm(draft.statement))
            return;
        const key = sha([draft.kind, draft.evidence.message_id, draft.topic, draft.quote]);
        if (draftKeys.has(key))
            return;
        if (drafts.length >= CANDIDATE_LIMIT) {
            gaps.add('candidate_limit');
            return;
        }
        draftKeys.add(key);
        drafts.push(draft);
    };
    for (let page = 0; page < PAGE_LIMIT; page++) {
        const got = readClaudeSession(project, { file: req.file, session_id: req.session_id, max_lines: 50, checkpoint: last?.checkpoint });
        if (last && snapshot.bytes !== got.coverage.snapshot_bytes)
            gaps.add('source_changed_during_review');
        if (!last)
            snapshot.bytes = got.coverage.snapshot_bytes;
        last = got;
        if (got.page_sha256)
            pageHashes.push(got.page_sha256);
        snapshot.pages++;
        snapshot.scanned_bytes = got.coverage.byte_end;
        snapshot.skipped_lines += got.coverage.skipped_lines;
        if (got.coverage.skips.invalid_json)
            gaps.add('invalid_source_lines');
        if (got.coverage.skips.missing_identity)
            gaps.add('unattributed_source_lines');
        if (got.gap)
            gaps.add(got.gap);
        for (const e of got.evidence) {
            if (e.actor !== 'user')
                continue;
            const prior = userMessages.get(e.message_id);
            if (prior && prior !== e.content_sha256)
                gaps.add('message_id_conflict');
            userMessages.set(e.message_id, e.content_sha256);
            if (e.excerpt_truncated || e.partial_content) {
                gaps.add('incomplete_user_message');
                continue;
            }
            const quote = e.excerpt.trim();
            const match = DECLARATION.exec(quote);
            // Do not extract declaration-shaped examples, quoted instructions, or fenced code from a larger message.
            if (match && !/[?？]$/u.test(quote)) {
                add({ kind: match[1] === '反馈' ? 'feedback' : 'decision', topic: match[2].trim(), statement: match[3].trim(),
                    correction: ['更正', '纠正', '撤回'].includes(match[1]), evidence: e, quote });
            }
            else if (quote.split('\n').some(line => UNSPECIFIED_CORRECTION.test(line.trim())))
                unknownCorrection = true;
            selections.forEach((selected, index) => {
                if (selected.message_id !== e.message_id || !e.excerpt.includes(selected.quote))
                    return;
                seenSelections.add(index);
                if (match && quote === selected.quote)
                    return; // A declared source topic cannot be relabeled by a selection.
                add({ ...selected, statement: selected.quote, correction: UNSPECIFIED_CORRECTION.test(selected.quote), evidence: e });
            });
        }
        if (got.status !== 'more')
            break;
    }
    if (last?.status === 'more')
        gaps.add('review_scan_limit');
    if (seenSelections.size !== selections.length)
        gaps.add('unverified_selection');
    if (unknownCorrection)
        gaps.add('unresolved_correction');
    if (!userMessages.size && !gaps.size)
        gaps.add('no_attributed_user_messages');
    const memoryRows = memory.rows.filter(r => ['decision', 'scoped_decision', 'question'].includes(r.kind));
    const first = new Map();
    const topicKey = (d) => `${d.kind}:${norm(d.topic)}`;
    const groups = new Map();
    for (const d of drafts) {
        const key = topicKey(d);
        const prior = groups.get(key) ?? [];
        prior.push(d);
        groups.set(key, prior);
    }
    const candidates = drafts.map((draft) => {
        const { evidence: e, kind, topic, statement, quote } = draft;
        const key = topicKey(draft);
        const record_id = `review-${sha([project.id, key]).slice(0, 40)}`;
        const id = `candidate-${sha([record_id, e.source_ref.uri, e.message_id, quote]).slice(0, 40)}`;
        const summary = `${topic}：${statement}`;
        const related = memoryRows.filter(r => r.id === record_id || ((kind === 'feedback') === (r.kind === 'question') &&
            (norm(r.summary).startsWith(norm(topic)) || norm(r.summary) === norm(statement))));
        const same = related.filter(r => norm(r.summary) === norm(summary) || norm(r.summary) === norm(statement));
        const group = groups.get(key);
        const previous = first.get(key);
        if (!previous)
            first.set(key, id);
        const withdrawn = related.some(r => r.id === record_id && ['retired', 'superseded', 'dismissed'].includes(r.lifecycle));
        const conflicts = group.some(r => r.correction || norm(r.statement) !== norm(statement)) ||
            related.some(r => !same.includes(r) || r.scopes.length > 0 || r.lifecycle === 'superseded' || (r.kind === 'scoped_decision' && r.status !== 'accepted'));
        const status = withdrawn ? 'withdrawn' : conflicts || unknownCorrection ? 'conflict' :
            same.length || previous ? 'duplicate' : gaps.size ? 'source_gap' : 'missing';
        return { id, record_id, kind, topic, statement, summary, status,
            related_record_count: related.length,
            related_records: related.slice(0, 3).map(r => ({ id: r.id, version: r.version, summary: [...r.summary].slice(0, 120).join('') })),
            source_ref: { uri: e.source_ref.uri, anchor: `${e.source_ref.anchor}@${e.byte_start}-${e.byte_end}#${e.record_sha256}`, quote },
            source: { message_id: e.message_id, at: e.at, byte_start: e.byte_start, byte_end: e.byte_end,
                record_sha256: e.record_sha256, content_sha256: e.content_sha256 },
        };
    });
    const report = {
        project_id: project.id, base_revision: memory.revision, session_id: req.session_id, scope: 'project', coverage: snapshot, source_digest: sha(pageHashes),
        gaps: [...gaps], candidates, execution_authority: false, memory_written: false,
    };
    if (bytes(report) > 65_000)
        return fail('SESSION_REVIEW_TOO_LARGE', 'Report would exceed 64 KiB; narrow the selected session source before reviewing.');
    return { ...report, review_id: sha(report) };
}
export function prepareReviewChange(project, memory, request) {
    const req = object(request);
    fields(req, ['source', 'review_id', 'candidate_id', 'request_id', 'authorization']);
    const report = planSessionReview(project, memory, req.source);
    if (req.review_id !== report.review_id)
        return fail('STALE_SESSION_REVIEW', 'Source or Memory changed; review the current report again.');
    const candidate = report.candidates.find(c => c.id === req.candidate_id);
    if (report.gaps.length || !candidate || candidate.status !== 'missing')
        return fail('SESSION_REVIEW_NOT_READY', 'Only an explicitly approved missing candidate from a complete review can be prepared.');
    const auth = object(req.authorization), authSource = object(auth.source_ref);
    if (authSource.uri === candidate.source_ref.uri || auth.user_text === candidate.source_ref.quote)
        return fail('INVALID_AUTHORIZATION', 'Historical source text cannot authorize its own write; use the current approval.');
    const { record_id: id, summary, statement, source_ref } = candidate;
    const change = candidate.kind === 'decision'
        ? { type: 'put_scoped_decision', expected_version: null, source_ref,
            decision: { id, summary, scopes: [], requirement_refs: [], code_refs: [], status: 'accepted', rationale: statement, alternatives: [], source_ref } }
        : { type: 'record_question', source_ref, question: { id, project_id: project.id, feature_id: null, module_id: null,
                requirement_key: null, requirement_version_id: null, text: summary, blocks_actions: [], source_ref } };
    return { request_id: req.request_id, authorization: req.authorization, base_revision: memory.revision, changes: [change] };
}
export function prepareReviewWithdrawal(memory, request) {
    const req = object(request);
    fields(req, ['record_id', 'expected_version', 'base_revision', 'reason', 'request_id', 'authorization']);
    if (req.base_revision !== memory.revision)
        return fail('STALE_SESSION_REVIEW', 'Memory changed; inspect the record before withdrawing it.');
    if (typeof req.record_id !== 'string' || !idPattern.test(req.record_id))
        return fail('INVALID_SESSION_REVIEW', 'Select a record created by session review.');
    text(req.reason, 2000);
    const row = memory.rows.find(r => r.id === req.record_id);
    if (!row || row.version !== 1 || req.expected_version !== 1 || !row.source_ref.uri.startsWith('claude-code:') ||
        !/:user@\d+-\d+#[a-f0-9]{64}$/u.test(row.source_ref.anchor) ||
        !((row.kind === 'scoped_decision' && row.lifecycle === 'active') || (row.kind === 'question' && row.lifecycle === 'open')))
        return fail('SESSION_REVIEW_NOT_READY', 'Only an unchanged, active review addition can be withdrawn here; inspect later edits separately.');
    const source_ref = object(req.authorization).source_ref;
    const change = row.kind === 'scoped_decision'
        ? { type: 'retire_memory', record_id: row.id, expected_version: 1, reason: req.reason, source_ref }
        : { type: 'transition_question', question_id: row.id, expected_status: 'open', status: 'dismissed', current_version_id: null, reason: req.reason, source_ref };
    return { request_id: req.request_id, authorization: req.authorization, base_revision: memory.revision, changes: [change] };
}
//# sourceMappingURL=session-review.js.map