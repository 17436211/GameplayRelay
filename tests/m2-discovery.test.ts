// TEST ONLY. Independent synthetic tiles and lanterns. No existing Memory is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync, StatementSync, type SQLInputValue } from 'node:sqlite';
import { fixture, delta, id, manage, authorization, seed } from './handoff-fixture.ts';
import { readFileSync } from 'node:fs';
import { compileStream } from '../src/store.ts';
import { createHash } from 'node:crypto';
import { canonical, hash } from '../src/data.ts';
import { REQUEST_BYTES } from '../src/limits.ts';
import { checkRetainedDiscovery, discoveryChildren, encodeDiscovery, readDiscovery, type DiscoveryReader } from '../src/discovery-storage.ts';
import type { DiscoveryIndex, DiscoveryRow } from '../src/continuity-model.ts';

function sample(count = 80): DiscoveryIndex {
  const rows = Array.from({length:count}, (_, i): DiscoveryRow => ({
    id:'tile-'+String(i).padStart(5,'0'), version:1, kind:'knowledge', lifecycle:'active', status:'tested',
    scopes:[{feature_id:'kiln',module_id:'glaze'}], requirement_refs:[], summary:'TEST ONLY porcelain '+i,
    search_text:'TEST ONLY 温度 '+i, terms:['clay','bisque'], code_refs:[], refs:[],
    source_ref:{uri:'fixture:clay',anchor:'sample'}
  }));
  return {schema_version:'0.1',project_id:'test-tiles',rows};
}

function pool() {
  const blobs = new Map<string,string>();
  const writes: string[] = [];
  const put = (key:string, raw:string) => {
    assert.equal(createHash('sha256').update(raw).digest('hex'),key);
    blobs.set(key,raw);
    writes.push(key);
  };
  const store = (value:unknown) => {const key=hash(value);put(key,canonical(value));return key;};
  const read = (key:string) => blobs.get(key)!;
  const get = (key:string) => JSON.parse(read(key));
  return {blobs,writes,put,store,read,get};
}
const corrupt = {code:'CORRUPT_STORE'};

test('one changed discovery row writes only that row, its group and the root; either revision survives independently',()=>{
  const p=pool(), original=sample(), root=encodeDiscovery(original,p.put);
  const parent={root,read:p.read};
  p.writes.length=0;
  assert.equal(encodeDiscovery(original,p.put,parent),root);
  assert.deepEqual(p.writes,[]);
  const next=structuredClone(original);
  // Terms may change without a record version increase.
  next.rows[3].terms.push('TEST ONLY porcelain');
  const revision=encodeDiscovery(next,p.put,parent);
  assert.equal(p.writes.length,3);
  assert.deepEqual(readDiscovery(root,p.read),original);
  const reachable=discoveryChildren(revision,p.read);
  assert.equal(reachable.has(root),false);
  assert.equal(reachable.has(revision),false);
  assert.ok(!reachable.has(hash(original.rows[3])));
  assert.ok(reachable.has(hash(next.rows[3])));
  for (const key of p.blobs.keys()) if(key!==revision&&!reachable.has(key)) p.blobs.delete(key);
  assert.deepEqual(readDiscovery(revision,p.read),next);
  assert.throws(()=>readDiscovery(root,p.read),corrupt);
});

test('only routing objects are needed to enumerate live discovery objects, including empty/shared groups',()=>{
  for(const n of [0,1,200]){
    const p=pool(), index=sample(n), root=encodeDiscovery(index,p.put);
    const bucketKeys=new Set<string>(p.get(root).buckets);
    const seen:string[]=[];
    const refs=discoveryChildren(root,key=>{seen.push(key);return p.read(key);});
    assert.equal(seen.length,1+bucketKeys.size);
    assert.equal(refs.size,n+bucketKeys.size);
    assert.deepEqual(new Set(seen),new Set([root,...bucketKeys]));
    assert.deepEqual(readDiscovery(root,p.read),index);
    assert.deepEqual(new Set(p.blobs.keys()),new Set([root,...refs]));
  }
});

