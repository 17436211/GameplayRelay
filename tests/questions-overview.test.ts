import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,writeFileSync,cpSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fixture,source,state,now,code,fileDigest} from './batch2-helpers.ts';
import {build} from '../src/builder.ts';
import {overviewStats} from '../src/overview.ts';
import type {Event,Query,OverviewRequirement} from '../src/model.ts';
type Setup=ReturnType<typeof fixture>;
const question=(s:Setup,id:string,extra:Record<string,unknown>={})=>({id,project_id:s.id,feature_id:'observatory',module_id:'layout',requirement_key:'layout-v1',requirement_version_id:'layout-v2',text:'TEST ONLY uncertain behavior',blocks_actions:[],source_ref:source,...extra});
const event=(s:Setup,id:string,extra:Record<string,unknown>={})=>({id:'event-'+id,type:'record_question',recorded_at:now,source_ref:source,question:question(s,id,extra)}) as Event;
const query=(s:Setup,action:Query['requested_action']='analyze'):Query=>({...s.query,schema_version:'0.5',raw_task:'继续',requested_action:action,selection:{project_id:s.id,revision:s.store.snapshot(s.id).revision!,requirement_key:'layout-v1',source_ref:source}});
function change(s:Setup,c:unknown,id:string){const p=s.store.planChange(s.id,{change:c});const request=s.store.prepareChange(s.id,{change:c,plan_id:p.plan_id,base_revision:p.base_revision,request_id:id,authorization:s.auth('write_memory')});s.store.append(s.id,request);return request;}
const transition=(id:string,status:string,current_version_id:string|null='layout-v2',expected_status='open')=>({operation:'transition_question',question_id:id,expected_status,status,current_version_id,reason:'TEST ONLY checked conclusion',source_ref:source});
function revise(s:Setup){const r=s.store.snapshot(s.id).readModule('observatory','layout').requirements.find(r=>r.requirement_key==='layout-v1')!;return change(s,{operation:'revise_requirement',requirement_key:r.requirement_key,expected_version_id:r.id,reason:'TEST ONLY changed scope',source_ref:source,patch:{statement:r.statement+' Revised',acceptance:r.acceptance,authority:r.authority,source_ref:source,effective_at:null}},'revision-'+r.id);}

test('questions retain creation evidence, close and reopen by append; failures are atomic',t=>{
 const s=fixture(t);s.upgrade();const old=s.store.exportStream(s.id).stream!.events;s.append([event(s,'question')]);
 change(s,transition('question','resolved'),'close');let row=s.store.questions(s.id,{status:'all'}).items[0];assert.equal(row.status,'resolved');assert.equal(row.requirement_version_id,'layout-v2');assert.equal(row.resolution?.source_ref.anchor,source.anchor);assert.equal(s.store.questions(s.id,{}).total,0);
 change(s,transition('question','open','layout-v2','resolved'),'reopen');assert.equal(s.store.questions(s.id,{}).items[0].status,'open');const digest=fileDigest(s.store.root);
 assert.throws(()=>change(s,transition('question','open'),'already-open'),code('INVALID_TRANSITION'));
 assert.throws(()=>s.append([event(s,'valid'),event(s,'foreign',{project_id:'wrong'})]),code('PROJECT_MISMATCH'));assert.equal(fileDigest(s.store.root),digest);
 assert.deepEqual(s.store.exportStream(s.id).stream!.events.slice(0,old.length),old);
 const h:any=s.store.history(s.id,{raw_task:'历史 question',quote:'历史 question',ids:['question']});assert.equal(h.records[0].versions.length,3);
});

