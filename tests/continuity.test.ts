import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {writeFileSync,readFileSync,cpSync,symlinkSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {Store} from '../src/store.ts';
import {bytes} from '../src/model.ts';
import {fixture,source,now,code} from './batch2-helpers.ts';
import type {Knowledge,TaskCheckpoint,ScopedDecision,CaptureReview} from '../src/continuity-model.ts';
type Setup=ReturnType<typeof fixture>;
const capture=(changed:string[]=[]):CaptureReview=>Object.fromEntries(['requirements','states','decisions','questions','knowledge','pointers'].map(k=>[k,{status:changed.includes(k)?'changed':'unchanged',reason:'TEST ONLY reviewed session content'}])) as CaptureReview;
const common=(id:string)=>({id,summary:'TEST ONLY '+id,scopes:[],requirement_refs:[],source_ref:source,code_refs:[]});
const knowledge=(id='knowledge'):Knowledge=>({...common(id),summary:'观测站第3关采样配置切换采用共享输入路由',kind:'capability',body:'共享输入路由由 InputRouter 驱动；不同模块可以复用。',applies_when:['单玩家本地界面'],not_for:['网络多人同步'],aliases:[],evidence:{kind:'user_confirmed',source_ref:source,observed_at:null}});
const decision=(id='decision'):ScopedDecision=>({...common(id),summary:'禁止在视图中直接处理输入',status:'accepted',rationale:'统一路由保证输入只消费一次。',alternatives:['每个视图分别绑定输入：拒绝，因为会重复消费']});
const task=(id='task'):TaskCheckpoint=>({...common(id),summary:'恢复采样配置切换',status:'active',goal:'修复观测站第三关采样配置切换',last_completed:['已定位 InputRouter 重复消费'],in_progress:'尚未修改代码',next_action:'核对共享输入路由的消费标志',preconditions:['先读取已确认决策'],record_refs:[],capture:capture()});
function prepare(s:Setup,changes:unknown[],id='batch',extra:Record<string,unknown>={}){return s.store.prepare(s.id,{request_id:id,base_revision:s.store.snapshot(s.id).revision,authorization:s.auth('write_memory'),changes,...extra});}
function seed(s:Setup){s.upgrade();const k=knowledge(),d=decision(),t=task();t.record_refs=[{id:k.id,version:1},{id:d.id,version:1}];t.capture=capture(['knowledge','decisions']);const p=prepare(s,[{type:'put_knowledge',expected_version:null,knowledge:k,source_ref:source},{type:'put_scoped_decision',expected_version:null,decision:d,source_ref:source},{type:'put_task',expected_version:null,task:t,source_ref:source},{type:'select_task',task_id:t.id,expected_task_id:null,source_ref:source}]);s.store.append(s.id,p);return {k,d,t,p};}

test('W01/W02/W03: one prepared capture restores knowledge, decision and handoff with original sources; replay is idempotent',t=>{
 const s=fixture(t),{p}=seed(s),before=s.store.snapshot(s.id).revision;const res:any=new Store(s.store.root).resume(s.id,{});
 assert.equal(res.task.id,'task');assert.equal(res.task.data.next_action,task().next_action);assert.equal(res.required_records.find((r:any)=>r.id==='decision').data.rationale,decision().rationale);assert.deepEqual(res.required_records.find((r:any)=>r.id==='knowledge').data.not_for,['网络多人同步']);assert.equal(res.shared.sources[res.task.source_ref_id].uri,source.uri);assert.equal(res.ready_for_requested_action,true);assert.equal(res.execution_authority,false);
 assert.ok(res.reads.every((p:string)=>!p.split(/[\\/]/u).includes('history')&&!p.endsWith('events.json')&&!p.split(/[\\/]/u).includes('modules')));assert.ok(bytes(res)<=20000);
 assert.equal(res.read_root,s.projectDir);assert.ok(res.reads.includes('memory.db'));assert.ok(res.logical_reads.includes('index:continuity'));assert.ok(res.logical_reads.includes('record:task'));
 assert.equal(s.store.append(s.id,p).changed,false);assert.equal(s.store.snapshot(s.id).revision,before);
 const bad=structuredClone(p);bad.request_id='invalid-batch';bad.base_revision=before;(bad.events[0] as any).knowledge.id='new-valid';(bad.events[1] as any).decision.scopes=[{feature_id:'foreign',module_id:null}];bad.events.forEach((e,i)=>e.id='bad-'+i);
 assert.throws(()=>s.store.append(s.id,bad),code('INVALID_SCOPE'));assert.equal(s.store.snapshot(s.id).revision,before);assert.deepEqual(s.store.records(s.id,{ids:['new-valid']}).missing,['new-valid']);
});

test('capture review rejects missing categories, false completeness, missing authorization and future evidence',t=>{
 const s=fixture(t);s.upgrade();const t1=task();delete (t1.capture as any).decisions;assert.throws(()=>prepare(s,[{type:'put_task',expected_version:null,task:t1,source_ref:source}]));
 const t2=task();t2.capture.decisions.status='changed';assert.throws(()=>prepare(s,[{type:'put_task',expected_version:null,task:t2,source_ref:source}]),code('CAPTURE_MISMATCH'));
 const k=knowledge();k.evidence={kind:'tested',source_ref:source,observed_at:null};assert.throws(()=>prepare(s,[{type:'put_knowledge',expected_version:null,knowledge:k,source_ref:source}]),code('INVALID_DATE'));
 k.evidence.observed_at='2999-01-01T00:00:00Z';assert.throws(()=>prepare(s,[{type:'put_knowledge',expected_version:null,knowledge:k,source_ref:source}]),code('INVALID_DATE'));
 assert.throws(()=>prepare(s,[], 'bad', {authorization:s.auth('upgrade_memory')}),code('INVALID_AUTHORIZATION'));
});

test('W03/W04: interrupted publication and concurrent handoffs preserve whole revisions and both tasks after reconciliation',t=>{
 const s=fixture(t);seed(s);const before=s.store.snapshot(s.id).revision;
 const change=(id:string)=>[{type:'put_task',expected_version:null,task:task(id),source_ref:source}];
 const a=prepare(s,change('task-a'),'concurrent-a'),b=prepare(s,change('task-b'),'concurrent-b');
 s.store.beforeCommit=()=>{throw Error('TEST ONLY interrupted publication');};assert.throws(()=>s.store.append(s.id,a),/interrupted/);assert.equal(s.store.snapshot(s.id).revision,before);assert.deepEqual(s.store.records(s.id,{ids:['task-a']}).missing,['task-a']);delete s.store.beforeCommit;
 s.store.append(s.id,a);assert.throws(()=>s.store.append(s.id,b),code('STALE_REVISION'));assert.equal(s.store.append(s.id,a).changed,false);
 const merged=prepare(s,change('task-b'),'reconciled-b');s.store.append(s.id,merged);assert.equal(s.store.tasks(s.id,{}).total,3);assert.equal((s.store.resume(s.id,{}) as any).task.id,'task');
});

test('V01: requirement revision exposes stale task links, closed-question recheck and no inherited pass',t=>{
 const s=fixture(t);seed(s);const ta=task();ta.requirement_refs=[{key:'layout-v1',version_id:'layout-v2'}];s.store.append(s.id,prepare(s,[{type:'put_task',expected_version:1,task:ta,source_ref:source}],'bind'));
 const r=s.store.snapshot(s.id).readModule('observatory','layout').requirements.find(r=>r.id==='layout-v2')!;
 const {requirement_key:_k,version_number:_v,...raw}=r;
 s.append([{id:'revise',type:'replace_requirement',recorded_at:now,source_ref:source,replaces:'layout-v2',requirement:{...raw,id:'layout-v3',statement:'TEST ONLY revised requirement',effective_at:null}}]);
 const resumed:any=s.store.resume(s.id,{requested_action:'edit'});assert.equal(resumed.ready_for_requested_action,false);assert.ok(resumed.gaps.some((g:any)=>g.code==='requirement_changed'));assert.ok(resumed.required_records.some((r:any)=>r.id==='layout-v3'));assert.ok(!resumed.verification.some((v:any)=>v.completion_supported));
});

test('R01/R02/K01: project search bypasses Feature gates and normalizes numeric paraphrases; candidates carry no execution authority',t=>{
 const s=fixture(t);seed(s);
 for(const query of ['分析轨道观测站采样器第 3 关采样配置切换问题','分析轨道观测站采样器第三关采样配置切换问题','分析观测站第三关页面换样式的问题','InputRouter 在别的模块能共用吗']){const page=s.store.discover(s.id,{query});assert.ok(page.items.slice(0,5).some(r=>r.id==='knowledge'),query);assert.ok(page.items.every(r=>r.execution_authority===false));assert.ok(page.reads.every(p=>!p.split(/[\\/]/u).includes('records')&&!p.split(/[\\/]/u).includes('modules')&&!p.split(/[\\/]/u).includes('history')&&!p.endsWith('events.json')));}
 const missing=s.store.discover(s.id,{query:'海底珊瑚天文望远镜'});assert.equal(missing.total,0);assert.equal(missing.status,'no_match');
 const detail=s.store.records(s.id,{ids:['knowledge']});assert.equal((detail.items[0].data.evidence as any).kind,'user_confirmed');assert.deepEqual(detail.items[0].data.not_for,['网络多人同步']);
});

test('H01/H02/H03: independent task cursor survives restart and unrelated task writes, requires explicit switch, and supports next checkpoint',t=>{
 const s=fixture(t);seed(s);const b=task('task-b');b.goal='排查计分';b.record_refs=[];
 s.store.append(s.id,prepare(s,[{type:'put_task',expected_version:null,task:b,source_ref:source}],'task-b'));
 assert.equal((new Store(s.store.root).resume(s.id,{}) as any).task.id,'task');
 s.store.append(s.id,prepare(s,[{type:'select_task',expected_task_id:'task',task_id:'task-b',source_ref:source}],'switch'));
 assert.equal((s.store.resume(s.id,{}) as any).task.data.goal,'排查计分');
 assert.throws(()=>prepare(s,[{type:'select_task',expected_task_id:'task',task_id:'task-b',source_ref:source}],'stale'),code('STALE_TASK'));
 b.last_completed=['已检查计分入口'];b.next_action='添加失败回归';s.store.append(s.id,prepare(s,[{type:'put_task',expected_version:1,task:b,source_ref:source}],'checkpoint-b'));
 assert.equal((new Store(s.store.root).resume(s.id,{}) as any).task.data.next_action,'添加失败回归');
 s.store.append(s.id,prepare(s,[{type:'select_task',expected_task_id:'task-b',task_id:null,source_ref:source}],'clear'));
 assert.equal((s.store.resume(s.id,{}) as any).status,'task_selection_required');assert.equal(s.store.tasks(s.id,{}).total,2);
});

test('R03/V01: decision supersession independently restores the replacement and never treats stale checkpoint as ready',t=>{
 const s=fixture(t);seed(s);const d=decision('new-decision');d.summary='统一在路由器消费';s.store.append(s.id,prepare(s,[{type:'put_scoped_decision',expected_version:null,decision:d,supersedes:'decision',source_ref:source}],'supersede'));
 const res:any=s.store.resume(s.id,{requested_action:'edit'});assert.equal(res.ready_for_requested_action,false);assert.ok(res.gaps.some((g:any)=>g.code==='record_changed'));assert.ok(res.required_records.some((r:any)=>r.id==='new-decision'));assert.equal(res.required_records.find((r:any)=>r.id==='decision').lifecycle,'superseded');assert.ok(!s.store.discover(s.id,{query:'禁止视图输入'}).items.some(r=>r.id==='decision'));
});

test('V02: code baselines are real hashes; changed, missing and symlink paths require recheck',t=>{
 const s=fixture(t);s.upgrade();writeFileSync(join(s.workspace,'router.cpp'),'bool consumed = false;');const k=knowledge(),ta=task();k.code_refs=[{path:'router.cpp',symbol:'consumed',sha256:null,observed_at:null}];ta.capture=capture(['knowledge']);ta.record_refs=[{id:k.id,version:1}];
 const p=prepare(s,[{type:'put_knowledge',expected_version:null,knowledge:k,source_ref:source},{type:'put_task',expected_version:null,task:ta,source_ref:source},{type:'select_task',expected_task_id:null,task_id:ta.id,source_ref:source}],'baseline',{capture_code_baselines:true});s.store.append(s.id,p);
 let r:any=s.store.resume(s.id,{});assert.equal(r.code_baselines[0].baseline.status,'unchanged');assert.match(r.code_baselines[0].baseline.sha256,/^[a-f0-9]{64}$/);
 writeFileSync(join(s.workspace,'router.cpp'),'bool consumed = true;');r=s.store.resume(s.id,{requested_action:'edit'});assert.equal(r.code_baselines[0].baseline.status,'changed');assert.equal(r.ready_for_requested_action,false);
 let linked=false;try{symlinkSync(join(s.workspace,'router.cpp'),join(s.workspace,'link.cpp'));linked=true;}catch(e){if((e as NodeJS.ErrnoException).code!=='EPERM')throw e;}if(linked){const other=knowledge('other');other.code_refs=[{path:'link.cpp',symbol:'consumed',sha256:null,observed_at:null}];assert.throws(()=>prepare(s,[{type:'put_knowledge',expected_version:null,knowledge:other,source_ref:source}],'symlink',{capture_code_baselines:true}));}
 rmSync(join(s.workspace,'router.cpp'));r=s.store.resume(s.id,{});assert.equal(r.code_baselines[0].baseline.status,'unavailable');assert.ok(r.gaps.some((g:any)=>g.code==='code_unavailable'&&g.blocking));
 ta.record_refs=[{id:k.id,version:2}];s.store.append(s.id,prepare(s,[{type:'put_knowledge',expected_version:1,knowledge:k,source_ref:source},{type:'put_task',expected_version:1,task:ta,source_ref:source}],'unknown-baseline'));
 r=s.store.resume(s.id,{});assert.equal(r.code_baselines[0].baseline.status,'unknown');assert.ok(r.gaps.some((g:any)=>g.code==='code_unknown'));
});

test('Q01: open blockers are action specific; capture incompleteness remains explicit',t=>{
 const s=fixture(t);seed(s);const q={id:'question',project_id:s.id,feature_id:null,module_id:null,requirement_key:null,requirement_version_id:null,text:'需确认跨平台输入优先级',blocks_actions:['edit'],source_ref:source};s.store.append(s.id,prepare(s,[{type:'record_question',question:q,source_ref:source}],'question'));
 assert.equal((s.store.resume(s.id,{requested_action:'analyze'}) as any).ready_for_requested_action,true);assert.equal((s.store.resume(s.id,{requested_action:'edit'}) as any).ready_for_requested_action,false);
 const ta=task();ta.capture.states={status:'incomplete',reason:'当前代码尚未核对'};s.store.append(s.id,prepare(s,[{type:'put_task',expected_version:1,task:ta,source_ref:source}],'incomplete'));assert.ok((s.store.resume(s.id,{}) as any).gaps.some((g:any)=>g.code==='capture_incomplete'));
});

test('B01/B02: mandatory decision and knowledge bodies are never silently trimmed, all result bytes fit',t=>{
 const s=fixture(t);seed(s);const d=decision();d.rationale='长决策约束'.repeat(1800);s.store.append(s.id,prepare(s,[{type:'put_scoped_decision',expected_version:1,decision:d,source_ref:source}],'long'));
 for(const max_bytes of [8000,20000]){const res:any=s.store.resume(s.id,{max_bytes});assert.equal(res.status,'incomplete');assert.equal(res.ready_for_requested_action,false);assert.equal(res.restored_count,0);assert.equal(res.omitted[0].kind,'mandatory_context');assert.ok(bytes(res)<=max_bytes);assert.equal(res.budget.used_bytes,bytes(res));}
 assert.throws(()=>s.store.resume(s.id,{max_bytes:512}),code('BUDGET_TOO_SMALL'));
 const large:any=s.store.resume(s.id,{max_bytes:65536});assert.ok(large.required_records.some((r:any)=>r.id==='decision'&&r.data.rationale===d.rationale));assert.ok(bytes(large)<=65536);
});

test('bounded record/discovery cursors pin revision; corruption and record identity collisions fail closed',t=>{
 const s=fixture(t);seed(s);const events=Array.from({length:25},(_,i)=>({type:'put_knowledge',expected_version:null,knowledge:knowledge('more-'+i),source_ref:source}));s.store.append(s.id,prepare(s,events,'more'));
 const first=s.store.discover(s.id,{query:'采样配置切换',kinds:['knowledge']});assert.ok(first.next_cursor);const next=s.store.discover(s.id,{query:'采样配置切换',kinds:['knowledge'],cursor:first.next_cursor});assert.equal(first.items.length+next.items.length,26);
 assert.throws(()=>s.store.discover(s.id,{query:'新问题',cursor:first.next_cursor}),code('INVALID_CURSOR'));
 assert.throws(()=>prepare(s,[{type:'put_knowledge',expected_version:null,knowledge:knowledge('layout-v2'),source_ref:source}],'collision'),code('DUPLICATE_ID'));
 const revision=s.store.snapshot(s.id).revision!;
 {const db=new DatabaseSync(join(s.projectDir,'memory.db'));const revRow=db.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(revision) as {derived_map_json:string};const csum=JSON.parse(revRow.derived_map_json).discovery;const orig=(db.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(csum) as {payload_json:string}).payload_json;const damaged=JSON.parse(orig);damaged.rows[0].summary='corrupt';db.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(JSON.stringify(damaged),csum);db.close();}
 assert.throws(()=>s.store.discover(s.id,{query:'x'}),code('CORRUPT_STORE'));
});

test('C01/C02: frozen v0.3.1 upgrade preserves old stream, old writer refuses new projection, and rollback is exact',async t=>{
 const s=fixture(t),meta=JSON.parse(readFileSync(new URL('fixtures/v030/metadata.json',import.meta.url),'utf8'));cpSync(new URL('fixtures/v030/revision',import.meta.url),join(s.projectDir,'revisions',meta.revision),{recursive:true});writeFileSync(join(s.projectDir,'CURRENT'),meta.revision+'\n');
 const origin=JSON.parse(readFileSync(new URL('fixtures/v031-cli/origin.json',import.meta.url),'utf8'));for(const [name,digest]of Object.entries(origin.files))assert.equal(createHash('sha256').update(readFileSync(new URL('fixtures/v031-cli/'+name,import.meta.url))).digest('hex'),digest);
 const {Store:OldStore}=await import(new URL('fixtures/v031-cli/store.js',import.meta.url).href);const old=new OldStore(s.store.root);const p=old.planUpgrade(s.id);old.upgrade(s.id,{base_revision:p.base_revision,plan_id:p.plan_id,authorization:s.auth('upgrade_memory'),entry_confirmation:{...old.cliEntry(),source_ref:source}});
 const prior=s.store.exportStream(s.id),upgrade=s.upgrade();assert.deepEqual(s.store.exportStream(s.id).stream!.events,prior.stream!.events);assert.throws(()=>old.snapshot(s.id));assert.throws(()=>old.append(s.id,{request_id:'old',base_revision:upgrade.revision,authorization:s.auth('write_memory'),events:[]}));
 s.store.rollbackUpgrade(s.id,{base_revision:upgrade.revision,backup_id:upgrade.backup_id,authorization:s.auth('rollback_upgrade')});assert.equal(s.store.snapshot(s.id).revision,prior.revision);assert.equal(old.snapshot(s.id).revision,prior.revision);
});

test('D01: built CLI supports prepare, atomic append, discovery, records and process restart resume',t=>{
 const s=fixture(t);s.upgrade();const invoke=(cmd:string,input?:unknown,out?:string)=>{const args=['dist/cli.js',cmd,'--store',s.store.root,'--project',s.id];if(input!==undefined){writeFileSync(join(s.dir,'input.json'),JSON.stringify(input));args.push('--input',join(s.dir,'input.json'));}if(out)args.push('--out',out);const p=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(p.status,0,p.stdout+p.stderr);return JSON.parse(p.stdout);};
 const changes=[{type:'put_task',expected_version:null,task:task(),source_ref:source},{type:'select_task',expected_task_id:null,task_id:'task',source_ref:source}],out=join(s.dir,'request.json');const p=invoke('prepare',{changes,request_id:'cli',base_revision:s.store.snapshot(s.id).revision,authorization:s.auth('write_memory')},out);assert.equal(p.memory_written,false);invoke('append',JSON.parse(readFileSync(out,'utf8')));assert.equal(invoke('resume').task.id,'task');assert.equal(invoke('tasks').total,1);assert.ok(invoke('discover',{query:'采样配置切换'}).total>0);assert.equal(invoke('records',{ids:['task']}).items[0].kind,'task');
});

test('B01 synthetic author regression: 23 mandatory records and changed code fit default budget; frozen paraphrases find targets',async t=>{
 const root=mkdtempSync(join(tmpdir(),'relay-author-regression-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const {createFixture}=await import(new URL('../scripts/continuity-fixture.mjs',import.meta.url).href),entry=createFixture(join(root,'corpus'));
 const store=new Store(entry.store),source={uri:'fixture:author-replay',anchor:'isolated',quote:'TEST ONLY independent sampler author changes'};
 const changes=JSON.parse(readFileSync(new URL('fixtures/continuity/author-changes.json',import.meta.url),'utf8')).changes;
 const p=store.prepare(entry.project_id,{request_id:'author-replay',base_revision:entry.revision,authorization:{action:'write_memory',project_id:entry.project_id,user_text:source.quote,source_ref:source},capture_code_baselines:true,changes});store.append(entry.project_id,p);
 let r:any=store.resume(entry.project_id,{requested_action:'edit'});assert.equal(r.status,'ready');assert.equal(r.restored_count,23);assert.ok(bytes(r)<=20000);assert.equal(r.budget.used_bytes,bytes(r));assert.ok(!r.omitted.some((o:any)=>o.kind==='mandatory_context'));
 assert.equal(r.required_records.filter((r:any)=>r.id.startsWith('feedback-')).length,8);assert.ok(r.required_records.find((r:any)=>r.id==='decision-input').data.alternatives.length);
 writeFileSync(join(entry.workspace,'sampler.mjs'),readFileSync(join(entry.workspace,'sampler.mjs'),'utf8').replace("return 'low';","return stage >= 4 ? 'high' : 'low';"));
 r=store.resume(entry.project_id,{requested_action:'edit'});assert.equal(r.status,'needs_review');assert.equal(r.restored_count,23);assert.ok(r.gaps.some((g:any)=>g.code==='code_changed'));assert.ok(bytes(r)<=20000);
 const queries=JSON.parse(readFileSync(new URL('fixtures/continuity/queries.json',import.meta.url),'utf8'));
 for(const {query,target}of queries.positives){const page=store.discover(entry.project_id,{query});assert.ok(page.items.slice(0,5).some(row=>row.id===target),query);}
 for(const {query}of queries.negatives){const page=store.discover(entry.project_id,{query});assert.equal(page.execution_authority,false);assert.ok(page.items.every(row=>row.execution_authority===false));}
});

test('H03/B01: both synthetic continuation scenarios restore all 24 required records for session C at default budget',async t=>{
 const root=mkdtempSync(join(tmpdir(),'relay-next-session-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const {createFixture}=await import(new URL('../scripts/continuity-fixture.mjs',import.meta.url).href);
 for(const run of [1,2]){
  const entry=createFixture(join(root,'corpus-'+run)),store=new Store(entry.store),source={uri:'fixture:continuation-replay',anchor:'isolated',quote:'TEST ONLY independent synthetic continuation'};
  const changes=JSON.parse(readFileSync(new URL('fixtures/continuity/author-changes.json',import.meta.url),'utf8')).changes;
  store.append(entry.project_id,store.prepare(entry.project_id,{request_id:'author-replay',base_revision:entry.revision,authorization:{action:'write_memory',project_id:entry.project_id,user_text:source.quote,source_ref:source},capture_code_baselines:true,changes}));
  const data=JSON.parse(readFileSync(new URL(`fixtures/continuity/continuation-${run}.json`,import.meta.url),'utf8'));
  for(const [name,contents]of Object.entries(data.workspace_files))writeFileSync(join(entry.workspace,name),contents as string);
  const checks=spawnSync(process.execPath,['--test',join(entry.workspace,'sampler.test.mjs')],{encoding:'utf8'});assert.equal(checks.status,0,checks.stdout+checks.stderr);
  // Simulate a later write using independently authored evidence records.
  const events=data.events.map((e:any)=>({...e,recorded_at:new Date().toISOString()}));
  store.append(entry.project_id,{request_id:'continuation-replay',base_revision:store.snapshot(entry.project_id).revision,authorization:{action:'write_memory',project_id:entry.project_id,user_text:source.quote,source_ref:source},events});
  const r:any=store.resume(entry.project_id,{});assert.equal(r.status,'ready');assert.equal(r.restored_count,24);assert.equal(r.task.version,2);assert.ok(bytes(r)<=20000);assert.equal(r.budget.used_bytes,bytes(r));assert.ok(!r.omitted.some((o:any)=>o.kind==='mandatory_context'));assert.ok(r.task.data.last_completed.some((s:string)=>s.includes('2')));
  for(const row of [r.task,...r.required_records]){assert.ok(r.shared.sources[row.source_ref_id]?.uri);if(row.scope_ref!==undefined)assert.ok(r.shared.scopes[row.scope_ref]);if(row.requirement_refs_ref!==undefined)assert.ok(r.shared.requirements[row.requirement_refs_ref]);}
  assert.equal(r.required_records.filter((x:any)=>x.kind==='question'&&x.lifecycle==='open').length,10);assert.ok(r.verification.every((v:any)=>!v.completion_supported));
 }
});
