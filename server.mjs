import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import sea from 'node:sea';
import {
  getDataDir,
  getSettings,
  saveSettings,
  getRecentPaths,
  getProfiles,
  saveProfile,
  deleteProfile,
  saveDirMapping,
  setFileMark,
  getHistoryBatches,
  getLatestUndoableOrganizeBatch,
} from './lib/db.mjs';
import {
  indexTargetDirectory,
  scanSyncWorkspace,
  scanOrganizeDirectory,
} from './lib/scanner.mjs';
import { executeOrganize, undoOrganizeBatch } from './lib/organizer.mjs';
import {
  startBatchCopy,
  getCopyStatus,
  pauseCopy,
  resumeCopy,
  cancelCopy,
  copyEvents,
} from './lib/copier.mjs';
import { pickFolderDialog, openInExplorer } from './lib/win_dialog.mjs';

function isRunningInSea() {
  try {
    return typeof sea?.isSea === 'function' && sea.isSea();
  } catch {
    return false;
  }
}

const IS_SEA = isRunningInSea();
const __dirname = IS_SEA ? path.dirname(process.execPath) : path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
const PORT = Number(process.env.NASDROP_PORT) || 19527;
const SHOULD_OPEN_WINDOW =
  !process.argv.includes('--no-open') &&
  process.env.NASDROP_NO_OPEN !== '1' &&
  (IS_SEA || process.argv.includes('--open'));

