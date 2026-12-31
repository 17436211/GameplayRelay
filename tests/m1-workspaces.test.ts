// TEST ONLY. Isolated paper-lantern registries, workspaces and observations.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {Store} from '../src/store.ts';
import {primaryId} from '../src/code-baseline.ts';
import {authorization,capture,delta,fixture,id,manage,seed,source_ref} from './handoff-fixture.ts';

const ref=(path:string,workspace_alias?:string)=>({
  path,scope:'file',sha256:null,observed_at:null,...(workspace_alias?{workspace_alias}:{})
});
const trust=(workspace:string,workspace_alias='supply')=>({operation:'trust_workspace',workspace_alias,workspace});
function manageOther(s:Store,project_id:string,change:object){
  const plan=s.planProject(project_id,change);
  return s.manageProject(project_id,{change,plan_id:plan.plan_id,authorization:{...manage,project_id}});
}
function context(s:Store){
  const r=s.handoff(id);
  assert.ok('context_token' in r);
  return r.context_token;
}
function prepare(s:Store,path:string,alias?:string){
  return s.prepareHandoff(id,{...delta(context(s),{code_refs:[ref(path,alias)]}),capture_code_baselines:true}).request!;
}
function legacy(s:Store,path:string){
  const row=s.records(id,{ids:['lamp']}).items[0];
  return s.prepare(id,{base_revision:s.snapshot(id).revision,request_id:'capture-whole',authorization,
    capture_code_baselines:true,changes:[
      {type:'put_task',expected_version:row.version,source_ref,task:{...row.data,code_refs:[ref(path)]}}
    ]});
}
function paper(root:string){
  const dir=join(root,'sheets','cut');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'fold.txt'),'TEST ONLY a crease');
  return dir;
}
function review(s:Store){
  const classic=s.resume(id,{});
  assert.equal(classic.status,'needs_review');
  assert.ok('gaps' in classic&&classic.gaps.some(g=>g.code==='code_origin_unknown'));
  const page=s.layered(id);
  assert.equal(page.ready_for_requested_action,false);
  assert.ok('core' in page&&page.core.gaps.some(g=>g.code==='code_origin_unknown'));
  const preview=s.prepareHandoff(id,delta(context(s))).report.preview as {status:string};
  assert.equal(preview.status,'needs_review');
}

test('a trusted primary directory of another project stays read-only and keeps its original owner',t=>{
  const {s,work,aux,project,mem,root}=fixture(t);
  const other='test-supply';
  s.register(other,aux);
  s.append(other,{...seed(),authorization:{...authorization,project_id:other}});
  const db=join(mem,'projects',other,'memory.db');
  const before=readFileSync(db),otherProject=s.resolveProject(other);
  const change=trust(aux);
  assert.throws(()=>s.manageProject(id,{change,plan_id:s.planProject(id,change).plan_id,authorization}),{code:'INVALID_AUTHORIZATION'});
  assert.throws(()=>prepare(s,'fold.txt','supply'),{code:'UNTRUSTED_WORKSPACE'});
  project(change);
  assert.throws(()=>project(trust(aux,'duplicate')),{code:'INVALID_WORKSPACE'});
  assert.throws(()=>project(trust(paper(aux),'nested')),{code:'INVALID_WORKSPACE'});
  assert.throws(()=>project(trust(work,'primary')),{code:'INVALID_WORKSPACE'});
  assert.throws(()=>project(trust(mem,'memory')),{code:'INVALID_WORKSPACE'});
  assert.throws(()=>project(trust(root,'ancestor')),{code:'INVALID_WORKSPACE'});
  assert.throws(()=>s.register('duplicate-owner',aux),{code:'PROJECT_ALREADY_BOUND'});
  const r=prepare(s,'fold.txt','supply');
  s.appendVerified(id,r);
  assert.equal(s.layered(id).status,'ready');
  assert.equal(s.resolveProject(undefined,join(aux,'fold.txt')).id,other);
  assert.deepEqual(s.resolveProject(other),otherProject);
  assert.deepEqual(readFileSync(db),before);
  assert.equal(readFileSync(join(aux,'fold.txt'),'utf8'),'foil');
  assert.throws(()=>s.append(other,r),{code:'INVALID_AUTHORIZATION'});
  project({operation:'untrust_workspace',workspace_alias:'supply'});
  review(s);
  assert.deepEqual(readFileSync(db),before);
});

