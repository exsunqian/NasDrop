import fs from 'node:fs';
import path from 'node:path';
import { compareSourceAndTarget } from './compare.mjs';
import {
  getSettings,
  getNasIndex,
  replaceNasIndex,
  getDirMappings,
  getMarksMap,
  makeFingerprint,
  touchRecentPath,
} from './db.mjs';

function parseExtSet(str) {
  return new Set(
    (str || '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
      .map(s => (s.startsWith('.') ? s : `.${s}`))
  );
}

function normalizeName(name) {
  return (name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * 扫描 NAS / 目标根目录，提取所有子目录建立本地索引
 */
export function indexTargetDirectory(targetRoot, maxDepth = 5) {
  if (!targetRoot || !fs.existsSync(targetRoot)) {
    throw new Error(`目标目录不存在或无法访问: ${targetRoot}`);
  }
  const stat = fs.statSync(targetRoot);
  if (!stat.isDirectory()) {
    throw new Error(`目标路径不是文件夹: ${targetRoot}`);
  }

  const entries = [];
  function walk(currentDir, depth) {
    if (depth > maxDepth) return;
    let items;
    try {
      items = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (!item.isDirectory()) continue;
      if (item.name.startsWith('.') || item.name === '$RECYCLE.BIN' || item.name === 'System Volume Information' || item.name === '@eaDir') {
        continue;
      }
      const fullPath = path.join(currentDir, item.name);
      entries.push({ dirName: item.name, fullPath, depth });
      if (depth < maxDepth) {
        walk(fullPath, depth + 1);
      }
    }
  }

  walk(targetRoot, 1);
  const meta = replaceNasIndex(targetRoot, entries);
  touchRecentPath('target', targetRoot);
  return { rootPath: targetRoot, ...meta, entries };
}

/**
 * 扫描源目录并执行智能层级对齐匹配
 */
export function scanSyncWorkspace({
  sourceRoot,
  targetRoot,
  forceReindex = false,
  preferredSourceOffset = null,
  preferredTargetDepth = null,
  includeRootFiles = false,
}) {
  const settings = getSettings();
  const videoExts = parseExtSet(settings.videoExtensions);
  const maxDepth = Math.max(2, Math.min(10, Number(settings.maxScanDepth) || 6));

  if (!sourceRoot || !fs.existsSync(sourceRoot)) {
    throw new Error(`源目录不存在: ${sourceRoot}`);
  }
  if (!targetRoot || !fs.existsSync(targetRoot)) {
    throw new Error(`NAS 目标目录不存在: ${targetRoot}`);
  }
  const normSrc = path.resolve(sourceRoot).toLowerCase();
  const normTgt = path.resolve(targetRoot).toLowerCase();
  if (normSrc === normTgt) {
    throw new Error('源目录和 NAS 目标目录不能是同一个目录');
  }

  touchRecentPath('source', sourceRoot);
  touchRecentPath('target', targetRoot);

  // 1. 获取或重建 NAS 目标目录索引
  let targetDirs = forceReindex ? [] : getNasIndex(targetRoot);
  let indexedAt = targetDirs.length > 0 ? targetDirs[0].indexedAt : null;
  if (targetDirs.length === 0 || forceReindex) {
    const res = indexTargetDirectory(targetRoot, maxDepth);
    targetDirs = res.entries.map(e => ({
      dirName: e.dirName,
      dirNameLower: e.dirName.toLowerCase(),
      fullPath: e.fullPath,
      depth: e.depth,
      indexedAt: res.indexedAt,
    }));
    indexedAt = res.indexedAt;
  }

  // 把目标目录按 depth 分组，同时建立全局名称索引
  const targetByDepth = new Map(); // depth -> Map<normName, fullPath[]>
  const targetAllByName = new Map(); // normName -> { fullPath, depth, dirName }[]
  for (const d of targetDirs) {
    const norm = normalizeName(d.dirName);
    if (!targetByDepth.has(d.depth)) targetByDepth.set(d.depth, new Map());
    const dm = targetByDepth.get(d.depth);
    if (!dm.has(norm)) dm.set(norm, []);
    dm.get(norm).push(d.fullPath);

    if (!targetAllByName.has(norm)) targetAllByName.set(norm, []);
    targetAllByName.get(norm).push(d);
  }
  // 也把目标目录本身作为 depth=0 候选（防止用户直接选到了目标三级目录）
  const targetRootBase = path.basename(targetRoot);
  if (targetRootBase) {
    const norm = normalizeName(targetRootBase);
    targetByDepth.set(0, new Map([[norm, [targetRoot]]]));
    if (!targetAllByName.has(norm)) targetAllByName.set(norm, []);
    targetAllByName.get(norm).push({ dirName: targetRootBase, fullPath: targetRoot, depth: 0 });
  }

  // 2. 扫描源目录中的所有视频文件
  const videos = [];
  function scanVideos(dir, depth) {
    if (depth > maxDepth) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (item.name.startsWith('.') || item.name === '$RECYCLE.BIN') continue;
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        scanVideos(fullPath, depth + 1);
      } else if (item.isFile()) {
        const ext = path.extname(item.name).toLowerCase();
        if (!videoExts.has(ext)) continue;
        try {
          const st = fs.statSync(fullPath);
          const relDir = path.relative(sourceRoot, dir);
          const segments = relDir ? relDir.split(path.sep).filter(Boolean) : [];
          // ancestorsFromFile[0] = 视频的直接父目录名, [1] = 祖父目录名, ...
          const rootBase = path.basename(sourceRoot);
          const fullSegments = [rootBase, ...segments];
          const ancestorsFromFile = [...fullSegments].reverse(); // offset 0 = 直接父目录
          videos.push({
            sourcePath: fullPath,
            fileName: item.name,
            fileSize: st.size,
            mtimeMs: st.mtimeMs,
            relDir,
            segments,
            isRootLevel: segments.length === 0,
            level2Dir: segments.length > 0 ? segments[0] : '',
            fullSegments,
            ancestorsFromFile,
          });
        } catch {
          // skip inaccessible
        }
      }
    }
  }
  scanVideos(sourceRoot, 0);

  if (videos.length === 0) {
    return {
      sourceRoot,
      targetRoot,
      indexedAt,
      targetDirCount: targetDirs.length,
      alignment: {
        warning: '源目录下未扫描到任何视频文件，请确认是否选错了目录或检查规则配置中的视频扩展名。',
        sourceOffset: 0,
        targetDepth: null,
        matchedDirs: 0,
        totalSourceDirs: 0,
        sample: null,
      },
      items: [],
      stats: { total: 0, uncopied: 0, copied: 0, conflict: 0, unmatched: 0 },
    };
  }

  // 3. 自动层级对齐算法：优先使用二级目录（sourceRoot 的直接子目录）匹配，其次按 (sourceOffset, targetDepth) 命中率打分
  const subVideos = videos.filter(v => !v.isRootLevel);
  const scoringVideos = subVideos.length > 0 ? subVideos : videos;

  // 检查是否可以直接按二级目录（segments[0]）命中 NAS 目录
  let useLevel2Match = false;
  if ((preferredSourceOffset === null || preferredSourceOffset === undefined) && subVideos.length > 0) {
    const l2Names = new Set(subVideos.map(v => normalizeName(v.level2Dir)).filter(Boolean));
    let l2Hits = 0;
    for (const n of l2Names) {
      if (targetAllByName.has(n)) l2Hits++;
    }
    if (l2Hits > 0) {
      useLevel2Match = true;
    }
  }

  const maxOffset = Math.min(3, Math.max(...scoringVideos.map(v => v.ancestorsFromFile.length - 1)));
  const candidateScores = [];

  for (let offset = 0; offset <= maxOffset; offset++) {
    const uniqueSourceNames = new Set();
    for (const v of scoringVideos) {
      if (v.ancestorsFromFile[offset]) {
        uniqueSourceNames.add(normalizeName(v.ancestorsFromFile[offset]));
      }
    }
    if (uniqueSourceNames.size === 0) continue;

    // 针对所有深度 (null 表示不限目标深度全局查找) 以及各个特定目标深度打分
    const depths = [null, ...Array.from(targetByDepth.keys()).sort((a, b) => a - b)];
    for (const td of depths) {
      let hits = 0;
      for (const name of uniqueSourceNames) {
        if (td === null) {
          if (targetAllByName.has(name)) hits++;
        } else {
          if (targetByDepth.get(td)?.has(name)) hits++;
        }
      }
      const ratio = hits / uniqueSourceNames.size;
      // 偏好：高命中率 > 直接父目录(offset=0) > 指定具体深度(比全局更精确)
      const score = ratio * 100 + (offset === 0 ? 5 : 0) + (td !== null ? 2 : 0) + Math.min(hits, 50) * 0.1;
      candidateScores.push({
        sourceOffset: offset,
        targetDepth: td,
        hits,
        totalSourceDirs: uniqueSourceNames.size,
        ratio,
        score,
      });
    }
  }

  candidateScores.sort((a, b) => b.score - a.score);
  const autoBest = candidateScores[0] || { sourceOffset: 0, targetDepth: null, hits: 0, totalSourceDirs: 0, ratio: 0 };

  const activeOffset = preferredSourceOffset !== null && preferredSourceOffset !== undefined
    ? Number(preferredSourceOffset)
    : autoBest.sourceOffset;

  // 如果用户手动切换了 sourceOffset，则重新为该 offset 挑选最优 targetDepth
  let activeTargetDepth = preferredTargetDepth !== undefined ? preferredTargetDepth : autoBest.targetDepth;
  if (preferredSourceOffset !== null && preferredSourceOffset !== undefined && preferredTargetDepth === undefined) {
    const bestForOffset = candidateScores.find(c => c.sourceOffset === activeOffset);
    activeTargetDepth = bestForOffset ? bestForOffset.targetDepth : null;
  }

  // 4. 构建每个视频的匹配项与状态
  const savedMappings = getDirMappings(targetRoot);
  const { byFp, byPath } = getMarksMap();

  const matchedKeySet = new Set();
  const allKeySet = new Set();
  let sampleItem = null;

  const items = videos.map((v, idx) => {
    const matchKey = useLevel2Match && !v.isRootLevel
      ? v.level2Dir
      : (v.ancestorsFromFile[activeOffset] || v.ancestorsFromFile[0] || '');
    const normKey = normalizeName(matchKey);
    allKeySet.add(normKey);

    let candidates = [];
    if (activeTargetDepth !== null && targetByDepth.get(activeTargetDepth)?.has(normKey)) {
      candidates = targetByDepth.get(activeTargetDepth).get(normKey);
    } else if (targetAllByName.has(normKey)) {
      candidates = targetAllByName.get(normKey).map(x => x.fullPath);
    }
    // 去重
    candidates = [...new Set(candidates)];

    const fp = makeFingerprint(v.sourcePath, v.fileSize, v.mtimeMs);
    const mark = byFp.get(fp) || byPath.get(v.sourcePath.toLowerCase()) || null;

    let matchStatus = 'unmatched'; // 'matched' | 'conflict' | 'unmatched'
    let targetDir = '';
    if (candidates.length === 1) {
      matchStatus = 'matched';
      targetDir = candidates[0];
      matchedKeySet.add(normKey);
    } else if (candidates.length > 1) {
      const remembered = savedMappings.get(normKey);
      if (remembered && candidates.includes(remembered)) {
        matchStatus = 'matched';
        targetDir = remembered;
        matchedKeySet.add(normKey);
      } else {
        matchStatus = 'conflict';
        matchedKeySet.add(normKey);
      }
    }

    const targetFilePath = targetDir ? path.join(targetDir, v.fileName) : '';
    const fileCheck = targetFilePath
      ? compareSourceAndTarget(v.sourcePath, targetFilePath, v.fileSize)
      : { exists: false, status: 'none', targetSize: null };

    const copyStatus = mark ? mark.status : 'uncopied'; // 'uncopied' | 'copied' | 'skipped'
    let displayStatus;
    if (copyStatus === 'copied') {
      displayStatus = 'copied';
    } else if (copyStatus === 'skipped') {
      displayStatus = 'skipped';
    } else if (matchStatus === 'matched') {
      if (fileCheck.status === 'same_content') displayStatus = 'same_content';
      else if (fileCheck.status === 'diff_size') displayStatus = 'diff_size';
      else if (fileCheck.status === 'diff_content') displayStatus = 'diff_content';
      else displayStatus = 'uncopied';
    } else {
      displayStatus = matchStatus;
    }

    const itemObj = {
      id: `v_${idx}`,
      sourcePath: v.sourcePath,
      fileName: v.fileName,
      fileSize: v.fileSize,
      mtimeMs: v.mtimeMs,
      relDir: v.relDir,
      isRootLevel: v.isRootLevel,
      level2Dir: v.level2Dir,
      fullSegments: v.fullSegments,
      matchKey,
      normKey,
      matchStatus,
      copyStatus,
      displayStatus,
      fileCheck,
      conflictAction: '',
      markSource: mark ? mark.source_type : null,
      targetDir,
      targetFilePath,
      candidates,
      checked: displayStatus === 'uncopied' && (!v.isRootLevel || Boolean(includeRootFiles)),
    };

    if (!sampleItem && matchStatus === 'matched') {
      sampleItem = itemObj;
    }
    return itemObj;
  });

  if (!sampleItem && items.length > 0) sampleItem = items[0];

  // 构建可视化路径样本条
  let sample = null;
  if (sampleItem) {
    const srcParts = sampleItem.fullSegments;
    const activeSrcIdx = Math.max(0, srcParts.length - 1 - activeOffset);

    let tgtParts = [];
    let activeTgtIdx = -1;
    if (sampleItem.targetDir) {
      const relTgt = path.relative(targetRoot, sampleItem.targetDir);
      const tgtSegs = relTgt ? relTgt.split(path.sep).filter(Boolean) : [];
      tgtParts = [path.basename(targetRoot) || targetRoot, ...tgtSegs];
      activeTgtIdx = tgtParts.length - 1;
    }

    sample = {
      sourcePrefix: path.dirname(sourceRoot),
      sourceParts: srcParts,
      activeSourceIndex: activeSrcIdx,
      fileName: sampleItem.fileName,
      targetPrefix: path.dirname(targetRoot),
      targetParts: tgtParts,
      activeTargetIndex: activeTgtIdx,
      matchKey: sampleItem.matchKey,
    };
  }

  let warning = null;
  if (matchedKeySet.size === 0) {
    warning = '未在 NAS 目标目录中找到任何与源目录同名的文件夹，请检查是否选错了目录，或点击样本路径切换匹配层级。';
  }

  const stats = {
    total: items.length,
    rootFiles: items.filter(i => i.isRootLevel).length,
    uncopied: items.filter(i => i.displayStatus === 'uncopied').length,
    copied: items.filter(i => i.displayStatus === 'copied').length,
    sameContent: items.filter(i => i.displayStatus === 'same_content').length,
    fileConflict: items.filter(i => i.displayStatus === 'diff_size' || i.displayStatus === 'diff_content').length,
    skipped: items.filter(i => i.displayStatus === 'skipped').length,
    conflict: items.filter(i => i.displayStatus === 'conflict').length,
    unmatched: items.filter(i => i.displayStatus === 'unmatched').length,
  };

  return {
    sourceRoot,
    targetRoot,
    indexedAt,
    targetDirCount: targetDirs.length,
    alignment: {
      warning,
      sourceOffset: activeOffset,
      targetDepth: activeTargetDepth,
      matchedDirs: matchedKeySet.size,
      totalSourceDirs: allKeySet.size,
      sample,
    },
    items,
    stats,
  };
}

/**
 * 扫描一级目录下的散落文件与同级二级目录，生成「归档整理」匹配预览
 */
export function scanOrganizeDirectory({ rootDir, mode = 'contains', onlyVideo = true, includeSidecars = false }) {
  const settings = getSettings();
  const videoExts = parseExtSet(settings.videoExtensions);
  const sidecarExts = parseExtSet(settings.sidecarExtensions);

  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new Error(`整理目录不存在: ${rootDir}`);
  }
  touchRecentPath('organize', rootDir);

  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const subDirs = [];
  const files = [];

  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === '$RECYCLE.BIN') continue;
    const fullPath = path.join(rootDir, e.name);
    if (e.isDirectory()) {
      subDirs.push({
        name: e.name,
        norm: normalizeName(e.name),
        fullPath,
      });
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase();
      const isVideo = videoExts.has(ext);
      const isSidecar = sidecarExts.has(ext);
      if (onlyVideo && !isVideo && !(includeSidecars && isSidecar)) {
        continue;
      }
      try {
        const st = fs.statSync(fullPath);
        files.push({
          name: e.name,
          stem: path.basename(e.name, ext),
          ext,
          fullPath,
          size: st.size,
          isVideo,
          isSidecar,
        });
      } catch {
        // skip
      }
    }
  }

  // 按目录名长度降序，用于「最长优先原则」
  const sortedDirs = [...subDirs].sort((a, b) => b.name.length - a.name.length);

  const items = files.map((f, idx) => {
    const stemLower = f.stem.toLowerCase();
    const hits = [];

    for (const d of sortedDirs) {
      const dLower = d.name.toLowerCase();
      if (!dLower) continue;
      const isMatch = mode === 'prefix'
        ? stemLower.startsWith(dLower)
        : stemLower.includes(dLower);
      if (isMatch) {
        hits.push(d);
      }
    }

    // 过滤被更长命中目录名包含的子串目录（例如命中「系列10」时自动剔除「系列1」）
    const effectiveHits = [];
    for (const h of hits) {
      const coveredByLonger = effectiveHits.some(
        longer => longer.name.toLowerCase().includes(h.name.toLowerCase())
      );
      if (!coveredByLonger) {
        effectiveHits.push(h);
      }
    }

    let status = 'unmatched'; // 'matched' | 'longest_match' | 'conflict' | 'unmatched'
    let targetDir = '';
    let targetDirName = '';
    let matchedKeyword = '';

    if (effectiveHits.length === 1) {
      targetDir = effectiveHits[0].fullPath;
      targetDirName = effectiveHits[0].name;
      matchedKeyword = effectiveHits[0].name;
      status = hits.length > 1 ? 'longest_match' : 'matched';
    } else if (effectiveHits.length > 1) {
      status = 'conflict';
    }

    // 计算高亮片段区间
    let highlightStart = -1;
    let highlightLen = 0;
    if (matchedKeyword) {
      highlightStart = f.name.toLowerCase().indexOf(matchedKeyword.toLowerCase());
      highlightLen = matchedKeyword.length;
    }

    const fileCheck = targetDir
      ? compareSourceAndTarget(f.fullPath, path.join(targetDir, f.name), f.size)
      : { exists: false, status: 'none', targetSize: null };

    return {
      id: `org_${idx}`,
      fileName: f.name,
      sourcePath: f.fullPath,
      fileSize: f.size,
      isVideo: f.isVideo,
      status,
      fileCheck,
      conflictAction: '',
      targetDir,
      targetDirName,
      matchedKeyword,
      highlightStart,
      highlightLen,
      candidates: effectiveHits.map(h => ({ name: h.name, fullPath: h.fullPath })),
      checked: (status === 'matched' || status === 'longest_match') && !fileCheck.exists,
    };
  });

  const stats = {
    totalFiles: items.length,
    subDirCount: subDirs.length,
    matched: items.filter(i => (i.status === 'matched' || i.status === 'longest_match') && !i.fileCheck.exists).length,
    sameContent: items.filter(i => i.fileCheck.status === 'same_content').length,
    fileConflict: items.filter(i => i.fileCheck.status === 'diff_size' || i.fileCheck.status === 'diff_content').length,
    conflict: items.filter(i => i.status === 'conflict').length,
    unmatched: items.filter(i => i.status === 'unmatched').length,
  };

  return {
    rootDir,
    mode,
    onlyVideo,
    subDirs: subDirs.map(d => ({ name: d.name, fullPath: d.fullPath })),
    items,
    stats,
  };
}
