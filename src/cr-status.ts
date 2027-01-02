import {atField, fields, identifier, invalid, object, text} from './continuity.ts';
import {hash} from './data.ts';
import type {Lifecycle} from './lifecycle.ts';
import {bytes, RelayError} from './model.ts';
import type {FeatureDefinition, OverviewIndex, OverviewRequirement, SourceRef} from './model.ts';

type StatusDefinition = {id: string; label: string; description: string; unfinished: boolean};
type StatusInput = Pick<StatusDefinition, 'id' | 'label'> & Partial<Pick<StatusDefinition, 'description' | 'unfinished'>>;
type StatusMapping = {from_status_id: string; to_status_id: string | null};
type StatusEventBase = {id: string; recorded_at: string; source_ref: SourceRef; at?: never};
export type CrStatusEvent = StatusEventBase & (
  {type: 'configure_cr_status_set'; feature_id: string; mode: 'extend' | 'replace' | 'rename'; states: StatusInput[];
    default_template?: '1'; mappings?: StatusMapping[]} |
  {type: 'set_cr_status'; requirement_version_id: string; status_id: string | null; reason: string; remaining_work?: string}
);
export const DEFAULT_STATUS_TEMPLATE = '1';
export const isCrStatusEvent = (type: unknown) => type === 'configure_cr_status_set' || type === 'set_cr_status';
export function pinDefaultStatusTemplate(change: Record<string, unknown>) {
  if (change.type === 'configure_cr_status_set' && change.mode === 'extend' && change.default_template === undefined)
    change.default_template = DEFAULT_STATUS_TEMPLATE;
}

export function registrationStatusChanges(value: unknown) {
  const input = object(value);
  fields(input, ['features', 'status_sets', 'source_ref']);
  if (!Array.isArray(input.status_sets) || !input.status_sets.length || input.status_sets.length > 500)
    invalid('INVALID_DATA', 'Registration status_sets must contain 1–500 Feature configurations.');
  const featureIds = new Set<string>();
  const configurations = input.status_sets.map((entry, index) => atField(`status_sets[${index}]`, () => {
    const settings = object(entry);
    fields(settings, ['feature_id', 'mode', 'states']);
    const featureId = settings.feature_id;
    identifier(featureId);
    if (featureIds.has(featureId)) invalid('DUPLICATE_ID', 'Configure each Feature only once at registration.');
    featureIds.add(featureId);
    if (settings.mode !== 'extend' && settings.mode !== 'replace') invalid('INVALID_DATA', 'Registration uses extend or replace.');
    const change = {...settings, type: 'configure_cr_status_set', source_ref: input.source_ref};
    pinDefaultStatusTemplate(change);
    return change;
  }));
  return [{type: 'define_catalog', features: input.features, source_ref: input.source_ref}, ...configurations];
}
// Keep template 1 stable when introducing another product default. An extend event pins its template.
const DEFAULT_STATES_V1: readonly StatusDefinition[] = [
  {id: 'not_implemented', label: '未实现', description: '已确认当前版本的要求尚未实现。', unfinished: true},
  {id: 'partially_implemented', label: '部分实现', description: '已确认有一部分实现，也有具体的未实现内容。', unfinished: true},
  {id: 'implemented', label: '已实现', description: '已确认当前版本的要求均已有实现。', unfinished: false},
  {id: 'needs_review', label: '待核对', description: '当前版本的实现进展需要进一步核对。', unfinished: false},
];
const MAX_STATES = 50;
export const UNSET_CR_STATUS_BUCKET = '';
const EVENT_FIELDS = ['id', 'recorded_at', 'source_ref', 'type'];
const sourceLocator = ({uri, anchor}: SourceRef) => ({uri, anchor});
const effectiveDefinitions = (customstate?: StatusDefinition[]) => customstate ?? DEFAULT_STATES_V1;

