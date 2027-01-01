// TEST ONLY. Each matrix cell uses a fresh fictional paper workshop.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {compileStream} from '../src/store.ts';
import {hash} from '../src/data.ts';
import {encodeDiscovery, readDiscovery} from '../src/discovery-storage.ts';
import {authorization, fixture, id, manage, seed} from './handoff-fixture.ts';

function sql<T>(file:string, run:(db:DatabaseSync)=>T) {
  const db=new DatabaseSync(file);
  try { return run(db); } finally { db.close(); }
}

function retained(file:string, revision:string) {
  return sql(file,d=>{
    const stored=d.prepare('SELECT manifest_checksum, derived_map_json FROM revisions WHERE revision=?').get(revision)!;
    assert.ok(stored.manifest_checksum);
    const root=String(JSON.parse(String(stored.derived_map_json)).discovery);
    const select=d.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
    const get=(key:string)=>String(select.get(key)!.payload_json);
    const index=readDiscovery(root,get,id);
    const row=hash(index.rows.find(r=>r.id==='paper-0')!);
    const lists:string[]=JSON.parse(get(root)).buckets;
    const bucket=lists.find(k=>JSON.parse(get(k)).includes(row));
    assert.ok(bucket);
    return {root,bucket,row};
  });
}

function state(file:string) {
  return sql(file,d=>d.prepare(`SELECT revision, event_count,
    (SELECT count(*) FROM revisions) AS revisions, (SELECT count(*) FROM audit_log) AS receipts
    FROM revisions WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')`).get()!);
}

type Part='root'|'bucket'|'row';
const cases:{target:'A'|'C'; missing:Part[]; retire?:boolean}[]=[
  {target:'A',missing:[]}, {target:'C',missing:[]}, {target:'A',missing:[],retire:true},
  {target:'A',missing:['row']}, {target:'A',missing:['bucket']}, {target:'A',missing:['root']},
  {target:'A',missing:['root','row']}, {target:'A',missing:['root','bucket']},
  {target:'A',missing:['root','bucket','row']},
  {target:'C',missing:['row']}, {target:'C',missing:['bucket']}, {target:'C',missing:['root','row']}
];

for(const entry of ['append','append --verify','write']){
  for(const {target,missing,retire} of cases){
    const scenario=missing.length?'reject missing retained '+missing.join('+'):retire?'allow retired orphan':'allow healthy reuse';
    test(`Discovery A to B to ${target} via ${entry} — ${scenario}`,t=>{
      const {s,db,rev}=fixture(t,2,0,true);
      const initial=seed(2,0,true).events;
      const catalog=initial[0];
      const dye={...structuredClone(catalog),id:'catalog-saffron'};
      dye.features[0].terms.push('TEST ONLY saffron');
      const current=s.append(id,{authorization,base_revision:rev,request_id:'add-color',events:[dye]}).revision;
      const a=retained(db,rev), b=retained(db,current);
      for(const part of ['root','bucket','row'] as const)assert.notEqual(a[part],b[part]);

      const events=[{...catalog,id:'catalog-return'}];
      if(target==='C'){
        const other=initial.find(e=>e.type==='put_task'&&e.task.id==='other');
        events.push({...other,id:'other-task',expected_version:1,task:{...other.task,next_action:'TEST ONLY inspect pleats'}});
      }
      const request={authorization,base_revision:current,request_id:'return-color',events};
      const prior=s.exportStream(id).stream!;
      const stream={...prior,events:[...prior.events,...events]};
      // C must share A's exact row and bucket, but neither A's nor B's root.
      const objects=new Set<string>();
      const root=encodeDiscovery(compileStream(stream).discovery!,key=>objects.add(key));
      assert.ok(objects.has(a.row)&&objects.has(a.bucket));
      assert.notEqual(root,b.root);
      assert.equal(root===a.root,target==='A');

      if(retire){
        const saved=sql(db,d=>d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(a.bucket)!.payload_json);
        const plan=s.planCompact(id,{no_vacuum:true});
        s.compact(id,{authorization:manage,base_revision:current,plan_id:plan.plan_id,no_vacuum:true});
        sql(db,d=>{
          assert.equal(d.prepare('SELECT manifest_checksum FROM revisions WHERE revision=?').get(rev)!.manifest_checksum,'');
          // Model an orphan list left in the pool after its root and row were collected.
          for(const key of Object.values(a))assert.equal(d.prepare('SELECT 1 FROM blobs WHERE checksum=?').get(key),undefined);
          d.prepare('INSERT INTO blobs VALUES(?,?)').run(a.bucket,saved);
        });
      }
      const publish=()=>{
        if(entry==='write')return s.write(id,{authorization,base_revision:current,stream});
        if(entry==='append')return s.append(id,request);
        const result=s.appendVerified(id,request);
        assert.equal(result.verification.status,'passed');
        return result;
      };
      if(missing.length){
        sql(db,d=>{
          const remove=d.prepare('DELETE FROM blobs WHERE checksum=?');
          for(const part of missing)assert.equal(remove.run(a[part]).changes,1);
        });
        assert.equal(s.layered(id).ready_for_requested_action,true);
        const pointer=join(dirname(db),'CURRENT');
        const before=state(db), bytes=readFileSync(db), sentinel=readFileSync(pointer);
        assert.equal(before.revision,current);
        assert.throws(publish,{code:'CORRUPT_STORE'});
        assert.deepEqual(state(db),before);
        assert.deepEqual(readFileSync(pointer),sentinel);
        assert.deepEqual(readFileSync(db),bytes);
        assert.deepEqual(s.exportStream(id).stream,prior);
      }else{
        const result=publish();
        assert.ok(result.changed);
        assert.deepEqual(retained(db,result.revision),{...a,root});
        assert.deepEqual(s.exportStream(id).stream,stream);
        assert.equal(s.layered(id).ready_for_requested_action,true);
      }
    });
  }
}

test('the questions projection cannot recreate a missing shared empty discovery bucket',t=>{
  const {s,db,rev}=fixture(t,2);
  const catalog=seed(2).events[0];
  const request={authorization,base_revision:rev,request_id:'empty-list',
    events:[{...catalog,id:'empty-slots'}]};
  sql(db,d=>{
    const derived=JSON.parse(String(d.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(rev)!.derived_map_json));
    const key=hash([]);
    assert.equal(derived.questions,key);
    const root=JSON.parse(String(d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(derived.discovery)!.payload_json));
    assert.ok(root.buckets.includes(key));
    assert.equal(d.prepare('DELETE FROM blobs WHERE checksum=?').run(key).changes,1);
  });
  const before=readFileSync(db);
  assert.throws(()=>s.append(id,request),{code:'CORRUPT_STORE'});
  assert.deepEqual(readFileSync(db),before);
});
