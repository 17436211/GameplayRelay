import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PACKAGE_MARKER = 'gameplay-relay-portable/v1';
const SHA256 = /^[a-f0-9]{64}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const here = path.dirname(fileURLToPath(import.meta.url));

function requireValue(condition, message) { if (!condition) throw new Error(message); }

/** Reject links in every existing component before reading or executing package content. */
export function assertNoLinks(target) {
  const absolute = path.resolve(target); let cursor = path.parse(absolute).root;
  for (const component of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, component);
    try { requireValue(!fs.lstatSync(cursor).isSymbolicLink(), `Links and junctions are not allowed: ${cursor}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return absolute;
}

export function sha256File(filename) {
  assertNoLinks(filename); const digest = createHash('sha256'); const buffer = Buffer.allocUnsafe(1024 * 1024); const fd = fs.openSync(filename, 'r');
  try { for (;;) { const size = fs.readSync(fd, buffer, 0, buffer.length, null); if (!size) break; digest.update(buffer.subarray(0, size)); } }
  finally { fs.closeSync(fd); }
  return digest.digest('hex');
}

export function readPackageManifest(root) {
  const filename = assertNoLinks(path.join(root, 'manifest.json'));
  requireValue(fs.statSync(filename).isFile() && fs.statSync(filename).size <= 2 * 1024 * 1024, 'Invalid or oversized package manifest.');
  const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
  requireValue(manifest.format === PACKAGE_MARKER, 'This directory is not an owned GameplayRelay portable package.');
  requireValue(manifest.package?.name === 'gameplay-relay' && SEMVER.test(manifest.package.version) && manifest.package.target === 'win-x64', 'Invalid package identity.');
  requireValue(Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= 1000, 'Invalid package file list.');
  return manifest;
}

export function inventory(root) {
  assertNoLinks(root); const files = []; const directories = [];
  function visit(directory, prefix) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name; const absolute = assertNoLinks(path.join(directory, entry.name));
      requireValue(!entry.isSymbolicLink(), `Package includes a link: ${relative}`);
      if (entry.isDirectory()) { directories.push(relative); visit(absolute, relative); }
      else { requireValue(entry.isFile(), `Unsupported package entry: ${relative}`); files.push(relative); }
    }
  }
  visit(root, ''); return { files, directories };
}

function packagePath(root, relative) {
  requireValue(typeof relative === 'string' && /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*$/.test(relative), `Invalid manifest path: ${String(relative)}`);
  requireValue(!relative.split('/').some(component => component === '..' || component.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(component)), `Unsafe manifest path: ${relative}`);
  const absolute = assertNoLinks(path.join(root, ...relative.split('/'))); const result = path.relative(root, absolute);
  requireValue(result && result !== '..' && !result.startsWith(`..${path.sep}`) && !path.isAbsolute(result), 'Manifest path leaves the package root.');
  return absolute;
}

/** File checks complete before the bundled runtime is executed. Checksums establish integrity, not publisher trust. */
export function verifyPackage(packageRoot, { executeRuntime = true } = {}) {
  const root = assertNoLinks(packageRoot); const manifest = readPackageManifest(root); const expected = new Map(); const casePaths = new Set(); const allowedDirectories = new Set();
  for (const entry of manifest.files) {
    requireValue(entry && typeof entry === 'object' && typeof entry.path === 'string', 'Invalid file manifest entry.');
    const absolute = packagePath(root, entry.path);
    requireValue(entry.path !== 'manifest.json' && !casePaths.has(entry.path.toLowerCase()), `Duplicate or self-referential manifest path: ${entry.path}`);
    casePaths.add(entry.path.toLowerCase());
    requireValue(Number.isSafeInteger(entry.size) && entry.size >= 0 && SHA256.test(entry.sha256), `Invalid size or digest for ${entry.path}`);
    const stat = fs.statSync(absolute); requireValue(stat.isFile() && stat.size === entry.size, `Missing file or size mismatch: ${entry.path}`);
    requireValue(sha256File(absolute) === entry.sha256, `SHA-256 mismatch: ${entry.path}`); expected.set(entry.path, entry);
    const parents = entry.path.split('/'); parents.pop(); while (parents.length) { allowedDirectories.add(parents.join('/')); parents.pop(); }
  }
  for (const required of ['runtime/node.exe', 'runtime/LICENSE', 'runtime/provenance.json', 'dist/cli.js', 'package.json', 'relay.ps1', 'relay.cmd', 'SKILL.md', 'references/cli.md', 'README.md', 'docs/contracts.md', 'docs/design.md', 'src/model.ts', 'scripts/verify-package.mjs', 'examples/synthetic-write.json', 'examples/synthetic-history.json']) requireValue(expected.has(required), `Required package file is missing: ${required}`);
  const found = inventory(root);
  requireValue(found.files.every(file => file === 'manifest.json' || expected.has(file)), 'Package contains unexpected files; keep Memory and personal data outside the installation directory.');
  requireValue(found.files.length === expected.size + 1, 'Package inventory differs from its manifest.');
  requireValue(found.directories.every(directory => allowedDirectories.has(directory)), 'Package contains unexpected directories.');
  const runtime = manifest.runtime;
  requireValue(runtime?.executable === 'runtime/node.exe' && runtime.license === 'runtime/LICENSE' && runtime.platform === 'win32' && runtime.arch === 'x64' && /^v\d+\.\d+\.\d+$/.test(runtime.version) && Number(runtime.version.slice(1).split('.')[0]) >= 24, 'Manifest runtime is not a supported Windows x64 Node.js runtime.');
  requireValue(runtime.sha256 === expected.get('runtime/node.exe').sha256 && runtime.license_sha256 === expected.get('runtime/LICENSE').sha256, 'Runtime metadata does not match its file digests.');
  requireValue(runtime.provenance === 'runtime/provenance.json', 'Runtime provenance reference is missing.');
  const provenance = JSON.parse(fs.readFileSync(packagePath(root, runtime.provenance), 'utf8'));
  requireValue(provenance.format === 'gameplay-relay-node-provenance/v1' && provenance.version === runtime.version && provenance.platform === runtime.platform && provenance.arch === runtime.arch && provenance.sha256 === runtime.sha256 && provenance.license?.sha256 === runtime.license_sha256, 'Runtime provenance does not match the executable and license.');
  const packageJSON = JSON.parse(fs.readFileSync(packagePath(root, 'package.json'), 'utf8'));
  requireValue(packageJSON.name === manifest.package.name && packageJSON.version === manifest.package.version && packageJSON.type === 'module' && packageJSON.engines?.node === '>=24.0.0' && !packageJSON.dependencies && !packageJSON.devDependencies && !packageJSON.scripts, 'Package metadata contains development dependencies or a mismatched identity.');
  if (executeRuntime) {
    const probe = JSON.parse(execFileSync(packagePath(root, runtime.executable), ['-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})'], { encoding: 'utf8', windowsHide: true, timeout: 30000 }));
    requireValue(probe.version === runtime.version && probe.platform === runtime.platform && probe.arch === runtime.arch, 'Bundled runtime execution does not match the manifest.');
  }
  return { verified: true, package: manifest.package, runtime: { version: runtime.version, platform: runtime.platform, arch: runtime.arch }, files: expected.size, total_bytes: [...expected.values()].reduce((total, entry) => total + entry.size, 0) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    requireValue(process.argv.length <= 3, 'Usage: runtime\\node.exe scripts\\verify-package.mjs [package-directory]');
    const localRoot = path.resolve(here, '..'); const defaultRoot = fs.existsSync(path.join(localRoot, 'manifest.json')) ? localRoot : path.join(localRoot, 'release', 'gameplay-relay');
    process.stdout.write(`${JSON.stringify(verifyPackage(process.argv[2] ?? defaultRoot), null, 2)}\n`);
  } catch (error) { process.stderr.write(`Package verification failed: ${error.message}\n`); process.exitCode = 1; }
}
