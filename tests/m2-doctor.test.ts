// TEST ONLY. Disposable lantern fixtures and synthetic diagnostics.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {run} from '../src/cli.ts';
import {hash} from '../src/data.ts';
import type {Store} from '../src/store.ts';
import {authorization,delta,fixture,id,manage,scope,seed,source_ref} from './handoff-fixture.ts';

function update(s:Store,patch:object,capture_code_baselines=false){
  const ctx=s.handoff(id);
  assert.ok('context_token' in ctx);
  const request=s.prepareHandoff(id,{...delta(ctx.context_token!,patch),capture_code_baselines}).request!;
  const receipt=s.appendVerified(id,request);
  return {request,receipt};
}
function dbAction<T>(path:string,fn:(d:DatabaseSync)=>T){
  const d=new DatabaseSync(path);
  try{return fn(d);}finally{d.close();}
}
const flags=(mem:string)=>['--store',mem,'--project',id];
const json=(file:string,data:unknown)=>{writeFileSync(file,JSON.stringify(data));return file;};
const approval=(s:Store)=>{
  const {plan_id,base_revision}=s.maintain(id);
  return {plan_id,base_revision,authorization:manage};
};

test('doctor and maintain plans are deterministic, read only and strict about CLI and JSON input',t=>{
  const {s,mem,rev,db,root}=fixture(t,2,2);
  const before=readFileSync(db),result=s.doctor(id);
  assert.deepEqual(run(['doctor',...flags(mem)]),result);
  assert.equal(result.status,'ok');
  assert.equal(result.total,0);
  assert.equal(result.revision,rev);
  assert.equal(result.execution_authority,false);
  assert.equal(result.space!.db_bytes,before.length);
  assert.ok(result.space!.stream_bytes>0);
  const plan=s.maintain(id);
  assert.deepEqual(run([...flags(mem),'maintain']),plan);
  assert.ok('memory_written' in plan);
  assert.equal(plan.policy_state,'unset');
  assert.equal(plan.memory_written,false);
  assert.equal(plan.status,'planned');
  assert.equal(plan.authorization_required,true);
  assert.deepEqual(plan.space,result.space);
  const input=json(join(root,'space.json'),{checks:['space']});
  assert.deepEqual(run([...flags(mem),'doctor','--input',input]),s.doctor(id,{checks:['space']}));
  assert.throws(()=>run(['doctor',...flags(mem),'--input',input,'--max-bytes','4096']),{code:'invalid_arguments'});
  assert.throws(()=>run(['doctor',...flags(mem),'--run']),{code:'invalid_arguments'});
  assert.throws(()=>run(['maintain',...flags(mem),'--input',input]),{code:'invalid_arguments'});
  for(const checks of [[],['bad'],['overlap','overlap'],'baselines'])
    assert.throws(()=>s.doctor(id,{checks}),{code:'INVALID_DATA'});
  assert.throws(()=>s.doctor(id,{fix:true}),{code:'INVALID_DATA'});
  assert.throws(()=>s.doctor(id,{max_bytes:65537}),{code:'INVALID_BUDGET'});
  assert.throws(()=>s.doctor(id,{max_bytes:512}),{code:'BUDGET_TOO_SMALL'});
  assert.deepEqual(readFileSync(db),before);
});

test('doctor separates workspace identities and invalidates a cursor when a file changes without a commit',t=>{
  const {s,work,aux,project}=fixture(t,0,0,true);
  project({operation:'trust_workspace',workspace_alias:'foil',workspace:aux});
  const ref={path:'fold.txt',scope:'file',sha256:null,observed_at:null};
  update(s,{code_refs:[ref,{...ref,workspace_alias:'foil'}]},true);
  const check=()=>s.doctor(id,{checks:['baselines']});
  assert.equal(check().status,'ok');
  const p=join(aux,'fold.txt');
  writeFileSync(p,'TEST ONLY new crease');
  const findings=check();
  assert.equal(findings.total,1);
  assert.equal(findings.items[0].code,'code_changed');
  assert.equal(findings.items[0].workspace_alias,'foil');
  assert.equal(findings.items[0].record_id,'lamp');
  const split={checks:['baselines','overlap'],max_bytes:768};
  const cursor=s.doctor(id,split).next_cursor;
  assert.ok(cursor);
  writeFileSync(p,'TEST ONLY second crease');
  assert.throws(()=>s.doctor(id,{...split,cursor}),{code:'INVALID_CURSOR'});
  unlinkSync(p);
  assert.equal(check().items[0].code,'code_unavailable');
  project({operation:'untrust_workspace',workspace_alias:'foil'});
  assert.equal(check().items[0].code,'code_origin_unknown');
  assert.equal(readFileSync(join(work,'fold.txt'),'utf8'),'paper');
  assert.equal(s.snapshot(id).revision,findings.revision);
});

