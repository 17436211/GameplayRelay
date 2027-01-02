// TEST ONLY. Relocate the public Skill and its validator without any Memory.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fixture,id} from './handoff-fixture.ts';

test('core Skill accepts 8192 UTF-8 bytes and rejects overflow or missing safety guidance', t=>{
  const root=mkdtempSync(join(tmpdir(),'relay-test-only-skill-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const product=join(root,'skills','gameplay-relay'),file=join(product,'SKILL.md');
  cpSync(new URL('../skills/gameplay-relay/',import.meta.url),product,{recursive:true});
  mkdirSync(join(root,'scripts'));
  const check=join(root,'scripts','validate-skill.mjs');
  copyFileSync(new URL('../scripts/validate-skill.mjs',import.meta.url),check);
  const original=readFileSync(file,'utf8');
  const run=(input:string)=>{
    writeFileSync(file,input);
    return spawnSync(process.execPath,[check],{encoding:'utf8'});
  };
  const bytes=Buffer.byteLength(original);
  assert.ok(bytes<=8192);
  assert.ok(Buffer.byteLength(original.replace(/\r?\n/g,'\r\n'))<=8192,'8 KiB also holds for a CRLF checkout');
  const exact=original+' '.repeat(8192-bytes);
  const accepted=run(exact);
  assert.equal(accepted.status,0,accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).bytes,8192);
  for(const [input,error] of [
    [exact+'x',/exceeds 8192/],
    [original.replace('--preview-resume',''),/four-call handoff/],
    [original.replace('handoff context','tasks\nhandoff context'),/four-call handoff/],
    [original.replaceAll('COMMITTED_VERIFY_FAILED',''),/Missing core Skill safeguard/],
    [original.replaceAll('授权原话',''),/Missing core Skill safeguard/],
    [original.replaceAll('禁止盲目重试',''),/Missing core Skill safeguard/],
    [original.replace('references/operations.md','references/missing.md'),/Skill references missing/]
  ] as const){
    const failed=run(input);
    assert.equal(failed.status,1);
    assert.match(failed.stderr,error);
  }
});

test('TEST ONLY PowerShell capture guidance matches the native Windows probe and covers fail-closed handling',()=>{
  const read=(file:string)=>readFileSync(new URL('../skills/gameplay-relay/'+file,import.meta.url),'utf8').replaceAll('\r\n','\n');
  const core=read('SKILL.md'),cli=read('references/cli.md');
  const capture=core.match(/```powershell\n([\s\S]*?)\n```/u)?.[1];
  assert.ok(capture && cli.includes(capture));
  assert.match(capture,/\$old = \[Console\]::OutputEncoding\ntry \{[\s\S]*UTF8Encoding[\s\S]*& \$program @argv\n\s*\$code = \$LASTEXITCODE[\s\S]*ConvertFrom-Json -ErrorAction Stop\n\} finally \{\s*\[Console\]::OutputEncoding = \$old/u);
  assert.match(cli,/Join-Path \$relay 'relay\.cmd'/u);
  assert.match(cli,/Join-Path \$relay 'runtime\\node\.exe'/u);
  assert.doesNotMatch(capture,/Set-ExecutionPolicy|Bypass/iu);
  assert.match(core,/分析就绪不代表编辑就绪/);
  assert.match(core,/change-plan.*change-prepare.*append --verify/u);
});

test('TEST ONLY cross-turn Skill example uses the requested action and preserves untested evidence',t=>{
  const guide=readFileSync(new URL('../skills/gameplay-relay/references/handoff.md',import.meta.url),'utf8');
  const sample=guide.split('### 跨轮 State')[1].match(/```json\r?\n([\s\S]*?)\r?\n```/u)?.[1];
  assert.ok(sample);
  const delta=JSON.parse(sample);
  const {s,db}=fixture(t);
  const before=readFileSync(db);
  const context=s.handoff(id,{requested_action:'edit'});
  assert.ok('context_token' in context);
  delta.context_token=context.context_token;
  const {request,report}=s.prepareHandoff(id,delta,true);
  const preview=report.preview as {requested_action:string};
  assert.equal(preview.requested_action,'edit');
  assert.ok(request);
  const [event,task]=request.events;
  assert.ok(event.type==='record_state' && task.type==='put_task');
  assert.equal(event.state.verification_status,'implemented_unverified');
  assert.deepEqual(event.state.verification,[]);
  assert.equal(event.source_ref.anchor,'earlier');
  assert.deepEqual(event.state.source_ref,event.source_ref);
  assert.equal(task.source_ref.anchor,'later');
  assert.equal(task.task.next_action,'检查灯罩');
  assert.deepEqual(readFileSync(db),before);
});
