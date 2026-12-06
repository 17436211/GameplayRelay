import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,writeFileSync,cpSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fixture,source,state,now,code,fileDigest} from './batch2-helpers.ts';
import {build} from '../src/builder.ts';
import {canonical} from '../src/store.ts';
import type {Event,Requirement,Query} from '../src/model.ts';
type Setup=ReturnType<typeof fixture>;
const memory=(s:Setup)=>s.store.snapshot(s.id).readModule('observatory','layout');
const requirement=(s:Setup,id='layout-v2')=>memory(s).requirements.find(r=>r.id===id)!;
const keyQuery=(s:Setup,key='layout-v1'):Query=>({...s.query,raw_task:'继续',schema_version:'0.4',selection:{project_id:s.id,revision:s.store.snapshot(s.id).revision!,requirement_key:key,source_ref:source}});
const reviews=(s:Setup,key?:string)=>s.store.reviews(s.id,{feature_id:'observatory',module_id:'layout',...(key?{requirement_key:key}:{})});
const revise=(s:Setup,id='layout-v2')=>{const r=requirement(s,id);return{operation:'revise_requirement',requirement_key:r.requirement_key,expected_version_id:id,reason:'TEST ONLY changed behavior',source_ref:source,patch:{statement:r.statement+' Revised.',acceptance:r.acceptance,authority:r.authority,source_ref:source,effective_at:null}};};
function prepare(s:Setup,change:unknown,request_id='synthetic-change') {const plan=s.store.planChange(s.id,{change});return s.store.prepareChange(s.id,{change,plan_id:plan.plan_id,base_revision:plan.base_revision,request_id,authorization:s.auth('write_memory')});}
function commit(s:Setup,change:unknown,request_id='synthetic-change'){const request=prepare(s,change,request_id);s.store.append(s.id,request);return request;}
function related(s:Setup){s.append([
  {id:'joint-decision-event',type:'record_decision',recorded_at:now,source_ref:source,decision:{id:'joint-decision',feature_id:'observatory',module_id:'layout',requirement_ids:['layout-v2','layout-drag'],lifecycle:'active',recorded_status:'TEST ONLY',summary:'Joint constraint',body:'PRIVATE_HISTORY_BODY',source_ref:source}},
  {id:'joint-pointer-event',type:'record_code_pointer',recorded_at:now,source_ref:source,pointer:{id:'joint-pointer',feature_id:'observatory',module_id:'layout',requirement_ids:['layout-v2','layout-drag'],path:'Source/Test.cpp',symbol:'Joint',source_ref:source}}
]);}

test('routing amendment preserves identity, dates and current State; immutable events and stale selection guards survive',t=>{
  const s=fixture(t);s.upgrade();const old=s.store.exportStream(s.id).stream!.events,previous=requirement(s),states=memory(s).states,query=keyQuery(s),before=fileDigest(s.store.root);
  const change={operation:'amend_routing',requirement_key:'layout-v1',expected_version_id:'layout-v2',patch:{concept_groups:[['precise-layout']],min_groups:1},reason:'TEST ONLY remove generic word',source_ref:source};
  const request=prepare(s,change);assert.equal(fileDigest(s.store.root),before);s.store.append(s.id,request);assert.equal(s.store.append(s.id,request).changed,false);
  const current=requirement(s);assert.equal(current.id,previous.id);assert.equal(current.requirement_key,'layout-v1');assert.equal(current.version_number,2);assert.equal(current.effective_at,previous.effective_at);assert.deepEqual(memory(s).states,states);assert.deepEqual(current.concept_groups,[['precise-layout']]);assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0,old.length),old);
  assert.ok(build({...s.store.snapshot(s.id),query}).context.gaps.some(g=>g.code==='stale_selection'));
  const history:any=s.store.history(s.id,{raw_task:'历史 layout-v2',quote:'历史 layout-v2',ids:['layout-v2']});assert.equal(history.records[0].versions.at(-1).source_ref.anchor,source.anchor);
  assert.throws(()=>prepare(s,{...change,patch:{...change.patch,statement:'smuggled'}}),code('INVALID_DATA'));
  const event={...request.events[0],id:'stale-routing'};assert.throws(()=>s.append([event]),code('STALE_ROUTING'));
});

