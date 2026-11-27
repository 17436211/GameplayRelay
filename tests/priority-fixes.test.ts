import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixture,state,source,now,code,fileDigest} from './batch2-helpers.ts';
import {Store,canonical} from '../src/store.ts';
import {build} from '../src/builder.ts';
import {CLI_VERSION,PROJECTION_MIN_CLI_VERSION,PROJECTION_VERSION} from '../src/version.ts';
const cliPath=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
type DateChange = {requirement_id:string;effective_at:string|null;source_ref:{uri:string;anchor:string;quote?:string};reason?:string};
const changes=(date:string|null='2026-09-20T00:00:00Z'):DateChange[]=>[{requirement_id:'layout-v2',effective_at:date,source_ref:source},{requirement_id:'layout-drag',effective_at:date,source_ref:source}];
function prepare(s:ReturnType<typeof fixture>,data=changes(),id='date-batch') {
  const p=s.store.planTimeChanges(s.id,{changes:data});return s.store.prepareTimeChanges(s.id,{request_id:id,base_revision:p.base_revision,plan_id:p.plan_id,changes:data,authorization:s.auth('write_memory')});
}
function invoke(s:ReturnType<typeof fixture>,cmd:string,input?:unknown,more:string[]=[]) {
  const args=[cliPath,cmd,'--store',s.store.root,'--project',s.id];if(input!==undefined){const file=join(s.dir,'cli-input.json');writeFileSync(file,JSON.stringify(input));args.push('--input',file);}args.push(...more);
  const child=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(child.error,undefined);return{status:child.status,body:JSON.parse(child.stdout)};
}
test('direct build warns about pending upgrade even under automatic policy, without writing or reading history',t=>{
  const s=fixture(t);s.store.configureUpgrade(s.id,{automatic:true,authorization:s.auth('configure_upgrade'),entry_confirmation:s.entry});const before=fileDigest(s.store.root);
  const result=build({...s.store.snapshot(s.id),query:s.query});assert.equal(result.context.status,'ready');assert.ok(result.context.gaps.some(g=>g.code==='upgrade_required'&&!g.blocking));assert.equal(fileDigest(s.store.root),before);assert.ok(!result.trace.reads.some(p=>/events.json|history/.test(p)));
  s.store.ensureReady(s.id);assert.ok(!build({...s.store.snapshot(s.id),query:s.query}).context.gaps.some(g=>g.code==='upgrade_required'));
});
test('upgrade and automatic policy require confirmation of the actual installation; wrong entry and unsourced confirmation reject',t=>{
  const s=fixture(t);const plan=s.store.planUpgrade(s.id);assert.equal(plan.required_entry.cli_version,CLI_VERSION);assert.equal(plan.entry_confirmation_required,true);
  const request={base_revision:plan.base_revision,plan_id:plan.plan_id,authorization:s.auth('upgrade_memory')};const before=fileDigest(s.store.root);
  assert.throws(()=>s.store.upgrade(s.id,request),code('ENTRY_CONFIRMATION_REQUIRED'));
  assert.throws(()=>s.store.configureUpgrade(s.id,{automatic:true,authorization:s.auth('configure_upgrade')}),code('ENTRY_CONFIRMATION_REQUIRED'));
  assert.throws(()=>s.store.upgrade(s.id,{...request,entry_confirmation:{...s.entry,cli_path:join(s.dir,'old-install','cli.js')}}),code('ENTRY_NOT_CONFIRMED'));
  assert.throws(()=>s.store.upgrade(s.id,{...request,entry_confirmation:{...s.entry,source_ref:{uri:source.uri,anchor:source.anchor}}}),code('INVALID_DATA'));
  assert.equal(fileDigest(s.store.root),before);assert.equal(s.upgrade().changed,true);
});
test('the unmodified v0.1 writer cannot silently downgrade a guarded migrated store',async t=>{
  const s=fixture(t);const origin=JSON.parse(readFileSync(new URL('fixtures/v01-cli/origin.json',import.meta.url),'utf8'));for(const [name,digest] of Object.entries(origin.sha256))assert.equal(createHash('sha256').update(readFileSync(new URL('fixtures/v01-cli/'+name,import.meta.url))).digest('hex'),digest);
  const {Store:OldStore}=await import(new URL('fixtures/v01-cli/store.js',import.meta.url).href);const old=new OldStore(s.store.root);
  assert.equal(old.snapshot(s.id).manifest.schema_version,'0.1');s.upgrade();const current=s.store.exportStream(s.id);assert.ok(current.stream!.events.some(e=>e.type==='compatibility_guard'));
  const before=fileDigest(s.store.root);assert.throws(()=>old.snapshot(s.id));
  const candidate={schema_version:'0.1',project_id:s.id,events:[...current.stream!.events,{id:'old-client-progress',at:now,type:'record_state',source_ref:source,state:state('old-client')} ]};
  assert.throws(()=>old.write(s.id,{base_revision:current.revision,authorization:s.auth('write_memory'),stream:candidate}));assert.equal(fileDigest(s.store.root),before);assert.equal(s.store.compatibility(s.id).memory_schema,'0.3');
  assert.equal(s.store.snapshot(s.id).manifest!.minimum_cli_version,PROJECTION_MIN_CLI_VERSION);
});
test('original v0.2.1 Memory remains readable with an upgrade gap and migrates without changing passed facts or dates',t=>{
  const s=fixture(t);const meta=JSON.parse(readFileSync(new URL('fixtures/v021/metadata.json',import.meta.url),'utf8'));cpSync(new URL('fixtures/v021/revision',import.meta.url),join(s.projectDir,'revisions',meta.revision),{recursive:true});writeFileSync(join(s.projectDir,'CURRENT'),meta.revision+'\n');
  const old=s.store.exportStream(s.id).stream!;const before=build({...s.store.snapshot(s.id),query:s.query});assert.ok(before.context.gaps.some(g=>g.code==='upgrade_required'));
  s.upgrade();const after=build({...s.store.snapshot(s.id),query:s.query});assert.deepEqual(after.context.current_state,before.context.current_state);assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0,old.events.length),old.events);assert.equal(s.store.snapshot(s.id).manifest!.projection_version,PROJECTION_VERSION);
  const request=prepare(s);s.store.append(s.id,request);assert.ok(!build({...s.store.snapshot(s.id),query:s.query}).context.gaps.some(g=>g.code==='verification_needs_recheck'));
});
test('batch date preview and preparation are readonly, scoped and bounded; one append preserves CR IDs and failure/pass facts',t=>{
  const s=fixture(t);const pass=state('passed');pass.verification[0].outcome='passed';s.append([{id:'passed-event',at:now,type:'record_state',source_ref:source,state:pass}]);s.upgrade();const original=s.store.exportStream(s.id).stream!.events;const digest=fileDigest(s.store.root);
  const plan=s.store.planTimeChanges(s.id,{changes:changes()});assert.equal(plan.changes.length,2);assert.ok(Buffer.byteLength(JSON.stringify(plan))<20000);const request=prepare(s);assert.equal(fileDigest(s.store.root),digest);assert.equal(request.events.length,2);
  const result=s.store.append(s.id,request);assert.equal(s.store.append(s.id,request).changed,false);assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0,original.length),original);
  const built=build({...s.store.snapshot(s.id),query:s.query});assert.equal(built.context.current_requirements[0].id,'layout-v2');assert.equal(built.context.current_state.find(s=>s.id==='passed')!.verification[0].outcome,'passed');assert.ok(!built.context.gaps.some(g=>g.code==='verification_needs_recheck'));assert.equal(result.changed,true);
});
test('date correction references current evidence, retains original source/history and restores evidence without replacing the CR',t=>{
  const s=fixture(t);const pass=state('passed');pass.verification[0].outcome='passed';s.append([{id:'passed-event',at:now,type:'record_state',source_ref:source,state:pass}]);s.upgrade();const wrong=[{requirement_id:'layout-v2',effective_at:'2026-10-04T00:00:00Z',source_ref:source}];s.store.append(s.id,prepare(s,wrong,'wrong-date'));
  assert.equal(build({...s.store.snapshot(s.id),query:s.query}).context.current_state.length,0);
  const correction=[{requirement_id:'layout-v2',effective_at:'2026-09-20T00:00:00Z',source_ref:{...source,anchor:'corrected-date'},reason:'TEST ONLY source clarified the actual date'}];const prepared=prepare(s,correction,'correct-date');assert.equal(prepared.events[0].type,'correct_requirement_time');s.store.append(s.id,prepared);
  const built=build({...s.store.snapshot(s.id),query:s.query});assert.equal(built.context.current_requirements[0].id,'layout-v2');assert.equal(built.context.current_state.find(s=>s.id==='passed')!.verification[0].outcome,'passed');assert.ok(!built.context.gaps.some(g=>g.code==='verification_needs_recheck'));
  const history:any=s.store.history(s.id,{raw_task:'历史 layout-v2',quote:'历史 layout-v2',ids:['layout-v2']});assert.equal(history.records[0].versions.at(-2).record.effective_at,'2026-10-04T00:00:00Z');assert.equal(history.records[0].versions.at(-1).record.effective_at,'2026-09-20T00:00:00Z');assert.equal(history.records[0].versions.at(-1).record.effective_source_ref.anchor,'corrected-date');assert.equal(history.records[0].versions.at(-1).time_correction.reason,correction[0].reason);
  const withdraw=[{requirement_id:'layout-v2',effective_at:null,source_ref:source,reason:'TEST ONLY date was unsupported'}];s.store.append(s.id,prepare(s,withdraw,'withdraw-date'));assert.equal(s.store.snapshot(s.id).readModule('observatory','layout').requirements.find(r=>r.id==='layout-v2')!.effective_at,null);
});
test('invalid batch entries, stale previews, old date evidence, missing reasons and output budget are rejected atomically',t=>{
  const s=fixture(t);s.upgrade();const digest=fileDigest(s.store.root);const data=changes();const plan=s.store.planTimeChanges(s.id,{changes:data});
  assert.throws(()=>s.store.planTimeChanges(s.id,{changes:[...data,data[0]]}),code('DUPLICATE_ID'));assert.throws(()=>s.store.planTimeChanges(s.id,{changes:[{...data[0],requirement_id:'layout-v1'}]}),code('INVALID_REFERENCE'));
  assert.throws(()=>s.store.planTimeChanges(s.id,{changes:[{...data[0],effective_at:'3000-01-01T00:00:00Z'}]}),code('FUTURE_OBSERVATION'));
  assert.throws(()=>s.store.planTimeChanges(s.id,{changes:[{...data[0],source_ref:{...source,uri:'x'.repeat(2000)}}],max_bytes:512}),code('BUDGET_TOO_SMALL'));
  assert.throws(()=>s.store.prepareTimeChanges(s.id,{changes:[{...data[0],effective_at:'2026-09-21T00:00:00Z'}],base_revision:plan.base_revision,plan_id:plan.plan_id,request_id:'changed-date',authorization:s.auth('write_memory')}),code('STALE_PLAN'));assert.equal(fileDigest(s.store.root),digest);
  const prepared=prepare(s);s.store.append(s.id,prepared);assert.throws(()=>s.store.planTimeChanges(s.id,{changes:data}),code('INVALID_DATA'));
  const correction=prepare(s,[{...data[0],effective_at:'2026-09-21T00:00:00Z',reason:'TEST ONLY correction'}],'next-date');s.store.append(s.id,correction);
  const staleEvent={...correction.events[0],id:'stale-evidence'};assert.throws(()=>s.append([staleEvent]),code('STALE_TIME_EVIDENCE'));
});
test('a later invalid event prevents every date in the prepared batch from committing',t=>{
  const s=fixture(t);s.upgrade();const request=prepare(s);const before=fileDigest(s.store.root);(request.events[1] as any).effective_at='3000-01-01T00:00:00Z';assert.throws(()=>s.store.append(s.id,request),code('FUTURE_OBSERVATION'));assert.equal(fileDigest(s.store.root),before);
});
test('compiled CLI time-plan/time-prepare uses file-only append output and safe retries after reviewing the batch',t=>{
  const s=fixture(t);s.upgrade();const data=changes();const before=fileDigest(s.store.root);const plan=invoke(s,'time-plan',{changes:data});assert.equal(plan.status,0);
  const input={changes:data,request_id:'cli-date-batch',base_revision:plan.body.base_revision,plan_id:plan.body.plan_id,authorization:s.auth('write_memory')};const out=join(s.dir,'dates-append.json');const prepared=invoke(s,'time-prepare',input,['--out',out]);assert.equal(prepared.status,0);assert.equal(prepared.body.memory_written,false);assert.equal(fileDigest(s.store.root),before);
  assert.equal(invoke(s,'time-prepare',input,['--out',out]).status,1);const appended=invoke(s,'append',JSON.parse(readFileSync(out,'utf8')));assert.equal(appended.status,0);assert.equal(invoke(s,'append',JSON.parse(readFileSync(out,'utf8'))).body.changed,false);
});
test('legacy automatic policy without entry confirmation is reported even when Memory is already current',t=>{
  const s=fixture(t);s.upgrade();const payload={automatic:true,authorization:s.auth('configure_upgrade'),updated_at:now};const checksum=createHash('sha256').update(canonical(payload)).digest('hex');writeFileSync(join(s.projectDir,'upgrade-policy.json'),canonical({payload,checksum})+'\n');
  const before=fileDigest(s.store.root);assert.throws(()=>s.store.ensureReady(s.id),code('ENTRY_CONFIRMATION_REQUIRED'));assert.equal(fileDigest(s.store.root),before);
  s.store.configureUpgrade(s.id,{automatic:true,authorization:s.auth('configure_upgrade'),entry_confirmation:s.entry});assert.equal(s.store.ensureReady(s.id).upgraded,false);
});