test('a read-only root neither reserves a primary binding nor excludes sharing with another alias',t=>{
  const {s,aux,root,project}=fixture(t);
  project(trust(aux));
  const staged=prepare(s,'fold.txt','supply');
  s.register('test-paper',aux);
  const other=join(root,'twine');mkdirSync(other);
  s.register('test-twine',other);
  manageOther(s,'test-twine',trust(aux,'stock'));
  s.appendVerified(id,staged);
  assert.equal(s.layered(id).status,'ready');
  assert.equal(s.resolveProject(undefined,aux).id,'test-paper');
  manageOther(s,'test-paper',{operation:'unregister'});
  manageOther(s,'test-paper',{operation:'reregister'});
  assert.equal(s.resume(id,{}).status,'ready');
});

for(const auxiliary of [false,true]){
  const label=auxiliary?'shared evidence root':'main workspace';
  test('a new strict child between preparation and append rejects capture in the '+label,t=>{
    const {s,work,aux,project,db}=fixture(t);
    const base=auxiliary?aux:work;
    const alias=auxiliary?'supply':undefined;
    if(auxiliary){s.register('test-sheet',aux);project(trust(aux));}
    const child=paper(base);
    const pending=prepare(s,'sheets/cut/fold.txt',alias);
    // The registry changes independently of the target binding and memory.
    s.register('test-child',child);
    s.register('test-parent',join(base,'sheets'));
    assert.equal(s.resolveProject(undefined,child).id,'test-child');
    const before=readFileSync(db);
    assert.throws(()=>s.appendVerified(id,pending),{code:'INVALID_WORKSPACE'});
    assert.throws(()=>prepare(s,'sheets/cut/fold.txt',alias),{code:'INVALID_WORKSPACE'});
    assert.deepEqual(readFileSync(db),before);
    manageOther(s,'test-child',{operation:'unregister'});
    assert.throws(()=>s.append(id,pending),{code:'INVALID_WORKSPACE'});
    manageOther(s,'test-parent',{operation:'unregister'});
    assert.equal(s.appendVerified(id,pending).verification.status,'passed');
    assert.equal(s.layered(id).status,'ready');
    manageOther(s,'test-child',{operation:'reregister'});
    const replay=s.appendVerified(id,pending);
    assert.equal(replay.changed,false);
    assert.equal(replay.verification.status,'passed');
    review(s);
    // Only strict descendants of the selected root acquire ownership.
    assert.equal(s.append(id,prepare(s,'fold.txt',alias)).changed,true);
    assert.equal(s.layered(id).status,'ready');
  });
}

test('baseline commit holds registry then writer through publication and releases only its own locks',t=>{
  const {s,work,mem}=fixture(t);
  const child=paper(work),other=new Store(mem);
  const staged=legacy(s,'sheets/cut/fold.txt');
  const registry=join(mem,'registry.lock'),writer=join(mem,'projects',id,'writer.lock');
  writeFileSync(registry,'{}');writeFileSync(writer,'{}');
  assert.throws(()=>s.append(id,staged),{code:'REGISTRY_LOCKED'});
  rmSync(registry);
  assert.throws(()=>s.append(id,staged),{code:'WRITE_LOCKED'});
  assert.equal(existsSync(registry),false);
  rmSync(writer);
  let ran=false;
  s.beforeCommit=()=>{
    assert.ok(existsSync(registry)&&existsSync(writer));
    assert.throws(()=>other.register('test-cut',child),{code:'REGISTRY_LOCKED'});
    ran=true;
  };
  s.append(id,staged);
  delete s.beforeCommit;
  assert.ok(ran);
  assert.equal(existsSync(registry)||existsSync(writer),false);
  other.register('test-cut',child);
  assert.equal(s.append(id,staged).changed,false);
  review(s);
});

