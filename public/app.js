const state = {
  settings: {},
  recentPaths: { source: [], target: [], organize: [] },
  profiles: [],
  // 归档整理状态
  orgMode: 'contains',
  orgData: null,
  // 同步工作台状态
  syncData: null,
  syncPreferredOffset: null,
  // 历史筛选
  histKind: 'all',
  // 复制任务
  copyRunning: false,
  copyPaused: false,
};

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function toast(msg, type = 'info') {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'toast-error' : type === 'success' ? 'toast-success' : ''}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

// ==================== 导航切换 ====================
function switchTab(tabName) {
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach(panel => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  if (tabName === 'history') loadHistory();
  if (tabName === 'settings') renderSettings();
}

document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

// ==================== 系统状态 & SSE ====================
async function refreshStatus() {
  try {
    const data = await api('/api/status');
    $('memUsage').textContent = data.memoryMb;
    state.settings = data.settings;
    state.recentPaths = data.recentPaths;
    state.profiles = data.profiles;
    $('orgUndoBtn').disabled = !data.canUndoOrganize;

    document.documentElement.setAttribute('data-theme', state.settings.theme === 'dark' ? 'dark' : 'light');
    updateDatalist('recentOrganizeList', state.recentPaths.organize);
    updateDatalist('recentSourceList', state.recentPaths.source);
    updateDatalist('recentTargetList', state.recentPaths.target);

    if (data.copyStatus?.running) {
      renderCopyProgress(data.copyStatus);
    }
  } catch {
    $('nasStatusText').textContent = '连接断开';
  }
}

function updateDatalist(id, items) {
  const dl = $(id);
  dl.innerHTML = (items || []).map(p => `<option value="${esc(p)}"></option>`).join('');
}

function initSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('progress', (e) => {
    const data = JSON.parse(e.data);
    renderCopyProgress(data);
  });
  es.addEventListener('done', (e) => {
    const data = JSON.parse(e.data);
    state.copyRunning = false;
    $('syncBottomRunning').classList.add('hidden');
    $('syncBottomIdle').classList.remove('hidden');
    const actText = data.mode === 'cut' ? '剪切' : '复制';
    if (data.cancelled) {
      toast(`${actText}已取消（已完成 ${data.successCount} 个）`);
    } else {
      toast(`批量${actText}完成：成功 ${data.successCount}，跳过 ${data.skippedCount}，失败 ${data.failedCount}`, data.failedCount > 0 ? 'error' : 'success');
    }
    if ($('syncSourceInput').value && $('syncTargetInput').value) {
      runSyncScan(false);
    }
  });
}

// ==================== 模块 1：归档整理 ====================
async function pickFolderInto(inputEl, title) {
  try {
    const res = await api('/api/dialog/folder', {
      method: 'POST',
      body: { title, initialDir: inputEl.value.trim() },
    });
    if (!res.cancelled && res.path) {
      inputEl.value = res.path;
      return true;
    }
  } catch (err) {
    toast(err.message, 'error');
  }
  return false;
}

$('orgPickBtn').addEventListener('click', async () => {
  const ok = await pickFolderInto($('orgRootInput'), '选择要归档整理的一级目录');
  if (ok) runOrganizeScan();
});

$('orgRootInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runOrganizeScan();
});

document.querySelectorAll('#orgModeSwitch .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#orgModeSwitch .seg-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.orgMode = btn.dataset.mode;
    if ($('orgRootInput').value.trim()) runOrganizeScan();
  });
});

$('orgOnlyVideo').addEventListener('change', () => {
  if ($('orgRootInput').value.trim()) runOrganizeScan();
});

$('orgScanBtn').addEventListener('click', runOrganizeScan);