test('legacy discovery blobs remain readable without changes and can seed a new revision',()=>{
  const p=pool(), old=sample(), key=p.store(old);
  assert.deepEqual(readDiscovery(key,p.read),old);
  assert.equal(discoveryChildren(key,p.read).size,0);
  assert.equal(p.blobs.size,1);
  const newKey=encodeDiscovery(old,p.put,{root:key,read:p.read});
  assert.notEqual(newKey,key);
  assert.deepEqual(readDiscovery(newKey,p.read),old);
  assert.equal(p.read(key),canonical(old));
  assert.throws(()=>readDiscovery(p.store({...old,rows:[old.rows[0],old.rows[0]]}),p.read),corrupt);
});

test('a valid foreign project root cannot be read, marked live or used for deduplication',()=>{
  const p=pool(), index=sample();
  const foreign={...index,project_id:'test-mosaic'};
  for(const root of [p.store(index),encodeDiscovery(index,p.put)]){
    assert.deepEqual(readDiscovery(root,p.read,index.project_id),index);
    assert.deepEqual(discoveryChildren(root,p.read,index.project_id),discoveryChildren(root,p.read));
    assert.throws(()=>readDiscovery(root,p.read,foreign.project_id),corrupt);
    assert.throws(()=>discoveryChildren(root,p.read,foreign.project_id),corrupt);
    p.writes.length=0;
    assert.throws(()=>encodeDiscovery(foreign,p.put,{root,read:p.read}),corrupt);
    assert.deepEqual(p.writes,[]);
  }
});

test('missing or damaged discovery objects fail closed at every graph level',()=>{
  const p=pool(), root=encodeDiscovery(sample(),p.put);
  const group=p.get(root).buckets.find((key:string)=>p.get(key).length)!;
  const row=p.get(group)[0];
  for(const key of [root,group,row]){
    const saved=p.read(key);
    p.blobs.delete(key);
    assert.throws(()=>readDiscovery(root,p.read),corrupt);
    p.blobs.set(key,saved+' ');
    assert.throws(()=>readDiscovery(root,p.read),corrupt);
    p.blobs.set(key,saved);
  }
  const invalidJSON='{';
  const bad=createHash('sha256').update(invalidJSON).digest('hex');
  p.blobs.set(bad,invalidJSON);
  assert.throws(()=>readDiscovery(bad,p.read),corrupt);
  assert.throws(()=>readDiscovery('not-a-checksum',p.read),corrupt);
});

test('freshly checksummed bad layouts, routing, duplicates, ordering or malformed rows still fail validation',()=>{
  const p=pool(), root=encodeDiscovery(sample(),p.put);
  const header=p.get(root);
  const fail=(patch:object)=>assert.throws(()=>readDiscovery(p.store({...header,...patch}),p.read),corrupt);
  fail({layout:'unknown'});
  fail({count:header.count+1});
  fail({count:200001});
  fail({buckets:header.buckets.slice(1)});
  fail({rows:[]});
  const i=header.buckets.findIndex((key:string)=>p.get(key).length>1);
  const j=(i+1)%16;
  const shuffled=header.buckets.slice();
  [shuffled[i],shuffled[j]]=[shuffled[j],shuffled[i]];
  fail({buckets:shuffled});
  const keys:string[]=p.get(header.buckets[i]);
  const badGroup=(entries:unknown)=>{
    const buckets=header.buckets.slice();
    buckets[i]=p.store(entries);
    fail({buckets});
  };
  badGroup(null);
  badGroup(keys.toReversed());
  badGroup([keys[1],...keys.slice(1)]);
  badGroup(['bad-digest',...keys.slice(1)]);
  for(const patch of [{id:p.get(keys[1]).id},{kind:'invalid'},{scopes:[null]},{status:[]},{refs:[{}]}]){
    badGroup([p.store({...p.get(keys[0]),...patch}),...keys.slice(1)]);
  }
});

