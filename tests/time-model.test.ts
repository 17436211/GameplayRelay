import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, source, state, now, code } from './batch2-helpers.ts';
import { build } from '../src/builder.ts';
import type { Requirement, Event } from '../src/model.ts';
function replace(s:ReturnType<typeof fixture>, effective_at:string|null='2026-09-20T00:00:00Z') {
  const old=s.store.snapshot(s.id).readModule('observatory','layout').requirements.find(r=>r.id==='layout-v2')!;
  const {requirement_key:_key,version_number:_version,...writable}=old;
  const requirement:Requirement={...writable,id:'new-cr',effective_at,...(effective_at ? {effective_source_ref:source} : {})};
  s.append([{id:'replace-v3',type:'replace_requirement',recorded_at:now,source_ref:source,replaces:old.id,requirement}]); return requirement;
}
test('backfilled real tests predate import but follow sourced requirement effective time; newer CR inherits no evidence',t=>{
  const s=fixture(t);s.upgrade();replace(s);let result=build({...s.store.snapshot(s.id),query:s.selected('new-cr')});assert.equal(result.context.current_state.length,0);
  s.append([{id:'backfill',type:'record_state',recorded_at:now,source_ref:source,state:state('backfilled','new-cr','2026-09-21T00:00:00Z')}]);
  result=build({...s.store.snapshot(s.id),query:s.selected('new-cr')});assert.equal(result.context.current_state[0].observed_at,'2026-09-21T00:00:00Z');assert.ok(result.context.gaps.some(g=>g.code==='verification_failed'));
  assert.throws(()=>s.append([{id:'wrong-date',type:'record_state',recorded_at:now,source_ref:source,state:state('too-early','new-cr','2026-09-19T00:00:00Z')}]),code('STALE_VERIFICATION'));
});
test('unknown dates remain unknown; a recorded pass cannot imply verified completion',t=>{
  const s=fixture(t);s.upgrade();replace(s,null);const unknown=state('unknown','new-cr',null);unknown.verification[0].outcome='passed';
  s.append([{id:'unknown-date',type:'record_state',recorded_at:now,source_ref:source,state:unknown}]);const r=build({...s.store.snapshot(s.id),query:s.selected('new-cr')});
  assert.equal(r.context.current_requirements[0].effective_at,null);assert.equal(r.context.current_state[0].observed_at,null);assert.ok(r.context.gaps.some(g=>g.code==='unknown_observation_time'));assert.ok(r.context.gaps.some(g=>g.code==='verification_not_run'));
});
test('sourced effective-date evidence resolves a legacy CR without changing its identity or original event',t=>{
  const s=fixture(t);s.upgrade();const old=s.store.exportStream(s.id).stream!.events;
  s.append([{id:'date-evidence',type:'record_requirement_time',recorded_at:now,source_ref:source,requirement_id:'layout-v2',effective_at:'2026-09-20T00:00:00Z'}]);
  const r=build({...s.store.snapshot(s.id),query:s.query});assert.equal(r.context.current_requirements[0].id,'layout-v2');assert.deepEqual(r.context.current_requirements[0].effective_source_ref,source);assert.ok(!r.context.gaps.some(g=>g.code==='unknown_requirement_effective_time'));
  assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0,old.length),old);
  assert.throws(()=>s.append([{id:'date-overwrite',type:'record_requirement_time',recorded_at:now,source_ref:source,requirement_id:'layout-v2',effective_at:'2026-09-21T00:00:00Z'}]),code('INVALID_REFERENCE'));
});
test('future observations, wrong versions and dates without sources fail; log order permits backfilled dates',t=>{
  const s=fixture(t);s.upgrade();replace(s);
  assert.throws(()=>s.append([{id:'future',type:'record_state',recorded_at:now,source_ref:source,state:state('future','new-cr','2026-10-04T00:00:00Z')}]),code('FUTURE_OBSERVATION'));
  assert.throws(()=>s.append([{id:'old-version',type:'record_state',recorded_at:now,source_ref:source,state:state('old','layout-v2')}]),code('INVALID_REFERENCE'));
  const events:Event[]=[{id:'later-record',type:'record_state',recorded_at:now,source_ref:source,state:state('s1','new-cr','2026-09-22T00:00:00Z')},{id:'earlier-record',type:'record_state',recorded_at:'2026-10-02T00:00:00Z',source_ref:source,state:state('s2','new-cr','2026-09-21T00:00:00Z')}];s.append(events);assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(-2),events);
  const req={...s.store.snapshot(s.id).readModule('observatory','layout').requirements[0],id:'no-source',effective_at:now};delete req.effective_source_ref;assert.throws(()=>s.append([{id:'missing-source',type:'record_requirement',recorded_at:now,source_ref:source,requirement:req}]),code('INVALID_DATA'));
});
test('CodePointer replacement and retirement are append-only and remain available in scoped history',t=>{
  const s=fixture(t);s.upgrade();const p=s.store.snapshot(s.id).readModule('observatory','layout').code_pointers[0];
  s.append([{id:'replace-pointer',type:'record_code_pointer',recorded_at:now,source_ref:source,replaces:p.id,pointer:{...p,id:'moved-pointer',path:'Source/Moved.cpp'}}]);
  assert.deepEqual(s.store.snapshot(s.id).readModule('observatory','layout').code_pointers.map(p=>p.id),['moved-pointer']);
  s.append([{id:'retire-pointer',type:'retire_code_pointer',recorded_at:now,source_ref:source,pointer_id:'moved-pointer'}]);assert.equal(s.store.snapshot(s.id).readModule('observatory','layout').code_pointers.length,0);
  const h:any=s.store.history(s.id,{raw_task:'历史 layout-pointer moved-pointer',quote:'历史 layout-pointer moved-pointer',ids:['layout-pointer','moved-pointer']});assert.equal(h.records[0].versions[0].replaced_by,'moved-pointer');assert.equal(h.records[1].versions.at(-1).lifecycle,'retired');
  assert.throws(()=>s.append([{id:'retire-again',type:'retire_code_pointer',recorded_at:now,source_ref:source,pointer_id:'moved-pointer'}]),code('INVALID_REFERENCE'));
});
test('known observation on unknown effective date keeps recorded pass but reports that verification needs recheck',t=>{
  const s=fixture(t);s.upgrade();replace(s,null);const p=state('pass-on-unknown','new-cr');p.verification[0].outcome='passed';s.append([{id:'unknown-effective-pass',type:'record_state',recorded_at:now,source_ref:source,state:p}]);
  const r=build({...s.store.snapshot(s.id),query:s.selected('new-cr')});assert.equal(r.context.current_state[0].verification[0].outcome,'passed');assert.ok(r.context.gaps.some(g=>g.code==='verification_needs_recheck'));
});
test('unknown observation time retains explicit conflict rather than reporting ready',t=>{
  const s=fixture(t);s.upgrade();const record=state('undated-conflict');record.observed_at=null;record.verification=[];record.conflicts_with=['layout-state-v2'];
  s.append([{id:'undated-conflict-event',type:'record_state',recorded_at:now,source_ref:source,state:record}]);const r=build({...s.store.snapshot(s.id),query:s.query});assert.equal(r.context.status,'conflict');assert.ok(r.context.gaps.some(g=>g.code==='current_state_conflict'));assert.ok(r.trace.entries.some(e=>e.id===record.id&&e.decision==='included'));
});
test('new Memory can start in 0.3 while temporal events on a legacy store require an explicit upgrade',t=>{
  const s=fixture(t);assert.throws(()=>s.append([{id:'needs-upgrade',type:'record_state',recorded_at:now,source_ref:source,state:state('needs-upgrade')}]),code('UPGRADE_REQUIRED'));
  const workspace=join(s.dir,'fresh');mkdirSync(workspace);s.store.register('fresh',workspace);const old=s.store.exportStream(s.id).stream!;const catalog=old.events.find(e=>e.type==='define_catalog')!;
  const events:Event[]=[{id:'fresh-catalog',recorded_at:now,type:'define_catalog',source_ref:source,features:catalog.features}];const authorization={...s.auth('write_memory'),project_id:'fresh'};
  const result=s.store.append('fresh',{request_id:'fresh',base_revision:null,authorization,events});assert.equal(s.store.compatibility('fresh').memory_schema,'0.3');
  assert.throws(()=>s.store.append('fresh',{request_id:'future-fresh',base_revision:result.revision,authorization,events:[{...events[0],id:'future-catalog',recorded_at:'3000-01-01T00:00:00Z'}]}),code('FUTURE_EVENT'));
});
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