async function runOrganizeScan() {
  const rootDir = $('orgRootInput').value.trim();
  if (!rootDir) return toast('请先输入或选择要整理的目录', 'error');
  try {
    const data = await api('/api/organize/scan', {
      method: 'POST',
      body: {
        rootDir,
        mode: state.orgMode,
        onlyVideo: $('orgOnlyVideo').checked,
      },
    });
    state.orgData = data;
    renderOrganizeView();
    refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderHighlightFileName(item) {
  const name = item.fileName;
  if (item.highlightStart < 0 || item.highlightLen <= 0) {
    return esc(name);
  }
  const pre = name.slice(0, item.highlightStart);
  const mid = name.slice(item.highlightStart, item.highlightStart + item.highlightLen);
  const post = name.slice(item.highlightStart + item.highlightLen);
  return `${esc(pre)}<span class="kw-hl">${esc(mid)}</span>${esc(post)}`;
}

function renderOrganizeView() {
  const data = state.orgData;
  if (!data) return;

  const { stats, items, subDirs } = data;
  $('orgBannerTitle').textContent = `共扫描到 ${stats.totalFiles} 个散落文件 · 识别到 ${stats.subDirCount} 个二级目录`;
  const extraPills = [
    stats.sameContent ? `<span class="pill pill-blue">内容一致 ${stats.sameContent}</span>` : '',
    stats.fileConflict ? `<span class="pill pill-orange">同名差异 ${stats.fileConflict}</span>` : '',
  ].filter(Boolean).join('');
  $('orgBannerPills').innerHTML = `
    <span class="pill pill-green">已匹配 ${stats.matched}</span>
    ${extraPills}
    <span class="pill pill-amber">多目录冲突 ${stats.conflict}</span>
    <span class="pill pill-gray">无匹配 ${stats.unmatched}</span>
  `;

  const tbody = $('orgTableBody');
  if (items.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">当前一级目录下没有需要整理的散落文件</td></tr>`;
    updateOrganizeBottom();
    return;
  }

  tbody.innerHTML = items.map((item, idx) => {
    const fc = item.fileCheck || { exists: false, status: 'none', targetSize: null };
    const isMuted = item.status === 'unmatched' || fc.status === 'same_content';
    let targetCell = '';
    if (item.status === 'conflict') {
      const opts = item.candidates.map(c =>
        `<option value="${esc(c.fullPath)}" ${item.targetDir === c.fullPath ? 'selected' : ''}>${esc(c.name)}\\</option>`
      ).join('');
      targetCell = `<select class="inline-select org-conflict-select" data-idx="${idx}">
        <option value="">选择目标目录 ▾</option>${opts}
      </select>`;
    } else if (item.targetDirName) {
      let diffCtrl = '';
      if (fc.status === 'diff_size' || fc.status === 'diff_content') {
        const hint = fc.status === 'diff_size'
          ? `目标同名文件：${fmtBytes(fc.targetSize)}`
          : '目标同名文件大小相同但内容不同';
        diffCtrl = `<span class="file-diff-hint">${hint}</span>
          <select class="inline-action-sel org-file-action" data-idx="${idx}">
            <option value="" ${!item.conflictAction ? 'selected' : ''}>处理方式：按默认策略</option>
            <option value="skip" ${item.conflictAction === 'skip' ? 'selected' : ''}>跳过（保留原文件）</option>
            <option value="rename" ${item.conflictAction === 'rename' ? 'selected' : ''}>自动重命名移入（_1）</option>
            <option value="overwrite" ${item.conflictAction === 'overwrite' ? 'selected' : ''}>覆盖目标文件</option>
          </select>`;
      }
      targetCell = `<span class="target-path-cell">→ 📁 ${esc(item.targetDirName)}\\</span>${diffCtrl}`;
    } else {
      // 允许用户给无匹配项也手动选一个已有二级目录
      if (subDirs.length > 0) {
        const opts = subDirs.map(d => `<option value="${esc(d.fullPath)}" ${item.targetDir === d.fullPath ? 'selected' : ''}>${esc(d.name)}\\</option>`).join('');
        targetCell = `<select class="inline-select org-manual-select" data-idx="${idx}">
          <option value="">— 手动指定目录 —</option>${opts}
        </select>`;
      } else {
        targetCell = `<span class="target-path-cell">—</span>`;
      }
    }

    let badge = '';
    if (fc.status === 'same_content') badge = `<span class="pill pill-blue" title="目标目录已存在同名且内容一致的文件">内容一致</span>`;
    else if (fc.status === 'diff_size') badge = `<span class="pill pill-amber" title="目标目录存在同名但大小不同的文件">同名不同大小</span>`;
    else if (fc.status === 'diff_content') badge = `<span class="pill pill-amber" title="目标目录存在同名同大小但采样哈希不同的文件">同名内容不同</span>`;
    else if (item.status === 'matched') badge = `<span class="pill pill-green">已匹配</span>`;
    else if (item.status === 'longest_match') badge = `<span class="pill pill-green">最长优先</span>`;
    else if (item.status === 'conflict') badge = `<span class="pill pill-amber">多目录冲突</span>`;
    else badge = `<span class="pill pill-gray">无匹配</span>`;

    return `<tr class="${isMuted && !item.targetDir ? 'row-muted' : fc.status === 'same_content' ? 'row-muted' : ''}">
      <td class="col-check"><input type="checkbox" class="org-row-chk" data-idx="${idx}" ${item.checked ? 'checked' : ''} ${!item.targetDir ? 'disabled' : ''} /></td>
      <td>🎬 ${renderHighlightFileName(item)}</td>
      <td>${targetCell}</td>
      <td class="col-size">${fmtBytes(item.fileSize)}</td>
      <td class="col-status">${badge}</td>
    </tr>`;
  }).join('');

  tbody.querySelectorAll('.org-row-chk').forEach(chk => {
    chk.addEventListener('change', () => {
      const i = Number(chk.dataset.idx);
      state.orgData.items[i].checked = chk.checked;
      updateOrganizeBottom();
    });
  });

  tbody.querySelectorAll('.org-file-action').forEach(sel => {
    sel.addEventListener('change', () => {
      const i = Number(sel.dataset.idx);
      const item = state.orgData.items[i];
      item.conflictAction = sel.value;
      if (sel.value === 'rename' || sel.value === 'overwrite') {
        item.checked = true;
        const chk = tbody.querySelector(`.org-row-chk[data-idx="${i}"]`);
        if (chk) chk.checked = true;
      } else if (sel.value === 'skip') {
        item.checked = false;
        const chk = tbody.querySelector(`.org-row-chk[data-idx="${i}"]`);
        if (chk) chk.checked = false;
      }
      updateOrganizeBottom();
    });
  });

  tbody.querySelectorAll('.org-conflict-select, .org-manual-select').forEach(sel => {
    sel.addEventListener('change', () => {
      const i = Number(sel.dataset.idx);
      const item = state.orgData.items[i];
      item.targetDir = sel.value;
      item.checked = Boolean(sel.value);
      const chk = tbody.querySelector(`.org-row-chk[data-idx="${i}"]`);
      if (chk) {
        chk.disabled = !sel.value;
        chk.checked = Boolean(sel.value);
      }
      updateOrganizeBottom();
    });
  });

  updateOrganizeBottom();
}

function updateOrganizeBottom() {
  const items = state.orgData?.items || [];
  const selected = items.filter(i => i.checked && i.targetDir);
  const policyText = state.settings.organizeConflict === 'rename' ? '自动重命名' : '跳过';
  $('orgBottomInfo').textContent = `已选 ${selected.length} 个文件 · 同盘原子瞬移 · 重名：${policyText}`;
  $('orgExecuteBtn').disabled = selected.length === 0;
  const selectable = items.filter(i => i.targetDir);
  $('orgSelectAll').checked = selectable.length > 0 && selected.length === selectable.length;
}

$('orgSelectAll').addEventListener('change', () => {
  if (!state.orgData) return;
  const checked = $('orgSelectAll').checked;
  state.orgData.items.forEach(i => {
    if (i.targetDir) i.checked = checked;
  });
  renderOrganizeView();
});

$('orgExecuteBtn').addEventListener('click', async () => {
  if (!state.orgData) return;
  const selected = state.orgData.items.filter(i => i.checked && i.targetDir);
  if (selected.length === 0) return;
  try {
    const res = await api('/api/organize/execute', {
      method: 'POST',
      body: { rootDir: state.orgData.rootDir, items: selected },
    });
    toast(`归档完成：移动 ${res.successCount} 个，跳过 ${res.skippedCount} 个，耗时 ${res.durationMs}ms`, 'success');
    $('orgGoSyncBtn').classList.remove('hidden');
    await runOrganizeScan();
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('orgUndoBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/organize/undo', { method: 'POST', body: {} });
    toast(`已撤销上次归档：恢复 ${res.restored} 个文件${res.failed ? `，失败 ${res.failed} 个` : ''}`, 'success');
    if ($('orgRootInput').value.trim()) await runOrganizeScan();
    else await refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('orgGoSyncBtn').addEventListener('click', () => {
  const dir = $('orgRootInput').value.trim();
  if (dir) $('syncSourceInput').value = dir;
  switchTab('sync');
});

// ==================== 模块 2：同步工作台 ====================
$('syncPickSourceBtn').addEventListener('click', async () => {
  const ok = await pickFolderInto($('syncSourceInput'), '选择 PC 源视频目录');
  if (ok && $('syncTargetInput').value.trim()) runSyncScan(false);
});

$('syncPickTargetBtn').addEventListener('click', async () => {
  const ok = await pickFolderInto($('syncTargetInput'), '选择 NAS 目标根目录');
  if (ok && $('syncSourceInput').value.trim()) runSyncScan(false);
});

$('syncSourceInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && $('syncTargetInput').value.trim()) {
    state.syncPreferredOffset = null;
    runSyncScan(false);
  }
});

$('syncTargetInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && $('syncSourceInput').value.trim()) {
    state.syncPreferredOffset = null;
    runSyncScan(false);
  }
});

$('syncScanBtn').addEventListener('click', () => {
  state.syncPreferredOffset = null;
  runSyncScan(false);
});

$('syncReindexBtn').addEventListener('click', async () => {
  const targetRoot = $('syncTargetInput').value.trim();
  if (!targetRoot) return toast('请先选择 NAS 目标目录', 'error');
  try {
    const res = await api('/api/sync/reindex', { method: 'POST', body: { targetRoot } });
    toast(`NAS 目录索引已刷新，共缓存 ${res.count} 个目录`, 'success');
    if ($('syncSourceInput').value.trim()) runSyncScan(false);
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('syncOnlyUncopied').addEventListener('change', () => renderSyncTable());

$('syncIncludeRootFiles').addEventListener('change', () => {
  if (!state.syncData?.items) return;
  const inc = $('syncIncludeRootFiles').checked;
  state.syncData.items.forEach(i => {
    if (i.isRootLevel && i.displayStatus === 'uncopied') {
      i.checked = inc;
    }
  });
  renderSyncTable();
});

async function runSyncScan(forceReindex = false) {
  const sourceRoot = $('syncSourceInput').value.trim();
  const targetRoot = $('syncTargetInput').value.trim();
  if (!sourceRoot || !targetRoot) return toast('请先同时选择源目录和 NAS 目标目录', 'error');
  try {
    const data = await api('/api/sync/scan', {
      method: 'POST',
      body: {
        sourceRoot,
        targetRoot,
        forceReindex,
        preferredSourceOffset: state.syncPreferredOffset,
        includeRootFiles: $('syncIncludeRootFiles').checked,
      },
    });
    state.syncData = data;
    $('nasStatusText').textContent = `NAS 已索引 (${data.targetDirCount})`;
    renderSyncBanner();
    renderSyncTable();
    refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderSyncBanner() {
  const align = state.syncData?.alignment;
  const banner = $('syncAlignBanner');
  if (!align) return;

  if (align.warning) {
    banner.className = 'banner banner-warn';
    $('syncAlignTitle').textContent = align.warning;
    $('syncAlignBadge').textContent = '目录预警';
    $('syncAlignBadge').className = 'pill pill-amber';
  } else {
    banner.className = 'banner banner-info';
    $('syncAlignTitle').textContent = `已自动对齐目录层级 · 命中 ${align.matchedDirs}/${align.totalSourceDirs} 个目录`;
    $('syncAlignBadge').textContent = '智能匹配';
    $('syncAlignBadge').className = 'pill pill-blue';
  }

  const sampleBox = $('syncSamplePaths');
  if (!align.sample) {
    sampleBox.classList.add('hidden');
    return;
  }
  sampleBox.classList.remove('hidden');

  const s = align.sample;
  const totalSrc = s.sourceParts.length;
  $('sampleSourceCrumbs').innerHTML = s.sourceParts.map((part, idx) => {
    const offset = totalSrc - 1 - idx;
    const isActive = idx === s.activeSourceIndex;
    const label = isActive ? `[匹配层: ${part}]` : part;
    return `${idx > 0 ? '<span class="crumb-sep">&gt;</span>' : ''}<button class="crumb-btn ${isActive ? 'active' : ''}" data-offset="${offset}">${esc(label)}</button>`;
  }).join('') + `<span class="crumb-sep">&gt;</span><span class="crumb-file">${esc(s.fileName)}</span>`;

  $('sampleSourceCrumbs').querySelectorAll('.crumb-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.syncPreferredOffset = Number(btn.dataset.offset);
      runSyncScan(false);
    });
  });

  if (s.targetParts.length > 0) {
    $('sampleTargetCrumbs').innerHTML = s.targetParts.map((part, idx) => {
      const isActive = idx === s.activeTargetIndex;
      const label = isActive ? `[匹配层: ${part}]` : part;
      return `${idx > 0 ? '<span class="crumb-sep">&gt;</span>' : ''}<span class="crumb-btn ${isActive ? 'active' : ''}" style="cursor:default">${esc(label)}</span>`;
    }).join('') + `<span class="crumb-sep">&gt;</span><span class="crumb-file">${esc(s.fileName)}</span>`;
  } else {
    $('sampleTargetCrumbs').innerHTML = `<span class="crumb-sep">未匹配到对应目录，请尝试点击上方源路径的其他层级</span>`;
  }
}

function getVisibleSyncItems() {
  const items = state.syncData?.items || [];
  if ($('syncOnlyUncopied').checked) {
    return items.filter(i => i.displayStatus !== 'copied' && i.displayStatus !== 'same_content');
  }
  return items;
}

function renderSyncTable() {
  const data = state.syncData;
  if (!data) return;
  const st = data.stats;
  const extraStats = [
    st.rootFiles ? ` · 一级目录文件 ${st.rootFiles}` : '',
    st.sameContent ? ` · 内容一致 ${st.sameContent}` : '',
    st.fileConflict ? ` · 同名差异 ${st.fileConflict}` : '',
  ].join('');
  $('syncStatsText').textContent = `共 ${st.total} 个视频 · 未复制 ${st.uncopied} · 已复制 ${st.copied}${extraStats} · 同名目录冲突 ${st.conflict} · 未匹配 ${st.unmatched}`;

  const visible = getVisibleSyncItems();
  const tbody = $('syncTableBody');
  if (visible.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">当前筛选条件下没有视频文件</td></tr>`;
    updateSyncBottom();
    return;
  }

  tbody.innerHTML = visible.map((item) => {
    const fc = item.fileCheck || { exists: false, status: 'none', targetSize: null };
    const muted = item.displayStatus === 'copied' || item.displayStatus === 'skipped' || item.displayStatus === 'same_content';
    let targetCell = '';
    if (item.matchStatus === 'conflict') {
      const opts = item.candidates.map(p => `<option value="${esc(p)}" ${item.targetDir === p ? 'selected' : ''}>${esc(p)}</option>`).join('');
      targetCell = `<select class="inline-select sync-conflict-sel" data-id="${item.id}">
        <option value="">选择同名目录 ▾</option>${opts}
      </select>`;
    } else if (item.targetDir) {
      let diffCtrl = '';
      if (item.displayStatus === 'diff_size' || item.displayStatus === 'diff_content') {
        const hint = item.displayStatus === 'diff_size'
          ? `NAS 已有同名文件：${fmtBytes(fc.targetSize)}`
          : 'NAS 同名文件大小一致但内容不同';
        diffCtrl = `<span class="file-diff-hint">${hint}</span>
          <select class="inline-action-sel sync-file-action" data-id="${item.id}">
            <option value="" ${!item.conflictAction ? 'selected' : ''}>处理方式：按默认策略</option>
            <option value="skip" ${item.conflictAction === 'skip' ? 'selected' : ''}>跳过（不覆盖）</option>
            <option value="rename" ${item.conflictAction === 'rename' ? 'selected' : ''}>重命名保留两份（_1）</option>
            <option value="overwrite" ${item.conflictAction === 'overwrite' ? 'selected' : ''}>覆盖 NAS 文件</option>
          </select>`;
      }
      targetCell = `<span class="target-path-cell">${esc(item.targetDir)}</span>${diffCtrl}`;
    } else {
      targetCell = `<button class="btn btn-xs btn-outline sync-mkdir-btn" data-id="${item.id}">+ 在 NAS 新建「${esc(item.matchKey)}」</button>`;
    }

    let badge = '';
    if (item.displayStatus === 'uncopied') badge = `<span class="pill pill-green">未复制</span>`;
    else if (item.displayStatus === 'copied') badge = `<span class="pill pill-gray">已复制 ✓</span>`;
    else if (item.displayStatus === 'same_content') badge = `<span class="pill pill-blue" title="NAS 目标已存在同名且内容一致的文件">内容一致</span>`;
    else if (item.displayStatus === 'diff_size') badge = `<span class="pill pill-amber" title="NAS 同名文件大小不一致">同名不同大小</span>`;
    else if (item.displayStatus === 'diff_content') badge = `<span class="pill pill-amber" title="NAS 同名文件采样哈希不一致">同名内容不同</span>`;
    else if (item.displayStatus === 'skipped') badge = `<span class="pill pill-gray">已跳过</span>`;
    else if (item.displayStatus === 'conflict') badge = `<span class="pill pill-amber">同名冲突</span>`;
    else badge = `<span class="pill pill-orange">未匹配</span>`;

    const markBtn = item.copyStatus === 'copied'
      ? `<button class="btn btn-xs btn-ghost sync-mark-btn" data-id="${item.id}" data-act="clear">取消标记</button>`
      : `<button class="btn btn-xs btn-ghost sync-mark-btn" data-id="${item.id}" data-act="copied">标为已复制</button>`;

    const rootTag = item.isRootLevel ? `<span class="root-file-tag" title="位于一级根目录，默认不勾选">一级目录</span>` : '';
    return `<tr class="${muted ? 'row-muted' : ''}">
      <td class="col-check"><input type="checkbox" class="sync-row-chk" data-id="${item.id}" ${item.checked ? 'checked' : ''} /></td>
      <td>🎬 <strong>${esc(item.matchKey)}</strong> / ${esc(item.fileName)}${rootTag}</td>
      <td>${targetCell}</td>
      <td class="col-size">${fmtBytes(item.fileSize)}</td>
      <td class="col-status">${badge}</td>
      <td class="col-act">${markBtn}</td>
    </tr>`;
  }).join('');

  tbody.querySelectorAll('.sync-row-chk').forEach(chk => {
    chk.addEventListener('change', () => {
      const item = state.syncData.items.find(x => x.id === chk.dataset.id);
      if (item) item.checked = chk.checked;
      updateSyncBottom();
    });
  });

  tbody.querySelectorAll('.sync-file-action').forEach(sel => {
    sel.addEventListener('change', () => {
      const item = state.syncData.items.find(x => x.id === sel.dataset.id);
      if (!item) return;
      item.conflictAction = sel.value;
      if (sel.value === 'rename' || sel.value === 'overwrite') {
        item.checked = true;
        const chk = tbody.querySelector(`.sync-row-chk[data-id="${item.id}"]`);
        if (chk) chk.checked = true;
      } else if (sel.value === 'skip') {
        item.checked = false;
        const chk = tbody.querySelector(`.sync-row-chk[data-id="${item.id}"]`);
        if (chk) chk.checked = false;
      }
      updateSyncBottom();
    });
  });

  tbody.querySelectorAll('.sync-conflict-sel').forEach(sel => {
    sel.addEventListener('change', async () => {
      const item = state.syncData.items.find(x => x.id === sel.dataset.id);
      if (!item || !sel.value) return;
      item.targetDir = sel.value;
      item.matchStatus = 'matched';
      if (item.copyStatus === 'uncopied') item.displayStatus = 'uncopied';
      item.checked = true;
      await api('/api/sync/remember-mapping', {
        method: 'POST',
        body: { sourceKey: item.normKey, targetRoot: state.syncData.targetRoot, chosenTargetDir: sel.value },
      });
      toast('已记住该同名目录映射，正在重新校验同名文件', 'success');
      await runSyncScan(false);
    });
  });

  tbody.querySelectorAll('.sync-mkdir-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const item = state.syncData.items.find(x => x.id === btn.dataset.id);
      if (!item) return;
      try {
        await api('/api/sync/mkdir', {
          method: 'POST',
          body: {
            parentDir: state.syncData.targetRoot,
            dirName: item.matchKey,
            targetRoot: state.syncData.targetRoot,
          },
        });
        toast(`已在 NAS 创建目录「${item.matchKey}」`, 'success');
        await runSyncScan(false);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  tbody.querySelectorAll('.sync-mark-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const item = state.syncData.items.find(x => x.id === btn.dataset.id);
      if (!item) return;
      await api('/api/sync/mark', {
        method: 'POST',
        body: { items: [item], status: btn.dataset.act },
      });
      toast(btn.dataset.act === 'copied' ? '已手动标记为已复制' : '已清除复制标记');
      await runSyncScan(false);
    });
  });

  updateSyncBottom();
}

function updateSyncBottom() {
  const visible = getVisibleSyncItems();
  const selected = (state.syncData?.items || []).filter(i => i.checked && i.targetDir);
  const totalBytes = selected.reduce((s, i) => s + (i.fileSize || 0), 0);
  const policyLabel = {
    skip_same_size: '跳过同名同大小',
    overwrite: '覆盖同名',
    rename: '自动重命名',
  }[state.settings.copyConflict] || '跳过同名同大小';

  $('syncBottomInfo').textContent = `已选 ${selected.length} 个视频 · 共 ${fmtBytes(totalBytes)} · 冲突：${policyLabel}`;
  const disableAction = selected.length === 0 || state.copyRunning;
  $('syncStartCopyBtn').disabled = disableAction;
  $('syncStartCutBtn').disabled = disableAction;
  $('syncSelectAll').checked = visible.length > 0 && visible.every(i => i.checked);
}

$('syncSelectAll').addEventListener('change', () => {
  const checked = $('syncSelectAll').checked;
  getVisibleSyncItems().forEach(i => { i.checked = checked; });
  renderSyncTable();
});

$('syncBatchMarkCopied').addEventListener('click', async () => {
  const selected = (state.syncData?.items || []).filter(i => i.checked);
  if (selected.length === 0) return toast('请先勾选要打标的文件', 'error');
  await api('/api/sync/mark', { method: 'POST', body: { items: selected, status: 'copied' } });
  toast(`已将 ${selected.length} 个文件标记为已复制`, 'success');
  await runSyncScan(false);
});

$('syncBatchClearMark').addEventListener('click', async () => {
  const selected = (state.syncData?.items || []).filter(i => i.checked);
  if (selected.length === 0) return toast('请先勾选要清除标记的文件', 'error');
  await api('/api/sync/mark', { method: 'POST', body: { items: selected, status: 'clear' } });
  toast(`已清除 ${selected.length} 个文件的标记`);
  await runSyncScan(false);
});

async function startSyncTransfer(mode) {
  const selected = (state.syncData?.items || []).filter(i => i.checked && i.targetDir);
  if (selected.length === 0) return toast('没有可传输的已匹配文件', 'error');
  if (mode === 'cut') {
    const totalBytes = selected.reduce((s, i) => s + (i.fileSize || 0), 0);
    const ok = confirm(`确认将选中的 ${selected.length} 个视频（共 ${fmtBytes(totalBytes)}）剪切到 NAS？\n\n每个文件写入 NAS 并校验字节大小一致后，才会删除源文件（所有原目录保持不变）。`);
    if (!ok) return;
  }
  try {
    await api('/api/copy/start', {
      method: 'POST',
      body: {
        sourceRoot: state.syncData.sourceRoot,
        targetRoot: state.syncData.targetRoot,
        items: selected,
        mode,
      },
    });
  } catch (err) {
    toast(err.message, 'error');
  }
}

$('syncStartCopyBtn').addEventListener('click', () => startSyncTransfer('copy'));
$('syncStartCutBtn').addEventListener('click', () => startSyncTransfer('cut'));

function renderCopyProgress(p) {
  if (!p.running) return;
  state.copyRunning = true;
  state.copyPaused = p.paused;
  $('syncBottomIdle').classList.add('hidden');
  $('syncBottomRunning').classList.remove('hidden');

  const actLabel = p.mode === 'cut' ? '正在剪切：' : '正在复制：';
  const pct = p.totalBytes > 0 ? Math.min(100, Math.round((p.copiedBytes / p.totalBytes) * 100)) : 0;
  $('copyCurrentFile').textContent = `${p.paused ? '[已暂停] ' : actLabel}${p.currentFile || ''}`;
  $('copySpeedText').textContent = `${fmtBytes(p.speedBps)}/s · ${pct}%`;
  $('copyProgressFill').style.width = `${pct}%`;
  $('copyProgressSub').textContent = `进度 ${p.completedFiles}/${p.totalFiles}（成功 ${p.successCount} · 跳过 ${p.skippedCount} · 失败 ${p.failedCount}） · ${fmtBytes(p.copiedBytes)} / ${fmtBytes(p.totalBytes)}`;
  $('copyPauseBtn').textContent = p.paused ? '继续' : '暂停';
}

$('copyPauseBtn').addEventListener('click', async () => {
  await api(state.copyPaused ? '/api/copy/resume' : '/api/copy/pause', { method: 'POST' });
});

$('copyCancelBtn').addEventListener('click', async () => {
  await api('/api/copy/cancel', { method: 'POST' });
});

$('syncSaveProfileBtn').addEventListener('click', async () => {
  const sourceDir = $('syncSourceInput').value.trim();
  const targetDir = $('syncTargetInput').value.trim();
  if (!sourceDir || !targetDir) return toast('请先填写源目录和 NAS 目录', 'error');
  const name = prompt('请输入该常用方案的名称：', `方案 ${new Date().toLocaleDateString()}`);
  if (!name) return;
  try {
    await api('/api/profiles', { method: 'POST', body: { name: name.trim(), sourceDir, targetDir } });
    toast(`已保存方案「${name.trim()}」`, 'success');
    await refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
});

// ==================== 模块 3：操作历史 ====================
let histTimer = null;
$('histSearchInput').addEventListener('input', () => {
  clearTimeout(histTimer);
  histTimer = setTimeout(loadHistory, 260);
});

document.querySelectorAll('#histFilterSwitch .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#histFilterSwitch .seg-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.histKind = btn.dataset.kind;
    loadHistory();
  });
});

