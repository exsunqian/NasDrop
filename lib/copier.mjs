import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { compareSourceAndTarget } from './compare.mjs';
import {
  createBatch,
  addHistoryItem,
  finishBatch,
  setFileMark,
  getSettings,
} from './db.mjs';

export const copyEvents = new EventEmitter();

let activeJob = null;

export function getCopyStatus() {
  if (!activeJob) {
    return { running: false, paused: false };
  }
  return {
    running: activeJob.running,
    paused: activeJob.paused,
    mode: activeJob.mode || 'copy',
    batchId: activeJob.batchId,
    totalFiles: activeJob.totalFiles,
    completedFiles: activeJob.completedFiles,
    successCount: activeJob.successCount,
    failedCount: activeJob.failedCount,
    skippedCount: activeJob.skippedCount,
    totalBytes: activeJob.totalBytes,
    copiedBytes: activeJob.copiedBytes,
    currentFile: activeJob.currentFile,
    currentFileProgress: activeJob.currentFileProgress,
    speedBps: activeJob.speedBps,
  };
}

function emitProgress() {
  copyEvents.emit('progress', getCopyStatus());
}

export function pauseCopy() {
  if (activeJob && activeJob.running) {
    activeJob.paused = true;
    emitProgress();
  }
  return getCopyStatus();
}

export function resumeCopy() {
  if (activeJob && activeJob.running) {
    activeJob.paused = false;
    if (activeJob.resumeResolver) {
      activeJob.resumeResolver();
      activeJob.resumeResolver = null;
    }
    emitProgress();
  }
  return getCopyStatus();
}

export function cancelCopy() {
  if (activeJob && activeJob.running) {
    activeJob.cancelled = true;
    activeJob.paused = false;
    if (activeJob.resumeResolver) {
      activeJob.resumeResolver();
      activeJob.resumeResolver = null;
    }
    if (activeJob.currentStreams) {
      try { activeJob.currentStreams.rs.destroy(); } catch {}
      try { activeJob.currentStreams.ws.destroy(); } catch {}
    }
    emitProgress();
  }
  return getCopyStatus();
}

async function waitIfPaused(job) {
  while (job.paused && !job.cancelled) {
    await new Promise(resolve => {
      job.resumeResolver = resolve;
    });
  }
}

function uniqueCopyTarget(destDir, fileName) {
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);
  let candidate = path.join(destDir, fileName);
  let i = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(destDir, `${stem}_${i}${ext}`);
    i++;
  }
  return candidate;
}

/**
 * 流式复制单文件（固定 4MB 缓冲 + .part 临时文件原子重命名）
 */
function streamCopyFile(src, destFinal, fileSize, bufferBytes, job, onChunk) {
  return new Promise((resolve, reject) => {
    const partPath = `${destFinal}.nasdrop.part`;
    const rs = fs.createReadStream(src, { highWaterMark: bufferBytes });
    const ws = fs.createWriteStream(partPath, { highWaterMark: bufferBytes });
    job.currentStreams = { rs, ws };

    let fileCopied = 0;
    let settled = false;
    let backpressured = false;

    const maybeResume = () => {
      if (!settled && !job.cancelled && !job.paused && !backpressured) {
        rs.resume();
      }
    };

    const cleanupPart = () => {
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      job.currentStreams = null;
      rs.destroy();
      ws.destroy();
      cleanupPart();
      reject(err);
    };

    rs.on('error', fail);
    ws.on('error', fail);

    rs.on('data', (chunk) => {
      if (job.cancelled) {
        fail(new Error('用户已取消任务'));
        return;
      }
      fileCopied += chunk.length;
      onChunk(chunk.length, fileCopied);

      if (!ws.write(chunk)) {
        backpressured = true;
        rs.pause();
        ws.once('drain', () => {
          backpressured = false;
          maybeResume();
        });
      }

      if (job.paused) {
        rs.pause();
        waitIfPaused(job).then(() => maybeResume());
      }
    });

    rs.on('end', () => {
      if (!settled) ws.end();
    });

    ws.on('finish', () => {
      if (settled) return;
      settled = true;
      job.currentStreams = null;
      if (job.cancelled) {
        cleanupPart();
        return reject(new Error('用户已取消任务'));
      }
      try {
        if (fs.existsSync(destFinal)) {
          fs.unlinkSync(destFinal);
        }
        fs.renameSync(partPath, destFinal);
        // 保留源文件修改时间
        try {
          const st = fs.statSync(src);
          fs.utimesSync(destFinal, st.atime, st.mtime);
        } catch {}
        resolve();
      } catch (err) {
        cleanupPart();
        reject(err);
      }
    });
  });
}

