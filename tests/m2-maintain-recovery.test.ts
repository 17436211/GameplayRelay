// TEST ONLY. Crash a separate writer against a disposable paper workshop.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {run} from '../src/cli.ts';
import type {Store} from '../src/store.ts';
import {fixture,id,manage} from './handoff-fixture.ts';

function leaveHotJournal(file:string){
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(process.argv[1]);
    db.exec(\`
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=FULL;
      PRAGMA cache_size=2;
      BEGIN IMMEDIATE;
      UPDATE store_meta SET value='TEST ONLY uncommitted' WHERE key='current_revision';
      CREATE TABLE test_only_uncommitted(pad BLOB);
      INSERT INTO test_only_uncommitted VALUES(zeroblob(262144));
    \`);
    process.exit(77);
  `,file],{encoding:'utf8',timeout:15000});
  assert.equal(child.status,77,child.stderr);
  assert.ok(readFileSync(file+'-journal').length>512);
}

for(const mode of ['policy','one-shot']){
  test(`maintain --run recovers a hot rollback journal before sampling (${mode})`,t=>{
    const {s,mem,rev,db,root}=fixture(t);
    const lock=join(mem,'projects',id,'writer.lock'),journal=db+'-journal';
    const args=['maintain','--store',mem,'--project',id],execute=[...args,'--run'];
    if(mode==='policy')s.maintenancePolicy(id,{state:'enabled',authorization:manage});
    else{
      const {base_revision,plan_id}=s.maintain(id);
      const file=join(root,'approval.json');
      writeFileSync(file,JSON.stringify({base_revision,plan_id,authorization:manage}));
      execute.push('--input',file);
    }
    const before=s.exportStream(id);
    leaveHotJournal(db);
    const dirtyDb=readFileSync(db),dirtyJournal=readFileSync(journal);
    const deep=['doctor','--store',mem,'--project',id,'--checks','integrity'];
    assert.throws(()=>run(deep),{code:'WRITE_RECOVERY_REQUIRED'});
    assert.throws(()=>run(args),{code:'WRITE_RECOVERY_REQUIRED'});
    writeFileSync(lock,'TEST ONLY active writer',{flag:'wx'});
    assert.throws(()=>run(deep),{code:'WRITE_LOCKED'});
    assert.throws(()=>run(execute),{code:'WRITE_LOCKED'});
    assert.equal(readFileSync(lock,'utf8'),'TEST ONLY active writer');
    assert.deepEqual(readFileSync(db),dirtyDb);
    assert.deepEqual(readFileSync(journal),dirtyJournal);
    unlinkSync(lock);

    const result=run(execute) as ReturnType<Store['maintain']>;
    assert.ok('maintenance' in result&&result.maintenance.units>0);
    assert.equal(result.business_written,false);
    assert.equal(result.base_revision,rev);
    assert.equal(result.space_after.revision,rev);
    assert.equal(existsSync(lock),false);
    assert.equal(existsSync(journal),false);
    assert.deepEqual(s.exportStream(id),before);
    const reopened=new DatabaseSync(db,{readOnly:true});
    try{
      assert.equal(reopened.prepare("SELECT 1 FROM sqlite_master WHERE name='test_only_uncommitted'").get(),undefined);
      assert.equal(reopened.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
    }finally{reopened.close();}
  });
}
