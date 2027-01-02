import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join,relative,sep} from 'node:path';
import {test,type TestContext} from 'node:test';
import {readDraftFile,writeDraftFile} from '../src/draft-file.ts';
import {REQUEST_BYTES} from '../src/limits.ts';
import {RelayError} from '../src/model.ts';
import {Store} from '../src/store.ts';
import {run} from '../src/cli.ts';
import {fixture as lantern,id,manage} from './handoff-fixture.ts';

const body='{"note":"TEST ONLY 纸环"}\n';
const denied=(field:string)=>(e:unknown)=>e instanceof RelayError&&e.code==='UNSAFE_PATH'&&e.details?.field===field;
function fixture(t:TestContext){
  const dir=fs.mkdtempSync(join(tmpdir(),'relay-draft-test-only-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const root=join(dir,'Memory'),project=join(root,'projects','test-ring'),outside=join(dir,'Memory 之外');
  const store=new Store(root),workspace=join(dir,'paper');
  fs.mkdirSync(workspace);
  store.register('test-ring',workspace);
  fs.mkdirSync(join(project,'backups'));
  fs.mkdirSync(outside);
  fs.writeFileSync(join(project,'memory.db'),'TEST ONLY storage marker');
  return {dir,root,project,outside,store};
}

test('TEST ONLY external UTF-8 drafts use exclusive creation without creating parents or traversing Memory',t=>{
  const {root,outside,store}=fixture(t);
  const file=join(outside,'中文 草稿.json'),input=relative(process.cwd(),file);
  assert.equal(writeDraftFile(store,input,body),fs.realpathSync.native(file));
  if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o077,0);
  assert.deepEqual(readDraftFile(root,input),Buffer.from(body));
  assert.throws(()=>writeDraftFile(store,file,'{}'),{code:'EEXIST'});
  assert.equal(fs.readFileSync(file,'utf8'),body);
  const missing=join(outside,'missing');
  assert.throws(()=>writeDraftFile(store,join(missing,'draft.json'),body),denied('--out'));
  assert.equal(fs.existsSync(missing),false);
  assert.throws(()=>readDraftFile(root,'{"src":"src/test.ts"}'),{code:'invalid_input',details:{field:'--input',format:'inline_json'}});
});

test('TEST ONLY root, project, backups and other recognizable stores cannot receive or supply drafts',t=>{
  const {root,project,outside,store}=fixture(t);
  const other=fixture(t);
  const original=fs.readdirSync(root,{recursive:true}).sort();
  const nested=outside+sep+'..'+sep+'Memory';
  for(const dir of [root,join(root,'projects'),project,join(project,'backups'),nested,
    other.root,join(other.root,'projects'),other.project,join(other.project,'backups')]){
    const file=join(dir,'draft.json');
    assert.throws(()=>writeDraftFile(store,file,body),denied('--out'));
    assert.equal(fs.existsSync(file),false);
  }
  assert.throws(()=>writeDraftFile(store,join(project,'memory.db'),body),denied('--out'));
  for(const dir of [project,other.project])assert.throws(()=>readDraftFile(root,join(dir,'binding.json')),denied('--input'));
  assert.deepEqual(fs.readdirSync(root,{recursive:true}).sort(),original);
  assert.equal(fs.readFileSync(join(project,'memory.db'),'utf8'),'TEST ONLY storage marker');
});

test('TEST ONLY draft excludes active primary and evidence roots across the registry, not their siblings',t=>{
  const {s,root,mem,work,db,project}=lantern(t);
  // Use a normal name. "aux" would already be rejected as a Windows device.
  const foil=join(root,'foil'),other=join(root,'other'),paper=join(root,'paper'),sibling=join(root,'work-notes');
  for(const dir of [foil,other,paper,sibling])fs.mkdirSync(dir);
  project({operation:'trust_workspace',workspace_alias:'foil',workspace:foil});
  const peer='test-peer';
  s.register(peer,other);
  const change={operation:'trust_workspace',workspace_alias:'paper',workspace:paper};
  s.manageProject(peer,{change,plan_id:s.planProject(peer,change).plan_id,authorization:{...manage,project_id:peer}});
  const before=fs.readFileSync(db);
  const args=['draft','--project',id,'--store',mem];
  for(const dir of [work,foil,other,paper]){
    const child=join(dir,'子目录');
    fs.mkdirSync(child);
    for(const parent of [dir,child,...(process.platform==='win32'?[child.toUpperCase()]:[])]){
      const file=join(parent,'outline.json');
      assert.throws(()=>run([...args,'--out',file]),denied('--out'));
      assert.equal(fs.existsSync(file),false);
    }
  }
  const alias=join(root,'alias-foil');
  fs.symlinkSync(foil,alias,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>run([...args,'--out',join(alias,'outline.json')]),denied('--out'));
  const file=join(sibling,'outline.json');
  run([...args,'--out',file]);
  assert.ok(JSON.parse(fs.readFileSync(file,'utf8')).context_token);
  const legacy=join(work,'old.json');
  fs.copyFileSync(file,legacy);
  assert.equal((run([...args,'--input',legacy]) as {status:string}).status,'needs_review');
  assert.deepEqual(fs.readFileSync(db),before);
  project({operation:'untrust_workspace',workspace_alias:'foil'});
  run([...args,'--out',join(foil,'outside.json')]);
  assert.ok(fs.existsSync(join(foil,'outside.json')));
});

test('TEST ONLY draft rechecks new bindings after exclusive open before writing the document',t=>{
  const {root,outside,store}=fixture(t);
  const file=join(outside,'outline.json');
  const list=store.list.bind(store);
  t.mock.method(store,'list',()=>{
    if(fs.existsSync(file)){
      assert.equal(fs.statSync(file).size,0);
      new Store(root).register('test-late',outside);
    }
    return list();
  });
  assert.throws(()=>writeDraftFile(store,file,body),denied('--out'));
  assert.equal(fs.existsSync(file),false);
});

test('TEST ONLY reject directory links and Windows junctions, even before a new file exists',t=>{
  const {dir,root,project,outside,store}=fixture(t);
  for(const [i,target] of [root,project,outside].entries()){
    const alias=join(dir,'alias-'+i);
    fs.symlinkSync(target,alias,process.platform==='win32'?'junction':'dir');
    assert.throws(()=>writeDraftFile(store,join(alias,'draft.json'),body),denied('--out'));
    assert.throws(()=>readDraftFile(root,join(alias,'binding.json')),denied('--input'));
    assert.equal(fs.existsSync(join(target,'draft.json')),false);
  }
  if(process.platform==='win32'){
    assert.throws(()=>writeDraftFile(store,join(root.toUpperCase(),'draft.json'),body),denied('--out'));
    assert.equal(fs.existsSync(join(root,'draft.json')),false);
  }
});

test('TEST ONLY reject linked files, dangling aliases and nonregular inputs without changing existing bytes',t=>{
  const {root,outside,project,store}=fixture(t);
  const target=join(project,'binding.json'),original=fs.readFileSync(target);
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
    assert.throws(()=>writeDraftFile(store,entry,'{}'),denied('--out'));
  }
  assert.deepEqual(fs.readFileSync(target),original);
  assert.equal(fs.existsSync(join(root,'missing.json')),false);
});

