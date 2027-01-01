import type {ContinuityEvent, DiscoveryIndex, ContinuityIndex, CurrentRecord} from './continuity-model.ts';
import type {CrStatusEvent, CrStatusIndex} from './cr-status.ts';
export type SourceRef = { uri: string; anchor: string; quote?: string };
export type ModuleDefinition = { id: string; name: string; terms: string[]; entities: string[]; source_ref: SourceRef };
export type FeatureDefinition = { id: string; name: string; terms: string[]; modules: ModuleDefinition[]; source_ref: SourceRef };
export type Criterion = { id: string; precondition: string; action: string; expected: string; method: 'automated' | 'manual' | 'inspection'; source_ref: SourceRef };
export type Requirement = {
  requirement_key?: string; version_number?: number;
  id: string; feature_id: string; module_id: string; statement: string; acceptance: Criterion[];
  authority: { kind: 'user_confirmed' | 'approved_document'; source_ref: SourceRef };
  source_ref: SourceRef; concept_groups: string[][]; min_groups: number;
  effective_at?: string | null; effective_source_ref?: SourceRef;
};
export type Verification = { criterion_id: string; outcome: 'passed' | 'failed' | 'not_run' | 'blocked'; source_ref: SourceRef; observed_at: string | null };
export type StateRecord = {
  id: string; feature_id: string; module_id: string; requirement_id: string | null;
  fact: string; source_ref: SourceRef; observed_at: string | null; valid_until?: string;
  verification_status: 'user_tested' | 'code_verified' | 'implemented_unverified' | 'needs_recheck' | 'unknown';
  verification: Verification[]; conflicts_with?: string[];
};
export type Decision = {
  id: string; feature_id: string; module_id: string; requirement_ids: string[];
  lifecycle: 'active' | 'superseded' | 'rejected'; recorded_status: string; summary: string;
  body: string; source_ref: SourceRef;
};
export type CodePointer = { id: string; feature_id: string; module_id: string; requirement_ids: string[]; path: string; symbol: string; source_ref: SourceRef };
export type TimedEvent = { id: string; source_ref: SourceRef } & ({ at: string; recorded_at?: never } | { recorded_at: string; at?: never }) & (
  { type: 'define_catalog'; features: FeatureDefinition[] } |
  { type: 'record_requirement'; requirement: Requirement } |
  { type: 'replace_requirement'; replaces: string; requirement: Requirement; change_reason?:string } |
  { type: 'record_state'; state: StateRecord; replaces?: string } |
  { type: 'record_decision'; decision: Decision } |
  { type: 'record_code_pointer'; pointer: CodePointer; replaces?: string } |
  { type: 'retire_code_pointer'; pointer_id: string } |
  { type: 'record_requirement_time'; requirement_id: string; effective_at: string } |
  { type: 'correct_requirement_time'; requirement_id: string; replaces_time_event_id: string; expected_effective_at: string; effective_at: string | null; reason: string }
);
export type Event = ContinuityEvent | TimedEvent | LifecycleEvent | QuestionEvent | CrStatusEvent | { id: string; type: 'compatibility_guard'; source_ref: SourceRef; minimum_cli_version: string; at?: never; recorded_at?: never };
export type EntryConfirmation = { cli_version: string; cli_path: string; source_ref: SourceRef };
export type Stream = { schema_version: '0.1' | '0.2' | '0.3'; projection_version?: string; project_id: string; events: Event[] };
export type Authorization = { action: 'write_memory'; project_id: string; user_text: string; source_ref: SourceRef };
export type WriteRequest = { base_revision: string | null; authorization: Authorization; stream: Stream };
export type AppendRequest = { request_id: string; base_revision: string | null; authorization: Authorization; events: Event[] };
export type Project = { id: string; workspace: string; display_name?: string; registered?: boolean; binding_revision?: string; primary_id?: string; legacy_origin_unknown?: boolean; evidence_workspaces?: {alias:string;id:string;workspace:string}[] };
export type HistoryReference = { id: string; type: string; lifecycle: string; source_ref: SourceRef; replaced_by?: string };
export type ModuleMemory = {
  lifecycle?: LifecycleView; questions?: QuestionSummary[];
  feature_id: string; module_id: string; requirements: Requirement[]; states: StateRecord[];
  decision_refs: Omit<Decision, 'body'>[]; code_pointers: CodePointer[]; history_refs: HistoryReference[];
};
export type Manifest = {
  schema_version: '0.1' | '0.2' | '0.3'; projection_version?: string; minimum_cli_version?: string; legacy_write_guard?: boolean; project_id: string; features: FeatureDefinition[];
  requirement_versions?: RequirementVersion[]; scope_questions?: QuestionSummary[];
  active_requirements: { id: string; feature_id: string; module_id: string; requirement_key?: string; version_number?: number }[];
};
export type Compiled = { manifest: Manifest; modules: Record<string, ModuleMemory>; questions?:QuestionRecord[]; overview?:OverviewIndex; discovery?:DiscoveryIndex; continuity?:ContinuityIndex; current_records?:CurrentRecord[]; cr_statuses?:CrStatusIndex };
export type QueryHint = { value: string; origin: 'inferred' | 'raw_task'; quote?: string };
export type ExplicitSelection = {
  project_id: string; revision: string; feature_id?: string; module_id?: string; requirement_id?: string; requirement_key?: string; source_ref: SourceRef;
};
export type Query = {
  schema_version: '0.2' | '0.3' | '0.4' | '0.5'; raw_task: string;
  conversation_scope: { text: string; source_ref: SourceRef }[];
  task_type: 'bug' | 'continue_development' | 'new_requirement' | 'requirement_change' | 'design_adjustment' | 'unknown';
  requested_action: 'analyze' | 'propose' | 'edit' | 'verify' | 'unknown';
  project_hint: string | null; feature_hints: QueryHint[]; module_hints: QueryHint[]; anchors: QueryHint[];
  explicit_history_request: { quote: string; ids: string[] } | null;
  active_requirement_ref?: { id: string; source_ref: SourceRef };
  selection?: ExplicitSelection;
  candidate_cursor?: string;
};
export type Gap = { code: string; message: string; blocking: boolean; source_ref?: SourceRef };
export type Candidate = { type: 'feature' | 'module' | 'requirement'; id: string; name: string; reason: string };
export type Context = {
  schema_version: '0.1' | '0.2' | '0.3'; questions?:{items:QuestionSummary[];total:number;shown:number;blocking:number;query:{feature_id:string;module_id:string;requirement_key?:string;status:'attention'}}; lifecycle?: {items: ReviewItem[]; total: number; shown: number; pending: number; query: {feature_id:string;module_id:string;requirement_key:string}}; status: 'ready' | 'ambiguous' | 'incomplete' | 'conflict';
  scope: { project_id: string; feature_id: string | null; module_id: string | null };
  candidates: Candidate[]; task_constraints: string;
  current_requirements: Requirement[]; current_state: StateRecord[];
  decision_refs: Omit<Decision, 'body'>[]; code_pointers: CodePointer[]; gaps: Gap[];
  candidate_page?: { type: Candidate['type']; total: number; next_cursor: string | null; revision: string | null };
};
export type TraceEntry = { stage: string; id: string; decision: 'included' | 'excluded' | 'candidate'; reason: string; matches?: string[]; score?: number };
export type Trace = {
  schema_version: '0.1'; rules_version: string; revision: string | null; query_hash: string;
  entries: TraceEntry[]; reads: string[]; logical_reads?: string[];
  budget: { limit_bytes: number; used_bytes: number; token_count: null };
};
export type BuildResult = { context: Context; trace: Trace };
export type BuildInput = {
  project: Project; revision: string | null; manifest: Manifest | null;
  readModule: (featureId: string, moduleId: string) => ModuleMemory;
  query: unknown; budgetBytes?: number; now?: string; reads?: string[]; logical_reads?: string[];
};
export class RelayError extends Error {
  code: string;
  details?: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>) { super(message); this.name = 'RelayError'; this.code = code; this.details = details; }
}
// Construct the complete field correction only on the error path. Limit
// host-controlled names and counts; never include values from an input.
export function fieldMismatch(value:Record<string,unknown>,required:string[],allowed:string[],prefix='') {
  const missing=required.filter(k=>!Object.hasOwn(value,k));
  const extra=Object.keys(value).filter(k=>!allowed.includes(k));
  const unknown=extra.slice(0,16).map(k=>k.slice(0,96));
  return {missing,unknown,allowed,...(extra.length>unknown.length?{omitted_unknown:extra.length-unknown.length}:{}),
    field:prefix+(missing[0]??unknown[0]??'')};
}
export const moduleKey = (feature: string, module: string) => `${feature}/${module}`;
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');