test('content revisions allocate internal IDs, preserve stable keys and surface old failed work without inheriting verification',t=>{
  const s=fixture(t);s.upgrade();s.append([{id:'failed-observation',type:'record_state',recorded_at:now,source_ref:source,state:state('failed-old')}]);const old=s.store.exportStream(s.id).stream!.events;
  const change=revise(s),plan=s.store.planChange(s.id,{change});assert.ok(plan.total>0);const request=commit(s,change);const event=request.events[0];assert.equal(event.type,'replace_requirement');if(event.type!=='replace_requirement')return;
  const result=build({...s.store.snapshot(s.id),query:keyQuery(s)});assert.equal(result.context.schema_version,'0.2');assert.equal(result.context.current_requirements[0].id,event.requirement.id);assert.equal(result.context.current_requirements[0].requirement_key,'layout-v1');assert.equal(result.context.current_state.length,0);assert.ok(result.context.gaps.some(g=>g.code==='verification_not_run'));assert.ok(result.context.gaps.some(g=>g.code==='prior_verification_failed'));assert.ok(!result.trace.reads.some(p=>/events\.json$|(?:^|[\\/])history[\\/]/u.test(p)));assert.equal(result.trace.reads.filter(p=>p.split(/[\\/]/u).includes('modules')).length,1);
  assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0,old.length),old);
  const oldPinned=build({...s.store.snapshot(s.id),query:s.selected('layout-v2')});assert.ok(oldPinned.context.gaps.some(g=>g.code==='invalid_selected_requirement'));
  commit(s,{operation:'review_prior_work',state_id:'failed-old',target_version_id:event.requirement.id,outcome:'confirmed_applicable',reason:'TEST ONLY implementation inspected, no new test',source_ref:source},'review-old-work');
  const reviewed=reviews(s,'layout-v1').items.find(i=>i.record_id==='failed-old')!;assert.equal(reviewed.status,'confirmed_applicable');assert.deepEqual(reviewed.outcomes,['failed']);assert.equal(build({...s.store.snapshot(s.id),query:keyQuery(s)}).context.current_state.length,0);
  const second=commit(s,revise(s,event.requirement.id),'second-revision');assert.equal(second.events[0].type,'replace_requirement');assert.equal(reviews(s,'layout-v1').items.find(i=>i.record_id==='failed-old')!.status,'needs_review');
  const legacy=build({...s.store.snapshot(s.id),query:{...s.query,raw_task:'继续',active_requirement_ref:{id:(second.events[0] as any).requirement.id,source_ref:source}}});assert.equal(legacy.context.schema_version,'0.1');assert.equal(legacy.context.lifecycle,undefined);assert.equal(legacy.context.current_requirements[0].requirement_key,undefined);assert.ok(legacy.context.gaps.some(g=>g.code==='lifecycle_review'));
});

test('joint Decision and Pointer stay visible for B as review summaries; confirmation binds all current endpoints and retirement stays final',t=>{
  const s=fixture(t);s.upgrade();related(s);const replacement=commit(s,revise(s));const id=(replacement.events[0] as any).requirement.id;
  const b=build({...s.store.snapshot(s.id),query:keyQuery(s,'layout-drag')});assert.ok(b.context.lifecycle?.items.some(i=>i.record_id==='joint-decision'&&i.status==='needs_review'));assert.ok(!b.context.decision_refs.some(d=>d.id==='joint-decision'));assert.ok(!JSON.stringify(b).includes('PRIVATE_HISTORY_BODY'));
  const review={operation:'review_association',record_id:'joint-decision',target_version_id:'layout-drag',expected_requirement_ids:['layout-v2','layout-drag'],outcome:'confirmed_applicable',reason:'TEST ONLY reviewed joint constraint',source_ref:source};commit(s,review,'review-joint');assert.ok(build({...s.store.snapshot(s.id),query:keyQuery(s,'layout-drag')}).context.decision_refs.some(d=>d.id==='joint-decision'));
  commit(s,revise(s,id),'replace-again');assert.ok(!build({...s.store.snapshot(s.id),query:keyQuery(s,'layout-drag')}).context.decision_refs.some(d=>d.id==='joint-decision'));
  s.append([{id:'retire-joint',type:'retire_code_pointer',recorded_at:now,source_ref:source,pointer_id:'joint-pointer'}]);assert.ok(!reviews(s).items.some(i=>i.record_id==='joint-pointer'));assert.throws(()=>prepare(s,{...review,record_id:'joint-pointer'}),code('INVALID_REFERENCE'));
  assert.throws(()=>prepare(s,{...review,expected_requirement_ids:['layout-drag']}),code('STALE_ASSOCIATION'));
});