test('TEST ONLY reject device aliases, alternate streams and ambiguous path endings',t=>{
  const {root,outside,store}=fixture(t);
  for(const file of ['NUL.json','con.data.json','LPT¹.json','com1 .json','file:ads.json','a.json.','trailing.json ',
    'folder. /a.json','x\0.json','draft.json/','notes.txt'].map(s=>join(outside,s)).concat(
    [String.raw`\\?\C:\Memory\alias.json`,String.raw`\\.\NUL.json`,String.raw`\\server\share\x.json`,'D:relative.json'])){
    assert.throws(()=>writeDraftFile(store,file,body),denied('--out'));
    assert.throws(()=>readDraftFile(root,file),denied('--input'));
  }
  assert.deepEqual(fs.readdirSync(outside),[]);
});

test('TEST ONLY draft file limits count bytes in both directions',t=>{
  const {root,outside,store}=fixture(t);
  const file=join(outside,'large.json');
  const exact=body.trim().padEnd(REQUEST_BYTES-Buffer.byteLength(body)+body.length,' ');
  assert.equal(Buffer.byteLength(exact),REQUEST_BYTES);
  assert.throws(()=>writeDraftFile(store,file,exact+' '),{code:'REQUEST_TOO_LARGE'});
  assert.equal(fs.existsSync(file),false);
  writeDraftFile(store,file,exact);
  assert.equal(readDraftFile(root,file).length,REQUEST_BYTES);
  fs.appendFileSync(file,' ');
  assert.throws(()=>readDraftFile(root,file),{code:'REQUEST_TOO_LARGE'});
});

test('TEST ONLY a failed draft fsync removes only its own output',t=>{
  const {outside,store}=fixture(t);
  const file=join(outside,'partial.json');
  const fault=t.mock.method(fs,'fsyncSync',()=>{throw Error('TEST ONLY interrupted draft');});
  syncBuiltinESMExports();
  try{
    assert.throws(()=>writeDraftFile(store,file,body),/TEST ONLY interrupted draft/);
    assert.equal(fs.existsSync(file),false);
  }finally{fault.mock.restore();syncBuiltinESMExports();}
});