function launchAppWindow(port) {
  const targetUrl = `http://127.0.0.1:${port}`;
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  const edgeExe = candidates.find((p) => fs.existsSync(p));
  if (edgeExe) {
    const profileDir = path.join(getDataDir(), 'edge-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const child = spawn(
      edgeExe,
      [`--app=${targetUrl}`, '--window-size=1280,820', `--user-data-dir=${profileDir}`],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();
    return;
  }
  const child = spawn('cmd.exe', ['/c', 'start', '', targetUrl], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

function getEmbeddedStaticAsset(relPath) {
  if (!IS_SEA) return null;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const tryKeys = [`public/${normalized}`, 'public/index.html'];
  for (const key of tryKeys) {
    try {
      const raw = sea.getRawAsset(key);
      if (raw) {
        return { key, buffer: Buffer.from(raw) };
      }
    } catch {
      // Asset not found, fall through
    }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

// SSE 客户端管理
const sseClients = new Set();
copyEvents.on('progress', (data) => {
  const payload = `event: progress\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
});
copyEvents.on('done', (data) => {
  const payload = `event: done\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
});

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = urlObj.pathname;

  try {
    // 1. SSE 实时事件流
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: progress\ndata: ${JSON.stringify(getCopyStatus())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // 2. 系统状态（真实内存占用、最近路径、配置、方案）
    if (req.method === 'GET' && pathname === '/api/status') {
      const memMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
      const latestUndo = getLatestUndoableOrganizeBatch();
      return sendJson(res, 200, {
        ok: true,
        memoryMb: memMb,
        settings: getSettings(),
        recentPaths: getRecentPaths(),
        profiles: getProfiles(),
        copyStatus: getCopyStatus(),
        canUndoOrganize: Boolean(latestUndo),
        latestUndoBatchId: latestUndo ? latestUndo.id : null,
      });
    }

    // 3. 系统文件夹选择与资源管理器打开
    if (req.method === 'POST' && pathname === '/api/dialog/folder') {
      const body = await readJsonBody(req);
      const result = await pickFolderDialog(body.title || '选择文件夹', body.initialDir || '');
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && pathname === '/api/open-explorer') {
      const body = await readJsonBody(req);
      openInExplorer(body.path);
      return sendJson(res, 200, { ok: true });
    }

    // 4. 归档整理 API
    if (req.method === 'POST' && pathname === '/api/organize/scan') {
      const body = await readJsonBody(req);
      const result = scanOrganizeDirectory(body);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && pathname === '/api/organize/execute') {
      const body = await readJsonBody(req);
      const result = executeOrganize(body);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && pathname === '/api/organize/undo') {
      const body = await readJsonBody(req);
      const result = undoOrganizeBatch(body.batchId || null);
      return sendJson(res, 200, { ok: true, ...result });
    }

    // 5. 同步工作台 API
    if (req.method === 'POST' && pathname === '/api/sync/scan') {
      const body = await readJsonBody(req);
      const result = scanSyncWorkspace(body);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && pathname === '/api/sync/reindex') {
      const body = await readJsonBody(req);
      const result = indexTargetDirectory(body.targetRoot);
      return sendJson(res, 200, { ok: true, count: result.count, indexedAt: result.indexedAt });
    }
    if (req.method === 'POST' && pathname === '/api/sync/mkdir') {
      const body = await readJsonBody(req);
      const { parentDir, dirName, targetRoot } = body;
      if (!parentDir || !dirName) throw new Error('缺少父目录或新目录名');
      if (/[\\/:*?"<>|]/.test(dirName) || dirName === '.' || dirName === '..') {
        throw new Error(`非法目录名: ${dirName}`);
      }
      const fullNew = path.join(parentDir, dirName);
      fs.mkdirSync(fullNew, { recursive: true });
      if (targetRoot) indexTargetDirectory(targetRoot);
      return sendJson(res, 200, { ok: true, createdPath: fullNew });
    }
    if (req.method === 'POST' && pathname === '/api/sync/remember-mapping') {
      const body = await readJsonBody(req);
      saveDirMapping(body.sourceKey, body.targetRoot, body.chosenTargetDir);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/api/sync/mark') {
      const body = await readJsonBody(req);
      const list = Array.isArray(body.items) ? body.items : [body];
      for (const item of list) {
        setFileMark({
          sourcePath: item.sourcePath,
          targetPath: item.targetPath || null,
          fileSize: item.fileSize || 0,
          mtimeMs: item.mtimeMs || 0,
          status: body.status || item.status || 'copied',
          sourceType: 'manual',
        });
      }
      return sendJson(res, 200, { ok: true });
    }

    // 6. 批量复制控制 API
    if (req.method === 'POST' && pathname === '/api/copy/start') {
      const body = await readJsonBody(req);
      const result = startBatchCopy(body);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && pathname === '/api/copy/pause') {
      return sendJson(res, 200, { ok: true, status: pauseCopy() });
    }
    if (req.method === 'POST' && pathname === '/api/copy/resume') {
      return sendJson(res, 200, { ok: true, status: resumeCopy() });
    }
    if (req.method === 'POST' && pathname === '/api/copy/cancel') {
      return sendJson(res, 200, { ok: true, status: cancelCopy() });
    }

    // 7. 历史记录 API
    if (req.method === 'GET' && pathname === '/api/history') {
      const kind = urlObj.searchParams.get('kind') || 'all';
      const search = urlObj.searchParams.get('search') || '';
      const batches = getHistoryBatches({ kind, search });
      return sendJson(res, 200, { ok: true, batches });
    }

    // 8. 配置与方案 API
    if (req.method === 'POST' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const updated = saveSettings(body);
      return sendJson(res, 200, { ok: true, settings: updated });
    }
    if (req.method === 'POST' && pathname === '/api/profiles') {
      const body = await readJsonBody(req);
      const profiles = saveProfile(body.name, body.sourceDir, body.targetDir);
      return sendJson(res, 200, { ok: true, profiles });
    }
    if (req.method === 'DELETE' && pathname.startsWith('/api/profiles/')) {
      const id = Number(pathname.split('/').pop());
      const profiles = deleteProfile(id);
      return sendJson(res, 200, { ok: true, profiles });
    }

    // 9. 静态前端资源
    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    if (IS_SEA) {
      const asset = getEmbeddedStaticAsset(safeRel);
      if (!asset) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      const ext = path.extname(asset.key).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      return res.end(asset.buffer);
    }

    let filePath = path.resolve(publicDir, safeRel);
    if (!filePath.startsWith(publicDir + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(publicDir, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message || '请求处理失败' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`NasDrop server already running on port ${PORT}`);
    if (SHOULD_OPEN_WINDOW) launchAppWindow(PORT);
    process.exit(0);
  }
  console.error(err);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`NasDrop server running at http://127.0.0.1:${PORT}`);
  if (IS_SEA) {
    console.log(`数据目录: ${getDataDir()}`);
    console.log('提示: 保持此窗口运行，关闭此窗口或按 Ctrl+C 将停止 NasDrop 本地服务。');
  }
  if (SHOULD_OPEN_WINDOW) {
    launchAppWindow(PORT);
  }
});
