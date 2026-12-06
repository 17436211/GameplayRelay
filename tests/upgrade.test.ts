import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fixture, source, state, now, code, fileDigest } from './batch2-helpers.ts';
import { canonical, Store, PROJECTION_VERSION } from '../src/store.ts';
import { build } from '../src/builder.ts';

test('upgrade preview is readonly, migration preserves raw events, CR/source/replacement identity and bounded retrieval',t=>{
  const s=fixture(t); const digest=fileDigest(s.store.root); const old=s.store.exportStream(s.id).stream!;
  const before=build({...s.store.snapshot(s.id),query:s.query});
  const plan=s.store.planUpgrade(s.id); assert.equal(plan.changed,true); assert.ok(plan.unknown_effective_dates>0); assert.equal(fileDigest(s.store.root),digest);
  const result=s.upgrade(); assert.equal(result.changed,true); assert.ok(result.backup_id); assert.equal(s.store.exportStream(s.id).stream!.schema_version,'0.3');
  assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0,old.events.length),old.events);
  assert.equal(canonical(JSON.parse(readFileSync(join(s.projectDir,'revisions',s.meta.revision,'events.json'),'utf8'))),canonical(old));
  const built=build({...s.store.snapshot(s.id),query:s.query}); assert.deepEqual(built.context.current_state,before.context.current_state);
  assert.deepEqual(built.context.current_requirements.map(r=>r.id),before.context.current_requirements.map(r=>r.id)); assert.equal(built.context.current_requirements[0].effective_at,null);
  assert.ok(built.context.gaps.some(g=>g.code==='unknown_requirement_effective_time')); assert.ok(!built.trace.reads.some(p=>/events.json|history/.test(p))); assert.ok(built.trace.budget.used_bytes<=built.trace.budget.limit_bytes);
  const history:any=s.store.history(s.id,{raw_task:'历史 layout-v1',quote:'历史 layout-v1',ids:['layout-v1']}); assert.equal(history.records[0].versions[0].replaced_by,'layout-v2');
  assert.deepEqual(history.records[0].versions[0].record.source_ref,(old.events[1] as any).requirement.source_ref);
});

test('automatic policy persists across restarts, keeps build readonly and repeated ensure-ready is a no-op',t=>{
  const s=fixture(t); assert.equal(s.store.ensureReady(s.id).upgraded,false);
  assert.throws(()=>s.store.configureUpgrade(s.id,{automatic:true,authorization:s.auth('write_memory')}),code('INVALID_AUTHORIZATION'));
  s.store.configureUpgrade(s.id,{automatic:true,authorization:s.auth('configure_upgrade'),entry_confirmation:s.entry}); const digest=fileDigest(s.store.root);
  build({...s.store.snapshot(s.id),query:s.query}); assert.equal(fileDigest(s.store.root),digest);
  const restarted=new Store(s.store.root); assert.equal(restarted.ensureReady(s.id).upgraded,true);
  const after=fileDigest(s.store.root); assert.equal(restarted.ensureReady(s.id).upgraded,false); assert.equal(fileDigest(s.store.root),after);
  assert.equal(s.upgrade().changed,false);
});

test('migration interruption preserves visible revision; orphan target can be verified and retried',t=>{
  const s=fixture(t); const p=s.store.planUpgrade(s.id); const request={base_revision:p.base_revision,plan_id:p.plan_id,authorization:s.auth('upgrade_memory'),entry_confirmation:s.entry};
  s.store.beforeCommit=()=>{throw Error('synthetic interruption');}; assert.throws(()=>s.store.upgrade(s.id,request),/synthetic interruption/);
  assert.equal(s.store.snapshot(s.id).revision,s.meta.revision); assert.ok(!existsSync(join(s.projectDir,'writer.lock')));
  s.store.beforeCommit=undefined; const r=s.store.upgrade(s.id,request); assert.equal(r.revision,p.target_revision);
  assert.equal(readdirSync(join(s.projectDir,'backups')).length,1);
});

test('corrupt orphan projection cannot be published by a migration retry',t=>{
  const s=fixture(t); const p=s.store.planUpgrade(s.id); s.store.beforeCommit=()=>{throw Error('stop');}; assert.throws(()=>s.upgrade());
  s.store.beforeCommit=undefined;
  {const db=new DatabaseSync(join(s.projectDir,'memory.db'));const revRow=db.prepare('SELECT modules_map_json FROM revisions WHERE revision=?').get(p.target_revision) as {modules_map_json:string};const csum=JSON.parse(revRow.modules_map_json)['observatory/layout'];db.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run('{}',csum);db.close();}
  assert.throws(()=>s.upgrade(),code('CORRUPT_STORE')); assert.equal(s.store.snapshot(s.id).revision,s.meta.revision);
});

test('migration locks, changed plans, wrong authorization and future schemas are refused',t=>{
  const s=fixture(t); const p=s.store.planUpgrade(s.id); const request={base_revision:p.base_revision,plan_id:p.plan_id,authorization:s.auth('upgrade_memory'),entry_confirmation:s.entry};
  writeFileSync(join(s.projectDir,'writer.lock'),'{}'); assert.throws(()=>s.store.upgrade(s.id,request),code('WRITE_LOCKED')); rmSync(join(s.projectDir,'writer.lock'));
  assert.throws(()=>s.store.upgrade(s.id,{...request,authorization:s.auth('write_memory')}),code('INVALID_AUTHORIZATION'));
  assert.throws(()=>s.store.upgrade(s.id,{...request,plan_id:'wrong'}),code('STALE_PLAN'));
  s.append([{id:'new-legacy',at:now,type:'record_state',source_ref:source,state:state('later')}]); assert.throws(()=>s.store.upgrade(s.id,request),code('STALE_REVISION'));
  const file=join(s.projectDir,'revisions',s.store.snapshot(s.id).revision!,'manifest.json'); const e=JSON.parse(readFileSync(file,'utf8'));e.payload.schema_version='99';e.checksum=createHash('sha256').update(canonical(e.payload)).digest('hex');writeFileSync(file,canonical(e));
  assert.throws(()=>s.store.ensureReady(s.id),code('UNSUPPORTED_SCHEMA'));assert.throws(()=>s.store.planUpgrade(s.id),code('UNSUPPORTED_SCHEMA'));
});

