/**
 * 后台 WSL 任务：把 wsl_sh 的长任务从「阻塞前台」变成「落盘 + 可轮询」。
 *
 * 为什么需要：wsl_sh 前台有 2 分钟阻塞上限（config.timeoutMs 默认 120000），
 * 长时间脚本/服务/编译一超时就被杀，且没有任何「跑完再取结果」的路径。
 *
 * 存储：每个任务一套文件，落在 state/jobs/
 *   <id>.json   元数据（distro/命令预览/pid/状态/退出码/文件路径/时间）
 *   <id>.out.log  stdout（子进程直接写文件描述符，不经内存）
 *   <id>.err.log  stderr
 * 任务用 detached + unref 启动，插件重启后仍活；状态用「pid 是否存活」跨进程判定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WSL_EXE, buildWslInvocation } from './wsl.js';
import { killTree } from './proc.js';
import { convertPath, shQuote } from './paths.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.dirname(HERE);
const JOB_DIR = path.join(PKG_ROOT, 'state', 'jobs');
const MAX_JOBS = 200;

function ensureDir() {
  try { fs.mkdirSync(JOB_DIR, { recursive: true }); } catch { /* ignore */ }
}

function metaPath(id) { return path.join(JOB_DIR, `${id}.json`); }
function outPath(id) { return path.join(JOB_DIR, `${id}.out.log`); }
function errPath(id) { return path.join(JOB_DIR, `${id}.err.log`); }

function newId() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${rand}`;
}

function readMeta(id) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
  } catch {
    return null;
  }
}

function writeMeta(meta) {
  try {
    fs.writeFileSync(metaPath(meta.id), JSON.stringify(meta, null, 2), 'utf8');
  } catch { /* ignore */ }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'EPERM') return true; // 存在但无权发信号
    return false;
  }
}

// 惰性刷新：running 但 pid 已死 → 视为结束（跨进程时拿不到退出码，标 unknown）
function refresh(meta) {
  if (!meta) return meta;
  if (meta.status === 'running' && !pidAlive(meta.runnerPid)) {
    meta.status = 'done';
    if (meta.exitCode == null) meta.exitCode = null;
    if (!meta.endedAt) meta.endedAt = new Date().toISOString();
    meta.endedBy = meta.endedBy || 'liveness';
    writeMeta(meta);
  }
  return meta;
}

function pruneOld() {
  try {
    const files = fs.readdirSync(JOB_DIR).filter((f) => f.endsWith('.json'));
    if (files.length < MAX_JOBS) return;
    const metas = files
      .map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(JOB_DIR, f), 'utf8')); } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => String(a.startedAt || '').localeCompare(String(b.startedAt || '')));
    const drop = metas.slice(0, Math.max(0, metas.length - MAX_JOBS + 10));
    for (const m of drop) {
      for (const p of [metaPath(m.id), outPath(m.id), errPath(m.id)]) {
        try { fs.unlinkSync(p); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function toWslPath(winPath, distro) {
  try {
    const conv = convertPath(winPath, { distro });
    if (conv && conv.wsl) return conv.wsl;
  } catch { /* ignore */ }
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(String(winPath));
  if (m) return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/[\\/]+/g, '/')}`;
  return String(winPath).replace(/\\/g, '/');
}

// 把 stdout/stderr 重定向塞进 bash 脚本体（args 最后一项），让 WSL 侧 shell 直接把
// 输出写到 Windows 盘上的文件。这样即使 wsl.exe 以 detached 启动（不继承父进程
// 句柄、实测继承的 fd 会丢成 0 字节），输出依然完整落盘。
function wrapWithRedirect(args, distro, outFile, errFile) {
  const outWsl = toWslPath(outFile, distro);
  const errWsl = toWslPath(errFile, distro);
  const body = String(args[args.length - 1]);
  const copy = args.slice(0, -1);
  copy.push(`{ ${body}\n} > ${shQuote(outWsl)} 2> ${shQuote(errWsl)}`);
  return copy;
}

/**
 * 启动一个后台 WSL 任务。参数与 runWsl 一致（command/script/cwd/user/env/loginShell/stdin 忽略）。
 * 返回任务元数据（含 id / runnerPid）。
 */
