import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'gameplay-relay-portable-'));
try {
  const product = join(root, '搬迁后 产品目录 空格');
  const cwd = join(root, 'powershell-5.1 独立场景', '开发 项目', 'Source 中文 子目录');
  const system = process.env.SystemRoot;
  const host = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['PATH', 'NODE_PATH', 'NODE_OPTIONS', 'GAMEPLAY_RELAY_HOME', 'GAMEPLAY_RELAY_NODE'].includes(key.toUpperCase())));
  env.PATH = [join(system, 'System32'), system, dirname(host)].join(';');
  env.GAMEPLAY_RELAY_NODE = join(root, 'missing-node.exe');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(product, 'dist'), { recursive: true });
  mkdirSync(join(product, 'runtime'), { recursive: true });
  cpSync(process.execPath, join(product, 'runtime', 'node.exe'));
  cpSync('relay.ps1', join(product, 'relay.ps1'));
  writeFileSync(join(product, 'dist', 'cli.js'), 'console.log(JSON.stringify({cwd:process.cwd(),argv:process.argv.slice(2)}))');
  const direct = spawnSync(process.execPath, [join(product, 'dist', 'cli.js')], { cwd, env, encoding: 'utf8', windowsHide: true });
  const shell = spawnSync(host, ['-NoProfile', '-NonInteractive', '-Command', '$p=[Console]::OutputEncoding; [Console]::OutputEncoding=[Text.Encoding]::UTF8; [pscustomobject]@{provider=$PWD.ProviderPath; process=[Environment]::CurrentDirectory} | ConvertTo-Json -Compress'], { cwd, env, encoding: 'utf8', windowsHide: true });
  const launcher = spawnSync(host, ['-NoProfile', '-NonInteractive', '-File', join(product, 'relay.ps1'), '--query', '..\\..\\输入 文件\\棋盘 查询.json'], { cwd, env, encoding: 'utf8', windowsHide: true });
  const describe = ({ status, stdout, stderr, error }) => ({ status, stdout: stdout?.trim(), stderr: stderr?.trim(), error: error?.message });
  console.log(JSON.stringify({ expected: cwd, realpath: realpathSync.native(cwd), direct: describe(direct), shell: describe(shell), launcher: describe(launcher) }));
  const actual = launcher.status === 0 ? JSON.parse(launcher.stdout).cwd : null;
  if (actual === null || resolve(actual) !== resolve(cwd)) process.exitCode = 1;
} finally { rmSync(root, { recursive: true, force: true }); }
