import {bytes, RelayError} from './model.ts';
import type {Manifest, Gap, StateRecord, Requirement, QuestionRecord} from './model.ts';
import {relevantQuestion} from './questions.ts';
import type {ContinuityIndex, CurrentRecord, DiscoveryIndex, TaskCheckpoint, CodeBaseline} from './continuity-model.ts';
import {fields, object, identifier, scopesOverlap} from './continuity.ts';
import {candidate, rank} from './discovery.ts';
import {assessCriterion, dateValue, stateEligibility} from './evidence.ts';
import {checkBaseline} from './code-baseline.ts';
import {relative,dirname} from 'node:path';
import {canonical} from './data.ts';
import type {Scope,RequirementRef} from './continuity-model.ts';
type CompactRecord=Omit<CurrentRecord,'scopes'|'requirement_refs'|'source_ref'> & {scopes?:Scope[];scope_ref?:number;requirement_refs?:RequirementRef[];requirement_refs_ref?:number;source_ref_id:number};
type SharedContext={scopes:Scope[][];requirements:RequirementRef[][];sources:CurrentRecord['source_ref'][]};
function intern<T>(items:T[],value:T){const key=canonical(value),i=items.findIndex(x=>canonical(x)===key);if(i>=0)return i;items.push(value);return items.length-1;}

/** Deduplicate facts; audit-only fields have an explicit records detail route. */
function compactRecord(record:CurrentRecord,baselines:{record_ids:string[];baseline:ReturnType<typeof checkBaseline>}[],projectId:string,shared:SharedContext):CompactRecord {
  const r=structuredClone(record);
  for(const key of ['id','summary','source_ref','scopes','requirement_refs'])if(key in r.data&&canonical(r.data[key])===canonical((r as unknown as Record<string,unknown>)[key]))delete r.data[key];
  for(const key of ['statement','fact','text'])if(r.data[key]===r.summary)delete r.data[key];
  if(r.data.project_id===projectId)delete r.data.project_id;
  if(r.scopes.length===1){if(r.data.feature_id===r.scopes[0].feature_id)delete r.data.feature_id;if(r.data.module_id===r.scopes[0].module_id)delete r.data.module_id;}
  if(r.scopes.length===0&&r.data.feature_id===null&&r.data.module_id===null){delete r.data.feature_id;delete r.data.module_id;}
  if(r.requirement_refs.length===1){if(r.data.requirement_key===r.requirement_refs[0].key)delete r.data.requirement_key;if(r.data.requirement_version_id===r.requirement_refs[0].version_id)delete r.data.requirement_version_id;}
  if(r.requirement_refs.length===0&&r.data.requirement_key===null&&r.data.requirement_version_id===null){delete r.data.requirement_key;delete r.data.requirement_version_id;}
  if(Array.isArray(r.data.code_refs)){delete r.data.code_refs;r.data.code_baseline_refs=baselines.flatMap((b,i)=>b.record_ids.includes(r.id)?[i]:[]);}
  if(r.kind==='question'){
    // Event IDs are audit metadata, reachable through records, not a task constraint.
    delete r.data.latest_event_id;
    if(r.data.created_at===r.data.updated_at)delete r.data.created_at;
  }
  if(r.kind==='task')for(const review of Object.values(r.data.capture as Record<string,Record<string,unknown>>))if(review.status!=='incomplete')delete review.reason;
  const {scopes,requirement_refs,source_ref,...rest}=r;
  return {...rest,...(scopes.length?{scope_ref:intern(shared.scopes,scopes)}:{scopes:[]}),...(requirement_refs.length?{requirement_refs_ref:intern(shared.requirements,requirement_refs)}:{requirement_refs:[]}),source_ref_id:intern(shared.sources,source_ref)};
}

function factorSourceQuotes(value:unknown,quotes:Record<string,string>){
  if(!value||typeof value!=='object')return;
  if(Array.isArray(value)){for(const x of value)factorSourceQuotes(x,quotes);return;}
  const record=value as Record<string,unknown>;
  for(const [key,item]of Object.entries(record)){
    if(key==='source_ref'&&item&&typeof item==='object'&&typeof (item as Record<string,unknown>).quote==='string'){
      const source=item as Record<string,unknown>,quote=source.quote as string;
      const id=Object.keys(quotes).find(k=>quotes[k]===quote)??`quote-${Object.keys(quotes).length+1}`;
      quotes[id]=quote;delete source.quote;source.quote_ref=id;
    }else factorSourceQuotes(item,quotes);
  }
}