test('successive pointer association reviews update the persisted record for both endpoints', t => {
  const s = fixture(t);
  s.upgrade();
  related(s);
  const replacement = commit(s, revise(s)).events[0];
  assert.equal(replacement.type, 'replace_requirement');
  if (replacement.type !== 'replace_requirement') return;
  const targets = ['layout-drag', replacement.requirement.id];
  for (const target of targets) {
    commit(s, {
      operation: 'review_association', record_id: 'joint-pointer', target_version_id: target,
      expected_requirement_ids: ['layout-v2', 'layout-drag'], outcome: 'confirmed_applicable',
      reason: 'Reviewed this endpoint', source_ref: source,
    }, 'review-' + target);
  }
  const record = s.store.records(s.id, { ids: ['joint-pointer'] }).items[0];
  assert.deepEqual(new Set(record.data.requirement_ids as string[]), new Set(targets));
  const plan = s.store.planCompact(s.id);
  s.store.compact(s.id, { plan_id: plan.plan_id, base_revision: plan.base_revision, authorization: s.auth('manage_project') });
});

test('structured relation reviews pin both endpoints, diagnose cycles and require renewed review after either version changes',t=>{
  const s=fixture(t);s.upgrade();const relation={id:'depends',project_id:s.id,from_version_id:'layout-drag',to_requirement_key:'layout-v1',to_version_id:'layout-v2',kind:'depends_on',source_ref:source};commit(s,{operation:'record_requirement_relation',relation,source_ref:source},'add-relation');
  commit(s,{operation:'record_requirement_relation',relation:{...relation,id:'reverse',from_version_id:'layout-v2',to_requirement_key:'layout-drag',to_version_id:'layout-drag'},source_ref:source},'reverse-relation');assert.ok(reviews(s).items.filter(i=>i.kind==='relation').every(i=>i.cycle));
  const replaced=commit(s,revise(s)),newId=(replaced.events[0] as any).requirement.id;assert.equal(reviews(s,'layout-drag').items.find(i=>i.record_id==='depends')!.status,'needs_review');
  const review={operation:'review_requirement_relation',relation_id:'depends',expected_from_version_id:'layout-drag',expected_to_version_id:'layout-v2',from_version_id:'layout-drag',to_version_id:newId,reason:'TEST ONLY inspected new target',source_ref:source};commit(s,review,'confirm-relation');assert.equal(reviews(s,'layout-drag').items.find(i=>i.record_id==='depends')!.status,'confirmed_applicable');
  assert.throws(()=>prepare(s,review),code('STALE_RELATION'));commit(s,{operation:'retire_requirement_relation',relation_id:'depends',reason:'TEST ONLY removed dependency',source_ref:source},'retire-relation');assert.throws(()=>prepare(s,review),code('INVALID_REFERENCE'));
  assert.throws(()=>prepare(s,{operation:'record_requirement_relation',relation:{...relation,id:'foreign',project_id:'wrong'},source_ref:source}),code('PROJECT_MISMATCH'));
});

