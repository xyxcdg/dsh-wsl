/**
 * Windows ↔ WSL 路径双向转换（纯函数，零依赖，可单测）。
 *
 * 为什么需要它：DSH 宿主跑在 Windows，而 agent 的 shell 常常在 WSL 里；
 * 同一个文件在两边的写法完全不同（C:\Users\x  ↔  /mnt/c/Users/x），
 * 一旦手写转换就会在「空格 / 中文 / 反斜杠 / 盘符大小写 / UNC」上翻车。
 *
 * 支持的形态：
 *   Windows 本地   C:\Users\a b\中文.txt      C:/Users/x            \\?\C:\x
 *   WSL 挂载       /mnt/c/Users/x             /mnt/d/x
 *   WSL 原生       /home/x  /root  /opt/x     （Windows 侧 = \\wsl$\<distro>\home\x）
 *   UNC 访问 WSL   \\wsl$\Ubuntu-24.04\home\x  \\wsl.localhost\Ubuntu\home\x
 *   相对路径       不做转换，原样标记 kind='relative'
 */
import { defaultDistroSync, FALLBACK_DISTRO } from './distro.js';

const DRIVE_RE = /^([A-Za-z]):(?:[\\/]|$)/;
const UNC_WSL_RE = /^[\\/]{2}(?:wsl\$|wsl\.localhost)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;
const MNT_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/;
const EXT_PREFIX_RE = /^[\\/]{2}\?[\\/]((?:[A-Za-z]:|UNC)[\\/]?)/;

function toPosixSlashes(p) {
  return p.replace(/\\/g, '/');
}

/** Windows 盘符路径 → WSL 挂载路径 */
export function winToWslMount(winPath) {
  if (typeof winPath !== 'string' || !winPath) return null;
  let p = winPath.trim();
  // \\?\C:\x —— 去掉扩展长度前缀
  const ext = EXT_PREFIX_RE.exec(p);
  if (ext) p = p.slice(ext[0].length - ext[1].length);
  // 引号包裹的路径
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  const unc = UNC_WSL_RE.exec(p);
  if (unc) {
    const rest = (unc[2] || '').replace(/\\/g, '/');
    return rest ? '/' + rest.replace(/^\/+/, '') : '/';
  }
  const m = DRIVE_RE.exec(p);
  if (!m) return null;
  const drive = m[1].toLowerCase();
  let rest = p.slice(m[0].length).replace(/\\/g, '/');
  rest = rest.replace(/^\/+/, '');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

/** WSL 侧路径 → Windows 可见路径（/mnt/x → X:\，其它 → \\wsl$\<distro>\…） */
export function wslToWinPath(wslPath, distro = null) {
  if (typeof wslPath !== 'string' || !wslPath) return null;
  // distro 未显式给时自动解析（env > wsl.exe 默认 > 兜底），不再写死
  const d = distro || defaultDistroSync() || FALLBACK_DISTRO;
  let p = wslPath.trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  if (!p.startsWith('/')) return null;
  const m = MNT_RE.exec(p);
  if (m) {
    const drive = m[1].toUpperCase();
    const rest = (m[2] || '').replace(/\//g, '\\');
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  }
  const rest = p.replace(/^\/+/, '').replace(/\//g, '\\');
  return rest ? `\\\\wsl$\\${d}\\${rest}` : `\\\\wsl$\\${d}`;
}

/** 判断一段文本属于哪种路径形态 */
export function detectPathKind(p) {
  if (typeof p !== 'string' || !p.trim()) return 'empty';
  const s = p.trim().replace(/^["']|["']$/g, '');
  if (UNC_WSL_RE.test(s)) return 'unc-wsl';
  if (/^[\\/]{2}/.test(s)) return 'unc';
  if (DRIVE_RE.test(s)) return 'win';
  if (/^\/mnt\/[a-zA-Z](?:\/|$)/.test(s)) return 'wsl-mount';
  if (s.startsWith('/')) return 'wsl-native';
  if (s.startsWith('~')) return 'wsl-tilde';
  return 'relative';
}

/**
 * 统一转换：给任意一边的路径，产出两边写法 + 形态判断。
 * 相对路径不猜，原样返回并标记 relative（由调用方补 cwd）。
 */
export function convertPath(input, options = {}) {
  const distro = options.distro || defaultDistroSync() || FALLBACK_DISTRO;
  const kind = detectPathKind(input);
  const out = { input, kind, win: null, wsl: null, note: '' };
  switch (kind) {
    case 'win': {
      const wsl = winToWslMount(input);
      out.wsl = wsl;
      out.win = normalizeWin(input);
      break;
    }
    case 'unc-wsl': {
      const wsl = winToWslMount(input);
      out.wsl = wsl;
      out.win = wsl ? wslToWinPath(wsl, distro) : null;
      out.note = 'wsl$ UNC：Windows 侧可用，但只在该发行版运行时有效';
      break;
    }
    case 'wsl-mount': {
      out.win = wslToWinPath(input, distro);
      out.wsl = normalizeWsl(input);
      break;
    }
    case 'wsl-native':
    case 'wsl-tilde': {
      out.wsl = normalizeWsl(input);
      out.win = kind === 'wsl-tilde' ? null : wslToWinPath(input, distro);
      if (kind === 'wsl-tilde') out.note = '~ 展开依赖发行版里的用户，Windows 侧无法直接解析';
      else out.note = 'Linux 原生路径：Windows 侧经 \\\\wsl$\\' + distro + ' 访问（有 9p 开销）';
      break;
    }
    case 'relative': {
      out.win = input;
      out.wsl = toPosixSlashes(input);
      out.note = '相对路径：按各自 cwd 解释，不做绝对化';
      break;
    }
    default:
      out.note = '无法识别的路径形态，保持原样';
      out.win = input;
      out.wsl = input;
  }
  return out;
}

export function normalizeWin(p) {
  if (!p) return p;
  let s = p.trim().replace(/^["']|["']$/g, '');
  const ext = EXT_PREFIX_RE.exec(s);
  if (ext) s = s.slice(ext[0].length - ext[1].length);
  s = s.replace(/\//g, '\\');
  // 折叠重复分隔符（保留 UNC 的前两个）
  if (/^[\\]{2}/.test(s)) {
    s = '\\\\' + s.slice(2).replace(/\\{2,}/g, '\\');
  } else {
    s = s.replace(/\\{2,}/g, '\\');
  }
  // 盘符大写
  s = s.replace(DRIVE_RE, (m, d) => d.toUpperCase() + ':' + m.slice(2));
  return s;
}

export function normalizeWsl(p) {
  if (!p) return p;
  let s = p.trim().replace(/^["']|["']$/g, '');
  s = toPosixSlashes(s).replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** 批量转换 + 去重 */
export function convertMany(list, options = {}) {
  const seen = new Set();
  const rows = [];
  for (const item of list || []) {
    const c = convertPath(item, options);
    const key = c.win + '|' + c.wsl;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(c);
  }
  return rows;
}

/** 给 shell 用的单引号转义（WSL bash） */
export function shQuote(value) {
  const s = String(value == null ? '' : value);
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

/** 给 cmd.exe 用的引号（含空格/中文/特殊字符时整段加引号） */
export function cmdQuote(value) {
  const s = String(value == null ? '' : value);
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return '"' + s.replace(/"/g, '""') + '"';
}
