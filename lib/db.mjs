import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sea from 'node:sea';

function isRunningInSea() {
  try {
    return typeof sea?.isSea === 'function' && sea.isSea();
  } catch {
    return false;
  }
}

function resolveDataDir() {
  if (process.env.NASDROP_DATA_DIR) {
    const customDir = path.resolve(process.env.NASDROP_DATA_DIR);
    fs.mkdirSync(customDir, { recursive: true });
    return customDir;
  }

  if (isRunningInSea()) {
    const portableDir = path.join(path.dirname(process.execPath), 'data');
    try {
      fs.mkdirSync(portableDir, { recursive: true });
      fs.accessSync(portableDir, fs.constants.W_OK);
      return portableDir;
    } catch {
      const fallbackDir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'NasDrop', 'data');
      fs.mkdirSync(fallbackDir, { recursive: true });
      return fallbackDir;
    }
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const localDir = path.join(__dirname, '..', 'data');
  fs.mkdirSync(localDir, { recursive: true });
  return localDir;
}

const dataDir = resolveDataDir();
export function getDataDir() {
  return dataDir;
}

const dbPath = path.join(dataDir, 'nasdrop.db');
export const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS recent_paths (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, -- 'source' | 'target' | 'organize'
    dir_path TEXT NOT NULL,
    used_at INTEGER NOT NULL,
    UNIQUE(kind, dir_path)
  );

  CREATE TABLE IF NOT EXISTS profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    source_dir TEXT NOT NULL,
    target_dir TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS nas_dir_index (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    root_path TEXT NOT NULL,
    dir_name TEXT NOT NULL,
    dir_name_lower TEXT NOT NULL,
    full_path TEXT NOT NULL,
    depth INTEGER NOT NULL,
    indexed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_nas_root_name ON nas_dir_index(root_path, dir_name_lower);

  CREATE TABLE IF NOT EXISTS dir_mappings (
    source_key TEXT NOT NULL,
    target_root TEXT NOT NULL,
    chosen_target_dir TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (source_key, target_root)
  );

  CREATE TABLE IF NOT EXISTS file_marks (
    fingerprint TEXT PRIMARY KEY,
    source_path TEXT NOT NULL,
    target_path TEXT,
    file_size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    status TEXT NOT NULL, -- 'copied' | 'skipped'
    source_type TEXT NOT NULL DEFAULT 'auto', -- 'auto' | 'manual'
    marked_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS history_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, -- 'copy' | 'organize'
    source_root TEXT NOT NULL,
    target_root TEXT,
    total_count INTEGER NOT NULL DEFAULT 0,
    success_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed', -- 'running' | 'completed' | 'cancelled' | 'undone'
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS history_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id INTEGER NOT NULL,
    source_path TEXT NOT NULL,
    target_path TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_size INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL, -- 'success' | 'failed' | 'skipped' | 'undone'
    error_msg TEXT,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (batch_id) REFERENCES history_batches(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_history_items_batch ON history_items(batch_id);
`);

const DEFAULT_SETTINGS = {
  videoExtensions: '.mp4,.mkv,.mov,.avi,.wmv,.ts,.flv,.m4v,.webm,.rmvb,.mpg,.mpeg',
  sidecarExtensions: '.srt,.ass,.ssa,.vtt,.sub,.nfo,.jpg,.png',
  copyConflict: 'skip_same_size', // 'skip_same_size' | 'overwrite' | 'rename'
  organizeConflict: 'skip', // 'skip' | 'rename'
  bufferSizeMb: '4',
  theme: 'light',
  maxScanDepth: '6',
};

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const res = { ...DEFAULT_SETTINGS };
  for (const r of rows) {
    res[r.key] = r.value;
  }
  return res;
}

export function saveSettings(patch) {
  const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(patch)) {
    if (k in DEFAULT_SETTINGS) {
      stmt.run(k, String(v));
    }
  }
  return getSettings();
}

export function touchRecentPath(kind, dirPath) {
  if (!dirPath) return;
  db.prepare(`
    INSERT INTO recent_paths (kind, dir_path, used_at)
    VALUES (?, ?, ?)
    ON CONFLICT(kind, dir_path) DO UPDATE SET used_at = excluded.used_at
  `).run(kind, dirPath, Date.now());
}

export function getRecentPaths() {
  const rows = db.prepare('SELECT kind, dir_path, used_at FROM recent_paths ORDER BY used_at DESC LIMIT 30').all();
  return {
    source: rows.filter(r => r.kind === 'source').map(r => r.dir_path),
    target: rows.filter(r => r.kind === 'target').map(r => r.dir_path),
    organize: rows.filter(r => r.kind === 'organize').map(r => r.dir_path),
  };
}

export function getProfiles() {
  return db.prepare('SELECT * FROM profiles ORDER BY created_at DESC').all();
}

export function saveProfile(name, sourceDir, targetDir) {
  db.prepare(`
    INSERT INTO profiles (name, source_dir, target_dir, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET source_dir = excluded.source_dir, target_dir = excluded.target_dir
  `).run(name, sourceDir, targetDir, Date.now());
  return getProfiles();
}

export function deleteProfile(id) {
  db.prepare('DELETE FROM profiles WHERE id = ?').run(id);
  return getProfiles();
}

export function replaceNasIndex(rootPath, entries) {
  const now = Date.now();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM nas_dir_index WHERE root_path = ?').run(rootPath);
    const ins = db.prepare(`
      INSERT INTO nas_dir_index (root_path, dir_name, dir_name_lower, full_path, depth, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const e of entries) {
      ins.run(rootPath, e.dirName, e.dirName.toLowerCase(), e.fullPath, e.depth, now);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { count: entries.length, indexedAt: now };
}

export function getNasIndex(rootPath) {
  const rows = db.prepare(`
    SELECT dir_name as dirName, dir_name_lower as dirNameLower, full_path as fullPath, depth, indexed_at as indexedAt
    FROM nas_dir_index WHERE root_path = ?
  `).all(rootPath);
  return rows;
}

export function saveDirMapping(sourceKey, targetRoot, chosenTargetDir) {
  db.prepare(`
    INSERT INTO dir_mappings (source_key, target_root, chosen_target_dir, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(source_key, target_root) DO UPDATE SET chosen_target_dir = excluded.chosen_target_dir, updated_at = excluded.updated_at
  `).run(sourceKey, targetRoot, chosenTargetDir, Date.now());
}

export function getDirMappings(targetRoot) {
  const rows = db.prepare('SELECT source_key, chosen_target_dir FROM dir_mappings WHERE target_root = ?').all(targetRoot);
  const map = new Map();
  for (const r of rows) map.set(r.source_key, r.chosen_target_dir);
  return map;
}

export function makeFingerprint(sourcePath, size, mtimeMs) {
  return `${path.basename(sourcePath).toLowerCase()}|${size}|${Math.floor(mtimeMs)}`;
}

export function getMarksMap() {
  const rows = db.prepare('SELECT * FROM file_marks').all();
  const byFp = new Map();
  const byPath = new Map();
  for (const r of rows) {
    byFp.set(r.fingerprint, r);
    byPath.set(r.source_path.toLowerCase(), r);
  }
  return { byFp, byPath };
}

export function setFileMark({ sourcePath, targetPath = null, fileSize = 0, mtimeMs = 0, status = 'copied', sourceType = 'auto' }) {
  const fp = makeFingerprint(sourcePath, fileSize, mtimeMs);
  if (status === 'clear') {
    db.prepare('DELETE FROM file_marks WHERE fingerprint = ? OR LOWER(source_path) = LOWER(?)').run(fp, sourcePath);
    return;
  }
  db.prepare(`
    INSERT INTO file_marks (fingerprint, source_path, target_path, file_size, mtime_ms, status, source_type, marked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(fingerprint) DO UPDATE SET
      source_path = excluded.source_path,
      target_path = COALESCE(excluded.target_path, file_marks.target_path),
      status = excluded.status,
      source_type = excluded.source_type,
      marked_at = excluded.marked_at
  `).run(fp, sourcePath, targetPath, fileSize, Math.floor(mtimeMs), status, sourceType, Date.now());
}

export function createBatch({ kind, sourceRoot, targetRoot = null, totalCount = 0, totalBytes = 0 }) {
  const info = db.prepare(`
    INSERT INTO history_batches (kind, source_root, target_root, total_count, total_bytes, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'running', ?)
  `).run(kind, sourceRoot, targetRoot, totalCount, totalBytes, Date.now());
  return Number(info.lastInsertRowid);
}

export function addHistoryItem({ batchId, sourcePath, targetPath, fileName, fileSize, status, errorMsg = null, durationMs = 0 }) {
  db.prepare(`
    INSERT INTO history_items (batch_id, source_path, target_path, file_name, file_size, status, error_msg, duration_ms, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(batchId, sourcePath, targetPath, fileName, fileSize, status, errorMsg, durationMs, Date.now());
}

export function finishBatch(batchId, { successCount, failedCount, skippedCount, durationMs, status = 'completed' }) {
  db.prepare(`
    UPDATE history_batches
    SET success_count = ?, failed_count = ?, skipped_count = ?, duration_ms = ?, status = ?
    WHERE id = ?
  `).run(successCount, failedCount, skippedCount, durationMs, status, batchId);
}

export function getHistoryBatches({ kind = 'all', search = '', limit = 50 } = {}) {
  let sql = 'SELECT * FROM history_batches WHERE 1=1';
  const params = [];
  if (kind !== 'all') {
    sql += ' AND kind = ?';
    params.push(kind);
  }
  if (search) {
    sql += ` AND (
      LOWER(source_root) LIKE LOWER(?) OR
      LOWER(COALESCE(target_root, '')) LIKE LOWER(?) OR
      id IN (SELECT batch_id FROM history_items WHERE LOWER(file_name) LIKE LOWER(?) OR LOWER(target_path) LIKE LOWER(?))
    )`;
    const q = `%${search}%`;
    params.push(q, q, q, q);
  }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);

  const batches = db.prepare(sql).all(...params);
  const itemStmt = db.prepare('SELECT * FROM history_items WHERE batch_id = ? ORDER BY id ASC');
  return batches.map(b => ({
    ...b,
    items: itemStmt.all(b.id),
  }));
}

export function getLatestUndoableOrganizeBatch() {
  return db.prepare(`
    SELECT * FROM history_batches
    WHERE kind = 'organize' AND status = 'completed' AND success_count > 0
    ORDER BY created_at DESC LIMIT 1
  `).get();
}

export function markBatchUndone(batchId) {
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE history_batches SET status = 'undone' WHERE id = ?`).run(batchId);
    db.prepare(`UPDATE history_items SET status = 'undone' WHERE batch_id = ? AND status = 'success'`).run(batchId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
