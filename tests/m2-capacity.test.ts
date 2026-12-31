// TEST ONLY. No stored fixtures. The repeated glyphs exercise UTF-8 byte accounting.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Store,compileStream} from '../src/store.ts';
import {canonical} from '../src/data.ts';
import {FULL_REQUEST_BYTES,REQUEST_BYTES,LEGACY_STREAM_BYTES} from '../src/limits.ts';
import {PRE_INCREMENTAL_PROJECTION} from '../src/version.ts';
import {id,seed,fixture,authorization,delta} from './handoff-fixture.ts';

test('M2 grows beyond 8 MiB discovery, 16 MiB records and 32 MiB events without unbounding a request',t=>{
  const {mem,s,db,rev}=fixture(t);
  const event=seed(1).events.find(e=>e.type==='put_knowledge');
  let revision=rev;
  const body='TEST ONLY '+ '纸'.repeat(19500);
  const batch=(start:number,n:number)=>({request_id:'paper-batch-'+start,base_revision:revision,authorization,
    events:Array.from({length:n},(_,i)=>({...event,id:'paper-event-'+(i+start),knowledge:{...event.knowledge,
      id:'sheet-'+(i+start),summary:'TEST ONLY sheet '+(i+start),body}}))});
  const tooLarge=batch(0,145);
  assert.ok(Buffer.byteLength(canonical(tooLarge))>REQUEST_BYTES);
  assert.throws(()=>s.append(id,tooLarge),{code:'REQUEST_TOO_LARGE'});
  assert.equal(s.snapshot(id).revision,revision);
  for(let i=0;i<5;i++) {
    const request=batch(i*120,120);
    assert.ok(Buffer.byteLength(canonical(request))<REQUEST_BYTES);
    revision=s.append(id,request).revision;
  }
  const reopened=new Store(mem);
  const file=new DatabaseSync(db,{readOnly:true});
  try{
    const {stream_bytes,derived_map_json}=file.prepare('SELECT stream_bytes,derived_map_json FROM revisions WHERE revision=?').get(revision)!;
    assert.ok(Number(stream_bytes)>LEGACY_STREAM_BYTES);
    const blob=file.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
    const root=JSON.parse(String(blob.get(JSON.parse(String(derived_map_json)).discovery)!.payload_json));
    assert.equal(root.layout,'discovery-v1');
    const size=file.prepare('SELECT length(CAST(payload_json AS BLOB)) n FROM blobs WHERE checksum=?');
    let total=0;
    for(const group of new Set<string>(root.buckets)){
      for(const row of JSON.parse(String(blob.get(group)!.payload_json)))total+=Number(size.get(row)!.n);
    }
    assert.ok(total>REQUEST_BYTES);
  }finally{file.close();}
  const exported=reopened.exportStream(id);
  assert.ok(Buffer.byteLength(canonical(exported.stream))>FULL_REQUEST_BYTES);
  assert.throws(()=>reopened.write(id,{base_revision:revision,authorization,stream:exported.stream}),{code:'REQUEST_TOO_LARGE'});
  assert.equal(reopened.snapshot(id).revision,revision);
  const last=reopened.records(id,{ids:['sheet-599'],max_bytes:65536});
  assert.equal(last.items[0].data.body,body);
  assert.equal(reopened.discover(id,{query:'sheet',kinds:['knowledge']}).total,600);
  const ctx=reopened.handoff(id,{max_bytes:8192});
  assert.ok('context_token' in ctx && ctx.context_token);
  const next=reopened.prepareHandoff(id,delta(ctx.context_token));
  const receipt=reopened.appendVerified(id,next.request);
  assert.equal(receipt.verification.status,'passed');
  assert.equal(receipt.committed_revision,next.report.candidate_revision);
  assert.equal(reopened.layered(id).status,'ready');
});

test('same aggregate still observes legacy projection limits on replay',()=>{
  const initial=seed(370);
  for(const e of initial.events)if(e.knowledge)e.knowledge.body='纸'.repeat(8000);
  const stream={schema_version:'0.3',project_id:id,projection_version:PRE_INCREMENTAL_PROJECTION,events:initial.events};
  assert.ok(Buffer.byteLength(canonical(stream))<LEGACY_STREAM_BYTES);
  assert.throws(()=>compileStream(stream),{code:'CONTINUITY_CAPACITY'});
});
