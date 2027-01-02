import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join,relative,sep} from 'node:path';
import {test,type TestContext} from 'node:test';
import {readDraftFile,writeDraftFile} from '../src/draft-file.ts';
import {REQUEST_BYTES} from '../src/limits.ts';
import {RelayError} from '../src/model.ts';

const body='{"note":"TEST ONLY 纸环"}\n';
const denied=(field:string)=>(e:unknown)=>e instanceof RelayError&&e.code==='UNSAFE_PATH'&&e.details?.field===field;
function fixture(t:TestContext){
  const dir=fs.mkdtempSync(join(tmpdir(),'relay-draft-test-only-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const root=join(dir,'Memory'),project=join(root,'projects','test-ring'),outside=join(dir,'Memory 之外');
  fs.mkdirSync(join(project,'backups'),{recursive:true});
  fs.mkdirSync(outside);
  fs.writeFileSync(join(project,'binding.json'),body);
  fs.writeFileSync(join(project,'memory.db'),'TEST ONLY storage marker');
  return {dir,root,project,outside};
}

test('TEST ONLY external UTF-8 drafts use exclusive creation without creating parents or traversing Memory',t=>{
  const {root,outside}=fixture(t);
  const file=join(outside,'中文 草稿.json'),input=relative(process.cwd(),file);
  assert.equal(writeDraftFile(root,input,body),fs.realpathSync.native(file));
  if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o077,0);
  assert.deepEqual(readDraftFile(root,input),Buffer.from(body));
  assert.throws(()=>writeDraftFile(root,file,'{}'),{code:'EEXIST'});
  assert.equal(fs.readFileSync(file,'utf8'),body);
  const missing=join(outside,'missing');
  assert.throws(()=>writeDraftFile(root,join(missing,'draft.json'),body),denied('--out'));
  assert.equal(fs.existsSync(missing),false);
  assert.throws(()=>readDraftFile(root,'{"src":"src/test.ts"}'),{code:'invalid_input',details:{field:'--input',format:'inline_json'}});
});

test('TEST ONLY root, project, backups and other recognizable stores cannot receive or supply drafts',t=>{
  const {root,project,outside}=fixture(t);
  const other=fixture(t);
  const original=fs.readdirSync(root,{recursive:true}).sort();
  const nested=outside+sep+'..'+sep+'Memory';
  for(const dir of [root,join(root,'projects'),project,join(project,'backups'),nested,
    other.root,join(other.root,'projects'),other.project,join(other.project,'backups')]){
    const file=join(dir,'draft.json');
    assert.throws(()=>writeDraftFile(root,file,body),denied('--out'));
    assert.equal(fs.existsSync(file),false);
  }
  assert.throws(()=>writeDraftFile(root,join(project,'memory.db'),body),denied('--out'));
  for(const dir of [project,other.project])assert.throws(()=>readDraftFile(root,join(dir,'binding.json')),denied('--input'));
  assert.deepEqual(fs.readdirSync(root,{recursive:true}).sort(),original);
  assert.equal(fs.readFileSync(join(project,'memory.db'),'utf8'),'TEST ONLY storage marker');
});

test('TEST ONLY reject directory links and Windows junctions, even before a new file exists',t=>{
  const {dir,root,project,outside}=fixture(t);
  for(const [i,target] of [root,project,outside].entries()){
    const alias=join(dir,'alias-'+i);
    fs.symlinkSync(target,alias,process.platform==='win32'?'junction':'dir');
    assert.throws(()=>writeDraftFile(root,join(alias,'draft.json'),body),denied('--out'));
    assert.throws(()=>readDraftFile(root,join(alias,'binding.json')),denied('--input'));
    assert.equal(fs.existsSync(join(target,'draft.json')),false);
  }
  if(process.platform==='win32'){
    assert.throws(()=>writeDraftFile(root,join(root.toUpperCase(),'draft.json'),body),denied('--out'));
    assert.equal(fs.existsSync(join(root,'draft.json')),false);
  }
});

test('TEST ONLY reject linked files, dangling aliases and nonregular inputs without changing existing bytes',t=>{
  const {root,outside,project}=fixture(t);
  const target=join(project,'binding.json');
  const alias=join(outside,'alias.json'),folder=join(outside,'directory.json');
  fs.mkdirSync(folder);
  fs.linkSync(target,alias);
  const entries=[alias,folder];
  if(process.platform!=='win32'){
    const symlink=join(outside,'link.json'),dangling=join(outside,'dangling.json');
    fs.symlinkSync(target,symlink);
    fs.symlinkSync(join(root,'missing.json'),dangling);
    entries.push(symlink,dangling);
  }
  for(const entry of entries){
    assert.throws(()=>readDraftFile(root,entry),denied('--input'));
    assert.throws(()=>writeDraftFile(root,entry,'{}'),denied('--out'));
  }
  assert.equal(fs.readFileSync(target,'utf8'),body);
  assert.equal(fs.existsSync(join(root,'missing.json')),false);
});

test('TEST ONLY reject device aliases, alternate streams and ambiguous path endings',t=>{
  const {root,outside}=fixture(t);
  for(const file of ['NUL.json','con.data.json','LPT¹.json','com1 .json','file:ads.json','a.json.','trailing.json ',
    'folder. /a.json','x\0.json','draft.json/','notes.txt'].map(s=>join(outside,s)).concat(
    [String.raw`\\?\C:\Memory\alias.json`,String.raw`\\.\NUL.json`,String.raw`\\server\share\x.json`,'D:relative.json'])){
    assert.throws(()=>writeDraftFile(root,file,body),denied('--out'));
    assert.throws(()=>readDraftFile(root,file),denied('--input'));
  }
  assert.deepEqual(fs.readdirSync(outside),[]);
});

test('TEST ONLY draft file limits count bytes in both directions',t=>{
  const {root,outside}=fixture(t);
  const file=join(outside,'large.json');
  const exact=body.trim().padEnd(REQUEST_BYTES-Buffer.byteLength(body)+body.length,' ');
  assert.equal(Buffer.byteLength(exact),REQUEST_BYTES);
  assert.throws(()=>writeDraftFile(root,file,exact+' '),{code:'REQUEST_TOO_LARGE'});
  assert.equal(fs.existsSync(file),false);
  writeDraftFile(root,file,exact);
  assert.equal(readDraftFile(root,file).length,REQUEST_BYTES);
  fs.appendFileSync(file,' ');
  assert.throws(()=>readDraftFile(root,file),{code:'REQUEST_TOO_LARGE'});
});

test('TEST ONLY a failed draft fsync removes only its own output',t=>{
  const {root,outside}=fixture(t);
  const file=join(outside,'partial.json');
  const fault=t.mock.method(fs,'fsyncSync',()=>{throw Error('TEST ONLY interrupted draft');});
  syncBuiltinESMExports();
  try{
    assert.throws(()=>writeDraftFile(root,file,body),/TEST ONLY interrupted draft/);
    assert.equal(fs.existsSync(file),false);
  }finally{fault.mock.restore();syncBuiltinESMExports();}
});
