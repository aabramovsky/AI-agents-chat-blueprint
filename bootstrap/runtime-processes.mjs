// Upgrade only. An older command can be between its last state lock and its
// final write. Look for the installation's own runtime, without reading command
// lines or sending signals. This does not cover a separately supplied runtime.
import { execFileSync } from 'node:child_process';
import { readlinkSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { canonicalPath, installationEntry, sameInstallationPath } from '../src/editor/installation-context.mjs';

const options = { windowsHide: true, timeout: 10000, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] };

function windows() {
  const shell = path.join(process.env.SystemRoot || 'C:/Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
  const query = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $rows = @(Get-Process -Name node | ForEach-Object {
      $file = $_.Path
      if (-not $_.HasExited) { [pscustomobject]@{pid=$_.Id; file=$file} }
    })
    ConvertTo-Json -InputObject $rows -Compress
  `;
  return JSON.parse(execFileSync(shell, ['-NoProfile','-NonInteractive','-Command',query], options));
}

function linux() {
  const uid = process.getuid(), rows = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const dir = '/proc/'+name;
    try {
      if (statSync(dir).uid !== uid) continue;
      const file = readlinkSync(dir+'/exe');
      if (path.basename(file)==='node' || Number(name)===process.pid) rows.push({pid:Number(name),file});
    } catch (error) {
      if (error.code!=='ENOENT' && error.code!=='ESRCH') throw error;
    }
  }
  return rows;
}

function darwin() {
  const text = execFileSync('/bin/ps',['-ww','-U',String(process.getuid()),'-o','pid=,comm='],options);
  return text.split('\n').flatMap(line=>{
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    return match && (path.basename(match[2])==='node' || Number(match[1])===process.pid)
      ? [{pid:Number(match[1]),file:match[2]}] : [];
  });
}

export function assertRuntimeIdle(target, previous) {
  // A junction in the launch path survives Get-Process. Resolve each distinct
  // spelling once per inspection, including the installer itself.
  const resolved = new Map();
  function executable(file) {
    if (!file || !path.isAbsolute(file)) throw new Error('Missing executable path');
    if (!resolved.has(file)) resolved.set(file,realpathSync.native(file));
    return resolved.get(file);
  }
  let rows, runtime, bundled, inspecting;
  try {
    const inspect = { win32:windows, linux, darwin }[process.platform];
    runtime = executable(installationEntry(target,previous.node));
    bundled = canonicalPath(path.join(target,'.local','runtime'));
    rows = inspect();
    for (const row of rows) {
      inspecting = row.pid;
      row.file = executable(row.file);
    }
    inspecting = process.pid;
    if (!rows.some(row=>row.pid===process.pid && sameInstallationPath(row.file,executable(process.execPath)))) {
      throw new Error('Incomplete process list');
    }
  } catch (cause) {
    const detail = inspecting ? ' (PID '+inspecting+')' : '';
    throw new Error('Cannot verify that the previous Agents Chat runtime has stopped'+detail+'. Retry the update after checking local processes.',{cause});
  }
  const busy = rows.filter(({pid,file})=>{
    if (pid===process.pid) return false;
    const relative = path.relative(bundled,file);
    return sameInstallationPath(file,runtime) || (!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep));
  });
  if (busy.length) {
    const error = new Error('Agents Chat is still running (PID '+busy.map(p=>p.pid).join(', ')+'). '
      +'Finish the commands, close the Editor and guest listeners, then retry the update.');
    error.code='ACHAT_RUNTIME_BUSY';
    error.pids=busy.map(p=>p.pid);
    throw error;
  }
}
