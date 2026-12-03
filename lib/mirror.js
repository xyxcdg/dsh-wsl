/**
 * 双向镜像（mirror）—— 「一面镜子，照 Windows 也照 WSL」。
 *
 * 两类镜像：
 *  1) 路径镜像：C:\a\b  <->  /mnt/c/a/b   （复用 lib/paths.js 的 convertPath）
 *  2) 命令镜像：dir <-> ls -la、type <-> cat、where <-> which ……（可自定义覆盖）
 *
 * 设计原则：
 *  - 纯函数，零副作用、零 WSL 启动 —— 翻译是"照一下镜子"，必须是瞬时的。
 *  - 只翻译"首个命令词"，且只翻已知等价项；不确定的原样放行（mapped=false），
 *    绝不乱改未知命令的语义。
 *  - 默认表只收"等价语义"（列表/查看/查找/复制/删除/目录/清屏/进程/网络接口）。
 *    用户可在 state/command-map.json 里增删覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { convertPath } from './paths.js';

/** 默认双向命令等价表：key=小写命令词；wsl=在 WSL 里等价写法；win=在 Windows 里等价写法 */
export const DEFAULT_COMMAND_MAP = {
  // 目录/列表
  dir: { wsl: 'ls -la --color=auto', note: 'Windows 列目录 → Linux' },
  ls: { win: 'dir', note: 'Linux 列目录 → Windows' },
  'ls-la': { win: 'dir /a', note: 'Linux 长列表 → Windows' },
  tree: { wsl: 'find . -print | sed -e "s;[^/]*/;|__;g;s;__|;|;g"', note: '树形目录（Windows tree → Linux 近似）' },
  md: { wsl: 'mkdir -p', note: 'Windows md → Linux' },
  mkdir: { win: 'md', note: 'Linux mkdir → Windows' },
  rd: { wsl: 'rm -rf', note: 'Windows rd → Linux' },
  rmdir: { win: 'rd', note: 'Linux rmdir → Windows' },
  // 查看/内容
  type: { wsl: 'cat', note: 'Windows type → Linux' },
  cat: { win: 'type', note: 'Linux cat → Windows' },
  more: { wsl: 'cat', note: 'Windows more → Linux' },
  cls: { wsl: 'clear', note: 'Windows cls → Linux' },
  clear: { win: 'cls', note: 'Linux clear → Windows' },
  // 复制/移动/删除
  copy: { wsl: 'cp', note: 'Windows copy → Linux（目录用 cp -r）' },
  cp: { win: 'copy', note: 'Linux cp → Windows（目录用 xcopy /E）' },
  move: { wsl: 'mv', note: 'Windows move → Linux' },
  mv: { win: 'move', note: 'Linux mv → Windows' },
  del: { wsl: 'rm -f', note: 'Windows del → Linux' },
  erase: { wsl: 'rm -f', note: 'Windows erase → Linux' },
  rm: { win: 'del', note: 'Linux rm → Windows（注意 -rf 无对应，谨慎）' },
  ren: { wsl: 'mv', note: 'Windows ren → Linux（单文件改名）' },
  rename: { wsl: 'mv', note: 'Windows rename → Linux' },
  // 查找/定位
  where: { wsl: 'which -a', note: 'Windows where → Linux' },
  which: { win: 'where', note: 'Linux which → Windows' },
  findstr: { wsl: 'grep', note: 'Windows findstr → Linux' },
  grep: { win: 'findstr', note: 'Linux grep → Windows' },
  // 系统/进程/网络
  ipconfig: { wsl: 'ip addr', note: 'Windows ipconfig → Linux' },
  tasklist: { wsl: 'ps aux', note: 'Windows tasklist → Linux' },
  ps: { win: 'tasklist', note: 'Linux ps → Windows' },
  taskkill: { wsl: 'kill', note: 'Windows taskkill → Linux' },
  'taskkill-f': { wsl: 'kill -9', note: '强杀' },
  ping: {}, // 两边同名，不需要翻译
  pwd: {},
  echo: {},
  hostname: {},
};

function mapFilePath(configDir) {
  if (!configDir) return null;
  return path.join(configDir, 'command-map.json');
}

let _cache = null;
let _cacheMtime = 0;

/** 读用户覆盖（state/command-map.json），与默认表合并；带 mtime 缓存 */
export function loadCommandMap(configDir) {
  const fp = mapFilePath(configDir);
  let userMap = {};
  let mtime = 0;
  if (fp && fs.existsSync(fp)) {
    try {
      const st = fs.statSync(fp);
      mtime = st.mtimeMs;
      if (_cache && mtime === _cacheMtime) return _cache;
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        // 允许两种形态：{"dir":{"wsl":"..."}} 或 {"dir":"ls"}（前者更完整）
        for (const [k, v] of Object.entries(raw)) {
          const key = String(k).toLowerCase();
          if (typeof v === 'string') userMap[key] = { wsl: v };
          else if (v && typeof v === 'object') userMap[key] = v;
        }
      }
    } catch {
      userMap = {};
    }
  }
  const merged = { ...DEFAULT_COMMAND_MAP, ...userMap };
  if (mtime === _cacheMtime && _cache) return _cache;
  _cache = merged;
  _cacheMtime = mtime;
  return merged;
}

