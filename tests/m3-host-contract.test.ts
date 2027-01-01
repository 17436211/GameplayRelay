// TEST ONLY. Exercise the CLI as a deterministic program. Host quality
// (including actual model decisions and end-to-end latency) is a separate pilot.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {test} from 'node:test';
import {run} from '../src/cli.ts';
import {cliError,parseInput} from '../src/cli-errors.ts';
import {RelayError} from '../src/model.ts';
import {fixture,id,delta,source_ref,authorization} from './handoff-fixture.ts';

function invoke(args:string[],status=1){
  const p=spawnSync(process.execPath,[resolve('dist/cli.js'),...args],{encoding:'utf8',env:{...process.env,GAMEPLAY_RELAY_HOME:''}});
  assert.equal(p.status,status,p.stderr+p.stdout);
  return JSON.parse(p.stdout);
}
test('TEST ONLY 160 distinct inline CLI cases match UTF-8 files in both flag orders',t=>{
  const {mem,root,db}=fixture(t,28,1,true);
  const before=readFileSync(db);
  const path=join(root,'TEST ONLY input.json'),common=['--project',id,'--store',mem];
  const inputs=new Set<string>();
  const compare=(cmd:string,flags:string[],payload:object)=>{
    const args=[cmd,...flags];
    inputs.add(JSON.stringify(args));
    writeFileSync(path,JSON.stringify(payload));
    const file=run([cmd,...common,'--input',path]);
    assert.deepEqual(run([...common,...args]),file);
    assert.deepEqual(run([...args,...common]),file);
  };
  for(let n=1;n<=20;n++){
    const query='Paper '+n;
    compare('discover',['--query',query,'--limit',String(n)],{query,limit:n});
    compare('discover',['--query','TEST ONLY 纸鸟 '+n,'--kinds','knowledge,task','--limit',String(n),'--max-bytes','8192'],
      {query:'TEST ONLY 纸鸟 '+n,kinds:['knowledge','task'],limit:n,max_bytes:8192});
    compare('discover',['--query',query,'--feature','shade','--module','fold','--limit',String(n)],
      {query,scopes:[{feature_id:'shade',module_id:'fold'}],limit:n});
    const ids=['lamp','paper-'+n,'unknown-'+n];
    compare('records',['--ids',ids.join(','),'--limit',String(n)],{ids,limit:n});
    compare('records',['--ids','paper-'+n+', edge-probe','--max-bytes','16384'],{ids:['paper-'+n,'edge-probe'],max_bytes:16384});
    for(const status of ['active','paused','all'])
      compare('tasks',['--status',status,'--limit',String(n)],{status,limit:n});
  }
  assert.equal(inputs.size,160);
  assert.deepEqual(readFileSync(db),before);
});
test('handoff flags keep scopes file-only and pin token lifetime, CR set and task',t=>{
  const {mem,root,db,s}=fixture(t,3,1,true);
  const before=readFileSync(db);
  const path=join(root,'context.json'),common=['--project',id,'--store',mem];
  const file={task_id:'lamp',requested_action:'edit',query:'Paper 1',requirement_keys:['rib-1','rib-0'],max_bytes:65536};
  writeFileSync(path,JSON.stringify(file));
  const flags=['--task-id','lamp','--requested-action','edit','--query','Paper 1','--requirement-keys','rib-1, rib-0','--max-bytes','65536'];
  t.mock.method(Date,'now',()=>1790000000000);
  const expected=run(['handoff','context',...common,'--input',path]);
  assert.deepEqual(run([...common,'handoff','context',...flags]),expected);
  assert.deepEqual(run(['handoff','context',...flags,...common]),expected);
  assert.deepEqual(expected,s.handoff(id,file));
  for(const bad of [['--input',path,...flags],['--max-bytes','0x2000'],['--query',''],['--requirement-keys','rib-0,'],['--scope','shade'],['--requested-action','approve']])
    assert.throws(()=>run(['handoff','context',...common,...bad]),RelayError);
  assert.deepEqual(readFileSync(db),before);
});
test('schema topics never open Memory, and templates carry no authority',()=>{
  for(const topic of ['discover','records','tasks','handoff','prepare','append']){
    const out=invoke(['schema',topic],0);
    assert.equal(out.memory_written,false);
    assert.equal(out.command,topic);
    assert.ok(Buffer.byteLength(JSON.stringify(out))<1024);
  }
  assert.equal(invoke(['schema','prepare'],0).template.authorization.source_ref.quote,null);
  assert.equal(invoke(['schema','append'],0).template,undefined);
  assert.ok(invoke(['--version'],0).capabilities.includes('schema'));
  for(const args of [[],['shell'],['__proto__']])
    assert.equal(invoke(['schema',...args]).error.field,'topic');
});


