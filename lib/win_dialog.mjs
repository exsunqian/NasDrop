import { execFile } from 'node:child_process';
import fs from 'node:fs';

export function pickFolderDialog(title = '选择文件夹', initialDir = '') {
  return new Promise((resolve) => {
    const safeTitle = title.replace(/'/g, "''");
    const safeInit = initialDir && fs.existsSync(initialDir) ? initialDir.replace(/'/g, "''") : '';
    const psScript = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object System.Windows.Forms.Form
$form.TopMost = $true
$form.StartPosition = 'CenterScreen'
$form.ShowInTaskbar = $false
$form.Width = 1
$form.Height = 1
$form.Opacity = 0
$form.Show()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '${safeTitle}'
$dialog.UseDescriptionForTitle = $true
${safeInit ? `$dialog.SelectedPath = '${safeInit}'` : ''}
$result = $dialog.ShowDialog($form)
$form.Close()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dialog.SelectedPath
}
`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
      (err, stdout) => {
        if (err) return resolve({ cancelled: true, path: '' });
        const picked = (stdout || '').trim();
        resolve({ cancelled: !picked, path: picked });
      }
    );
  });
}

export function openInExplorer(targetPath) {
  if (!targetPath) return false;
  const resolved = targetPath;
  let args;
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    args = [`/select,${resolved}`];
  } else {
    args = [resolved];
  }
  execFile('explorer.exe', args, { windowsHide: true }, () => {});
  return true;
}