export type RequirementVersion = {id:string;requirement_key:string;version_number:number;feature_id:string;module_id:string;replaces?:string};
export type RequirementRelation = {id:string;project_id:string;from_version_id:string;to_requirement_key:string;to_version_id:string;kind:'depends_on'|'related_to';source_ref:SourceRef};
export type ReviewOutcome = 'confirmed_applicable'|'needs_changes'|'not_applicable';
export type LifecycleEvent = {id:string;recorded_at:string;source_ref:SourceRef;at?:never} & (
  {type:'amend_requirement_routing';requirement_id:string;expected_routing_digest:string;concept_groups:string[][];min_groups:number;reason:string} |
  {type:'record_requirement_relation';relation:RequirementRelation} |
  {type:'review_requirement_relation';relation_id:string;expected_from_version_id:string;expected_to_version_id:string;from_version_id:string;to_version_id:string;reason:string} |
  {type:'retire_requirement_relation';relation_id:string;reason:string} |
  {type:'review_prior_work';state_id:string;target_version_id:string;outcome:ReviewOutcome;reason:string} |
  {type:'review_association';record_id:string;target_version_id:string;expected_requirement_ids:string[];outcome:ReviewOutcome;reason:string}
);
export type ReviewItem = {
  id:string;kind:'prior_work'|'association'|'relation'|'text_reference';requirement_key:string;target_version_id:string;
  status:'needs_review'|ReviewOutcome;source_ref:SourceRef;from_version_id?:string;record_id?:string;
  excerpt?:string;excerpt_truncated?:boolean;record_type?:string;observed_at?:string|null;outcomes?:Verification['outcome'][];
  original_requirement_ids?:string[];invalid_requirement_ids?:string[];current_target_version_id?:string;
  relation_kind?:'depends_on'|'related_to';cycle?:boolean;review_event_id?:string;review_source_ref?:SourceRef;reason?:string;
};
export type LifecycleView = {items:ReviewItem[]};