test('schema accepts host-injected global flags but never resolves or creates a store',t=>{
  const {root,db}=fixture(t);
  const path=join(root,'TEST ONLY missing Memory');
  const common=['--store',path,'--project',id];
  const query=['schema','prepare'];
  const before=readFileSync(db),expected=invoke(query,0);
  assert.deepEqual(invoke([...query,...common],0),expected);
  assert.deepEqual(invoke([...common,...query],0),expected);
  assert.deepEqual(invoke(['schema',...common,'prepare'],0),expected);
  for(const flags of [['--out',path],['--input',db],['--project',id,'--project',id],['--store']])
    assert.equal(invoke([...query,...flags]).error.code,'invalid_arguments');
  assert.deepEqual(readFileSync(db),before);
  assert.equal(existsSync(path),false);
});
test('UTF-16, invalid UTF-8 and PowerShell depth loss have specific recovery, without leaking private text',t=>{
  const {mem,db,root}=fixture(t);
  const json=join(root,'source.json'),out=join(root,'new.json'),bytes=readFileSync(db);
  for(const [bad,format,field] of [
    [Buffer.from('\uFEFF{"task_id":"lamp"}','utf16le'),'utf16le','--input'],
    [Buffer.from([254,255,0,123,0,125]),'utf16be','--input'],
    [Buffer.from([0x22,0xc3,0x22]),'invalid_utf8','--input'],
    ['System.Collections.Hashtable','powershell_object','--input'],
    [JSON.stringify({authorization:{source_ref:'System.Collections.Hashtable'}}),'powershell_object','authorization.source_ref'],
    [JSON.stringify({changes:[{type:'put_task',patch:'System.Collections.Hashtable'}]}),'powershell_object','changes[0].patch']
  ] as const){
    writeFileSync(json,bad);
    const {error}=invoke(['prepare','--store',mem,'--project',id,'--input',json,'--preview-resume','--out',out]);
    assert.equal(error.field,field);
    assert.equal(error.details.format,format);
    assert.equal(error.retry_policy,'correct_input');
    assert.match(error.next_step,format==='powershell_object'?/-Depth/:/UTF-8/);
    assert.equal(existsSync(out),false);
  }
  for(const text of ['{TEST_ONLY_PRIVATE:123}', '{"secret":"TEST_ONLY_PRIVATE" //broken}']){
    writeFileSync(json,text);
    const err=invoke(['tasks','--store',mem,'--project',id,'--input',json]);
    assert.equal(err.error.code,'invalid_json');
    assert.doesNotMatch(JSON.stringify(err),/TEST_ONLY_PRIVATE/);
  }
  const valid={authorization:{source_ref:{quote:'System.Collections.Hashtable'}},body:'System.Collections.Hashtable'};
  assert.deepEqual(parseInput(Buffer.from('\uFEFF'+JSON.stringify(valid))),valid);
  assert.deepEqual(readFileSync(db),bytes);
});
test('unknown and missing fields are reported together, including nested shorthand paths',t=>{
  const {mem,db,root,s}=fixture(t);
  const input=join(root,'data.json'),common=['--store',mem,'--project',id];
  const bytes=readFileSync(db);
  writeFileSync(input,JSON.stringify({text:'TEST ONLY',count:1}));
  const {error}=invoke(['discover',...common,'--input',input]);
  assert.deepEqual(error.unknown,['text','count']);
  assert.deepEqual(error.missing,['query']);
  assert.ok(error.allowed.includes('query'));
  assert.equal(error.retry_policy,'correct_input');
  assert.equal(invoke(['records',...common]).error.field,'--ids');
  assert.equal(invoke(['tasks',...common,'--status','done']).error.allowed.includes('active'),true);
  const context=s.handoff(id,{});
  assert.ok('context_token' in context);
  const commonDelta={context_token:context.context_token,authorization,source_ref,review:'TEST ONLY checked all seven'};
  const malformed=[
    [{...commonDelta,checkpoint:{todo:'TEST ONLY'}},'checkpoint.todo','correct_input'],
    [delta(context.context_token,{todo:'TEST ONLY'}),'changes[0].patch.todo','correct_input'],
    [{...commonDelta,checkpoint:{},context_token:'invalid'},'context_token','review_context'],
    [{...commonDelta,authorization:{...authorization,user_text:'TEST ONLY mismatch'}},'authorization.source_ref.quote','stop'],
    [{...commonDelta,authorization:undefined},'authorization','stop']
  ] as const;
  for(const [request,field,policy] of malformed){
    writeFileSync(input,JSON.stringify(request));
    const err=invoke(['prepare',...common,'--input',input,'--preview-resume']).error;
    assert.equal(err.field,field);
    assert.equal(err.retry_policy,policy);
  }
  assert.deepEqual(readFileSync(db),bytes);
});
test('committed and unknown outcomes take precedence over field corrections',t=>{
  const {s,db}=fixture(t);
  const before=s.handoff(id,{});
  assert.ok('context_token' in before);
  const prepared=s.prepareHandoff(id,delta(before.context_token),true);
  s.beforeVerify=()=>{throw Error('TEST ONLY after commit');};
  assert.throws(()=>s.appendVerified(id,prepared.request),err=>{
    const {error}=cliError(err);
    assert.equal(error.code,'COMMITTED_VERIFY_FAILED');
    assert.equal(error.details!.committed_revision,prepared.report.candidate_revision);
    assert.equal(error.retry_policy,'same_request_only');
    assert.match(error.next_step,/original-file/);
    return true;
  });
  delete s.beforeVerify;
  const committed=readFileSync(db);
  assert.equal(s.appendVerified(id,prepared.request).replayed,true);
  assert.deepEqual(readFileSync(db),committed);
  for(const [code,expected] of [['COMMIT_UNKNOWN','same_request_only'],['REQUEST_ID_REUSED','stop'],['WRITE_LOCKED','wait_then_review'],['CORRUPT_STORE','stop']])
    assert.equal(cliError(new RelayError(code,'TEST ONLY')).error.retry_policy,expected);
  assert.equal(cliError(new RelayError('VACUUM_FAILED','TEST ONLY',{commit_state:'committed'})).error.retry_policy,'stop');
});