$('histRefreshBtn').addEventListener('click', loadHistory);

async function loadHistory() {
  try {
    const q = encodeURIComponent($('histSearchInput').value.trim());
    const data = await api(`/api/history?kind=${state.histKind}&search=${q}`);
    renderHistory(data.batches);
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderHistory(batches) {
  const list = $('historyList');
  if (!batches || batches.length === 0) {
    list.innerHTML = `<div class="empty-card">暂无符合条件的操作历史</div>`;
    return;
  }

  list.innerHTML = batches.map((b, i) => {
    const kindPill = b.kind === 'copy'
      ? `<span class="pill pill-blue">NAS 复制</span>`
      : b.kind === 'cut'
        ? `<span class="pill pill-purple">NAS 剪切</span>`
        : `<span class="pill pill-green">归档整理</span>`;
    const statusPill = b.status === 'undone'
      ? `<span class="pill pill-gray">已撤销</span>`
      : b.failed_count > 0
        ? `<span class="pill pill-amber">部分失败 (${b.failed_count})</span>`
        : `<span class="pill pill-green">成功 ${b.success_count}</span>`;

    const undoBtn = b.kind === 'organize' && b.status === 'completed' && b.success_count > 0
      ? `<button class="btn btn-xs btn-outline hist-undo-btn" data-id="${b.id}">撤销归档</button>`
      : '';

    const itemsHtml = (b.items || []).map(it => {
      const st = it.status === 'success' ? `<span class="pill pill-green">成功</span>`
        : it.status === 'skipped' ? `<span class="pill pill-gray">跳过</span>`
        : it.status === 'undone' ? `<span class="pill pill-gray">已退回</span>`
        : `<span class="pill pill-orange" title="${esc(it.error_msg)}">失败</span>`;
      return `<div class="history-item-row">
        <div class="flex-1">
          <div><strong>${esc(it.file_name)}</strong> (${fmtBytes(it.file_size)})</div>
          <div class="target-path-cell">${esc(it.source_path)} → ${esc(it.target_path)}</div>
          ${it.error_msg ? `<div style="color:var(--orange-text);font-size:11.5px">${esc(it.error_msg)}</div>` : ''}
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          ${st}
          <button class="btn btn-xs btn-ghost hist-open-btn" data-path="${esc(it.target_path || it.source_path)}">打开位置</button>
        </div>
      </div>`;
    }).join('');

    return `<div class="history-card ${i === 0 ? 'open' : ''}">
      <div class="history-head">
        <div class="history-meta">
          ${kindPill}
          ${statusPill}
          <strong>${esc(b.source_root)}</strong>
          <span class="history-time">${fmtTime(b.created_at)} · 共 ${b.total_count} 项 · ${fmtBytes(b.total_bytes)} · 耗时 ${(b.duration_ms / 1000).toFixed(2)}s</span>
        </div>
        <div style="display:flex;gap:8px" onclick="event.stopPropagation()">
          ${undoBtn}
        </div>
      </div>
      <div class="history-body">${itemsHtml || '<div class="empty-muted">无明细</div>'}</div>
    </div>`;
  }).join('');

  list.querySelectorAll('.history-head').forEach(head => {
    head.addEventListener('click', () => head.parentElement.classList.toggle('open'));
  });

  list.querySelectorAll('.hist-open-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      api('/api/open-explorer', { method: 'POST', body: { path: btn.dataset.path } });
    });
  });

  list.querySelectorAll('.hist-undo-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const res = await api('/api/organize/undo', { method: 'POST', body: { batchId: Number(btn.dataset.id) } });
        toast(`已撤销归档批次 #${res.batchId}，恢复 ${res.restored} 个文件`, 'success');
        loadHistory();
        refreshStatus();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

// ==================== 模块 4：规则配置 ====================
function renderSettings() {
  const s = state.settings;
  $('cfgVideoExts').value = s.videoExtensions || '';
  $('cfgCopyConflict').value = s.copyConflict || 'skip_same_size';
  $('cfgOrganizeConflict').value = s.organizeConflict || 'skip';
  $('cfgBufferMb').value = s.bufferSizeMb || '4';
  $('cfgTheme').value = s.theme || 'light';

  const list = $('profilesList');
  if (!state.profiles || state.profiles.length === 0) {
    list.innerHTML = `<div class="empty-muted">暂无常用方案，可在「同步工作台」底部点击「存为常用方案」</div>`;
    return;
  }
  list.innerHTML = state.profiles.map(p => `
    <div class="profile-item">
      <div class="flex-1">
        <strong>${esc(p.name)}</strong>
        <div class="profile-paths">${esc(p.source_dir)} → ${esc(p.target_dir)}</div>
      </div>
      <div style="display:flex;gap:6px">
        <button class="btn btn-xs btn-outline prof-load-btn" data-src="${esc(p.source_dir)}" data-tgt="${esc(p.target_dir)}">加载</button>
        <button class="btn btn-xs btn-danger-outline prof-del-btn" data-id="${p.id}">删除</button>
      </div>
    </div>
  `).join('');

  list.querySelectorAll('.prof-load-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      $('syncSourceInput').value = btn.dataset.src;
      $('syncTargetInput').value = btn.dataset.tgt;
      switchTab('sync');
      runSyncScan(false);
    });
  });

  list.querySelectorAll('.prof-del-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      await api(`/api/profiles/${btn.dataset.id}`, { method: 'DELETE' });
      toast('方案已删除');
      await refreshStatus();
      renderSettings();
    });
  });
}

$('cfgSaveBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/settings', {
      method: 'POST',
      body: {
        videoExtensions: $('cfgVideoExts').value.trim(),
        copyConflict: $('cfgCopyConflict').value,
        organizeConflict: $('cfgOrganizeConflict').value,
        bufferSizeMb: $('cfgBufferMb').value,
        theme: $('cfgTheme').value,
      },
    });
    state.settings = res.settings;
    document.documentElement.setAttribute('data-theme', state.settings.theme === 'dark' ? 'dark' : 'light');
    toast('规则配置已保存', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

// 初始化
refreshStatus();
initSSE();
setInterval(refreshStatus, 5000);