test('questions validate scope, current identity, authorization and malformed filters',t=>{
 const s=fixture(t);s.upgrade();for(const [extra,error]of [[{module_id:'missing'},'INVALID_SCOPE'],[{requirement_version_id:'layout-v1'},'INVALID_REFERENCE'],[{requirement_key:null},'INVALID_REFERENCE'],[{blocks_actions:['analyze']},'INVALID_DATA'],[{source_ref:{uri:'x'}},'INVALID_DATA']] as const)assert.throws(()=>s.append([event(s,'bad',extra)]),code(error));
 assert.throws(()=>s.store.append(s.id,{request_id:'wrong-auth',base_revision:s.store.snapshot(s.id).revision,authorization:s.auth('upgrade_memory'),events:[event(s,'bad')]}),code('INVALID_AUTHORIZATION'));
 for(const input of [{feature_id:''},{module_id:null},{requirement_key:[]},{module_id:'layout'},{feature_id:'foreign'}])assert.throws(()=>s.store.questions(s.id,input));
 assert.throws(()=>s.store.overview(s.id,{feature_id:''}));
});

test('replacement retains questions and flags closed conclusions for recheck without inheriting tests',t=>{
 const s=fixture(t);s.upgrade();s.append([event(s,'open'),event(s,'closed')]);change(s,transition('closed','resolved'),'close');const replaced=revise(s);const newId=(replaced.events[0] as any).requirement.id;
 const rows=s.store.questions(s.id,{status:'attention'}).items;assert.equal(rows.length,2);assert.ok(rows.every(q=>q.version_changed&&q.current_version_id===newId));assert.equal(rows.find(q=>q.id==='closed')!.status,'resolved');
 assert.throws(()=>change(s,transition('open','resolved'),'stale-close'),code('STALE_QUESTION'));change(s,transition('open','resolved',newId),'close-current');assert.equal(s.store.questions(s.id,{status:'all'}).items.find(q=>q.id==='open')!.version_changed,false);
 const built=build({...s.store.snapshot(s.id),query:query(s)});assert.ok(built.context.gaps.some(g=>g.code==='question_version_changed'));assert.equal(built.context.current_state.length,0);assert.ok(built.context.gaps.some(g=>g.code==='verification_not_run'));
});

test('only relevant open action blockers gate build, including blockers beyond the inline limit and old queries',t=>{
 const s=fixture(t);s.upgrade();s.append([event(s,'a'),event(s,'b'),event(s,'c'),event(s,'z',{blocks_actions:['edit']}),event(s,'other',{requirement_key:'layout-drag',requirement_version_id:'layout-drag',blocks_actions:['verify']})]);
 const analysis=build({...s.store.snapshot(s.id),query:query(s)});assert.equal(analysis.context.status,'ready');assert.equal(analysis.context.questions?.total,4);assert.equal(analysis.context.questions?.shown,3);
 const edit=build({...s.store.snapshot(s.id),query:query(s,'edit')});assert.equal(edit.context.status,'incomplete');assert.equal(edit.context.questions?.blocking,1);assert.equal(edit.context.schema_version,'0.3');assert.equal(edit.trace.reads.filter(p=>p.split(/[\\/]/u).includes('modules')).length,1);assert.ok(!edit.trace.reads.some(p=>/events\.json$|(?:^|[\\/])history[\\/]/u.test(p)));
 const legacy=build({...s.store.snapshot(s.id),query:{...query(s,'edit'),schema_version:'0.4'}});assert.equal(legacy.context.questions,undefined);assert.equal(legacy.context.status,'incomplete');assert.ok(legacy.context.gaps.some(g=>g.code==='pending_questions'&&g.blocking));
 const bounded=build({...s.store.snapshot(s.id),query:query(s,'edit'),budgetBytes:2400});assert.ok(Buffer.byteLength(JSON.stringify(bounded.context))<=2400);assert.notEqual(bounded.context.status,'ready');
 change(s,transition('z','dismissed'),'dismiss');assert.equal(build({...s.store.snapshot(s.id),query:query(s,'edit')}).context.status,'ready');
});

