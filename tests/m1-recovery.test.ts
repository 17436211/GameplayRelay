// TEST ONLY. All injected index faults are local to a new disposable lantern DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readDiscovery} from '../src/discovery-storage.ts';
import {canonical,hash} from '../src/data.ts';
import {bytes} from '../src/model.ts';
import type {QuestionRecord} from '../src/model.ts';
import type {DiscoveryIndex} from '../src/continuity-model.ts';
import type {Store} from '../src/store.ts';
import {authorization,fixture,id,scope,source_ref} from './handoff-fixture.ts';

function read(s:Store,options:object={}){
  const page=s.layered(id,options);
  if(!('page' in page))throw Error('Expected an active TEST ONLY task');
  assert.equal(page.budget.used_bytes,bytes(page));
  assert.equal(Object.values(page.budget.by_section).reduce((sum,n)=>sum+n,0),bytes(page));
  assert.ok(page.budget.used_bytes<=page.budget.limit_bytes);
  return page;
}

function append(s:Store,change:object){
  const q=s.prepare(id,{request_id:'fixture-update',authorization,base_revision:s.snapshot(id).revision,
    changes:[{...change,source_ref}]});
  return s.appendVerified(id,q).committed_revision;
}

// Keep a valid checksum. Merely damaging a blob would only exercise the
// storage layer and would not catch a stale, correctly encoded projection.
function changeIndex<T>(file:string,rev:string,key:'questions'|'discovery',change:(items:T)=>T){
  const db=new DatabaseSync(file);
  try{
    const {derived_map_json}=db.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(rev)!;
    const map=JSON.parse(String(derived_map_json));
    const {payload_json}=db.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(map[key])!;
    // Inject a valid, readable flat snapshot so that the semantic check also
    // exercises the legacy reader, independent of the v2 encoder's validation.
    const read=db.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
    const items=change(key==='discovery'
      ? readDiscovery(map[key],cs=>String(read.get(cs)!.payload_json)) as T
      : JSON.parse(String(payload_json)));
    map[key]=hash(items);
    db.prepare('INSERT OR IGNORE INTO blobs(checksum,payload_json) VALUES (?,?)').run(map[key],canonical(items));
    db.prepare('UPDATE revisions SET derived_map_json=? WHERE revision=?').run(canonical(map),rev);
  }finally{db.close();}
}
function changeQuestionIndex(file:string,rev:string,change:(items:QuestionRecord[])=>QuestionRecord[]){
  changeIndex(file,rev,'questions',change);
}
const q={type:'record_question',question:{...scope,id:'check-dry',requirement_key:null,requirement_version_id:null,
  source_ref,text:'TEST ONLY is the sheet dry?',blocks_actions:['edit']}};
const edit={requested_action:'edit'};
test('required question body and index must agree even if the stale index has a valid checksum',t=>{
  const {s,db}=fixture(t);
  const rev=append(s,q);
  assert.equal(read(s).ready_for_requested_action,true);
  const valid=read(s,edit);
  assert.equal(valid.status,'needs_review');assert.equal(valid.ready_for_requested_action,false);
  assert.deepEqual(valid.core.blockers,['check-dry']);
  changeQuestionIndex(db,rev,items=>items.map(item=>({...item,blocks_actions:[]})));
  assert.throws(()=>read(s,edit),{code:'CORRUPT_STORE'});
  changeQuestionIndex(db,rev,()=>[]);
  assert.throws(()=>read(s,edit),{code:'CORRUPT_STORE'});
});

test('rolling back only the discovery pointer cannot hide a new blocker from either view',t=>{
  const {s,db,rev:parent}=fixture(t,32,32);
  assert.equal(read(s,edit).ready_for_requested_action,true);
  const rev=append(s,q);
  const first=read(s,{...edit,max_bytes:5400});
  assert.ok(first.continuation);
  assert.deepEqual(first.core.blockers,['check-dry']);
  const d=new DatabaseSync(db);
  try{
    const map=(key:string)=>JSON.parse(String(d.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(key)!.derived_map_json));
    const fresh=map(rev),older=map(parent);
    assert.notEqual(older.discovery,fresh.discovery);
    const set=d.prepare('UPDATE revisions SET derived_map_json=? WHERE revision=?');
    set.run(canonical({...fresh,discovery:older.discovery}),rev);
    assert.throws(()=>read(s,edit),{code:'CORRUPT_STORE'});
    assert.throws(()=>read(s,{...edit,max_bytes:5400,continuation:first.continuation}),{code:'CORRUPT_STORE'});
    assert.throws(()=>s.handoff(id,edit),{code:'CORRUPT_STORE'});
    assert.equal(s.snapshot(id).revision,rev);
    set.run(canonical(fresh),rev);
  }finally{d.close();}
  assert.equal(read(s,edit).status,'needs_review');
  assert.equal((s.handoff(id,edit) as any).blocking_count,1);
});

