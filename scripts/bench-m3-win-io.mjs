// TEST ONLY. Parse a prefiltered Procmon export offline. Never open a database,
// start a collector, or emit paths, command lines or unrelated event details.
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';

const check=(ok,why)=>{if(!ok)throw Error(why);};
const ms=ns=>Number(ns)/1e6;
const tick=1000000n; // marker timestamps are millisecond UTC observations
const fraction=s=>BigInt((s??'').padEnd(9,'0'));
const windowsPath=s=>s.replaceAll('/','\\').replace(/^\\\\\?\\/,'');
const validDate=s=>/^\d{4}-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s))&&
  new Date(s).toISOString().slice(0,10)===s;

function settings(){
  const [jsonl,csv,zoneOption,zone,dateOption,date,...rest]=process.argv.slice(2);
  check(jsonl&&csv&&!rest.length&&zoneOption==='--utc-offset'&&dateOption==='--date'&&
    /^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(zone)&&validDate(date),
    'Expected markers.jsonl procmon.csv --utc-offset +08:00 --date YYYY-MM-DD');
  const midnight=BigInt(Date.parse(date+'T00:00:00'+zone))*tick;
  return {jsonl,csv,zone,date,midnight};
}

// Require one day, one process and one G400 fixture. Clock-only exports
// cannot disambiguate different dates or a repeated hour on DST rollback.
async function markers({jsonl,midnight}){
  let pid,db,pageSize,fixture;
  const intervals=[],seen=new Set();
  function stamp(s){
    check(typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s,
      'Expected UTC marker timestamps with milliseconds');
    return BigInt(Date.parse(s))*tick;
  }
  for await(const line of createInterface({input:createReadStream(jsonl,{encoding:'utf8'}),crlfDelay:Infinity})){
    let r;
    try{r=JSON.parse(line.replace(/^\uFEFF/,''));}catch{throw Error('Malformed marker JSONL');}
    check(r?.type&&r.type!=='error','Benchmark failed or marker file invalid');
    if(r.type==='fixture'){
      check(!fixture&&['G0','G400'].includes(r.scenario)&&r.mode==='append'&&r.platform==='win32'&&
        Number.isInteger(r.runs)&&r.runs>0&&r.runs<=200&&Number.isInteger(r.warmups)&&r.warmups>=0&&r.warmups<=5,
        'Expected one Windows G0 or G400 append fixture');
      fixture=r;
    }
    if(r.type!=='io')continue;
    check(fixture&&r.scenario===fixture.scenario&&r.route==='append'&&
      r.journalMode==='delete'&&r.synchronous===2&&Number.isSafeInteger(r.pid)&&r.pid>0&&typeof r.dbPath==='string'&&
      Number.isInteger(r.pageSize)&&r.pageSize>=512&&r.pageSize<=65536&&(r.pageSize&(r.pageSize-1))===0,
      'Invalid IO marker identity or page size');
    const path=windowsPath(r.dbPath);
    check(/^[a-zA-Z]:\\(?:[^\\:\r\n]+\\)*relay-test-only-profile-[A-Za-z0-9]{6}\\memory\\projects\\test-lantern\\memory\.db$/.test(path)&&
      !path.split('\\').some(p=>p==='.'||p==='..'),'Expected a disposable TEST ONLY database marker');
    pid??=r.pid;db??=path;pageSize??=r.pageSize;
    check(pid===r.pid&&db===path&&pageSize===r.pageSize,'Multiple process, database or page size identities');
    const key=r.side+'/'+r.i;
    check(['plain','timed'].includes(r.side)&&Number.isInteger(r.i)&&r.i>=-fixture.warmups&&r.i<fixture.runs&&
      !seen.has(key),'Missing or duplicate side identity');
    seen.add(key);
    const start=stamp(r.startUtc),end=stamp(r.endUtc);
    const begin=stamp(r.commitStartUtc),finish=stamp(r.commitEndUtc);
    check(start>=midnight&&end<midnight+86400n*1000000000n&&start<end&&start<=begin&&begin<=finish&&finish<=end&&
      Number.isFinite(r.commitMs)&&r.commitMs>=0,'Invalid marker dates, timezone or COMMIT bounds');
    check(!intervals.length||intervals.at(-1).end+2n*tick<start,'Ambiguous or unordered IO windows');
    const {changedPages,logicalGrowth,journalBeforeCommit,newPayloadBytes}=r;
    check(Array.isArray(changedPages)&&changedPages.length>0&&
      changedPages.every(n=>Number.isSafeInteger(n*pageSize)&&Number.isInteger(n)&&n>0)&&
      Number.isSafeInteger(logicalGrowth)&&Number.isSafeInteger(journalBeforeCommit)&&journalBeforeCommit>0&&
      Number.isSafeInteger(newPayloadBytes)&&newPayloadBytes>0,'Missing logical layout data');
    intervals.push({start,end,begin,finish,i:r.i,side:r.side,commitMs:r.commitMs,events:[],
      changedPages,logicalGrowth,journalBeforeCommit,newPayloadBytes});
  }
  check(fixture&&intervals.length===2*(fixture.warmups+fixture.runs),'Incomplete fixture marker pairs');
  return {pid,db,pageSize,intervals,scenario:fixture.scenario};
}