test('project and Feature questions apply to descendants; bounded pages pin scope and revision',t=>{
 const s=fixture(t);s.upgrade();s.append([event(s,'project',{feature_id:null,module_id:null,requirement_key:null,requirement_version_id:null}),event(s,'feature',{module_id:null,requirement_key:null,requirement_version_id:null}),...Array.from({length:24},(_,i)=>event(s,`q-${i}`))]);
 const input={feature_id:'observatory',module_id:'layout',max_bytes:16384};const page=s.store.questions(s.id,input);assert.ok(page.next_cursor);assert.ok(Buffer.byteLength(JSON.stringify(page))<=16384);const next=s.store.questions(s.id,{...input,cursor:page.next_cursor});assert.equal(page.items.length+next.items.length,26);assert.equal(new Set([...page.items,...next.items].map(q=>q.id)).size,26);assert.ok(page.reads.every(p=>!p.split(/[\\/]/u).includes('modules')&&!/events\.json$|(?:^|[\\/])history[\\/]/u.test(p)));
 assert.throws(()=>s.store.questions(s.id,{cursor:page.next_cursor}),code('INVALID_CURSOR'));s.append([event(s,'new')]);assert.throws(()=>s.store.questions(s.id,{...input,cursor:page.next_cursor}),code('INVALID_CURSOR'));
 const other=s.store.snapshot(s.id).manifest!.features[0].modules.find(m=>m.id!=='layout')!.id;assert.equal(s.store.questions(s.id,{feature_id:'observatory',module_id:other}).total,2);
 assert.throws(()=>s.store.questions(s.id,{max_bytes:512}),code('BUDGET_TOO_SMALL'));
});

test('overview covers eight modules and eighty CRs with bounded drilldown and no Module or history reads',t=>{
 const s=fixture(t);s.upgrade();const stream=s.store.exportStream(s.id).stream!;const catalog=structuredClone(s.store.snapshot(s.id).manifest!.features);const feature=catalog[0];const template=structuredClone(s.store.snapshot(s.id).readModule('observatory','layout').requirements[0]);
 // Separate fixture stream: preserve event prefix, add modules through the supported catalog event.
 const additions=Array.from({length:Math.max(0,8-feature.modules.length)},(_,i)=>({...feature.modules[0],id:`extra-${i}`,name:`Extra ${i}`}));feature.modules.push(...additions);
 const events:Event[]=[{id:'eight-modules',type:'define_catalog',recorded_at:now,source_ref:source,features:catalog}];
 for(let i=0;i<80;i++){const {requirement_key:_k,version_number:_v,...raw}=template;events.push({id:`cr-event-${i}`,type:'record_requirement',recorded_at:now,source_ref:source,requirement:{...raw,id:`synthetic-cr-${i}`,module_id:feature.modules[i%8].id,statement:'TEST ONLY summary '+i}} as Event);}
 // Catalog representation is checked by the real compiler.
 s.append(events);const root=s.store.overview(s.id,{});assert.ok((root.counts as Record<string,any>).current_requirements>=80);const modules=s.store.overview(s.id,{feature_id:'observatory'});assert.equal(modules.items.length,8);assert.ok(modules.reads.every(p=>!p.split(/[\\/]/u).includes('modules')&&!/events\.json$|(?:^|[\\/])history[\\/]/u.test(p)));
 const crs=s.store.overview(s.id,{feature_id:'observatory',module_id:'layout',max_bytes:4000});assert.ok(crs.next_cursor);assert.ok(Buffer.byteLength(JSON.stringify(crs))<=4000);const second=s.store.overview(s.id,{feature_id:'observatory',module_id:'layout',max_bytes:4000,cursor:crs.next_cursor});assert.equal(second.as_of,crs.as_of);assert.notEqual(second.items[0].id,crs.items[0].id);assert.throws(()=>s.store.overview(s.id,{feature_id:'observatory',cursor:crs.next_cursor}),code('INVALID_CURSOR'));
 assert.ok(!JSON.stringify(root).includes(template.statement));assert.ok(!JSON.stringify(root).includes('verification_status'));
});