test('question indexes must agree on identity, status, review flag and routing before filtering',t=>{
  const {s,db}=fixture(t);
  const rev=append(s,q);
  for(const patch of [{status:'dismissed'},{lifecycle:'resolved'},{version_changed:true},{kind:'knowledge'},
      {scopes:[]},{requirement_refs:[{key:'rib-0',version_id:'rib-0'}]}]){
    let before!:DiscoveryIndex;
    changeIndex<DiscoveryIndex>(db,rev,'discovery',index=>{
      before=structuredClone(index);
      Object.assign(index.rows.find(r=>r.id==='check-dry')!,patch);
      return index;
    });
    assert.throws(()=>read(s,{...edit,scope}),{code:'CORRUPT_STORE'});
    assert.throws(()=>s.handoff(id,{...edit,scope}),{code:'CORRUPT_STORE'});
    changeIndex(db,rev,'discovery',()=>before);
    assert.deepEqual(read(s,edit).core.blockers,['check-dry']);
  }
  changeIndex<DiscoveryIndex>(db,rev,'discovery',index=>{
    index.rows.push(index.rows.find(r=>r.id==='check-dry')!);
    return index;
  });
  assert.throws(()=>read(s,edit),{code:'CORRUPT_STORE'});
});

test('a stale question index cannot release an earlier blocker on the last page',t=>{
  const {s,db}=fixture(t,42,42);
  const rev=append(s,q),options={...edit,max_bytes:6000};
  const first=read(s,options);
  assert.ok(first.continuation);assert.ok(first.page.some((r:any)=>r.id==='check-dry'));
  let page=first;
  while(page.continuation)page=read(s,{...options,continuation:page.continuation});
  assert.equal(page.status,'needs_review');assert.equal(page.ready_for_requested_action,false);
  changeQuestionIndex(db,rev,items=>items.map(item=>({...item,blocks_actions:[]})));
  assert.throws(()=>read(s,{...options,continuation:first.continuation}),{code:'STALE_CURSOR'});
});

test('single-page recovery preserves 46 mandatory records that fit legacy resume, with one quote and one repeated body',t=>{
  const {s}=fixture(t,43,43);
  assert.equal(s.resume(id,{max_bytes:65536}).status,'ready');
  const page=read(s);
  assert.equal(page.status,'ready');assert.equal(page.continuation,null);
  assert.equal(page.page.length,46);assert.equal(page.delivered_count,46);
  assert.deepEqual(page.shared.quotes,[source_ref.quote]);
  assert.equal(JSON.stringify(page).split(source_ref.quote).length,2);
  assert.equal(JSON.stringify(page).split('x'.repeat(1024)).length,2);
  const knowledge=page.page.filter((r:any)=>r.kind==='knowledge') as any[];
  const expected=new Map<string,unknown>();
  for(let i=0;i<knowledge.length;i+=20){
    const ids=knowledge.slice(i,i+20).map(r=>r.id);
    for(const item of s.records(id,{ids,max_bytes:65536}).items)expected.set(item.id,item.data);
  }
  for(const item of knowledge){
    const expand=(n:number)=>{
      const {quote_ref,...ref}=page.shared.sources[n];
      return {...ref,...(quote_ref===undefined?{}:{quote:page.shared.quotes[quote_ref]})};
    };
    const {body_ref,evidence,...data}=item.data;
    const {source_ref_id,...ev}=evidence;
    const body=body_ref===undefined?data.body:(page.page[body_ref] as any).data.body;
    const restored={...data,id:item.id,summary:item.summary,body,scopes:page.shared.scopes[item.scope_ref],
      requirement_refs:page.shared.requirements[item.requirement_refs_ref],source_ref:expand(item.source_ref_id),
      evidence:{...ev,source_ref:expand(source_ref_id)}};
    assert.deepEqual(restored,expected.get(item.id));
  }
});

