// TEST ONLY. Optional attribution on the in-process writer module. No hook
// is installed in the uninstrumented long run or on the inspector build.
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

let trace, unit;
const counters = () => ({verifyMs:0,revisionRootsMs:0,eventProofMs:0,viewProofMs:0,viewProofs:0});

export function batch(start){
  assert.ok(trace && !trace.batches++);
  trace.started=start;
}
export function begin(kind){
  assert.ok(!unit);
  unit={kind,...counters(),start:performance.now()};
}
export function end(work=true){
  const elapsed=performance.now()-unit.start;
  if(work && !trace.first){
    const {start,...detail}=unit;
    trace.first={...detail,waitMs:start-trace.started,ms:elapsed};
  }
  unit=undefined;
}
export function record(key,elapsed){
  trace[key]+=elapsed;
  if (unit) unit[key]+=elapsed;
  if (key==='viewProofMs') {trace.viewProofs++; unit.viewProofs++;}
}
export function timed(key,action){
  const t=performance.now();
  try{return action();}finally{record(key,performance.now()-t);}
}

export function measure(action){
  assert.ok(!trace && !unit);
  trace={...counters(),commitMs:0,batches:0,first:null};
  try{
    const start=performance.now();
    const value=action();
    const ms=performance.now()-start;
    assert.equal(trace.batches,1,'Expected one maintenance batch');
    const {batches,started,...maintenanceProfile}=trace;
    assert.ok(Number.isFinite(started) && !unit);
    const {units,inspected}=value.maintenance;
    assert.equal(!!trace.first,!!(units || inspected),'Missing first maintenance unit');
    return {value,ms,maintenanceProfile};
  }finally{trace=unit=undefined;}
}

// Only the first non-empty sweep packet or the first revision can run
// past the soft deadline unconditionally. Include savepoints and early
// returns in the packet. Time independent event and projection proofs
// separately from actual deletion. All subphase times overlap their unit.
function instrumentSource(source){
  let s=source.replaceAll('\r\n','\n');
  function replace(old,next,count=1){
    assert.equal(s.split(old).length,count+1,'Missing or ambiguous maintenance anchor '+old);
    s=s.replaceAll(old,next);
  }
  replace('const expired = () =>','__probe.batch(start); const expired = () =>');
  replace("db.exec('COMMIT');","__probe.timed('commitMs',()=>db.exec('COMMIT'));",2);
  replace('if (!unit(() => {',`if (!profileUnit(prune ? 'retire' : 'index', () => {`);
  replace('function unit(action) {',`
    function profileUnit(kind,action) {
      __probe.begin(kind);
      try {return unit(action);} finally {__probe.end();}
    }
    function unit(action) {`);
  replace('verify(row.revision);',"__probe.timed('verifyMs',()=>verify(row.revision));");
  replace('of roots(row.revision, indexing)',"of __probe.timed('revisionRootsMs',()=>roots(row.revision, indexing))");
  replace('const size = Math.min(16, p.max_blobs - inspected);',`
    const before=inspected;
    __probe.begin('sweep');
    try {
      const size = Math.min(16, p.max_blobs - inspected);`);
  replace('state.swept = Number(rows.at(-1).rowid);',`
      state.swept = Number(rows.at(-1).rowid);
    } finally { __probe.end(inspected!==before); }`);
  replace('const victims = [];','const victims = []; const eventStart=performance.now();');
  replace('if (victims.length) {',"__probe.record('eventProofMs',performance.now()-eventStart); if (victims.length) {");
  replace('held ?? checkViews(victims)',"held ?? __probe.timed('viewProofMs',()=>checkViews(victims))");
  return 'import * as __probe from '+JSON.stringify(import.meta.url)+';\n'+s;
}

export function instrument(){
  const target=new URL('../dist/maintenance.js',import.meta.url).href;
  return registerHooks({load(url,context,load){
    const result=load(url,context);
    return url===target ? {...result,source:instrumentSource(String(result.source))} : result;
  }});
}