test('overview shares evidence rules: failed, unknown, conflicting, expired and replaced evidence never count as current passed',t=>{
 const row:OverviewRequirement={id:'cr',requirement_key:'cr',version_number:1,feature_id:'f',module_id:'m',excerpt:'x',excerpt_truncated:false,effective_at:'2026-01-01T00:00:00Z',criterion_ids:['size'],states:[state('pass','cr',now)],pending_reviews:0,needs_changes:0,invalid_associations:0,prior_work:0};const time=Date.parse('2026-10-10T00:00:00Z');
 assert.equal(overviewStats(row,time).verification_failed,1);assert.equal(overviewStats(row,time).verified_requirements,0);row.states[0].verification[0].outcome='passed';assert.equal(overviewStats(row,time).verified_requirements,1);
 row.effective_at=null;assert.equal(overviewStats(row,time).verified_requirements,0);row.effective_at='2026-01-01T00:00:00Z';row.states[0].valid_until='2026-10-11T00:00:00Z';assert.equal(overviewStats(row,time).verified_requirements,1);assert.equal(overviewStats(row,time+86400000).verified_requirements,0);
 delete row.states[0].valid_until;row.states.push(state('fail','cr',now));assert.equal(overviewStats(row,time).conflicted_requirements,1);assert.equal(overviewStats(row,time).verified_requirements,0);row.states=[state('unknown','cr',null)];assert.equal(overviewStats(row,time).verification_failed,1);assert.equal(overviewStats(row,time).verified_requirements,0);
 const s=fixture(t);s.upgrade();s.append([{id:'failed-event',type:'record_state',recorded_at:now,source_ref:source,state:state('failed')}]);assert.ok(build({...s.store.snapshot(s.id),query:query(s)}).context.gaps.some(g=>g.code==='verification_failed'));assert.equal((s.store.overview(s.id,{feature_id:'observatory',module_id:'layout'}).items.find(r=>r.id==='layout-v2')!.counts as any).verification_failed,1);
 revise(s);const stats:any=s.store.overview(s.id,{feature_id:'observatory',module_id:'layout'}).items.find(r=>r.requirement_key==='layout-v1')!.counts;assert.equal(stats.verified_requirements,0);assert.equal(stats.current_state_records,0);assert.ok(stats.prior_work>0);
});

test('fixed v0.3.0 upgrades without history edits, old CLI refuses new projection, rollback is protected',async t=>{
 const s=fixture(t);const meta=JSON.parse(readFileSync(new URL('fixtures/v030/metadata.json',import.meta.url),'utf8'));cpSync(new URL('fixtures/v030/revision',import.meta.url),join(s.projectDir,'revisions',meta.revision),{recursive:true});writeFileSync(join(s.projectDir,'CURRENT'),meta.revision+'\n');
 const origin=JSON.parse(readFileSync(new URL('fixtures/v030-cli/origin.json',import.meta.url),'utf8'));for(const [name,digest]of Object.entries(origin.sha256))assert.equal(createHash('sha256').update(readFileSync(new URL('fixtures/v030-cli/'+name,import.meta.url))).digest('hex'),digest);
 const {Store:OldStore}=await import(new URL('fixtures/v030-cli/store.js',import.meta.url).href);const old=new OldStore(s.store.root);assert.equal(old.snapshot(s.id).manifest.projection_version,'memory-0.3.0');const events=s.store.exportStream(s.id).stream!.events;
 assert.throws(()=>s.store.overview(s.id,{}),code('UPGRADE_REQUIRED'));assert.ok(build({...s.store.snapshot(s.id),query:query(s)}).context.gaps.some(g=>g.code==='upgrade_required'));const upgraded=s.upgrade();assert.deepEqual(s.store.exportStream(s.id).stream!.events,events);const digest=fileDigest(s.store.root);assert.throws(()=>old.snapshot(s.id));assert.throws(()=>old.append(s.id,{request_id:'old-write',base_revision:upgraded.revision,authorization:s.auth('write_memory'),events:[event(s,'old')]}));assert.equal(fileDigest(s.store.root),digest);
 s.store.rollbackUpgrade(s.id,{base_revision:upgraded.revision,backup_id:upgraded.backup_id,authorization:s.auth('rollback_upgrade')});assert.equal(s.store.snapshot(s.id).revision,meta.revision);const again=s.upgrade();s.append([event(s,'new')]);assert.throws(()=>s.store.rollbackUpgrade(s.id,{base_revision:again.revision,backup_id:again.backup_id,authorization:s.auth('rollback_upgrade')}));
});

