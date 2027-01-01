// TEST ONLY. All SQL and maintenance target disposable paper workshops.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fixture,id,manage,seed,authorization,source_ref} from './handoff-fixture.ts';

test('space warns on substantial reusable pages without changing the database or auto_vacuum',t=>{
  const {s,db}=fixture(t,1);
  const check=()=>s.doctor(id,{checks:['space']});
  assert.doesNotMatch(JSON.stringify(check()),/reusable_free_pages/);
  const d=new DatabaseSync(db);
  const mode=()=>d.prepare('PRAGMA auto_vacuum').get()!.auto_vacuum;
  const before=mode();
  try {
    d.exec('CREATE TABLE disposable(x BLOB); INSERT INTO disposable VALUES(zeroblob(18874368));');
    assert.doesNotMatch(JSON.stringify(check()),/reusable_free_pages/);
    d.exec('DROP TABLE disposable');
    const bytes=readFileSync(db);
    const result=JSON.stringify(check());
    assert.match(result,/reusable_free_pages/);
    assert.match(result,/compact-plan/);
    assert.equal(mode(),before);
    assert.ok(bytes.equals(readFileSync(db)));
  } finally { d.close(); }
});

test('1 ms maintenance preserves unit and scan limits, restores missing schema and catches up',t=>{
  const {s,db,rev}=fixture(t,1);
  s.maintenancePolicy(id,{state:'enabled',authorization:manage,threshold_revisions:1,retain_recent:2,
    max_ms:1,max_revisions:2,max_blobs:64});
  const knowledge=seed(1).events.find(e=>e.type==='put_knowledge').knowledge;
  let time=0,turns=0,scans=0;
  const clock=t.mock.method(performance,'now',()=>time+=2);
  for(let i=1;i<=100;i++){
    const req={request_id:'entry-'+i,authorization,base_revision:s.snapshot(id).revision,
      events:[{id:'step-'+i,type:'put_knowledge',source_ref,recorded_at:'2025-03-01T00:00:00Z',
        expected_version:i,knowledge:{...knowledge,body:'TEST ONLY crease '+i}}]};
    const result=s.append(id,req).maintenance;
    assert.ok(result && 'units' in result);
    assert.equal(result.units+Number(!!result.inspected),1);
    assert.ok(result.inspected<=16);
    turns+=result.units;
    scans+=Number(result.inspected>0);
  }
  assert.ok(turns>=80 && scans>=10);
  const d=new DatabaseSync(db);
  try{d.exec('DROP INDEX relay_unused; DROP TRIGGER relay_dirty_live');}finally{d.close();}
  let complete=false;
  for(let i=0;i<300;i++){
    const step=s.runMaintenance(id).maintenance;
    assert.ok(step.units<=1 && step.inspected<=64);
    if(step.status==='completed'){complete=true;break;}
  }
  clock.mock.restore();
  assert.equal(complete,true);
  const read=new DatabaseSync(db,{readOnly:true});
  try{
    assert.equal(read.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('relay_unused','relay_dirty_live')").get()!.n,2);
    assert.equal(read.prepare("SELECT count(*) AS n FROM revisions WHERE manifest_checksum<>''").get()!.n,2);
  }finally{read.close();}
  assert.equal(s.appendVerified(id,seed(1)).committed_revision,rev);
  assert.equal(s.doctor(id,{checks:['integrity']}).status,'ok');
});
