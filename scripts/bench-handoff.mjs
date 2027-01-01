// Run with Node >=24 after build. Both executables must be local GameplayRelay builds.
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,statSync,readdirSync,readFileSync,existsSync,realpathSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {resolve,join,dirname,relative,basename} from 'node:path';
import {spawnSync,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {seed,id,source_ref,authorization,capture,scope} from '../tests/handoff-fixture.ts';
const current=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
const baseline=process.env.RELAY_BASELINE_CLI;
const preload=new URL('./bench-handoff-timer.mjs',import.meta.url).href;
// The CLI version is shared by several builds. Identify executable code
// (including the store), independently of paths, mtimes and source maps.
function fingerprint(cli){
 const dir=dirname(cli);
 const files=readdirSync(dir).filter(n=>n.endsWith('.js')).sort();
 assert.ok(basename(cli)==='cli.js'&&statSync(cli).isFile(),'Expected a local dist/cli.js build.');
 const digest=createHash('sha256');
 for(const name of files){
   const bytes=readFileSync(join(dir,name));
   digest.update(JSON.stringify([name,bytes.length])).update(bytes);
 }
 return digest.digest('hex');
}

const milliseconds=ns=>Number(ns)/1e6;
// Parent and child share the OS monotonic clock. Derive all four intervals
// from the same invocation before calculating any quantiles.
function splitTime(start,closed,stderr){
 const markers=[...stderr.matchAll(/^RELAY_TEST_ONLY_NS (\d+) (\d+) (\d+)$/gm)];
 assert.equal(markers.length,1,'Missing or ambiguous CLI timeline');
 const [run,result,output]=markers[0].slice(1).map(BigInt);
 assert.ok(start<=run&&run<=result&&result<=output&&output<=closed,'Invalid CLI timeline');
 return {startup_ms:milliseconds(run-start),run_ms:milliseconds(result-run),
   output_ms:milliseconds(output-result),close_ms:milliseconds(closed-output)};
}
const size=x=>Buffer.byteLength(JSON.stringify(x));
const payloadSha=events=>createHash('sha256').update(JSON.stringify(events)).digest('hex');
const tree=dir=>readdirSync(dir,{withFileTypes:true}).reduce((sum,f)=>sum+(f.isDirectory()?tree(join(dir,f.name)):statSync(join(dir,f.name)).size),0);
const once=(cli,args)=>{
 const p=spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
 assert.equal(p.status,0,p.stdout+p.stderr);return JSON.parse(p.stdout);
};
export function setup(root,cli,regular){
 const mem=join(root,'memory'),work=join(root,'work'),g=['--store',mem,'--project',id];
 mkdirSync(work,{recursive:true});
 once(cli,['register',...g,'--workspace',work]);
 const file=join(root,'seed.json');
 writeFileSync(file,JSON.stringify(seed(regular?128:0,0,regular)));
 once(cli,['append',...g,'--input',file]);
 rmSync(file);
 return {g,mem};
}
export function handoffInput(regular,context,oldTask){
 const state={id:'probe-b',requirement_id:'rib-0',fact:'Edge closed',observed_at:'2025-02-01T00:00:00Z',verification_status:'implemented_unverified',verification:[]};
 const status={type:'set_cr_status',requirement_version_id:'rib-0',status_id:'implemented',reason:'Edge closed'};
 const question={id:'check-dye',...scope,requirement_key:'rib-1',requirement_version_id:'rib-1',text:'Which pigment?',blocks_actions:[]};
 const next_action='Measure the shade';
 const review='TEST ONLY reviewed';
 if(oldTask){
   return {request_id:'batch-b',authorization,base_revision:context.revision,changes:[
     {type:'record_state',source_ref,state:{...state,...scope,source_ref}},
     ...(regular?[{...status,source_ref},{type:'record_question',source_ref,question:{...question,source_ref}}]:[]),
     {type:'put_task',source_ref,expected_version:oldTask.version,task:{...oldTask.data,next_action,capture:capture(regular?['states','questions','cr_statuses']:['states'])}}
   ]};
 }
 const {verification,...new_state}=state;
 const {type,...set_status}=status;
 const {feature_id,module_id,requirement_key,...new_question}=question;
 return {authorization,context_token:context.context_token,source_ref:'same_message',review,new_state,
   ...(regular?{set_status,new_question}:{}),checkpoint:{next_action}};
}
async function trial(regular,modern,interactive=false,pair){
 const root=mkdtempSync(join(tmpdir(),'m2-bench-')),cli=pair?.cli??(modern?current:baseline);
 const timings=[];
 let calls=0,input_bytes=0,output_bytes=0,cli_ms=0,peak_sampled_temp=0,internal_bytes=0,argument_bytes=0;
 let prepare_input_bytes=0,host_prompt_bytes=0,started,phase='setup';
 const stats=()=>({calls,input_bytes,prepare_input_bytes,argument_bytes,output_bytes,internal_bytes,
   cli_ms,elapsed_ms:started===undefined?0:performance.now()-started,peak_sampled_temp,
   ...(pair?{per_call:timings}:{})});
 try{
   const {g,mem}=setup(root,cli,regular),before=tree(mem),out=join(root,'append.json');
   const dir=join(mem,'projects',id);
   const sample=()=>{
     let sum=0;
     for(const f of readdirSync(dir))if(!['CURRENT','binding.json','memory.db'].includes(f))sum+=statSync(join(dir,f),{throwIfNoEntry:false})?.size??0;
     for(const f of ['append.json','input.json'])sum+=statSync(join(root,f),{throwIfNoEntry:false})?.size??0;
     peak_sampled_temp=Math.max(sum,peak_sampled_temp);
   };
   const launch=async(cmd,options=[],input)=>{
     phase=cmd;
     const args=[cmd,...options,...g];
     if(input!==undefined){
       input_bytes+=size(input);
       if(cmd==='prepare'&&!interactive)prepare_input_bytes=size(input);
       const file=join(root,'input.json');writeFileSync(file,JSON.stringify(input));args.push('--input',file);
     }
     argument_bytes+=Buffer.byteLength(args.join(' ').replaceAll(root,'<root>'));
     const argv=pair?.profiled?['--import',preload,cli,...args]:[cli,...args];
     const start=process.hrtime.bigint();calls++;
     const text=await new Promise((resolve,reject)=>{
       const child=spawn(process.execPath,argv);let body='',errors='';
       const timer=setInterval(sample,2);
       child.stdout.setEncoding('utf8');child.stdout.on('data',data=>body+=data);
       child.stderr.on('data',data=>errors+=data);child.on('error',reject);
       child.on('close',code=>{
         const closed=process.hrtime.bigint(),ms=milliseconds(closed-start);
         clearInterval(timer);cli_ms+=ms;output_bytes+=Buffer.byteLength(body);
         const record={cmd,ms};
         if(pair)timings.push(record);
         if(code!==0)return reject(Error(errors+body));
         if(pair?.profiled){
           try{Object.assign(record,splitTime(start,closed,errors));}
           catch(e){return reject(e);}
         }
         resolve(body);
       });
     });
     sample();
     return JSON.parse(text);
   };
   // In interactive mode the host writes a fresh prepare body after seeing
   // live context. Do not use the automated request generator in this path.
   const receive=async context=>{
     const prompt=JSON.stringify({regular,modern,...context});
     if(!interactive)return;
     const reader=createInterface({input:process.stdin,output:process.stdout,terminal:false});
     phase='host_input';
     host_prompt_bytes=Buffer.byteLength(prompt+'\n');
     try{
       const line=await reader.question(prompt+'\n');
       prepare_input_bytes=Buffer.byteLength(line);
       return JSON.parse(line);
     }
     finally{reader.close();}
   };
   started=performance.now();
   const ready=await launch('ensure-ready',['--cr-statuses']);
   if(modern)assert.equal(ready.target_projection,'memory-1.0.0');
   let input;
   if(modern){
     const context=await launch('handoff',['context']);
     input=interactive?await receive({context_token:context.context_token,task:context.task.id,
        requirements:context.requirements.map(r=>r.version_id),status:context.status}):handoffInput(regular,context);
   }else{
     const context=await launch('resume');
     const records=await launch('records',[],{ids:['lamp']});
     await launch('overview',['--feature','shade','--status-mode','definitions']);
     await launch('overview',['--feature','shade','--status-mode','all']);
     await launch('questions',[],{...scope,status:'attention'});
     input=interactive?await receive({revision:context.revision,task:records.items[0].data,version:records.items[0].version,
        status:context.status}):handoffInput(regular,context,records.items[0]);
   }
   const pre=await launch('prepare',[...(modern?['--preview-resume']:[]),'--out',out],input);
   internal_bytes=statSync(out).size;
   const committed=await launch('append',[...(modern?['--verify']:[]),'--input',out]);
   if(modern){
     assert.equal(pre.preview.status,'ready');assert.equal(committed.verification.status,'passed');
     assert.equal(committed.committed_revision,pre.candidate_revision);
   }else{
     const check=await launch('records',[],{ids:['lamp','probe-b',...(regular?['check-dye']:[])]});
     assert.equal(check.revision,committed.revision);assert.deepEqual(check.missing,[]);
     if(regular)assert.equal((await launch('overview',['--requirement-key','rib-0'])).revision,committed.revision);
     assert.equal((await launch('resume')).status,'ready');
   }
   const measured=stats();
   // Outside the timing window compare exact emitted business records, independent of generated event metadata.
   const payload=JSON.parse(readFileSync(out)).events.map(({id,recorded_at,...event})=>event);
   return {...measured,...(interactive?{host_prompt_bytes}:{}),added_bytes:tree(mem)-before,payload};
 }catch(error){
   // One line per failed attempt, including time and I/O before the failure.
   // Do not retry implicitly or replace failed samples with a successful one.
   console.error(JSON.stringify({scenario:regular?'R':'S',build:pair?.side??(modern?'current':'0.6.1'),i:pair?.i,phase,failed:true,
     ...stats(),host_prompt_bytes,reason:error.message.slice(0,500)}));
   throw error;
 }finally{rmSync(root,{recursive:true,force:true});}
}
function quantile(a,p){const s=[...a].sort((a,b)=>a-b);return Math.round(s[Math.ceil(s.length*p)-1]*100)/100;}
function summarize(rows){
 return Object.fromEntries(Object.keys(rows[0]).filter(k=>typeof rows[0][k]==='number').map(k=>[k,{p50:quantile(rows.map(r=>r[k]),.5),p95:quantile(rows.map(r=>r[k]),.95),max:quantile(rows.map(r=>r[k]),1)}]));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 if(['--compare','--control'].includes(process.argv[2])){
   const control=process.argv[2]==='--control';
   const runs=Number(process.argv[3]??(control?6:20));
   assert.ok(Number.isSafeInteger(runs)&&runs>0);
   const options=process.argv.slice(4),profiled=options.includes('--profile');
   const filter=options.filter(x=>x!=='--profile');
   assert.ok(new Set(options).size===options.length&&filter.length<=1&&filter.every(x=>['S','R'].includes(x)),
     'Expected --compare|--control N [--profile] [S|R].');
   if(!control)assert.ok(process.env.RELAY_COMPARE_CLI,'Set RELAY_COMPARE_CLI to a different local dist/cli.js.');
   const local=realpathSync(current);
   const paths={candidate:local,reference:control?local:realpathSync(process.env.RELAY_COMPARE_CLI)};
   if(!control)assert.notEqual(relative(local,paths.reference),'','Same CLI path. Use --control for an explicit A/A trial.');
   const builds={reference:fingerprint(paths.reference),candidate:fingerprint(paths.candidate)};
   if(!control)assert.notEqual(builds.reference,builds.candidate,'Identical compiled code. Use --control for an explicit A/A trial.');
   const mode=control?'AA':'AB';
   console.log(JSON.stringify({type:'builds',mode,profiled,node:process.version,platform:process.platform,
     sqlite:process.versions.sqlite,dist_js_sha256:builds}));
   for(const regular of [false,true]){
     const scenario=regular?'R':'S',reference=[],candidate=[];
     if(filter.length&&filter[0]!==scenario)continue;
     for(let i=0;i<runs;i++){
       const order=i%2?['candidate','reference']:['reference','candidate'];
       for(const side of order){
         const row=await trial(regular,true,false,{cli:paths[side],i,side,profiled});
         (side==='reference'?reference:candidate).push(row);
         const {payload,...stats}=row;
         console.log(JSON.stringify({type:'trial',mode,profiled,scenario,i,side,first:order[0],
           ...stats,payload_sha256:payloadSha(payload)}));
         assert.equal(row.calls,4);
       }
       assert.deepEqual(reference[i].payload,candidate[i].payload);
       assert.deepEqual(candidate[i].payload,candidate[0].payload);
     }
     console.log(JSON.stringify({type:'summary',mode,profiled,scenario,runs,reference:summarize(reference),candidate:summarize(candidate)}));
   }
   process.exitCode=0;
 }else{
 assert.ok(baseline&&existsSync(baseline),'Specify RELAY_BASELINE_CLI pointing to d5c405a/dist/cli.js.');
 assert.equal(once(baseline,['--version']).version,'0.6.1');
 if(process.argv[2]==='--host'){
   const [scenario,build]=process.argv.slice(3);
   assert.ok(['S','R'].includes(scenario)&&['0.6.1','M2'].includes(build));
   const {payload,...stats}=await trial(scenario==='R',build==='M2',true);
   console.log(JSON.stringify({scenario,build,...stats,payload_sha256:payloadSha(payload)}));
 }else{
   const runs=Number(process.argv[2]??20);
   assert.ok(Number.isSafeInteger(runs)&&runs>0);
   for(const regular of [false,true]){
     const old=[],next=[];
     for(let i=0;i<runs;i++){
       for(const modern of i%2?[true,false]:[false,true])(modern?next:old).push(await trial(regular,modern));
       assert.deepEqual(old[i].payload,next[i].payload);
       assert.deepEqual(next[i].payload,next[0].payload);
     }
     const a=summarize(old),b=summarize(next);
     const pct=k=>Math.round((1-b[k].p50/a[k].p50)*1000)/10;
     const reference_ms=regular?60000:20000;
     assert.equal(b.calls.max,4);
     const over=rows=>rows.filter(r=>r.elapsed_ms>reference_ms).length;
     console.log(JSON.stringify({scenario:regular?'R':'S',runs,payload_sha256:payloadSha(next[0].payload),reference_ms,over:[over(old),over(next)],first_cli_ms:[old[0].cli_ms,next[0].cli_ms],baseline:a,m2:b,input_drop_pct:pct('input_bytes'),prepare_input_drop_pct:pct('prepare_input_bytes'),cli_drop_pct:pct('cli_ms')}));
   }
 }
 }
}