test('discovery can exceed one request budget while individual objects stay bounded',()=>{
  const p=pool(), index=sample(400);
  const body='瓷'.repeat(7900);
  for(const row of index.rows)row.search_text=body+row.id;
  const root=encodeDiscovery(index,p.put);
  assert.ok([...p.blobs.values()].reduce((total,json)=>total+Buffer.byteLength(json),0)>8*1024*1024);
  assert.ok([...p.blobs.values()].every(raw=>Buffer.byteLength(raw)<REQUEST_BYTES));
  assert.deepEqual(readDiscovery(root,p.read),index);
  const malformed=sample(1);
  malformed.rows[0].search_text='x'.repeat(REQUEST_BYTES);
  assert.throws(()=>encodeDiscovery(malformed,p.put),{code:'CONTINUITY_CAPACITY'});
});

test('discovery preserves baseline identities and rejects invalid references before file checks',()=>{
  const p=pool(), index=sample(1);
  const ref={path:'TEST ONLY/tile.txt',symbol:'glaze',sha256:null,observed_at:null};
  index.rows[0].code_refs=[ref,{...ref,workspace_alias:'kiln',workspace_id:'aux-test'}];
  const root=encodeDiscovery(index,p.put);
  assert.deepEqual(readDiscovery(root,p.read),index);
  for(const patch of [{path:'../outside.txt'},{workspace_id:false},{sha256:'invalid'}]){
    const bad={...index.rows[0],code_refs:[{...ref,...patch}]};
    assert.throws(()=>readDiscovery(p.store({...index,rows:[bad]}),p.read),corrupt);
  }
});

function database<T>(file:string, run:(db:DatabaseSync)=>T):T {
  const db=new DatabaseSync(file);
  try{return run(db);}finally{db.close();}
}

function snapshot(file:string, revision:string) {
  return database(file,d=>{
    const map=d.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(revision)!;
    const key=JSON.parse(String(map.derived_map_json)).discovery;
    const select=d.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
    const raw=(digest:string)=>select.get(digest)?.payload_json as string;
    const root=JSON.parse(raw(key));
    assert.equal(root.layout,'discovery-v1');
    const index=readDiscovery(key,raw);
    const objects=discoveryChildren(key,raw);
    objects.add(key);
    return {key,index,objects,task:hash(index.rows.find(r=>r.id==='lamp')!)};
  });
}

test('SQLite discovery shares unchanged rows and retains the exact live graph after compaction',t=>{
  const {s,db,rev}=fixture(t,50,1,true);
  const before=snapshot(db,rev);
  const ctx=s.handoff(id);
  if(!('context_token' in ctx))throw Error('Missing TEST ONLY context');
  const request=s.prepareHandoff(id,delta(ctx.context_token!,{next_action:'TEST ONLY measure again'})).request!;
  const done=s.appendVerified(id,request);
  assert.equal(done.verification.status,'passed');
  const now=snapshot(db,done.committed_revision);
  assert.equal([...now.objects].filter(key=>!before.objects.has(key)).length,3);
  assert.notEqual(now.task,before.task);
  assert.ok(!now.objects.has(before.task));
  assert.deepEqual(snapshot(db,rev).index,before.index);
  const plan=s.planCompact(id,{no_vacuum:true});
  s.compact(id,{no_vacuum:true,base_revision:plan.base_revision,plan_id:plan.plan_id,authorization:manage});
  assert.deepEqual(snapshot(db,done.committed_revision),now);
  assert.equal(s.appendVerified(id,request).replayed,true);
  assert.equal(s.layered(id).ready_for_requested_action,true);
  database(db,d=>{
    const exists=d.prepare('SELECT 1 FROM blobs WHERE checksum=?');
    assert.equal(exists.get(before.task),undefined);
    assert.equal(exists.get(before.key),undefined);
  });
});

