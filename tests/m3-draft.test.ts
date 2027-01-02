// TEST ONLY. Independent lantern fixture. No host sessions or external Memory.
import assert from 'node:assert/strict';
import {existsSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {run} from '../src/cli.ts';
import {cliError} from '../src/cli-errors.ts';
import {RelayError} from '../src/model.ts';
import {authorization,cats,fixture,id,scope,source_ref} from './handoff-fixture.ts';

const earlier={...source_ref,anchor:'turn-1',quote:'TEST ONLY 折边已标记，未测试。'};
const now={...source_ref,anchor:'turn-3',quote:'TEST ONLY 请记录已确认的标记和下一步测量，暂不撤回任何记录。'};
const mark={id:'mark',change:{type:'record_state',source_ref:earlier,state:{
  id:'draft-mark',requirement_id:'rib-0',fact:'TEST ONLY 折边已标记，未测试',
  observed_at:'2025-02-02T10:00:00Z',verification_status:'implemented_unverified',verification:[]}}};
const checkpoint={id:'next',change:{type:'put_task',patch:{next_action:'TEST ONLY 测量折边'}}};
const retire={id:'unconfirmed',change:{type:'retire_memory',record_id:'paper-0',expected_version:1,reason:'TEST ONLY'}};
const current={...authorization,source_ref:now};
const read=(file:string)=>JSON.parse(readFileSync(file,'utf8'));
function rejected(args:string[]){
  try{run(args);}catch(e){assert.ok(e instanceof RelayError,String(e));return cliError(e).error;}
  assert.fail('Expected a structured rejection');
}
function setup(t:TestContext){
  const f=fixture(t,1,1,true);
  const g=['--store',f.mem,'--project',id],input=join(f.root,'review.json'),out=join(f.root,'delta.json');
  const start=(...args:string[])=>run(['draft',...g,...args]) as any;
  const blank=start().draft;
  const batch={...blank,source_ref:now,authorization:current,review:'TEST ONLY seven categories reviewed',
    candidates:[checkpoint],approved_ids:['next']};
  function review(value:unknown){
    writeFileSync(input,JSON.stringify(value));
    return [...g,'draft','--input',input];
  }
  function refuse(value:unknown){
    const error=rejected([...review(value),'--out',out]);
    assert.ok(!existsSync(out));
    return error;
  }
  return {...f,g,start,blank,batch,input,out,review,refuse};
}

test('TEST ONLY draft schema and empty skeleton confer no authority, write only an explicitly requested external file',t=>{
  const {mem,db,rev,root}=fixture(t);
  const before=readFileSync(db),files=readdirSync(root);
  const missing=join(root,'missing');
  const schema=run(['schema','draft']) as any;
  assert.equal(schema.command,'draft');
  assert.deepEqual(schema.limits,{max_candidates:100,max_additions:99});
  assert.equal(schema.memory_written,false);
  assert.ok(Buffer.byteLength(JSON.stringify(schema))<1024);
  assert.ok(!('authorization' in schema.template));
  assert.deepEqual(schema.template.approved_ids,[]);
  assert.ok(!schema.actions.includes('retire_memory'));
  assert.ok((run(['--version']) as any).capabilities.includes('draft'));
  assert.deepEqual(run(['--store',missing,'--project',id,'schema','draft']),schema);
  assert.ok(!existsSync(missing));
  const flags=['--store',mem,'--project',id];
  const args=['draft','--task-id','lamp','--feature','shade','--module','fold','--requested-action','edit'];
  const result=run([...flags,...args]) as any;
  assert.equal(result.status,'draft');
  assert.equal(result.memory_written,false);
  assert.equal(result.execution_authority,false);
  assert.equal(result.file,null);
  assert.deepEqual(readdirSync(root),files);
  const file=join(root,'lantern.json');
  const saved=run([...args,...flags,'--out',file]) as any;
  assert.equal(saved.file,realpathSync.native(file));
  for(const d of [result.draft,read(file)]){
    assert.equal(d.draft_version,'1');
    assert.equal(d.project_id,id);
    assert.equal(d.base_revision,rev);
    assert.equal(d.task_id,'lamp');
    assert.equal(d.requested_action,'edit');
    assert.deepEqual(d.scope,scope);
    assert.ok(typeof d.context_token==='string'&&d.context_token);
    assert.equal(d.source_ref,null);
    assert.equal(d.review,null);
    assert.deepEqual(d.candidates,[]);
    assert.deepEqual(d.approved_ids,[]);
    assert.ok(!('authorization' in d));
  }
  rejected(['append',...flags,'--verify','--input',file]);
  rejected(['prepare',...flags,'--preview-resume','--input',file]);
  rejected(['draft',...flags,'--module','fold']);
  rejected(['draft',...flags,'--task-id','missing']);
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY empty selection keeps proposals pending, mixed selectors and missing approval cannot export a delta',t=>{
  const {db,blank,review,refuse,batch}=setup(t),before=readFileSync(db);
  const pending={...blank,candidates:[mark,retire]};
  const args=review(pending);
  const result=run(args) as any;
  assert.equal(result.status,'needs_review');
  assert.deepEqual(result.pending_ids,['mark']);
  assert.deepEqual(result.manual_only_ids,['unconfirmed']);
  assert.equal(result.memory_written,false);
  assert.equal(result.execution_authority,false);
  assert.equal(result.file,null);
  for(const flags of [['--task-id','lamp'],['--requested-action','edit'],['--feature','shade'],['--module','fold']])
    assert.equal(rejected([...args,...flags]).code,'invalid_arguments');
  refuse(pending);
  refuse({...batch,approved_ids:[]});
  refuse({...batch,review:null});
  refuse({...batch,source_ref:{...now,quote:' '}});
  const missing={...batch,authorization:undefined};
  assert.equal(rejected(review(missing)).code,'INVALID_AUTHORIZATION');
  assert.equal(refuse(missing).retry_policy,'stop');
  for(const bad of [{action:'manage_project'},{project_id:'other'},{source_ref:{...now,quote:null}},{user_text:'TEST ONLY altered quote'}]){
    assert.equal(refuse({...batch,authorization:{...current,...bad}}).retry_policy,'stop');
  }
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY draft cannot refresh a token or silently change project, revision, action, scope, task or binding',t=>{
  const {db,batch,refuse,project,aux}=setup(t),before=readFileSync(db);
  const other=setup(t);
  for(const change of [{project_id:'other'},{base_revision:'0'.repeat(64)},{task_id:'other'},
    {requested_action:'edit'},{scope},{context_token:null},{context_token:other.blank.context_token}])
    refuse({...batch,...change});
  const clock=t.mock.method(Date,'now',()=>new Date().getTime()+3600000);
  try{assert.equal(refuse(batch).code,'CONTEXT_EXPIRED');}finally{clock.mock.restore();}
  assert.deepEqual(readFileSync(db),before);
  project({operation:'rebind',workspace:aux});
  refuse(batch);
});

test('TEST ONLY draft rejects incomplete, unknown, duplicate and cyclic selections, even alongside valid changes',t=>{
  const {db,batch,refuse}=setup(t),before=readFileSync(db);
  const afterMark={...checkpoint,depends_on:['mark']};
  const candidates=[mark,afterMark],approved_ids=['mark','next'];
  for(const invalid of [
    {candidates,approved_ids:['next']},
    {candidates:[afterMark],approved_ids:['next']},
    {candidates,approved_ids:[...approved_ids,'missing']},
    {candidates,approved_ids:[...approved_ids,'mark']},
    {candidates:[...candidates,mark],approved_ids},
    {candidates:[{...mark,depends_on:['next']},afterMark],approved_ids},
    {candidates:[mark,{...checkpoint,depends_on:['next']}],approved_ids},
    {candidates:[{...mark,depends_on:['next']},checkpoint],approved_ids}
  ])refuse({...batch,...invalid});
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY case variants of existing IDs require manual review before selection',t=>{
  const {db,blank,batch,review,refuse}=setup(t),before=readFileSync(db);
  const collisions=[
    {id:'state',change:{type:'record_state',state:{...mark.change.state,id:'Edge-Probe'}}},
    {id:'question',change:{type:'record_question',question:{id:'LAMP'}}},
    {id:'note',change:{type:'put_knowledge',knowledge:{id:'PAPER-0'}}},
    {id:'decision',change:{type:'put_scoped_decision',decision:{id:'Rib-0'}}}
  ];
  const candidates=[...collisions,mark];
  const report=run(review({...blank,candidates})) as any;
  assert.equal(report.status,'needs_review');
  assert.deepEqual(report.manual_only_ids,collisions.map(c=>c.id));
  assert.deepEqual(report.pending_ids,['mark']);
  for(const c of collisions)assert.equal(refuse({...batch,candidates,approved_ids:[c.id]}).code,'MANUAL_REVIEW_REQUIRED');
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY a 100-candidate draft reserves the final export slot for the task checkpoint',t=>{
  const {db,blank,batch,review,refuse,root,g}=setup(t),before=readFileSync(db);
  const candidates=Array.from({length:100},(_,i)=>({id:'test-'+i,change:{...mark.change,
    state:{...mark.change.state,id:'test-state-'+i}}}));
  const ids=candidates.map(c=>c.id);
  assert.deepEqual((run(review({...blank,candidates})) as any).pending_ids,ids);
  const error=refuse({...batch,candidates,approved_ids:ids});
  assert.equal(error.code,'INVALID_DATA');
  assert.equal(error.field,'approved_ids');
  assert.match(error.message,/99/);
  assert.match(error.next_step,/batch/i);
  assert.equal(refuse({...blank,candidates:[...candidates,checkpoint]}).field,'candidates');
  for(const explicit of [false,true]){
    const selected=explicit?[...candidates.slice(0,99),checkpoint]:candidates;
    const approved_ids=explicit?[...ids.slice(0,99),checkpoint.id]:ids.slice(0,99);
    const out=join(root,'delta-'+explicit+'.json'),request=join(root,'request-'+explicit+'.json');
    const report=run([...review({...batch,candidates:selected,approved_ids}),'--out',out]) as any;
    assert.deepEqual(report.pending_ids,explicit?[]:[ids[99]]);
    assert.equal(read(out).changes.length,approved_ids.length);
    run(['prepare',...g,'--input',out,'--preview-resume','--out',request]);
    const events=read(request).events;
    assert.equal(events.length,100);
    assert.equal(events.at(-1).type,'put_task');
    assert.equal(events.filter((e:{type:string})=>e.type==='record_state').length,99);
  }
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY reviewed records must exist in the original scope at the pinned version',t=>{
  const {db,batch,start,review,refuse}=setup(t),before=readFileSync(db);
  const scoped=start('--feature','shade','--module','fold').draft;
  const example=(ref:object)=>({...batch,scope:scoped.scope,context_token:scoped.context_token,
    candidates:[{...checkpoint,read_refs:[ref]}]});
  const result=run(review(example({id:'paper-0',version:1}))) as any;
  assert.equal(result.status,'ready_for_preview');
  assert.equal(result.checked_records,1);
  for(const bad of [{id:'missing',version:1},{id:'paper-0',version:2},{id:'rib-17',version:1}])
    refuse(example(bad));
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY draft keeps the original source, requires nested quotes and leaves action readiness to preview',t=>{
  const {db,batch,start,review,refuse,g,out}=setup(t),before=readFileSync(db);
  const bad=[{source_ref:now},{source_ref:{...earlier,quote:' '}},
    {verification:[{criterion_id:'flat',outcome:'failed',observed_at:null,source_ref:{...earlier,quote:''}}]}];
  for(const extra of bad){
    const change={...mark.change,state:{...mark.change.state,...extra}};
    const error=refuse({...batch,candidates:[{...mark,change}],approved_ids:['mark']});
    assert.match(String(error.field),/^candidates\[0\]\.change\.state\..*source_ref/);
  }
  const edit=start('--requested-action','edit').draft;
  const question={id:'ask',change:{type:'record_question',question:{...scope,id:'pending-fold',
    requirement_key:'rib-0',requirement_version_id:'rib-0',text:'TEST ONLY Which side?',blocks_actions:['edit']}}};
  const args=review({...batch,requested_action:'edit',context_token:edit.context_token,
    candidates:[checkpoint,question],approved_ids:['next','ask']});
  const report=run([...args,'--out',out]) as any;
  assert.deepEqual(report.approved_ids,['ask','next']);
  assert.equal(report.execution_authority,false);
  const result=run(['prepare',...g,'--input',out,'--preview-resume']) as any;
  assert.equal(result.preview.requested_action,'edit');
  assert.equal(result.preview.ready_for_requested_action,false);
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY invalid evidence points to the original candidate after dependency ordering',t=>{
  const {db,batch,refuse}=setup(t),before=readFileSync(db);
  const bad={...mark,change:{...mark.change,state:{...mark.change.state,verification_status:'user_tested',
    verification:[{criterion_id:'flat',observed_at:mark.change.state.observed_at,source_ref:earlier,outcome:'invalid'}]}}};
  const error=refuse({...batch,candidates:[{...checkpoint,depends_on:['mark']},retire,bad],approved_ids:['next','mark']});
  assert.equal(error.field,'candidates[2].change.state.verification[0].outcome');
  assert.deepEqual(error.allowed,['passed','failed','not_run','blocked']);
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY manual-only actions, replacement and task reference erasure cannot ride along in a reviewed batch',t=>{
  const {s,db,batch,blank,review,refuse}=setup(t),before=readFileSync(db);
  const knowledge=s.records(id,{ids:['paper-0']}).items[0].data;
  const overwrite={type:'put_knowledge',knowledge:{...knowledge,body:'TEST ONLY inferred overwrite'}};
  const erase={type:'put_task',patch:{record_refs:[]}};
  const manual=run(review({...blank,candidates:[{id:'overwrite',change:overwrite},{id:'erase',change:erase}]})) as any;
  assert.deepEqual(manual.manual_only_ids,['overwrite','erase']);
  assert.deepEqual(manual.pending_ids,[]);
  for(const change of [retire.change,{type:'replace_requirement',replaces:'rib-0'},
    {...mark.change,replaces:'edge-probe'},
    {type:'put_scoped_decision',supersedes:'old',decision:{id:'proposed'}},
    {type:'put_knowledge',expected_version:1,knowledge:{...knowledge,body:'TEST ONLY overwrite'}},
    overwrite,
    {type:'put_knowledge',id:'paper-0',patch:{body:'TEST ONLY patched'}},
    erase,{type:'put_task',patch:{requirement_refs:[]}}])
    refuse({...batch,candidates:[mark,{id:'unsafe',change}],approved_ids:['mark','unsafe']});
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY additions require new IDs and never pull pending proposals into the delta',t=>{
  const {g,db,batch,review,out}=setup(t),before=readFileSync(db);
  const approved={...source_ref,anchor:'turn-4',quote:'TEST ONLY 请新建纸张约束、折叠决定与待确认问题。'};
  const shared={scopes:[scope],code_refs:[],requirement_refs:[],source_ref:approved};
  const knowledge={id:'new-rule',change:{type:'put_knowledge',knowledge:{...shared,id:'dry',
    summary:'TEST ONLY dry paper',body:'TEST ONLY Keep folds dry.',kind:'constraint',aliases:[],applies_when:[],not_for:[],
    evidence:{kind:'user_confirmed',source_ref:approved,observed_at:null}}}};
  const decision={id:'new-choice',change:{type:'put_scoped_decision',decision:{...shared,id:'flat',
    summary:'TEST ONLY press flat',status:'accepted',rationale:'TEST ONLY avoid creasing',alternatives:[]}}};
  const question={id:'new-question',change:{type:'record_question',question:{...scope,id:'dry-time',
    requirement_key:'rib-0',requirement_version_id:'rib-0',text:'TEST ONLY How long?',blocks_actions:[]}}};
  const args=review({...batch,source_ref:approved,authorization:{...authorization,source_ref:approved},
    candidates:[knowledge,mark,decision,question],approved_ids:['new-rule','new-choice','new-question']});
  const result=run([...args,'--out',out]) as any;
  assert.deepEqual(result.pending_ids,['mark']);
  const delta=read(out);
  assert.deepEqual(delta.changes.map((c:any)=>c.type),['put_knowledge','put_scoped_decision','record_question']);
  for(const c of delta.changes.slice(0,2))assert.equal(c.expected_version,null);
  const preview=run(['prepare',...g,'--preview-resume','--input',out]) as any;
  assert.deepEqual(preview.effects,['put_knowledge','put_scoped_decision','record_question','put_task']);
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY draft exports only approved facts for real preview, original verified append and idempotent retry',t=>{
  const {s,db,root,g,review,batch,out,input,start}=setup(t);
  const before=readFileSync(db),prepared=join(root,'prepared.json');
  const edit=start('--requested-action','edit').draft;
  const selected={...batch,context_token:edit.context_token,requested_action:'edit',
    candidates:[{...checkpoint,depends_on:['mark']},retire,mark],approved_ids:['next','mark']};
  const args=review(selected),original=readFileSync(input);
  const result=run(args) as any;
  assert.equal(result.status,'ready_for_preview');
  assert.deepEqual(result.approved_ids,['mark','next']);
  assert.deepEqual(result.pending_ids,[]);
  assert.deepEqual(result.manual_only_ids,['unconfirmed']);
  assert.equal(result.file,null);
  assert.ok(!existsSync(out));
  const exported=run([...args,'--out',out]) as any;
  assert.equal(exported.status,'ready_for_preview');
  assert.equal(exported.memory_written,false);
  assert.equal(exported.execution_authority,false);
  assert.equal(exported.file,realpathSync.native(out));
  assert.deepEqual(readFileSync(input),original);
  const delta=read(out);
  assert.equal(delta.context_token,edit.context_token);
  assert.equal(delta.require_preview,true);
  assert.deepEqual(delta.changes.map((c:any)=>c.type),['record_state','put_task']);
  assert.deepEqual(delta.authorization.source_ref,now);
  assert.deepEqual(delta.changes[0].source_ref,earlier);
  for(const key of ['request_id','events','approved_ids','candidates','draft_version'])
    assert.ok(!Object.hasOwn(delta,key));
  for(const file of [input,out])rejected(['append',...g,'--verify','--input',file]);
  assert.equal(rejected(['prepare',...g,'--input',out,'--out',prepared]).code,'PREVIEW_REQUIRED');
  const altered=join(root,'altered.json');
  writeFileSync(altered,JSON.stringify({...delta,preview:{requested_action:'analyze'}}));
  assert.equal(rejected(['prepare',...g,'--preview-resume','--input',altered,'--out',prepared]).code,'INVALID_ACTION');
  assert.ok(!existsSync(prepared));
  const preview=run(['prepare',...g,'--preview-resume','--input',out,'--out',prepared]) as any;
  assert.equal(preview.status,'prepared');
  assert.equal(preview.preview.requested_action,'edit');
  assert.equal(preview.preview.ready_for_requested_action,true);
  assert.deepEqual(readFileSync(db),before);
  const append=['append',...g,'--verify','--input',prepared];
  const receipt=run(append) as any;
  assert.equal(receipt.replayed,false);
  assert.equal(receipt.request_id,preview.request_id);
  assert.equal(receipt.committed_revision,preview.candidate_revision);
  assert.equal(receipt.verification.status,'passed');
  const after=readFileSync(db);
  const replay=run(append) as any;
  assert.equal(replay.replayed,true);
  assert.equal(replay.committed_revision,receipt.committed_revision);
  const [task,prior,state,paper]=s.records(id,{ids:['lamp','edge-probe','draft-mark','paper-0']}).items;
  assert.equal(task.data.next_action,checkpoint.change.patch.next_action);
  assert.deepEqual(task.data.record_refs,[{id:'paper-0',version:1}]);
  assert.deepEqual(Object.keys(task.data.capture as object).sort(),[...cats].sort());
  assert.equal((task.data.capture as any).states.status,'changed');
  assert.equal(prior.lifecycle,'active');
  assert.equal(paper.lifecycle,'active');
  assert.equal(state.data.verification_status,'implemented_unverified');
  assert.deepEqual(state.data.verification,[]);
  assert.deepEqual(state.source_ref,earlier);
  assert.deepEqual(readFileSync(db),after);
  // A later export from the original draft must review the new revision.
  rejected(review(selected));
});

test('TEST ONLY draft maps duplicate, stale and broken State references back through reordered approvals',t=>{
  const {db,batch,review,refuse}=setup(t),before=readFileSync(db);
  const old='2024-12-20T00:00:00Z'; // Before rib-0 took effect.
  const proof={criterion_id:'flat',source_ref:earlier,observed_at:mark.change.state.observed_at,outcome:'failed'};
  function selection(patch:object){
    const state={...mark.change.state,id:'draft-next',...patch};
    const revise={id:'revise',depends_on:['mark'],change:{...mark.change,state}};
    return {...batch,candidates:[{...checkpoint,depends_on:['revise']},retire,revise,mark],
      approved_ids:['next','revise','mark']};
  }
  // Candidate 2 becomes change 1. Candidate 1 is never selected.
  const ready=run(review(selection({conflicts_with:['draft-mark']}))) as any;
  assert.deepEqual(ready.approved_ids,['mark','revise','next']);
  assert.deepEqual(ready.manual_only_ids,['unconfirmed']);
  for(const [patch,code,path] of [
    [{id:'draft-mark'},'DUPLICATE_ID','id'],
    [{id:'DRAFT-MARK'},'DUPLICATE_ID','id'],
    [{observed_at:old},'STALE_VERIFICATION','observed_at'],
    [{verification:[{...proof,observed_at:old}]},'STALE_VERIFICATION','verification[0].observed_at'],
    [{verification:[{...proof,criterion_id:'missing'}]},'INVALID_REFERENCE','verification[0].criterion_id'],
    [{requirement_id:null,...scope,verification:[proof]},'INVALID_REFERENCE','requirement_id'],
    [{module_id:'paint'},'INVALID_REFERENCE','requirement_id'],
    [{conflicts_with:['draft-mark','missing']},'INVALID_REFERENCE','conflicts_with[1]']
  ] as const){
    const error=refuse(selection(patch));
    assert.equal(error.code,code);
    assert.equal(error.field,'candidates[2].change.state.'+path);
    assert.doesNotMatch(error.message,/\b(?:events|changes)\[\d+\]/);
  }
  assert.deepEqual(readFileSync(db),before);
});
