// TEST ONLY. Recreate every lantern task in a disposable project.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fixture,id,scope,authorization,source_ref,capture,delta} from './handoff-fixture.ts';
import {bytes} from '../src/model.ts';
import type {Store} from '../src/store.ts';
import {handoff,type View} from '../src/handoff.ts';
import {canonical,hash} from '../src/data.ts';
import {layered} from '../src/recovery-plan.ts';

const opts={max_bytes:3072,requested_action:'edit'};
function check(page:any,limit=opts.max_bytes){
  assert.equal(page.budget.used_bytes,bytes(page));
  assert.ok(bytes(page)<=limit);
  if(page.budget.by_section){
    assert.equal(Object.values<number>(page.budget.by_section).reduce((n,x)=>n+x,0),bytes(page));
    if(page.continuation){
      assert.equal(page.status,'incomplete');
      assert.equal(page.ready_for_requested_action,false);
    }
  }
}
function context(s:Store,input:object){
  const r=s.handoff(id,input) as any;
  check(r,(input as {max_bytes?:number}).max_bytes??65536);
  return r;
}

test('100 checkpoint references fit a 3072-byte context chain, preserving every version and the original token',t=>{
  const {s,db,rev}=fixture(t,100,100);
  const original=readFileSync(db);
  const expected=context(s,{requested_action:'edit'});
  assert.equal(expected.task.record_refs.length,100);
  assert.equal(expected.task.record_refs_paged,undefined);
  const first=context(s,opts);
  assert.ok(first.context_token&&first.next_cursor);
  assert.ok(first.task.record_refs.length>0&&first.task.record_refs.length<100);
  assert.deepEqual(context(s,{...opts,cursor:first.next_cursor}),context(s,{...opts,cursor:first.next_cursor}));
  for(const args of [{scope},{requested_action:'verify'},{max_bytes:4096},{query:'extra'},{task_id:null}])
    assert.throws(()=>s.handoff(id,{...opts,...args,cursor:first.next_cursor}),{code:'STALE_CURSOR'});
  const refs:unknown[]=[],candidates:string[]=[];
  let page=first,n=0;
  while(true){
    assert.ok(++n<100);
    assert.equal(page.task.record_refs_paged,true);
    assert.equal(page.total.record_refs,100);
    assert.equal(page.task.record_refs_offset,refs.length);
    assert.equal(page.context_token,first.context_token);
    assert.equal(page.base_revision,rev);
    assert.deepEqual(page.logical_reads.filter((r:string)=>r.startsWith('record:')),['record:lamp']);
    refs.push(...page.task.record_refs);
    candidates.push(...page.candidates.map((r:any)=>r.id));
    if(!page.next_cursor)break;
    page=context(s,{...opts,cursor:page.next_cursor});
  }
  assert.deepEqual(refs,expected.task.record_refs);
  assert.equal(candidates.length,101);
  assert.equal(new Set(candidates).size,candidates.length);
  assert.deepEqual(readFileSync(db),original);
  const clock=t.mock.method(Date,'now',()=>new Date().getTime()+31*60*1000);
  assert.throws(()=>s.handoff(id,{...opts,cursor:first.next_cursor}),{code:'CONTEXT_EXPIRED'});
  clock.mock.restore();
  const staged=s.prepareHandoff(id,delta(first.context_token));
  assert.deepEqual(staged.request!.events.find(e=>e.type==='put_task')!.task.record_refs,refs);
  s.appendVerified(id,staged.request);
  assert.throws(()=>s.handoff(id,{...opts,cursor:first.next_cursor}),{code:'STALE_CURSOR'});
});

