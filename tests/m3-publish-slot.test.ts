// TEST ONLY. Disposable paper workshops, including a failed pointer switch.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fixture,id,authorization,seed} from './handoff-fixture.ts';

function update(base_revision:string){
  const event=seed(1).events.find(e=>e.type==='put_knowledge');
  return {authorization,base_revision,request_id:'fold-next',
    events:[{...event,id:'sheet-edit',expected_version:1,knowledge:{...event.knowledge,body:'TEST ONLY alternate paper'}}]};
}
function inspect(file:string){
  const db=new DatabaseSync(file,{readOnly:true});
  try{return db.prepare(`SELECT rowid AS slot,value AS revision,
    (SELECT count(*) FROM revisions) AS revisions,(SELECT count(*) FROM audit_log) AS receipts,
    (SELECT count(*) FROM blobs) AS objects FROM store_meta WHERE key='current_revision'`).get()!;}
  finally{db.close();}
}
test('append updates the same pointer slot and a replay leaves every byte intact',t=>{
  const {s,db,rev}=fixture(t,1);
  const prev=inspect(db),request=update(rev);
  const committed=s.appendVerified(id,request);
  const after=inspect(db);
  assert.equal(prev.slot,after.slot);
  assert.equal(prev.revision,rev);
  assert.notEqual(prev.revision,after.revision);
  assert.equal(after.revision,committed.committed_revision);
  assert.equal(committed.verification.status,'passed');
  assert.equal(after.revisions,Number(prev.revisions)+1);
  assert.equal(after.receipts,Number(prev.receipts)+1);
  const bytes=readFileSync(db);
  assert.equal(s.appendVerified(id,request).replayed,true);
  assert.deepEqual(readFileSync(db),bytes);
  assert.equal(s.doctor(id,{checks:['integrity']}).integrity_passed,true);
});

test('a skipped pointer UPDATE rolls back the pending events, index writes and audit',t=>{
  const {s,db,rev}=fixture(t,1);
  const d=new DatabaseSync(db);
  try{d.exec(`CREATE TRIGGER stop_test BEFORE UPDATE OF value ON store_meta
    WHEN OLD.key='current_revision' BEGIN SELECT RAISE(IGNORE); END;`);}
  finally{d.close();}
  const prev=inspect(db),bytes=readFileSync(db);
  const request=update(rev);
  for(const publish of [()=>s.append(id,request),()=>s.appendVerified(id,request)]){
    assert.throws(publish,{code:'CORRUPT_STORE'});
    assert.deepEqual(inspect(db),prev);
    assert.deepEqual(readFileSync(db),bytes);
    assert.equal(s.exportStream(id).revision,rev);
  }
  assert.equal(s.doctor(id,{checks:['integrity']}).integrity_passed,true);
});