test('rollback restores exact old revision and pauses automatic migration; new progress blocks rollback',t=>{
  const s=fixture(t);s.store.configureUpgrade(s.id,{automatic:true,authorization:s.auth('configure_upgrade'),entry_confirmation:s.entry});const r=s.upgrade();
  const rolled=s.store.rollbackUpgrade(s.id,{backup_id:r.backup_id,base_revision:r.revision,authorization:s.auth('rollback_upgrade')});assert.equal(rolled.revision,s.meta.revision);assert.equal(s.store.ensureReady(s.id).upgraded,false);
  const again=s.upgrade();s.append([{id:'new-progress',recorded_at:now,type:'record_state',source_ref:source,state:state('after-upgrade')}]);
  const current=s.store.snapshot(s.id).revision;assert.throws(()=>s.store.rollbackUpgrade(s.id,{backup_id:again.backup_id,base_revision:current,authorization:s.auth('rollback_upgrade')}),code('ROLLBACK_HAS_NEW_WRITES'));assert.equal(s.store.snapshot(s.id).revision,current);
});

test('unknown compiler projection versions fail closed rather than being guessed or overwritten',t=>{
  const s=fixture(t);s.upgrade();const revision=s.store.snapshot(s.id).revision!;
  {const db=new DatabaseSync(join(s.projectDir,'memory.db'));const revRow=db.prepare('SELECT manifest_checksum FROM revisions WHERE revision=?').get(revision) as {manifest_checksum:string};const manifest=JSON.parse((db.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(revRow.manifest_checksum) as {payload_json:string}).payload_json);manifest.projection_version='memory-99';const json=canonical(manifest),newCsum=createHash('sha256').update(json).digest('hex');db.prepare('INSERT OR REPLACE INTO blobs VALUES(?,?)').run(newCsum,json);db.prepare('UPDATE revisions SET manifest_checksum=?, projection_version=? WHERE revision=?').run(newCsum,'memory-99',revision);db.close();}
  const digest=fileDigest(s.store.root);assert.throws(()=>s.store.snapshot(s.id),code('UNSUPPORTED_PROJECTION'));assert.throws(()=>s.store.ensureReady(s.id),code('UNSUPPORTED_PROJECTION'));assert.equal(fileDigest(s.store.root),digest);
});
test('lost migration response can be retried exactly; corrupt retained backup cannot be rolled back into service',t=>{
  const s=fixture(t);const p=s.store.planUpgrade(s.id);const request={base_revision:p.base_revision,plan_id:p.plan_id,authorization:s.auth('upgrade_memory'),entry_confirmation:s.entry};const r=s.store.upgrade(s.id,request);assert.equal(s.store.upgrade(s.id,request).changed,false);
  writeFileSync(join(s.projectDir,'revisions',s.meta.revision,'modules/observatory/layout.json'),'{}');
  assert.throws(()=>s.store.rollbackUpgrade(s.id,{backup_id:r.backup_id,base_revision:r.revision,authorization:s.auth('rollback_upgrade')}),code('CORRUPT_STORE'));assert.equal(s.store.snapshot(s.id).revision,r.revision);
});
test('large preexisting streams still upgrade and append without returning full history to the caller',t=>{
  const s=fixture(t);const events:any[]=[];for(let i=0;i<100;i++)events.push({id:`bulk-${i}`,at:now,type:'record_decision',source_ref:source,decision:{id:`d-${i}`,feature_id:'observatory',module_id:'layout',requirement_ids:['layout-v2'],lifecycle:'active',recorded_status:'TEST',summary:'Synthetic large history',body:'x'.repeat(95000),source_ref:source}});
  const current=s.store.exportStream(s.id);s.store.write(s.id,{base_revision:current.revision,authorization:s.auth('write_memory'),stream:{...current.stream!,events:[...current.stream!.events,...events]}});
  assert.ok(Buffer.byteLength(canonical(s.store.exportStream(s.id).stream))>8*1024*1024);const result=s.upgrade();assert.ok(Buffer.byteLength(JSON.stringify(result))<1024);
  s.append([{id:'small-after-large',recorded_at:now,type:'record_state',source_ref:source,state:state('small')}]);assert.equal(s.store.exportStream(s.id).stream!.events.length,current.stream!.events.length+102);
});
test('migration accepts valid legacy State replacement semantics while modern writes enforce same requirement version',t=>{
  const s=fixture(t);s.append([{id:'legacy-replace',at:now,type:'record_state',source_ref:source,replaces:'layout-state-v1',state:state('legacy-replacement','layout-v2')}]);const before=s.store.exportStream(s.id).stream!.events;
  s.upgrade();assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0,before.length),before);
  assert.throws(()=>s.append([{id:'modern-cross-version',recorded_at:now,type:'record_state',source_ref:source,replaces:'layout-state-v2',state:{...state('cross-version','layout-drag'),verification:[]}}]),code('INVALID_REFERENCE'));
});