test('a damaged discovery leaf is rejected by every product reader and by verified replay',t=>{
  const {s,db}=fixture(t,3,2,true);
  const ctx=s.handoff(id);
  if(!('context_token' in ctx))throw Error('Missing TEST ONLY context');
  const request=s.prepareHandoff(id,delta(ctx.context_token!)).request!;
  const done=s.appendVerified(id,request);
  const {task}=snapshot(db,done.committed_revision);
  const saved=database(db,d=>{
    const raw=d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(task)!.payload_json;
    d.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(raw+' ',task);
    return raw;
  });
  assert.throws(()=>s.discover(id,{query:'paper'}),corrupt);
  assert.throws(()=>s.handoff(id),corrupt);
  assert.throws(()=>s.layered(id),corrupt);
  assert.throws(()=>s.resume(id,{}),corrupt);
  assert.throws(()=>s.appendVerified(id,request),{code:'COMMITTED_VERIFY_FAILED'});
  database(db,d=>d.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(saved,task));
  const again=s.appendVerified(id,request);
  assert.equal(again.replayed,true);
  assert.equal(again.committed_revision,done.committed_revision);
  assert.equal(again.verification.status,'passed');
});

test('automatic maintenance retires only unshared discovery objects and preserves pinned retries',t=>{
  const {s,db,rev}=fixture(t,32,1,true);
  const first=snapshot(db,rev);
  s.maintenancePolicy(id,{state:'enabled',authorization:manage,threshold_revisions:1,
    retain_recent:2,max_revisions:8,max_blobs:4096,max_ms:2000});
  const update=(n:number)=>{
    const ctx=s.handoff(id);
    if(!('context_token' in ctx))throw Error('Missing TEST ONLY context');
    const request=s.prepareHandoff(id,delta(ctx.context_token!,{next_action:'TEST ONLY inspect '+n})).request!;
    const receipt=s.appendVerified(id,request);
    assert.equal(receipt.maintenance?.status,'completed');
    return {request,view:snapshot(db,receipt.committed_revision),revision:receipt.committed_revision};
  };
  const older=update(1), latest=update(2);
  assert.deepEqual(snapshot(db,older.revision),older.view);
  const live=new Set([...older.view.objects,...latest.view.objects]);
  const removed=[...first.objects].filter(key=>!live.has(key));
  assert.equal(removed.length,3);
  assert.ok(removed.includes(first.task)&&removed.includes(first.key));
  database(db,d=>{
    const exists=d.prepare('SELECT 1 FROM blobs WHERE checksum=?');
    for(const key of removed)assert.equal(exists.get(key),undefined);
    for(const key of live)assert.ok(exists.get(key));
  });
  const next=update(3);
  assert.deepEqual(snapshot(db,latest.revision),latest.view);
  // The first update has now lost its stored view, but its audit link and
  // stream must still permit a pinned verification of the original request.
  const retry=s.appendVerified(id,older.request);
  assert.equal(retry.replayed,true);
  assert.equal(retry.verification.status,'passed');
  assert.equal(retry.committed_revision,older.revision);
  assert.equal(s.snapshot(id).revision,next.revision);
  assert.equal(s.layered(id).status,'ready');
});

test('a rehashed foreign SQLite discovery root blocks reads, compaction and a prepared append',t=>{
  const {s,db,rev}=fixture(t,4,1,true);
  const ctx=s.handoff(id);
  if(!('context_token' in ctx))throw Error('Missing TEST ONLY context');
  const request=s.prepareHandoff(id,delta(ctx.context_token!)).request!;
  const original=database(db,d=>{
    const saved=d.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(rev)!.derived_map_json;
    const map=JSON.parse(String(saved));
    const raw=d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(map.discovery)!.payload_json;
    const root={...JSON.parse(String(raw)),project_id:'test-mosaic'};
    map.discovery=hash(root);
    d.prepare('INSERT INTO blobs(checksum,payload_json) VALUES(?,?)').run(map.discovery,canonical(root));
    d.prepare('UPDATE revisions SET derived_map_json=? WHERE revision=?').run(canonical(map),rev);
    return saved;
  });
  assert.throws(()=>s.discover(id,{query:'paper'}),corrupt);
  assert.throws(()=>s.handoff(id),corrupt);
  assert.throws(()=>s.planCompact(id,{no_vacuum:true}),corrupt);
  assert.throws(()=>s.append(id,request),corrupt);
  assert.equal(s.snapshot(id).revision,rev);
  database(db,d=>d.prepare('UPDATE revisions SET derived_map_json=? WHERE revision=?').run(original,rev));
  assert.equal(s.appendVerified(id,request).verification.status,'passed');
});