type Assignment = {
  status_id: string;
  reason: string;
  remaining_work?: string;
  source_ref: SourceRef;
  recorded_at: string;
};
type StatusHistory = {
  event_id: string; at: string; type: 'cr_status'; lifecycle: 'recorded'; source_ref: SourceRef;
  record: {
    requirement_version_id: string; status_id: string | null; status_label: string | null;
    previous_status_id: string | null; previous_status_label: string | null;
    reason: string; remaining_work?: string;
  };
};
type IndexedCr = Pick<OverviewRequirement, 'id' | 'requirement_key' | 'version_number' | 'feature_id' | 'module_id' | 'excerpt' | 'excerpt_truncated'> & {
  assignment?: Assignment;
  status_review?: {reason: 'requirement_revised'; previous_version_id: string} | {reason: 'status_removed'; previous_status_id: string};
};
type FeatureStatuses = {id: string; modules: string[]; customstate?: StatusDefinition[]; by_status: Record<string, string[]>};
export type CrStatusIndex = {schema_version: '0.1'; project_id: string; features: FeatureStatuses[]; rows: Record<string, IndexedCr>};
export const crStatusDefinitions = (feature: FeatureStatuses) => effectiveDefinitions(feature.customstate);

function parseDefinitions(value: unknown, rename: boolean): StatusDefinition[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_STATES)
    invalid('INVALID_DATA', `Provide between 1 and ${MAX_STATES} status definitions.`);
  return value.map((entry, index) => atField(`[${index}]`, () => {
    const state = object(entry);
    fields(state, ['id', 'label'], rename ? [] : ['description', 'unfinished']);
    atField('id', () => identifier(state.id));
    atField('label', () => text(state.label, 120));
    if (state.description !== undefined) atField('description', () => text(state.description, 400));
    if (state.unfinished !== undefined && typeof state.unfinished !== 'boolean')
      atField('unfinished', () => invalid('INVALID_DATA', 'Expected a boolean.'));
    return {
      id: state.id as string, label: state.label as string, description: (state.description ?? state.label) as string,
      unfinished: state.unfinished === true,
    };
  }));
}

function parseMappings(value: unknown, previous: readonly StatusDefinition[], next: Map<string, StatusDefinition>) {
  const mappings = new Map<string, string | null>();
  if (value === undefined) return mappings;
  if (!Array.isArray(value) || value.length > MAX_STATES) invalid('INVALID_DATA', `Provide at most ${MAX_STATES} mappings.`);
  const previousIds = new Set(previous.map(state => state.id));
  for (const [index, entry] of value.entries()) atField(`[${index}]`, () => {
    const mapping = object(entry);
    fields(mapping, ['from_status_id', 'to_status_id']);
    const from = mapping.from_status_id;
    const to = mapping.to_status_id;
    atField('from_status_id', () => {
      identifier(from);
      if (!previousIds.has(from)) invalid('UNKNOWN_CR_STATUS', 'Source status is outside the current set.');
      if (mappings.has(from)) invalid('DUPLICATE_ID', 'Status already has a mapping.');
    });
    if (to !== null) atField('to_status_id', () => {
      identifier(to);
      if (!next.has(to)) invalid('UNKNOWN_CR_STATUS', 'Target status is outside the replacement set.');
    });
    mappings.set(from as string, to as string | null);
  });
  return mappings;
}

export class CrStatuses {
  readonly history = new Map<string, StatusHistory[]>();
  private readonly sets = new Map<string, StatusDefinition[]>();
  private readonly assignments = new Map<string, Map<string, Assignment>>();
  private readonly removedStatuses = new Map<string, string>();
  private readonly lifecycle: Lifecycle;

  constructor(lifecycle: Lifecycle) {
    this.lifecycle = lifecycle;
  }

  handle(event: Record<string, unknown>, features: FeatureDefinition[]) {
    if (event.type === 'configure_cr_status_set') {
      this.configure(event, features);
      return true;
    }
    if (event.type === 'set_cr_status') {
      this.assign(event);
      return true;
    }
    return false;
  }