test('scoped reference slices hide other modules and keep blockers even with long Unicode task metadata',t=>{
  const {s}=fixture(t,99,99,true);
  const prior=s.records(id,{ids:['lamp']}).items[0];
  const record_refs=[{id:'dye-check',version:1},...(prior.data.record_refs as object[])];
  const patch={record_refs,goal:'a'.repeat(199)+'🕯 TEST ONLY',
    next_action:'🕯灯"\n\\'.repeat(550),preconditions:Array(3).fill('灯'.repeat(160)),capture:capture(['questions'])};
  const change=s.prepare(id,{request_id:'lantern-task',authorization,base_revision:s.snapshot(id).revision,changes:[
    {type:'record_question',source_ref,question:{id:'dye-check',feature_id:'wax',module_id:'paint',requirement_key:null,
      requirement_version_id:null,text:'TEST ONLY hidden dye question?',blocks_actions:['edit'],source_ref}},
    {type:'put_task',expected_version:1,task:{...prior.data,...patch},source_ref}
  ]});
  s.appendVerified(id,change);
  const params={...opts,scope};
  let page=context(s,params),body='',turns=0;
  const visible:object[]=[];
  while(true){
    assert.ok(++turns<100);
    assert.equal(page.blocking_count,1);
    assert.equal(page.total.record_refs,99);
    assert.doesNotMatch(JSON.stringify(page),/dye-check|hidden dye/);
    visible.push(...page.task.record_refs);
    if(page.segment?.group==='task'){
      assert.equal(page.segment.offset,[...body].length);
      assert.ok(page.segment.part.isWellFormed());
      body+=page.segment.part;
    }
    if(!page.next_cursor)break;
    page=context(s,{...params,cursor:page.next_cursor});
  }
  assert.deepEqual(visible,prior.data.record_refs);
  const details=JSON.parse(body);
  assert.equal(details.goal,patch.goal);
  assert.equal(details.next_action,patch.next_action);
  let limited=s.layered(id,params) as any;
  let taskText='',n=0;
  while(true){
    assert.ok(++n<24);
    check(limited,n===1?opts.max_bytes:65536);
    assert.ok(limited.core.goal.isWellFormed());
    assert.equal(limited.ready_for_requested_action,false);
    assert.ok(limited.core.gaps.some((g:any)=>g.code==='scope_blocked'));
    assert.doesNotMatch(JSON.stringify(limited),/dye-check|hidden dye/);
    if(limited.page[0]?.id==='lamp')taskText+=limited.page[0].part;
    if(!limited.continuation)break;
    limited=s.layered(id,{...params,continuation:limited.continuation,max_bytes:65536});
  }
  assert.deepEqual(JSON.parse(taskText).data.record_refs,visible);
  assert.equal(limited.status,'needs_review');
  assert.equal(limited.remaining_count,1);
});

test('tiny pages keep progress through escaped Unicode and retry safely with a fixed revision and bounded body reads',t=>{
  const {s,work}=fixture(t,6,6);
  const goal='🕯灯"\n\\'.repeat(320);
  const next_action='🕯'.repeat(300);
  const code_refs=[{path:'fold.txt',scope:'file',sha256:null,observed_at:null}];
  const token=context(s,{}).context_token;
  const request=s.prepareHandoff(id,{...delta(token,{goal,next_action,code_refs}),capture_code_baselines:true});
  s.appendVerified(id,request.request);
  const params={...opts,max_bytes:1730};
  const openView=()=> (s as any).handoffView(id) as View;
  const source=openView();
  const expected=source.read('lamp');
  let part='',turns=0,cursor:string|null=null;
  const complete=new Set<string>();
  do{
    assert.ok(++turns<100);
    const v=openView();
    const real=v.read;
    const reads:string[]=[];
    v.read=(key:string)=>{reads.push(key);return real(key);};
    const page=layered(v,{...params,...(cursor?{continuation:cursor}:{})}) as any;
    check(page,params.max_bytes);
    assert.equal(page.revision,source.revision);
    assert.ok(reads.filter(key=>key!=='lamp').length<=page.page.length+1);
    assert.ok(page.page.length);
    if(!cursor){
      assert.ok(page.continuation);
      for(const patch of [{scope},{requested_action:'verify'}]){
        assert.throws(()=>s.layered(id,{...params,...patch,continuation:page.continuation}),{code:'STALE_CURSOR'});
      }
    }
    for(const item of page.page){
      assert.ok(!complete.has(item.id));
      if(item.part!==undefined){
        if(item.id==='lamp'){
          assert.equal(item.offset,[...part].length);
          assert.equal(item.record_digest,Buffer.from(hash(expected),'hex').toString('base64url'));
          assert.ok(item.part.isWellFormed());
          part+=item.part;
        }
        if(item.offset+[...item.part].length!==item.total)continue;
      }
      complete.add(item.id);
    }
    if(turns===2)writeFileSync(join(work,'fold.txt'),'TEST ONLY drift');
    if(!page.continuation){
      assert.equal(page.status,'needs_review');
      assert.equal(page.ready_for_requested_action,false);
      assert.equal(page.remaining_count,0);
      assert.equal(page.delivered_count,9);
      assert.ok(page.core.gaps.some((g:any)=>g.code==='code_changed'));
    }
    cursor=page.continuation;
  }while(cursor);
  assert.equal(part,canonical(expected));
  assert.equal(complete.size,9);
});

