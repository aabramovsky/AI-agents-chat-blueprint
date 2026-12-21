// Upgrade only. An older command can be between its last state lock and its
// final write. Look for the installation's own runtime, without reading command
// lines or sending signals. This does not cover a separately supplied runtime.
import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync, readdirSync, realpathSync, statSync } from 'node:fs';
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

function linuxExecutable(dir) {
  try { return readlinkSync(dir+'/exe'); }
  catch (error) {
    if (error.code!=='EACCES' && error.code!=='EPERM') throw error;
    // Some same-user services disallow reading exe. Our bundled commands
    // run as node and do not change their task name. Never infer a path
    // from comm: a possible Node with an inaccessible exe must block.
    const name = readFileSync(dir+'/comm','utf8').trim();
    if (/^[\w.()+-]+$/.test(name) && !/node|^MainThread$/i.test(name)) return null;
    throw error;
  }
}

function linux() {
  const uid = process.getuid(), rows = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const dir = '/proc/'+name;
    try {
      if (statSync(dir).uid !== uid) continue;
      const link = linuxExecutable(dir);
      if (!link) continue;
      const file = link.replace(/ \(deleted\)$/, '');
      if (path.basename(file)==='node' || Number(name)===process.pid)
        rows.push({pid:Number(name),file,deleted:file!==link});
    } catch (error) {
      if (error.code!=='ENOENT' && error.code!=='ESRCH') {
        error.runtimePid = Number(name);
        throw error;
      }
    }
  }
  return rows;
}

function darwin() {
  const text = execFileSync('/bin/ps',['-ww','-U',String(process.getuid()),'-o','pid=,comm='],options);
  const rows = text.split('\n').flatMap(line=>{
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    return match && (path.basename(match[2])==='node' || Number(match[1])===process.pid)
      ? [{pid:Number(match[1]),file:match[2]}] : [];
  });
  // ps may report just "node" for a launch via PATH. Ask only for text
  // images of those PIDs, in one call. Do not guess using our own PATH.
  const unknown = new Map(rows.filter(row=>!path.isAbsolute(row.file)).map(row=>[row.pid,row]));
  if (unknown.size) {
    const images = execFileSync('/usr/sbin/lsof',
      ['-nP','-a','-p',[...unknown.keys()].join(','),'-d','txt','-F0pfn'],options);
    let row;
    for (const record of images.split('\0\n')) {
      if (record.startsWith('p')) row = unknown.get(Number(record.slice(1)));
      else if (row && record.startsWith('ftxt\0')) {
        // Additional txt entries may be mapped libraries. Require the
        // initial image to be Node and reject competing Node paths.
        const file = record.startsWith('ftxt\0n') ? record.slice(6) : '';
        if (path.isAbsolute(row.file) && path.basename(file)!=='node') continue;
        if (!path.isAbsolute(file) || path.basename(file)!=='node' || (path.isAbsolute(row.file) && row.file!==file)) {
          throw Object.assign(new Error('Missing or ambiguous Node image'),{runtimePid:row.pid});
        }
        row.file = file;
      }
    }
  }
  return rows;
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
    const selected = installationEntry(target,previous.node);
    // Only the managed Linux runtime may have been unlinked while in use.
    // canonicalPath keeps missing components but rejects dangling symlinks.
    runtime = process.platform === 'linux' && previous.node.startsWith('.local/runtime/')
      ? canonicalPath(selected) : executable(selected);
    bundled = canonicalPath(path.join(target,'.local','runtime'));
    rows = inspect();
    for (const row of rows) {
      inspecting = row.pid;
      // /proc already gives the resolved path. A deleted image may be gone
      // or the same name may now refer to a different executable.
      if (row.deleted && path.isAbsolute(row.file)) continue;
      row.file = executable(row.file);
    }
    inspecting = process.pid;
    if (!rows.some(row=>row.pid===process.pid && sameInstallationPath(row.file,executable(process.execPath)))) {
      throw new Error('Incomplete process list');
    }
  } catch (cause) {
    inspecting ??= cause.runtimePid;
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