export function startBatchCopy({ sourceRoot, targetRoot, items, conflictPolicyOverride = null, mode = 'copy' }) {
  if (activeJob && activeJob.running) {
    throw new Error('当前已有传输任务正在运行');
  }
  const opMode = mode === 'cut' ? 'cut' : 'copy';
  const settings = getSettings();
  const conflictPolicy = conflictPolicyOverride || settings.copyConflict || 'skip_same_size';
  const bufferMb = Math.max(1, Math.min(16, Number(settings.bufferSizeMb) || 4));
  const bufferBytes = bufferMb * 1024 * 1024;

  const totalBytes = items.reduce((s, i) => s + (i.fileSize || 0), 0);
  const batchId = createBatch({
    kind: opMode,
    sourceRoot,
    targetRoot,
    totalCount: items.length,
    totalBytes,
  });

  const job = {
    running: true,
    paused: false,
    cancelled: false,
    mode: opMode,
    batchId,
    totalFiles: items.length,
    completedFiles: 0,
    successCount: 0,
    failedCount: 0,
    skippedCount: 0,
    totalBytes,
    copiedBytes: 0,
    currentFile: '',
    currentFileProgress: 0,
    speedBps: 0,
    currentStreams: null,
    resumeResolver: null,
  };
  activeJob = job;
  emitProgress();

  // 后台异步执行，避免阻塞 HTTP 响应
  (async () => {
    const batchStart = Date.now();
    let speedWindowBytes = 0;
    let speedWindowTime = Date.now();

    for (const item of items) {
      if (job.cancelled) break;
      await waitIfPaused(job);
      if (job.cancelled) break;

      const fileStart = Date.now();
      const src = item.sourcePath;
      const destDir = item.targetDir;
      const fileName = item.fileName || path.basename(src);
      job.currentFile = fileName;
      job.currentFileProgress = 0;
      emitProgress();

      if (!destDir || !fs.existsSync(src)) {
        job.failedCount++;
        job.completedFiles++;
        addHistoryItem({
          batchId,
          sourcePath: src,
          targetPath: destDir || '',
          fileName,
          fileSize: item.fileSize || 0,
          status: 'failed',
          errorMsg: !destDir ? '目标目录未指定' : '源文件不存在',
        });
        emitProgress();
        continue;
      }

      if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true });
      }

      let destFinal = path.join(destDir, fileName);
      if (fs.existsSync(destFinal)) {
        const cmp = compareSourceAndTarget(src, destFinal, item.fileSize);
        const effPolicy = item.conflictAction || conflictPolicy;

        if (effPolicy === 'skip' || (effPolicy === 'skip_same_size' && cmp.status === 'same_content')) {
          job.skippedCount++;
          job.completedFiles++;
          job.copiedBytes += item.fileSize || 0;
          if (cmp.status === 'same_content') {
            setFileMark({
              sourcePath: src,
              targetPath: destFinal,
              fileSize: item.fileSize || 0,
              mtimeMs: item.mtimeMs || Date.now(),
              status: 'copied',
              sourceType: 'auto',
            });
          }
          addHistoryItem({
            batchId,
            sourcePath: src,
            targetPath: destFinal,
            fileName,
            fileSize: item.fileSize || 0,
            status: 'skipped',
            errorMsg: cmp.status === 'same_content'
              ? 'NAS 已存在同名且内容一致文件，已跳过并打标'
              : '已按策略跳过目标同名文件',
          });
          emitProgress();
          continue;
        } else if (effPolicy === 'skip_same_size' && (cmp.status === 'diff_size' || cmp.status === 'diff_content')) {
          job.skippedCount++;
          job.completedFiles++;
          job.copiedBytes += item.fileSize || 0;
          addHistoryItem({
            batchId,
            sourcePath: src,
            targetPath: destFinal,
            fileName,
            fileSize: item.fileSize || 0,
            status: 'skipped',
            errorMsg: cmp.status === 'diff_size'
              ? `NAS 已存在同名但大小不同文件（目标 ${cmp.targetSize} B），已保护跳过`
              : 'NAS 已存在同名但内容不同文件，已保护跳过',
          });
          emitProgress();
          continue;
        } else if (effPolicy === 'rename') {
          destFinal = uniqueCopyTarget(destDir, fileName);
        }
      }

      try {
        await streamCopyFile(src, destFinal, item.fileSize || 0, bufferBytes, job, (chunkLen, fileCopied) => {
          job.copiedBytes += chunkLen;
          speedWindowBytes += chunkLen;
          job.currentFileProgress = item.fileSize > 0 ? Math.min(100, Math.round((fileCopied / item.fileSize) * 100)) : 100;

          const now = Date.now();
          const dt = now - speedWindowTime;
          if (dt >= 400) {
            job.speedBps = Math.round((speedWindowBytes / dt) * 1000);
            speedWindowBytes = 0;
            speedWindowTime = now;
            emitProgress();
          }
        });

        let cutWarning = null;
        if (opMode === 'cut') {
          const srcStat = fs.statSync(src);
          const dstStat = fs.existsSync(destFinal) ? fs.statSync(destFinal) : null;
          if (!dstStat || dstStat.size !== srcStat.size) {
            throw new Error('目标文件校验不一致，已中止删除源文件以保护数据');
          }
          try {
            // 仅删除源文件本身，绝不删除原目录
            fs.unlinkSync(src);
          } catch (unlinkErr) {
            cutWarning = `已写入 NAS，但删除源文件失败: ${unlinkErr.message}`;
          }
        }

        job.successCount++;
        job.completedFiles++;
        job.currentFileProgress = 100;
        setFileMark({
          sourcePath: src,
          targetPath: destFinal,
          fileSize: item.fileSize || 0,
          mtimeMs: item.mtimeMs || Date.now(),
          status: 'copied',
          sourceType: 'auto',
        });
        addHistoryItem({
          batchId,
          sourcePath: src,
          targetPath: destFinal,
          fileName,
          fileSize: item.fileSize || 0,
          status: 'success',
          errorMsg: cutWarning,
          durationMs: Date.now() - fileStart,
        });
        emitProgress();
      } catch (err) {
        job.failedCount++;
        job.completedFiles++;
        addHistoryItem({
          batchId,
          sourcePath: src,
          targetPath: destFinal,
          fileName,
          fileSize: item.fileSize || 0,
          status: 'failed',
          errorMsg: err.message,
          durationMs: Date.now() - fileStart,
        });
        emitProgress();
      }
    }

    finishBatch(batchId, {
      successCount: job.successCount,
      failedCount: job.failedCount,
      skippedCount: job.skippedCount,
      durationMs: Date.now() - batchStart,
      status: job.cancelled ? 'cancelled' : 'completed',
    });

    job.running = false;
    job.speedBps = 0;
    emitProgress();
    copyEvents.emit('done', {
      batchId,
      mode: opMode,
      successCount: job.successCount,
      failedCount: job.failedCount,
      skippedCount: job.skippedCount,
      cancelled: job.cancelled,
    });
  })();

  return { batchId, totalFiles: items.length, totalBytes };
}
