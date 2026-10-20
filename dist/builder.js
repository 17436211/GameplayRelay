import { createHash } from 'node:crypto';
import { RelayError, bytes } from "./model.js";
import { PROJECTION_VERSION } from "./version.js";
const fail = (message) => { throw new RelayError('invalid_query', message); };
const record = (value, label) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        fail(`${label} must be an object`);
    return value;
};
const shape = (value, required, optional, label) => {
    for (const key of required)
        if (!Object.hasOwn(value, key))
            fail(`${label}.${key} is required`);
    for (const key of Object.keys(value))
        if (![...required, ...optional].includes(key))
            fail(`${label}.${key} is not supported`);
};
const string = (value, label) => {
    if (typeof value !== 'string' || !value.trim())
        fail(`${label} must be a nonempty string`);
    return value;
};
const array = (value, label) => {
    if (!Array.isArray(value))
        fail(`${label} must be an array`);
    return value;
};
const source = (value, label) => {
    const object = record(value, label);
    shape(object, ['uri', 'anchor'], ['quote'], label);
    return {
        uri: string(object.uri, `${label}.uri`), anchor: string(object.anchor, `${label}.anchor`),
        ...(Object.hasOwn(object, 'quote') ? { quote: string(object.quote, `${label}.quote`) } : {}),
    };
};
const choice = (value, choices, label) => {
    if (!choices.includes(value))
        fail(`${label} must be one of ${choices.join(', ')}`);
    return value;
};
/** Query hints describe provenance; they never manufacture visible task evidence. */
export function validateQuery(value) {
    const object = record(value, 'query');
    shape(object, ['schema_version', 'raw_task', 'conversation_scope', 'task_type', 'requested_action', 'project_hint', 'feature_hints', 'module_hints', 'anchors', 'explicit_history_request'], ['active_requirement_ref', 'selection', 'candidate_cursor'], 'query');
    if (!['0.2', '0.3', '0.4'].includes(object.schema_version))
        fail('query.schema_version must be 0.2, 0.3 or 0.4');
    if (object.schema_version === '0.2' && ('selection' in object || 'candidate_cursor' in object))
        fail('selection and candidate_cursor require Query 0.3');
    const rawTask = string(object.raw_task, 'query.raw_task');
    const conversation = array(object.conversation_scope, 'query.conversation_scope').map((item, index) => {
        const label = `query.conversation_scope[${index}]`;
        const row = record(item, label);
        shape(row, ['text', 'source_ref'], [], label);
        const text = string(row.text, `${label}.text`);
        if ([...text].length > 512)
            fail(`${label}.text exceeds 512 Unicode characters`);
        return { text, source_ref: source(row.source_ref, `${label}.source_ref`) };
    });
    if (conversation.length > 3 || bytes(conversation) > 2048)
        fail('query.conversation_scope exceeds 3 entries or 2048 serialized UTF-8 bytes');
    const hints = (key) => array(object[key], `query.${key}`).map((item, index) => {
        const label = `query.${key}[${index}]`;
        const hint = record(item, label);
        shape(hint, ['value', 'origin'], ['quote'], label);
        const value = string(hint.value, `${label}.value`);
        const origin = choice(hint.origin, ['inferred', 'raw_task'], `${label}.origin`);
        const quote = Object.hasOwn(hint, 'quote') ? string(hint.quote, `${label}.quote`) : undefined;
        if (origin === 'raw_task' && (!quote || !rawTask.includes(quote) || !quote.includes(value)))
            fail(`${label} claims raw evidence absent from its literal quote or current task`);
        return { value, origin, ...(quote !== undefined ? { quote } : {}) };
    });
    let history = null;
    if (object.explicit_history_request !== null) {
        const row = record(object.explicit_history_request, 'query.explicit_history_request');
        shape(row, ['quote', 'ids'], [], 'query.explicit_history_request');
        const quote = string(row.quote, 'query.explicit_history_request.quote');
        if (!rawTask.includes(quote))
            fail('explicit_history_request.quote must occur literally in the current task');
        const ids = array(row.ids, 'query.explicit_history_request.ids').map((id) => string(id, 'history id'));
        if (!ids.length || new Set(ids).size !== ids.length)
            fail('explicit_history_request.ids must be nonempty and unique');
        history = { quote, ids };
    }
    let active;
    if (Object.hasOwn(object, 'active_requirement_ref')) {
        const row = record(object.active_requirement_ref, 'query.active_requirement_ref');
        shape(row, ['id', 'source_ref'], [], 'query.active_requirement_ref');
        active = { id: string(row.id, 'query.active_requirement_ref.id'), source_ref: source(row.source_ref, 'query.active_requirement_ref.source_ref') };
        if (bytes(active) > 512)
            fail('query.active_requirement_ref exceeds 512 serialized UTF-8 bytes');
    }
    let selection;
    if ('selection' in object) {
        const row = record(object.selection, 'query.selection');
        shape(row, ['project_id', 'revision', 'source_ref'], ['feature_id', 'module_id', 'requirement_id', ...(object.schema_version === '0.4' ? ['requirement_key'] : [])], 'query.selection');
        const identity = (v, label) => { const id = string(v, label); if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(id))
            fail(`${label} must be a stable ID`); return id; };
        selection = { project_id: identity(row.project_id, 'selection.project_id'), revision: string(row.revision, 'selection.revision'), source_ref: source(row.source_ref, 'selection.source_ref') };
        if (!/^[a-f0-9]{64}$/.test(selection.revision))
            fail('selection.revision must be the actual revision SHA-256');
        for (const key of ['feature_id', 'module_id', 'requirement_id', 'requirement_key'])
            if (key in row)
                selection[key] = identity(row[key], `selection.${key}`);
        if (selection.requirement_key && selection.requirement_id)
            fail('Select either a logical key or a pinned version ID.');
        if (!selection.feature_id && !selection.requirement_id && !selection.requirement_key)
            fail('selection needs feature_id or requirement_id; module_id alone is ambiguous');
        if (!selection.source_ref.quote || bytes(selection) > 2048)
            fail('selection needs a literal current selection quote and must fit 2048 UTF-8 bytes');
    }
    const cursor = 'candidate_cursor' in object ? string(object.candidate_cursor, 'candidate_cursor') : undefined;
    if (cursor && (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)))
        fail('candidate_cursor must be a bounded opaque cursor');
    return {
        schema_version: object.schema_version, raw_task: rawTask, conversation_scope: conversation,
        task_type: choice(object.task_type, ['bug', 'continue_development', 'new_requirement', 'requirement_change', 'design_adjustment', 'unknown'], 'query.task_type'),
        requested_action: choice(object.requested_action, ['analyze', 'propose', 'edit', 'verify', 'unknown'], 'query.requested_action'),
        project_hint: object.project_hint === null ? null : string(object.project_hint, 'query.project_hint'),
        feature_hints: hints('feature_hints'), module_hints: hints('module_hints'), anchors: hints('anchors'),
        explicit_history_request: history, ...(active ? { active_requirement_ref: active } : {}), ...(selection ? { selection } : {}), ...(cursor ? { candidate_cursor: cursor } : {}),
    };
}
const stable = (value) => {
    if (Array.isArray(value))
        return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, val]) => `${JSON.stringify(key)}:${stable(val)}`).join(',')}}`;
    return JSON.stringify(value);
};
const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalize = (value) => value.normalize('NFKC').toLowerCase();
/** ASCII code words have token boundaries; Chinese adjacent text is deliberately allowed. */
const mentions = (text, term) => {
    const target = normalize(term).trim();
    if (!target)
        return false;
    const before = /^[a-z0-9_]/.test(target) ? '(?<![a-z0-9_])' : '';
    const after = /[a-z0-9_]$/.test(target) ? '(?![a-z0-9_])' : '';
    return new RegExp(`${before}${escapePattern(target)}${after}`, 'u').test(normalize(text));
};
const matches = (text, terms) => [...new Set(terms.filter(term => mentions(text, term)))].sort();
const labelTerms = (item) => [item.id, item.name, ...item.terms];
const shortContinuation = (text) => [...text].length <= 80 && /继续|接着|上述|刚才|之前那个|这个|那个|上面|\b(?:continue|that|this|it)\b/iu.test(text);
const sortId = (rows) => [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const dateValue = (value) => {
    if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value))
        return null;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : null;
};
export function build(input) {
    const query = validateQuery(input.query);
    const limit = input.budgetBytes ?? 20_000;
    if (!Number.isSafeInteger(limit) || limit <= 0)
        throw new RelayError('invalid_budget', 'budgetBytes must be a positive safe integer');
    const now = dateValue(input.now ?? new Date().toISOString());
    if (now === null)
        throw new RelayError('invalid_time', 'now must be a valid UTC ISO timestamp');
    const entries = [];
    let cursorUsed = false;
    const context = {
        schema_version: query.schema_version === '0.4' ? '0.2' : '0.1', status: 'incomplete',
        scope: { project_id: input.project.id, feature_id: null, module_id: null },
        candidates: [], task_constraints: query.raw_task, current_requirements: [], current_state: [], decision_refs: [], code_pointers: [], gaps: [],
    };
    const gap = (code, message, blocking = true, source_ref) => context.gaps.push({ code, message, blocking, ...(source_ref ? { source_ref } : {}) });
    const trace = (stage, id, decision, reason, matched, score) => entries.push({ stage, id, decision, reason, ...(matched ? { matches: matched } : {}), ...(score !== undefined ? { score } : {}) });
    const finish = () => {
        if (input.manifest && (input.manifest.schema_version === '0.1' || input.manifest.projection_version !== PROJECTION_VERSION || !input.manifest.legacy_write_guard))
            gap('upgrade_required', 'Memory needs the current upgrade. Verify the Agent/Skill CLI entry, then run ensure-ready or upgrade-plan / upgrade. build is read-only and did not upgrade it.', false);
        if (query.candidate_cursor && !cursorUsed)
            throw new RelayError('invalid_cursor', 'Cursor no longer applies to this query/revision; restart candidate discovery.');
        // All pruning is visible in the trace; complete facts are never substring-truncated.
        while (bytes(context) > limit && context.decision_refs.length) {
            const removed = context.decision_refs.pop();
            trace('budget', removed.id, 'excluded', 'Optional decision reference removed to fit the byte budget');
        }
        while (bytes(context) > limit && context.code_pointers.length) {
            const removed = context.code_pointers.pop();
            trace('budget', removed.id, 'excluded', 'Optional code pointer removed to fit the byte budget');
        }
        while (bytes(context) > limit && context.lifecycle?.items.length) {
            context.lifecycle.items.pop();
            context.lifecycle.shown = context.lifecycle.items.length;
        }
        if (bytes(context) > limit) {
            const required = bytes(context);
            for (const item of [...context.current_requirements, ...context.current_state])
                trace('budget', item.id, 'excluded', 'Essential facts cannot fit together; no partial factual context returned');
            context.status = 'incomplete';
            context.current_requirements = [];
            context.current_state = [];
            context.decision_refs = [];
            context.code_pointers = [];
            context.candidates = [];
            delete context.candidate_page;
            delete context.lifecycle;
            context.gaps = [{ code: 'budget_limit', message: `Essential context requires ${required} bytes; increase budget or narrow the task.`, blocking: true }];
            if (bytes(context) > limit)
                throw new RelayError('budget_too_small', `Budget ${limit} cannot fit the minimal diagnostic context (${bytes(context)} bytes)`);
        }
        return {
            context,
            trace: {
                schema_version: '0.1', rules_version: 'router-0.3.0', revision: input.revision,
                query_hash: createHash('sha256').update(stable(query)).digest('hex'), entries,
                reads: [...(input.reads ?? [])], budget: { limit_bytes: limit, used_bytes: bytes(context), token_count: null },
            },
        };
    };
    for (const [key, hints] of [['feature_hints', query.feature_hints], ['module_hints', query.module_hints], ['anchors', query.anchors]]) {
        for (const hint of hints)
            trace('query_hint', `${key}:${hint.value}`, 'excluded', hint.origin === 'inferred' ? 'Inferred hint is not routing evidence' : 'Literal provenance validated; routing independently checks current visible words');
    }
    if (query.explicit_history_request)
        trace('history', query.explicit_history_request.ids.join(','), 'excluded', 'History request validated; build never reads history bodies. Use the explicit history command.');
    if (query.project_hint && query.project_hint !== input.project.id) {
        gap('project_mismatch', 'Query project_hint differs from the selected registered project');
        return finish();
    }
    const manifest = input.manifest;
    if (!manifest) {
        gap('missing_memory', 'No published Memory exists for this project');
        return finish();
    }
    if (manifest.project_id !== input.project.id)
        throw new RelayError('invalid_snapshot', 'Manifest belongs to another project');
    const features = sortId(manifest.features);
    const selection = query.selection;
    let selectedRequirement;
    let selectedFeature;
    let selectedModule;
    const scopeConflict = (message) => { context.status = 'conflict'; gap('selection_scope_conflict', message, true, selection?.source_ref); return finish(); };
    if (selection) {
        if (selection.project_id !== input.project.id) {
            gap('selection_project_mismatch', 'Explicit selection belongs to another project', true, selection.source_ref);
            return finish();
        }
        if (selection.revision !== input.revision) {
            gap('stale_selection', 'Memory changed after selection; refresh candidates and confirm current scope', true, selection.source_ref);
            return finish();
        }
        if (selection.requirement_id) {
            selectedRequirement = manifest.active_requirements.find(r => r.id === selection.requirement_id);
            if (!selectedRequirement) {
                gap('invalid_selected_requirement', 'Selected Requirement is absent or superseded', true, selection.source_ref);
                return finish();
            }
        }
        if (selection.requirement_key) {
            selectedRequirement = manifest.active_requirements.find(r => r.requirement_key === selection.requirement_key);
            if (!selectedRequirement) {
                gap('invalid_selected_requirement', 'Logical requirement key is absent; upgrade old Memory before using keys', true, selection.source_ref);
                return finish();
            }
        }
        selectedFeature = selection.feature_id ?? selectedRequirement?.feature_id;
        selectedModule = selection.module_id ?? selectedRequirement?.module_id;
        if (selectedRequirement && (selectedFeature !== selectedRequirement.feature_id || selectedModule !== selectedRequirement.module_id))
            return scopeConflict('Selected Feature/Module contradicts selected Requirement scope');
        const feature = features.find(f => f.id === selectedFeature);
        if (!feature || (selectedModule && !feature.modules.some(m => m.id === selectedModule))) {
            gap('invalid_selected_scope', 'Selected scope does not exist in this project', true, selection.source_ref);
            return finish();
        }
        trace('explicit_selection', selectedRequirement?.id ?? selectedModule ?? selectedFeature, 'included', 'Current-turn selection validated against current revision, project and active index');
    }
    const entityOwners = new Map();
    for (const feature of features)
        for (const module of feature.modules)
            for (const entity of module.entities) {
                const key = normalize(entity);
                const owners = entityOwners.get(key) ?? new Set();
                owners.add(`${feature.id}/${module.id}`);
                entityOwners.set(key, owners);
            }
    const moduleEvidence = (text, module) => ({
        words: matches(text, labelTerms(module)),
        unique: matches(text, module.entities.filter(entity => entityOwners.get(normalize(entity))?.size === 1)),
        shared: matches(text, module.entities.filter(entity => (entityOwners.get(normalize(entity))?.size ?? 0) > 1)),
    });
    const termOwners = new Map();
    for (const feature of features)
        for (const module of feature.modules)
            for (const term of labelTerms(module)) {
                const owners = termOwners.get(normalize(term)) ?? new Set();
                owners.add(`${feature.id}/${module.id}`);
                termOwners.set(normalize(term), owners);
            }
    const catalogMatches = [...new Set(features.flatMap(f => [...labelTerms(f), ...f.modules.flatMap(labelTerms)]))].filter(t => mentions(query.raw_task, t));
    const single = catalogMatches.filter(t => [...normalize(t)].length === 1);
    const overlapping = catalogMatches.filter(t => (termOwners.get(normalize(t))?.size ?? 0) > 1);
    if (single.length) {
        gap('single_character_match', `Single-character routing terms matched: ${single.slice(0, 3).join(', ')}; inspect Trace and refine terms`, false);
        trace('routing_diagnostic', 'single_character', 'candidate', 'Single-character terms may match unrelated substrings', single);
    }
    if (overlapping.length) {
        gap('overlapping_module_terms', `Terms shared across Modules matched: ${overlapping.slice(0, 3).join(', ')}; select scope explicitly`, false);
        trace('routing_diagnostic', 'overlap', 'candidate', 'Matched business terms belong to multiple Modules', overlapping);
    }
    const routeFeatures = (text, origin) => {
        const explicit = features.filter(feature => matches(text, labelTerms(feature)).length);
        if (explicit.length) {
            for (const feature of features)
                trace(`route_feature_${origin}`, feature.id, explicit.includes(feature) ? 'candidate' : 'excluded', explicit.includes(feature) ? 'Feature id, name or business term appears in visible text' : 'No explicit Feature evidence; module-derived evidence cannot override explicit Feature evidence', matches(text, labelTerms(feature)));
            return explicit;
        }
        const found = [];
        for (const feature of features) {
            const terms = [...new Set(feature.modules.flatMap(module => { const evidence = moduleEvidence(text, module); return [...evidence.words, ...evidence.unique]; }))].sort();
            if (terms.length)
                found.push(feature);
            trace(`route_feature_module_evidence_${origin}`, feature.id, terms.length ? 'candidate' : 'excluded', terms.length ? 'Module business terms or globally unique code entities identify this Feature' : 'No routing evidence; shared entities cannot identify a Feature', terms);
        }
        return found;
    };
    const ambiguity = (kind, rows, reason) => {
        context.status = 'ambiguous';
        const { candidate_cursor: _cursor, ...originalQuery } = query;
        const key = createHash('sha256').update(stable({ query: originalQuery, project: input.project.id, revision: input.revision, kind, scope: context.scope, ids: rows.map(r => r.id) })).digest('hex');
        let offset = 0;
        if (query.candidate_cursor) {
            let decoded;
            try {
                decoded = JSON.parse(Buffer.from(query.candidate_cursor, 'base64url').toString('utf8'));
            }
            catch {
                throw new RelayError('invalid_cursor', 'Malformed candidate cursor; restart discovery');
            }
            if (decoded.key !== key || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0 || decoded.offset >= rows.length || decoded.offset % 3 !== 0)
                throw new RelayError('invalid_cursor', 'Candidate cursor belongs to another query, project, stage or revision; restart discovery');
            offset = decoded.offset;
            cursorUsed = true;
        }
        context.candidates = rows.slice(offset, offset + 3).map(row => ({ type: kind, id: row.id, name: [...(row.name ?? row.statement ?? row.id)].slice(0, 160).join(''), reason }));
        if (query.schema_version !== '0.2')
            context.candidate_page = { type: kind, total: rows.length, revision: input.revision, next_cursor: offset + 3 < rows.length ? Buffer.from(JSON.stringify({ key, offset: offset + 3 })).toString('base64url') : null };
        gap(`ambiguous_${kind}`, `${rows.length} ${kind} candidates remain; ask the user to select the intended scope`);
    };
    let active = !selection && query.active_requirement_ref ? manifest.active_requirements.find(row => row.id === query.active_requirement_ref.id) : undefined;
    if (selection && query.active_requirement_ref)
        trace('active_requirement_ref', query.active_requirement_ref.id, 'excluded', 'Current explicit selection supersedes old continuation reference');
    if (!selection && query.active_requirement_ref && !active) {
        trace('active_requirement_ref', query.active_requirement_ref.id, 'excluded', 'Reference is missing from the current active Requirement index; historical or superseded refs are not accepted');
        gap('invalid_active_requirement_ref', 'The active Requirement reference is absent or superseded; provide a current reference', true, query.active_requirement_ref.source_ref);
        return finish();
    }
    if (active && !shortContinuation(query.raw_task)) {
        trace('active_requirement_ref', active.id, 'excluded', 'Active references are only eligible for a short continuation task');
        active = undefined;
    }
    let routed = routeFeatures(query.raw_task, 'raw_task');
    if (selectedFeature) {
        if (routed.length && !routed.some(f => f.id === selectedFeature))
            return scopeConflict('Visible task routes to a different Feature than the explicit selection');
        routed = features.filter(f => f.id === selectedFeature);
    }
    let routeText = query.raw_task;
    let conversationFallback = false;
    // A valid continuation reference is more specific than old conversational wording.
    if (!routed.length && active) {
        routed = features.filter(feature => feature.id === active.feature_id);
        trace('active_requirement_ref', active.id, 'candidate', 'Short continuation supplies a currently active Feature/Module reference');
    }
    else if (!routed.length && query.conversation_scope.length) {
        routeText = query.conversation_scope.map(item => item.text).join('\n');
        routed = routeFeatures(routeText, 'conversation_fallback');
        conversationFallback = true;
    }
    if (routed.length > 1) {
        ambiguity('feature', routed, 'Multiple Features have visible routing evidence');
        return finish();
    }
    const feature = routed[0];
    if (!feature) {
        gap('missing_feature', 'Current task and allowed continuation context do not identify a Feature');
        return finish();
    }
    context.scope.feature_id = feature.id;
    trace('feature', feature.id, 'included', conversationFallback ? 'Only Feature candidate from bounded conversation fallback' : 'Only Feature candidate from the current task or valid continuation reference');
    if (active && active.feature_id !== feature.id) {
        trace('active_requirement_ref', active.id, 'excluded', 'Explicit current Feature conflicts with the continuation reference');
        active = undefined;
    }
    const routeModules = (text, origin) => sortId(feature.modules).filter(module => {
        const evidence = moduleEvidence(text, module);
        const found = evidence.words.length > 0 || evidence.unique.length > 0;
        trace(`route_module_${origin}`, module.id, found ? 'candidate' : 'excluded', found ? 'Module business terms or unique code entities appear in visible text' : evidence.shared.length ? 'Shared code entities alone cannot select a Module' : 'No direct Module routing evidence', [...evidence.words, ...evidence.unique, ...evidence.shared]);
        return found;
    });
    let modules = routeModules(query.raw_task, 'raw_task');
    if (selectedModule) {
        if (modules.length && !modules.some(m => m.id === selectedModule))
            return scopeConflict('Visible task routes to a different Module than the explicit selection');
        modules = feature.modules.filter(m => m.id === selectedModule);
    }
    if (!modules.length && active)
        modules = feature.modules.filter(module => module.id === active.module_id);
    else if (!modules.length && conversationFallback)
        modules = routeModules(routeText, 'conversation_fallback');
    if (modules.length > 1) {
        ambiguity('module', modules, 'Multiple Modules have visible routing evidence');
        return finish();
    }
    const module = modules[0];
    if (!module) {
        gap('missing_module', 'No unambiguous Module evidence; shared entities or inferred hints are insufficient');
        return finish();
    }
    context.scope.module_id = module.id;
    trace('module', module.id, 'included', 'Single selected Module; only this Module may be expanded');
    if (active && active.module_id !== module.id) {
        trace('active_requirement_ref', active.id, 'excluded', 'Explicit current Module conflicts with the continuation reference');
        active = undefined;
    }
    const memory = input.readModule(feature.id, module.id);
    if (memory.feature_id !== feature.id || memory.module_id !== module.id)
        throw new RelayError('invalid_snapshot', 'Read Module does not match the selected route');
    const activeIds = new Set(manifest.active_requirements.filter(row => row.feature_id === feature.id && row.module_id === module.id).map(row => row.id));
    const requirements = sortId(memory.requirements.filter(requirement => activeIds.has(requirement.id)));
    for (const requirement of requirements) {
        const validSource = (value) => value && typeof value.uri === 'string' && value.uri.trim() && typeof value.anchor === 'string' && value.anchor.trim();
        if (requirement.feature_id !== feature.id || requirement.module_id !== module.id ||
            !['user_confirmed', 'approved_document'].includes(requirement.authority?.kind) ||
            !validSource(requirement.authority?.source_ref) || !validSource(requirement.source_ref)) {
            throw new RelayError('invalid_snapshot', `Current Requirement ${requirement.id} lacks valid authority, source provenance, or matching scope`);
        }
    }
    const scores = requirements.map(requirement => {
        const matched = requirement.concept_groups.map(group => matches(query.raw_task, group)).filter(group => group.length);
        const score = matched.length;
        const eligible = score >= requirement.min_groups && requirement.min_groups > 0;
        trace('requirement_concepts', requirement.id, eligible ? 'candidate' : 'excluded', eligible ? `Matched ${score} concept groups; minimum ${requirement.min_groups}` : `Matched ${score} concept groups below minimum ${requirement.min_groups}; conversation text never screens Requirements`, matched.flat(), score);
        return { requirement, score, eligible };
    });
    const eligible = scores.filter(row => row.eligible);
    const high = Math.max(0, ...eligible.map(row => row.score));
    const winners = eligible.filter(row => row.score === high).map(row => row.requirement);
    let chosen;
    const suspicious = requirements.flatMap(r => r.concept_groups.flatMap(g => g.filter(t => [...normalize(t)].length === 1 && mentions(query.raw_task, t))));
    if (suspicious.length) {
        gap('single_character_concept', `Single-character CR concepts matched: ${[...new Set(suspicious)].slice(0, 3).join(', ')}; inspect concept-group scores`, false);
        trace('routing_diagnostic', 'concepts', 'candidate', 'Single-character concepts can create false ties', [...new Set(suspicious)]);
    }
    if (selectedRequirement) {
        chosen = requirements.find(r => r.id === selectedRequirement.id);
        if (!chosen)
            throw new RelayError('invalid_snapshot', 'Selected active Requirement is missing from its Module snapshot');
        if (winners.length && !winners.some(r => r.id === chosen.id))
            return scopeConflict('Current task concept evidence selects other Requirements than the explicit selection');
        trace('selected_requirement', chosen.id, 'included', 'Exact active ID from current-turn selection; keyword ties do not override it');
    }
    else if (winners.length > 1) {
        ambiguity('requirement', winners, `Tied highest concept-group score (${high})`);
        return finish();
    }
    else if (winners.length)
        chosen = winners[0];
    else if (active) {
        chosen = requirements.find(requirement => requirement.id === active.id);
        if (!chosen) {
            gap('invalid_active_requirement_ref', 'Active reference is inconsistent with the selected Module snapshot');
            return finish();
        }
        trace('active_requirement_ref', chosen.id, 'included', 'Short continuation has no conflicting explicit route or competing Requirement evidence');
    }
    if (chosen) {
        if (query.schema_version === '0.4')
            context.current_requirements.push(chosen);
        else {
            const { requirement_key: _key, version_number: _version, ...legacy } = chosen;
            context.current_requirements.push(legacy);
        }
        const lifecycleItems = memory.lifecycle?.items.filter(item => item.target_version_id === chosen.id) ?? [];
        if (lifecycleItems.length) {
            const pending = lifecycleItems.filter(item => item.status === 'needs_review').length;
            const previousVersion = manifest.requirement_versions?.find(v => v.id === chosen.id)?.replaces;
            const visibleItems = lifecycleItems.filter(i => i.kind !== 'prior_work' || i.from_version_id === previousVersion).slice(0, 3);
            if (query.schema_version === '0.4')
                context.lifecycle = { items: visibleItems, total: lifecycleItems.length, shown: visibleItems.length, pending, query: { feature_id: feature.id, module_id: module.id, requirement_key: chosen.requirement_key } };
            gap('lifecycle_review', `${lifecycleItems.length} lifecycle items (${pending} pending); run reviews for this Module. Prior work never establishes current verification.${query.schema_version === '0.4' ? '' : ' Use Query 0.4 for summaries.'}`, false);
            if (lifecycleItems.some(i => i.kind === 'prior_work' && i.outcomes?.includes('failed')))
                gap('prior_verification_failed', 'Prior versions recorded test failures; review their impact without treating them as current passing verification.', false);
        }
        trace('requirement', chosen.id, 'included', 'Single current Requirement selected');
        if (active && active.id !== chosen.id)
            trace('active_requirement_ref', active.id, 'excluded', 'Current task concept evidence selects a different Requirement');
    }
    const usableStates = [];
    for (const state of sortId(memory.states)) {
        const related = chosen ? state.requirement_id === chosen.id : state.requirement_id === null && query.task_type === 'bug';
        if (!related) {
            trace('state', state.id, 'excluded', 'State does not belong to the selected Requirement (or a Module-level bug fallback)');
            continue;
        }
        const observed = dateValue(state.observed_at);
        const expiry = state.valid_until === undefined ? null : dateValue(state.valid_until);
        if (state.observed_at === null) {
            context.current_state.push(state);
            trace('state', state.id, 'included', 'Observation time unknown; fact retained without verification eligibility');
            gap('unknown_observation_time', `State ${state.id} has an unknown observation date; preserve the fact but do not claim verified completion`, false, state.source_ref);
            if (state.verification.some(v => v.outcome === 'failed'))
                gap('verification_failed', `State ${state.id} records a failure with unknown observation time`, false, state.source_ref);
            continue;
        }
        if (chosen?.effective_at && observed !== null && observed < Date.parse(chosen.effective_at)) {
            gap('stale_state_evidence', `State ${state.id} predates the requirement effective date`, false, state.source_ref);
            continue;
        }
        if (observed === null || observed > now || (state.valid_until !== undefined && expiry === null)) {
            gap('invalid_state_evidence', `State ${state.id} has an invalid or future evidence timestamp`, false, state.source_ref);
            trace('state', state.id, 'excluded', 'Invalid or future evidence timestamp');
            continue;
        }
        if (expiry !== null && expiry <= now) {
            gap('expired_state_evidence', `State ${state.id} expired and cannot establish current facts or passing verification`, false, state.source_ref);
            trace('state', state.id, 'excluded', 'State evidence expired');
            continue;
        }
        usableStates.push(state);
        context.current_state.push(state);
        trace('state', state.id, 'included', 'Current state scoped to the selected Requirement or selected Module bug fallback');
        if (['implemented_unverified', 'needs_recheck', 'unknown'].includes(state.verification_status))
            gap('state_not_verified', `State ${state.id} is ${state.verification_status}; implementation is not verified completion`, false, state.source_ref);
    }
    if (!chosen) {
        if (query.task_type === 'bug' && usableStates.length) {
            context.status = 'ready';
            gap('missing_requirement', 'Module-level current state supports bug analysis, but expected behavior still needs a confirmed Requirement', false);
        }
        else
            gap('missing_requirement', 'No unique current Requirement matches the current task; confirm expected behavior before continuing');
    }
    else {
        context.status = 'ready';
        if (chosen.effective_at === null)
            gap('unknown_requirement_effective_time', `Requirement ${chosen.id} has no sourced effective date; old dates were preserved without inferring when this version became effective`, false, chosen.source_ref);
        for (const criterion of chosen.acceptance) {
            const results = [];
            for (const state of usableStates)
                for (const result of state.verification.filter(item => item.criterion_id === criterion.id)) {
                    const time = dateValue(result.observed_at);
                    if (result.observed_at === null) {
                        gap('unknown_verification_time', `Criterion ${criterion.id} has an unknown test date; completion needs recheck`, false, result.source_ref);
                        if (result.outcome === 'failed')
                            gap('verification_failed', `Criterion ${criterion.id} records a failure at an unknown date`, false, result.source_ref);
                        continue;
                    }
                    if (chosen.effective_at && time !== null && time < Date.parse(chosen.effective_at)) {
                        gap('stale_verification_evidence', `Criterion ${criterion.id} predates this requirement version`, false, result.source_ref);
                        continue;
                    }
                    if (time === null || time > now) {
                        gap('invalid_verification_evidence', `Criterion ${criterion.id} has an invalid or future verification timestamp`, false, result.source_ref);
                        continue;
                    }
                    const reliable = chosen.effective_at !== null && !['needs_recheck', 'unknown', 'implemented_unverified'].includes(state.verification_status);
                    results.push({ result, state, time, reliable });
                }
            const latestTime = Math.max(-Infinity, ...results.map(row => row.time));
            const latest = results.filter(row => row.time === latestTime);
            if (!latest.length)
                gap('verification_not_run', `Criterion ${criterion.id} has no current valid verification result; do not claim completion`, false, criterion.source_ref);
            else if (new Set(latest.map(row => row.result.outcome)).size > 1) {
                context.status = 'conflict';
                gap('verification_conflict', `Criterion ${criterion.id} has contradictory equally recent verification results`, true, criterion.source_ref);
            }
            else if (latest.some(row => !row.reliable) && latest[0].result.outcome === 'passed') {
                gap('verification_needs_recheck', `Criterion ${criterion.id} has a recent pass in unverified or stale state; recheck it and do not claim completion`, false, latest[0].result.source_ref);
                gap('verification_not_run', `Criterion ${criterion.id} has no current reliable passing verification; older passes cannot override the latest state`, false, criterion.source_ref);
            }
            else if (latest[0].result.outcome !== 'passed') {
                gap(`verification_${latest[0].result.outcome}`, `Criterion ${criterion.id} is ${latest[0].result.outcome}; do not claim completion`, false, latest[0].result.source_ref);
            }
        }
        for (const decision of sortId(memory.decision_refs)) {
            const related = decision.lifecycle === 'active' && decision.requirement_ids.includes(chosen.id);
            trace('decision', decision.id, related ? 'included' : 'excluded', related ? 'Active Decision reference linked to selected Requirement; no history body read' : 'Decision is not active or not linked to selected Requirement');
            if (related)
                context.decision_refs.push(decision);
        }
        for (const pointer of sortId(memory.code_pointers)) {
            const related = pointer.requirement_ids.includes(chosen.id);
            trace('code_pointer', pointer.id, related ? 'included' : 'excluded', related ? 'Code pointer linked to selected Requirement' : 'Code pointer belongs to another Requirement');
            if (related)
                context.code_pointers.push(pointer);
        }
    }
    for (const state of context.current_state)
        if (state.conflicts_with?.length) {
            context.status = 'conflict';
            gap('current_state_conflict', `State ${state.id} reports unresolved conflicts with ${state.conflicts_with.join(', ')}`, true, state.source_ref);
        }
    return finish();
}
//# sourceMappingURL=builder.js.map