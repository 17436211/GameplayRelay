// TEST ONLY. Inject one failed OS call in a disposable CLI process.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,unlinkSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {fixture,id,delta,authorization} from './handoff-fixture.ts';
import {normalizeAuthorization} from '../src/store.ts';
import {cliError} from '../src/cli-errors.ts';

test('TEST ONLY authorization never falls back to user_text for missing or empty quotes',t=>{
  const {s,db,root,mem}=fixture(t);
  const initial=readFileSync(db);
  const ctx=s.handoff(id);assert.ok('context_token' in ctx);
  const input=join(root,'input.json'),out=join(root,'out.json');
  for(const quote of [undefined,null,'',' \t \n　']){
    const auth={...authorization,source_ref:{...authorization.source_ref,quote}};
    for(const value of [auth,{...auth,user_text:'TEST ONLY not a replacement'}]){
      assert.throws(()=>normalizeAuthorization(value,id,'write_memory'),error=>{
        const {error:e}=cliError(error);
        assert.equal(e.field,'authorization.source_ref.quote');
        assert.equal(e.retry_policy,'stop');return true;
      });
    }
    writeFileSync(input,JSON.stringify({...delta(ctx.context_token!),authorization:auth}));
    const child=spawnSync(process.execPath,['dist/cli.js','prepare','--preview-resume','--input',input,'--out',out,
      '--store',mem,'--project',id],{encoding:'utf8'});
    assert.equal(child.status,1);
    const {error}=JSON.parse(child.stdout);
    assert.equal(error.field,'authorization.source_ref.quote');
    assert.equal(error.retry_policy,'stop');
    assert.equal(existsSync(out),false);
  }
  assert.deepEqual(readFileSync(db),initial);
});

test('TEST ONLY invalid authorization text identifies its original field and stops before preparing a file',t=>{
  const {s,db,root,mem}=fixture(t);
  const before=readFileSync(db);
  const ctx=s.handoff(id);assert.ok('context_token' in ctx);
  const input=join(root,'input.json'),out=join(root,'out.json');
  for(const [key,example,max] of [['uri',null,4000],['anchor','  \t',2000],['user_text',null,20000]] as const){
    const field=key==='user_text'?'authorization.user_text':'authorization.source_ref.'+key;
    const withValue=(value:unknown)=>key==='user_text'?{...authorization,user_text:value}:
      {...authorization,source_ref:{...authorization.source_ref,[key]:value}};
    for(const value of [null,'','  \t',0,'\0','x'.repeat(max+1)]){
      assert.throws(()=>normalizeAuthorization(withValue(value),id,'write_memory'),e=>{
        const {error}=cliError(e);
        assert.equal(error.field,field);
        assert.equal(error.retry_policy,'stop');return true;
      });
    }
    writeFileSync(input,JSON.stringify({...delta(ctx.context_token!),authorization:withValue(example)}));
    const child=spawnSync(process.execPath,['dist/cli.js','prepare','--preview-resume','--input',input,'--out',out,
      '--store',mem,'--project',id],{encoding:'utf8'});
    assert.equal(child.status,1);
    const {error}=JSON.parse(child.stdout);
    assert.equal(error.field,field);
    assert.equal(error.retry_policy,'stop');
    assert.equal(existsSync(out),false);
  }
  assert.deepEqual(normalizeAuthorization(authorization,id,'write_memory'),
    {...authorization,user_text:authorization.source_ref.quote});
  assert.deepEqual(readFileSync(db),before);
});

