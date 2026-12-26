import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const versionTag = `v${pkg.version.split('.').slice(0, 2).join('.')}`;

const distDir = path.join(rootDir, 'dist');
const stageName = `NasDrop-${versionTag}-portable`;
const stageDir = path.join(distDir, stageName);
const zipPath = path.join(distDir, `${stageName}.zip`);
const launcherSrc = path.join(rootDir, 'scripts', 'launcher.cs');

const INCLUDE_FILES = [
  'server.mjs',
  'package.json',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
];

const INCLUDE_DIRS = ['lib', 'public'];

function findCscExe() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Windows .NET Framework csc.exe not found.');
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function main() {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(zipPath, { force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const csc = findCscExe();
  const outExe = path.join(stageDir, 'NasDrop.exe');
  console.log('[1/3] Compiling lightweight native NasDrop.exe launcher...');
  execFileSync(
    csc,
    [
      '/nologo',
      '/optimize+',
      '/target:winexe',
      '/utf8output',
      '/r:System.Windows.Forms.dll',
      `/out:${outExe}`,
      launcherSrc,
    ],
    { cwd: rootDir, stdio: 'inherit' }
  );

  console.log('[2/3] Staging portable runtime files...');
  for (const file of INCLUDE_FILES) {
    fs.copyFileSync(path.join(rootDir, file), path.join(stageDir, file));
  }
  for (const dir of INCLUDE_DIRS) {
    copyDirRecursive(path.join(rootDir, dir), path.join(stageDir, dir));
  }

  console.log('[3/3] Creating portable zip archive...');
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${zipPath}' -Force`,
    ],
    { cwd: rootDir, stdio: 'inherit' }
  );

  const exeKb = (fs.statSync(outExe).size / 1024).toFixed(1);
  const zipKb = (fs.statSync(zipPath).size / 1024).toFixed(1);
  console.log(`Build succeeded:`);
  console.log(`  Launcher: ${outExe} (${exeKb} KB)`);
  console.log(`  Archive:  ${zipPath} (${zipKb} KB)`);
}

main();