// These writes deliberately use no context token. Transactional reuse checks
// must stand on their own even if no discovery query ran before publication.
function unguarded(t:Parameters<typeof fixture>[0], count=32) {
  const f=fixture(t,count);
  const {s,rev}=f;
  const prior=s.exportStream(id).stream!;
  const event=seed(1).events.find(e=>e.type==='put_knowledge');
  const addition={...event,id:'new-clay-observation',knowledge:{...event.knowledge,id:'porcelain',
    summary:'TEST ONLY a second material'}};
  const req={authorization,base_revision:rev,request_id:'add-porcelain',events:[addition]};
  const stream={...prior,events:[...prior.events,addition]};
  const full={authorization,base_revision:rev,stream};
  function rejectAll(){
    const counters=()=>database(f.db,d=>d.prepare(`SELECT r.revision, r.event_count,
      (SELECT count(*) FROM revisions) AS snapshots, (SELECT count(*) FROM audit_log) AS receipts,
      (SELECT count(*) FROM blobs) AS blobs FROM revisions r
      WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')`).get());
    const before=readFileSync(f.db), state=counters();
    for(const publish of [()=>s.append(id,req),()=>s.appendVerified(id,req),()=>s.write(id,full)]){
      assert.throws(publish,corrupt);
      assert.deepEqual(counters(),state);
      assert.deepEqual(readFileSync(f.db),before);
      assert.equal(s.exportStream(id).revision,rev);
    }
  }
  return {...f,req,full,rejectAll};
}

for(const fault of ['deleted','altered']){
  test(`unguarded append, verified append and write reject ${fault} discovery objects before commit`,t=>{
    const {s,db,rev,req,rejectAll}=unguarded(t);
    const {key,index}=snapshot(db,rev);
    const leaf=hash(index.rows.find(r=>r.id==='paper-9')!);
    const bucket=database(db,d=>{
      const select=d.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
      const get=(k:string)=>JSON.parse(String(select.get(k)!.payload_json));
      return get(key).buckets.find((k:string)=>get(k).includes(leaf));
    });
    assert.ok(bucket);
    for(const target of [leaf,bucket,key]){
      const json=database(db,d=>{
        const saved=d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(target)!.payload_json;
        if(fault==='deleted')d.prepare('DELETE FROM blobs WHERE checksum=?').run(target);
        else d.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(saved+' ',target);
        return saved;
      });
      rejectAll();
      database(db,d=>d.prepare('INSERT OR REPLACE INTO blobs VALUES(?,?)').run(target,json));
    }
    assert.equal(s.appendVerified(id,req).verification.status,'passed');
  });
}

test('non-parent discovery deduplication also verifies existing payloads on key collision',t=>{
  const {s,db,rev,full,rejectAll}=unguarded(t);
  const parent=snapshot(db,rev);
  const fresh=pool();
  const root=encodeDiscovery(compileStream(full.stream).discovery!,fresh.put);
  const added=[...fresh.blobs.keys()].filter(k=>!parent.objects.has(k));
  assert.equal(added.length,3);
  for(const key of added){
    database(db,d=>d.prepare('INSERT INTO blobs VALUES(?,?)').run(key,fresh.read(key)+' '));
    rejectAll();
    database(db,d=>d.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(fresh.read(key),key));
  }
  // Restored candidate objects can be reused without duplicating the rows.
  const next=s.write(id,full);
  assert.equal(snapshot(db,next.revision).key,root);
  assert.equal(s.layered(id).ready_for_requested_action,true);
});

