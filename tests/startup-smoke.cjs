/* Exercise the real launcher and its native Windows window, without Playwright. */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const nativeDefinitions = `
using System;
using System.Runtime.InteropServices;
public static class StillframeStartupProbe {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr handle, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);
}`;

function command(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`${file} exited ${code}: ${stderr || stdout}`));
      else resolve(stdout.trim());
    });
  });
}

function powershell(script) {
  // UTF-16 encoding avoids shell interpolation and quoting of native probe code.
  return command('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
}

async function withTimeout(promise, milliseconds, fallback) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), milliseconds); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function inspectLauncherChild(launcherPid) {
  assert.ok(Number.isSafeInteger(launcherPid) && launcherPid > 0);
  const output = await powershell(`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${nativeDefinitions}
'@
$childIds = @(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${launcherPid}' | ForEach-Object { [int]$_.ProcessId })
$records = @(foreach ($childId in $childIds) {
  $child = Get-Process -Id $childId -ErrorAction SilentlyContinue
  if ($null -eq $child) { continue }
  $child.Refresh()
  $handle = $child.MainWindowHandle
  $rect = New-Object StillframeStartupProbe+RECT
  $hasRect = $false
  if ($handle -ne [IntPtr]::Zero) { $hasRect = [StillframeStartupProbe]::GetWindowRect($handle, [ref]$rect) }
  [ordered]@{
    pid = $child.Id
    title = $child.MainWindowTitle
    handle = $handle.ToInt64()
    visible = [StillframeStartupProbe]::IsWindowVisible($handle)
    minimized = [StillframeStartupProbe]::IsIconic($handle)
    responding = $child.Responding
    width = $(if ($hasRect) { $rect.Right - $rect.Left } else { 0 })
    height = $(if ($hasRect) { $rect.Bottom - $rect.Top } else { 0 })
  }
})
ConvertTo-Json -Compress -InputObject @($records)
`);
  const result = JSON.parse(output);
  return Array.isArray(result) ? result : [result];
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('Native Windows startup smoke skipped on this platform.');
    return;
  }
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'stillframe-startup-'));
  const userDataDirectory = path.join(temporaryDirectory, 'user-data');
  let launcher;
  let launcherOutput = '';
  let exited;
  try {
    launcher = spawn(process.execPath, [path.join(root, 'scripts', 'start.cjs')], {
      cwd: root,
      env: { ...process.env, STILLFRAME_USER_DATA: userDataDirectory },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true, // Hide only this console helper; start.cjs controls the GUI.
    });
    launcher.stdout.on('data', (data) => { launcherOutput += data; });
    launcher.stderr.on('data', (data) => { launcherOutput += data; });
    let launcherError;
    launcher.on('error', (error) => { launcherError = error; });
    exited = new Promise((resolve) => launcher.on('close', (code) => resolve(code)));
    const deadline = Date.now() + 20000;
    let observed = [];
    let organizer;
    while (Date.now() < deadline) {
      if (launcherError) throw launcherError;
      if (launcher.exitCode !== null) throw new Error(`Launcher exited before a visible native window: ${launcher.exitCode}\n${launcherOutput}`);
      observed = await inspectLauncherChild(launcher.pid);
      organizer = observed.find((window) => window.title.includes('Stillframe') && window.handle !== 0
        && window.visible && !window.minimized && window.responding && window.width >= 900 && window.height >= 640);
      if (organizer) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(organizer, `The real launcher must show a responsive native Stillframe window. Observed: ${JSON.stringify(observed)}\n${launcherOutput}`);
    await fs.access(userDataDirectory);
    console.log(`Native launcher ready: ${JSON.stringify(organizer)}`);
    if (launcherOutput.trim()) console.log(launcherOutput.trim());

    // WM_CLOSE targets only the window discovered under our own launcher PID.
    await powershell(`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${nativeDefinitions}
'@
if (-not [StillframeStartupProbe]::PostMessage([IntPtr]${organizer.handle}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Could not close the test window.' }
`);
    const closeResult = await withTimeout(exited, 10000, 'timeout');
    assert.equal(closeResult, 0, 'Closing the organizer must exit the actual launcher successfully');
    console.log('Startup smoke passed: real launcher, visible native GUI, responsive window, and clean close.');
  } finally {
    // Only the launcher created here and its descendants may be stopped.
    if (launcher && launcher.exitCode === null && launcher.pid) {
      await command('taskkill.exe', ['/PID', String(launcher.pid), '/T', '/F']).catch(() => {});
      if (exited) await withTimeout(exited, 2000, 'timeout');
    }
    const resolved = path.resolve(temporaryDirectory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('stillframe-startup-'));
    await fs.rm(resolved, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
