// TEST ONLY. The harness builds its own paper workshop. The control shim
// emulates a broken build on a chosen side, never opening a caller's store.
import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../scripts/bench-m3-profile.mjs',import.meta.url));
const source=new URL('../dist/store.js',import.meta.url).href;
type Row={type:string; route:string; i:number; side:string; comparison:boolean; first:string;
  phaseMs:Record<string,number>; measuredPeakRssBytes:Record<string,number>; warmupPeakRssBytes:number;
  fixturePeakRssBytes:number; checkpoint:boolean; requestDigest:string; validatedSides:number;
  discoveryMs:Record<string,{n:number;p50:number}>; candidateMs:{n:number}; plainMs:{n:number}};

function run(t:TestContext,fault?:'receipt'|'export',readPath='mixed',io=false){
  const root=mkdtempSync(join(tmpdir(),'relay-test-only-m3-control-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cli=join(root,'cli.js');
  writeFileSync(join(root,'package.json'),'{"type":"module"}');
  writeFileSync(cli,'// TEST ONLY comparison entry');
  writeFileSync(join(root,'store.js'),`
    import {DatabaseSync} from 'node:sqlite';
    import {Store as Local,compileSnapshot} from ${JSON.stringify(source)};
    export {compileSnapshot};
    export class Store extends Local {
      calls=0;
      append(id,input){
        const value=super.append(id,input);
        // With one warmup pair, plain is the FIRST formal side. Overwrite
        // just the digest, preserving its request ID, counts and revision.
        if(process.env.TEST_ONLY_FAULT==='receipt' && input.request_id==='test-append' && ++this.calls===2){
          const db=new DatabaseSync(this.sqliteStore(id).dbPath);
          try { db.prepare("UPDATE audit_log SET request_digest='wrong' WHERE request_id=?").run(input.request_id); }
          finally { db.close(); }
        }
        return value;
      }
    }
    if(process.env.TEST_ONLY_FAULT==='export'){
      const original=Local.prototype.exportStream;
      Local.prototype.exportStream=function(id){
        const snapshot=original.call(this,id);
        // timed is FIRST in the warmup. Alter an old event only. A suffix
        // check would miss this and reset would discard this side.
        if(this.constructor===Local)snapshot.stream.events[0].id='wrong-first-event';
        return snapshot;
      };
    }
  `);
  const result=spawnSync(process.execPath,[script,'G0','append','1',...(io?['--io']:[])],{encoding:'utf8',
    env:{...process.env,RELAY_DISCOVERY_PATH:readPath,RELAY_COMPARE_CLI:cli,TEST_ONLY_FAULT:fault??''}});
  assert.ok(result.stdout,result.stderr);
  const rows:Row[]=result.stdout.trim().split('\n').map(line=>JSON.parse(line));
  return {rows,exit:result.status,stderr:result.stderr};
}

test('profile checks every side of a warmup and formal pair and separates RSS and full Discovery timing',t=>{
  const {rows,exit,stderr}=run(t);
  assert.equal(exit,0,stderr);
  assert.deepEqual(rows.map(r=>r.type),['fixture','pair','pair','checked','summary']);
  const [fixture,warmup,formal,checked,summary]=rows;
  assert.equal(fixture.comparison,true);
  assert.equal(warmup.first,'timed');
  assert.equal(formal.first,'plain');
  assert.equal(formal.checkpoint,false);
  assert.deepEqual(formal.phaseMs,{});
  assert.match(formal.requestDigest,/^[0-9a-f]{64}$/);
  assert.equal(checked.validatedSides,4);
  assert.ok(fixture.fixturePeakRssBytes>0 && summary.warmupPeakRssBytes>0);
  assert.equal(summary.plainMs.n,1);
  assert.equal(summary.candidateMs.n,1);
  for(const side of ['plain','timed']){
    assert.ok(summary.measuredPeakRssBytes[side]>0);
    assert.equal(summary.discoveryMs[side].n,1);
    assert.ok(summary.discoveryMs[side].p50>0);
  }
});

for(const [fault,side,i] of [['receipt','plain',0],['export','timed',-1]] as const){
  test(`profile rejects a bad ${fault} on ${side} before a reset can hide it`,t=>{
    const result=run(t,fault);
    assert.equal(result.exit,1,result.stderr);
    const last=result.rows.at(-1)!;
    assert.equal(last.type,'error',result.stderr);
    assert.equal(last.route,'append');
    assert.equal(last.side,side);
    assert.equal(last.i,i);
    assert.ok(!result.rows.some(r=>r.type==='summary'||r.type==='checked'));
  });
}

test('direct Discovery measurement still rejects wrong receipts and old event bodies before reset',t=>{
  for(const fault of [undefined,'receipt','export'] as const){
    const {rows,exit,stderr}=run(t,fault,'direct');
    assert.ok(rows.every(r=>'readPath' in r && r.readPath==='direct'));
    if(fault){
      assert.equal(exit,1);
      assert.equal(rows.at(-1)!.type,'error');
      assert.equal(rows.at(-1)!.side,fault==='receipt'?'plain':'timed');
    }else {
      assert.equal(exit,0,stderr);
      assert.equal(rows.at(-2)!.validatedSides,4);
      assert.ok(rows.at(-1)!.discoveryMs.timed.p50>0);
    }
  }
});

test('transaction attribution keeps DELETE/FULL, page evidence and both side validations',t=>{
  const {rows,exit,stderr}=run(t,undefined,'mixed',true);
  assert.equal(exit,0,stderr);
  assert.equal(rows.at(-2)!.validatedSides,4);
  const markers=rows.filter(r=>r.type==='io') as unknown as Array<{side:string;pageSize:number;
    journalMode:string;synchronous:number;journalBeforeCommit:number;newPayloadBytes:number;
    changedPages:number[];owners:Record<string,number[]>;commitMs:number;logicalGrowth:number;
    newPayloads:{history_map:{bytes:number};records_map:{bytes:number}};
    startNs:string;commitStartNs:string;commitEndNs:string;endNs:string}>;
  assert.deepEqual(markers.map(r=>r.side),['timed','plain','plain','timed']);
  for(const r of markers){
    assert.equal(r.journalMode,'delete');
    assert.equal(r.synchronous,2);
    assert.ok(r.pageSize>0 && r.changedPages.length>0 && r.logicalGrowth%r.pageSize===0);
    assert.deepEqual(Object.values(r.owners).flat().sort((a,b)=>a-b),r.changedPages);
    assert.ok(r.newPayloadBytes>0 && r.newPayloads.history_map.bytes>0 && r.newPayloads.records_map.bytes>0);
    assert.ok(r.journalBeforeCommit>0 && r.commitMs>0);
    assert.ok(BigInt(r.startNs)<BigInt(r.commitStartNs) && BigInt(r.commitEndNs)<BigInt(r.endNs));
  }
});
