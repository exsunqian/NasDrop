import fs from 'node:fs';
import path from 'node:path';
import { compareSourceAndTarget } from './compare.mjs';
import {
  createBatch,
  addHistoryItem,
  finishBatch,
  getSettings,
  getLatestUndoableOrganizeBatch,
  markBatchUndone,
  db,
} from './db.mjs';

function uniqueTargetPath(destDir, fileName) {
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);
  let candidate = path.join(destDir, fileName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(destDir, `${stem}_${counter}${ext}`);
    counter++;
  }
  return candidate;
}

/**
 * 执行一键归档搬迁（同盘原子 rename，跨盘 fallback 为 copy+unlink）
 */
export function executeOrganize({ rootDir, items }) {
  const settings = getSettings();
  const conflictPolicy = settings.organizeConflict || 'skip';
  const startAll = Date.now();
  const totalBytes = items.reduce((sum, i) => sum + (i.fileSize || 0), 0);

  const batchId = createBatch({
    kind: 'organize',
    sourceRoot: rootDir,
    targetRoot: rootDir,
    totalCount: items.length,
    totalBytes,
  });

  let successCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  const results = [];

  for (const item of items) {
    const t0 = Date.now();
    const src = item.sourcePath;
    const destDir = item.targetDir;
    const fileName = item.fileName || path.basename(src);

    if (!destDir || !fs.existsSync(src)) {
      failedCount++;
      const errMsg = !destDir ? '未指定目标二级目录' : '源文件不存在';
      addHistoryItem({ batchId, sourcePath: src, targetPath: destDir || '', fileName, fileSize: item.fileSize || 0, status: 'failed', errorMsg: errMsg });
      results.push({ ...item, result: 'failed', errorMsg: errMsg });
      continue;
    }

    let destPath = path.join(destDir, fileName);
    if (fs.existsSync(destPath)) {
      const cmp = compareSourceAndTarget(src, destPath, item.fileSize);
      const effPolicy = item.conflictAction || conflictPolicy;
      if (effPolicy === 'skip') {
        skippedCount++;
        const reason = cmp.status === 'same_content'
          ? '目标目录已存在内容一致的同名文件'
          : cmp.status === 'diff_size'
            ? `目标目录已存在同名但大小不同的文件（目标 ${cmp.targetSize} B）`
            : '目标目录已存在同名但内容不同的文件';
        addHistoryItem({ batchId, sourcePath: src, targetPath: destPath, fileName, fileSize: item.fileSize || 0, status: 'skipped', errorMsg: reason });
        results.push({ ...item, result: 'skipped', targetPath: destPath, errorMsg: reason });
        continue;
      } else if (effPolicy === 'rename') {
        destPath = uniqueTargetPath(destDir, fileName);
      } else if (effPolicy === 'overwrite') {
        try { fs.unlinkSync(destPath); } catch {}
      }
    }

    try {
      fs.renameSync(src, destPath);
      successCount++;
      const dur = Date.now() - t0;
      addHistoryItem({ batchId, sourcePath: src, targetPath: destPath, fileName, fileSize: item.fileSize || 0, status: 'success', durationMs: dur });
      results.push({ ...item, result: 'success', targetPath: destPath });
    } catch (err) {
      if (err.code === 'EXDEV') {
        try {
          fs.copyFileSync(src, destPath);
          fs.unlinkSync(src);
          successCount++;
          addHistoryItem({ batchId, sourcePath: src, targetPath: destPath, fileName, fileSize: item.fileSize || 0, status: 'success', durationMs: Date.now() - t0 });
          results.push({ ...item, result: 'success', targetPath: destPath });
        } catch (err2) {
          failedCount++;
          addHistoryItem({ batchId, sourcePath: src, targetPath: destPath, fileName, fileSize: item.fileSize || 0, status: 'failed', errorMsg: err2.message });
          results.push({ ...item, result: 'failed', errorMsg: err2.message });
        }
      } else {
        failedCount++;
        addHistoryItem({ batchId, sourcePath: src, targetPath: destPath, fileName, fileSize: item.fileSize || 0, status: 'failed', errorMsg: err.message });
        results.push({ ...item, result: 'failed', errorMsg: err.message });
      }
    }
  }

  finishBatch(batchId, {
    successCount,
    failedCount,
    skippedCount,
    durationMs: Date.now() - startAll,
    status: 'completed',
  });

  return { batchId, successCount, failedCount, skippedCount, durationMs: Date.now() - startAll, results };
}

/**
 * 撤销指定（或最近一次）归档批次，将文件原路退回一级目录
 */
export function undoOrganizeBatch(batchId = null) {
  let batch;
  if (batchId) {
    batch = db.prepare(`SELECT * FROM history_batches WHERE id = ? AND kind = 'organize'`).get(batchId);
  } else {
    batch = getLatestUndoableOrganizeBatch();
  }
  if (!batch) {
    throw new Error('没有可撤销的归档记录');
  }
  if (batch.status === 'undone') {
    throw new Error('该批次已经撤销过');
  }

  const items = db.prepare(`SELECT * FROM history_items WHERE batch_id = ? AND status = 'success'`).all(batch.id);
  let restored = 0;
  let failed = 0;
  const errors = [];

  for (const item of items) {
    try {
      if (!fs.existsSync(item.target_path)) {
        failed++;
        errors.push(`找不到已归档文件: ${item.file_name}`);
        continue;
      }
      if (fs.existsSync(item.source_path)) {
        failed++;
        errors.push(`原位置已存在同名文件: ${item.file_name}`);
        continue;
      }
      fs.renameSync(item.target_path, item.source_path);
      restored++;
    } catch (err) {
      failed++;
      errors.push(`${item.file_name}: ${err.message}`);
    }
  }

  markBatchUndone(batch.id);
  return { batchId: batch.id, restored, failed, errors };
}