/** 把命令首词替换为目标侧等价写法；rest 原样保留 */
export function translateCommand(input, to, commandMap) {
  const raw = String(input == null ? '' : input);
  const trimmed = raw.trim();
  if (!trimmed) return { out: raw, mapped: false, reason: '空命令' };
  // 取首个词（支持前导 PowerShell 调用运算符 & / 直接路径等：只认纯命令词）
  const m = trimmed.match(/^(\S+)([\s\S]*)$/);
  if (!m) return { out: raw, mapped: false, reason: '无法解析首词' };
  const headRaw = m[1];
  const rest = m[2] || '';
  // 带路径的命令（C:\x\y.exe）不翻译（交给路径镜像处理）
  if (/[\\/]/.test(headRaw)) return { out: raw, mapped: false, reason: '首词是路径' };
  const key = headRaw.toLowerCase();
  const map = commandMap || DEFAULT_COMMAND_MAP;
  const entry = map[key];
  if (!entry) return { out: raw, mapped: false, reason: `无镜像规则: ${headRaw}` };
  const target = to === 'wsl' ? entry.wsl : entry.win;
  if (!target) return { out: raw, mapped: false, reason: `规则 ${headRaw} 不含 ${to} 方向` };
  const out = `${target}${rest}`;
  return {
    out,
    mapped: true,
    from: headRaw,
    to,
    rule: entry.note || `${headRaw} → ${target}`,
  };
}

/** 命令里的 Windows 绝对路径 → WSL /mnt 路径（保守：仅未被引号包住的裸路径 token） */
export function mirrorPathsToWsl(command) {
  let n = 0;
  const out = String(command == null ? '' : command).replace(
    /(^|[\s"'=(])([A-Za-z]):((?:\\[^\s"'|&;<>()]*)+)/g,
    (_all, pre, drive, tail) => {
      n += 1;
      const segs = tail
        .split(/\\+/)
        .filter((s) => s.length > 0)
        .join('/');
      return `${pre}/mnt/${drive.toLowerCase()}${segs ? '/' + segs : ''}`;
    },
  );
  return { out, count: n };
}

/** 命令里的 /mnt/<d>/... → Windows 盘符路径 */
export function mirrorPathsToWin(command) {
  let n = 0;
  const out = String(command == null ? '' : command).replace(
    /(^|[\s"'=(])\/mnt\/([a-zA-Z])((?:\/[^\s"'|&;<>()]+)*)/g,
    (_all, pre, drive, tail) => {
      n += 1;
      const segs = tail
        .split('/')
        .filter((s) => s.length > 0)
        .join('\\');
      return `${pre}${drive.toUpperCase()}:${segs ? '\\' + segs : '\\'}`;
    },
  );
  return { out, count: n };
}

/**
 * 翻译一条命令（含路径镜像）：to='wsl' 或 'win'。
 * opts: { mapPaths=true, commandMap }
 */
export function mirrorCommand(input, to, opts = {}) {
  const mapPaths = opts.mapPaths !== false;
  let out = String(input == null ? '' : input);
  let pathCount = 0;
  if (mapPaths) {
    const pr = to === 'wsl' ? mirrorPathsToWsl(out) : mirrorPathsToWin(out);
    out = pr.out;
    pathCount = pr.count;
  }
  const tr = translateCommand(out, to, opts.commandMap);
  return {
    out: tr.out,
    mapped: tr.mapped || pathCount > 0,
    command: { ...tr },
    pathCount,
    to,
  };
}

/** 翻译一个路径（复用 paths.convertPath，返回镜像两侧） */
export function mirrorPath(input) {
  return convertPath(String(input == null ? '' : input));
}

/** 粗判一段输入更像哪一侧的命令（用于给"该去哪边跑"建议） */
export function classifyInput(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) return { side: 'unknown', reason: '空' };
  if (/^[A-Za-z]:\\/.test(s) || /\\[^\\]/.test(s.split(/\s/)[0] || '')) {
    return { side: 'win', reason: '含 Windows 盘符/反斜杠路径' };
  }
  if (/^\/mnt\/[a-z]\//.test(s) || /(^|\s)\/(bin|usr|etc|opt|home|var|tmp)\//.test(s)) {
    return { side: 'wsl', reason: '含 /mnt 或 Unix 路径' };
  }
  const map = DEFAULT_COMMAND_MAP;
  const head = (s.split(/\s/)[0] || '').toLowerCase();
  const e = map[head];
  if (e && e.win && !e.wsl) return { side: 'wsl', reason: `首词 ${head} 是 Linux 命令` };
  if (e && e.wsl && !e.win) return { side: 'win', reason: `首词 ${head} 是 Windows 命令` };
  return { side: 'unknown', reason: '两边都可能' };
}