// Procmon's selected columns fit on one physical line. Reject broken
// quoting, unknown separators and multiline details rather than guessing.
function fields(s,why){
  const values=[];
  const cell=/(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/y;
  for(;;){
    const m=cell.exec(s);
    check(m,why);
    values.push(m[1]===undefined?m[2]:m[1].replaceAll('""','"'));
    if(!m[3])return values;
  }
}
function timestamp(value,midnight,why){
  const m=/^(\d{1,2}):([0-5]\d):([0-5]\d)\.(\d{3,9})(?: (AM|PM))?$/i.exec(value);
  check(m,why);
  let h=Number(m[1]);
  check(m[5]?h>=1&&h<=12:h<24,why);
  if(m[5])h=h%12+(m[5].toUpperCase()==='PM'?12:0);
  return midnight+BigInt(h*3600+Number(m[2])*60+Number(m[3]))*1000000000n+fraction(m[4]);
}
function writeRange(detail,why){
  const m=/^Offset: ([\d,]+), Length: ([\d,]+)(?:, |$)/.exec(detail);
  check(m,why);
  const [offset,bytes]=m.slice(1).map(value=>{
    check(/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value),why);
    return Number(value.replaceAll(',',''));
  });
  check(bytes>0&&Number.isSafeInteger(offset+bytes),why);
  return {offset,bytes};
}

async function collect({csv,midnight},{pid,db,intervals}){
  let names,lineNumber=0;
  for await(let line of createInterface({input:createReadStream(csv,{encoding:'utf8'}),crlfDelay:Infinity})){
    const why='Invalid CSV encoding, columns, timestamp or IO detail at line '+(++lineNumber);
    check(!/[\u0000\uFFFD]/.test(line),why);
    if(!names)line=line.replace(/^\uFEFF/,'');
    const row=fields(line,why);
    if(!names){
      names=row;
      for(const name of ['Time of Day','Duration','PID','Path','Operation','Result','Detail'])
        check(names.includes(name)&&names.indexOf(name)===names.lastIndexOf(name),'Missing or duplicate column '+name);
      continue;
    }
    check(row.length===names.length,why);
    const get=k=>row[names.indexOf(k)];
    if(get('PID')!==String(pid))continue;
    const op=get('Operation'),path=windowsPath(get('Path'));
    if(!['WriteFile','FlushBuffersFile'].includes(op)||(path!==db&&path!==db+'-journal'))continue;
    const time=get('Time of Day'),start=timestamp(time,midnight,why);
    const m=/^(\d{1,5})(?:\.(\d{1,9}))?$/.exec(get('Duration'));
    check(m,why);
    const duration=BigInt(m[1])*1000000000n+fraction(m[2]);
    const end=start+duration;
    const interval=intervals.find(w=>start<w.end+tick&&end>=w.start-tick);
    if(!interval)continue; // fixture setup, closed-file copies and resets
    const w=interval;
    check(start>=w.start+tick&&end<=w.end-tick,'Ambiguous append boundary at line '+lineNumber);
    const commit=start>=w.begin+tick&&end<=w.finish-tick?'inside':
      (end<w.begin-tick||start>w.finish+tick)?'outside':'uncertain';
    const success=get('Result')==='SUCCESS';
    const range=op==='WriteFile'&&success?writeRange(get('Detail'),why):{};
    w.events.push({line:lineNumber,file:path===db?'db':'journal',op,time,success,
      sinceStartMs:ms(start-w.start),durationMs:ms(duration),commit,...range});
  }
  check(names,'Empty CSV');
}