test('doctor pages changed and retired record refs and candidate overlaps without altering tasks or deciding a winner',t=>{
  const {s,rev,mem}=fixture(t,25,25,true);
  const knowledge=seed(1).events.find(e=>e.type==='put_knowledge').knowledge;
  const changes=Array.from({length:24},(_,i)=>({type:'put_knowledge',source_ref,expected_version:1,
    knowledge:{...knowledge,id:'paper-'+i,summary:i%2?'Ｓheet':'sheet'}}));
  s.append(id,s.prepare(id,{base_revision:rev,authorization,request_id:'paper-issues',changes:[...changes,
    {type:'retire_memory',source_ref,record_id:'paper-24',expected_version:1,reason:'TEST ONLY retired fold'}]}));
  const budget=2048;
  const first=s.doctor(id,{max_bytes:budget});
  assert.equal(first.status,'needs_review');
  assert.equal(first.counts.references,50); // both open tasks link to all 25 original versions
  assert.ok(first.next_cursor);
  assert.deepEqual(first,run([...flags(mem),'doctor','--max-bytes',String(budget)]));
  assert.throws(()=>s.doctor(id,{checks:['overlap'],cursor:first.next_cursor}),{code:'INVALID_CURSOR'});
  const items=[...first.items];
  let page=first;
  assert.ok(Buffer.byteLength(JSON.stringify(page))<=budget);
  while(page.next_cursor){
    page=run(['doctor',...flags(mem),'--max-bytes',String(budget),'--cursor',page.next_cursor]) as typeof first;
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=budget);
    assert.ok(page.items.length&&page.items.length<=20);
    items.push(...page.items);
    assert.ok(items.length<=first.total);
  }
  assert.equal(items.length,first.total);
  for(const task of ['lamp','other'])
    assert.equal(items.filter(i=>i.code==='record_changed'&&i.record_id===task&&i.current_version===2).length,25);
  assert.ok(items.some(i=>i.lifecycle==='retired'&&i.target_id==='paper-24'));
  const overlaps=items.filter(i=>i.code==='candidate_overlap');
  assert.equal(overlaps.filter(i=>i.kind==='knowledge'&&i.label==='sheet').length,23);
  assert.ok(overlaps.some(i=>i.kind==='module_entity'&&i.label==='paper'));
  assert.ok(overlaps.some(i=>i.kind==='task'&&i.candidate==='other'));
  assert.deepEqual(s.doctor(id,{checks:['overlap']}).items,overlaps.slice(0,20));
  assert.equal(s.snapshot(id).revision,first.revision);
  s.append(id,s.prepare(id,{base_revision:first.revision,authorization,request_id:'one-more',
    changes:[{type:'put_knowledge',source_ref,expected_version:null,knowledge:{...knowledge,id:'spare'}}]}));
  assert.throws(()=>s.doctor(id,{cursor:first.next_cursor}),{code:'INVALID_CURSOR'});
});

