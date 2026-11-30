/**
 * 跨端文件桥：同一份文件在 Windows 与 WSL 两个视角下的读写、搬运、校验。
 *
 * 为什么不用「直接用 bash 的 cp」：宿主在 Windows，Node 的 fs 能同时打开
 *   C:\Users\x\a.txt         （Windows 本地）
 *   \\wsl$\Ubuntu\home\x\a  （WSL 原生盘，经 9p）
 * 所以文件操作统一在宿主侧做，路径先转成 Windows 形式；只有需要执行权限、
 * inotify、或性能敏感的大批量操作时才下沉到 WSL 内部。
 *
 * 三个必须显式处理的东西（在本机都真出过事）：
 *  1) 行尾：CRLF 的 .sh 在 WSL 里报 `bad interpreter: /bin/bash^M`
 *  2) BOM：带 BOM 的 .json / .yml 会被解析器拒或首行注释失效
 *  3) 权限：Windows 写出来的 .sh 没有 +x，chmod 在 /mnt/c 上也不生效（9p metadata 未开）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { convertPath, detectPathKind } from './paths.js';
import { runWsl, resolveDistro } from './wsl.js';
import { defaultDistroSync, FALLBACK_DISTRO } from './distro.js';

const SAMPLE_BYTES = 131072;

/** 把任意一侧的路径解析成「宿主可打开的 Windows 路径」 */
export function hostPath(input, options = {}) {
  const distro = options.distro || defaultDistroSync() || FALLBACK_DISTRO;
  const conv = convertPath(input, { distro });
  if (conv.kind === 'wsl-tilde') {
    return { ...conv, host: null, error: '~ 路径依赖发行版用户，请给绝对路径（如 /root/x 或 /home/ubuntu/x）' };
  }
  if (conv.kind === 'relative') {
    const base = options.baseCwd || process.cwd();
    const abs = path.resolve(base, input);
    const again = convertPath(abs, { distro });
    return { ...again, host: again.win, original: input };
  }
  return { ...conv, host: conv.win };
}

function detectEol(buf) {
  const n = Math.min(buf.length, SAMPLE_BYTES);
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < n; i += 1) {
    if (buf[i] === 0x0a) {
      if (i > 0 && buf[i - 1] === 0x0d) crlf += 1;
      else lf += 1;
    }
  }
  if (crlf && lf) return { eol: 'mixed', crlf, lf };
  if (crlf) return { eol: 'crlf', crlf, lf };
  if (lf) return { eol: 'lf', crlf, lf };
  return { eol: 'none', crlf, lf };
}

function hasBom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function isProbablyBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

/** 文件体检：两端路径 + 存在性 + 大小 + 行尾 + BOM + 权限 */
export async function inspect(input, options = {}) {
  const resolved = hostPath(input, options);
  const out = {
    input,
    kind: resolved.kind,
    win: resolved.win,
    wsl: resolved.wsl,
    note: resolved.note || '',
    exists: false,
  };
  if (!resolved.host) {
    out.error = resolved.error || '无法解析为宿主路径';
    return out;
  }
  try {
    const st = fs.statSync(resolved.host);
    out.exists = true;
    out.isDirectory = st.isDirectory();
    out.sizeBytes = st.size;
    out.sizeHuman = st.isDirectory() ? null : humanSize(st.size);
    out.mtime = st.mtime.toISOString();
    out.mode = '0' + (st.mode & 0o777).toString(8);
  } catch (error) {
    out.error = String((error && error.code) || (error && error.message) || error);
    return out;
  }
  if (!out.isDirectory && out.sizeBytes <= 64 * 1024 * 1024) {
    try {
      const fd = fs.openSync(resolved.host, 'r');
      const buf = Buffer.alloc(Math.min(out.sizeBytes, SAMPLE_BYTES));
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const slice = buf.subarray(0, read);
      out.binary = isProbablyBinary(slice);
      out.bom = hasBom(slice);
      if (!out.binary) Object.assign(out, detectEol(slice));
    } catch { /* 读不了就只给 stat */ }
  }
  // WSL 原生路径的 +x 位从 Windows 侧看不准，额外回问一次（仅在需要时）
  if (options.checkExec && resolved.kind !== 'win' && resolved.kind !== 'wsl-mount' && resolved.wsl) {
    const res = await runWsl({
      distro: options.distro,
      loginShell: false,
      timeoutMs: 15_000,
      script: `[ -x ${JSON.stringify(resolved.wsl)} ] && echo exec=1 || echo exec=0`,
    });
    out.executable = res.out.includes('exec=1');
  }
  return out;
}

