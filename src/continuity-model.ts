import type {SourceRef} from './model.ts';

export type Scope = {feature_id: string; module_id: string | null};
export type RequirementRef = {key: string; version_id: string};
export type RecordRef = {id: string; version: number};
export type CodeBaseline = {workspace_alias?: string; workspace_id?: string; path: string; symbol: string; sha256: string | null; observed_at: string | null};
export type CaptureCategory = 'requirements' | 'states' | 'decisions' | 'questions' | 'knowledge' | 'pointers';
type CaptureEntry = {status: 'changed' | 'unchanged' | 'not_applicable' | 'incomplete'; reason: string};
export type CaptureReview = Record<CaptureCategory, CaptureEntry> & {cr_statuses?: CaptureEntry};
export type SharedRecord = {
  id: string; summary: string; scopes: Scope[]; requirement_refs: RequirementRef[];
  source_ref: SourceRef; code_refs: CodeBaseline[];
};
export type Knowledge = SharedRecord & {
  kind: 'capability' | 'architecture' | 'solution' | 'constraint'; body: string;
  applies_when: string[]; not_for: string[]; aliases: string[];
  evidence: {kind: 'user_confirmed' | 'code_inspected' | 'tested' | 'hypothesis'; source_ref: SourceRef; observed_at: string | null};
};
export type ScopedDecision = SharedRecord & {
  status: 'accepted' | 'proposed' | 'rejected'; rationale: string; alternatives: string[];
};
export type TaskCheckpoint = SharedRecord & {
  status: 'active' | 'paused' | 'completed'; goal: string; last_completed: string[];
  in_progress: string; next_action: string; preconditions: string[];
  record_refs: RecordRef[]; capture: CaptureReview;
};
export type ContinuityData = Knowledge | ScopedDecision | TaskCheckpoint;
export type ContinuityRecord = {
  kind: 'knowledge' | 'scoped_decision' | 'task'; id: string; version: number;
  lifecycle: 'active' | 'retired' | 'superseded'; updated_at: string;
  data: ContinuityData; replaced_by?: string; reason?: string;
};
export type ContinuityEvent = {id: string; recorded_at: string; source_ref: SourceRef; at?: never} & (
  {type: 'put_knowledge'; expected_version: number | null; knowledge: Knowledge} |
  {type: 'put_scoped_decision'; expected_version: number | null; decision: ScopedDecision; supersedes?: string} |
  {type: 'put_task'; expected_version: number | null; task: TaskCheckpoint} |
  {type: 'retire_memory'; record_id: string; expected_version: number; reason: string} |
  {type: 'select_task'; task_id: string | null; expected_task_id: string | null}
);
export type CurrentRecord = {
  id: string; kind: string; version: number; lifecycle: string; summary: string;
  scopes: Scope[]; requirement_refs: RequirementRef[]; source_ref: SourceRef;
  data: Record<string, unknown>; replaced_by?: string;
};
export type DiscoveryRow = Omit<CurrentRecord, 'data'> & {
  search_text: string; terms: string[]; status?: string; code_refs: CodeBaseline[];
  refs: RecordRef[]; version_changed?: boolean;
};
export type DiscoveryIndex = {schema_version: '0.1'; project_id: string; rows: DiscoveryRow[]};
export type ContinuityIndex = {schema_version: '0.1'; project_id: string; active_task_id: string | null; recent_completed_task_ids?: string[]; task_ids: string[]};
