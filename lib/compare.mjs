import crypto from 'node:crypto';
import fs from 'node:fs';

const SAMPLE_CHUNK = 64 * 1024; // 64 KB per sample (head / mid / tail)

/**
 * 极速分段采样 SHA-256：
 * - <= 192KB：全量计算 SHA-256
 * - > 192KB：读取文件头、中、尾各 64KB + 文件字节长度计算 SHA-256（大视频也能毫秒级完成）
 */
export function quickSampleHash(filePath, knownSize = null) {
  const size = knownSize !== null && knownSize !== undefined
    ? knownSize
    : fs.statSync(filePath).size;

  const hash = crypto.createHash('sha256');
  hash.update(String(size));
  hash.update(':');

  const fd = fs.openSync(filePath, 'r');
  try {
    if (size <= SAMPLE_CHUNK * 3) {
      const buf = Buffer.allocUnsafe(size);
      if (size > 0) {
        let offset = 0;
        while (offset < size) {
          const n = fs.readSync(fd, buf, offset, size - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        hash.update(buf.subarray(0, offset));
      }
    } else {
      const buf = Buffer.allocUnsafe(SAMPLE_CHUNK);
      const positions = [
        0,
        Math.floor((size - SAMPLE_CHUNK) / 2),
        size - SAMPLE_CHUNK,
      ];
      for (const pos of positions) {
        const n = fs.readSync(fd, buf, 0, SAMPLE_CHUNK, pos);
        if (n > 0) hash.update(buf.subarray(0, n));
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * 比对源文件与目标同名文件：
 * - none: 目标路径不存在同名文件
 * - diff_size: 同名但文件大小不同
 * - same_content: 同名、同大小且采样哈希一致
 * - diff_content: 同名、同大小但采样哈希不同
 */
export function compareSourceAndTarget(sourcePath, targetPath, sourceSize = null) {
  if (!sourcePath || !targetPath) {
    return { exists: false, status: 'none', targetSize: null };
  }
  let targetStat;
  try {
    targetStat = fs.statSync(targetPath);
  } catch {
    return { exists: false, status: 'none', targetSize: null };
  }
  if (!targetStat.isFile()) {
    return { exists: false, status: 'none', targetSize: null };
  }

  let srcSize = sourceSize;
  if (srcSize === null || srcSize === undefined) {
    try {
      srcSize = fs.statSync(sourcePath).size;
    } catch {
      return { exists: true, status: 'diff_size', targetSize: targetStat.size };
    }
  }

  if (srcSize !== targetStat.size) {
    return { exists: true, status: 'diff_size', targetSize: targetStat.size };
  }

  try {
    const h1 = quickSampleHash(sourcePath, srcSize);
    const h2 = quickSampleHash(targetPath, targetStat.size);
    return {
      exists: true,
      status: h1 === h2 ? 'same_content' : 'diff_content',
      targetSize: targetStat.size,
    };
  } catch {
    return { exists: true, status: 'diff_content', targetSize: targetStat.size };
  }
}
