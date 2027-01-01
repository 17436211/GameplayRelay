// TEST ONLY. Optional transaction attribution in the disposable G fixtures.
// No changes to journal_mode, synchronous, transaction or product files.
import assert from 'node:assert/strict';
import {readFileSync,statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

const tick=()=>process.hrtime.bigint();
const utc=()=>new Date().toISOString();
function gap(){
  // Keep snapshot copying outside the millisecond wall-clock windows used
  // to correlate OS traces (especially with a coarse Windows clock).
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
}
function observe(file,action){
  const db=new DatabaseSync(file,{readOnly:true});
  try{return action(db);}finally{db.close();}
}

function before(file){
  return observe(file,db=>({
    pageSize:db.prepare('PRAGMA page_size').get().page_size,
    lastBlob:db.prepare('SELECT max(rowid) AS n FROM blobs').get().n,
    pageCount:db.prepare('PRAGMA page_count').get().page_count,
    freePages:db.prepare('PRAGMA freelist_count').get().freelist_count,
  }));
}

function layout(file,prior,original) {
  const bytes=readFileSync(file),size=prior.pageSize;
  assert.equal(original.length,size*prior.pageCount);
  assert.equal(bytes.length%size,0);
  const changedPages=[];
  for(let offset=0;offset<bytes.length;offset+=size) {
    if(!bytes.subarray(offset,offset+size).equals(original.subarray(offset,offset+size)))
      changedPages.push(offset/size+1);
  }
  return observe(file,db=>{
    const names=new Map([[1,'sqlite_schema']]);
    const dbstat=!!db.prepare("SELECT 1 FROM pragma_module_list WHERE name='dbstat'").get();
    const tree=dbstat?'SELECT pageno,name FROM dbstat':'SELECT rootpage AS pageno,name FROM sqlite_schema WHERE rootpage>0';
    for(const row of db.prepare(tree).iterate())names.set(row.pageno,row.name);
    const owners=Object.create(null);
    for(const n of changedPages) (owners[names.get(n)??'unclassified']??=[]).push(n);
    const row=db.prepare("SELECT * FROM revisions WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')").get();
    const get=db.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
    const categories=new Map();
    const add=(k,kind)=>{if(k&&!categories.has(k))categories.set(k,kind);};
    add(row.delta_events_checksum,'delta');
    add(row.base_events_checksum,'checkpoint');
    add(row.manifest_checksum,'manifest');
    for(const [kind,key] of Object.entries(JSON.parse(row.derived_map_json)))add(key,kind);
    for(const key of Object.values(JSON.parse(row.modules_map_json)))add(key,'module');
    for(const kind of ['history','records']){
      const key=row[kind+'_map_checksum'];
      add(key,kind+'_map');
      for(const key2 of Object.values(JSON.parse(get.get(key).payload_json)).flat())add(key2,kind);
    }
    const newPayloads=Object.create(null);
    let newPayloadBytes=0;
    for(const b of db.prepare('SELECT checksum,length(CAST(payload_json AS BLOB)) AS n FROM blobs WHERE rowid>?').iterate(prior.lastBlob)){
      const k=categories.get(b.checksum)??'discovery_child';
      const a=newPayloads[k]??={count:0,bytes:0};
      a.count++;a.bytes+=b.n;newPayloadBytes+=b.n;
    }
    // Byte-different pages are not OS writes. Repeated writes and pages
    // returning to their original bytes require a separate native trace.
    return {dbstat,changedPages,owners,logicalGrowth:bytes.length-original.length,
      freePagesAfter:db.prepare('PRAGMA freelist_count').get().freelist_count,
      newPayloadBytes,newPayloads};
  });
}

// Instrument only this synchronous process and restore the method on
// failure. There is exactly one BEGIN IMMEDIATE and one corresponding COMMIT
// in the measured append. Read transactions do not count as publications.
export function captureIo(file,original,action) {
  assert.match(file,/relay-test-only-profile-[^\\/]+[\\/]memory[\\/]projects[\\/]test-lantern[\\/]memory\.db$/);
  const prior=before(file);
  const exec=DatabaseSync.prototype.exec;
  const info={pid:process.pid,dbPath:file,...prior};
  let writer,commits=0;
  DatabaseSync.prototype.exec=function(sql){
    if(sql==='BEGIN IMMEDIATE;'){
      assert.equal(writer,undefined);
      writer=this;
      info.journalMode=this.prepare('PRAGMA journal_mode').get().journal_mode;
      info.synchronous=this.prepare('PRAGMA synchronous').get().synchronous;
      assert.equal(info.journalMode,'delete');
      assert.equal(info.synchronous,2);
    }
    if(this!==writer||sql!=='COMMIT;')return exec.call(this,sql);
    commits++;
    info.journalBeforeCommit=statSync(file+'-journal').size;
    info.commitStartUtc=utc();
    const start=tick();
    const value=exec.call(this,sql);
    const end=tick();
    info.commitEndUtc=utc();
    info.commitMs=Number(end-start)/1e6;
    info.commitStartNs=String(start);
    info.commitEndNs=String(end);
    return value;
  };
  let result;
  try{
    gap();
    info.startUtc=utc();
    info.startNs=String(tick());
    result=action();
    info.endNs=String(tick());
    info.endUtc=utc();
    gap();
  }finally{ DatabaseSync.prototype.exec=exec; }
  assert.equal(commits,1,'Expected one publication');
  assert.ok(info.journalBeforeCommit>0);
  return {result,info:{...info,...layout(file,prior,original)}};
}
