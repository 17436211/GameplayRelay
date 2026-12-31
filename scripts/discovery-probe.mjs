// TEST ONLY. Run from a clean GameplayRelay checkout with RELAY_BASELINE_CLI
// set to the separately built d5c405a/dist/cli.js. No existing Memory is read.
import {DatabaseSync} from 'node:sqlite';
import {existsSync,mkdirSync,mkdtempSync,statSync,rmSync} from 'node:fs';
import {join,resolve,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {seed,id,authorization,capture,source_ref,scope} from '../tests/handoff-fixture.ts';
import {canonical,hash} from '../dist/data.js';
import {Store} from '../dist/store.js';
import {discoveryChildren,readDiscovery} from '../dist/discovery-storage.js';

const baseline=process.env.RELAY_BASELINE_CLI;
assert.ok(baseline&&basename(baseline)==='cli.js'&&existsSync(baseline),
 'Set RELAY_BASELINE_CLI to the d5c405a build of dist/cli.js. See docs/m2-discovery-probe.md.');
const fromBaseline=file=>import(pathToFileURL(resolve(dirname(baseline),file)).href);
assert.equal((await fromBaseline('version.js')).CLI_VERSION,'0.6.1','Expected the v0.6.1 baseline.');
const {Store:Original}=await fromBaseline('store.js');
const rounds=20;

// A separate in-memory sizing experiment for ModuleMemory. Preserve the
// existing per-module root, replacing record arrays with ordered digests.
// Include each new object's key, but ignore identical revision map overhead.
function moduleProbe(){
 const blobs=new Map();
 const stats={wholeBytes:0,wholeObjects:0,splitBytes:0,splitObjects:0};
 const put=(item,i)=>{
  const key=hash(item);
  if(!blobs.has(key)){
   const raw=canonical(item);
   blobs.set(key,raw);
   if(i){stats.splitBytes+=Buffer.byteLength(raw)+Buffer.byteLength(key);stats.splitObjects++;}
  }
  return key;
 };
 const get=key=>JSON.parse(blobs.get(key));
 const mapLists=(module,fn)=>Object.fromEntries(Object.entries(module).map(([key,value])=>
  [key,Array.isArray(value)?value.map(fn):value]));
 function record(key,raw,i){
  if(i){stats.wholeBytes+=Buffer.byteLength(raw)+Buffer.byteLength(key);stats.wholeObjects++;}
  const value=JSON.parse(raw);
  assert.equal(hash(value),key);
  const root=put(mapLists(value,item=>put(item,i)),i);
  assert.deepEqual(mapLists(get(root),get),value);
 }
 return {stats,record};
}

function collect(Implementation,addState,short){
 const root=mkdtempSync(join(tmpdir(),'relay-test-only-'));
 let db;
 try{
  const mem=join(root,'mem'),workspace=join(root,'work');
  mkdirSync(workspace);
  const s=new Implementation(mem);
  s.register(id,workspace);
  const start=seed(128,0,true);
  if(short)for(const e of start.events)if(e.type==='put_knowledge')e.knowledge.body='TEST ONLY short';
  const task=start.events.find(e=>e.type==='put_task'&&e.task.id==='lamp').task;
  let revision=s.append(id,start).revision;
  const dbPath=join(mem,'projects',id,'memory.db'),size=()=>statSync(dbPath).size;
  const initial=size();
  for(let i=1;i<=rounds;i++){
   const events=[];
   if(addState)events.push({type:'record_state',state:{...scope,id:'paper-test-'+i,source_ref,
    requirement_id:'rib-0',fact:'TEST ONLY fold '+i,verification:[],
    observed_at:'2025-02-01T00:00:00Z',verification_status:'implemented_unverified'}});
   events.push({type:'put_task',expected_version:i,task:{...task,next_action:'TEST ONLY measure '+i,
    capture:capture(addState?['states']:[])}});
   const request={authorization,base_revision:revision,request_id:'test-batch-'+i,
    events:events.map((e,j)=>({...e,id:'test-event-'+i+'-'+j,source_ref,recorded_at:'2025-02-02T00:00:00Z'}))};
   const receipt=s.append(id,request);
   assert.equal(receipt.changed,true);
   revision=receipt.revision;
  }
  assert.equal(s.layered?s.layered(id,{}).ready_for_requested_action:s.resume(id,{max_bytes:65536}).ready_for_requested_action,true);
  db=new DatabaseSync(dbPath,{readOnly:true});
  const read=db.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
  const revisions=db.prepare('SELECT derived_map_json,modules_map_json FROM revisions ORDER BY rowid').all();
  assert.equal(revisions.length,rounds+1);
  const modules=new Set(),seen=new Set();
  const moduleLayout=moduleProbe();
  const raw=key=>read.get(key)?.payload_json;
  // Charge each newly reachable object once, including rows, routing lists
  // and roots. Attribute digest keys and per-revision root pointers separately.
  const discovery={payloadBytes:0,keyBytes:0,pointerBytes:0,objects:0,totalBytes:0};
  let moduleBytes=0;
  const projections=revisions.map(({derived_map_json,modules_map_json},i)=>{
   const key=JSON.parse(derived_map_json).discovery;
   const value=readDiscovery(key,raw,id);
   const children=discoveryChildren(key,raw,id);
   if(Implementation===Original){
    assert.equal(children.size,0);
    assert.equal(hash(value),key);
   }else{
    assert.equal(JSON.parse(raw(key)).layout,'discovery-v1');
    assert.ok(children.size>value.rows.length,'Expected row objects and routing lists.');
   }
   if(i)discovery.pointerBytes+=Buffer.byteLength(key);
   for(const digest of [key,...children]){
    if(i&&!seen.has(digest)){
     discovery.objects++;
     discovery.payloadBytes+=Buffer.byteLength(raw(digest));
     discovery.keyBytes+=Buffer.byteLength(digest);
    }
    seen.add(digest);
   }
   for(const k of Object.values(JSON.parse(modules_map_json))){
    if(modules.has(k))continue;
    moduleLayout.record(k,raw(k),i);
    if(i)moduleBytes+=Buffer.byteLength(raw(k));
    modules.add(k);
   }
   return value;
  });
  discovery.totalBytes=discovery.payloadBytes+discovery.keyBytes+discovery.pointerBytes;
  return {projections,moduleBytes,modules:moduleLayout.stats,dbGrowth:size()-initial,discovery};
 }finally{db?.close();rmSync(root,{recursive:true,force:true});}
}

// Compare whole snapshots, ordered row digests and stable buckets. Each
// layout uses a separate SQLite file containing only the product's blobs table.
// Revision root pointers stay in memory and do not count towards file growth.
function measure(projections,split,bucketed=false){
 const root=mkdtempSync(join(tmpdir(),'relay-test-only-blobs-'));
 const file=join(root,'test.db');
 const db=new DatabaseSync(file);
 try{
  db.exec('CREATE TABLE blobs(checksum TEXT PRIMARY KEY,payload_json TEXT NOT NULL) STRICT');
  const insert=db.prepare('INSERT OR IGNORE INTO blobs VALUES(?,?)');
  const select=db.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
  const get=k=>{const value=JSON.parse(select.get(k).payload_json);assert.equal(hash(value),k);return value};
  const put=x=>{const key=hash(x);insert.run(key,canonical(x));return key};
  const stats=()=>({bytes:db.prepare('SELECT sum(length(CAST(payload_json AS BLOB))) b FROM blobs').get().b,file:statSync(file).size});
  let initial,changedRows=0;
  const roots=projections.map(({rows,...identity},i)=>{
   db.exec('BEGIN');
   const before=db.prepare('SELECT count(*) n FROM blobs').get().n;
   const rowKeys=split?rows.map(put):rows;
   if(i&&split)changedRows+=db.prepare('SELECT count(*) n FROM blobs').get().n-before;
   let key;
   if(bucketed){
    // 16 stable buckets. Inserting one row doesn't shift the boundaries of other lists.
    const groups=Array.from({length:16},()=>[]);
    rows.forEach((row,j)=>groups[parseInt(hash(row.id)[0],16)].push(rowKeys[j]));
    key=put({...identity,buckets:groups.map(put)});
   }else key=put({...identity,rows:rowKeys});
   db.exec('COMMIT');
   if(i===0)initial=stats();
   return key;
  });
  for(const [i,key] of roots.entries()){
   const value=get(key);
   if(bucketed){
    value.rows=value.buckets.flatMap(get).map(get).sort((a,b)=>a.id.localeCompare(b.id,'en'));
    delete value.buckets;
   }else if(split)value.rows=value.rows.map(get);
   assert.deepEqual(value,projections[i]);
  }
  const end=stats();
  return {payloadGrowth:end.bytes-initial.bytes,blobFileGrowth:end.file-initial.file,...(split?{changedRows}:{})};
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
}
for(const short of [false,true])for(const addState of [false,true]){
 const a=collect(Original,addState,short),b=collect(Store,addState,short);
 assert.deepEqual(a.projections,b.projections);
 assert.equal(a.moduleBytes,b.moduleBytes);
 assert.deepEqual(a.modules,b.modules);
 assert.equal(a.discovery.objects,rounds);
 // Test the unrounded ratio from the actual two product stores. A good
 // prototype result alone does not satisfy the production storage gate.
 const actualDrop=k=>Number((100*(1-b.discovery[k]/a.discovery[k])).toFixed(2));
 const product={baseline:a.discovery,m2:b.discovery,
  payloadDrop:actualDrop('payloadBytes'),storageDrop:actualDrop('totalBytes')};
 const whole=measure(a.projections,false),split=measure(b.projections,true);
 const buckets=measure(b.projections,true,true);
 assert.equal(whole.payloadGrowth,a.discovery.payloadBytes);
 assert.equal(split.changedRows,rounds*(addState?2:1));
 assert.equal(buckets.changedRows,split.changedRows);
 const drop=(k,layout=split)=>Number((100*(1-layout[k]/whole[k])).toFixed(2));
 console.log(JSON.stringify({short,addState,rounds,seedRows:a.projections[0].rows.length,
  finalRows:a.projections.at(-1).rows.length,baselineDbGrowth:a.dbGrowth,m2DbGrowth:b.dbGrowth,product,
  moduleBytes:b.moduleBytes,modules:b.modules,whole,split,payloadDrop:drop('payloadGrowth'),blobFileDrop:drop('blobFileGrowth'),buckets,bucketPayloadDrop:drop('payloadGrowth',buckets),bucketFileDrop:drop('blobFileGrowth',buckets)}));
 for(const k of ['payloadBytes','totalBytes']){
  assert.ok(b.discovery[k]*10<=a.discovery[k],'Expected at least 90% lower discovery growth for '+k);
 }
}