test('catalog A to B to A checks historical discovery pool hits even when B is fully readable',t=>{
  const {s,db,rev}=fixture(t,2);
  const a=snapshot(db,rev);
  const original=seed(2).events[0];
  const switchToB={...structuredClone(original),id:'catalog-indigo'};
  switchToB.features[0].terms.push('TEST ONLY indigo');
  const current=s.appendVerified(id,{authorization,base_revision:rev,request_id:'map-indigo',events:[switchToB]}).committed_revision;
  const b=snapshot(db,current);
  const prior=s.exportStream(id).stream!;
  const back={authorization,base_revision:current,request_id:'restore-catalog',events:[{...original,id:'catalog-restored'}]};
  const full={authorization,base_revision:current,stream:{...prior,events:[...prior.events,...back.events]}};
  const row=hash(a.index.rows.find(r=>r.id==='paper-0')!);
  const bucket=database(db,d=>{
    const get=d.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
    const json=(key:string)=>JSON.parse(String(get.get(key)!.payload_json));
    return json(a.key).buckets.find((k:string)=>json(k).includes(row));
  });
  assert.ok(bucket);
  assert.deepEqual(compileStream(full.stream).discovery,a.index);
  for(const key of [row,bucket,a.key]){
    assert.ok(a.objects.has(key)&&!b.objects.has(key));
    const saved=database(db,d=>{
      const raw=String(d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(key)!.payload_json);
      // Valid JSON, wrong physical digest. Only the historical A object is affected.
      d.prepare('UPDATE blobs SET payload_json=? WHERE checksum=?').run(raw+' ',key);
      return raw;
    });
    for(const fault of ['changed','missing']){
      if(fault==='missing')database(db,d=>d.prepare('DELETE FROM blobs WHERE checksum=?').run(key));
      assert.deepEqual(snapshot(db,current).index,b.index);
      assert.equal(s.layered(id).ready_for_requested_action,true);
      const before=readFileSync(db);
      for(const restore of [()=>s.append(id,back),()=>s.appendVerified(id,back),()=>s.write(id,full)]){
        assert.throws(restore,corrupt);
        assert.deepEqual(readFileSync(db),before);
        assert.equal(s.exportStream(id).revision,current);
      }
    }
    database(db,d=>d.prepare('INSERT INTO blobs VALUES(?,?)').run(key,saved));
  }
  const receipt=s.appendVerified(id,back);
  assert.equal(receipt.verification.status,'passed');
  assert.equal(snapshot(db,receipt.committed_revision).key,a.key);
  assert.equal(s.appendVerified(id,back).changed,false);
});

test('a partially reclaimed orphan discovery graph can be created again after compact',t=>{
  const {s,db,rev}=fixture(t,2);
  const a=snapshot(db,rev);
  const saved=database(db,d=>d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(a.key)!.payload_json);
  const original=seed(2).events[0];
  const other={...structuredClone(original),id:'second-catalog'};
  other.features[0].terms.push('TEST ONLY vermilion');
  const current=s.append(id,{authorization,base_revision:rev,request_id:'new-color',events:[other]}).revision;
  const plan=s.planCompact(id,{no_vacuum:true});
  s.compact(id,{authorization:manage,base_revision:current,plan_id:plan.plan_id,no_vacuum:true});
  // Model a batch that has retired A and removed the leaves but not the root.
  database(db,d=>d.prepare('INSERT INTO blobs VALUES(?,?)').run(a.key,saved));
  const receipt=s.appendVerified(id,{authorization,base_revision:current,request_id:'old-color',
    events:[{...original,id:'returning-catalog'}]});
  assert.equal(receipt.verification.status,'passed');
  assert.deepEqual(snapshot(db,receipt.committed_revision).index,a.index);
});

