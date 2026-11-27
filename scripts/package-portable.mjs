import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PACKAGE_MARKER, assertNoLinks, inventory, readPackageManifest, sha256File, verifyPackage } from './verify-package.mjs';

const workspace = assertNoLinks(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const release = path.join(workspace, 'release');
const STAGE_MARKER = 'gameplay-relay-portable-stage/v1';
const log = message => process.stdout.write(`${message}\n`);
function requireValue(condition, message) { if (!condition) throw new Error(message); }

/** Every move/removal target must resolve under this checkout's release directory. */
function releasePath(target) {
  const absolute = assertNoLinks(target); const relative = path.relative(release, absolute);
  requireValue(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), `Refusing a path outside release: ${absolute}`);
  const releaseRelative = path.relative(workspace, assertNoLinks(release));
  requireValue(releaseRelative === 'release', 'The release directory must be directly inside the current workspace.');
  return absolute;
}
function writeJSON(filename, value) { fs.writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' }); }
function move(from, to) { fs.renameSync(releasePath(from), releasePath(to)); }
function deleteOwnedPackage(target) {
  const absolute = releasePath(target); readPackageManifest(absolute); inventory(absolute); fs.rmSync(absolute, { recursive: true });
}
function deleteOwnedStage(target, token) {
  const absolute = releasePath(target); const marker = JSON.parse(fs.readFileSync(assertNoLinks(path.join(absolute, 'stage.marker.json')), 'utf8'));
  requireValue(marker.format === STAGE_MARKER && marker.token === token, 'Refusing to remove an unowned staging directory.'); inventory(absolute); fs.rmSync(absolute, { recursive: true });
}
function copyFile(sourceRelative, destinationRelative, root) {
  const source = assertNoLinks(path.join(workspace, ...sourceRelative.split('/'))); const destination = releasePath(path.join(root, ...destinationRelative.split('/')));
  requireValue(fs.statSync(source).isFile(), `Required input is not a file: ${sourceRelative}`); fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
}
function copyReferenceTree(sourceRelative, destinationRelative, root) {
  const source = assertNoLinks(path.join(workspace, ...sourceRelative.split('/')));
  for (const relative of inventory(source).files) {
    requireValue(relative.endsWith('.md'), `Only Markdown Skill references may be packaged: ${relative}`);
    copyFile(`${sourceRelative}/${relative}`, `${destinationRelative}/${relative}`, root);
  }
}
function main() {
  const args = process.argv.slice(2); requireValue(args.length === 0 || (args.length === 2 && args[0] === '--node'), 'Usage: node scripts/package-portable.mjs [--node path-to-node.exe]');
  requireValue(process.platform === 'win32', 'Portable Windows packaging requires Windows and its native tar.exe archive tool.');
  const runtimeSource = assertNoLinks(path.resolve(args[1] ?? process.execPath)); const runtimeLicense = assertNoLinks(path.join(path.dirname(runtimeSource), 'LICENSE'));
  requireValue(fs.statSync(runtimeSource).isFile() && fs.statSync(runtimeLicense).isFile(), 'The Node executable and its sibling LICENSE must both exist.');
  const runtime = JSON.parse(execFileSync(runtimeSource, ['-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})'], { encoding: 'utf8', windowsHide: true, timeout: 30000 }));
  requireValue(runtime.platform === 'win32' && runtime.arch === 'x64' && /^v\d+\.\d+\.\d+$/.test(runtime.version) && Number(runtime.version.slice(1).split('.')[0]) >= 24, 'Runtime must be Node.js 24 or newer for Windows x64.');
  const packageInfo = JSON.parse(fs.readFileSync(path.join(workspace, 'package.json'), 'utf8'));
  requireValue(packageInfo.name === 'gameplay-relay' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(packageInfo.version), 'Invalid source package name or version.');
  const windowsRoot = process.env.SystemRoot; requireValue(typeof windowsRoot === 'string' && windowsRoot.length > 0, 'SystemRoot is required to locate the Windows archive tool.');
  const archiveTool = assertNoLinks(path.join(windowsRoot, 'System32', 'tar.exe')); requireValue(fs.statSync(archiveTool).isFile(), 'Windows tar.exe is unavailable.');
  const archiveVersion = execFileSync(archiveTool, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 30000 }); requireValue(/bsdtar.*libarchive/i.test(archiveVersion), 'Windows tar.exe must be the bsdtar/libarchive implementation with ZIP support.');

  // Check user-facing inputs before compiling or creating release state.
  for (const input of ['relay.ps1', 'relay.cmd', 'docs/portable-README.md', 'skills/gameplay-relay/SKILL.md', 'skills/gameplay-relay/references/cli.md', 'skills/gameplay-relay/references/cr-status.md', 'docs/contracts.md', 'docs/design.md', 'docs/upgrade-design.md', 'src/model.ts', 'src/continuity-model.ts', 'src/cr-status.ts', 'examples/synthetic-write.json', 'examples/synthetic-history.json', 'examples/append-progress.json']) requireValue(fs.statSync(assertNoLinks(path.join(workspace, input))).isFile(), `Missing release input: ${input}`);
  const compiler = assertNoLinks(path.join(workspace, 'node_modules', 'typescript', 'bin', 'tsc'));

  fs.mkdirSync(assertNoLinks(release), { recursive: true }); const token = randomUUID(); const lock = path.join(release, '.package.lock');
  let lockOwned = false; let stage; let oldPackage; const backups = []; const published = [];
  try {
    try { writeJSON(lock, { format: STAGE_MARKER, token, pid: process.pid }); lockOwned = true; }
    catch (error) { if (error.code === 'EEXIST') throw new Error('A package lock already exists. Confirm the prior packaging process has stopped before manually recovering it.'); throw error; }
    const finalRoot = releasePath(path.join(release, 'gameplay-relay')); const archiveName = `GameplayRelay-${packageInfo.version}-win-x64.zip`; const finalArchive = releasePath(path.join(release, archiveName)); const finalDigest = releasePath(`${finalArchive}.sha256`);
    let previousManifest;
    if (fs.existsSync(finalRoot)) { verifyPackage(finalRoot, { executeRuntime: false }); previousManifest = readPackageManifest(finalRoot); }
    if (fs.existsSync(finalArchive) || fs.existsSync(finalDigest)) {
      requireValue(previousManifest?.package.version === packageInfo.version && fs.existsSync(finalArchive) && fs.existsSync(finalDigest), 'Existing archive is not associated with the owned package of this version; refusing to replace it.');
      const expected = `${sha256File(finalArchive)}  ${archiveName}`; requireValue(fs.readFileSync(assertNoLinks(finalDigest), 'utf8').trim() === expected, 'Existing archive digest is missing or does not match; refusing to overwrite it.');
    }
    log(`Compiling GameplayRelay ${packageInfo.version} and bundling Node.js ${runtime.version} (win32 x64).`);
    execFileSync(runtimeSource, [compiler, '--project', path.join(workspace, 'tsconfig.build.json')], { cwd: workspace, stdio: 'inherit', windowsHide: true, timeout: 120000 });
    stage = releasePath(path.join(release, `.staging-${token}`)); fs.mkdirSync(stage); writeJSON(path.join(stage, 'stage.marker.json'), { format: STAGE_MARKER, token });
    const root = releasePath(path.join(stage, 'gameplay-relay')); fs.mkdirSync(root); fs.mkdirSync(path.join(root, 'runtime'));
    fs.copyFileSync(runtimeSource, path.join(root, 'runtime', 'node.exe'), fs.constants.COPYFILE_EXCL); fs.copyFileSync(runtimeLicense, path.join(root, 'runtime', 'LICENSE'), fs.constants.COPYFILE_EXCL);
    const runtimeProvenance = { format: 'gameplay-relay-node-provenance/v1', ...runtime, executable: 'node.exe', sha256: sha256File(path.join(root, 'runtime', 'node.exe')), license: { file: 'LICENSE', sha256: sha256File(path.join(root, 'runtime', 'LICENSE')) }, source: { kind: 'copied-local-node-distribution', original_filename: 'node.exe', project: 'https://nodejs.org/' } };
    writeJSON(path.join(root, 'runtime', 'provenance.json'), runtimeProvenance);
    const distEntries = fs.readdirSync(assertNoLinks(path.join(workspace, 'dist')), { withFileTypes: true }).filter(entry => entry.name.endsWith('.js'));
    requireValue(distEntries.some(entry => entry.name === 'cli.js'), 'The compiled CLI is missing.');
    for (const entry of distEntries) { requireValue(entry.isFile(), `Unexpected dist entry: ${entry.name}`); copyFile(`dist/${entry.name}`, `dist/${entry.name}`, root); }
    writeJSON(path.join(root, 'package.json'), { name: 'gameplay-relay', version: packageInfo.version, type: 'module', engines: { node: '>=24.0.0' } });
    for (const input of ['relay.ps1', 'relay.cmd', 'docs/contracts.md', 'docs/design.md', 'docs/upgrade-design.md', 'docs/trial-runbook.md', 'docs/field-feedback-041.md', 'src/model.ts', 'src/continuity-model.ts', 'src/cr-status.ts', 'scripts/verify-package.mjs', 'scripts/audit-trial-upgrade.mjs', 'examples/synthetic-write.json', 'examples/synthetic-history.json', 'examples/append-progress.json']) copyFile(input, input, root);
    copyFile('skills/gameplay-relay/SKILL.md', 'SKILL.md', root); copyReferenceTree('skills/gameplay-relay/references', 'references', root); copyFile('docs/portable-README.md', 'README.md', root);
    const queries = fs.readdirSync(assertNoLinks(path.join(workspace, 'examples'))).filter(filename => /^query[A-Za-z0-9_.-]*\.json$/.test(filename)); requireValue(queries.length > 0, 'At least one synthetic query example is required.');
    for (const filename of queries) copyFile(`examples/${filename}`, `examples/${filename}`, root);
    const files = inventory(root).files.map(relative => { const filename = path.join(root, ...relative.split('/')); return { path: relative, size: fs.statSync(filename).size, sha256: sha256File(filename) }; }).sort((a, b) => a.path.localeCompare(b.path, 'en'));
    const manifest = {
      format: PACKAGE_MARKER, package: { name: 'gameplay-relay', version: packageInfo.version, target: 'win-x64' }, generated_at: new Date().toISOString(),
      runtime: { ...runtime, executable: 'runtime/node.exe', license: 'runtime/LICENSE', sha256: runtimeProvenance.sha256, license_sha256: runtimeProvenance.license.sha256, provenance: 'runtime/provenance.json' },
      files
    };
    writeJSON(path.join(root, 'manifest.json'), manifest); const verification = verifyPackage(root);
    // Exercise the shipped verifier with the shipped runtime, with no dependency on node in PATH.
    execFileSync(path.join(root, 'runtime', 'node.exe'), [path.join(root, 'scripts', 'verify-package.mjs'), root], { cwd: stage, stdio: 'inherit', windowsHide: true, timeout: 30000 });
    const stagedArchive = releasePath(path.join(stage, archiveName));
    log('Creating ZIP with the single gameplay-relay root directory.');
    execFileSync(archiveTool, ['--format=zip', '-c', '-f', stagedArchive, '-C', stage, 'gameplay-relay'], { cwd: stage, stdio: 'inherit', windowsHide: true, timeout: 120000 });
    const archiveFd = fs.openSync(stagedArchive, 'r'); const signature = Buffer.alloc(4); try { fs.readSync(archiveFd, signature, 0, 4, 0); } finally { fs.closeSync(archiveFd); }
    requireValue(signature.toString('hex') === '504b0304', 'Archive tool did not produce a ZIP file.');
    const archivedFiles = execFileSync(archiveTool, ['-t', '-f', stagedArchive], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).split(/\r?\n/).filter(Boolean).map(filename => filename.replaceAll('\\', '/')).filter(filename => !filename.endsWith('/'));
    const expectedArchiveFiles = new Set([...files.map(file => `gameplay-relay/${file.path}`), 'gameplay-relay/manifest.json']);
    requireValue(archivedFiles.length === expectedArchiveFiles.size && new Set(archivedFiles).size === archivedFiles.length && archivedFiles.every(filename => expectedArchiveFiles.has(filename)), 'ZIP inventory differs from the verified single-root package.');
    const stagedDigest = releasePath(`${stagedArchive}.sha256`); const archiveHash = sha256File(stagedArchive); fs.writeFileSync(stagedDigest, `${archiveHash}  ${archiveName}\n`, { encoding: 'utf8', flag: 'wx' });

    // Publication is rollback-capable. Destructive cleanup happens only after every new output is in place.
    if (fs.existsSync(finalRoot)) { oldPackage = releasePath(path.join(release, `.previous-${token}`)); move(finalRoot, oldPackage); backups.push([oldPackage, finalRoot]); }
    for (const [index, target] of [finalArchive, finalDigest].entries()) if (fs.existsSync(target)) { const backup = releasePath(path.join(release, `.previous-file-${token}-${index}`)); move(target, backup); backups.push([backup, target]); }
    for (const [from, to] of [[root, finalRoot], [stagedArchive, finalArchive], [stagedDigest, finalDigest]]) { move(from, to); published.push(to); }
    // From here the generated outputs are valid; cleanup errors must not roll back a successful publication.
    backups.length = 0; published.length = 0;
    if (oldPackage) { deleteOwnedPackage(oldPackage); oldPackage = undefined; }
    for (const index of [0, 1]) { const leftover = releasePath(path.join(release, `.previous-file-${token}-${index}`)); if (fs.existsSync(leftover)) fs.unlinkSync(leftover); }
    log(JSON.stringify({ archive: path.relative(workspace, finalArchive).replaceAll('\\', '/'), sha256: archiveHash, package_directory: 'release/gameplay-relay', ...verification }, null, 2));
  } catch (error) {
    // Roll back only paths published by this invocation; never erase unrelated release content.
    for (const target of published.reverse()) if (fs.existsSync(target)) { if (fs.statSync(target).isDirectory()) deleteOwnedPackage(target); else fs.unlinkSync(releasePath(target)); }
    for (const [backup, target] of backups.reverse()) if (fs.existsSync(backup)) move(backup, target);
    throw error;
  } finally {
    if (stage && fs.existsSync(stage)) deleteOwnedStage(stage, token);
    if (lockOwned && fs.existsSync(lock)) { const current = JSON.parse(fs.readFileSync(assertNoLinks(lock), 'utf8')); if (current.token === token) fs.unlinkSync(releasePath(lock)); }
  }
}

try { main(); }
catch (error) { process.stderr.write(`Portable packaging failed: ${error.message}\n`); process.exitCode = 1; }

