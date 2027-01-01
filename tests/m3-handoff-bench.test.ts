// TEST ONLY. All projects and CLI copies are local disposable paper workshops.
import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {spawnSync} from 'node:child_process';
import {appendFileSync,cpSync,mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../scripts/bench-handoff.mjs',import.meta.url));
const dist=fileURLToPath(new URL('../dist/',import.meta.url));
const cli=join(dist,'cli.js');
function temporary(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'relay-test-only-cli-control-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  return dir;
}
function bench(reference:string,...args:string[]){
  return spawnSync(process.execPath,[script,...args],{encoding:'utf8',
    env:{...process.env,RELAY_COMPARE_CLI:reference}});
}
function reject(reference:string,reason:RegExp){
  const result=bench(reference,'--compare','1','S');
  assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,reason);
}

test('handoff benchmark refuses the local CLI and aliases before the first trial',t=>{
  reject(cli,/Same CLI path/);
  const alias=join(temporary(t),'alias');
  try{symlinkSync(dist,alias,process.platform==='win32'?'junction':'dir');}
  catch(e){
    if((e as NodeJS.ErrnoException).code==='EPERM'){t.skip('Directory links unavailable');return;}
    throw e;
  }
  reject(join(alias,'cli.js'),/Same CLI path/);
});

test('handoff comparison identifies compiled code beyond the CLI entry and version number',t=>{
  const folder=join(temporary(t),'dist'),ref=join(folder,'cli.js');
  cpSync(dist,folder,{recursive:true});
  reject(ref,/Identical compiled code/);
  appendFileSync(join(folder,'store.js'),'\n// TEST ONLY reference build\n');
  const result=bench(ref,'--compare','1','S');
  assert.equal(result.status,0,result.stderr);
  const [builds,first,second,summary]=result.stdout.trim().split('\n').map(x=>JSON.parse(x));
  assert.equal(builds.mode,'AB');
  assert.match(builds.dist_js_sha256.candidate,/^[a-f0-9]{64}$/);
  assert.match(builds.dist_js_sha256.reference,/^[a-f0-9]{64}$/);
  assert.notEqual(builds.dist_js_sha256.reference,builds.dist_js_sha256.candidate);
  assert.equal(summary.profiled,false);
  assert.equal(summary.reference.calls.max,4);
  assert.equal(first.payload_sha256,second.payload_sha256);
  for(const side of [first,second]){
    assert.equal(side.per_call.length,4);
    for(const r of side.per_call)assert.deepEqual(Object.keys(r),['cmd','ms']);
  }
});

test('explicit A/A control alternates sides and accounts for every CLI interval on one clock',()=>{
  const result=bench(cli,'--control','2','--profile','S');
  assert.equal(result.status,0,result.stderr);
  const [builds,...lines]=result.stdout.trim().split('\n').map(x=>JSON.parse(x));
  assert.equal(builds.mode,'AA');
  assert.equal(builds.profiled,true);
  assert.equal(builds.dist_js_sha256.reference,builds.dist_js_sha256.candidate);
  const trials=lines.filter(x=>x.type==='trial');
  assert.deepEqual(trials.map(x=>x.side),['reference','candidate','candidate','reference']);
  for(const row of trials){
    assert.equal(row.first,trials[row.i*2].side);
    assert.deepEqual(row.per_call.map((v:{cmd:string})=>v.cmd),['ensure-ready','handoff','prepare','append']);
    let total=0;
    for(const call of row.per_call){
      const phases=[call.startup_ms,call.run_ms,call.output_ms,call.close_ms];
      assert.ok(phases.every(n=>Number.isFinite(n)&&n>=0));
      assert.ok(Math.abs(phases.reduce((a,b)=>a+b,0)-call.ms)<1e-6);
      total+=call.ms;
    }
    assert.equal(total,row.cli_ms);
  }
});
