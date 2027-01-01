// TEST ONLY. Synthetic marker and CSV strings only. No trace collector or
// Windows host is needed and the invented database paths are never opened.
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../scripts/bench-m3-win-io.mjs',import.meta.url));
const dbPath='D:\\TEST ONLY 纸,伞\\relay-test-only-profile-A123bc\\memory\\projects\\test-lantern\\memory.db';
const journal=dbPath+'-journal';
const fixture={type:'fixture',scenario:'G400',mode:'append',platform:'win32',runs:1,warmups:0};
function marker(side:string,second:number){
  const date='2025-03-04T10:00:0'+second;
  return {type:'io',scenario:'G400',route:'append',side,i:0,pid:731,dbPath,pageSize:4096,
    startUtc:date+'.100Z',endUtc:date+'.300Z',commitStartUtc:date+'.150Z',commitEndUtc:date+'.250Z',
    commitMs:100,journalMode:'delete',synchronous:2,changedPages:[2,3],logicalGrowth:4096,
    journalBeforeCommit:4096,newPayloadBytes:800};
}
const plain=marker('plain',0),timed=marker('timed',1);
const header='\uFEFF"Time of Day","Duration","PID","Operation","Path","Result","Detail"';
function row(second:number,frac:string,path:string,detail='',pid=731,result='SUCCESS'){
  return ['6:00:0'+second+'.'+frac+' PM','0.0025000',String(pid),detail?'WriteFile':'FlushBuffersFile',
    path,result,detail].map(s=>'"'+s.replaceAll('"','""')+'"').join(',');
}
function trace(second:number){
  return [
    row(second,'0300000',dbPath,'Offset: 0, Length: 123'), // before reset
    row(second,'1300000',journal,'Offset: 0, Length: 4,096'),
    row(second,'1700000',journal),
    row(second,'2000000',dbPath,'Offset: 4,096, Length: 8,192, I/O Flags: Non-cached'),
    row(second,'2200000',dbPath,'Offset: 4096, Length: 4096'),
    row(second,'2400000',dbPath),
  ];
}
function run(t:TestContext,events:string[],markers:unknown[]=[fixture,plain,timed],zone='+08:00'){
  const temp=mkdtempSync(join(tmpdir(),'relay-test-only-io-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const jsonl=join(temp,'io.jsonl'),csv=join(temp,'test.csv');
  writeFileSync(jsonl,markers.map(m=>JSON.stringify(m)).join('\n')+'\n');
  writeFileSync(csv,[header,...events].join('\r\n')+'\r\n');
  const result=spawnSync(process.execPath,[script,jsonl,csv,'--utc-offset',zone,'--date','2025-03-04'],{encoding:'utf8'});
  return {...result,rows:result.stdout.split('\n').filter(Boolean).map(line=>JSON.parse(line))};
}

test('offline Windows IO attributes only TEST ONLY appends and separates logical, written and repeated bytes',t=>{
  const events=[...trace(0),row(0,'2495000',dbPath),...trace(1)];
  const result=run(t,events);
  assert.equal(result.status,0,result.stderr);
  const [a,b,summary]=result.rows;
  assert.equal(a.events.length,6);
  assert.equal(b.events.length,5);
  assert.equal(a.db.writeCalls,2);
  assert.equal(a.db.writeBytes,12288);
  assert.equal(a.db.uniqueBytes,8192);
  assert.equal(a.db.repeatBytes,4096);
  assert.equal(a.db.uniquePageCount,2);
  assert.equal(a.db.maxWriteEnd,12288);
  assert.equal(a.logicalGrowth,4096);
  assert.equal(a.db.flushCalls,2);
  assert.equal(a.db.flushMs,5);
  assert.equal(a.db.commitFlushMs,2.5);
  assert.equal(a.db.uncertainFlushMs,2.5);
  assert.equal(b.journal.writeBytes,4096);
  assert.equal(b.journal.flushMs,2.5);
  assert.equal(summary.physicalMediaBytes,null);
  assert.equal(summary.incomplete,0);
});

test('missing trace coverage is explicit even when nearby aliases, PIDs or setup writes look plausible',t=>{
  const events=[...trace(0).slice(0,3),row(0,'1700000',dbPath+'.unrelated','Offset: 0, Length: 8182'),
    row(0,'1750000',dbPath,'Offset: 0, Length: 8182',732),...trace(1)];
  const result=run(t,events);
  assert.equal(result.status,2,result.stderr);
  assert.equal(result.rows[0].db.writeCalls,0);
  assert.deepEqual(result.rows[0].missingChangedPages,[2,3]);
  assert.equal(result.rows[2].incomplete,1);
  assert.doesNotMatch(result.stdout,/unrelated|8182|纸,伞/);
  assert.equal(run(t,[...trace(0),...trace(1)],undefined,'+00:00').status,2);
});

test('offline IO rejects malformed CSV, unsafe markers, partial pairs and ambiguous timing',t=>{
  const rows=[...trace(0),...trace(1)];
  for(const result of [
    run(t,[...rows,row(1,'1400000',dbPath,'Offset: invalid, Length: 4')]),
    run(t,[...rows,row(0,'0990000',dbPath)]),
    run(t,rows,[fixture,plain]),
    run(t,rows,[fixture,plain,marker('timed',0)]),
    run(t,rows,[fixture,{...plain,dbPath:'D:\\TEST ONLY\\memory.db'},timed]),
    run(t,rows,[fixture,plain,{...timed,pid:784}]),
    run(t,rows,[fixture,plain,{...timed,synchronous:1}])
  ]){
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.equal(JSON.parse(result.stderr).type,'error');
  }
});
