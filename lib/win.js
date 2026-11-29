/**
 * Windows 侧执行层。
 *
 * 关键点：
 *  - PowerShell 用 -EncodedCommand（base64 UTF-16LE）：零转义，中文/引号/换行都不会碎。
 *  - 输出编码先钉成 UTF-8：PS 5.1 默认按控制台代码页输出，被管道捕获时中文变 ?。
 *  - 优先 pwsh（7+），退回 Windows PowerShell 5.1，再退回 cmd。
 *  - 一切异步，超时杀进程树（GUI 宿主不能被同步等待冻住）。
 */
import path from 'node:path';
import { runProcess, findExecutable, IS_WINDOWS } from './proc.js';
import { cmdQuote } from './paths.js';

const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';

export const POWERSHELL = IS_WINDOWS
  ? {
      pwsh:
        findExecutable(
          [
            path.join(process.env.LOCALAPPDATA || '', 'Programs', 'pwsh', 'pwsh.exe'),
            'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
          ],
          ['pwsh'],
        ) || null,
      powershell:
        findExecutable([path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')], ['powershell']) ||
        null,
      cmd: findExecutable([path.join(SYSTEM_ROOT, 'System32', 'cmd.exe')], ['cmd']) || null,
    }
  : { pwsh: null, powershell: null, cmd: null };

export function pickShell(preferred) {
  if (preferred === 'pwsh' && POWERSHELL.pwsh) return { kind: 'pwsh', exe: POWERSHELL.pwsh };
  if (preferred === 'powershell' && POWERSHELL.powershell) return { kind: 'powershell', exe: POWERSHELL.powershell };
  if (preferred === 'cmd' && POWERSHELL.cmd) return { kind: 'cmd', exe: POWERSHELL.cmd };
  if (POWERSHELL.pwsh) return { kind: 'pwsh', exe: POWERSHELL.pwsh };
  if (POWERSHELL.powershell) return { kind: 'powershell', exe: POWERSHELL.powershell };
  if (POWERSHELL.cmd) return { kind: 'cmd', exe: POWERSHELL.cmd };
  return { kind: 'none', exe: null };
}

/** PowerShell 脚本前置：强制 UTF-8 进出，尽量少噪声 */
const PS_PRELUDE = [
  '$ErrorActionPreference = "Continue"',
  'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}',
  'try { $OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}',
  'try { $ProgressPreference = "SilentlyContinue" } catch {}',
].join('; ');

export function encodePowerShell(script) {
  const withPrelude = `${PS_PRELUDE}; ${script}`;
  return Buffer.from(withPrelude, 'utf16le').toString('base64');
}

/** 探测一条命令是否存在（which / Get-Command 的轻量版） */
export async function whichCommand(name, options = {}) {
  if (!IS_WINDOWS) return null;
  const res = await runProcess(POWERSHELL.cmd || 'cmd.exe', ['/d', '/s', '/c', `where ${cmdQuote(name)}`], {
    timeoutMs: options.timeoutMs || 10_000,
  });
  if (res.code !== 0) return null;
  return res.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || null;
}

/**
 * 在 Windows 侧执行。
 * @param {object} opts
 *   script  : PowerShell 脚本（推荐；自动 base64）
 *   command : 原生命令行（shell='cmd' 时走 cmd /c）
 *   shell   : 'auto' | 'pwsh' | 'powershell' | 'cmd' | 'direct'
 *   file/args: shell='direct' 时直接 spawn
 *   cwd, timeoutMs, env, stdin
 */
export async function runWin(opts = {}) {
  if (!IS_WINDOWS) {
    return { ok: false, code: -1, out: '', err: '宿主不是 Windows，win_exec 不可用', ms: 0, shell: 'none' };
  }
  const shell = opts.shell || 'auto';
  const started = Date.now();

  if (shell === 'direct') {
    if (!opts.file) {
      return { ok: false, code: -2, out: '', err: 'shell=direct 时必须给 file', ms: 0, shell };
    }
    const res = await runProcess(opts.file, Array.isArray(opts.args) ? opts.args : [], {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs || 120_000,
      env: opts.env,
      stdin: opts.stdin,
    });
    return { ...res, ok: res.code === 0, shell: 'direct', exe: opts.file };
  }

  if (shell === 'cmd') {
    const picked = pickShell('cmd');
    if (!picked.exe) return { ok: false, code: -1, out: '', err: 'cmd.exe 不存在', ms: 0, shell: 'cmd' };
    const cmdline = opts.script != null && opts.command == null ? String(opts.script) : String(opts.command || '');
    // cmd /d /s /c "整条命令" —— 最外层引号由 /s 语义处理
    const res = await runProcess(picked.exe, ['/d', '/s', '/c', cmdline], {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs || 120_000,
      env: opts.env,
      stdin: opts.stdin,
    });
    return { ...res, ok: res.code === 0, shell: 'cmd', exe: picked.exe };
  }

  const picked = pickShell(shell === 'auto' ? null : shell);
  if (!picked.exe) {
    return { ok: false, code: -1, out: '', err: '找不到 powershell/pwsh/cmd', ms: 0, shell: 'none' };
  }
  const body =
    opts.script != null && String(opts.script).length > 0
      ? String(opts.script)
      : String(opts.command || '');
  if (!body.trim()) {
    return { ok: false, code: -2, out: '', err: 'script 与 command 至少给一个', ms: 0, shell: picked.kind };
  }
  const encoded = encodePowerShell(body);
  // -OutputFormat Text：不加这一条时 pwsh/PowerShell 会把被重定向的 stderr 写成 CLIXML
  // （#< CLIXML ... <Objs ...>），错误文本夹在 XML 里，调用方要解一遍才知道说了什么。
  const common = ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded];
  const args = picked.kind === 'pwsh'
    ? common
    : ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
  const res = await runProcess(picked.exe, args, {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs || 120_000,
    env: opts.env,
    stdin: opts.stdin,
  });
  return { ...res, ok: res.code === 0, shell: picked.kind, exe: picked.exe, ms: Date.now() - started };
}

/** Windows 侧最小体检：给 agent 判断「我能不能在这边干活」 */
export async function winStatus() {
  const picked = pickShell(null);
  const res = await runWin({
    script: [
      '$o = [ordered]@{}',
      '$o.shell = $PSVersionTable.PSVersion.ToString()',
      '$o.edition = (Get-Command powershell -ErrorAction SilentlyContinue) ? "desktop" : "core"',
      '$o.cwd = (Get-Location).Path',
      '$o.user = "$env:USERDOMAIN\\$env:USERNAME"',
      '$o.os = (Get-CimInstance Win32_OperatingSystem).Caption',
      '$o.osVersion = [System.Environment]::OSVersion.Version.ToString()',
      '$o.arch = $env:PROCESSOR_ARCHITECTURE',
      '$o.elevated = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
      '$o.consoleCp = [Console]::OutputEncoding.WebName',
      '$o.computer = $env:COMPUTERNAME',
      '$o | ConvertTo-Json -Compress',
    ].join('\n'),
    timeoutMs: 25_000,
  });
  let info = null;
  try { info = JSON.parse(res.out.trim().split(/\r?\n/).filter(Boolean).pop()); } catch { /* ignore */ }
  return {
    ok: res.ok && Boolean(info),
    shell: { preferred: picked.kind, exe: picked.exe, pwsh: POWERSHELL.pwsh, powershell: POWERSHELL.powershell, cmd: POWERSHELL.cmd },
    info,
    err: res.ok ? null : res.err.trim().slice(0, 400),
    ms: res.ms,
  };
}
