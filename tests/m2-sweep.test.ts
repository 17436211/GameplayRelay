// TEST ONLY. Faults affect only a new, isolated paper workshop.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fixture,id,manage,seed,authorization,source_ref} from './handoff-fixture.ts';
import {hash,canonical} from '../src/data.ts';
import {Store} from '../src/store.ts';

const policy={state:'enabled',threshold_revisions:1,retain_recent:2,max_revisions:128,max_blobs:4096,max_ms:2000,authorization:manage};
function open<T>(file:string,fn:(d:DatabaseSync)=>T){
  const d=new DatabaseSync(file);
  try{return fn(d);}finally{d.close();}
}
function edit(s:Store,i:number){
  const original=seed(1).events.find(e=>e.type==='put_knowledge').knowledge;
  return {request_id:'paper-edit-'+i,base_revision:s.snapshot(id).revision,authorization,
    events:[{id:'edit-'+i,type:'put_knowledge',expected_version:i,source_ref,recorded_at:'2025-03-01T00:00:00Z',
      knowledge:{...original,body:'TEST ONLY version '+i}}]};
}
function damage(d:DatabaseSync,key:string,hideDirty=true){
  assert.equal(d.prepare('UPDATE relay_live SET n=0 WHERE checksum=? AND n>0').run(key).changes,1);
  // Also simulate latent damage from an earlier build, with no trigger warning.
  if(hideDirty)d.exec('UPDATE relay_gc SET dirty=0');
}
function intact(file:string,key:string){
  open(file,d=>{
    assert.equal(d.prepare('SELECT dirty FROM relay_gc').get()!.dirty,1);
    assert.ok(d.prepare('SELECT 1 FROM blobs WHERE checksum=?').get(key));
    assert.equal(d.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
  });
}
function rebuild(s:Store){
  const p=s.planCompact(id,{no_vacuum:true});
  s.compact(id,{base_revision:p.base_revision,plan_id:p.plan_id,no_vacuum:true,authorization:manage});
  assert.equal(s.maintain(id).status,'planned');
  s.runMaintenance(id);
}

for(const automatic of [false,true]){
  test(`${automatic?'automatic':'explicit'} maintenance independently protects delta and checkpoint events with a poisoned count`,t=>{
    const {s,db,rev}=fixture(t,1);
    let i=0;
    for(;i<65;i++)s.append(id,edit(s,i+1));
    s.maintenancePolicy(id,policy);
    s.runMaintenance(id);
    const keys=open(db,d=>[
      String(d.prepare('SELECT delta_events_checksum k FROM revisions WHERE revision=?').get(rev)!.k),
      String(d.prepare('SELECT base_events_checksum k FROM revisions WHERE base_events_checksum IS NOT NULL LIMIT 1').get()!.k)
    ]);
    for(const key of keys){
      const before=s.exportStream(id);
      open(db,d=>damage(d,key));
      if(automatic){
        const req=edit(s,++i);
        const receipt=s.appendVerified(id,req);
        assert.deepEqual(receipt.maintenance,{status:'failed',code:'STALE_MAINTENANCE'});
        assert.equal(receipt.verification.status,'passed');
        assert.equal(s.appendVerified(id,req).changed,false);
        assert.equal(s.exportStream(id).stream!.events.length,before.stream!.events.length+1);
      }else{
        assert.throws(()=>s.maintain(id,{},true),{code:'STALE_MAINTENANCE'});
        assert.deepEqual(s.exportStream(id),before);
      }
      intact(db,key);
      assert.equal(s.maintain(id).status,'blocked');
      assert.equal(s.appendVerified(id,seed(1)).committed_revision,rev);
      assert.equal(s.layered(id).ready_for_requested_action,true);
      rebuild(s);
    }
  });
}

test('a zeroed count stops collection of every current graph level and rolls back earlier orphan removals',t=>{
  const {s,db}=fixture(t,1);
  const req=edit(s,1),rev=s.append(id,req).revision;
  s.maintenancePolicy(id,policy);
  const keys=open(db,d=>{
    const r=d.prepare('SELECT * FROM revisions WHERE revision=?').get(rev)!;
    const read=(k:unknown)=>JSON.parse(String(d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(String(k))!.payload_json));
    const root=JSON.parse(String(r.derived_map_json)).discovery;
    const bucket=read(root).buckets.find((b:string)=>read(b).length>0);
    return [r.manifest_checksum,r.records_map_checksum,r.history_map_checksum,root,bucket,read(bucket)[0],
      read(r.records_map_checksum)['paper-0'],read(r.history_map_checksum)['paper-0'][0],Object.values(JSON.parse(String(r.modules_map_json)))[0]].map(String);
  });
  for(const k of keys){
    s.runMaintenance(id);
    const orphan=hash('TEST ONLY extra '+k);
    open(db,d=>{
      d.prepare('INSERT INTO blobs VALUES(?,?)').run(orphan,canonical('TEST ONLY extra '+k));
      d.prepare('INSERT INTO relay_live VALUES(?,0)').run(orphan);
      damage(d,k);
    });
    assert.throws(()=>s.runMaintenance(id),{code:'STALE_MAINTENANCE'});
    intact(db,k);
    intact(db,orphan);
    assert.equal(s.appendVerified(id,req).committed_revision,rev);
    rebuild(s);
    assert.equal(open(db,d=>d.prepare('SELECT 1 FROM blobs WHERE checksum=?').get(orphan)),undefined);
  }
});

test('count mutations invalidate the cache immediately, without blocking an authorized business write',t=>{
  const {s,db}=fixture(t,1);
  s.maintenancePolicy(id,policy);
  s.runMaintenance(id);
  const k=open(db,d=>{
    const key=String(d.prepare('SELECT delta_events_checksum k FROM revisions LIMIT 1').get()!.k);
    damage(d,key,false);
    return key;
  });
  assert.equal(s.maintain(id).space.maintenance_dirty,true);
  assert.throws(()=>s.maintain(id,{},true),{code:'STALE_MAINTENANCE'});
  const result=s.appendVerified(id,edit(s,1));
  assert.deepEqual(result.maintenance,{status:'failed',code:'STALE_MAINTENANCE'});
  intact(db,k);
  assert.equal(s.exportStream(id).revision,result.revision);
});

test('an unindexed but live revision can share a candidate with the retired prefix',t=>{
  const {s,db}=fixture(t,1);
  for(let i=1;i<=8;i++)s.append(id,edit(s,i));
  const orphan=hash('TEST ONLY spare');
  open(db,d=>d.prepare('INSERT INTO blobs VALUES(?,?)').run(orphan,canonical('TEST ONLY spare')));
  s.maintenancePolicy(id,{...policy,max_revisions:2,retain_recent:1});
  const batch=s.runMaintenance(id).maintenance;
  assert.equal(batch.units,2);
  assert.ok(batch.removed>0);
  open(db,d=>{
    assert.equal(d.prepare('SELECT 1 FROM blobs WHERE checksum=?').get(orphan),undefined);
    assert.equal(d.prepare('SELECT dirty FROM relay_gc').get()!.dirty,0);
  });
  assert.equal(s.layered(id).ready_for_requested_action,true);
  const quote='TEST ONLY history paper-0';
  const result=s.history(id,{ids:['paper-0'],raw_task:quote,quote,max_bytes:65536}) as {records:{versions:unknown[]}[]};
  assert.equal(result.records[0].versions.length,9);
  assert.equal(s.appendVerified(id,seed(1)).verification.status,'passed');
});

test('sweep probes advance across a long unindexed tail during sustained single-unit writes',t=>{
  const {s,db,rev}=fixture(t,1);
  for(let i=1;i<=70;i++)s.append(id,edit(s,i));
  s.maintenancePolicy(id,{...policy,max_revisions:2,max_blobs:16,max_ms:1});
  let time=0,removed=0,progress=0;
  const clock=t.mock.method(performance,'now',()=>time+=2);
  for(let i=71;i<=140;i++){
    const b=s.append(id,edit(s,i)).maintenance!;
    assert.equal(b.status,'budget_exhausted');
    assert.ok('units' in b);
    assert.ok(b.units<=1&&b.inspected<=16);
    removed+=b.removed;
    if(b.inspected){
      const through=open(db,d=>Number(d.prepare('SELECT through FROM relay_probe').get()?.through??0));
      progress=Math.max(progress,through);
    }
  }
  clock.mock.restore();
  assert.ok(progress>64);
  assert.ok(removed>0);
  s.maintenancePolicy(id,policy);
  let done=false;
  for(let i=0;i<20&&!done;i++)done=s.runMaintenance(id).maintenance.status==='completed';
  assert.ok(done);
  // Every remaining object must have a live count at the first completed batch.
  open(db,d=>assert.equal(d.prepare(`SELECT count(*) AS n FROM blobs b LEFT JOIN relay_live l
    ON b.checksum=l.checksum WHERE l.n IS NULL OR l.n=0`).get()!.n,0));
  assert.equal(s.maintain(id).space.maintenance_dirty,false);
  assert.equal(s.appendVerified(id,seed(1)).committed_revision,rev);
  assert.equal(s.planCompact(id,{no_vacuum:true}).base_revision,s.exportStream(id).revision);
  assert.equal(s.layered(id).ready_for_requested_action,true);
});
