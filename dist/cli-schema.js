import { RelayError } from "./model.js";
import { CLI_VERSION } from "./version.js";
import { draftActions, draftLimits } from "./draft.js";
// Small advisory examples, independent of projects. Incomplete slots are
// intentionally null so that verbatim templates cannot authorize a write.
const page = { limit: [1, 20], max_bytes: [512, 65536], continuation: 'Repeat the filters with next_cursor as cursor. Restart after a revision change.' };
const source = { uri: null, anchor: null, quote: null };
const topics = {
    draft: { usage: 'draft [--task-id ID] [--requested-action ACTION] [--feature ID [--module ID]] [--out NEW.json] | draft --input FILE [--out DELTA.json]',
        template: { draft_version: '1', project_id: null, base_revision: null, task_id: null, requested_action: null, scope: null,
            context_token: null, source_ref: null, review: null, candidates: [], approved_ids: [] },
        candidate: { id: null, depends_on: [], read_refs: [], change: { type: null } }, actions: draftActions, limits: draftLimits,
        note: 'Save outside Memory and registered workspaces. Read originals and evidence. After explicit approval add exact authorization, source_ref and review. Use prepare --preview-resume on the delta. Never append a draft.' },
    discover: { usage: 'discover --query TEXT [--kinds CSV] [--limit N]', template: { query: null }, optional: ['kinds', 'scopes', 'limit', 'cursor', 'max_bytes'], page },
    records: { usage: 'records --ids CSV [--limit N]', template: { ids: [null] }, optional: ['limit', 'cursor', 'max_bytes'], max_ids: 100, page },
    tasks: { usage: 'tasks [--status active|paused|completed|all] [--limit N]', template: {}, optional: ['status', 'limit', 'cursor', 'max_bytes'], page },
    handoff: { usage: 'handoff context [--task-id ID] [--requirement-keys CSV]', template: {},
        optional: ['task_id', 'requirement_keys', 'query', 'requested_action', 'scope', 'max_bytes', 'cursor'],
        note: 'Read all required pages. Keep the same scope for prepare. The context_token cannot grant permission.' },
    prepare: { usage: 'prepare --input DELTA.json --preview-resume [--out NEW.json]',
        template: { context_token: null, authorization: { action: 'write_memory', project_id: null, source_ref: source },
            source_ref: source, checkpoint: { next_action: null }, review: null },
        note: 'Active task only. Use the exact current authorization quote and real evidence. Review all seven categories. A reviewed category with no authorized change is unchanged. Use incomplete only for an unfinished check. Use changes instead of named fields for complex edits. Never submit the template.' },
    append: { usage: 'append --input PREPARED.json --verify',
        note: 'Use only the unchanged file from the accepted preview. Match committed_revision to candidate_revision and check verification.status. Never recreate the request after a committed or unknown outcome.' }
};
export function schema(args) {
    const allowed = Object.keys(topics);
    if (args.length !== 1 || !Object.hasOwn(topics, args[0]))
        throw new RelayError('invalid_arguments', 'Expected schema followed by one supported topic.', { field: 'topic', allowed });
    const topic = args[0];
    return { command: topic, cli_version: CLI_VERSION, memory_written: false, requires: '--store DIR --project ID',
        ...(['discover', 'records', 'tasks', 'handoff'].includes(topic) ? { input: 'Use --input FILE or inline flags, never both.' } : {}), ...topics[topic] };
}
//# sourceMappingURL=cli-schema.js.map