test('corrupt summary indexes are rejected and capacity failure leaves the visible revision unchanged',t=>{
 const s=fixture(t);s.upgrade();const revision=s.store.snapshot(s.id).revision!;for(const name of ['overview','questions'] as const){const db=new DatabaseSync(join(s.projectDir,'memory.db'));const revRow=db.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(revision) as {derived_map_json:string};const csum=JSON.parse(revRow.derived_map_json)[name];const original=(db.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(csum) as {payload_json:string}).payload_json;const data=name==='questions'?[{id:'fake'}]:{...JSON.parse(original),project_id:'fake'};db.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(JSON.stringify(data),csum);db.close();assert.throws(()=>s.store[name](s.id,{}),code('CORRUPT_STORE'));const db2=new DatabaseSync(join(s.projectDir,'memory.db'));db2.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(original,csum);db2.close();}
 assert.throws(()=>s.append(Array.from({length:2001},(_,i)=>event(s,`q${i}`))),code('QUESTION_CAPACITY'));assert.equal(s.store.snapshot(s.id).revision,revision);
});

test('compiled CLI creates questions via plan/prepare/append and serves overview flags',t=>{
 const s=fixture(t);s.upgrade();const invoke=(args:string[])=>{const child=spawnSync(process.execPath,['dist/cli.js',...args,'--store',s.store.root,'--project',s.id],{encoding:'utf8'});assert.equal(child.status,0,child.stdout+child.stderr);return JSON.parse(child.stdout);};
 const c={operation:'record_question',question:question(s,'cli-question'),source_ref:source},input=join(s.dir,'input.json'),out=join(s.dir,'append.json');writeFileSync(input,JSON.stringify({change:c}));const plan=invoke(['change-plan','--input',input]);writeFileSync(input,JSON.stringify({change:c,plan_id:plan.plan_id,base_revision:plan.base_revision,request_id:'cli-question',authorization:s.auth('write_memory')}));invoke(['change-prepare','--input',input,'--out',out]);invoke(['append','--input',out]);assert.equal(invoke(['questions']).total,1);assert.ok(invoke(['overview','--feature','observatory','--module','layout']).counts.current_requirements>0);
});


test('question identities cannot overwrite other records in either order, including case aliases',t=>{
 const s=fixture(t);s.upgrade();const original=fileDigest(s.store.root);
 for(const id of ['layout-v2','LAYOUT-V2'])assert.throws(()=>s.append([event(s,id)]),code('DUPLICATE_ID'));
 assert.equal(fileDigest(s.store.root),original);s.append([event(s,'question-identity')]);const digest=fileDigest(s.store.root);
 for(const id of ['question-identity','QUESTION-IDENTITY']){
   assert.throws(()=>s.append([{id:'state-collision-'+id,type:'record_state',recorded_at:now,source_ref:source,state:state(id)}]),code('DUPLICATE_ID'));
   assert.throws(()=>s.append([event(s,id)]));
 }
 assert.equal(fileDigest(s.store.root),digest);
});

test('overview counts ancestor questions once at parent scope and exposes version recheck after revision',t=>{
 const s=fixture(t);s.upgrade();s.append([event(s,'global',{feature_id:null,module_id:null,requirement_key:null,requirement_version_id:null}),event(s,'scoped')]);
 const before=s.store.overview(s.id,{feature_id:'observatory'});assert.equal((before.counts as any).open_questions,2);
 assert.equal((before.items.find(i=>i.id==='layout')!.counts as any).open_questions,2);
 assert.ok(before.items.filter(i=>i.id!=='layout').every(i=>(i.counts as any).open_questions===1));
 change(s,transition('scoped','resolved'),'close-scoped');revise(s);
 const after=s.store.overview(s.id,{feature_id:'observatory'});assert.equal((after.counts as any).open_questions,1);assert.equal((after.counts as any).questions_needing_recheck,1);
});
