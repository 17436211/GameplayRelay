// TEST ONLY. Each case starts with an independent, fictional paper workshop.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {hash} from '../src/data.ts';
import {Store,compileSnapshot} from '../src/store.ts';
import {SqliteProjectStore} from '../src/sqlite-store.ts';
import {PRE_INCREMENTAL_PROJECTION,PROJECTION_VERSION,SQLITE_CURRENT_SENTINEL} from '../src/version.ts';
import {seed,id,authorization,manage,source_ref,delta} from './handoff-fixture.ts';

const oldBuilds = [['v1 fixture',''],['0.6.1',process.env.RELAY_BASELINE_CLI],['M1',process.env.RELAY_M1_CLI]];
for (const [name,cli] of oldBuilds) {
  if (cli===undefined) continue;
  test(`${name} SQLite upgrade preserves events, retries, interrupts safely and bounds rollback`,async t=>{
    const root=mkdtempSync(join(tmpdir(),'relay-migrate-'));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const mem=join(root,'memory'),work=join(root,'work'),dir=join(mem,'projects',id),db=join(dir,'memory.db');
    mkdirSync(work);
    const s=new Store(mem),initial=seed(32,2);
    const old = cli ? new (await import(pathToFileURL(join(dirname(cli),'store.js')).href)).Store(mem) : null;
    if (old) {
      old.register(id,work);
      old.append(id,structuredClone(initial));
      if (name==='M1') {
        old.maintenancePolicy(id,{state:'enabled',threshold_revisions:1,authorization:manage});
        old.runMaintenance(id);
      }
    } else {
      s.register(id,work);
      const compiled=compileSnapshot({schema_version:'0.3',projection_version:PRE_INCREMENTAL_PROJECTION,project_id:id,events:initial.events});
      new SqliteProjectStore(dir,id,p=>p,compileSnapshot).stageDatabase(db,[{compiled,parentRevision:null}],[],[],hash(compiled.stream));
      writeFileSync(join(dir,'CURRENT'),SQLITE_CURRENT_SENTINEL+'\n');
    }
    function storage() {
      const d=new DatabaseSync(db,{readOnly:true});
      try{return d.prepare("SELECT value FROM store_meta WHERE key='storage_format'").get()!.value;}
      finally{d.close();}
    }
    function needsUpgrade(expected:boolean) {
      const inspection=s.doctor(id,{checks:['integrity']});
      assert.equal(inspection.integrity_passed,true,JSON.stringify(inspection));
      assert.equal(s.compatibility(id).upgrade_required,expected);
      assert.equal(s.maintain(id).upgrade_required,expected);
      assert.equal(s.doctor(id,{checks:['space']}).items.some((item:any)=>item.code==='upgrade_required'),expected);
    }
    function token(){
      const ctx=s.handoff(id);
      assert.ok('context_token' in ctx && ctx.context_token);
      return ctx.context_token;
    }
    const previous=s.exportStream(id);
    assert.equal(previous.stream!.projection_version,PRE_INCREMENTAL_PROJECTION);
    const before=readFileSync(db);
    assert.equal(storage(),'sqlite-v1');
    needsUpgrade(true);
    assert.equal(s.resume(id,{}).status,'ready');
    assert.equal(s.layered(id).status,'ready');
    const p=s.planUpgrade(id);
    assert.equal(p.changed,true);
    const request={plan_id:p.plan_id,base_revision:p.base_revision,entry_confirmation:{...s.cliEntry(),source_ref},
      authorization:{...authorization,action:'upgrade_memory'}};
    assert.throws(()=>s.append(id,{...initial,request_id:'reject-before',base_revision:p.base_revision}),{code:'UPGRADE_REQUIRED'});
    assert.throws(()=>s.prepareHandoff(id,delta(token())),{code:'UPGRADE_REQUIRED'});
    assert.deepEqual(readFileSync(db),before);
    s.beforeCommit=()=>{throw Error('TEST ONLY interruption');};
    assert.throws(()=>s.upgrade(id,request),/TEST ONLY interruption/);
    s.beforeCommit=undefined;
    assert.equal(storage(),'sqlite-v1');
    assert.deepEqual(s.exportStream(id),previous);
    const result=s.upgrade(id,request);
    assert.equal(result.revision,p.target_revision);
    assert.equal(s.upgrade(id,request).changed,false);
    assert.equal(storage(),'sqlite-v2');
    needsUpgrade(false);
    assert.equal(s.planUpgrade(id).changed,false);
    assert.equal(s.exportStream(id).stream!.projection_version,PROJECTION_VERSION);
    assert.deepEqual(s.exportStream(id).stream!.events,previous.stream!.events);
    assert.equal(s.layered(id).status,'ready');
    const checkOld = () => {
      if (!old) return;
      const contents=readFileSync(db);
      assert.throws(()=>old.snapshot(id),/Unsupported SQLite store format/);
      assert.throws(()=>old.planCompact(id,{}),/Unsupported SQLite store format/);
      if (name==='M1') assert.throws(()=>old.runMaintenance(id),/relay_gc/);
      assert.deepEqual(readFileSync(db),contents);
      const replay=s.appendVerified(id,structuredClone(initial));
      assert.equal(replay.changed,false);
      assert.equal(replay.committed_revision,previous.revision);
    };
    checkOld();
    // Pin the unique pre-upgrade discovery root independently of relay_live.
    // Rebuild through compact below, then confirm the original rollback works.
    if (name==='v1 fixture') {
      s.maintenancePolicy(id,{state:'enabled',authorization:manage,retain_recent:1});
      s.runMaintenance(id);
      const d=new DatabaseSync(db);
      try {
        const root=JSON.parse(String(d.prepare('SELECT derived_map_json FROM revisions WHERE revision=?').get(previous.revision)!.derived_map_json)).discovery;
        assert.equal(d.prepare('UPDATE relay_live SET n=0 WHERE checksum=? AND n>0').run(root).changes,1);
        d.exec('UPDATE relay_gc SET dirty=0');
        assert.throws(()=>s.maintain(id,{},true),{code:'STALE_MAINTENANCE'});
        assert.equal(d.prepare('SELECT dirty FROM relay_gc').get()!.dirty,1);
        assert.ok(d.prepare('SELECT 1 FROM blobs WHERE checksum=?').get(root));
      }finally{d.close();}
    }
    const plan=s.planCompact(id,{no_vacuum:true});
    s.compact(id,{no_vacuum:true,plan_id:plan.plan_id,base_revision:plan.base_revision,authorization:manage});
    checkOld();
    const rollback={backup_id:result.backup_id,base_revision:result.revision,authorization:{...authorization,action:'rollback_upgrade'}};
    s.beforeCommit=()=>{throw Error('TEST ONLY rollback interruption');};
    assert.throws(()=>s.rollbackUpgrade(id,rollback),/TEST ONLY rollback interruption/);
    s.beforeCommit=undefined;
    assert.equal(storage(),'sqlite-v2');
    assert.equal(s.layered(id).status,'ready');
    s.rollbackUpgrade(id,rollback);
    assert.equal(storage(),'sqlite-v1');
    assert.deepEqual(s.exportStream(id),previous);
    assert.equal(s.compatibility(id).paused,true);
    if (old) {
      assert.equal(old.resume(id,{}).status,'ready');
      assert.equal(old.append(id,structuredClone(initial)).changed,false);
      if (name==='M1') old.runMaintenance(id);
    }
    assert.equal(s.upgrade(id,request).revision,result.revision);
    const fresh=s.prepareHandoff(id,delta(token()));
    const committed=s.appendVerified(id,fresh.request);
    assert.equal(committed.committed_revision,fresh.report.candidate_revision);
    assert.throws(()=>s.rollbackUpgrade(id,{...rollback,base_revision:committed.revision}),{code:'ROLLBACK_HAS_NEW_WRITES'});
    assert.equal(s.appendVerified(id,fresh.request).changed,false);
    assert.equal(s.snapshot(id).revision,committed.revision);
  });
}