  private configure(event: Record<string, unknown>, features: FeatureDefinition[]) {
    fields(event, [...EVENT_FIELDS, 'feature_id', 'mode', 'states'], ['mappings', 'default_template']);
    const featureId = event.feature_id as string;
    atField('feature_id', () => {
      identifier(event.feature_id);
      if (!features.some(feature => feature.id === featureId)) invalid('INVALID_SCOPE', 'Unknown Feature.');
    });
    const mode = event.mode;
    if (mode !== 'extend' && mode !== 'replace' && mode !== 'rename')
      atField('mode', () => invalid('INVALID_DATA', 'Use extend, replace or rename.'));
    if (mode === 'extend' ? event.default_template !== DEFAULT_STATUS_TEMPLATE : event.default_template !== undefined)
      atField('default_template', () => invalid('INVALID_DATA', 'Extend events require default_template="1"; replace omits it.'));
    if (mode !== 'replace' && event.mappings !== undefined)
      atField('mappings', () => invalid('INVALID_DATA', 'Mappings apply only when replacing a status set.'));
    const previous = effectiveDefinitions(this.sets.get(featureId));
    const definitions = atField('states', () => {
      const supplied = parseDefinitions(event.states, mode === 'rename');
      if (new Set(supplied.map(state => state.id.toLowerCase())).size !== supplied.length)
        invalid('DUPLICATE_ID', 'Status IDs must be unique within a change.');
      let result = supplied;
      if (mode === 'extend') result = [...previous.map(state => ({...state})), ...supplied];
      if (mode === 'rename') {
        const labels = new Map(supplied.map(state => [state.id, state.label]));
        if (supplied.some(state => !previous.some(existing => existing.id === state.id)))
          invalid('UNKNOWN_CR_STATUS', 'Rename requires existing status IDs.');
        result = previous.map(state => ({...state, label: labels.get(state.id) ?? state.label}));
      }
      if (result.length > MAX_STATES) invalid('INVALID_DATA', `A Feature may have up to ${MAX_STATES} statuses.`);
      if (new Set(result.map(state => state.id.toLowerCase())).size !== result.length)
        invalid('DUPLICATE_ID', 'Status IDs must be unique within a Feature.');
      if (new Set(result.map(state => state.label.trim().toLowerCase())).size !== result.length)
        invalid('DUPLICATE_LABEL', 'Status labels must be unique within a Feature.');
      return result;
    });
    if (mode === 'replace') {
      const next = new Map(definitions.map(state => [state.id, state]));
      const previousById = new Map(previous.map(state => [state.id, state]));
      const mappings = atField('mappings', () => parseMappings(event.mappings, previous, next));
      const assignments = this.assignments.get(featureId);
      if (assignments) for (const [versionId, status] of assignments) {
        if (!this.lifecycle.input.currentReq.has(versionId)) continue;
        const target = mappings.get(status.status_id);
        const replacement = target ? next.get(target) : undefined;
        if (replacement) assignments.set(versionId, {...status, status_id: replacement.id, recorded_at: event.recorded_at as string});
        else {
          assignments.delete(versionId);
          this.removedStatuses.set(versionId, status.status_id);
        }
        const reason = replacement ? 'Status mapped during status set replacement.' : 'Status cleared during status set replacement.';
        this.recordHistory(event, versionId, previousById.get(status.status_id), replacement, reason, status.remaining_work);
      }
    }
    this.sets.set(featureId, definitions);
  }