test('known obsolete text IDs are diagnostics only; cross Module relations never expand another Module',t=>{
  const s=fixture(t);s.upgrade();const catalog=s.store.snapshot(s.id).manifest!.features;const other=catalog[0].modules.find(m=>m.id!=='layout')!;
  const r=requirement(s);const {requirement_key:_key,version_number:_version,...raw}=r;
  s.append([{id:'external-cr-event',type:'record_requirement',recorded_at:now,source_ref:source,requirement:{...raw,id:'external-cr',module_id:other.id,statement:'Reference layout-v1'}}]);
  commit(s,{operation:'record_requirement_relation',relation:{id:'cross-module',project_id:s.id,from_version_id:'layout-v2',to_requirement_key:'external-cr',to_version_id:'external-cr',kind:'related_to',source_ref:source},source_ref:source});
  const result=build({...s.store.snapshot(s.id),query:keyQuery(s)});assert.ok(result.context.lifecycle?.items.some(i=>i.record_id==='cross-module'));assert.equal(result.trace.reads.filter(p=>p.split(/[\\/]/u).includes('modules')).length,1);
  const list=s.store.reviews(s.id,{feature_id:'observatory',module_id:other.id});assert.ok(list.items.some(i=>i.kind==='text_reference'&&i.from_version_id==='layout-v1'));assert.throws(()=>s.store.reviews(s.id,{feature_id:'observatory',module_id:other.id,requirement_key:'layout-v1'}),code('INVALID_REFERENCE'));
});

test('pending work pagination is revision/scope bound and Context remains byte bounded across repeated replacements',t=>{
  const s=fixture(t);s.upgrade();s.append(Array.from({length:25},(_,i)=>({id:`work-event-${i}`,type:'record_state',recorded_at:now,source_ref:source,state:state(`work-${i}`)})) as Event[]);const plan=s.store.planChange(s.id,{change:revise(s)});assert.ok(plan.next_cursor);commit(s,revise(s));
  const first=reviews(s,'layout-v1');assert.equal(first.items.length,20);assert.ok(first.next_cursor);const second=s.store.reviews(s.id,{feature_id:'observatory',module_id:'layout',requirement_key:'layout-v1',cursor:first.next_cursor});assert.equal(first.items.length+second.items.length,first.total);assert.ok(!second.next_cursor);assert.equal(new Set([...first.items,...second.items].map(i=>i.id)).size,first.total);
  assert.throws(()=>s.store.reviews(s.id,{feature_id:'observatory',module_id:'layout',cursor:first.next_cursor}),code('INVALID_CURSOR'));assert.throws(()=>s.store.reviews(s.id,{feature_id:'observatory',module_id:'layout',max_bytes:512}),code('BUDGET_TOO_SMALL'));
  const built=build({...s.store.snapshot(s.id),query:keyQuery(s),budgetBytes:3200});assert.ok(Buffer.byteLength(JSON.stringify(built.context))<=3200);assert.ok(built.context.lifecycle?built.context.lifecycle.shown<built.context.lifecycle.total:built.context.gaps.some(g=>g.code==='budget_limit'));
  s.append([{id:'module-state',type:'record_state',recorded_at:now,source_ref:source,state:{...state('module-state'),requirement_id:null,verification:[]}}]);assert.throws(()=>s.store.reviews(s.id,{feature_id:'observatory',module_id:'layout',requirement_key:'layout-v1',cursor:first.next_cursor}),code('INVALID_CURSOR'));
});

test('authorization, changed plans, stale revisions, malformed metadata and mixed invalid batches fail without partial publication',t=>{
  const s=fixture(t);s.upgrade();const change=revise(s),plan=s.store.planChange(s.id,{change}),base={change,base_revision:plan.base_revision,plan_id:plan.plan_id,request_id:'guarded',authorization:s.auth('write_memory')},before=fileDigest(s.store.root);
  assert.throws(()=>s.store.prepareChange(s.id,{...base,authorization:s.auth('upgrade_memory')}),code('INVALID_AUTHORIZATION'));assert.throws(()=>s.store.prepareChange(s.id,{...base,change:{...change,reason:'changed'}}),code('STALE_PLAN'));
  const request=s.store.prepareChange(s.id,base);request.events.push({...request.events[0],id:'invalid-later',type:'amend_requirement_routing',requirement_id:'missing'} as any);assert.throws(()=>s.store.append(s.id,request));assert.equal(fileDigest(s.store.root),before);
  const good=prepare(s,change);s.store.append(s.id,good);assert.throws(()=>s.store.append(s.id,{...good,request_id:'not-retry'}),code('STALE_REVISION'));
  const wrong={...keyQuery(s),selection:{...keyQuery(s).selection!,project_id:'foreign'}};assert.ok(build({...s.store.snapshot(s.id),query:wrong}).context.gaps.some(g=>g.code==='selection_project_mismatch'));
});