export function resume(inputValue:unknown,ctx:{project_id:string;revision:string;workspace:string;project?:import('./model.ts').Project;manifest:Manifest;index:DiscoveryIndex;continuity:ContinuityIndex;read:(id:string)=>CurrentRecord;reads:string[];logical_reads?:string[]}){
  const input=object(inputValue);fields(input,[],['task_id','requested_action','max_bytes','as_of']);
  const action=input.requested_action??'analyze';if(!['analyze','propose','edit','verify'].includes(action as string))throw new RelayError('INVALID_ACTION','Unknown requested action.');
  let budget=input.max_bytes??20000;if(!Number.isSafeInteger(budget)||(budget as number)<512||(budget as number)>65536)throw new RelayError('INVALID_BUDGET','max_bytes must be 512–65536.');
  const asOf=input.as_of??new Date().toISOString(),now=typeof asOf==='string'?dateValue(asOf):null;
  if(now===null||now>Date.now())throw new RelayError('INVALID_TIME','as_of must be a real nonfuture UTC time.');
  const taskId=input.task_id??ctx.continuity.active_task_id;
  const tasks=ctx.index.rows.filter(r=>r.kind==='task'&&r.lifecycle==='active'&&r.status!=='completed');
  const base={schema_version:'0.1',project_id:ctx.project_id,revision:ctx.revision,as_of:asOf,requested_action:action,execution_authority:false};
  if(taskId===null){
    const recent=(ctx.continuity.recent_completed_task_ids??[]).slice(0,3).map(id=>{
      const r=ctx.read(id),t=r.data as TaskCheckpoint;
      if(r.kind!=='task'||r.lifecycle!=='active'||t.status!=='completed')throw new RelayError('CORRUPT_STORE','Completed handoff index differs from its record.');
      return {id:r.id,version:r.version,summary:r.summary,status:'completed',last_completed:t.last_completed.slice(-2).map(s=>s.slice(0,300)),handoff_next_action:t.next_action.slice(0,300),
        source_ref:{uri:r.source_ref.uri,anchor:r.source_ref.anchor},detail_query:{ids:[r.id]},execution_authority:false};
    });
    const result={...base,status:tasks.length?'task_selection_required':'no_task',ready_for_requested_action:false,tasks:tasks.slice(0,10).map(candidate),total_tasks:tasks.length,more:tasks.length>10?{command:'tasks',cursor_required:true}:null,
      recent_completed:recent,omitted:[] as {kind:string;count:number}[],note:'Completed handoffs are read-only history of task position. They do not select or authorize a new task.'};
    while(bytes(result)>(budget as number)&&recent.length){recent.pop();result.omitted=[{kind:'recent_completed',count:(ctx.continuity.recent_completed_task_ids??[]).slice(0,3).length-recent.length}];}
    if(bytes(result)>(budget as number))throw new RelayError('BUDGET_TOO_SMALL','Task candidates cannot fit. Use tasks with pagination or increase the budget.');return result;
  }
  identifier(taskId);const taskRow=ctx.index.rows.find(r=>r.id===taskId);
  if(!taskRow||taskRow.kind!=='task'||taskRow.lifecycle!=='active'||taskRow.status==='completed')throw new RelayError('INVALID_TASK','Choose an existing unfinished task.');
  const record=ctx.read(taskId),task=record.data as TaskCheckpoint;
  const {required,gaps,gap,current}=requiredForTask(ctx,taskId,task);
  const loaded:CurrentRecord[]=[];
  // Avoid unbounded body reads. Report incomplete explicitly instead of silently dropping dependencies.
  if(required.size>100)gap('required_record_limit',`${required.size} mandatory records exceed the 100-record restore limit; narrow task dependencies.`);
  else for(const id of required){const row=ctx.index.rows.find(r=>r.id===id);if(row)loaded.push(id===taskId?record:ctx.read(id));else gap('record_missing',`${id} is no longer a current record; inspect explicit history if needed.`);}
  const baselineResults:{record_id:string;baseline:ReturnType<typeof checkBaseline>}[]=[];
  const seenBaselines=new Map<string,ReturnType<typeof checkBaseline>>();
  for(const r of loaded){
    // A question's requirement reference is its immutable origin. Its review is tracked separately by version_changed.
    if(r.kind!=='question')for(const ref of r.requirement_refs)if(current.get(ref.key)?.id!==ref.version_id)gap('association_stale',`${r.id} refers to ${ref.version_id}; do not treat it as applicable to ${current.get(ref.key)?.id??'missing'}.`);
    for(const baseline of (r.data.code_refs??[]) as CodeBaseline[]){const key=JSON.stringify(baseline);let checked=seenBaselines.get(key);if(!checked){checked=checkBaseline(ctx.workspace,baseline,ctx.project);seenBaselines.set(key,checked);}baselineResults.push({record_id:r.id,baseline:checked});if(checked.status!=='unchanged')gap(`code_${checked.status}`,`${r.id}: ${baseline.path} baseline is ${checked.status}; inspect code and rerun affected verification.`);}
    if(r.kind==='knowledge'&&(r.data.evidence as {kind:string}).kind==='hypothesis')gap('knowledge_unconfirmed',`${r.id} is a hypothesis; it is not a confirmed implementation fact.`);
    if(r.kind==='question'){
      if(r.data.version_changed)gap('question_version_changed',`${r.id} needs review against the current requirement version.`);
      if(r.data.status==='open')gap('open_question',`${r.id} remains open; see required_records.`,((r.data.blocks_actions??[]) as unknown[]).includes(action));
    }
  }
  const verification:Record<string,unknown>[]=[];
  for(const r of loaded.filter(r=>r.kind==='requirement')){
    const requirement=r.data as Requirement,states=loaded.filter(s=>s.kind==='state'&&s.requirement_refs.some(ref=>ref.version_id===r.id)).map(s=>s.data as StateRecord);
    const eligible=states.filter(s=>stateEligibility(s,requirement,now)==='usable');
    const criteria=requirement.acceptance.map(c=>{const result=assessCriterion(c,requirement,eligible,now);return {id:c.id,passed:result.passed,conflict:result.conflict,gaps:result.gaps.map(g=>({code:g.code,blocking:g.blocking}))};});
    const relevantBaselines=baselineResults.filter(b=>loaded.find(row=>row.id===b.record_id)?.requirement_refs.some(ref=>ref.version_id===r.id));
    const codeUncertain=relevantBaselines.some(b=>b.baseline.status!=='unchanged');
    verification.push({requirement_id:r.id,completion_supported:relevantBaselines.length>0&&!codeUncertain&&criteria.every(c=>c.passed)&&!states.some(s=>s.conflicts_with?.length),criteria,excluded_states:states.filter(s=>!eligible.includes(s)).map(s=>({id:s.id,reason:stateEligibility(s,requirement,now)})),code_baseline_coverage:relevantBaselines.length?'recorded_files_only':'unknown'});
    if(states.some(s=>s.conflicts_with?.length))gap('state_conflict',`${r.id} has contradictory state evidence.`);
  }
  const knowledge=rank(ctx.index,`${task.goal} ${task.in_progress} ${task.next_action}`,task.scopes,['knowledge']).filter(x=>!required.has(x.r.id)).slice(0,5).map(({r,score})=>({...candidate(r),score,applicability:'candidate_requires_detail_review',detail_query:{ids:[r.id]}}));
  // Their full text and action lists are already required records; keep a compact gate here.
  for(const blocking of [false,true]){
    const open=gaps.filter(g=>g.code==='open_question'&&g.blocking===blocking);
    if(open.length>1){for(let i=gaps.length-1;i>=0;i--)if(gaps[i].code==='open_question'&&gaps[i].blocking===blocking)gaps.splice(i,1);gap('open_question',`Open questions: ${open.map(g=>g.message.split(' ')[0]).join(', ')}. See required_records.`,blocking);}
  }
  const uniqueGaps=[...new Map(gaps.map(g=>[`${g.code}:${g.message}`,g])).values()];
  const omitted:{kind:string;count:number;reason:string}[]=[];
  const readRoot=ctx.logical_reads ? dirname(ctx.reads[0]) : dirname(ctx.reads.find(p=>p.endsWith('discovery.json'))!);
  const groupedBaselines=[...new Set(baselineResults.map(b=>canonical(b.baseline)))].map(key=>({record_ids:baselineResults.filter(b=>canonical(b.baseline)===key).map(b=>b.record_id),baseline:JSON.parse(key) as ReturnType<typeof checkBaseline>}));
  const shared:SharedContext={scopes:[],requirements:[],sources:[]};
  const result={...base,status:uniqueGaps.some(g=>g.blocking)?'needs_review':'ready',ready_for_requested_action:!uniqueGaps.some(g=>g.blocking),task:compactRecord(record,groupedBaselines,ctx.project_id,shared),required_records:loaded.filter(r=>r.id!==taskId).map(r=>compactRecord(r,groupedBaselines,ctx.project_id,shared)),shared,verification,code_baselines:groupedBaselines,code_baseline_coverage:baselineResults.length?'recorded_files_only':'unknown',knowledge_candidates:knowledge,gaps:uniqueGaps,omitted,required_count:required.size,restored_count:loaded.length,read_root:readRoot,...(ctx.logical_reads ? {logical_reads:ctx.logical_reads} : {}),reads:ctx.reads.map(p=>relative(readRoot,p).replaceAll('\\','/')),budget:{limit_bytes:budget as number,used_bytes:0} as {limit_bytes:number;used_bytes:number;auto_expanded_from?:number},source_quotes:{} as Record<string,string>,metadata_details:{command:'records',fields:['question.latest_event_id','task.capture.reason unless incomplete'],question_created_at:'equals updated_at when omitted'},note:'Compact: scope_ref/requirement_refs_ref/source_ref_id index shared.scopes/requirements/sources; common data fields are on envelope, statement/fact/text equal summary; code_baseline_refs index code_baselines; quote_ref indexes source_quotes. Use records for full editable data. Candidates are not authority; unchanged hashes are not tests.'};
  factorSourceQuotes(result.task,result.source_quotes);factorSourceQuotes(result.required_records,result.source_quotes);factorSourceQuotes(result.verification,result.source_quotes);
  // A matching current hash is identical to sha256; retain one copy without losing evidence.
  for(const row of result.code_baselines)if(row.baseline.status==='unchanged')delete (row.baseline as Partial<typeof row.baseline>).current_sha256;
  result.note+=' For unchanged baselines, current_sha256 equals sha256.';
  while(bytes(result)>(budget as number)&&result.knowledge_candidates.length){result.knowledge_candidates.pop();if(!omitted.some(o=>o.kind==='knowledge_candidates'))omitted.push({kind:'knowledge_candidates',count:1,reason:'budget; use discover for more'});else omitted.find(o=>o.kind==='knowledge_candidates')!.count++;}
  if(bytes(result)>(budget as number)&&result.reads.length){omitted.push({kind:'read_path_trace',count:result.reads.length,reason:'budget; rerun resume with more max_bytes for paths only; all mandatory records remain'});result.reads=[];result.read_root="";delete result.logical_reads;}
  if(input.max_bytes===undefined&&required.size<=100&&bytes(result)>20000){
    budget=Math.min(65536,Math.ceil((bytes(result)+256)/4096)*4096);
    result.budget.limit_bytes=budget as number;result.budget.auto_expanded_from=20000;
  }
  if(bytes(result)>(budget as number)||required.size>100){
    const recovery={command:'resume',task_id:taskId,max_bytes:65536,
      ...(ctx.logical_reads?{layered:true,requested_action:action,...(input.as_of==null?{}:{as_of:asOf})}:{})};
    const message=ctx.logical_reads?'Continue with resume --layered. Do not execute with partial context.':
      'Required task context cannot fit together. Increase max_bytes or narrow task references. Do not execute with partial context.';
    const diagnostic={...base,status:'incomplete',ready_for_requested_action:false,task_id:taskId,task_version:record.version,
      goal:[...task.goal].slice(0,300).join(''),required_count:required.size,restored_count:0,
      omitted:[{kind:'mandatory_context',count:required.size,reason:required.size>100?'record_limit':'budget'}],
      gaps:[{code:'mandatory_context_omitted',blocking:true,message}],recovery,budget:{limit_bytes:budget,used_bytes:0}};
    for(let i=0;i<3;i++)diagnostic.budget.used_bytes=bytes(diagnostic);
    if(bytes(diagnostic)>(budget as number))throw new RelayError('BUDGET_TOO_SMALL','Cannot fit even mandatory-context omission diagnostics.',{required_count:required.size,ready_for_requested_action:false});return diagnostic;
  }
  for(let i=0;i<3;i++)result.budget.used_bytes=bytes(result);
  if(bytes(result)>(budget as number))throw new RelayError('BUDGET_TOO_SMALL','Budget cannot fit final context metadata.');return result;
}

