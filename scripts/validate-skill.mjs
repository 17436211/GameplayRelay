import { readFileSync,existsSync } from 'node:fs';
import { resolve,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const file=fileURLToPath(new URL('../skills/gameplay-relay/SKILL.md',import.meta.url));
const text=readFileSync(file,'utf8');
const front=text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
if(!front)throw new Error('Missing YAML frontmatter');
const name=front[1].match(/^name:\s*([a-z0-9-]+)\s*$/m)?.[1];
const description=front[1].match(/^description:\s*(.+)$/m)?.[1];
if(name!=='gameplay-relay'||!description?.trim())throw new Error('Invalid skill name or description');
if(/\b(?:TODO|FIXME|PLACEHOLDER)\b/.test(text))throw new Error('Unfinished scaffold text');
const refs=[...text.matchAll(/\]\((references\/[^)]+)\)/g)].map(m=>resolve(dirname(file),m[1]));
if(!refs.length||refs.some(p=>!existsSync(p)))throw new Error('Skill references missing');
console.log(JSON.stringify({skill:name,structural_validation:'passed',references:refs.length,
  note:'Dependency-free structural check; independent behavior review is recorded in docs/implementation-status.md. This does not execute the Python/PyYAML validator.'}));