test('unmodified v0.2.2 snapshot upgrades with exact old facts; old writer rejects Memory 0.3 and protected rollback remains possible',async t=>{
  const s=fixture(t);const meta=JSON.parse(readFileSync(new URL('fixtures/v022/metadata.json',import.meta.url),'utf8'));cpSync(new URL('fixtures/v022/revision',import.meta.url),join(s.projectDir,'revisions',meta.revision),{recursive:true});writeFileSync(join(s.projectDir,'CURRENT'),meta.revision+'\n');
  const origin=JSON.parse(readFileSync(new URL('fixtures/v022-cli/origin.json',import.meta.url),'utf8'));for(const [name,digest]of Object.entries(origin.sha256))assert.equal(createHash('sha256').update(readFileSync(new URL('fixtures/v022-cli/'+name,import.meta.url))).digest('hex'),digest);
  const {Store:OldStore}=await import(new URL('fixtures/v022-cli/store.js',import.meta.url).href);const old=new OldStore(s.store.root);assert.equal(old.snapshot(s.id).manifest.schema_version,'0.2');const events=s.store.exportStream(s.id).stream!.events,before=build({...s.store.snapshot(s.id),query:s.query});const upgraded=s.upgrade();assert.deepEqual(s.store.exportStream(s.id).stream!.events,events);assert.deepEqual(build({...s.store.snapshot(s.id),query:s.query}).context.current_state,before.context.current_state);
  const digest=fileDigest(s.store.root);assert.throws(()=>old.snapshot(s.id));assert.throws(()=>old.append(s.id,{request_id:'old-attempt',base_revision:s.store.snapshot(s.id).revision,authorization:s.auth('write_memory'),events:[{id:'old-attempt',type:'record_state',recorded_at:now,source_ref:source,state:state('old-attempt')}]}));assert.equal(fileDigest(s.store.root),digest);
  s.store.rollbackUpgrade(s.id,{base_revision:upgraded.revision,backup_id:upgraded.backup_id,authorization:s.auth('rollback_upgrade')});assert.equal(s.store.snapshot(s.id).revision,meta.revision);
});

test('compiled CLI prepares incremental change to a file, appends idempotently and queries current review summaries',t=>{
  const s=fixture(t);s.upgrade();const invoke=(cmd:string,input:unknown,more:string[]=[])=>{const file=join(s.dir,'input.json');writeFileSync(file,JSON.stringify(input));const child=spawnSync(process.execPath,['dist/cli.js',cmd,'--store',s.store.root,'--project',s.id,'--input',file,...more],{encoding:'utf8'});return{status:child.status,body:JSON.parse(child.stdout)};};
  const change=revise(s),plan=invoke('change-plan',{change});assert.equal(plan.status,0,JSON.stringify(plan.body));const file=join(s.dir,'append.json'),digest=fileDigest(s.store.root);const prepared=invoke('change-prepare',{change,base_revision:plan.body.base_revision,plan_id:plan.body.plan_id,request_id:'cli-lifecycle',authorization:s.auth('write_memory')},['--out',file]);assert.equal(prepared.status,0,JSON.stringify(prepared.body));assert.equal(prepared.body.events,1);assert.equal(fileDigest(s.store.root),digest);assert.ok(!JSON.stringify(prepared.body).includes('statement'));
  const request=JSON.parse(readFileSync(file,'utf8'));assert.equal(invoke('append',request).status,0);assert.equal(invoke('append',request).body.changed,false);const list=invoke('reviews',{feature_id:'observatory',module_id:'layout'});assert.equal(list.status,0);assert.ok(list.body.total>0);assert.ok(!JSON.stringify(list.body).includes('PRIVATE_HISTORY_BODY'));
});