type CrScope={key:string;feature_id:string;module_id:string};
export function questionsForRequirements(crs:CrScope[]){
  return (q:Pick<QuestionRecord,'feature_id'|'module_id'|'requirement_key'>)=>
    crs.some(cr=>relevantQuestion(q,cr.feature_id,cr.module_id,cr.key));
}

export function requiredForTask(ctx:{manifest:Manifest;index:DiscoveryIndex},taskId:string,task:TaskCheckpoint,rows?:ReadonlyMap<string,DiscoveryIndex['rows'][number]>){
  const required=new Set<string>([taskId,...task.record_refs.map(r=>r.id)]),gaps:Gap[]=[];
  const gap=(code:string,message:string,blocking=true)=>gaps.push({code,message,blocking});
  const current=new Map(ctx.manifest.active_requirements.map(r=>[r.requirement_key??r.id,r]));
  const keys=new Set(task.requirement_refs.map(r=>r.key));
  const crs:CrScope[]=[];
  for(const ref of task.requirement_refs){
    const r=current.get(ref.key);
    if(r){required.add(r.id);crs.push({key:ref.key,feature_id:r.feature_id,module_id:r.module_id});}
    if(r?.id!==ref.version_id)gap('requirement_changed',`${ref.key}: checkpoint ${ref.version_id}, current ${r?.id??'missing'}; review before acting.`);
  }
  const related=questionsForRequirements(crs);
  for(const row of ctx.index.rows){
    // A CR can belong to another module. Include its ancestors and direct
    // dependencies without widening the task's own scopes to that whole module.
    if(row.kind==='question'&&(row.lifecycle==='open'||row.version_changed)){
      const q={feature_id:row.scopes[0]?.feature_id??null,module_id:row.scopes[0]?.module_id??null,
        requirement_key:row.requirement_refs[0]?.key??null};
      if((q.requirement_key===null&&scopesOverlap(task.scopes,row.scopes))||related(q))required.add(row.id);
    }
    if(row.lifecycle==='active'&&(row.kind==='decision'||(row.kind==='scoped_decision'&&row.status==='accepted'))){
      if(row.requirement_refs.length?row.requirement_refs.some(ref=>keys.has(ref.key)):scopesOverlap(task.scopes,row.scopes))required.add(row.id);
    }
    if(row.kind==='state'&&row.lifecycle==='active'&&row.requirement_refs.some(ref=>current.get(ref.key)?.id===ref.version_id&&keys.has(ref.key)))required.add(row.id);
  }
  for(const ref of task.record_refs){
    const row=rows?rows.get(ref.id):ctx.index.rows.find(r=>r.id===ref.id);
    if(!row||row.version!==ref.version||!['active','open','resolved','dismissed'].includes(row.lifecycle))
      gap('record_changed',`${ref.id}: checkpoint v${ref.version}, current ${row?`v${row.version} ${row.lifecycle}`:'missing'}; revalidate the association.`);
    if(row?.replaced_by)required.add(row.replaced_by);
  }
  for(const [category,review] of Object.entries(task.capture))if(review.status==='incomplete')gap('capture_incomplete',`${category}: ${review.reason}`,category!=='cr_statuses');
  return {required,gaps,gap,current};
}
