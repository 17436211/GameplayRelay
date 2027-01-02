import { RelayError } from "./model.js";
// Advice is descriptive. The CLI never retries, refreshes a token or grants
// permission on behalf of a caller. Commit outcomes take precedence.
function correction(code, details) {
    if (details.unlock_error)
        return { retry_policy: 'stop', next_step: 'Stop. Preserve the original request and any receipt. Only commit_state=committed confirms publication. Check verification separately. Do not remove locks or resubmit. Have the operator check lock ownership and the original receipt.' };
    if (code === 'COMMITTED_VERIFY_FAILED')
        return { retry_policy: 'same_request_only', next_step: 'Already committed. Preserve committed_revision. Inspect verification first. Only recheck with append --verify --input <original-file> using the same project and store. Never prepare a replacement.' };
    if (details.commit_state === 'committed')
        return { retry_policy: 'stop', next_step: 'The operation committed. Inspect the receipt and the failed phase. Do not repeat the operation.' };
    if (code === 'COMMIT_UNKNOWN' || details.retry === 'same_request_only')
        return { retry_policy: 'same_request_only', next_step: 'Check the original receipt first. If retry is necessary use only the identical original request, authorization and request_id. Never create a replacement.' };
    if (code === 'REQUEST_ID_REUSED')
        return { retry_policy: 'stop', next_step: 'Review the original request and receipt. Do not change the ID to bypass a mismatch.' };
    if (code === 'PREVIEW_REQUIRED')
        return { retry_policy: 'stop', next_step: 'Run prepare --input DELTA.json --preview-resume --out NEW.json. Review the actual action and effects. Never append a draft or edit a request.' };
    if (code === 'INCOMPLETE_DEPENDENCIES' || code === 'MANUAL_REVIEW_REQUIRED')
        return { retry_policy: 'stop', next_step: 'Read the original records and evidence. Ask for a complete, explicit selection. Never infer approval or automatically resolve conflicts.' };
    if (code === 'INVALID_DATA' && details.field === 'approved_ids' && details.max_additions !== undefined)
        return { retry_policy: 'review_context', next_step: 'Split into dependency-closed batches. After each commit, obtain fresh context and confirm the next selection before preview.' };
    if (code === 'UNSAFE_PATH' && details.field === '--out')
        return { retry_policy: 'stop', next_step: 'Create a new .json file in a trusted directory outside Memory and all registered primary and evidence workspaces. Avoid links and aliases.' };
    if (code === 'UNSAFE_PATH' && details.field === '--input')
        return { retry_policy: 'stop', next_step: 'Use a regular .json file outside Memory in a trusted directory without aliases. Create a new file for output.' };
    if (details.route === 'change-plan')
        return { retry_policy: 'review_context', next_step: 'Review the current requirement key and exact version. Use change-plan --input PLAN.json with change.operation=' + details.operation + '. Review all impacts, then with explicit permission use change-prepare --input APPROVED.json --out NEW.json and append --input NEW.json --verify. Read fresh handoff context before further changes.' };
    if (details.format === 'inline_json')
        return { retry_policy: 'correct_input', next_step: 'Save a UTF-8 file and supply its path to --input. For reads, see schema discover, schema records or schema tasks for inline flags.' };
    if (details.format === 'powershell_object')
        return { retry_policy: 'correct_input', next_step: 'Regenerate from the original object with ConvertTo-Json -InputObject $request -Depth 64. Save as UTF-8. Check nested objects and the original quote before proceeding.' };
    if (code === 'INVALID_AUTHORIZATION' || String(details.field ?? '').startsWith('authorization'))
        return { retry_policy: 'stop', next_step: 'Confirm current explicit permission, project and action. Use the exact original quote. Never infer permission or edit the quote to fit.' };
    if (code === 'WRITE_LOCKED')
        return { retry_policy: 'wait_then_review', next_step: 'Wait for the writer, check the original receipt and current revision first. Do not remove locks or regenerate a request.' };
    if (code === 'CORRUPT_STORE')
        return { retry_policy: 'stop', next_step: 'Preserve the database and backups. Stop writing and inspect doctor --checks integrity on an isolated copy.' };
    if (code === 'STALE_CURSOR' || code === 'INVALID_CURSOR')
        return { retry_policy: 'review_context', next_step: 'Restart the same read without the cursor. Do not mix pages across revisions or scope.' };
    if (['STALE_CONTEXT', 'INVALID_CONTEXT', 'CONTEXT_EXPIRED', 'STALE_RECORD', 'STALE_QUESTION', 'STALE_REQUIREMENT', 'STALE_BINDING', 'STALE_REVISION', 'INVALID_REFERENCE', 'INVALID_SCOPE', 'revision_conflict'].includes(code))
        return { retry_policy: 'review_context', next_step: 'Check project, scope, binding and current versions. For a handoff, read handoff context again and review changes and authority before a new preview. Never auto-resubmit.' };
    if (details.format === 'utf16le' || details.format === 'utf16be' || details.format === 'invalid_utf8')
        return { retry_policy: 'correct_input', next_step: 'Save the original JSON as UTF-8 and recheck it. PowerShell 5.1: Set-Content -LiteralPath $path -Value $json -Encoding UTF8' };
    if (code === 'invalid_json')
        return { retry_policy: 'correct_input', next_step: 'Use one UTF-8 JSON value with double-quoted keys, no trailing comma or Markdown fence. Pass its file path to --input.' };
    if (code === 'store_required')
        return { retry_policy: 'correct_input', next_step: 'Confirm the Memory location and supply --store DIR. Never guess a store.' };
    if (code === 'invalid_command' || code === 'invalid_arguments')
        return { retry_policy: 'correct_input', next_step: 'Check --help on this executable. Use only supported flags once. Keep file and inline query inputs separate.' };
    if (code === 'EEXIST' || code === 'output_exists')
        return { retry_policy: 'stop', next_step: 'Inspect the existing output and any earlier receipt. Do not overwrite or submit an old file.' };
    if (code === 'ENOENT')
        return { retry_policy: 'stop', next_step: 'Check file paths and the selected project. Do not create a missing Memory or reuse an earlier request.' };
    if (code === 'CAPTURE_MISMATCH')
        return { retry_policy: 'correct_input', next_step: 'Review all seven categories. Use review or complete capture_groups. Keep unverified results explicit.' };
    if (code === 'INVALID_ACTION')
        return { retry_policy: 'correct_input', next_step: 'Use analyze, propose, edit or verify for requested_action. It never grants write permission.' };
    if (code === 'UNKNOWN_CR_STATUS' && Array.isArray(details.allowed))
        return { retry_policy: 'correct_input', next_step: 'Check the current Feature in handoff context status_sets. Use a status_id from its allowed IDs only after confirming the intended status.' };
    if (code === 'BUDGET_TOO_SMALL' && details.command === 'handoff context')
        return { retry_policy: 'correct_input', next_step: 'Increase max_bytes within the command limit. Restart handoff context from the first page without the cursor, keeping all other conditions unchanged.' };
    if (code === 'BUDGET_TOO_SMALL')
        return { retry_policy: 'correct_input', next_step: 'Increase max_bytes within the command limit and keep the same filters and cursor. Do not skip a required page.' };
    if (code === 'INVALID_DATA' || code === 'invalid_input' || code === 'INVALID_ID' || code === 'INVALID_BUDGET')
        return { retry_policy: 'correct_input', next_step: 'Check the indicated input against schema <command> or --help. Correct the source input. Do not edit a prepared append or bypass its preview.' };
    return { retry_policy: 'stop', next_step: 'Inspect the error, original input and any receipt before proceeding. Do not retry automatically.' };
}
export function cliError(error) {
    const e = error;
    const code = e?.code ?? 'internal_error';
    const details = error instanceof RelayError ? error.details : undefined;
    const fields = Object.fromEntries(['field', 'missing', 'unknown', 'allowed'].flatMap(k => details?.[k] === undefined ? [] : [[k, details[k]]]));
    return { error: { code, message: e?.message ?? 'Command failed.', ...(details ? { details } : {}),
            ...fields, ...(details?.input_field ? { field: details.input_field } : {}), ...correction(code, details ?? {}) } };
}
export function parseInput(raw) {
    const bom = raw.length >= 2 ? raw.readUInt16BE(0) : 0;
    if (bom === 0xfffe || bom === 0xfeff)
        throw new RelayError('invalid_json', 'Expected UTF-8 JSON, detected UTF-16 BOM.', { field: '--input', format: bom === 0xfffe ? 'utf16le' : 'utf16be' });
    let text;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    }
    catch {
        throw new RelayError('invalid_json', 'Invalid UTF-8 input.', { field: '--input', format: 'invalid_utf8' });
    }
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        // V8 syntax messages can include private input fragments.
        if (isPowerShellObject(text.trim()))
            truncated('--input', 'invalid_json');
        throw new RelayError('invalid_json', 'Malformed JSON input.', { field: '--input' });
    }
    // A literal in a quote, body, query or free text is valid evidence.
    // Inspect only slots where this placeholder could never be a valid value.
    if (isPowerShellObject(value))
        truncated('--input', 'INVALID_DATA');
    // Skip traversal on ordinary large event files, but also check JSON escapes.
    if (text.includes('System.') || text.includes('\\u'))
        checkSlots(value, '', 0);
    return value;
}
const isPowerShellObject = (v) => v === 'System.Collections.Hashtable' || v === 'System.Collections.Specialized.OrderedDictionary' || v === 'System.Object[]';
const slots = new Set([
    'candidates', 'read_refs',
    'authorization', 'changes', 'checkpoint', 'new_question', 'new_state', 'set_status', 'events', 'source_ref', 'capture_groups', 'sources', 'scope', 'preview',
    'change', 'stream', 'task', 'knowledge', 'patch', 'decision', 'state', 'question', 'pointer', 'requirement', 'authority', 'acceptance', 'effective_source_ref',
    'evidence', 'code_refs', 'scopes', 'requirement_refs', 'record_refs', 'verification', 'from', 'categories', 'blocks_actions', 'capture'
]);
// Arrays of free text can lose their container, but their string elements
// are real content. Do not inspect them for type names.
const textLists = new Set(['last_completed', 'preconditions', 'applies_when', 'not_for', 'aliases', 'alternatives', 'approved_ids', 'depends_on']);
function checkSlots(value, path, depth) {
    if (isPowerShellObject(value))
        truncated(path, 'INVALID_DATA');
    if (depth >= 40 || !value || typeof value !== 'object')
        return;
    if (Array.isArray(value)) {
        for (const [i, item] of value.entries())
            checkSlots(item, path + '[' + i + ']', depth + 1);
        return;
    }
    for (const [key, item] of Object.entries(value)) {
        if (slots.has(key) || path.endsWith('.capture') || textLists.has(key) && !Array.isArray(item))
            checkSlots(item, path ? path + '.' + key : key, depth + 1);
    }
}
function truncated(field, code) {
    throw new RelayError(code, 'PowerShell object serialized as a type name.', { field, format: 'powershell_object' });
}
//# sourceMappingURL=cli-errors.js.map