test('legacy overflow advertises usable layered recovery and preserves the original requested action',t=>{
  const {s}=fixture(t,100,100);
  const as_of='2025-05-01T00:00:00Z';
  const before=s.resume(id,{...opts,as_of}) as any;
  assert.equal(before.status,'incomplete');
  const {command,layered:useLayered,...input}=before.recovery;
  assert.equal(command,'resume');
  assert.equal(useLayered,true);
  assert.equal(input.requested_action,'edit');
  assert.equal(input.as_of,as_of);
  let result=s.layered(id,input) as any;
  assert.ok(result.continuation);
  while(result.continuation)result=s.layered(id,{...input,continuation:result.continuation});
  assert.equal(result.status,'ready');
  assert.equal(result.delivered_count,103);
});

test('neither paging chain may mix changed overview data at the same revision',t=>{
  const {s,db,rev}=fixture(t,20,20);
  const state={id:'amber-test',fact:'TEST ONLY amber strip is dry',observed_at:'2025-02-01T00:00:00Z',
    verification_status:'implemented_unverified',verification:[],requirement_id:'rib-0'};
  const {request}=s.prepareHandoff(id,{...delta(context(s,opts).context_token),changes:[{type:'record_state',state}]});
  const head=s.appendVerified(id,request).committed_revision;
  const cursor=context(s,opts).next_cursor,continuation=s.layered(id,opts).continuation;
  assert.ok(cursor&&continuation);
  const d=new DatabaseSync(db);
  try{
    // Replace only the overview with a different valid projection. All
    // selected IDs, questions and record bodies still have the same values.
    const at=(key:string)=>JSON.parse(String(d.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(key)!.derived_map_json));
    const older=at(rev),fresh=at(head);
    assert.notEqual(older.overview,fresh.overview);
    const set=d.prepare('UPDATE revisions SET derived_map_json=? WHERE revision=?');
    set.run(canonical({...fresh,overview:older.overview}),head);
    assert.throws(()=>s.handoff(id,{...opts,cursor}),{code:'STALE_CURSOR'});
    assert.throws(()=>s.layered(id,{...opts,continuation}),{code:'STALE_CURSOR'});
    set.run(canonical(fresh),head);
  }finally{d.close();}
  assert.equal(context(s,{...opts,cursor}).base_revision,head);
  const resumed=s.layered(id,{...opts,continuation,max_bytes:65536});
  assert.equal(resumed.revision,head);
  assert.equal(resumed.ready_for_requested_action,true);
  assert.throws(()=>s.layered(id,{...opts,continuation:'0'+continuation}),{code:'INVALID_CURSOR'});
});

test('crowded context preserves each changed key when trace paths and gap detail exceed the envelope',t=>{
  const {s}=fixture(t,0,0,true);
  const v=(s as any).handoffView(id) as View;
  const keys=Object.keys(v.statuses.rows);
  // Simulate a long Memory directory and a superseded snapshot without
  // depending on OS path limits or changing any live project records.
  v.reads=['TEST ONLY/'+('lantern/'.repeat(400))];
  v.read('lamp').data.requirement_refs=keys.map(key=>({key,version_id:'prior-'+key}));
  const seen:string[]=[];
  let cursor:string|null=null;
  let pages=0;
  do{
    assert.ok(++pages<64);
    const page=handoff(v,{...opts,...(cursor?{cursor}:{})}) as any;
    check(page);
    assert.ok(page.reads_omitted&&page.logical_reads.includes('record:lamp'));
    assert.deepEqual(page.reads,[]);
    assert.equal(page.gaps.find((g:any)=>g.code==='requirement_changed').count,keys.length);
    assert.equal(page.blocking_count,keys.length);
    for(const r of page.requirements){
      assert.equal(r.changed,true);
      seen.push(r.key);
    }
    cursor=page.next_cursor;
  }while(cursor);
  assert.deepEqual(seen,keys);
});
