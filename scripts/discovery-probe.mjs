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

const baseline=process.env.RELAY_BASELINE_CLI;
assert.ok(baseline&&basename(baseline)==='cli.js'&&existsSync(baseline),
 'Set RELAY_BASELINE_CLI to the d5c405a build of dist/cli.js. See docs/m2-discovery-probe.md.');
const fromBaseline=file=>import(pathToFileURL(resolve(dirname(baseline),file)).href);
assert.equal((await fromBaseline('version.js')).CLI_VERSION,'0.6.1','Expected the v0.6.1 baseline.');
const {Store:Original}=await fromBaseline('store.js');
const rounds=20;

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
  const modules=new Set();
  let moduleBytes=0;
  const projections=revisions.map(({derived_map_json,modules_map_json},i)=>{
   const key=JSON.parse(derived_map_json).discovery;
   const value=JSON.parse(read.get(key).payload_json);
   assert.equal(hash(value),key);
   for(const k of Object.values(JSON.parse(modules_map_json))){
    if(i&&!modules.has(k))moduleBytes+=Buffer.byteLength(read.get(k).payload_json);
    modules.add(k);
   }
   return value;
  });
  return {projections,moduleBytes,dbGrowth:size()-initial};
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
 const whole=measure(a.projections,false),split=measure(b.projections,true);
 const buckets=measure(b.projections,true,true);
 assert.equal(split.changedRows,rounds*(addState?2:1));
 assert.equal(buckets.changedRows,split.changedRows);
 const drop=(k,layout=split)=>Number((100*(1-layout[k]/whole[k])).toFixed(2));
 console.log(JSON.stringify({short,addState,rounds,seedRows:a.projections[0].rows.length,
  finalRows:a.projections.at(-1).rows.length,baselineDbGrowth:a.dbGrowth,m1DbGrowth:b.dbGrowth,
  moduleBytes:b.moduleBytes,whole,split,payloadDrop:drop('payloadGrowth'),blobFileDrop:drop('blobFileGrowth'),buckets,bucketPayloadDrop:drop('payloadGrowth',buckets),bucketFileDrop:drop('blobFileGrowth',buckets)}));
}
