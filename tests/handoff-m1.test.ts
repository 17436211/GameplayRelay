import test from 'node:test';
import assert from 'node:assert/strict';
import {run} from '../src/cli.ts';
import {join} from 'node:path';
import {writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';
import {fixture,id,delta,cats,authorization,manage,source_ref,scope,shared,seed,capture} from './handoff-fixture.ts';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {bytes} from '../src/model.ts';
import {hash} from '../src/data.ts';
import {spawnSync} from 'node:child_process';

test('handoff CLI accepts global options on either side and a fileless preview is read-only',t=>{
 const {root,mem,db}=fixture(t),g=['--store',mem,'--project',id];
 const a=run([...g,'handoff','context']) as any;
 assert.ok(a.context_token.length<200);
 assert.equal((run(['handoff','context',...g]) as any).task.id,'lamp');
 const f=join(root,'req.json'),out=join(root,'out.json');writeFileSync(f,JSON.stringify(delta(a.context_token)));
 const before=readFileSync(db);
 const p=run([...g,'prepare','--input',f,'--preview-resume']) as any;
 assert.equal(p.memory_written,false);assert.equal(p.preview.status,'ready');assert.deepEqual(readFileSync(db),before);assert.ok(!existsSync(out));
 const made=run(['prepare','--preview-resume',...g,'--input',f,'--out',out]) as any;
 const receipt=run([...g,'append','--verify','--input',out]) as any;
 assert.equal(receipt.committed_revision,made.candidate_revision);assert.equal(receipt.verification.status,'passed');
 const task=(run(['resume',...g]) as any).task;
 assert.deepEqual(Object.keys(task.data.capture).sort(),[...cats].sort());
});
function token(s:Store,params={}){return (s.handoff(id,params) as any).context_token as string;}
function prepare(s:Store,x:object={}){return s.prepareHandoff(id,{...delta(token(s)),...x}).request!;}
function withDb<T>(file:string,fn:(db:DatabaseSync)=>T){
 const db=new DatabaseSync(file);try{return fn(db);}finally{db.close();}
}
const ref=(workspace_alias?:string)=>({path:'fold.txt',scope:'file',sha256:null,observed_at:null,...(workspace_alias?{workspace_alias}:{})});
const code=(name:string)=>(e:any)=>e.code===name;
test('stateless context binds project, store, selected task, revision, scope and expiry, never supplies authorization',t=>{
 const {s,mem,db}=fixture(t,2,0,true),other=fixture(t,2,0,true);
 const initial=readFileSync(db),key=token(s);
 assert.deepEqual(readdirSync(join(mem,'projects',id)).sort(),['CURRENT','binding.json','memory.db']);
 assert.throws(()=>other.s.prepareHandoff(id,delta(key)),code('STALE_CONTEXT'));
 assert.throws(()=>s.prepareHandoff(id,{...delta(key),scope}),code('STALE_CONTEXT'));
 assert.throws(()=>s.prepareHandoff(id,{...delta(key),authorization:{...authorization,action:'manage_project'}}),code('INVALID_AUTHORIZATION'));
 assert.throws(()=>s.prepareHandoff(id,{...delta(key),changes:[{type:'put_task',id:'other',patch:{goal:'No'}}]}),code('INVALID_TASK'));
 const tomorrow=t.mock.method(Date,'now',()=>new Date().getTime()+3600000);
 assert.throws(()=>s.prepareHandoff(id,delta(key)),code('CONTEXT_EXPIRED'));tomorrow.mock.restore();
 assert.deepEqual(readFileSync(db),initial);
 s.append(id,prepare(s));
 assert.throws(()=>s.prepareHandoff(id,delta(key)),code('STALE_CONTEXT'));
 const scoped=token(s,{scope});
 assert.throws(()=>s.prepareHandoff(id,{...delta(scoped),scope,changes:[{type:'set_cr_status',requirement_version_id:'rib-17',status_id:'implemented',reason:'TEST ONLY'}]}),code('INVALID_SCOPE'));
});
test('trusted evidence identity isolates equal relative paths and revocation, alias reuse and file changes',t=>{
 const {s,project,aux,mem,work}=fixture(t);
 const trust={operation:'trust_workspace',workspace_alias:'foil',workspace:aux};
 assert.throws(()=>project({...trust,workspace:work}),code('INVALID_WORKSPACE'));
 assert.throws(()=>project({...trust,workspace:mem}),code('INVALID_WORKSPACE'));
 const input={capture_code_baselines:true,changes:[{type:'put_task',patch:{code_refs:[ref(),ref('foil')]}}]};
 assert.throws(()=>prepare(s,input),code('UNTRUSTED_WORKSPACE'));
 project(trust);
 const req=prepare(s,input);
 assert.equal(req.events[0].type,'compatibility_guard');
 const task=req.events.find(e=>e.type==='put_task')!.task;
 assert.notEqual(task.code_refs[0].sha256,task.code_refs[1].sha256);
 assert.notEqual(task.code_refs[0].workspace_id,task.code_refs[1].workspace_id);
 writeFileSync(join(aux,'fold.txt'),'changed');
 assert.throws(()=>s.append(id,req),code('BASELINE_CHANGED'));
 writeFileSync(join(aux,'fold.txt'),'foil');
 s.appendVerified(id,req);
 assert.equal(s.snapshot(id).manifest!.minimum_cli_version,'1.0.0');
 assert.equal(s.resume(id,{}).status,'ready');
 assert.equal(s.layered(id).status,'ready');
 writeFileSync(join(aux,'fold.txt'),'new');
 assert.equal((s.prepareHandoff(id,delta(token(s))).report.preview as any).status,'needs_review');
 assert.equal(s.resume(id,{}).status,'needs_review');
 project({operation:'untrust_workspace',workspace_alias:'foil'});project(trust);
 assert.ok((s.resume(id,{}) as any).gaps.some((g:any)=>g.code==='code_origin_unknown'));
 assert.equal(s.layered(id).status,'needs_review');
 const old=process.env.RELAY_BASELINE_CLI;
 if(old){
   const r=spawnSync(process.execPath,[old,'resume','--store',mem,'--project',id],{encoding:'utf8'});
   assert.equal(r.status,1);assert.equal(JSON.parse(r.stdout).error.code,'CORRUPT_STORE');
   assert.match(JSON.parse(r.stdout).error.message,/Unsupported SQLite store format/);
 }
});
test('rebind rejects a new stale append but a committed replay checks the receipt first, even after expiry',t=>{
 const {s,project,aux}=fixture(t);
 const req=prepare(s);
 const done=s.appendVerified(id,req);
 const next=prepare(s,{changes:[{type:'put_task',patch:{goal:'new'}}]});
 project({operation:'rebind',workspace:aux});
 assert.throws(()=>s.append(id,next),code('STALE_BINDING'));
 const clock=t.mock.method(Date,'now',()=>new Date().getTime()+3600000);
 const replay=s.appendVerified(id,req);clock.mock.restore();
 assert.equal(replay.changed,false);assert.equal(replay.committed_revision,done.revision);
 assert.throws(()=>s.append(id,{...req,base_revision:null}),code('REQUEST_ID_REUSED'));
});
test('commit then failed readback, concurrent progress, and replay after compact never submit twice',t=>{
 const {s}=fixture(t),req=prepare(s),race=prepare(s,{changes:[{type:'put_task',patch:{goal:'race'}}]});
 s.beforeVerify=()=>{throw Error('TEST ONLY unavailable');};
 assert.throws(()=>s.appendVerified(id,req),(e:any)=>e.code==='COMMITTED_VERIFY_FAILED'&&e.details.commit_state==='committed');
 delete s.beforeVerify;
 assert.throws(()=>s.append(id,race),code('STALE_REVISION'));
 const r=s.appendVerified(id,req);assert.equal(r.changed,false);
 const later=s.appendVerified(id,prepare(s,{changes:[{type:'put_task',patch:{goal:'later'}}]}));
 const plan=s.planCompact(id,{no_vacuum:true});
 assert.equal(plan.actual_db_shrink_bytes,null);assert.ok(plan.logical_reclaimable_bytes>0);
 const c=s.compact(id,{no_vacuum:true,base_revision:plan.base_revision,plan_id:plan.plan_id,authorization:manage});
 assert.equal(c.vacuumed,false);
 const replay=s.appendVerified(id,req);
 assert.equal(replay.verification.mode,'reconstructed');assert.equal(replay.revision,later.revision);assert.equal(replay.committed_revision,r.committed_revision);
});
test('independent State, status evidence, source aliases, capture groups and exact noop semantics',t=>{
 const {s}=fixture(t);
 const status={type:'set_cr_status',requirement_version_id:'rib-0',status_id:'implemented',reason:'TEST ONLY'};
 const state={type:'record_state',state:{id:'second',requirement_id:'rib-0',fact:'Crease marked',observed_at:'2025-02-01T00:00:00Z',verification_status:'implemented_unverified',verification:[]}};
 const group=[{categories:['states','cr_statuses'],status:'changed',reason:'TEST ONLY changed'},{categories:cats.filter(k=>!['states','cr_statuses'].includes(k)),status:'unchanged',reason:'TEST ONLY reviewed'}];
 const info=s.prepareHandoff(id,{context_token:token(s),source_ref:{source_alias:'mark'},sources:[{alias:'mark',from:{id:'edge-probe',version:1,slot:'source_ref'}}],authorization,changes:[state,status],capture_groups:group});
 s.appendVerified(id,info.request);
 const rec=s.records(id,{ids:['edge-probe','second','lamp']});
 assert.equal(rec.items.length,3);assert.equal((rec.items[2].data.capture as any).states.status,'changed');
 const repeat=s.prepareHandoff(id,{...delta(token(s)),changes:[status]});
 assert.deepEqual(repeat.report.noops,[0]);if(repeat.request)s.append(id,repeat.request);
 const nothing=s.prepareHandoff(id,{...delta(token(s)),changes:[status]});
 assert.equal(nothing.request,null);
 const more=prepare(s,{changes:[{...status,remaining_work:'Inspect seam'}]});
 assert.ok(more.events.some(e=>e.type==='set_cr_status'));s.appendVerified(id,more);
 const newQuote=prepare(s,{changes:[{...status,remaining_work:'Inspect seam',source_ref:{...source_ref,quote:'TEST ONLY additional observation'}}]});
 assert.ok(newQuote.events.some(e=>e.type==='set_cr_status'));
 assert.throws(()=>prepare(s,{review:undefined,capture_groups:group.slice(1)}),code('CAPTURE_MISMATCH'));
});
test('layered recovery pages cover all records exactly, no extra acknowledgement, stale and mixed continuation fail',t=>{
 const {s,db}=fixture(t,64,64),initial=readFileSync(db);
 const opts={max_bytes:6000};let page:any=s.layered(id,opts);
 const ids:string[]=[];let count=0;
 const first=page.continuation;
 assert.throws(()=>s.layered(id,{...opts,continuation:first,requested_action:'edit'}),code('STALE_CURSOR'));
 while(true){
   assert.equal(page.budget.used_bytes,bytes(page));assert.ok(bytes(page)<=6000);
   assert.equal(Object.values(page.budget.by_section).reduce((a:any,b:any)=>a+b,0),bytes(page));
   ids.push(...page.page.map((x:any)=>x.id));count++;
   if(!page.continuation)break;
   assert.equal(page.status,'incomplete');assert.equal(page.ready_for_requested_action,false);assert.ok(count<100);
   page=s.layered(id,{...opts,continuation:page.continuation});
 }
 assert.equal(page.status,'ready');assert.equal(page.ready_for_requested_action,true);
 assert.equal(ids.length,67);assert.equal(new Set(ids).size,67);assert.deepEqual(readFileSync(db),initial);
 s.append(id,prepare(s));assert.throws(()=>s.layered(id,{...opts,continuation:first}),code('STALE_CURSOR'));
 assert.throws(()=>s.layered(id,{max_bytes:65537}),code('INVALID_BUDGET'));
});

test('daily collection is opt-in, budgeted and resumable. Replays survive long runs and manual no-vacuum',t=>{
 const {s,db,mem,root}=fixture(t);
 const configure=(state:string,extra={})=>s.maintenancePolicy(id,{state,authorization:manage,...extra});
 assert.throws(()=>s.maintenancePolicy(id,{state:'enabled',authorization}),code('INVALID_AUTHORIZATION'));
 assert.throws(()=>configure('enabled',{max_ms:0}),code('INVALID_DATA'));
 const first=prepare(s);s.append(id,first);
 configure('enabled',{threshold_revisions:2,max_revisions:8,max_blobs:32,max_ms:150,retain_recent:2});
 withDb(db,d=>d.prepare("INSERT INTO blobs VALUES(?,?)").run(hash('orphan'),JSON.stringify('orphan')));
 let total=0;
 const step=(i:number)=>s.appendVerified(id,prepare(s,{changes:[{type:'put_task',patch:{goal:'fold-'+i}}]})) as any;
 for(let i=0;i<108;i++){
    if(i===18)configure('paused');
    if(i===21)configure('enabled');
    const r=step(i);
    assert.equal(r.verification.status,'passed');
    if(i>=18&&i<21){assert.equal(r.maintenance,undefined);continue;}
    assert.notEqual(r.maintenance.status,'failed',JSON.stringify(r.maintenance));
    assert.ok(r.maintenance.units<=8&&r.maintenance.inspected<=32);
    total+=r.maintenance.pruned;
 }
 assert.ok(total>90);
 withDb(db,d=>{
   assert.equal(d.prepare('SELECT 1 FROM blobs WHERE checksum=?').get(hash('orphan')),undefined);
   assert.equal(d.prepare('SELECT count(*) n FROM revisions').get()!.n,110);
   assert.equal(d.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
 });
 assert.equal(s.appendVerified(id,first).verification.mode,'reconstructed');
 configure('revoked');assert.equal(step(110).maintenance,undefined);
 const before=s.snapshot(id).revision;
 configure('enabled');writeFileSync(join(mem,'projects',id,'maintenance-policy.json'),'broken');
 const done=step(111);
 assert.notEqual(done.revision,before);assert.equal(done.maintenance.status,'failed');assert.equal(done.verification.status,'passed');
 const g=['--store',mem,'--project',id];
 const plan=run([...g,'compact-plan','--no-vacuum']) as any;
 const path=join(root,'quick.json');
 writeFileSync(path,JSON.stringify({base_revision:plan.base_revision,plan_id:plan.plan_id,authorization:manage}));
 assert.equal((run(['compact','--input',path,...g,'--no-vacuum']) as any).vacuumed,false);
 assert.equal(s.resume(id,{}).status,'ready');
});
test('large Unicode record segments and late blocking questions both preserve readiness rules',t=>{
 const {s}=fixture(t,1,1);
 const body='灯🪔'.repeat(4500),k=s.records(id,{ids:['paper-0']}).items[0];
 const request=s.prepare(id,{base_revision:s.snapshot(id).revision,request_id:'big',authorization,changes:[
  {type:'put_knowledge',expected_version:1,knowledge:{...k.data,body},source_ref},
  {type:'record_question',question:{...scope,id:'late',requirement_key:null,requirement_version_id:null,text:'TEST ONLY inspect seam?',blocks_actions:['edit'],source_ref},source_ref},
  {type:'put_task',expected_version:1,task:{...s.records(id,{ids:['lamp']}).items[0].data,record_refs:[{id:k.id,version:2}],capture:capture(['knowledge','questions'])},source_ref}
 ]});
 s.append(id,request);
 let cursor:string|null=null,content='',last:any;
 do{
   last=s.layered(id,{max_bytes:4096,requested_action:'edit',...(cursor?{continuation:cursor}:{})});
   assert.ok(last.blocking_count>=1);assert.ok(bytes(last)<=4096);assert.equal(last.ready_for_requested_action,false);
   for(const part of last.page)if(part.id===k.id){assert.equal([...content].length,part.offset);content+=part.part;}
   cursor=last.continuation;
 }while(cursor);
 assert.equal(JSON.parse(content).data.body,body);assert.equal(last.status,'needs_review');
 assert.equal(s.layered(id,{requested_action:'analyze',max_bytes:65535}).status,'ready');
});


test('named changes expand in order, preserve evidence and reject an implicit claim of verification',t=>{
 const {s}=fixture(t,0,0,true);
 const observed_at='2025-03-04T00:00:00Z';
 const state={id:'observed',requirement_id:'rib-0',fact:'TEST ONLY pressed',observed_at,verification_status:'user_tested',
   verification:[{criterion_id:'flat',outcome:'passed',observed_at,source_ref}]};
 const change={authorization,source_ref:'same_message',review:'TEST ONLY reviewed',new_state:state};
 const create=(x:object={})=>s.prepareHandoff(id,{...change,...x,context_token:token(s)});
 const prepared=create({set_status:{requirement_version_id:'rib-0',status_id:'implemented',reason:'TEST ONLY pressed'},
   new_question:{id:'crease',requirement_version_id:'rib-1',text:'TEST ONLY smooth?',blocks_actions:[]},checkpoint:{next_action:'Measure'}});
 assert.deepEqual(prepared.request!.events.map(e=>e.type),['record_state','set_cr_status','record_question','put_task']);
 s.appendVerified(id,prepared.request);
 assert.deepEqual(create().report.noops,[0]);
 const next={...state,id:'observed-2',verification:[{...state.verification[0],source_ref:{...source_ref,anchor:'another'}}]};
 assert.throws(()=>create({new_state:{...next,verification_status:'implemented_unverified'}}),code('INVALID_VERIFICATION'));
 const extra=create({new_state:next}).request!;
 assert.equal(extra.events[0].type,'record_state');s.appendVerified(id,extra);
 assert.equal(s.records(id,{ids:[state.id,next.id]}).items.length,2);
 const cross={type:'record_state',replaces:state.id,state:{...next,id:'other-reading',requirement_id:'rib-1'}};
 assert.throws(()=>prepare(s,{changes:[cross]}),code('INVALID_REFERENCE'));
 const replacement=prepare(s,{changes:[{...cross,state:{...cross.state,requirement_id:'rib-0'}}]});
 s.appendVerified(id,replacement);
 assert.equal((s.records(id,{ids:['other-reading']}).items[0].data.verification as any)[0].source_ref.anchor,'another');
});
test('layered read is bounded per page, covers more than 100 bodies and rechecks expiry at the tail',t=>{
 const {s}=fixture(t,100,100);
 const time=Date.now();
 const change={type:'record_state',state:{id:'dries',fact:'TEST ONLY damp',observed_at:'2025-02-01T00:00:00Z',
   valid_until:new Date(time+60000).toISOString(),verification_status:'implemented_unverified',verification:[],requirement_id:'rib-0'}};
 const {request,report}=s.prepareHandoff(id,{...delta(token(s)),changes:[change],preview:{max_bytes:20000}});
 const preview=report.preview as any;
 assert.equal(preview.status,'incomplete');assert.ok(preview.full_required_bytes>65536);
 assert.ok(preview.largest_items.length);assert.ok(!('page' in preview)&&!('continuation' in preview));
 s.appendVerified(id,request);
 const forecast=s.layered(id,{max_bytes:20000,as_of:preview.as_of}) as any;
 assert.equal(forecast.revision,report.candidate_revision);assert.equal(forecast.budget.used_bytes,preview.first_page_bytes);
 const first=s.layered(id,{max_bytes:20000}) as any;
 assert.throws(()=>s.layered(id,{max_bytes:512}),code('BUDGET_TOO_SMALL'));
 for(const limit of [65535,65536]){
   const part=s.layered(id,{max_bytes:limit}) as any;
   assert.equal(part.budget.used_bytes,bytes(part));assert.ok(bytes(part)<=limit);
 }
 const cursor=first.continuation;
 assert.throws(()=>s.layered(id,{continuation:'9'+cursor}),code('STALE_CURSOR'));
 const openView=(Store.prototype as any).handoffView;
 const reads=t.mock.method(Store.prototype as any,'handoffView',function(this:Store,projectId:string){
   const v=openView.call(this,projectId);
   const read=v.read;
   v.read=(key:string)=>{if(key!=='lamp')bodyReads++;return read(key);};
   return v;
 }) as any;
 let bodyReads=0,part=first;
 const clock=t.mock.method(Date,'now',()=>time+120000);
 while(part.continuation){
   const before=bodyReads;
   part=s.layered(id,{max_bytes:20000,continuation:part.continuation});
   assert.ok(bodyReads-before<=part.page.length+1);
 }
 clock.mock.restore();reads.mock.restore();
 assert.equal(part.status,'needs_review');assert.equal(part.delivered_count,104);
 assert.ok(part.core.gaps.some((g:any)=>g.code==='evidence_expired'));
 assert.ok(bodyReads<=104+12);
});
test('old request and inherited code refs stay bound to their original evidence root',t=>{
 const {s,aux,project,work}=fixture(t);
 const trust={operation:'trust_workspace',workspace_alias:'linen',workspace:aux};
 project(trust);
 const oldTask=s.records(id,{ids:['lamp']}).items[0];
 const legacy=s.prepare(id,{request_id:'old-capture',base_revision:s.snapshot(id).revision,authorization,capture_code_baselines:true,
   changes:[{type:'put_task',expected_version:oldTask.version,task:{...oldTask.data,code_refs:[ref('linen')]},source_ref}]});
 project({operation:'untrust_workspace',workspace_alias:'linen'});project(trust);
 assert.throws(()=>s.append(id,legacy),code('STALE_BINDING'));
 const capture=prepare(s,{capture_code_baselines:true,changes:[{type:'put_task',patch:{code_refs:[ref('linen')]}}]});
 s.appendVerified(id,capture);
 const next=prepare(s,{capture_code_baselines:true});
 assert.deepEqual(next.events.find(e=>e.type==='put_task')!.task.code_refs,capture.events.find(e=>e.type==='put_task')!.task.code_refs);
 const pending=prepare(s,{capture_code_baselines:true,changes:[{type:'put_task',patch:{code_refs:[ref()]}}]});
 pending.handoff!.baselines=[];
 const file=join(work,'fold.txt');
 writeFileSync(file,'changed after preview');
 assert.throws(()=>s.append(id,pending),code('BASELINE_CHANGED'));
});

test('one atomic delta persists all seven changed categories and derived preconditions',t=>{
 const {s}=fixture(t);
 const data=seed(1).events;
 const requirement={...data.find(e=>e.type==='record_requirement').requirement,id:'rib-new'};
 const knowledge={...data.find(e=>e.type==='put_knowledge').knowledge,id:'new-shape'};
 const decision={...shared,id:'dry-first',summary:'TEST ONLY dry first',status:'accepted',rationale:'Prevent damp creases',alternatives:[]};
 const pointer={...scope,id:'mark',path:'fold.txt',symbol:'@file',requirement_ids:['rib-0'],source_ref};
 const changes=[
  {type:'record_requirement',requirement},
  {type:'record_state',state:{id:'paper-cut',fact:'TEST ONLY cut',observed_at:null,verification_status:'unknown',verification:[],requirement_id:'rib-0'}},
  {type:'put_scoped_decision',decision},
  {type:'record_question',question:{...scope,id:'need-twine',requirement_key:null,requirement_version_id:null,text:'TEST ONLY twine?',blocks_actions:[]}},
  {type:'put_knowledge',knowledge},
  {type:'record_code_pointer',pointer},
  {type:'set_cr_status',requirement_version_id:'rib-0',status_id:'implemented',reason:'TEST ONLY folded'}
 ];
 const q=prepare(s,{changes});
 const tampered=structuredClone(q);
 tampered.handoff!.preconditions.questions='invalid';
 assert.throws(()=>s.append(id,tampered),code('STALE_PRECONDITIONS'));
 const done=s.appendVerified(id,q);assert.equal(done.verification.status,'passed');
 const task=s.records(id,{ids:['lamp']}).items[0];
 for(const cat of cats)assert.equal((task.data.capture as any)[cat].status,'changed');
 const more=prepare(s,{changes:[{type:'put_knowledge',id:knowledge.id,patch:{evidence:{kind:'user_confirmed',observed_at:null,
   source_ref:{...source_ref,anchor:'other-reading'}}}}]});
 assert.equal(more.events[0].type,'put_knowledge');s.appendVerified(id,more);
 const finish=s.prepareHandoff(id,delta(token(s),{status:'completed'}));
 assert.equal((finish.report.preview as any).status,'no_task');
 s.appendVerified(id,finish.request);assert.equal(s.layered(id).status,'no_task');
});
test('same-path re-registration does not inherit historical baseline identity and expired new commits are refused',t=>{
 const {s,project}=fixture(t);
 const pending=prepare(s);
 const clock=t.mock.method(Date,'now',()=>new Date().getTime()+3600000);
 assert.throws(()=>s.appendVerified(id,pending),code('CONTEXT_EXPIRED'));clock.mock.restore();
 const first=prepare(s,{changes:[{type:'put_task',patch:{code_refs:[ref()]}}],capture_code_baselines:true});
 s.append(id,first);
 project({operation:'unregister'});project({operation:'reregister'});
 assert.equal(s.layered(id).status,'needs_review');
 assert.ok((s.resume(id,{}) as any).gaps.some((g:any)=>g.code==='code_origin_unknown'));
 assert.equal(s.appendVerified(id,first).changed,false);
});
test('maintenance soft time budget finishes one unit without losing the commit, and malformed policy can be revoked',t=>{
 const {s,mem,db}=fixture(t);
 s.maintenancePolicy(id,{state:'enabled',authorization:manage,max_ms:1,threshold_revisions:1,retain_recent:1});
 const request=prepare(s);
 let counter=0;
 const clock=t.mock.method(performance,'now',()=>++counter*2);
 const outcome=s.appendVerified(id,request) as any;
 clock.mock.restore();
 assert.equal(outcome.maintenance.status,'budget_exhausted');
 assert.equal(outcome.maintenance.units,1);assert.equal(outcome.verification.status,'passed');
 withDb(db,d=>assert.equal(d.prepare("SELECT count(*) n FROM revisions WHERE manifest_checksum=''").get()!.n,1));
 writeFileSync(join(mem,'projects',id,'maintenance-policy.json'),'TEST ONLY invalid');
 assert.equal((s.maintenancePolicy(id,{state:'revoked',authorization:manage}).policy as {state:string}).state,'revoked');
});

test('verified append recovers from a lost SQLite commit response with exactly one effect',t=>{
 const {s,db}=fixture(t);
 const request=prepare(s);
 const original=DatabaseSync.prototype.exec;
 let injected=false;
 const intercept=t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
   const writing=sql==='COMMIT;'&&this.isTransaction&&!injected&&
     !!this.prepare('SELECT 1 FROM audit_log WHERE request_id=?').get(request.request_id);
   original.call(this,sql);
   if(writing){injected=true;throw Error('TEST ONLY lost response');}
 });
 assert.throws(()=>s.appendVerified(id,request),(e:any)=>e.code==='COMMIT_UNKNOWN'&&e.details.retry==='same_request_only');
 intercept.mock.restore();
 const replay=s.appendVerified(id,request);
 assert.equal(replay.changed,false);assert.equal(replay.verification.status,'passed');
 withDb(db,d=>assert.equal(d.prepare('SELECT count(*) n FROM audit_log WHERE request_id=?').get(request.request_id)!.n,1));
});
test('failed VACUUM reports the committed logical phase and keeps every receipt usable',t=>{
 const {s}=fixture(t);
 const request=prepare(s);
 s.appendVerified(id,request);
 s.append(id,prepare(s,{changes:[{type:'put_task',patch:{goal:'TEST ONLY new crease'}}]}));
 const plan=s.planCompact(id);
 const original=DatabaseSync.prototype.exec;
 const intercept=t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
   if(sql==='VACUUM;')throw Error('TEST ONLY busy');
   return original.call(this,sql);
 });
 assert.throws(()=>s.compact(id,{plan_id:plan.plan_id,base_revision:plan.base_revision,authorization:manage}),
   (e:any)=>e.code==='VACUUM_FAILED'&&e.details.commit_state==='committed');
 intercept.mock.restore();
 assert.equal(s.appendVerified(id,request).verification.mode,'reconstructed');
 const after=s.planCompact(id);
 assert.equal(after.prunable_projection_revisions,0);
 assert.equal(after.base_revision,plan.base_revision);
});
test('recovery rechecks an auxiliary file changed while the host was reading later pages',t=>{
 const {s,aux,project}=fixture(t,12,12);
 project({operation:'trust_workspace',workspace_alias:'foil',workspace:aux});
 const request=prepare(s,{capture_code_baselines:true,changes:[{type:'put_task',patch:{code_refs:[ref('foil')]}}]});
 s.appendVerified(id,request);
 const opts={max_bytes:5000};
 let page:any=s.layered(id,opts);
 assert.equal(page.status,'incomplete');
 writeFileSync(join(aux,'fold.txt'),'TEST ONLY new sheet');
 while(page.continuation)page=s.layered(id,{...opts,continuation:page.continuation});
 assert.equal(page.ready_for_requested_action,false);
 assert.ok(page.core.gaps.some((g:any)=>g.code==='code_changed'));
});