export type QuestionStatus='open'|'resolved'|'dismissed';
export type QuestionDraft={id:string;project_id:string;feature_id:string|null;module_id:string|null;requirement_key:string|null;requirement_version_id:string|null;text:string;blocks_actions:('edit'|'verify')[];source_ref:SourceRef};
export type QuestionRecord=QuestionDraft & {status:QuestionStatus;created_at:string;updated_at:string;latest_event_id:string;reviewed_version_id:string|null;resolution?:{reason:string;source_ref:SourceRef};current_version_id:string|null;version_changed:boolean};
export type QuestionSummary=Omit<QuestionRecord,'text'|'resolution'> & {excerpt:string;excerpt_truncated:boolean;resolution?:{excerpt:string;excerpt_truncated:boolean;source_ref:SourceRef}};
export type QuestionEvent={id:string;recorded_at:string;source_ref:SourceRef;at?:never} & (
 {type:'record_question';question:QuestionDraft} |
 {type:'transition_question';question_id:string;expected_status:QuestionStatus;status:QuestionStatus;current_version_id:string|null;reason:string}
);
export type EvidenceState={id:string;requirement_id:string|null;observed_at:string|null;valid_until?:string;verification_status:StateRecord['verification_status'];conflicts_with?:string[];source_ref?:SourceRef;verification:(Omit<Verification,'source_ref'> & {source_ref?:SourceRef})[]};
export type EvidenceRequirement={id:string;effective_at?:string|null;acceptance:{id:string;source_ref?:SourceRef}[]};
export type OverviewRequirement={id:string;requirement_key:string;version_number:number;feature_id:string;module_id:string;excerpt:string;excerpt_truncated:boolean;effective_at:string|null;criterion_ids:string[];states:EvidenceState[];pending_reviews:number;needs_changes:number;invalid_associations:number;prior_work:number};
export type OverviewIndex={schema_version:'0.1';project_id:string;features:{id:string;name:string;modules:{id:string;name:string}[]}[];requirements:OverviewRequirement[];questions:Pick<QuestionRecord,'id'|'feature_id'|'module_id'|'requirement_key'|'status'|'version_changed'>[]};
