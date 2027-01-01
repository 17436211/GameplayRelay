// TEST ONLY. Independent disposable paper workshops with invented version data.
import assert from 'node:assert/strict';
import {hash as digest} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {canonical,hash} from '../src/data.ts';
import {verifyKnowledgePrefix} from '../src/history-prefix.ts';
import {compileSnapshot} from '../src/store.ts';
import {authorization,fixture,id,seed,source_ref} from './handoff-fixture.ts';

const hot='paper-0';
function update(n:number) {
  const event=seed(1).events.find(e=>e.type==='put_knowledge');
  return {...event,id:'fold-'+n,expected_version:n-1,knowledge:{
    ...event.knowledge,body:'TEST ONLY 第 '+n+' 次折叠 🏮 \n"\\',
    applies_when:['TEST ONLY corner '+n], requirement_refs:[{key:'rib-0',version_id:'rib-0'}]
  }};
}
function sql<T>(path:string,work:(db:DatabaseSync)=>T) {
  const db=new DatabaseSync(path);
  try{return work(db);}finally{db.close();}
}
function historyMap(d:DatabaseSync,revision:string) {
  const row=d.prepare('SELECT payload_json FROM revisions JOIN blobs ON history_map_checksum=checksum WHERE revision=?').get(revision)!;
  const map=JSON.parse(String(row.payload_json)) as Record<string,string|string[]>;
  const refs=map[hot];
  assert.ok(Array.isArray(refs));
  return {map,refs};
}
function setup(t:TestContext,count=3) {
  const {s,rev,db}=fixture(t,2);
  const initial={request_id:'fold-sequence',base_revision:rev,authorization,
    events:Array.from({length:count-1},(_,i)=>update(i+2))};
  const current=s.append(id,initial).revision;
  const next={request_id:'fold-last',base_revision:current,authorization,events:[update(count+1)]};
  return {s,db,current,initial,next};
}

test('batched knowledge history preserves canonical bytes and order across full and partial batches',t=>{
  const {s,db,current,next}=setup(t,259);
  const {stream}=s.exportStream(id);
  const versions=compileSnapshot(stream).history.get(hot)!;
  const before=sql(db,d=>{
    const {refs}=historyMap(d,current);
    assert.deepEqual(refs,versions.map(v=>hash([v])));
    for(const n of [2,127,128,129,256,258]){
      const size=verifyKnowledgePrefix(d,refs.slice(0,n),versions.slice(0,n+1));
      assert.equal(size,Buffer.byteLength(canonical(versions.slice(0,n))));
    }
    const reordered=refs.slice(0,-1);
    [reordered[127],reordered[128]]=[reordered[128],reordered[127]];
    assert.throws(()=>verifyKnowledgePrefix(d,reordered,versions),{code:'CORRUPT_STORE'});
    return refs;
  });
  const receipt=s.appendVerified(id,next);
  assert.equal(receipt.verification.status,'passed');
  const after=sql(db,d=>historyMap(d,receipt.committed_revision).refs);
  assert.deepEqual(after.slice(0,-1),before);
  const replayed=compileSnapshot(s.exportStream(id).stream).history.get(hot)!;
  assert.deepEqual(after,replayed.map(v=>hash([v])));
  assert.equal(s.doctor(id,{checks:['integrity']}).integrity_passed,true);
  assert.equal(s.appendVerified(id,next).replayed,true);
});

for(const fault of ['order','foreign-id','noncanonical','forged-body','missing','changed']){
  test('single knowledge append rejects history prefix fault before publication: '+fault,t=>{
    const {s,db,current,initial,next}=setup(t);
    sql(db,d=>{
      const {refs,map}=historyMap(d,current);
      if(fault==='missing') d.prepare('DELETE FROM blobs WHERE checksum=?').run(refs[1]);
      else if(fault==='changed') d.prepare("UPDATE blobs SET payload_json='[]' WHERE checksum=?").run(refs[1]);
      else {
        if(fault==='order') [refs[0],refs[1]]=[refs[1],refs[0]];
        else if(fault==='foreign-id') refs[1]=String(map['paper-1']);
        else {
          const raw=String(d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(refs[1])!.payload_json);
          const leaf=JSON.parse(raw);
          leaf[0].record.data.body='TEST ONLY substituted paper';
          const other=fault==='noncanonical'?' '+raw:canonical(leaf);
          refs[1]=digest('sha256',other,'hex');
          d.prepare('INSERT INTO blobs VALUES (?,?)').run(refs[1],other);
        }
        d.prepare('INSERT INTO blobs VALUES (?,?)').run(hash(map),canonical(map));
        d.prepare('UPDATE revisions SET history_map_checksum=? WHERE revision=?').run(hash(map),current);
      }
    });
    const before=readFileSync(db);
    assert.equal(s.append(id,initial).changed,false);
    assert.throws(()=>s.append(id,next),{code:'CORRUPT_STORE'});
    assert.throws(()=>s.appendVerified(id,next),{code:'CORRUPT_STORE'});
    assert.equal(s.exportStream(id).revision,current);
    assert.deepEqual(readFileSync(db),before);
  });
}

test('unordered inputs, multiple changes and retirement retain the full compiler result',t=>{
  const {s,db,current,next}=setup(t);
  const expected=compileSnapshot(s.exportStream(id).stream).history.get(hot)!;
  // Exercise the general encoder with non-canonical insertion order.
  expected[1].source_ref={...source_ref};
  const record=expected[1].record as {data:Record<string,unknown>};
  record.data=Object.fromEntries(Object.entries(record.data).reverse());
  sql(db,d=>{
    const {refs}=historyMap(d,current);
    assert.equal(verifyKnowledgePrefix(d,refs.slice(0,2),expected),Buffer.byteLength(canonical(expected.slice(0,2))));
    expected[1].change_reason='TEST ONLY extra field';
    assert.throws(()=>verifyKnowledgePrefix(d,refs.slice(0,2),expected),{code:'CORRUPT_STORE'});
  });
  const retired={type:'retire_memory',id:'archive-paper',record_id:hot,expected_version:4,
    reason:'TEST ONLY folded',recorded_at:'2025-01-03T00:00:00Z',source_ref};
  const result=s.append(id,{...next,events:[...next.events,retired]});
  const refs=sql(db,d=>historyMap(d,result.revision).refs);
  const versions=compileSnapshot(s.exportStream(id).stream).history.get(hot)!;
  assert.equal(versions.at(-1)?.lifecycle,'retired');
  assert.deepEqual(refs,versions.map(v=>hash([v])));
  assert.equal(s.doctor(id,{checks:['integrity']}).integrity_passed,true);
});