test('batched reads reconstruct unordered rows and reject partial or duplicate responses before reuse',()=>{
  const p=pool(), index=sample(530), root=encodeDiscovery(index,p.put);
  const read: DiscoveryReader = p.read;
  const leaf=hash(index.rows.at(-1)!);
  for (const mode of ['healthy','missing','duplicate']) {
    let batches=0;
    read.batch=(keys,accept)=>{
      batches++;
      assert.ok(keys.length>0 && keys.length<=128);
      for(const key of keys.toReversed()){
        if(key===leaf && mode==='missing')continue;
        accept(key,read(key));
        if(key===leaf && mode==='duplicate')accept(key,read(key));
      }
    };
    const reuse=()=>encodeDiscovery(index,p.put,{root,read});
    p.writes.length=0;
    if(mode==='healthy'){
      assert.deepEqual(readDiscovery(root,read),index);
      assert.equal(batches,6);
      assert.equal(reuse(),root);
      assert.equal(batches,12);
    }else{
      // Maintenance walks need only routing data. Writers must check leaves.
      assert.ok(discoveryChildren(root,read).has(leaf));
      assert.equal(batches,1);
      assert.throws(()=>readDiscovery(root,read),corrupt);
      assert.throws(reuse,corrupt);
    }
    assert.deepEqual(p.writes,[]);
  }
});

test('SQLite reads 512 knowledge rows in bounded SQL batches for both recovery and unguarded publication',t=>{
  const {s,req}=unguarded(t,512);
  const iterate=StatementSync.prototype.iterate;
  const batches:number[]=[];
  t.mock.method(StatementSync.prototype,'iterate',function(this:StatementSync,...args:SQLInputValue[]){
    if(this.sourceSQL.includes('WITH wanted(digest)'))batches.push(args.length);
    return Reflect.apply(iterate,this,args);
  });
  const get=StatementSync.prototype.get;
  const inherited:number[]=[];
  t.mock.method(StatementSync.prototype,'get',function(this:StatementSync,...args:SQLInputValue[]){
    if(this.sourceSQL.includes('relay_valid_blob('))inherited.push(args.length);
    return Reflect.apply(get,this,args);
  });
  const discovery=[16,128,128,128,128,3];
  assert.equal(s.layered(id).ready_for_requested_action,true);
  assert.deepEqual(batches,discovery);
  batches.length=0;
  assert.equal(s.append(id,req).changed,true);
  // Each of the 515 existing IDs also has one current and one history blob.
  assert.deepEqual(batches,discovery);
  assert.deepEqual(inherited,[...Array(8).fill(128),6]);
});

test('retained checks cross batch boundaries, visit only requested slots and never load old row bodies',()=>{
  const p=pool(),index=sample(40);
  const slot=(r:DiscoveryRow)=>parseInt(hash(r.id)[0],16);
  const target=index.rows[0];
  const independent=index.rows.find(r=>slot(r)!==slot(target))!;
  const roots:string[]=[];
  for(let i=0;i<130;i++){
    independent.summary='TEST ONLY ' + i;
    if(i===129)target.summary='TEST ONLY retained';
    roots.push(encodeDiscovery(index,p.put));
  }
  const suspect=hash(target);
  const lists=new Set(roots.map(key=>p.get(key).buckets[slot(target)]));
  assert.equal(lists.size,2);
  const batches:number[]=[],seen=new Set<string>();
  const read:DiscoveryReader=p.read;
  read.batch=(keys,accept)=>{
    batches.push(keys.length);
    for(const key of keys){
      assert.ok(!seen.has(key));
      seen.add(key);
      accept(key,read(key));
    }
  };
  const check=()=>checkRetainedDiscovery([...roots.slice(0,128),roots[0],...roots.slice(128)],
    new Set([suspect]),new Set([slot(target)]),read,index.project_id);
  assert.throws(check,corrupt);
  assert.deepEqual(batches,[128,1,2,1]);
  assert.deepEqual(seen,new Set([...roots,...lists]));
});