test('damaged lifecycle projection is rejected; excess relation capacity cannot publish',t=>{
  const s=fixture(t);s.upgrade();commit(s,revise(s));const revision=s.store.snapshot(s.id).revision!;
  {const db=new DatabaseSync(join(s.projectDir,'memory.db'));const revRow=db.prepare('SELECT modules_map_json FROM revisions WHERE revision=?').get(revision) as {modules_map_json:string};const csum=JSON.parse(revRow.modules_map_json)['observatory/layout'];const original=(db.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(csum) as {payload_json:string}).payload_json;const damaged=JSON.parse(original);damaged.lifecycle.items[0].status='confirmed_applicable';db.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(JSON.stringify(damaged),csum);db.close();assert.throws(()=>build({...s.store.snapshot(s.id),query:keyQuery(s)}),code('CORRUPT_STORE'));const db2=new DatabaseSync(join(s.projectDir,'memory.db'));db2.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(original,csum);db2.close();}
  const r=memory(s).requirements.find(r=>r.requirement_key==='layout-v1')!;const events=Array.from({length:2001},(_,i)=>({id:`capacity-event-${i}`,type:'record_requirement_relation',recorded_at:now,source_ref:source,relation:{id:`capacity-relation-${i}`,project_id:s.id,from_version_id:'layout-drag',to_requirement_key:'layout-v1',to_version_id:r.id,kind:'depends_on',source_ref:source}}));assert.throws(()=>s.append(events as Event[]),code('LIFECYCLE_CAPACITY'));assert.equal(s.store.snapshot(s.id).revision,revision);
});

test('unmodified v0.2.1 reader/writer rejects the new schema without changing Memory',async t=>{
  const s=fixture(t);const origin=JSON.parse(readFileSync(new URL('fixtures/v021-cli/origin.json',import.meta.url),'utf8'));for(const [name,digest]of Object.entries(origin.sha256))assert.equal(createHash('sha256').update(readFileSync(new URL('fixtures/v021-cli/'+name,import.meta.url))).digest('hex'),digest);
  const {Store:OldStore}=await import(new URL('fixtures/v021-cli/store.js',import.meta.url).href);const old=new OldStore(s.store.root);assert.equal(old.snapshot(s.id).manifest.schema_version,'0.1');s.upgrade();const digest=fileDigest(s.store.root);assert.throws(()=>old.snapshot(s.id));assert.throws(()=>old.append(s.id,{request_id:'legacy-021',base_revision:s.store.snapshot(s.id).revision,authorization:s.auth('write_memory'),events:[{id:'legacy-021',type:'record_state',recorded_at:now,source_ref:source,state:state('legacy-021')}]}));assert.equal(fileDigest(s.store.root),digest);
});

test('derived lifecycle indexes stop at 8 MiB even when each append and cumulative stream fit their separate limits',t=>{
  const s=fixture(t);s.upgrade();const locator={uri:'fixture:'+('x'.repeat(3992)),anchor:'a'.repeat(2000)};
  const batch=(start:number)=>Array.from({length:700},(_,n)=>{const i=n+start;return{id:`index-event-${i}`,type:'record_requirement_relation',recorded_at:now,source_ref:source,relation:{id:`index-relation-${i}`,project_id:s.id,from_version_id:'layout-drag',to_requirement_key:'layout-v1',to_version_id:'layout-v2',kind:'related_to',source_ref:locator}};}) as Event[];
  const first=batch(0),second=batch(700);assert.ok(Buffer.byteLength(canonical(first))<8*1024*1024);assert.ok(Buffer.byteLength(canonical([...first,...second]))<32*1024*1024);s.append(first);const revision=s.store.snapshot(s.id).revision;assert.throws(()=>s.append(second),code('LIFECYCLE_CAPACITY'));assert.equal(s.store.snapshot(s.id).revision,revision);assert.equal(s.store.reviews(s.id,{feature_id:'observatory',module_id:'layout',kind:'relation'}).total,700);
});
