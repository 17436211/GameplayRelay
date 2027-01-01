// TEST ONLY. Every run creates a separate, fictional paper workshop.
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {FILE_BYTES} from '../src/limits.ts';
import {hash} from '../src/data.ts';
import {SqliteProjectStore} from '../src/sqlite-store.ts';
import {compileSnapshot,Store} from '../src/store.ts';
import {authorization,id,manage,seed,source_ref} from './handoff-fixture.ts';

const hot='paper-0';
const body=(i:number)=>('TEST ONLY paper coating '+i+' ').padEnd(19_968,'x');

function setup(t:TestContext,Writer:typeof Store=Store){
  const root=mkdtempSync(join(tmpdir(),'relay-history-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const work=join(root,'work'),mem=join(root,'memory'),dir=join(mem,'projects',id);
  mkdirSync(work);
  const writer=new Writer(mem);
  writer.register(id,work);
  const initial=seed(2);
  const [first,other]=initial.events.filter(e=>e.type==='put_knowledge');
  first.knowledge.body=body(0);
  const rev=writer.append(id,initial).revision;
  const sql=new SqliteProjectStore(dir,id,p=>p,compileSnapshot);
  const update=(base_revision:string,i:number,changeOther=false)=>({
    request_id:'history-batch-'+i,base_revision,authorization,
    events:[{...first,id:'coating-'+i,expected_version:i,knowledge:{...first.knowledge,body:body(i)}},
      ...(changeOther?[{...other,id:'texture-'+i,expected_version:i,knowledge:{...other.knowledge,body:'TEST ONLY grain '+i}}]:[])]
  });
  return {writer,s:new Store(mem),sql,rev,update,first};
}

function inspect<T>(sql:SqliteProjectStore,action:(db:DatabaseSync)=>T){
  const db=new DatabaseSync(sql.dbPath);
  try{return action(db);}finally{db.close();}
}

function historyMap(sql:SqliteProjectStore,revision:string){
  return inspect(sql,db=>{
    const row=db.prepare(`SELECT payload_json FROM revisions JOIN blobs
      ON history_map_checksum=checksum WHERE revision=?`).get(revision)!;
    return JSON.parse(String(row.payload_json)) as Record<string,string|string[]>;
  });
}

function compact(s:Store){
  const {base_revision,plan_id}=s.planCompact(id,{no_vacuum:true});
  s.compact(id,{base_revision,plan_id,no_vacuum:true,authorization:manage});
}

test('100 long updates store one immutable history leaf per version and survive compact and receipt replay',t=>{
  const {s,sql,rev,update,first}=setup(t);
  const samples:Array<{input:ReturnType<typeof update>;revision:string}>=[];
  let revision=rev;
  for(let i=1;i<=100;i++){
    const input=update(revision,i);
    revision=s.append(id,input).revision;
    if(i===1||i===50||i===100)samples.push({input,revision});
  }

  const check=()=>{
    const pinned=sql.readPinnedHistory([hot]);
    assert.equal(pinned.revision,revision);
    const versions=pinned.entries.get(hot)!;
    assert.equal(versions.length,101);
    for(const [i,v] of versions.entries()){
      assert.equal(v.event_id,i===0?first.id:'coating-'+i);
      assert.deepEqual(v.source_ref,source_ref);
      const record=v.record as {version:number;data:unknown};
      assert.equal(record.version,i+1);
      assert.deepEqual(record.data,{...first.knowledge,body:body(i)});
    }
    for(const sample of samples){
      const replay=s.appendVerified(id,sample.input);
      assert.equal(replay.changed,false);
      assert.equal(replay.committed_revision,sample.revision);
      assert.equal(replay.verification.status,'passed');
    }
    assert.equal(s.snapshot(id).revision,revision);
    return versions.map(v=>hash([v]));
  };
  const keys=check();
  assert.equal(new Set(keys).size,101);
  inspect(sql,db=>{
    const maps=db.prepare(`SELECT payload_json FROM revisions r JOIN blobs b
      ON r.history_map_checksum=b.checksum ORDER BY r.rowid`).all();
    assert.equal(maps.length,101);
    let bytes=0;
    for(const [i,row] of maps.entries()){
      const json=String(row.payload_json);
      bytes+=Buffer.byteLength(json);
      assert.deepEqual(JSON.parse(json)[hot],i===0?keys[0]:keys.slice(0,i+1));
    }
    const size=db.prepare('SELECT length(CAST(payload_json AS BLOB)) AS n FROM blobs WHERE checksum=?');
    for(const key of keys)bytes+=Number(size.get(key)!.n);
    // Charge every retained map as well as each distinct leaf. Compare against
    // a lower bound using just the bodies from the old whole-array snapshots.
    const legacyBodyBytes=Buffer.byteLength(body(0))*101*102/2;
    assert.ok(bytes*10<legacyBodyBytes);
  });
  compact(s);
  assert.deepEqual(check(),keys);
  inspect(sql,db=>{
    assert.equal(db.prepare('SELECT count(*) n FROM audit_log').get()!.n,101);
    assert.equal(db.prepare("SELECT count(*) n FROM revisions WHERE history_map_checksum<>''").get()!.n,1);
  });
});

test('the history array budget is identical before commit and on a pinned read',t=>{
  const {s,sql,rev,update}=setup(t);
  const before=readFileSync(sql.dbPath);
  // Exercise the exact size boundary without allocating a 128 MiB fixture.
  const length=Buffer.byteLength;
  let extra=1;
  const mock=t.mock.method(Buffer,'byteLength',(...args:Parameters<typeof length>)=>{
    const raw=args[0];
    if(typeof raw==='string'&&raw.startsWith('[{')&&raw.includes('"event_id":')&&raw.includes('"record":')&&raw.endsWith('}]')&&raw.includes('TEST ONLY paper coating '))
      return FILE_BYTES/2+(raw.includes('coating-1')?1+extra:0);
    return length(...args);
  });
  const input=update(rev,1);
  assert.throws(()=>s.append(id,input),{code:'STORAGE_TOO_LARGE'});
  assert.deepEqual(readFileSync(sql.dbPath),before);
  extra=0;
  const current=s.append(id,input).revision;
  assert.equal(sql.readPinnedHistory([hot]).revision,current);
  extra=1;
  assert.throws(()=>sql.readPinnedHistory([hot]),{code:'CORRUPT_STORE'});
  mock.mock.restore();
});

for(const fault of ['missing','changed']){
  test(`a ${fault} shared history leaf fails read and reuse before commit`,t=>{
    const {s,sql,rev,update}=setup(t);
    const second=s.append(id,update(rev,1)).revision;
    const third=s.append(id,update(second,2)).revision;
    const refs=historyMap(sql,third)[hot];
    assert.ok(Array.isArray(refs));
    assert.deepEqual(historyMap(sql,second)[hot],refs.slice(0,2));
    inspect(sql,db=>{
      if(fault==='missing')db.prepare('DELETE FROM blobs WHERE checksum=?').run(refs[1]);
      else db.prepare('UPDATE blobs SET payload_json=\'[]\' WHERE checksum=?').run(refs[1]);
    });
    const quote='TEST ONLY history of '+hot;
    const before=readFileSync(sql.dbPath);
    assert.throws(()=>s.history(id,{quote,raw_task:quote,ids:[hot]}),{code:'CORRUPT_STORE'});
    const request=update(third,3);
    assert.throws(()=>s.append(id,request),{code:'CORRUPT_STORE'});
    assert.throws(()=>s.appendVerified(id,request),{code:'CORRUPT_STORE'});
    assert.equal(s.snapshot(id).revision,third);
    assert.deepEqual(readFileSync(sql.dbPath),before);
  });
}

const reviewCli=process.env.RELAY_REVIEW_CLI;
if(reviewCli)test('f61b09a whole history arrays coexist with new per-version references after append and compact',async t=>{
  const {Store:OldStore}=await import(pathToFileURL(join(dirname(reviewCli),'store.js')).href);
  const {writer,s,sql,rev,update}=setup(t,OldStore);
  // Build capabilities distinguish readers even with the same CLI and projection versions.
  assert.equal('supported_history_refs' in writer.compatibility(id),false);
  assert.deepEqual(s.compatibility(id).supported_history_refs,['array_checksum','version_checksums']);
  const oldInput=update(rev,1,true);
  const old=writer.append(id,oldInput).revision;
  const other='paper-1';
  const oldMap=historyMap(sql,old);
  assert.equal(typeof oldMap[hot],'string');
  assert.equal(typeof oldMap[other],'string');
  const before=sql.readPinnedHistory([hot,other]).entries;
  assert.equal(before.get(hot)!.length,2);
  assert.equal(before.get(other)!.length,2);
  writer.maintenancePolicy(id,{state:'enabled',authorization:manage});
  writer.runMaintenance(id);
  const newInput=update(old,2);
  const next=s.appendVerified(id,newInput).committed_revision;
  // The earlier collector only understands whole-array roots.
  assert.throws(()=>writer.runMaintenance(id),/relay_gc/);
  const check=()=>{
    const mixed=historyMap(sql,next);
    assert.equal(mixed[other],oldMap[other]);
    assert.ok(Array.isArray(mixed[hot]));
    const after=sql.readPinnedHistory([hot,other]).entries;
    assert.equal(after.get(hot)!.length,3);
    assert.deepEqual(after.get(hot)!.slice(0,2),before.get(hot));
    assert.deepEqual(after.get(other),before.get(other));
    assert.equal(s.appendVerified(id,oldInput).committed_revision,old);
    assert.equal(s.appendVerified(id,newInput).committed_revision,next);
  };
  check();
  compact(s);
  check();
});
