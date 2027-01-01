import { readFileSync,existsSync } from 'node:fs';
import { resolve,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const file=fileURLToPath(new URL('../skills/gameplay-relay/SKILL.md',import.meta.url));
const text=readFileSync(file,'utf8');
const bytes=Buffer.byteLength(text,'utf8');
if(bytes>8192)throw new Error('Core Skill exceeds 8192 UTF-8 bytes. Move secondary procedures to references.');
const front=text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
if(!front)throw new Error('Missing YAML frontmatter');
const name=front[1].match(/^name:\s*([a-z0-9-]+)\s*$/m)?.[1];
const description=front[1].match(/^description:\s*(.+)$/m)?.[1];
if(name!=='gameplay-relay'||!description?.trim())throw new Error('Invalid skill name or description');
if(/\b(?:TODO|FIXME|PLACEHOLDER)\b/.test(text))throw new Error('Unfinished scaffold text');
// Keep the ordinary route first. Additional commands belong in conditional
// guidance, never in the command sequence copied by a host.
const first=text.match(/```text\r?\n([\s\S]*?)\r?\n```/u)?.[1].split(/\r?\n/);
const route=[/^ensure-ready --cr-statuses$/, /^handoff context$/,
  /^prepare --input \S+ --preview-resume --out \S+$/, /^append --input \S+ --verify$/];
if(first?.length!==route.length || !route.every((pattern,i)=>pattern.test(first[i])))
  throw new Error('Expected the four-call handoff with preview and verified append first.');
// These markers must stay in the entry page even when details move to
// references. Behavioral review is still needed to assess their meaning.
for(const marker of ['write_memory','source_ref','授权原话','未确认的内容不写入','context_token',
    'CONTEXT_EXPIRED','STALE_REVISION','COMMIT_UNKNOWN','COMMITTED_VERIFY_FAILED',
    'committed_revision','verification.status=passed','原文件','禁止盲目重试']){
  if(!text.includes(marker)) throw new Error('Missing core Skill safeguard: '+marker);
}
const refs=[...text.matchAll(/\]\((references\/[^)]+)\)/g)].map(m=>resolve(dirname(file),m[1]));
if(!refs.length||refs.some(p=>!existsSync(p)))throw new Error('Skill references missing');
console.log(JSON.stringify({skill:name,structural_validation:'passed',bytes,references:refs.length,
  note:'Dependency-free structural check; independent behavior review is recorded in docs/implementation-status.md. This does not execute the Python/PyYAML validator.'}));
