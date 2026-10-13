import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, code, fileDigest, now, source, state } from './batch2-helpers.ts';
const apply=(s:ReturnType<typeof fixture>,change:unknown)=>{const plan=s.store.planProject(s.id,change);return s.store.manageProject(s.id,{change,plan_id:plan.plan_id,authorization:s.auth('manage_project')});};

test('rename changes display only; rebind previews missing pointers, retains Memory/sources and supports binding rollback',t=>{
  const s=fixture(t);const events=s.store.exportStream(s.id); const renamed=apply(s,{operation:'rename',display_name:'TEST project renamed'});
  assert.equal(renamed.project.id,s.id);assert.equal(renamed.project.display_name,'TEST project renamed');
  const moved=join(s.dir,'moved-workspace');mkdirSync(moved);const before=fileDigest(s.store.root);const change={operation:'rebind',workspace:moved};const plan=s.store.planProject(s.id,change);
  assert.equal(plan.code_pointer_check.checked,1);assert.equal(plan.code_pointer_check.missing_count,1);assert.equal(fileDigest(s.store.root),before);
  const result=apply(s,change);assert.equal(s.store.resolveProject(undefined,moved).id,s.id);assert.throws(()=>s.store.resolveProject(undefined,s.workspace),code('PROJECT_NOT_FOUND'));assert.deepEqual(s.store.exportStream(s.id),events);
  const restored=apply(s,{operation:'rollback',backup_id:result.backup_id});assert.equal(restored.project.workspace,s.workspace);assert.equal(restored.project.display_name,'TEST project renamed');assert.deepEqual(s.store.exportStream(s.id),events);
});
test('unregister preserves Memory, frees automatic location, and supports explicit re-registration',t=>{
  const s=fixture(t);const revision=s.meta.revision;const r=apply(s,{operation:'unregister'});assert.equal(r.project.registered,false);assert.equal(s.store.list().length,0);assert.equal(s.store.list(true).length,1);
  assert.throws(()=>s.store.snapshot(s.id),code('PROJECT_UNREGISTERED'));assert.ok(existsSync(join(s.projectDir,'revisions',revision,'events.json')));
  s.store.register('other',s.workspace);assert.equal(s.store.resolveProject(undefined,s.workspace).id,'other');assert.throws(()=>apply(s,{operation:'reregister'}),code('PROJECT_ALREADY_BOUND'));
  const otherChange={operation:'unregister'};const p=s.store.planProject('other',otherChange);s.store.manageProject('other',{change:otherChange,plan_id:p.plan_id,authorization:{...s.auth('manage_project'),project_id:'other'}});
  apply(s,{operation:'reregister'});assert.equal(s.store.snapshot(s.id).revision,revision);
});
test('deepest registered ancestor wins, explicit project takes precedence within its scope, and siblings mismatch',t=>{
  const s=fixture(t);const nested=join(s.workspace,'child');const deep=join(nested,'src');mkdirSync(deep,{recursive:true});s.store.register('child',nested);
  assert.equal(s.store.resolveProject(undefined,deep).id,'child');assert.equal(s.store.resolveProject(s.id,deep).id,s.id);
  const sibling=join(s.dir,'sibling');mkdirSync(sibling);assert.throws(()=>s.store.resolveProject(s.id,sibling),code('PROJECT_MISMATCH'));
});
test('binding preview becomes stale after registry or Memory changes; data authorization cannot authorize administration',t=>{
  const s=fixture(t);const change={operation:'rename',display_name:'new name'};const p=s.store.planProject(s.id,change);
  assert.throws(()=>s.store.manageProject(s.id,{change,plan_id:p.plan_id,authorization:s.auth('write_memory')}),code('INVALID_AUTHORIZATION'));
  s.append([{id:'progress',at:now,type:'record_state',source_ref:source,state:state('s-next')}]);assert.throws(()=>s.store.manageProject(s.id,{change,plan_id:p.plan_id,authorization:s.auth('manage_project')}),code('STALE_PLAN'));
  const p2=s.store.planProject(s.id,change);const workspace=join(s.dir,'other');mkdirSync(workspace);s.store.register('other',workspace);assert.throws(()=>s.store.manageProject(s.id,{change,plan_id:p2.plan_id,authorization:s.auth('manage_project')}),code('STALE_PLAN'));
  assert.throws(()=>s.store.planProject(s.id,{operation:'rename',display_name:'new',id:'different'}),code('INVALID_DATA'));
});
test('registry/writer locks and interrupted rebind leave the prior binding and Memory intact',t=>{
  const s=fixture(t);const target=join(s.dir,'moved');mkdirSync(target);const change={operation:'rebind',workspace:target};const old=readFileSync(join(s.projectDir,'binding.json'),'utf8');
  writeFileSync(join(s.store.root,'registry.lock'),'{}');assert.throws(()=>apply(s,change),code('REGISTRY_LOCKED'));rmSync(join(s.store.root,'registry.lock'));
  writeFileSync(join(s.projectDir,'writer.lock'),'{}');assert.throws(()=>apply(s,change),code('WRITE_LOCKED'));assert.ok(!existsSync(join(s.store.root,'registry.lock')));rmSync(join(s.projectDir,'writer.lock'));
  s.store.beforeCommit=()=>{throw Error('interrupted binding');};assert.throws(()=>apply(s,change),/interrupted binding/);assert.equal(readFileSync(join(s.projectDir,'binding.json'),'utf8'),old);assert.equal(s.store.snapshot(s.id).revision,s.meta.revision);
  s.store.beforeCommit=undefined;assert.equal(apply(s,change).project.workspace,target);
});
test('stale binding backup cannot overwrite later changes and targets cannot overlap Memory',t=>{
  const s=fixture(t);const r=apply(s,{operation:'rename',display_name:'first'});apply(s,{operation:'rename',display_name:'second'});
  assert.throws(()=>apply(s,{operation:'rollback',backup_id:r.backup_id}),code('STALE_BINDING'));assert.throws(()=>s.store.planProject(s.id,{operation:'rebind',workspace:s.store.root}),code('STORE_OVERLAPS_WORKSPACE'));
});
