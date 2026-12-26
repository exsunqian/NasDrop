import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const buildDir = path.join(rootDir, 'build');
const distDir = path.join(rootDir, 'dist');

const MODULE_ORDER = [
  'lib/db.mjs',
  'lib/compare.mjs',
  'lib/win_dialog.mjs',
  'lib/scanner.mjs',
  'lib/organizer.mjs',
  'lib/copier.mjs',
  'server.mjs',
];

const PUBLIC_ASSETS = [
  'public/index.html',
  'public/styles.css',
  'public/app.js',
  'public/favicon.svg',
];

function resolveLocalId(fromRel, spec) {
  if (!spec.startsWith('.')) return spec;
  const fromDir = path.posix.dirname(fromRel);
  return path.posix.normalize(path.posix.join(fromDir, spec));
}

function transformEsmToCjs(relPath, source) {
  const exportedNames = [];
  let code = source;

  // Replace import.meta.url with runtime file URL fallback
  code = code.replace(/\bimport\.meta\.url\b/g, "require('node:url').pathToFileURL(process.execPath).href");

  // 1. Named imports: import { a, b as c } from 'spec';
  code = code.replace(
    /^import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]\s*;?/gm,
    (_, bindings, spec) => {
      const target = resolveLocalId(relPath, spec);
      const cleaned = bindings
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.replace(/\s+as\s+/, ': '))
        .join(', ');
      return `const { ${cleaned} } = require(${JSON.stringify(target)});`;
    }
  );

  // 2. Default imports: import foo from 'spec';
  code = code.replace(
    /^import\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]\s*;?/gm,
    (_, name, spec) => {
      const target = resolveLocalId(relPath, spec);
      return `const ${name} = require(${JSON.stringify(target)});`;
    }
  );

  // 3. Exported functions: export [async] function name(...)
  code = code.replace(
    /^export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
    (_, asyncKw, name) => {
      exportedNames.push(name);
      return `${asyncKw || ''}function ${name}`;
    }
  );

  // 4. Exported const/let/var: export const name = ...
  code = code.replace(
    /^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    (_, decl, name) => {
      exportedNames.push(name);
      return `${decl} ${name}`;
    }
  );

  if (exportedNames.length > 0) {
    const lines = exportedNames.map((n) => `exports.${n} = ${n};`).join('\n');
    code += `\n${lines}\n`;
  }

  return code;
}

function buildBundle() {
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  const chunks = [
    `'use strict';`,
    `const __moduleDefs = Object.create(null);`,
    `const __moduleCache = Object.create(null);`,
    `const __nativeRequire = require;`,
    `function __require(id) {`,
    `  if (id in __moduleCache) return __moduleCache[id].exports;`,
    `  if (id in __moduleDefs) {`,
    `    const mod = { exports: {} };`,
    `    __moduleCache[id] = mod;`,
    `    __moduleDefs[id](mod.exports, __require, mod);`,
    `    return mod.exports;`,
    `  }`,
    `  return __nativeRequire(id);`,
    `}`,
  ];

  for (const relPath of MODULE_ORDER) {
    const absPath = path.join(rootDir, relPath);
    const raw = fs.readFileSync(absPath, 'utf8');
    const cjs = transformEsmToCjs(relPath, raw);
    chunks.push(`__moduleDefs[${JSON.stringify(relPath)}] = function(exports, require, module) {\n${cjs}\n};`);
  }

  chunks.push(`__require('server.mjs');`);

  const bundlePath = path.join(buildDir, 'nasdrop.bundle.cjs');
  fs.writeFileSync(bundlePath, chunks.join('\n\n'), 'utf8');
  return bundlePath;
}

function main() {
  console.log('[1/3] Bundling NasDrop modules (zero external dependencies)...');
  const bundlePath = buildBundle();

  const assets = {};
  for (const rel of PUBLIC_ASSETS) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing static asset: ${rel}`);
    }
    assets[rel] = abs;
  }

  const outExe = path.join(distDir, 'NasDrop.exe');
  const seaConfigPath = path.join(buildDir, 'sea-config.json');
  const seaConfig = {
    main: bundlePath,
    mainFormat: 'commonjs',
    output: outExe,
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    assets,
  };
  fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2), 'utf8');

  console.log('[2/3] Building single executable via Node.js --build-sea...');
  execFileSync(process.execPath, ['--build-sea', seaConfigPath], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  if (!fs.existsSync(outExe)) {
    throw new Error(`Expected output not found: ${outExe}`);
  }
  const sizeMb = (fs.statSync(outExe).size / 1024 / 1024).toFixed(2);
  console.log(`[3/3] Build succeeded: ${outExe} (${sizeMb} MB)`);
}

main();
