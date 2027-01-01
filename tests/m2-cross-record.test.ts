// TEST ONLY. Isolated paper workshops. A change to paper-0 or lamp must
// not publish broken current/history references inherited from paper-1.
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {authorization,delta,fixture,id,manage,seed} from './handoff-fixture.ts';

const cold='paper-1';
const quote='TEST ONLY history of '+cold;
const corrupt={code:'CORRUPT_STORE'};

function database<T>(path:string,action:(db:DatabaseSync)=>T){
  const db=new DatabaseSync(path);
  try{return action(db);}finally{db.close();}
}

function setup(t:TestContext){
  const {s,db,rev}=fixture(t,2);
  const paper=seed(2).events.filter(e=>e.type==='put_knowledge');
  function change(base_revision:string,i:number,version:number){
    const event=paper[i],name='finish-'+i+'-'+version;
    return {base_revision,authorization,request_id:'request-'+name,
      events:[{...event,id:name,expected_version:version-1,
        knowledge:{...event.knowledge,body:'TEST ONLY '+name}}]};
  }
  const second=s.append(id,change(rev,1,2)).revision;
  const third=s.append(id,change(second,1,3)).revision;
  // The committed receipt only concerns paper-0. A retry must reach it
  // before considering any references a *new* publication would inherit.
  const prior=change(third,0,2);
  const current=s.appendVerified(id,prior).committed_revision;
  const next=change(current,0,3);
  const {stream}=s.exportStream(id);
  const full={authorization,base_revision:current,stream:{...stream,events:[...stream!.events,...next.events]}};
  const context=s.handoff(id);
  assert.ok('context_token' in context && context.context_token);
  const {request}=s.prepareHandoff(id,delta(context.context_token));
  assert.ok(request?.handoff);
  const publish={
    append:()=>s.append(id,next),
    'append --verify':()=>s.appendVerified(id,next),
    handoff:()=>s.append(id,request),
    write:()=>s.write(id,full)
  };
  const record=()=>s.records(id,{ids:[cold]});
  const history=()=>s.history(id,{raw_task:quote,quote,ids:[cold]}) as {records:{versions:unknown[]}[]};
  const targets=database(db,d=>{
    const maps=d.prepare('SELECT records_map_checksum,history_map_checksum FROM revisions WHERE revision=?').get(current)!;
    const read=(key:unknown)=>JSON.parse(String(d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(String(key))!.payload_json));
    const record=read(maps.records_map_checksum)[cold];
    const versions=read(maps.history_map_checksum)[cold];
    assert.ok(Array.isArray(versions)&&versions.length===3);
    assert.equal(read(record).version,3);
    // Break the intermediate version, not just the head of the list.
    assert.equal(read(versions[1])[0].event_id,'finish-1-2');
    return {record,history:versions[1]};
  });
  const state=()=>({
    current:readFileSync(join(dirname(db),'CURRENT')),
    db:readFileSync(db),
    counts:database(db,d=>d.prepare(`SELECT revision,event_count,
      (SELECT count(*) FROM audit_log) AS audits,(SELECT count(*) FROM revisions) AS revisions
      FROM revisions WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')`).get()),
    exported:s.exportStream(id)
  });
  return {s,db,current,prior,publish,record,history,targets,state};
}

for(const route of ['append','append --verify','handoff','write'] as const){
  for(const object of ['record','history'] as const){
    for(const fault of ['missing','altered']){
      test(route+' rejects '+fault+' inherited '+object+' blob of an unrelated ID before publication',t=>{
        const f=setup(t),key=f.targets[object];
        const raw=database(f.db,d=>{
          const payload=d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(key)!.payload_json;
          assert.equal(typeof payload,'string');
          // A trailing blank keeps JSON structurally identical, but changes its digest.
          const changed=fault==='missing'
            ? d.prepare('DELETE FROM blobs WHERE checksum=?').run(key)
            : d.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(payload+' ',key);
          assert.equal(changed.changes,1);
          return payload;
        });
        assert.throws(f[object],corrupt);
        const before=f.state();
        assert.equal(before.counts!.revision,f.current);
        const replay=f.s.appendVerified(id,f.prior);
        assert.equal(replay.changed,false);
        assert.equal(replay.committed_revision,f.current);
        assert.equal(replay.verification.status,'passed');
        assert.deepEqual(f.state(),before);
        assert.throws(f.publish[route],corrupt);
        assert.deepEqual(f.state(),before);
        // Restore only the damaged bytes. Exactly the rejected request must
        // now succeed, and earlier receipts must still survive compaction.
        database(f.db,d=>d.prepare('INSERT OR REPLACE INTO blobs VALUES(?,?)').run(key,raw));
        const result=f.publish[route]();
        assert.equal(result.changed,true);
        assert.notEqual(result.revision,f.current);
        const plan=f.s.planCompact(id,{no_vacuum:true});
        f.s.compact(id,{base_revision:plan.base_revision,plan_id:plan.plan_id,no_vacuum:true,authorization:manage});
        const old=f.s.appendVerified(id,f.prior);
        assert.equal(old.changed,false);
        assert.equal(old.committed_revision,f.current);
        assert.equal(old.verification.status,'passed');
        assert.equal(f.s.exportStream(id).revision,result.revision);
        assert.equal(f.record().items[0].version,3);
        assert.equal(f.history().records[0].versions.length,3);
      });
    }
  }
}