export function humanSize(bytes) {
  if (!Number.isFinite(bytes)) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${Math.round(value * 100) / 100}${units[i]}`;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let read = 0;
    do {
      read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read > 0) hash.update(buf.subarray(0, read));
    } while (read > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export async function hashFile(input, options = {}) {
  const resolved = hostPath(input, options);
  if (!resolved.host) return { ok: false, error: resolved.error };
  try {
    const st = fs.statSync(resolved.host);
    if (st.isDirectory()) return { ok: false, error: '是目录，不能算单文件哈希' };
    return {
      ok: true,
      path: resolved.win,
      wsl: resolved.wsl,
      sizeBytes: st.size,
      sha256: sha256File(resolved.host),
    };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

/**
 * 读文本（带行尾/BOM 归一选项）。
 * @param {object} opts { maxBytes, eol:'keep'|'lf'|'crlf', stripBom }
 */
export async function readText(input, options = {}) {
  const resolved = hostPath(input, options);
  if (!resolved.host) return { ok: false, error: resolved.error };
  const maxBytes = Number(options.maxBytes) || 2 * 1024 * 1024;
  const offset = Math.max(0, Number(options.offset) || 0);
  let buf;
  let totalBytes = 0;
  try {
    const st = fs.statSync(resolved.host);
    if (st.isDirectory()) return { ok: false, error: '是目录' };
    totalBytes = st.size;
    if (offset >= totalBytes) {
      buf = Buffer.alloc(0);
    } else if (totalBytes - offset > maxBytes) {
      const fd = fs.openSync(resolved.host, 'r');
      buf = Buffer.alloc(maxBytes);
      const read = fs.readSync(fd, buf, 0, maxBytes, offset);
      fs.closeSync(fd);
      buf = buf.subarray(0, read);
    } else {
      const fd = fs.openSync(resolved.host, 'r');
      buf = Buffer.alloc(totalBytes - offset);
      const read = fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      buf = buf.subarray(0, read);
    }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
  const meta = { bom: hasBom(buf), ...detectEol(buf), binary: isProbablyBinary(buf) };
  let text = buf.toString('utf8');
  if (meta.bom) text = text.replace(/^\uFEFF/, '');
  const eol = options.eol || 'keep';
  if (eol === 'lf') text = text.replace(/\r\n/g, '\n');
  if (eol === 'crlf') text = text.replace(/\r?\n/g, '\r\n');
  const nextOffset = offset + buf.length;
  return {
    ok: true,
    path: resolved.win,
    wsl: resolved.wsl,
    sizeBytes: buf.length,
    totalBytes,
    offset,
    nextOffset,
    hasMore: nextOffset < totalBytes,
    ...meta,
    text,
  };
}

/**
 * 写文本（自动建父目录；可选 eol / bom / +x）。
 * @param {object} opts { eol:'keep'|'lf'|'crlf', bom:boolean, mode, executable:boolean }
 */
export async function writeText(input, text, options = {}) {
  // 关键防呆：text 缺失（undefined/null）绝不当空串写下去 —— 那会把文件清空且看起来"成功"
  if (text === undefined || text === null) {
    return { ok: false, error: 'text 缺失：要清空文件请显式传空字符串 ""，否则会静默写空' };
  }
  if (typeof text !== 'string' && typeof text !== 'number' && typeof text !== 'boolean') {
    return { ok: false, error: `text 类型不支持：${typeof text}（请传字符串）` };
  }
  const resolved = hostPath(input, options);
  if (!resolved.host) return { ok: false, error: resolved.error };
  let body = String(text == null ? '' : text);
  const eol = options.eol || 'lf';
  if (eol === 'lf') body = body.replace(/\r\n/g, '\n');
  if (eol === 'crlf') body = body.replace(/\r?\n/g, '\r\n');
  const bom = options.bom === true;
  try {
    fs.mkdirSync(path.dirname(resolved.host), { recursive: true });
    let backup = null;
    if (fs.existsSync(resolved.host)) {
      backup = `${resolved.host}.bak-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}`;
      try { fs.copyFileSync(resolved.host, backup); } catch { backup = null; }
    }
    fs.writeFileSync(resolved.host, (bom ? '\uFEFF' : '') + body, 'utf8');
    let executable = null;
    if (options.executable && resolved.wsl && resolved.kind !== 'win') {
      const r = await runWsl({
        distro: options.distro,
        loginShell: false,
        timeoutMs: 15_000,
        script: `chmod +x ${JSON.stringify(resolved.wsl)} 2>&1; [ -x ${JSON.stringify(resolved.wsl)} ] && echo exec=1 || echo exec=0`,
      });
      executable = r.out.includes('exec=1');
    }
    const st = fs.statSync(resolved.host);
    return {
      ok: true,
      path: resolved.win,
      wsl: resolved.wsl,
      bytes: st.size,
      eolApplied: eol,
      bom,
      backup,
      ...(executable != null ? { executable } : {}),
    };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

/**
 * 搬运：两端任意路径 → 两端任意路径。
 * 同侧用宿主流式复制；跨端也走宿主（9p 由 Windows 侧承担），并可选行尾归一。
 */
export async function copyFile(src, dst, options = {}) {
  const from = hostPath(src, options);
  const to = hostPath(dst, options);
  if (!from.host) return { ok: false, error: `源路径无法解析：${from.error}` };
  if (!to.host) return { ok: false, error: `目标路径无法解析：${to.error}` };
  let st;
  try { st = fs.statSync(from.host); } catch (error) {
    return { ok: false, error: `源不存在：${String((error && error.message) || error)}` };
  }
  if (st.isDirectory()) return { ok: false, error: '源是目录：请逐个文件搬运（或先打包）' };
  try {
    fs.mkdirSync(path.dirname(to.host), { recursive: true });
    const eol = options.eol || 'keep';
    if (eol === 'keep') {
      fs.copyFileSync(from.host, to.host);
    } else {
      const buf = fs.readFileSync(from.host);
      if (isProbablyBinary(buf)) {
        fs.writeFileSync(to.host, buf);
      } else {
        let text = buf.toString('utf8').replace(/^\uFEFF/, '');
        if (eol === 'lf') text = text.replace(/\r\n/g, '\n');
        if (eol === 'crlf') text = text.replace(/\r?\n/g, '\r\n');
        fs.writeFileSync(to.host, text, 'utf8');
      }
    }
    const srcHash = sha256File(from.host);
    const dstHash = sha256File(to.host);
    return {
      ok: srcHash === dstHash,
      from: { win: from.win, wsl: from.wsl, sha256: srcHash },
      to: { win: to.win, wsl: to.wsl, sha256: dstHash },
      bytes: fs.statSync(to.host).size,
      converted: eol !== 'keep',
      note: srcHash === dstHash ? '两端字节一致' : '两端字节不一致（做了行尾转换即为预期）',
    };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

export async function listDir(input, options = {}) {
  const resolved = hostPath(input, options);
  if (!resolved.host) return { ok: false, error: resolved.error };
  try {
    const entries = fs.readdirSync(resolved.host, { withFileTypes: true });
    const limit = Number(options.limit) || 200;
    const rows = entries.slice(0, limit).map((entry) => {
      const full = path.join(resolved.host, entry.name);
      let size = null;
      try { size = entry.isDirectory() ? null : fs.statSync(full).size; } catch { /* ignore */ }
      return { name: entry.name, dir: entry.isDirectory(), sizeBytes: size };
    });
    return {
      ok: true,
      path: resolved.win,
      wsl: resolved.wsl,
      total: entries.length,
      truncated: entries.length > rows.length,
      entries: rows,
    };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

/** 给 WSL 侧批量路径一次转换（用于把 Windows 侧扫出来的文件列表喂给 WSL 命令） */
export function translateList(list, options = {}) {
  return (list || []).map((item) => convertPath(item, options));
}

export { detectPathKind, resolveDistro };