export async function startWslJob(opts = {}) {
  ensureDir();
  pruneOld();
  const { distro, args, cleanup } = await buildWslInvocation({
    distro: opts.distro,
    command: opts.command,
    script: opts.script,
    cwd: opts.cwd,
    user: opts.user,
    env: opts.env,
    loginShell: opts.loginShell !== false,
    maxInlineBytes: opts.maxInlineBytes,
  });
  const id = newId();
  if (!args) {
    const meta = {
      id,
      startedAt: new Date().toISOString(),
      status: 'failed',
      exitCode: -2,
      distro,
      command: opts.command || '',
      script: opts.script ? String(opts.script).slice(0, 400) : '',
      label: opts.label || '',
      cwd: opts.cwd || null,
      error: 'command 与 script 至少给一个',
      outFile: null,
      errFile: null,
    };
    writeMeta(meta);
    return meta;
  }
  if (!WSL_EXE) {
    const meta = {
      id,
      startedAt: new Date().toISOString(),
      status: 'failed',
      exitCode: -3,
      distro,
      command: opts.command || '',
      script: opts.script ? String(opts.script).slice(0, 400) : '',
      label: opts.label || '',
      cwd: opts.cwd || null,
      error: '没有 wsl.exe：这台机器没装 WSL',
      outFile: null,
      errFile: null,
    };
    writeMeta(meta);
    return meta;
  }

  const outFile = outPath(id);
  const errFile = errPath(id);
  // 不用父进程 fd 直连：detached 下继承的 stdout/stderr 会丢成 0 字节（实测）。
  // 改由 WSL 侧 shell 重定向到 /mnt/c/... 文件，「脱离父进程存活」与「输出落盘」同时成立。
  const jobArgs = wrapWithRedirect(args, distro, outFile, errFile);

  const meta = {
    id,
    startedAt: new Date().toISOString(),
    status: 'running',
    exitCode: null,
    distro,
    command: opts.command || '',
    script: opts.script ? String(opts.script).slice(0, 400) : '',
    label: opts.label || '',
    cwd: opts.cwd || null,
    user: opts.user || null,
    runnerPid: null,
    outFile,
    errFile,
  };

  let child;
  try {
    child = spawn(WSL_EXE, jobArgs, {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, WSL_UTF8: '1' },
    });
  } catch (error) {
    meta.status = 'failed';
    meta.exitCode = -4;
    meta.error = String((error && error.message) || error);
    writeMeta(meta);
    return meta;
  }

  meta.runnerPid = child.pid || null;
  writeMeta(meta);

  const cleanupOnce = () => {
    if (cleanup) {
      try { fs.unlinkSync(cleanup); } catch { /* ignore */ }
    }
  };

  child.on('error', (error) => {
    const m = readMeta(id) || meta;
    m.status = 'failed';
    m.exitCode = -5;
    m.error = String((error && error.message) || error);
    m.endedAt = new Date().toISOString();
    writeMeta(m);
    cleanupOnce();
  });

  child.on('exit', (code, signal) => {
    const m = readMeta(id) || meta;
    if (m.status === 'running') {
      m.status = 'done';
      m.exitCode = typeof code === 'number' ? code : null;
      if (signal) m.signal = signal;
      m.endedAt = new Date().toISOString();
      if (m.exitCode == null && signal) m.exitCode = -9;
      writeMeta(m);
    } else {
      // 已被 kill 标记
      if (m.endedAt == null) m.endedAt = new Date().toISOString();
      if (m.exitCode == null && typeof code === 'number') m.exitCode = code;
      writeMeta(m);
    }
    cleanupOnce();
  });

  // 让子进程脱离父的事件循环，父退出也不带走它
  try { child.unref(); } catch { /* ignore */ }

  return meta;
}

export function getJob(id) {
  const meta = readMeta(id);
  return refresh(meta);
}

export function listJobs() {
  ensureDir();
  let files = [];
  try {
    files = fs.readdirSync(JOB_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const metas = files
    .map((f) => {
      const m = readMeta(f.replace(/\.json$/, ''));
      return refresh(m);
    })
    .filter(Boolean)
    .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  return metas;
}

function tailFile(file, maxBytes) {
  try {
    const st = fs.statSync(file);
    const size = st.size;
    const len = Math.min(size, Number(maxBytes) || 65536);
    if (len <= 0) return { text: '', truncated: false };
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    const read = fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    let text = buf.subarray(0, read).toString('utf8');
    if (size - len > 0) {
      // 从中间截断可能切在多字节字符中间，去掉首个替换符
      text = text.replace(/^\uFFFD/, '');
    }
    return { text, truncated: size > len };
  } catch (error) {
    return { text: '', truncated: false, error: String((error && error.message) || error) };
  }
}

export function tailJob(id, opts = {}) {
  const meta = getJob(id);
  if (!meta) return { ok: false, error: `没有该任务：${id}` };
  const maxBytes = Number(opts.maxBytes) || 65536;
  const out = meta.outFile ? tailFile(meta.outFile, maxBytes) : { text: '', truncated: false };
  const err = meta.errFile ? tailFile(meta.errFile, maxBytes) : { text: '', truncated: false };
  return {
    ok: true,
    id,
    status: meta.status,
    exitCode: meta.exitCode,
    out: out.text,
    err: err.text,
    truncated: Boolean(out.truncated || err.truncated),
    outFile: meta.outFile,
    errFile: meta.errFile,
  };
}

export async function killJob(id) {
  const meta = getJob(id);
  if (!meta) return { ok: false, error: `没有该任务：${id}` };
  if (meta.status !== 'running') return { ok: true, already: true, status: meta.status };
  const pid = meta.runnerPid;
  if (!pid) return { ok: false, error: '任务没有记录 pid' };
  const res = await killTree(pid);
  meta.status = 'done';
  meta.killed = true;
  meta.endedAt = meta.endedAt || new Date().toISOString();
  if (meta.exitCode == null) meta.exitCode = -9;
  writeMeta(meta);
  return { ok: true, killed: true, pid, killResult: res };
}

export { JOB_DIR };