test('doctor reports stale CR refs and questions awaiting recheck even when already resolved',t=>{
  const {s,rev}=fixture(t);
  s.append(id,s.prepare(id,{base_revision:rev,authorization,request_id:'ink-question',changes:[
    {type:'record_question',source_ref,question:{id:'ink',...scope,requirement_key:'rib-0',requirement_version_id:'rib-0',
      text:'TEST ONLY ink dry?',blocks_actions:['edit'],source_ref}},
    {type:'transition_question',question_id:'ink',expected_status:'open',status:'resolved',source_ref,
      reason:'TEST ONLY dry',current_version_id:'rib-0'}
  ]}));
  const inspect=()=>s.doctor(id,{checks:['references']});
  assert.equal(inspect().total,0);
  const old=s.snapshot(id).readModule('shade','fold').requirements[0];
  const change={operation:'revise_requirement',requirement_key:'rib-0',expected_version_id:'rib-0',
    reason:'TEST ONLY new fold',source_ref,patch:{statement:'TEST ONLY invert crease',acceptance:old.acceptance,
      authority:old.authority,source_ref,effective_at:null}};
  const plan=s.planChange(id,{change});
  s.append(id,s.prepareChange(id,{request_id:'new-fold',authorization,change,base_revision:plan.base_revision,plan_id:plan.plan_id}));
  const {items}=inspect();
  assert.ok(items.some(i=>i.record_id==='ink'&&i.code==='question_version_changed'));
  assert.ok(items.some(i=>i.record_id==='lamp'&&i.code==='requirement_changed'&&i.current_version_id===plan.new_version_id));
  assert.equal(items.some(i=>i.record_id==='ink'&&i.code==='requirement_changed'),false);
});

test('one-shot maintain pins approval to the project and plan, keeps events and does not enable daily work',t=>{
  const {s,mem,db,root}=fixture(t);
  const args=['maintain',...flags(mem),'--run'];
  const stale=approval(s);
  assert.throws(()=>run(args),{code:'INVALID_AUTHORIZATION'});
  const {request,receipt}=update(s,{goal:'TEST ONLY mark fold'});
  assert.throws(()=>s.maintain(id,stale,true),{code:'STALE_REVISION'});
  const input=approval(s),before=s.exportStream(id);
  for(const invalid of [authorization,{...manage,project_id:'other'}])
    assert.throws(()=>s.maintain(id,{...input,authorization:invalid},true),{code:'INVALID_AUTHORIZATION'});
  assert.throws(()=>s.maintain(id,{...input,plan_id:'x'},true),{code:'STALE_PLAN'});
  assert.throws(()=>s.maintain(id,{...input,max_revisions:100},true),{code:'INVALID_DATA'});
  const file=json(join(root,'approval.json'),input);
  const done=run([...args,'--input',file]) as ReturnType<Store['maintain']>;
  assert.ok('maintenance' in done);
  assert.ok(done.maintenance.units>0);
  assert.equal(done.business_written,false);
  assert.ok(done.space_after.indexed_rowid>0);
  assert.equal(s.maintenancePolicy(id).policy,null);
  assert.deepEqual(s.exportStream(id),before);
  assert.equal(s.appendVerified(id,request).committed_revision,receipt.committed_revision);
  assert.throws(()=>run([...args,'--input',file]),{code:'STALE_PLAN'});
  assert.equal(dbAction(db,d=>d.prepare('SELECT count(*) AS n FROM audit_log').get()!.n),2);
});