for(const mode of ['plain','verified','both','prior','replay','write','unchanged','registry','unknown']){
  test('TEST ONLY EPERM releasing writer.lock preserves publication and verification: '+mode,t=>{
    const {s,mem,db,root,rev}=fixture(t);
    const ctx=s.handoff(id);assert.ok('context_token' in ctx);
    const body=mode==='registry'?{...delta(ctx.context_token!,{
      code_refs:[{path:'fold.txt',scope:'file',sha256:null,observed_at:null}]}),capture_code_baselines:true}:delta(ctx.context_token!);
    const request=s.prepareHandoff(id,body).request!;
    const target=request.handoff!.candidate_revision;
    const input=join(root,'append.json'),lock=join(mem,'projects',id,'writer.lock');
    if(mode==='replay'){
      s.appendVerified(id,request);
      const next=s.handoff(id);assert.ok('context_token' in next);
      s.appendVerified(id,s.prepareHandoff(id,delta(next.context_token!,{next_action:'TEST ONLY trim'})).request!);
      assert.notEqual(s.snapshot(id).revision,target);
    }
    const stream=s.exportStream(id).stream!;
    writeFileSync(input,JSON.stringify(mode==='unchanged'?{authorization,base_revision:rev,stream}:mode==='write'?
      {authorization,base_revision:rev,stream:{...stream,events:[...stream.events,...request.events]}}:
      mode==='prior'?{...request,base_revision:'b'.repeat(64)}:request));
    const hook=join(root,'inject.mjs');
    writeFileSync(hook,`
      import fs from 'node:fs';
      import {DatabaseSync} from 'node:sqlite';
      import {syncBuiltinESMExports} from 'node:module';
      import {basename} from 'node:path';
      import {SqliteProjectStore} from ${JSON.stringify(pathToFileURL(resolve('dist/sqlite-store.js')).href)};
      const unlink=fs.unlinkSync;
      let attempts=0;
      fs.unlinkSync=function(p){
        if (basename(p)!=='writer.lock') return unlink(p);
        if (++attempts>1)throw Error('unexpected automatic retry');
        throw Object.assign(Error('TEST ONLY locked'),{code:'EPERM'});
      };
      syncBuiltinESMExports();
      if(${mode==='unknown'}){
        const exec=DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec=function(sql){
          const publishing=sql==='COMMIT;'&&this.isTransaction&&
            this.prepare('SELECT 1 FROM audit_log WHERE request_id=?').get(${JSON.stringify(request.request_id)});
          exec.call(this,sql);
          if(publishing)throw Error('TEST ONLY lost commit response');
        };
      }
      if(${mode==='both'})SqliteProjectStore.prototype.verifyReceipt=()=>{throw Object.assign(Error(),{code:'TEST_ONLY_READBACK'});};
    `);
    const full=mode==='write'||mode==='unchanged';
    const cmd=[full?'write':'append','--store',mem,'--project',id,'--input',input];
    if(!full&&mode!=='plain')cmd.push('--verify');
    const before=readFileSync(db);
    const child=spawnSync(process.execPath,['--import',pathToFileURL(hook).href,'dist/cli.js',...cmd],{encoding:'utf8'});
    assert.equal(child.status,1,child.stderr+child.stdout);
    const {error}=JSON.parse(child.stdout);
    assert.equal(error.retry_policy,'stop');
    assert.deepEqual(error.details.unlock_error,{lock:'writer.lock',code:'EPERM'});
    assert.equal(existsSync(lock),true);
    assert.equal(existsSync(join(mem,'registry.lock')),false);
    if(mode==='unchanged'){
      assert.equal(error.code,'LOCK_RELEASE_FAILED');
      assert.equal(error.details.phase,'unlock');
      assert.equal(error.details.commit_state,'not_committed');
      assert.equal(error.details.changed,false);
      assert.equal(error.details.revision,rev);
      assert.equal(error.details.verification.status,'not_requested');
      for(const key of ['committed_revision','request_id','replayed'])assert.equal(Object.hasOwn(error.details,key),false);
      assert.deepEqual(readFileSync(db),before);
      const d=new DatabaseSync(db,{readOnly:true});
      try {assert.deepEqual(d.prepare('SELECT request_id FROM audit_log').all().map(a=>a.request_id),['seed']);}
      finally {d.close();}
      return;
    }
    if(mode==='prior'){
      assert.equal(error.code,'STALE_REVISION');
      assert.notEqual(error.details.commit_state,'committed');
      assert.deepEqual(readFileSync(db),before);return;
    }
    if(mode==='unknown'){
      assert.equal(error.code,'COMMIT_UNKNOWN');
      assert.equal(error.details.commit_state,'unknown');
      assert.equal(error.details.request_id,request.request_id);
      assert.equal(error.details.retry,'stop');
      assert.equal(error.details.committed_revision,undefined);
    }else{
      assert.equal(error.code,mode==='both'?'COMMITTED_VERIFY_FAILED':'COMMITTED_UNLOCK_FAILED');
      assert.equal(error.details.commit_state,'committed');
      assert.equal(error.details.committed_revision,target);
      assert.equal(error.details.verification.status,
        mode==='both'?'failed':['plain','write'].includes(mode)?'not_requested':'passed');
      if(mode==='both')assert.equal(error.details.verification.code,'TEST_ONLY_READBACK');
      if(mode==='write'){assert.equal(s.snapshot(id).revision,target);return;}
      assert.equal(error.details.replayed,mode==='replay');
      assert.equal(error.details.request_id,request.request_id);
      if(mode==='replay')assert.notEqual(error.details.revision,target);
    }
    const after=readFileSync(db),owner=readFileSync(lock);
    assert.throws(()=>s.appendVerified(id,request),{code:'WRITE_LOCKED'});
    assert.deepEqual(readFileSync(lock),owner);
    // Simulate the test operator after the owning test process has exited.
    assert.equal(JSON.parse(owner.toString()).pid,child.pid);
    unlinkSync(lock);
    const retry=s.appendVerified(id,request);
    assert.equal(retry.replayed,true);
    assert.equal(retry.committed_revision,target);
    assert.equal(retry.verification.status,'passed');
    assert.deepEqual(readFileSync(db),after);
    const d=new DatabaseSync(db,{readOnly:true});
    try{assert.equal(d.prepare('SELECT count(*) AS n FROM audit_log WHERE request_id=?').get(request.request_id)!.n,1);}
    finally{d.close();}
  });
}
