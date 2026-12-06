import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { RelayError } from "./model.js";
const READ_LIMIT = 256 * 1024;
const CHECKPOINT_WINDOW = 4096;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u;
const HASH = /^[0-9a-f]{64}$/u;
const decoder = new TextDecoder('utf-8', { fatal: true });
const digest = (value) => createHash('sha256').update(value).digest('hex');
const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const integer = (value, min, max) => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const hashValue = (value) => typeof value === 'string' && HASH.test(value);
const fail = (code, message) => { throw new RelayError(code, message); };
function readAt(fd, offset, length) {
    const data = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
        const count = readSync(fd, data, read, length - read, offset + read);
        if (!count)
            break;
        read += count;
    }
    if (read !== length)
        fail('SESSION_SOURCE_CHANGED', 'The source changed while being read; retry the same checkpoint.');
    return data;
}
const reservedText = /<(?:local-command-[\w-]+|command-(?:name|message|args)|system-reminder)(?:\s|>)/iu;
export function readClaudeSession(project, request) {
    const req = object(request);
    if (!req || Object.keys(req).some(key => !['file', 'session_id', 'max_lines', 'checkpoint'].includes(key)))
        return fail('INVALID_SESSION_SOURCE', 'Supply file, session_id and optionally max_lines and checkpoint.');
    const { file, session_id: sessionId } = req;
    const maxLines = req.max_lines ?? 20;
    if (typeof file !== 'string' || !isAbsolute(file) || file.includes('\0') || typeof sessionId !== 'string' || !ID.test(sessionId) ||
        basename(file) !== `${sessionId}.jsonl` || !integer(maxLines, 1, 50))
        return fail('INVALID_SESSION_SOURCE', 'Use an explicit absolute <session_id>.jsonl file and max_lines from 1 to 50.');
    const target = resolve(file);
    const sourceKey = digest(JSON.stringify([project.id, project.workspace, target, sessionId]));
    const sourceRef = `claude-code:${sessionId}`;
    const cursor = req.checkpoint === undefined || req.checkpoint === null ? null : object(req.checkpoint);
    if (cursor === undefined || (cursor && (Object.keys(cursor).length !== 6 || cursor.version !== 1 || cursor.source_key !== sourceKey ||
        !integer(cursor.offset, 0, Number.MAX_SAFE_INTEGER) || typeof cursor.file_id !== 'string' ||
        !hashValue(cursor.start_sha256) || !hashValue(cursor.boundary_sha256))))
        return fail('INVALID_SESSION_CHECKPOINT', 'Checkpoint must come from this source and project.');
    const start = (cursor?.offset ?? 0);
    const result = {
        source: { client: 'claude-code', project_id: project.id, session_id: sessionId, uri: sourceRef },
        scope: 'selected_local_file_only', execution_authority: false, memory_written: false,
    };
    const evidence = [];
    const coverage = {
        byte_start: start, byte_end: start, snapshot_bytes: null, lines: 0, skipped_lines: 0, partial_content_lines: 0,
        skips: { invalid_json: 0, metadata_or_non_message: 0, missing_identity: 0, no_exportable_content: 0 },
    };
    const skip = (reason) => { coverage.skipped_lines++; coverage.skips[reason]++; };
    let stat;
    try {
        stat = lstatSync(target, { bigint: true });
    }
    catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code ?? ''))
            throw error;
        return { ...result, status: 'unavailable', coverage, evidence, checkpoint: cursor, page_sha256: null, gap: 'source_unavailable' };
    }
    if (!stat.isFile())
        return fail('INVALID_SESSION_SOURCE', 'Source must be a regular file, with no symlink at the file.');
    const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const opened = fstatSync(fd, { bigint: true });
        const fileId = `${opened.dev}:${opened.ino}`;
        const size = Number(opened.size);
        if (!opened.isFile() || stat.dev !== opened.dev || stat.ino !== opened.ino || !Number.isSafeInteger(size))
            return fail('SESSION_SOURCE_CHANGED', 'Could not establish a stable regular source file.');
        coverage.snapshot_bytes = size;
        const startHash = (offset) => digest(readAt(fd, 0, Math.min(offset, CHECKPOINT_WINDOW)));
        const boundary = (offset) => {
            const low = Math.max(0, offset - CHECKPOINT_WINDOW);
            return readAt(fd, low, offset - low);
        };
        if (cursor) {
            if (size < start || cursor.file_id !== fileId)
                return fail('STALE_SESSION_CHECKPOINT', 'Source was shortened or replaced; restart the scan explicitly.');
            const previous = boundary(start);
            if ((start > 0 && previous.at(-1) !== 10) || digest(previous) !== cursor.boundary_sha256 || startHash(start) !== cursor.start_sha256)
                return fail('STALE_SESSION_CHECKPOINT', 'Source differs at a checkpoint boundary; restart the scan explicitly.');
        }
        const page = readAt(fd, start, Math.min(size - start, READ_LIMIT));
        let index = 0;
        let gap = null;
        while (index < page.length && coverage.lines < maxLines) {
            const end = page.indexOf(10, index);
            if (end < 0) {
                gap = start + page.length < size ? (index === 0 ? 'line_exceeds_read_limit' : null) : 'unterminated_last_line';
                break;
            }
            const bytes = page.subarray(index, end);
            const lineStart = start + index;
            index = end + 1;
            coverage.lines++;
            let row;
            try {
                row = object(JSON.parse(decoder.decode(bytes)));
            }
            catch {
                skip('invalid_json');
                continue;
            }
            const message = object(row?.message);
            const role = row?.type;
            if (!row || !message || (role !== 'user' && role !== 'assistant') || row.isMeta === true || row.isSidechain === true ||
                row.isCompactSummary === true || row.isVisibleInTranscriptOnly === true || message.role !== role) {
                skip('metadata_or_non_message');
                continue;
            }
            const messageId = row.uuid;
            const cwd = row.cwd;
            if (typeof messageId !== 'string' || !ID.test(messageId) || typeof row.sessionId !== 'string' || typeof cwd !== 'string' || !isAbsolute(cwd)) {
                skip('missing_identity');
                continue;
            }
            if (row.sessionId !== sessionId)
                return fail('SESSION_ID_MISMATCH', 'A message belongs to a different session than the selected source.');
            // Lexical scope check only; never open paths mentioned by the transcript.
            const rel = relative(project.workspace, cwd);
            if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
                return fail('SESSION_PROJECT_MISMATCH', 'A message belongs to a workspace outside the selected project.');
            const content = message.content;
            const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content.map(object) : [];
            const toolResults = blocks.filter(b => b?.type === 'tool_result');
            const toolEnvelope = toolResults.length > 0 || row.toolUseResult !== undefined || row.sourceToolAssistantUUID !== undefined;
            const text = blocks.flatMap(b => b?.type === 'text' && typeof b.text === 'string' && !reservedText.test(b.text) ? [b.text] : []);
            const partial_content = blocks.some(b => !b || b.type !== 'text' || typeof b.text !== 'string' || reservedText.test(b.text));
            if (partial_content)
                coverage.partial_content_lines++;
            const recordSha = digest(bytes);
            const add = (actor, value) => {
                const preview = [...value].slice(0, 400).join('');
                evidence.push({
                    actor, message_id: messageId, parent_message_id: typeof row.parentUuid === 'string' && ID.test(row.parentUuid) ? row.parentUuid : null,
                    at: typeof row.timestamp === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(row.timestamp) && row.timestamp.length <= 40 ? row.timestamp : null,
                    byte_start: lineStart, byte_end: start + index, record_sha256: recordSha, content_sha256: digest(value),
                    source_ref: { uri: sourceRef, anchor: `${messageId}:${actor}` }, excerpt: preview, excerpt_truncated: preview.length < value.length, partial_content,
                });
            };
            // Tool results often travel inside "user" envelopes. Never treat mixed user text as a human confirmation.
            if (text.length && !(role === 'user' && toolEnvelope))
                add(role, text.join('\n'));
            else if (!toolResults.length)
                skip('no_exportable_content');
            if (toolResults.length)
                add('tool', JSON.stringify(toolResults));
        }
        coverage.byte_end = start + index;
        const checkpoint = {
            version: 1, source_key: sourceKey, file_id: fileId, offset: coverage.byte_end,
            start_sha256: startHash(coverage.byte_end), boundary_sha256: digest(boundary(coverage.byte_end)),
        };
        const after = fstatSync(fd, { bigint: true });
        if (after.size < opened.size || (after.size === opened.size && after.mtimeNs !== opened.mtimeNs))
            return fail('SESSION_SOURCE_CHANGED', 'The source changed while being read; retry the same checkpoint.');
        const status = gap ? 'incomplete' : coverage.byte_end < size ? 'more' : 'end_of_snapshot';
        return { ...result, status, coverage, evidence, checkpoint, page_sha256: digest(page.subarray(0, index)), gap };
    }
    finally {
        closeSync(fd);
    }
}
//# sourceMappingURL=session-source.js.map