// Union half-open intervals. A large offset must never cause a large allocation.
function covered(spans){
  let end=0,count=0;
  for(const [a,b] of spans.sort((x,y)=>x[0]-y[0])){
    count+=Math.max(0,b-Math.max(a,end));
    end=Math.max(end,b);
  }
  return count;
}
function totals(events,pageSize){
  const writes=events.filter(e=>e.success&&e.op==='WriteFile');
  const flushes=events.filter(e=>e.success&&e.op==='FlushBuffersFile');
  const spans=writes.map(e=>[e.offset,e.offset+e.bytes]);
  const sum=(rows,k)=>rows.reduce((total,e)=>total+e[k],0);
  const writeBytes=sum(writes,'bytes'),uniqueBytes=covered(spans);
  return {writeCalls:writes.length,writeBytes,writeMs:sum(writes,'durationMs'),uniqueBytes,
    repeatBytes:writeBytes-uniqueBytes,maxWriteEnd:spans.reduce((max,[,end])=>Math.max(max,end),0),
    uniquePageCount:covered(spans.map(([a,b])=>[Math.floor(a/pageSize),Math.ceil(b/pageSize)])),
    flushCalls:flushes.length,flushMs:sum(flushes,'durationMs'),
    commitFlushMs:sum(flushes.filter(e=>e.commit==='inside'),'durationMs'),
    uncertainFlushMs:sum(flushes.filter(e=>e.commit==='uncertain'),'durationMs'),
    failedCalls:events.filter(e=>!e.success).length};
}

async function main(){
  const config=settings(),info=await markers(config);
  await collect(config,info);
  let incomplete=0;
  for(const w of info.intervals){
    const {i,side,commitMs,events,logicalGrowth,changedPages,journalBeforeCommit,newPayloadBytes}=w;
    const files={},missing=[];
    for(const name of ['db','journal']){
      const stats=totals(events.filter(e=>e.file===name),info.pageSize);
      if(!stats.writeCalls)missing.push(name+'_writes');
      if(!stats.flushCalls)missing.push(name+'_flush');
      if(stats.failedCalls)missing.push(name+'_failed');
      files[name]=stats;
    }
    const writes=events.filter(e=>e.file==='db'&&e.op==='WriteFile'&&e.success);
    const missingChangedPages=changedPages.filter(n=>!writes.some(e=>
      e.offset<n*info.pageSize&&e.offset+e.bytes>(n-1)*info.pageSize));
    if(missingChangedPages.length)missing.push('changed_page_without_write');
    if(missing.length)incomplete++;
    console.log(JSON.stringify({type:'win-io',scenario:info.scenario,i,side,commitMs,pageSize:info.pageSize,
      logicalGrowth,journalBeforeCommit,newPayloadBytes,changedPageCount:changedPages.length,missingChangedPages,
      status:missing.length?'incomplete':'observed',missing,...files,events}));
  }
  console.log(JSON.stringify({type:'win-io-summary',incomplete,windows:info.intervals.length,
    date:config.date,utcOffset:config.zone,pid:info.pid,physicalMediaBytes:null,
    captureLossVerified:false}));
  if(incomplete)process.exitCode=2;
}
main().catch(e=>{
  console.error(JSON.stringify({type:'error',reason:e.code??e.message}));
  process.exitCode=1;
});