test('maintain respects policy budgets, catches up safely and blocks paused, revoked or invalidated maintenance',t=>{
  const {s,mem,db}=fixture(t);
  const {request,receipt}=update(s,{goal:'TEST ONLY first'});
  for(let i=2;i<=5;i++)update(s,{goal:'TEST ONLY step '+i});
  const before=s.exportStream(id);
  const orphan=hash('TEST ONLY spare blob');
  dbAction(db,d=>d.prepare('INSERT INTO blobs VALUES(?,?)').run(orphan,JSON.stringify('TEST ONLY spare blob')));
  const settings={state:'enabled',threshold_revisions:100,max_revisions:2,max_blobs:16,max_ms:500,retain_recent:1,authorization:manage};
  const oldPlan=approval(s);
  s.maintenancePolicy(id,settings);
  assert.throws(()=>s.maintain(id,oldPlan,true),{code:'STALE_PLAN'});
  const plan=s.maintain(id);
  assert.equal(plan.authorization_required,false);
  assert.equal(plan.budget.max_revisions,2);
  const step=()=>run([...flags(mem),'maintain','--run']) as ReturnType<Store['maintain']>;
  let done=false,pruned=0;
  for(let i=0;i<30;i++){
    const result=step();
    assert.ok('maintenance' in result);
    const batch=result.maintenance;
    assert.equal(result.business_written,false);
    assert.ok(batch.units<=2&&batch.inspected<=16);
    assert.equal(result.space_after.revision,before.revision);
    pruned+=batch.pruned;
    if(result.status==='completed'){done=true;break;}
    assert.equal(result.status,'budget_exhausted');
  }
  assert.equal(done,true);
  assert.equal(pruned,5);
  assert.equal(dbAction(db,d=>d.prepare('SELECT 1 FROM blobs WHERE checksum=?').get(orphan)),undefined);
  assert.deepEqual(s.exportStream(id),before);
  assert.equal(s.appendVerified(id,request).committed_revision,receipt.committed_revision);
  assert.equal(s.layered(id).ready_for_requested_action,true);
  for(const state of ['paused','revoked']){
    s.maintenancePolicy(id,{state,authorization:manage});
    assert.equal(s.maintain(id).status,'blocked');
    assert.throws(step,{code:'MAINTENANCE_DISABLED'});
    assert.throws(()=>s.maintain(id,approval(s),true),{code:'MAINTENANCE_DISABLED'});
  }
  s.maintenancePolicy(id,settings);
  dbAction(db,d=>d.exec('UPDATE relay_gc SET dirty=1 WHERE id=1'));
  assert.equal(s.doctor(id,{checks:['space']}).items[0].code,'stale_maintenance');
  const blocked=s.maintain(id);
  assert.ok('next_step' in blocked);
  assert.equal(blocked.next_step,'compact-plan');
  assert.throws(step,{code:'STALE_MAINTENANCE'});
  assert.deepEqual(s.exportStream(id),before);
});

test('doctor and maintain fail closed on missing Memory, contested locks and stale workspace approvals',t=>{
  const {s,mem,db,aux,project}=fixture(t);
  s.register('test-empty',aux);
  assert.throws(()=>s.doctor('test-empty'),{code:'NO_MEMORY'});
  assert.throws(()=>s.maintain('test-empty'),{code:'NO_MEMORY'});
  const stale=approval(s);
  project({operation:'trust_workspace',workspace_alias:'supply',workspace:aux});
  assert.throws(()=>s.maintain(id,stale,true),{code:'STALE_PLAN'});
  const lock=join(mem,'projects',id,'writer.lock');
  const before=readFileSync(db),plan=approval(s);
  writeFileSync(lock,'TEST ONLY held lock',{flag:'wx'});
  assert.equal(s.doctor(id).status,'ok');
  assert.equal(s.maintain(id).status,'planned');
  assert.throws(()=>s.maintain(id,plan,true),{code:'WRITE_LOCKED'});
  assert.equal(readFileSync(lock,'utf8'),'TEST ONLY held lock');
  assert.deepEqual(readFileSync(db),before);
});

for(const fault of ['DROP TABLE relay_live','DELETE FROM relay_live','DROP TABLE relay_gc'])
test(`invalid GC cache blocks maintenance and preserves business commits after ${fault}`,t=>{
  const {s,db}=fixture(t);
  s.maintenancePolicy(id,{state:'enabled',threshold_revisions:1,authorization:manage});
  const done=s.maintain(id,{},true);
  assert.ok('space_after' in done&&done.space_after.indexed_rowid>0);
  dbAction(db,d=>d.exec(fault));
  const report=s.doctor(id,{checks:['space']});
  assert.equal(report.status,'needs_review');
  assert.ok(report.space?.maintenance_dirty);
  assert.equal(report.items[0].code,'stale_maintenance');
  assert.equal(s.maintain(id).status,'blocked');
  assert.throws(()=>s.maintain(id,{},true),{code:'STALE_MAINTENANCE'});
  const {receipt,request}=update(s,{goal:'TEST ONLY add new ink'});
  assert.deepEqual(receipt.maintenance,{status:'failed',code:'STALE_MAINTENANCE'});
  assert.equal(s.snapshot(id).revision,receipt.committed_revision);
  assert.equal(s.appendVerified(id,request).replayed,true);
  assert.equal(s.layered(id).ready_for_requested_action,true);
  assert.equal(s.doctor(id).items[0].code,'stale_maintenance');
});