test('new pages do not retain a rejected source or refer to bodies on earlier pages',t=>{
  const {s}=fixture(t,32,32);
  const source={...source_ref,anchor:'TEST ONLY independent source',quote:'TEST ONLY changed provenance'};
  const state={...scope,id:'zz-new',requirement_id:'rib-0',source_ref:source,observed_at:'2025-01-03T00:00:00Z',
    fact:'TEST ONLY final observation',verification_status:'user_tested',
    verification:[{criterion_id:'flat',outcome:'passed',source_ref:{...source,anchor:'TEST ONLY result'},observed_at:'2025-01-03T00:00:00Z'}]};
  append(s,{type:'record_state',state});
  const options={max_bytes:5200};
  let page=read(s,options),count=0;
  do{
    count++;
    for(const [n,r] of (page.page as any[]).entries()){
      assert.ok(page.shared.sources[r.source_ref_id]);
      if(r.data.body_ref!==undefined){
        assert.ok(r.data.body_ref<n);assert.equal((page.page[r.data.body_ref] as any).data.body,'x'.repeat(1024));
      }
    }
    const last=page.page.find((r:any)=>r.id==='zz-new') as any;
    assert.equal(page.shared.quotes.includes(source.quote),!!last);
    if(last){
      const nested=page.shared.sources[last.data.verification[0].source_ref_id];
      assert.equal(nested.anchor,'TEST ONLY result');
      assert.equal(nested.quote_ref,page.shared.sources[last.source_ref_id].quote_ref);
    }
    if(!page.continuation)break;
    page=read(s,{...options,continuation:page.continuation});
  }while(true);
  assert.ok(count>1);assert.equal(page.status,'ready');assert.equal(page.delivered_count,36);
});

test('historical and live recovery use one timestamp for evidence eligibility and expiry across pages',t=>{
  const {s}=fixture(t,32,32);
  const start=Date.now(),before=new Date(start).toISOString(),expiry=new Date(start+60000).toISOString();
  const observed_at='2025-03-01T00:00:00Z';
  const state={...scope,id:'proof',requirement_id:'rib-0',source_ref,observed_at,valid_until:expiry,
    fact:'TEST ONLY flat',verification_status:'user_tested',verification:[{criterion_id:'flat',outcome:'passed',source_ref,observed_at}]};
  append(s,{type:'record_state',state});
  const options={max_bytes:6000};
  let frozen=read(s,{...options,as_of:before}),live=read(s,options);
  assert.ok(frozen.continuation&&live.continuation);
  assert.equal(frozen.core.verification.verified,1);assert.equal(live.core.verification.verified,1);
  const clock=t.mock.method(Date,'now',()=>start+60000);
  try{
    assert.throws(()=>read(s,{...options,as_of:expiry,continuation:frozen.continuation}),{code:'INVALID_TIME'});
    assert.throws(()=>read(s,{...options,as_of:before,continuation:live.continuation}),{code:'INVALID_TIME'});
    frozen=read(s,{...options,continuation:frozen.continuation,as_of:before});
    while(frozen.continuation)frozen=read(s,{...options,continuation:frozen.continuation});
    while(live.continuation)live=read(s,{...options,continuation:live.continuation});
    for(const page of [frozen,read(s,{as_of:before})]){
      assert.equal(page.as_of,before);assert.equal(page.status,'ready');
      assert.equal(page.core.verification.verified,1);assert.equal(page.core.verification.unverified,0);
      assert.ok(!page.core.gaps.some(g=>g.code==='evidence_expired'));
    }
    for(const page of [live,read(s,{as_of:expiry})]){
      assert.equal(page.as_of,expiry);assert.equal(page.status,'needs_review');
      assert.equal(page.core.verification.verified,0);assert.equal(page.core.verification.unverified,1);
      assert.ok(page.core.gaps.some(g=>g.code==='evidence_expired'));
    }
  }finally{clock.mock.restore();}
});
