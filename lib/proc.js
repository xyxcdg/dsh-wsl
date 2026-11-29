/**
 * 进程执行层：异步 spawn + 智能解码 + 超时杀进程树。
 *
 * 三条硬教训（本机实测，写死在实现里）：
 *  1) 绝不用 execSync/spawnSync —— 宿主是 GUI 进程，同步等外部命令会把界面冻住
 *     （历史事故：15 分钟自愈里 3 次同步 powershell = 主线程卡 10 秒）。
 *  2) spawn 必须挂 'error' 监听，否则 ENOENT 会变成 uncaughtException 把宿主带走。
 *  3) wsl.exe / 老 PowerShell 的输出可能是 UTF-16LE，直接 toString('utf8') 会得到
 *     NUL 交错的乱码（不是报错，是静默乱码）——必须按 BOM 与零字节比例判编码。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function decodeOutput(buf) {
  if (!buf || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.toString('utf16le', 2);
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // UTF-16BE：Node 无内建，手工换字节序
    const swapped = Buffer.from(buf.slice(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  const n = Math.min(buf.length, 4096);
  let nul = 0;
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) nul += 1;
  if (n > 0 && nul / n > 0.25) {
    return buf.toString('utf16le').replace(/^\uFEFF/, '');
  }
  let s = buf.toString('utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s;
}

export function killTree(pid) {
  if (!pid) return;
  try {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      detached: false,
    });
    killer.on('error', () => {});
  } catch {
    /* 尽力而为：杀不掉也不能让调用方崩 */
  }
}

/**
 * 跑一个进程，永远 resolve（不 reject），把失败编码进结果里。
 * @returns {Promise<{code:number, out:string, err:string, ms:number, killed?:boolean, spawnError?:boolean, signal?:string}>}
 */
export function runProcess(file, args, options = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const env = { ...process.env, ...(options.env || {}) };
    // 让外部命令按 UTF-8 输出（PowerShell / 部分 Unix 工具读这个）
    env.PYTHONIOENCODING = env.PYTHONIOENCODING || 'utf-8';
    const stdout = [];
    const stderr = [];
    let settled = false;
    let killed = false;
    let timer = null;

    const finish = (code, extra = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        code: typeof code === 'number' ? code : -1,
        out: decodeOutput(Buffer.concat(stdout)),
        err: decodeOutput(Buffer.concat(stderr)),
        ms: Date.now() - started,
        ...(killed ? { killed: true } : {}),
        ...extra,
      });
    };

    let child;
    try {
      child = spawn(file, args, {
        cwd: options.cwd && fs.existsSync(options.cwd) ? options.cwd : undefined,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish(-1, { spawnError: true, err: String((error && error.message) || error) });
      return;
    }

    child.stdout.on('data', (d) => stdout.push(d));
    child.stderr.on('data', (d) => stderr.push(d));
    child.on('error', (error) => {
      finish(-1, { spawnError: true, err: String((error && error.message) || error) });
    });
    child.on('close', (code, signal) => {
      finish(code == null ? -1 : code, signal ? { signal: String(signal) } : {});
    });

    if (options.stdin != null && options.stdin !== '') {
      try {
        child.stdin.write(String(options.stdin));
        child.stdin.end();
      } catch {
        try { child.stdin.end(); } catch { /* ignore */ }
      }
    } else {
      try { child.stdin.end(); } catch { /* ignore */ }
    }

    const timeout = Number(options.timeoutMs) || 0;
    if (timeout > 0) {
      timer = setTimeout(() => {
        killed = true;
        killTree(child.pid);
        // 兜底：taskkill 没生效就直接 kill 句柄
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 1500);
        finish(-9, { err: (decodeOutput(Buffer.concat(stderr)) + `\n[超时 ${timeout}ms，已终止进程树]`).trim() });
      }, timeout);
    }
  });
}

/** 找一个可执行文件：绝对路径候选 → PATH 探测 */
export function findExecutable(candidates, names = []) {
  const list = [...candidates].filter(Boolean);
  for (const candidate of list) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';');
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const name of names) {
    for (const dir of dirs) {
      if (!dir) continue;
      const base = path.join(dir, name);
      for (const ext of ['', ...exts]) {
        try {
          if (fs.existsSync(base + ext)) return base + ext;
        } catch { /* ignore */ }
      }
    }
  }
  return null;
}

export const IS_WINDOWS = process.platform === 'win32';

export function osFacts() {
  return {
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    hostname: os.hostname(),
    totalMemMB: Math.round(os.totalmem() / 1048576),
    freeMemMB: Math.round(os.freemem() / 1048576),
    cpus: os.cpus().length,
    home: os.homedir(),
    tmp: os.tmpdir(),
  };
}