test('classic prepare pins the original primary identity even across identical file content',t=>{
  const {s,work,aux,project,mem}=fixture(t);
  writeFileSync(join(aux,'fold.txt'),readFileSync(join(work,'fold.txt')));
  const staged=legacy(s,'fold.txt');
  assert.equal(staged.events[0].type,'compatibility_guard');
  const task=staged.events.find(e=>e.type==='put_task')!.task;
  assert.equal(task.code_refs[0].workspace_id,primaryId(s.resolveProject(id)));
  assert.equal(task.code_refs[0].workspace_alias,undefined);
  project({operation:'rebind',workspace:aux});
  assert.throws(()=>s.append(id,staged),{code:'STALE_BINDING'});
  const next=legacy(s,'fold.txt');
  s.appendVerified(id,next);
  assert.equal(s.resume(id,{}).status,'ready');
  project({operation:'rebind',workspace:work});
  review(s);
  assert.equal(s.appendVerified(id,next).changed,false);
  const old=process.env.RELAY_BASELINE_CLI;
  if(old){
    const p=spawnSync(process.execPath,[old,'resume','--store',mem,'--project',id],{encoding:'utf8'});
    assert.equal(p.status,1);assert.equal(JSON.parse(p.stdout).error.code,'CORRUPT_STORE');
   assert.match(JSON.parse(p.stdout).error.message,/Unsupported SQLite store format/);
  }
});

test('first publication also checks the registry and the identity captured before any SQLite file existed',t=>{
  const {s,aux,root,mem}=fixture(t);
  const project_id='test-first',workspace=join(root,'stencils');
  mkdirSync(workspace);paper(workspace);paper(aux);
  s.register(project_id,workspace);
  const changes=seed().events.map(({id,recorded_at,...event})=>event);
  const task=changes.find(e=>e.type==='put_task').task;
  task.code_refs=[ref('sheets/cut/fold.txt')];
  task.capture=capture(['requirements','states']);
  const request=()=>s.prepare(project_id,{base_revision:null,request_id:'initial',authorization:{...authorization,project_id},
    capture_code_baselines:true,changes});
  const first=request();
  manageOther(s,project_id,{operation:'rebind',workspace:aux});
  assert.throws(()=>s.append(project_id,first),{code:'STALE_BINDING'});
  const second=request();
  s.register('test-first-child',join(aux,'sheets'));
  assert.throws(()=>s.append(project_id,second),{code:'INVALID_WORKSPACE'});
  assert.equal(existsSync(join(mem,'projects',project_id,'memory.db')),false);
  manageOther(s,'test-first-child',{operation:'unregister'});
  assert.equal(s.appendVerified(project_id,second).verification.status,'passed');
});

test('classic preparation rejects late nested claims, but historical identity-free observations remain readable',t=>{
  const {s,work,aux,project}=fixture(t);
  const nested=paper(work);
  const pending=legacy(s,'sheets/cut/fold.txt');
  s.register('test-cut',nested);
  assert.throws(()=>s.append(id,pending),{code:'INVALID_WORKSPACE'});
  const old=legacy(s,'fold.txt');
  old.events=old.events.filter(e=>e.type!=='compatibility_guard');
  const ref=old.events.find(e=>e.type==='put_task')!.task.code_refs[0];
  delete ref.workspace_id;
  s.appendVerified(id,old);
  assert.equal(s.resume(id,{}).status,'ready');assert.equal(s.layered(id).status,'ready');
  project({operation:'rebind',workspace:aux});
  review(s);
});
