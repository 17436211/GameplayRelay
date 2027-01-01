// TEST ONLY. Microbenchmark on the real L10000 publication set, after the
// product verifier has accepted it. No database or key-set arguments.
// Neither calibration nor this instrumented append is an acceptance sample.
import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {SqliteProjectStore} from '../dist/sqlite-store.js';
import {FILE_BYTES} from '../dist/limits.js';

const valid=(key,raw)=>typeof raw==='string' && Buffer.byteLength(raw)<=FILE_BYTES && hash('sha256',raw,'hex')===key;
function variant(db,keys,kind,size){
  // Keep all blobs in scope, including fully inherited maps. Never hold
  // potentially large rows from an entire result batch in JavaScript.
  const iterate=kind==='stream';
  const select=iterate?'checksum,payload_json':'sum(relay_probe_sha(checksum,payload_json)) AS valid';
  if(!iterate)db.function('relay_probe_sha',{directOnly:true,deterministic:true},(key,raw)=>Number(valid(key,raw)));
  let query;
  for(let i=0;i<keys.length;i+=size){
    const batch=keys.slice(i,i+size);
    if(!query||batch.length<size){
      const bindings=batch.map(()=>'(?)').join(',');
      const join='FROM wanted CROSS JOIN blobs WHERE checksum=wanted.digest';
      query=db.prepare('WITH wanted(digest) AS (VALUES '+bindings+') SELECT '+select+' '+
        (kind==='rowid'?'FROM blobs WHERE rowid IN (SELECT blobs.rowid '+join+')':join));
      if(iterate)query.setReturnArrays(true);
    }
    let n=0;
    if(iterate){
      for(const row of query.iterate(...batch)){
        if(!valid(row[0],row[1]))throw Error('damaged object');
        n++;
      }
    }else n=query.get(...batch).valid;
    if(n!==batch.length)throw Error('missing or damaged object');
  }
}

const choices=[['udf',128],['stream',128],['rowid',128],['udf',512],['stream',512],['rowid',512]];
function faultControls(){
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE blobs(checksum TEXT PRIMARY KEY, payload_json TEXT NOT NULL) STRICT');
    const put=db.prepare('INSERT INTO blobs VALUES(?,?)');
    const keys=Array.from({length:515},(_,i)=>{
      const raw=JSON.stringify(['TEST ONLY 灯纸',i]);
      const key=hash('sha256',raw,'hex');put.run(key,raw);return key;
    });
    for(const [kind,size] of choices)variant(db,keys,kind,size);
    db.prepare("UPDATE blobs SET payload_json='[]' WHERE checksum=?").run(keys[514]);
    for(const [kind,size] of choices)assert.throws(()=>variant(db,keys,kind,size),/damaged/);
    db.prepare('DELETE FROM blobs WHERE checksum=?').run(keys[514]);
    for(const [kind,size] of choices)assert.throws(()=>variant(db,keys,kind,size),/missing/);
  }finally{db.close();}
}

// Use balanced rotations and reverse rotations on the same warm connection.
// The set is captured from an unmodified writer; do not recalculate it from
// an approximation of the operation. Restore the prototype immediately.
export function instrumentInherited(emit){
  faultControls();
  const proto=SqliteProjectStore.prototype,original=proto.verifyInherited;
  assert.equal(typeof original,'function');
  let complete=false;
  proto.verifyInherited=function(db,set){
    original.call(this,db,set);
    if(set.size<9000)return;
    proto.verifyInherited=original;
    const keys=[...set];
    emit({type:'verificationSet',count:set.size,digest:hash('sha256',JSON.stringify(keys),'hex'),
      cases:choices.length,missingAndCorruptRejected:true});
    for(let i=-2;i<24;i++){
      for(let j=0;j<choices.length;j++){
        const index=((i+choices.length)+(i%2?choices.length-j:j))%choices.length;
        const [kind,size]=choices[index];
        const cpu=process.cpuUsage();
        const start=performance.now();
        if(!index)original.call(this,db,set);
        else variant(db,keys,kind,size);
        const ms=performance.now()-start;
        const used=process.cpuUsage(cpu);
        emit({type:'verification',i,j,kind,size,ms,cpuMs:(used.user+used.system)/1000,rssBytes:process.memoryUsage.rss()});
      }
    }
    complete=true;
  };
  return ()=>{proto.verifyInherited=original;assert.ok(complete,'L10000 verifier not observed');};
}