  private assign(event: Record<string, unknown>) {
    fields(event, [...EVENT_FIELDS, 'requirement_version_id', 'status_id', 'reason'], ['remaining_work']);
    const requirement = atField('requirement_version_id', () => this.lifecycle.requireCurrent(event.requirement_version_id));
    const definitions = effectiveDefinitions(this.sets.get(requirement.feature_id));
    const status = atField('status_id', () => {
      if (event.status_id === null) return undefined;
      identifier(event.status_id);
      const definition = definitions.find(state => state.id === event.status_id);
      if (!definition) throw new RelayError('UNKNOWN_CR_STATUS', 'Status is outside this Feature’s effective set.',
        {allowed: definitions.map(state => state.id)});
      return definition;
    });
    atField('reason', () => text(event.reason, 500));
    if (event.remaining_work !== undefined) atField('remaining_work', () => text(event.remaining_work, 1000));
    if (!status && event.remaining_work !== undefined)
      atField('remaining_work', () => invalid('INVALID_DATA', 'A cleared status has no remaining_work. Record it with a current status.'));
    const reason = event.reason as string;
    const remainingWork = event.remaining_work as string | undefined;
    const assignments = this.assignments.get(requirement.feature_id) ?? new Map<string, Assignment>();
    const previous = definitions.find(definition => definition.id === assignments.get(requirement.id)?.status_id);
    this.removedStatuses.delete(requirement.id);
    if (status) assignments.set(requirement.id, {
      status_id: status.id, reason, ...(remainingWork ? {remaining_work: remainingWork} : {}),
      source_ref: sourceLocator(event.source_ref as SourceRef), recorded_at: event.recorded_at as string,
    });
    else assignments.delete(requirement.id);
    this.assignments.set(requirement.feature_id, assignments);
    this.recordHistory(event, requirement.id, previous, status, reason, remainingWork);
  }

  private recordHistory(event: Record<string, unknown>, versionId: string, previous: StatusDefinition | undefined, definition: StatusDefinition | undefined, reason: string, remainingWork?: string) {
    const entries = this.history.get(versionId) ?? [];
    entries.push({
      event_id: event.id as string, at: event.recorded_at as string, type: 'cr_status', lifecycle: 'recorded', source_ref: event.source_ref as SourceRef,
      record: {requirement_version_id: versionId, status_id: definition?.id ?? null, status_label: definition?.label ?? null,
        previous_status_id: previous?.id ?? null, previous_status_label: previous?.label ?? null,
        reason, ...(remainingWork ? {remaining_work: remainingWork} : {})},
    });
    this.history.set(versionId, entries);
  }

  project(overview: OverviewIndex, budget = 8 * 1024 * 1024): CrStatusIndex {
    const features = overview.features.map((feature): FeatureStatuses => {
      const customstate = this.sets.get(feature.id);
      return {id: feature.id, modules: feature.modules.map(module => module.id), ...(customstate ? {customstate} : {}), by_status: Object.create(null)};
    });
    const byFeature = new Map(features.map(feature => [feature.id, feature]));
    const rows: Record<string, IndexedCr> = Object.create(null);
    for (const {id, requirement_key, version_number, feature_id, module_id, excerpt, excerpt_truncated} of overview.requirements) {
      const assignment = this.assignments.get(feature_id)?.get(id);
      const latestStatus = this.history.get(id)?.at(-1);
      const removedStatus = this.removedStatuses.get(id);
      let previousId = latestStatus ? undefined : this.lifecycle.versions.get(id)?.replaces;
      while (previousId && !this.history.has(previousId)) previousId = this.lifecycle.versions.get(previousId)?.replaces;
      const status_review = removedStatus ? {reason: 'status_removed' as const, previous_status_id: removedStatus}
        : previousId ? {reason: 'requirement_revised' as const, previous_version_id: previousId} : undefined;
      rows[requirement_key] = {id, requirement_key, version_number, feature_id, module_id, excerpt, excerpt_truncated,
        ...(assignment ? {assignment} : {}), ...(status_review ? {status_review} : {})};
      const buckets = byFeature.get(feature_id)!.by_status;
      (buckets[assignment?.status_id ?? UNSET_CR_STATUS_BUCKET] ??= []).push(requirement_key);
    }
    const index: CrStatusIndex = {schema_version: '0.1', project_id: overview.project_id, features, rows};
    if (bytes(index) > budget) invalid('CR_STATUS_CAPACITY', 'CR status index exceeds the projection budget; Memory retained.');
    return index;
  }
}
