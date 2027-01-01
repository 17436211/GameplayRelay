// TEST ONLY. Relocate the public Skill and its validator without any Memory.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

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
