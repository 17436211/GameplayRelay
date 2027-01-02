#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLI_VERSION } from "./version.js";
import { cliError, parseInput } from "./cli-errors.js";
import { schema } from "./cli-schema.js";
import { readDraftFile, writeDraftFile } from "./draft-file.js";
import { RelayError } from "./model.js";
import { Store, canonical } from "./store.js";
import { REQUEST_BYTES, FULL_REQUEST_BYTES } from "./limits.js";
import { build } from "./builder.js";
import { readClaudeSession } from "./session-source.js";
import { candidateDigest, prepareWrite, reviewMarkdown, validateCandidates } from "./importer.js";
const BOOLEAN_FLAGS = ['run', 'preview-resume', 'layered', 'verify', 'no-vacuum', 'context-only', 'include-unregistered', 'cr-statuses'];
const HELP = `GameplayRelay ${CLI_VERSION} — CLI + Skill (Node.js 24+)
Usage: node dist/cli.js <command> [options]
  schema        discover|records|tasks|handoff|prepare|append|draft (read-only, no store)
  register      --store DIR --project ID --workspace DIR [--input FILE]
  list          --store DIR [--include-unregistered]
  compatibility --store DIR --project ID
  ensure-ready  --store DIR --project ID [--cr-statuses]
  upgrade-plan  --store DIR --project ID
  upgrade       --store DIR --project ID --input FILE
  upgrade-policy --store DIR --project ID --input FILE
  rollback-upgrade --store DIR --project ID --input FILE
  doctor --store DIR --project ID [--input FILE | [--checks LIST] [--cursor C] [--max-bytes N]]
                Use --checks review alone for up to five review clusters per page.
                Use --checks integrity alone for a read-only replay of the current revision.
                A failed integrity report exits 1. Read status, truncated and omitted_count.
  maintain --store DIR --project ID [--run [--input FILE]]
  maintenance-policy --store DIR --project ID [--input FILE | --run]
  compact-plan  --store DIR --project ID [--input FILE] [--no-vacuum]
  compact       --store DIR --project ID --input FILE [--no-vacuum]
  change-plan   --store DIR --project ID --input FILE
  change-prepare --store DIR --project ID --input FILE --out FILE
  reviews       --store DIR --project ID --input FILE
  questions     --store DIR --project ID [--input FILE]
  overview      --store DIR --project ID [--input FILE | [--feature ID] [--module ID] [--cursor CURSOR] [--max-bytes N]]
                Evidence: [--as-of UTC]. CR status: [--status ID | --status-mode all|unfinished|unset|definitions] [--requirement-key KEY]
  handoff context --store DIR --project ID [--input FILE | [--task-id ID] [--requirement-keys CSV]
                  [--requested-action ACTION] [--query TEXT] [--cursor CURSOR] [--max-bytes N]]
  discover      --store DIR --project ID (--input FILE | --query TEXT [--kinds CSV] [--feature ID [--module ID]] [paging])
  records       --store DIR --project ID (--input FILE | --ids CSV [paging])
  tasks         --store DIR --project ID [--input FILE | [--status active|paused|completed|all] [paging]]
                Paging flags (without --input): --limit 1..20 --cursor CURSOR --max-bytes 512..65536
  resume        --store DIR --project ID [--input FILE] [--layered]
  prepare       --store DIR --project ID --input FILE [--preview-resume] [--out FILE]
  draft         --store DIR --project ID [--input FILE | [--task-id ID] [--requested-action ACTION]
                [--feature ID [--module ID]]] [--out NEW.json] (outside Memory and registered workspaces)
  time-plan     --store DIR --project ID --input FILE
  time-prepare  --store DIR --project ID --input FILE --out FILE
  project-plan  --store DIR --project ID --input FILE
  project-apply --store DIR --project ID --input FILE
  build         --store DIR [--project ID | --workspace DIR] --query FILE [--budget-bytes N] [--context-only]
  write         --store DIR --project ID --input FILE
  append        --store DIR --project ID --input FILE [--verify]
  inspect       --store DIR --project ID [--input FILE]
  export        --store DIR --project ID --out FILE
  get-history   --store DIR --project ID --input FILE
  session-source --store DIR --project ID --input FILE
  session-review --store DIR --project ID --input FILE
  session-review-prepare --store DIR --project ID --input FILE --out FILE
  session-review-withdraw --store DIR --project ID --input FILE --out FILE
  review-import --input FILE --out DIR
  promote       --store DIR --project ID --input FILE --review FILE --out FILE [--base-revision HASH]
Store may also be set by GAMEPLAY_RELAY_HOME. Paths are resolved from current directory.
build is read-only; stdout includes {context,trace}. Save diagnostics with caller redirection.
write requires an explicit authorization record and expected base_revision in its input.
append requires only new events, request_id, authorization and expected base_revision.
inspect reads bounded current records; export writes the complete stream to a new file only.
promote only prepares a request file; it does not write Memory.
Semantic context statuses use exit 0; command errors use exit 1 with JSON error.
`;
function readJSON(path, maxBytes = REQUEST_BYTES) {
    if (/^\s*[\[{]/.test(path.trimStart()) && !existsSync(path))
        throw new RelayError('invalid_input', 'Pass a JSON file path, not a serialized value.', { field: '--input', format: 'inline_json' });
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink())
        throw new RelayError('invalid_input', 'Input must be a regular JSON file.');
    if (st.size > maxBytes)
        throw new RelayError('REQUEST_TOO_LARGE', `Input exceeds ${maxBytes} bytes for this command; append accepts new events without the old stream.`);
    return parseInput(readFileSync(path));
}
export function run(argv) {
    if (!argv.length || argv[0] === 'help')
        return HELP;
    const pageFlags = ['limit', 'cursor', 'max-bytes'];
    const commands = {
        '--version': ['store', 'project'],
        schema: ['store', 'project'],
        register: ['store', 'project', 'workspace', 'input'], list: ['store', 'include-unregistered'],
        compatibility: ['store', 'project'], 'ensure-ready': ['store', 'project', 'cr-statuses'], 'upgrade-plan': ['store', 'project'],
        upgrade: ['store', 'project', 'input'], 'upgrade-policy': ['store', 'project', 'input'], 'rollback-upgrade': ['store', 'project', 'input'],
        doctor: ['store', 'project', 'input', 'checks', 'max-bytes', 'cursor'], maintain: ['store', 'project', 'input', 'run'],
        'maintenance-policy': ['store', 'project', 'input', 'run'], 'compact-plan': ['store', 'project', 'input', 'no-vacuum'], compact: ['store', 'project', 'input', 'no-vacuum'],
        handoff: ['store', 'project', 'input', 'task-id', 'requirement-keys', 'requested-action', 'cursor', 'max-bytes', 'query'],
        draft: ['store', 'project', 'input', 'out', 'task-id', 'requested-action', 'feature', 'module'],
        discover: ['store', 'project', 'input', 'query', 'kinds', 'feature', 'module', ...pageFlags],
        records: ['store', 'project', 'input', 'ids', ...pageFlags], tasks: ['store', 'project', 'input', 'status', ...pageFlags],
        resume: ['store', 'project', 'input', 'layered'], prepare: ['store', 'project', 'input', 'out', 'preview-resume'],
        questions: ['store', 'project', 'input'], overview: ['store', 'project', 'input', 'feature', 'module', 'as-of', 'cursor', 'max-bytes', 'status', 'status-mode', 'requirement-key'],
        'change-plan': ['store', 'project', 'input'], 'change-prepare': ['store', 'project', 'input', 'out'], reviews: ['store', 'project', 'input'],
        'time-plan': ['store', 'project', 'input'], 'time-prepare': ['store', 'project', 'input', 'out'],
        'project-plan': ['store', 'project', 'input'], 'project-apply': ['store', 'project', 'input'],
        build: ['store', 'project', 'workspace', 'query', 'budget-bytes', 'context-only'],
        write: ['store', 'project', 'input'], 'get-history': ['store', 'project', 'input'],
        append: ['store', 'project', 'input', 'verify'], inspect: ['store', 'project', 'input'], export: ['store', 'project', 'out'],
        'review-import': ['input', 'out'], 'session-source': ['store', 'project', 'input'], 'session-review': ['store', 'project', 'input'],
        'session-review-prepare': ['store', 'project', 'input', 'out'], 'session-review-withdraw': ['store', 'project', 'input', 'out'], promote: ['store', 'project', 'input', 'review', 'out', 'base-revision']
    };
    // Allow global flags before the command, as well as flags after it.
    let commandIndex = -1;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--help')
            return HELP;
        if (argv[i] === '--version') {
            commandIndex = i;
            break;
        }
        if (argv[i].startsWith('--')) {
            if (!BOOLEAN_FLAGS.includes(argv[i].slice(2)))
                i++;
        }
        else {
            commandIndex = i;
            break;
        }
    }
    if (commandIndex < 0 || !Object.hasOwn(commands, argv[commandIndex]))
        throw new RelayError('invalid_command', 'Unknown command. Use --help.', { field: 'command', allowed: Object.keys(commands) });
    const command = argv[commandIndex];
    const args = argv.filter((_, i) => i !== commandIndex);
    if (command === 'handoff' && args[commandIndex] === '--help')
        return HELP;
    if (command === 'handoff' && args.splice(commandIndex, 1)[0] !== 'context')
        throw new RelayError('invalid_command', 'Expected handoff context.', { field: 'handoff', allowed: ['context'] });
    const topics = [];
    const flags = {};
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--help')
            return HELP;
        if (command === 'schema' && !args[i].startsWith('--')) {
            topics.push(args[i]);
            continue;
        }
        const key = args[i].replace(/^--/, '');
        if (!args[i].startsWith('--') || !commands[command].includes(key) || Object.hasOwn(flags, key)) {
            const name = /^--[a-zA-Z][a-zA-Z0-9-]{0,63}$/.test(args[i]) ? args[i] : 'argument';
            const duplicate = Object.hasOwn(flags, key);
            throw new RelayError('invalid_arguments', duplicate ? 'Duplicate option.' : 'Unknown option or unexpected argument.', { field: name, ...(duplicate ? {} : { unknown: [name] }), allowed: commands[command].map(k => '--' + k) });
        }
        if (BOOLEAN_FLAGS.includes(key))
            flags[key] = 'true';
        else {
            const value = args[++i];
            // A quoted literal is indistinguishable from an unquoted argument.
            // Only free-text queries can consume help/version as search terms.
            const literal = key === 'query' && command !== 'build' && (value === '--help' || value === '--version');
            if (value === undefined || value.startsWith('--') && !literal)
                throw new RelayError('invalid_arguments', `Missing value for --${key}`, { field: '--' + key, missing: ['--' + key] });
            flags[key] = value;
        }
    }
    const required = (key) => { if (!flags[key])
        throw new RelayError('invalid_arguments', `--${key} is required.`, { field: '--' + key, missing: ['--' + key] }); return flags[key]; };
    // Global arguments are often attached by a host wrapper. A template
    // must work with them without resolving any path or opening the store.
    if (command === '--version')
        return { version: CLI_VERSION, node: process.version,
            capabilities: ['inline_queries', 'handoff_flags', 'schema', 'error_guidance', 'draft', 'doctor_review'] };
    if (command === 'schema')
        return schema(topics);
    if (command === 'review-import') {
        const doc = validateCandidates(readJSON(required('input')));
        const out = resolve(required('out'));
        const md = join(out, 'requirements-review.md');
        const json = join(out, 'cr-candidates.json');
        if (existsSync(md) || existsSync(json))
            throw new RelayError('output_exists', 'Review output already exists; select a new directory.');
        mkdirSync(out, { recursive: true });
        writeFileSync(md, reviewMarkdown(doc), { flag: 'wx' });
        writeFileSync(json, JSON.stringify(doc, null, 2) + '\n', { flag: 'wx' });
        return { status: 'pending_review', files: [md, json], candidates: doc.candidates.length, candidate_digest: candidateDigest(doc), memory_written: false };
    }
    const root = flags.store || process.env.GAMEPLAY_RELAY_HOME;
    if (!root)
        throw new RelayError('store_required', 'Specify --store or GAMEPLAY_RELAY_HOME; Memory location is never guessed.', { field: '--store', missing: ['--store'] });
    const store = new Store(resolve(root));
    if (command === 'register')
        return store.register(required('project'), resolve(required('workspace')), flags.input ? readJSON(flags.input) : undefined);
    if (command === 'list')
        return { projects: store.list(flags['include-unregistered'] === 'true') };
    if (command === 'build') {
        const project = store.resolveProject(flags.project, flags.workspace ? resolve(flags.workspace) : flags.project ? undefined : process.cwd());
        let budgetBytes;
        if (flags['budget-bytes'] !== undefined) {
            budgetBytes = Number(flags['budget-bytes']);
            if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 1)
                throw new RelayError('invalid_arguments', 'budget-bytes must be a positive integer.');
        }
        const snapshot = store.snapshot(project.id);
        const result = build({ ...snapshot, query: readJSON(required('query')), budgetBytes });
        return flags['context-only'] ? result.context : result;
    }
    const projectId = required('project');
    if (command === 'session-source')
        return readClaudeSession(store.resolveProject(projectId), readJSON(required('input'), 8192));
    if (command === 'session-review')
        return store.sessionReview(projectId, readJSON(required('input'), 32_768));
    if (command === 'session-review-prepare' || command === 'session-review-withdraw') {
        const out = resolve(required('out'));
        const request = store.prepareSessionReview(projectId, readJSON(required('input'), 32_768), command === 'session-review-withdraw');
        writeFileSync(out, canonical(request) + '\n', { flag: 'wx' });
        return { file: out, request_id: request.request_id, base_revision: request.base_revision, events: request.events.length, memory_written: false };
    }
    if (command === 'compatibility')
        return store.compatibility(projectId);
    if (command === 'ensure-ready')
        return store.ensureReady(projectId, { cr_statuses: flags['cr-statuses'] === 'true' });
    if (command === 'upgrade-plan')
        return store.planUpgrade(projectId);
    if (command === 'upgrade')
        return store.upgrade(projectId, readJSON(required('input')));
    if (command === 'upgrade-policy')
        return store.configureUpgrade(projectId, readJSON(required('input')));
    if (command === 'rollback-upgrade')
        return store.rollbackUpgrade(projectId, readJSON(required('input')));
    if (command === 'doctor') {
        if (flags.input !== undefined) {
            if (flags.checks !== undefined || flags.cursor !== undefined || flags['max-bytes'] !== undefined)
                throw new RelayError('invalid_arguments', 'Choose --input or doctor check and paging flags.');
            return store.doctor(projectId, readJSON(required('input'), 32_768));
        }
        return store.doctor(projectId, {
            ...(flags.checks !== undefined ? { checks: flags.checks.split(',') } : {}),
            ...(flags.cursor !== undefined ? { cursor: flags.cursor } : {}),
            ...(flags['max-bytes'] !== undefined ? { max_bytes: Number(flags['max-bytes']) } : {})
        });
    }
    if (command === 'maintain') {
        if (flags.input !== undefined && !flags.run)
            throw new RelayError('invalid_arguments', 'Only maintain --run accepts --input.');
        return store.maintain(projectId, flags.input === undefined ? {} : readJSON(required('input')), !!flags.run);
    }
    if (command === 'maintenance-policy') {
        if (flags.run && flags.input)
            throw new RelayError('invalid_arguments', 'Use --run or --input, not both.');
        return flags.run ? store.runMaintenance(projectId) : store.maintenancePolicy(projectId, flags.input ? readJSON(flags.input) : undefined);
    }
    if (command === 'compact-plan' || command === 'compact') {
        const data = command === 'compact' || flags.input ? readJSON(required('input')) : {};
        if (!data || typeof data !== 'object' || Array.isArray(data))
            throw new RelayError('INVALID_DATA', 'Expected compact options.');
        const input = flags['no-vacuum'] ? { ...data, no_vacuum: true } : data;
        return command === 'compact' ? store.compact(projectId, input) : store.planCompact(projectId, input);
    }
    if (command === 'discover' || command === 'records' || command === 'tasks') {
        if (flags.input !== undefined) {
            const mixed = Object.keys(flags).find(k => !['store', 'project', 'input'].includes(k));
            if (mixed)
                throw new RelayError('invalid_arguments', `Do not combine --input with --${mixed}. Put all options in the file or use only ${command} query flags.`, { field: '--input' });
            return store[command](projectId, readJSON(required('input')));
        }
        const request = {};
        for (const option of ['limit', 'max-bytes']) {
            const raw = flags[option];
            if (raw === undefined)
                continue;
            if (!/^\d+$/.test(raw))
                throw new RelayError('invalid_arguments', `--${option} requires a decimal integer.`, { field: '--' + option });
            request[option.replace('-', '_')] = Number(raw);
        }
        if (flags.cursor !== undefined)
            request.cursor = required('cursor');
        const csv = (name) => required(name).split(',').map(value => value.trim());
        if (command === 'discover') {
            request.query = required('query');
            if (flags.kinds !== undefined)
                request.kinds = csv('kinds');
            if (flags.module !== undefined && flags.feature === undefined)
                throw new RelayError('INVALID_SCOPE', '--module requires --feature.', { field: '--feature', missing: ['--feature'] });
            if (flags.feature !== undefined)
                request.scopes = [{ feature_id: flags.feature, module_id: flags.module ?? null }];
        }
        else if (command === 'records')
            request.ids = csv('ids');
        else if (flags.status !== undefined)
            request.status = flags.status;
        return store[command](projectId, request);
    }
    if (command === 'draft') {
        const fromFile = flags.input !== undefined;
        if (fromFile && ['task-id', 'requested-action', 'feature', 'module'].some(k => flags[k] !== undefined))
            throw new RelayError('invalid_arguments', 'Use the original draft selection without other filters.', { field: '--input' });
        if (flags.module !== undefined && flags.feature === undefined)
            throw new RelayError('invalid_arguments', '--module requires --feature.', { field: '--feature', missing: ['--feature'] });
        const options = { ...(flags['task-id'] !== undefined ? { task_id: required('task-id') } : {}),
            ...(flags['requested-action'] !== undefined ? { requested_action: required('requested-action') } : {}),
            ...(flags.feature !== undefined ? { scope: { feature_id: required('feature'), module_id: flags.module ?? null } } : {}) };
        const input = fromFile ? parseInput(readDraftFile(root, required('input'))) : undefined;
        const { document, report } = store.draft(projectId, options, input);
        if (flags.out === undefined)
            return { ...report, file: null, ...(!fromFile ? { draft: document } : {}) };
        if (!document)
            throw new RelayError('INVALID_AUTHORIZATION', 'No approved candidates. Review the original evidence and confirm the selection first.', { field: 'approved_ids' });
        const file = writeDraftFile(store, required('out'), canonical(document) + '\n');
        return { ...report, file };
    }
    if (command === 'handoff') {
        const inline = Object.keys(flags).filter(k => !['store', 'project', 'input'].includes(k));
        if (flags.input !== undefined) {
            if (inline.length)
                throw new RelayError('invalid_arguments', 'Use --input alone for a scoped or complete handoff query.', { field: '--input' });
            return store.handoff(projectId, readJSON(required('input')));
        }
        const input = {};
        for (const flag of inline) {
            const v = required(flag);
            if (flag === 'max-bytes' && !/^\d+$/.test(v))
                throw new RelayError('invalid_arguments', 'Use decimal bytes.', { field: '--max-bytes' });
            input[flag.replace('-', '_')] = flag === 'requirement-keys' ? v.split(',').map(k => k.trim()) : flag === 'max-bytes' ? Number(v) : v;
        }
        return store.handoff(projectId, input);
    }
    if (command === 'resume' && flags.layered)
        return store.layered(projectId, flags.input ? readJSON(flags.input) : {});
    if (command === 'resume')
        return store.resume(projectId, flags.input ? readJSON(flags.input) : {});
    if (command === 'prepare') {
        const input = readJSON(required('input'));
        if (flags['preview-resume'] || (input && typeof input === 'object' && 'context_token' in input)) {
            if (!flags['preview-resume'])
                required('out');
            const { request, report } = store.prepareHandoff(projectId, input, !!flags['preview-resume']);
            if (!flags.out || !request)
                return { ...report, file: null };
            const out = resolve(flags.out);
            writeFileSync(out, canonical(request) + '\n', { flag: 'wx' });
            return { ...report, file: out };
        }
        const request = store.prepare(projectId, input), out = resolve(required('out'));
        writeFileSync(out, canonical(request) + '\n', { flag: 'wx' });
        const counts = {};
        for (const event of request.events)
            counts[event.type] = (counts[event.type] ?? 0) + 1;
        return { file: out, request_id: request.request_id, base_revision: request.base_revision, events: request.events.length, counts, task_capture: request.events.filter(e => e.type === 'put_task').map(e => ({ id: e.task.id, capture: e.task.capture })), memory_written: false };
    }
    if (command === 'questions')
        return store.questions(projectId, flags.input ? readJSON(flags.input) : {});
    if (command === 'overview') {
        const aliases = { 'feature': 'feature_id', 'module': 'module_id', 'as-of': 'as_of', 'cursor': 'cursor', 'max-bytes': 'max_bytes', 'status': 'status_id', 'status-mode': 'status_mode', 'requirement-key': 'requirement_key' };
        if (flags.input && Object.keys(aliases).some(k => flags[k]))
            throw new RelayError('invalid_arguments', 'Use either an input file or overview flags.');
        const request = flags.input ? readJSON(flags.input) : Object.fromEntries(Object.entries(aliases).filter(([k]) => flags[k]).map(([k, v]) => [v, k === 'max-bytes' ? Number(flags[k]) : flags[k]]));
        return store.overview(projectId, request);
    }
    if (command === 'change-plan')
        return store.planChange(projectId, readJSON(required('input')));
    if (command === 'reviews')
        return store.reviews(projectId, readJSON(required('input')));
    if (command === 'change-prepare') {
        const request = store.prepareChange(projectId, readJSON(required('input'))), out = resolve(required('out')), contents = canonical(request) + '\n';
        if (Buffer.byteLength(contents) > REQUEST_BYTES)
            throw new RelayError('REQUEST_TOO_LARGE', 'Prepared change exceeds 8 MiB.');
        writeFileSync(out, contents, { flag: 'wx' });
        return { file: out, base_revision: request.base_revision, request_id: request.request_id, events: request.events.length, memory_written: false };
    }
    if (command === 'time-plan')
        return store.planTimeChanges(projectId, readJSON(required('input')));
    if (command === 'time-prepare') {
        const request = store.prepareTimeChanges(projectId, readJSON(required('input')));
        const out = resolve(required('out'));
        const contents = canonical(request) + '\n';
        if (Buffer.byteLength(contents, 'utf8') > REQUEST_BYTES)
            throw new RelayError('REQUEST_TOO_LARGE', 'Prepared date append exceeds request capacity.');
        writeFileSync(out, contents, { flag: 'wx' });
        return { file: out, base_revision: request.base_revision, request_id: request.request_id, events: request.events.length, memory_written: false };
    }
    if (command === 'project-plan')
        return store.planProject(projectId, readJSON(required('input')));
    if (command === 'project-apply')
        return store.manageProject(projectId, readJSON(required('input')));
    if (command === 'write')
        return store.write(projectId, readJSON(required('input'), FULL_REQUEST_BYTES));
    if (command === 'append' && flags.verify)
        return store.appendVerified(projectId, readJSON(required('input')));
    if (command === 'append')
        return store.append(projectId, readJSON(required('input')));
    if (command === 'inspect')
        return store.inspect(projectId, flags.input ? readJSON(flags.input) : {});
    if (command === 'export') {
        const data = store.exportStream(projectId);
        const out = resolve(required('out'));
        writeFileSync(out, canonical(data) + '\n', { flag: 'wx' });
        return { file: out, revision: data.revision, events: data.stream?.events.length ?? 0, memory_written: false };
    }
    if (command === 'get-history')
        return store.history(projectId, readJSON(required('input')));
    if (command === 'promote') {
        const doc = validateCandidates(readJSON(required('input')));
        if (doc.project_id !== projectId)
            throw new RelayError('project_mismatch', 'Candidate project does not match --project.');
        const previous = store.exportStream(projectId);
        if (flags['base-revision'] !== undefined && flags['base-revision'] !== (previous.revision ?? 'null'))
            throw new RelayError('revision_conflict', 'Expected revision differs from current Memory.');
        const request = prepareWrite(doc, readJSON(required('review')), previous);
        const out = resolve(required('out'));
        const contents = canonical(request) + '\n';
        if (Buffer.byteLength(contents, 'utf8') > FULL_REQUEST_BYTES)
            throw new RelayError('REQUEST_TOO_LARGE', `Prepared full write exceeds ${FULL_REQUEST_BYTES} bytes; no output was written.`);
        writeFileSync(out, contents, { flag: 'wx' });
        return { status: 'prepared', file: out, base_revision: request.base_revision, memory_written: false };
    }
    throw new RelayError('invalid_command', 'Unknown command.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const result = run(process.argv.slice(2));
        process.stdout.write(typeof result === 'string' ? result : JSON.stringify(result) + '\n');
        if (result && typeof result === 'object' && 'integrity_passed' in result && result.integrity_passed === false)
            process.exitCode = 1;
    }
    catch (error) {
        process.stdout.write(JSON.stringify(cliError(error)) + '\n');
        process.exitCode = 1;
    }
}
//# sourceMappingURL=cli.js.map