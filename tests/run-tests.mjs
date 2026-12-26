import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  saveSettings,
  getSettings,
  saveDirMapping,
  setFileMark,
  getHistoryBatches,
} from '../lib/db.mjs';
import {
  scanOrganizeDirectory,
  scanSyncWorkspace,
  indexTargetDirectory,
} from '../lib/scanner.mjs';
import { executeOrganize, undoOrganizeBatch } from '../lib/organizer.mjs';
import { startBatchCopy, copyEvents, cancelCopy } from '../lib/copier.mjs';
import { compareSourceAndTarget } from '../lib/compare.mjs';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nasdrop-test-'));
let passed = 0;
let failed = 0;

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function runCase(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}\n         ${err.stack || err.message}`);
  }
}

function waitCopyDone() {
  return new Promise((resolve) => copyEvents.once('done', resolve));
}

console.log(`=== NasDrop 自动化案例测试 (临时目录: ${testRoot}) ===\n`);

const origSettings = getSettings();

try {
  // ---------- 模块 1：归档整理 ----------
  await runCase('C01 归档整理：智能包含 + 大小写不敏感 + 最长目录名优先', () => {
    const dir = path.join(testRoot, 'org_basic');
    fs.mkdirSync(path.join(dir, '系列1'), { recursive: true });
    fs.mkdirSync(path.join(dir, '系列10'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'ProjectA'), { recursive: true });
    fs.writeFileSync(path.join(dir, '系列10_终版.mp4'), 'v1');
    fs.writeFileSync(path.join(dir, '2026_projecta_cut.mov'), 'v2');
    fs.writeFileSync(path.join(dir, '随机杂项.mp4'), 'v3');
    fs.writeFileSync(path.join(dir, '说明文档.txt'), 'txt');

    const res = scanOrganizeDirectory({ rootDir: dir, mode: 'contains', onlyVideo: true });
    assert.equal(res.stats.totalFiles, 3, '应过滤掉 txt 非视频文件');
    const s10 = res.items.find(i => i.fileName === '系列10_终版.mp4');
    assert.equal(s10.status, 'longest_match');
    assert.equal(s10.targetDirName, '系列10', '应优先匹配更长的 系列10 而非 系列1');

    const pa = res.items.find(i => i.fileName === '2026_projecta_cut.mov');
    assert.equal(pa.status, 'matched');
    assert.equal(pa.targetDirName, 'ProjectA', '应忽略大小写匹配');

    const um = res.items.find(i => i.fileName === '随机杂项.mp4');
    assert.equal(um.status, 'unmatched');
    assert.equal(um.checked, false);
  });

  await runCase('C02 归档整理：前缀匹配模式 vs 多目录冲突拦截', () => {
    const dir = path.join(testRoot, 'org_prefix_conflict');
    fs.mkdirSync(path.join(dir, '项目A'), { recursive: true });
    fs.mkdirSync(path.join(dir, '系列01'), { recursive: true });
    fs.writeFileSync(path.join(dir, '项目A_系列01_合集.mp4'), 'v1');
    fs.writeFileSync(path.join(dir, '2026_项目A.mp4'), 'v2');

    const containsRes = scanOrganizeDirectory({ rootDir: dir, mode: 'contains', onlyVideo: true });
    const conflictItem = containsRes.items.find(i => i.fileName === '项目A_系列01_合集.mp4');
    assert.equal(conflictItem.status, 'conflict', '同时命中两个独立目录必须拦截为 conflict');
    assert.equal(conflictItem.candidates.length, 2);
    assert.equal(conflictItem.checked, false);

    const prefixRes = scanOrganizeDirectory({ rootDir: dir, mode: 'prefix', onlyVideo: true });
    const p1 = prefixRes.items.find(i => i.fileName === '项目A_系列01_合集.mp4');
    assert.equal(p1.targetDirName, '项目A', '前缀模式下以 项目A 开头应唯一命中 项目A');
    const p2 = prefixRes.items.find(i => i.fileName === '2026_项目A.mp4');
    assert.equal(p2.status, 'unmatched', '前缀模式下非开头包含不应命中');
  });

  await runCase('C03 归档整理：同盘搬迁 + 同名差异拦截 + 重名跳过/自动加序号(_1)', () => {
    const dir = path.join(testRoot, 'org_conflict_policy');
    fs.mkdirSync(path.join(dir, '系列A'), { recursive: true });
    fs.writeFileSync(path.join(dir, '系列A', '系列A_01.mp4'), 'existing');
    fs.writeFileSync(path.join(dir, '系列A_01.mp4'), 'incoming');

    saveSettings({ organizeConflict: 'skip' });
    const scan1 = scanOrganizeDirectory({ rootDir: dir, mode: 'contains', onlyVideo: true });
    assert.equal(scan1.items[0].fileCheck.status, 'diff_content', '同大小不同内容应识别为 diff_content');
    assert.equal(scan1.items[0].checked, false, '存在同名文件时默认不应勾选，防止误操作');
    const r1 = executeOrganize({ rootDir: dir, items: scan1.items });
    assert.equal(r1.skippedCount, 1);
    assert.equal(fs.readFileSync(path.join(dir, '系列A', '系列A_01.mp4'), 'utf8'), 'existing', '跳过策略绝不能覆盖已有文件');
    assert.ok(fs.existsSync(path.join(dir, '系列A_01.mp4')), '跳过后源文件应留在原地');

    saveSettings({ organizeConflict: 'rename' });
    const r2 = executeOrganize({ rootDir: dir, items: scan1.items });
    assert.equal(r2.successCount, 1);
    assert.ok(fs.existsSync(path.join(dir, '系列A', '系列A_01_1.mp4')), '重命名策略应生成 _1 后缀文件');
    assert.equal(fs.readFileSync(path.join(dir, '系列A', '系列A_01_1.mp4'), 'utf8'), 'incoming');
    assert.ok(fs.existsSync(dir), '文件挪走后原一级目录必须完整保留不被删除');
  });

  await runCase('C04 归档整理：一键撤销恢复 + 重复撤销拦截', () => {
    const dir = path.join(testRoot, 'org_undo');
    fs.mkdirSync(path.join(dir, '镜头库'), { recursive: true });
    fs.writeFileSync(path.join(dir, '镜头库_01.mp4'), 'clip1');
    fs.writeFileSync(path.join(dir, '镜头库_02.mp4'), 'clip2');

    const scan = scanOrganizeDirectory({ rootDir: dir, mode: 'contains', onlyVideo: true });
    const execRes = executeOrganize({ rootDir: dir, items: scan.items.filter(i => i.checked) });
    assert.equal(execRes.successCount, 2);
    assert.ok(!fs.existsSync(path.join(dir, '镜头库_01.mp4')));

    const undoRes = undoOrganizeBatch(execRes.batchId);
    assert.equal(undoRes.restored, 2);
    assert.equal(undoRes.failed, 0);
    assert.ok(fs.existsSync(path.join(dir, '镜头库_01.mp4')));
    assert.ok(fs.existsSync(path.join(dir, '镜头库_02.mp4')));

    assert.throws(() => undoOrganizeBatch(execRes.batchId), /已经撤销过/);
  });

  // ---------- 模块 2：智能层级对齐与同步 ----------
  const syncSrc = path.join(testRoot, 'sync_pc');
  const syncNas = path.join(testRoot, 'sync_nas');
  fs.mkdirSync(path.join(syncSrc, '项目A', '系列01'), { recursive: true });
  fs.mkdirSync(path.join(syncSrc, '项目A', '系列02'), { recursive: true });
  fs.mkdirSync(path.join(syncSrc, '项目B', '系列03'), { recursive: true });
  fs.mkdirSync(path.join(syncNas, '总归档', '2026', '系列01'), { recursive: true });
  fs.mkdirSync(path.join(syncNas, '总归档', '2026', '系列02'), { recursive: true });

  const bigBuf = crypto.randomBytes(6 * 1024 * 1024 + 12345); // > 4MB 测试多分块流式复制
  fs.writeFileSync(path.join(syncSrc, '项目A', '系列01', 'big_video.mp4'), bigBuf);
  fs.writeFileSync(path.join(syncSrc, '项目A', '系列02', 'small_video.mkv'), 'small-video-data');
  fs.writeFileSync(path.join(syncSrc, '项目B', '系列03', 'unmatched.mp4'), 'unmatched-data');

  await runCase('C05 同步对齐：正常选一级目录，自动跨深层匹配 NAS 目标目录', () => {
    const res = scanSyncWorkspace({ sourceRoot: syncSrc, targetRoot: syncNas, forceReindex: true });
    assert.equal(res.alignment.warning, null);
    assert.equal(res.alignment.matchedDirs, 2);
    assert.equal(res.alignment.totalSourceDirs, 3);
    const big = res.items.find(i => i.fileName === 'big_video.mp4');
    assert.equal(big.targetDir, path.join(syncNas, '总归档', '2026', '系列01'));
  });

  await runCase('C06 同步对齐：故意选深一层（选到二级目录 项目A）仍能精准对齐', () => {
    const res = scanSyncWorkspace({ sourceRoot: path.join(syncSrc, '项目A'), targetRoot: syncNas });
    assert.equal(res.alignment.warning, null);
    assert.equal(res.alignment.matchedDirs, 2);
    assert.equal(res.stats.uncopied, 2);
  });

  await runCase('C07 同步对齐：故意直接选到三级目录（系列01）也能正确匹配', () => {
    const res = scanSyncWorkspace({ sourceRoot: path.join(syncSrc, '项目A', '系列01'), targetRoot: syncNas });
    assert.equal(res.alignment.warning, null);
    assert.equal(res.alignment.matchedDirs, 1);
    assert.equal(res.items[0].targetDir, path.join(syncNas, '总归档', '2026', '系列01'));
  });

  await runCase('C08 同步对齐：彻底选错无关目标目录时触发防呆预警', () => {
    const wrongNas = path.join(testRoot, 'wrong_nas');
    fs.mkdirSync(path.join(wrongNas, '完全无关A', '完全无关B'), { recursive: true });
    const res = scanSyncWorkspace({ sourceRoot: syncSrc, targetRoot: wrongNas, forceReindex: true });
    assert.ok(res.alignment.warning && res.alignment.warning.includes('未在 NAS 目标目录中找到'));
    assert.equal(res.alignment.matchedDirs, 0);
  });

  await runCase('C09 同步对齐：源目录与目标目录相同被安全拦截', () => {
    assert.throws(
      () => scanSyncWorkspace({ sourceRoot: syncSrc, targetRoot: syncSrc }),
      /不能是同一个目录/
    );
  });

  await runCase('C10 同步对齐：NAS 同名目录冲突检测 + 记住映射关系', () => {
    const dupNas = path.join(testRoot, 'dup_nas');
    const pathA = path.join(dupNas, '库A', '系列01');
    const pathB = path.join(dupNas, '库B', '系列01');
    fs.mkdirSync(pathA, { recursive: true });
    fs.mkdirSync(pathB, { recursive: true });

    const r1 = scanSyncWorkspace({ sourceRoot: path.join(syncSrc, '项目A', '系列01'), targetRoot: dupNas, forceReindex: true });
    assert.equal(r1.items[0].matchStatus, 'conflict');
    assert.equal(r1.items[0].candidates.length, 2);

    saveDirMapping('系列01', dupNas, pathB);
    const r2 = scanSyncWorkspace({ sourceRoot: path.join(syncSrc, '项目A', '系列01'), targetRoot: dupNas });
    assert.equal(r2.items[0].matchStatus, 'matched');
    assert.equal(r2.items[0].targetDir, pathB, '应自动应用记住的同名目录映射');
  });

  // ---------- 模块 3：批量流式复制、校验、打标与历史 ----------
  await runCase('C11 流式批量复制：>4MB 多分块复制 SHA-256 逐字节一致 + 无 .part 残留', async () => {
    const scan = scanSyncWorkspace({ sourceRoot: syncSrc, targetRoot: syncNas });
    const toCopy = scan.items.filter(i => i.checked);
    assert.equal(toCopy.length, 2);

    const donePromise = waitCopyDone();
    startBatchCopy({ sourceRoot: syncSrc, targetRoot: syncNas, items: toCopy });
    const done = await donePromise;
    assert.equal(done.successCount, 2);
    assert.equal(done.failedCount, 0);

    const copiedBig = path.join(syncNas, '总归档', '2026', '系列01', 'big_video.mp4');
    assert.ok(fs.existsSync(copiedBig));
    assert.equal(sha256(copiedBig), sha256(path.join(syncSrc, '项目A', '系列01', 'big_video.mp4')), '复制后文件哈希必须完全一致');
    assert.ok(!fs.existsSync(`${copiedBig}.nasdrop.part`), '不应残留 .nasdrop.part 临时文件');
  });

  await runCase('C12 自动打标 + 手动清除标记 + 跳过同名同大小策略', async () => {
    const scan1 = scanSyncWorkspace({ sourceRoot: syncSrc, targetRoot: syncNas });
    assert.equal(scan1.stats.copied, 2, '已复制的 2 个视频应自动带 copied 标记');
    assert.equal(scan1.stats.uncopied, 0);

    // 清除其中一个标记，扫描应识别出 NAS 已有内容一致文件 (same_content)，复制应命中 skip_same_size 跳过策略
    const small = scan1.items.find(i => i.fileName === 'small_video.mkv');
    setFileMark({ sourcePath: small.sourcePath, fileSize: small.fileSize, mtimeMs: small.mtimeMs, status: 'clear' });
    const scan2 = scanSyncWorkspace({ sourceRoot: syncSrc, targetRoot: syncNas });
    assert.equal(scan2.stats.sameContent, 1, 'NAS 已存在同内容文件应识别为 same_content');
    const smallScan2 = scan2.items.find(i => i.fileName === 'small_video.mkv');
    assert.equal(smallScan2.displayStatus, 'same_content');
    assert.equal(smallScan2.checked, false, '内容一致文件默认不勾选避免重复拷贝');

    const donePromise = waitCopyDone();
    startBatchCopy({
      sourceRoot: syncSrc,
      targetRoot: syncNas,
      items: [smallScan2],
      conflictPolicyOverride: 'skip_same_size',
    });
    const done = await donePromise;
    assert.equal(done.skippedCount, 1, 'NAS 已存在相同内容文件应跳过并重新打标');
  });

  await runCase('C13 复制重命名冲突策略（rename）生成 _1 文件', async () => {
    const scan = scanSyncWorkspace({ sourceRoot: syncSrc, targetRoot: syncNas });
    const small = scan.items.find(i => i.fileName === 'small_video.mkv');
    const donePromise = waitCopyDone();
    startBatchCopy({
      sourceRoot: syncSrc,
      targetRoot: syncNas,
      items: [small],
      conflictPolicyOverride: 'rename',
    });
    const done = await donePromise;
    assert.equal(done.successCount, 1);
    assert.ok(fs.existsSync(path.join(syncNas, '总归档', '2026', '系列02', 'small_video_1.mkv')));
  });

  await runCase('C14 取消正在进行的复制任务时清理半截 .part 文件', async () => {
    const bigSrcDir = path.join(testRoot, 'cancel_src', '系列01');
    const bigNasDir = path.join(testRoot, 'cancel_nas', '系列01');
    fs.mkdirSync(bigSrcDir, { recursive: true });
    fs.mkdirSync(bigNasDir, { recursive: true });
    const hugePath = path.join(bigSrcDir, 'huge_cancel.mp4');
    fs.writeFileSync(hugePath, Buffer.alloc(16 * 1024 * 1024, 0x42));

    const scan = scanSyncWorkspace({ sourceRoot: path.join(testRoot, 'cancel_src'), targetRoot: path.join(testRoot, 'cancel_nas'), forceReindex: true });
    const donePromise = waitCopyDone();
    startBatchCopy({ sourceRoot: path.join(testRoot, 'cancel_src'), targetRoot: path.join(testRoot, 'cancel_nas'), items: scan.items });
    cancelCopy();
    const done = await donePromise;
    assert.equal(done.cancelled, true);
    const destFinal = path.join(bigNasDir, 'huge_cancel.mp4');
    assert.ok(!fs.existsSync(`${destFinal}.nasdrop.part`), '取消任务后必须清理 .nasdrop.part');
  });

  await runCase('C15 操作历史查询与关键字搜索', () => {
    const all = getHistoryBatches({ kind: 'all' });
    assert.ok(all.length >= 4);
    const searched = getHistoryBatches({ kind: 'copy', search: 'big_video' });
    assert.ok(searched.length >= 1, '按文件名搜索复制历史应命中');
    assert.ok(searched[0].items.some(it => it.file_name === 'big_video.mp4'));
  });

  // ---------- 模块 4：同名文件分级内容校验 & 原目录不删除保证 ----------
  await runCase('C16 大文件分段采样校验：精准识别 same_content / diff_size / diff_content', () => {
    const cmpDir = path.join(testRoot, 'cmp_test');
    fs.mkdirSync(cmpDir, { recursive: true });
    const baseBuf = crypto.randomBytes(512 * 1024); // 512KB (> 192KB 触发首/中/尾采样)
    const fSrc = path.join(cmpDir, 'src.mp4');
    const fSame = path.join(cmpDir, 'same.mp4');
    const fDiffSize = path.join(cmpDir, 'diff_size.mp4');
    const fDiffMid = path.join(cmpDir, 'diff_mid.mp4');

    fs.writeFileSync(fSrc, baseBuf);
    fs.writeFileSync(fSame, baseBuf);
    fs.writeFileSync(fDiffSize, baseBuf.subarray(0, 300 * 1024));
    const midMutated = Buffer.from(baseBuf);
    midMutated[Math.floor(midMutated.length / 2)] ^= 0xff;
    fs.writeFileSync(fDiffMid, midMutated);

    assert.equal(compareSourceAndTarget(fSrc, path.join(cmpDir, 'nonexist.mp4')).status, 'none');
    assert.equal(compareSourceAndTarget(fSrc, fSame).status, 'same_content');
    const rDiffSize = compareSourceAndTarget(fSrc, fDiffSize);
    assert.equal(rDiffSize.status, 'diff_size');
    assert.equal(rDiffSize.targetSize, 300 * 1024);
    assert.equal(compareSourceAndTarget(fSrc, fDiffMid).status, 'diff_content');
  });

  await runCase('C17 同步同名差异保护：默认不覆盖，单条选择 overwrite/rename 按需生效', async () => {
    const sRoot = path.join(testRoot, 'diff_sync_src');
    const tRoot = path.join(testRoot, 'diff_sync_nas');
    fs.mkdirSync(path.join(sRoot, '系列X'), { recursive: true });
    fs.mkdirSync(path.join(tRoot, '系列X'), { recursive: true });
    fs.writeFileSync(path.join(sRoot, '系列X', 'ep01.mp4'), 'new-longer-video-payload');
    fs.writeFileSync(path.join(tRoot, '系列X', 'ep01.mp4'), 'old-short');

    const scan = scanSyncWorkspace({ sourceRoot: sRoot, targetRoot: tRoot, forceReindex: true });
    assert.equal(scan.stats.fileConflict, 1);
    const it = scan.items[0];
    assert.equal(it.displayStatus, 'diff_size');
    assert.equal(it.checked, false);

    // 1. 默认 skip_same_size 下强制提交也必须保护不覆盖
    const p1 = waitCopyDone();
    startBatchCopy({ sourceRoot: sRoot, targetRoot: tRoot, items: [it], conflictPolicyOverride: 'skip_same_size' });
    const d1 = await p1;
    assert.equal(d1.skippedCount, 1);
    assert.equal(fs.readFileSync(path.join(tRoot, '系列X', 'ep01.mp4'), 'utf8'), 'old-short', '默认策略绝不覆盖同名不同大小文件');

    // 2. 单条指定 overwrite 时才覆盖，且原目录与源文件必须完整保留
    const p2 = waitCopyDone();
    startBatchCopy({ sourceRoot: sRoot, targetRoot: tRoot, items: [{ ...it, conflictAction: 'overwrite' }], conflictPolicyOverride: 'skip_same_size' });
    const d2 = await p2;
    assert.equal(d2.successCount, 1);
    assert.equal(fs.readFileSync(path.join(tRoot, '系列X', 'ep01.mp4'), 'utf8'), 'new-longer-video-payload');
    assert.ok(fs.existsSync(path.join(sRoot, '系列X', 'ep01.mp4')), '复制完成后原目录与原文件必须保留');
  });

  await runCase('C18 归档整理全部挪空后原一级目录与所有二级目录保持存在', () => {
    const dir = path.join(testRoot, 'org_keep_root');
    fs.mkdirSync(path.join(dir, '栏目01'), { recursive: true });
    fs.writeFileSync(path.join(dir, '栏目01_正片.mp4'), 'video-body');
    const scan = scanOrganizeDirectory({ rootDir: dir, mode: 'contains', onlyVideo: true });
    const res = executeOrganize({ rootDir: dir, items: scan.items.filter(i => i.checked) });
    assert.equal(res.successCount, 1);
    assert.ok(fs.existsSync(dir), '原一级目录不能被删除');
    assert.ok(fs.existsSync(path.join(dir, '栏目01', '栏目01_正片.mp4')));
  });

  await runCase('C19 同步扫描：二级目录优先匹配且一级目录散落文件默认不勾选', () => {
    const sRoot = path.join(testRoot, 'l2_src', 'LTX');
    const tRoot = path.join(testRoot, 'l2_nas', 'LTX');
    fs.mkdirSync(path.join(sRoot, 'VR', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(tRoot, 'VR'), { recursive: true });
    fs.writeFileSync(path.join(sRoot, 'root_loose.mp4'), 'root-video');
    fs.writeFileSync(path.join(sRoot, 'VR', 'nested', 'sub_video.mp4'), 'sub-video');

    const scan1 = scanSyncWorkspace({ sourceRoot: sRoot, targetRoot: tRoot, forceReindex: true });
    const rootItem = scan1.items.find(i => i.fileName === 'root_loose.mp4');
    const subItem = scan1.items.find(i => i.fileName === 'sub_video.mp4');
    assert.equal(rootItem.isRootLevel, true);
    assert.equal(rootItem.checked, false, '一级目录散落文件默认不应勾选');
    assert.equal(subItem.isRootLevel, false);
    assert.equal(subItem.matchKey, 'VR', '二级目录内文件应按二级目录名匹配');
    assert.equal(subItem.checked, true);

    const scan2 = scanSyncWorkspace({ sourceRoot: sRoot, targetRoot: tRoot, includeRootFiles: true });
    const rootItem2 = scan2.items.find(i => i.fileName === 'root_loose.mp4');
    assert.equal(rootItem2.checked, true, '开启 includeRootFiles 后应默认勾选已匹配的一级目录文件');
  });

  await runCase('C20 批量剪切模式：写入 NAS 校验后删除源文件且保留原目录', async () => {
    const sRoot = path.join(testRoot, 'cut_src');
    const tRoot = path.join(testRoot, 'cut_nas');
    fs.mkdirSync(path.join(sRoot, '合集A'), { recursive: true });
    fs.mkdirSync(path.join(tRoot, '合集A'), { recursive: true });
    const srcFile = path.join(sRoot, '合集A', 'clip01.mp4');
    fs.writeFileSync(srcFile, 'cut-mode-video-payload-123456');

    const scan = scanSyncWorkspace({ sourceRoot: sRoot, targetRoot: tRoot, forceReindex: true });
    const pDone = waitCopyDone();
    startBatchCopy({ sourceRoot: sRoot, targetRoot: tRoot, items: scan.items.filter(i => i.checked), mode: 'cut' });
    const done = await pDone;
    assert.equal(done.mode, 'cut');
    assert.equal(done.successCount, 1);
    assert.ok(fs.existsSync(path.join(tRoot, '合集A', 'clip01.mp4')), 'NAS 目标文件应存在');
    assert.equal(fs.existsSync(srcFile), false, '剪切完成后源文件应被删除');
    assert.ok(fs.existsSync(path.join(sRoot, '合集A')), '剪切完成后原二级目录必须保留');
    assert.ok(fs.existsSync(sRoot), '剪切完成后原一级目录必须保留');
  });
} finally {
  saveSettings(origSettings);
  fs.rmSync(testRoot, { recursive: true, force: true });
}

console.log(`\n=== 测试汇总：通过 ${passed} / ${passed + failed}，失败 ${failed} ===`);
if (failed > 0) process.exit(1);
