/**
 * 发行版解析：把「默认发行版」收敛到单一来源，不再在各处散落硬编码。
 *
 * 为什么需要它：插件原本在 5 个地方写死 'Ubuntu-24.04'（wsl.js 的
 * resolveDistro、paths.js 的 wslToWinPath/convertPath、bridge.js 的 hostPath、
 * core.js 的 toolPath）。换一台默认发行版叫 Debian 的机器，路径转换就会拼出
 * `\\wsl$\Ubuntu-24.04\...` 这种根本打不开的 UNC —— 而且不报错，只是文件读写
 * 全失败。这里把「谁是真默认」集中解析，所有调用点只问它。
 *
 * 解析优先级（高 → 低）：
 *   1) 调用方显式传的 distro（调用点自己处理，本模块不覆盖）
 *   2) 环境变量 DSH_WSL_DISTRO / WSL_DISTRO
 *   3) `wsl.exe -l -q` 的首行（WSL 自己认定的默认发行版），带 60s 缓存
 *   4) 最后兜底常量（仅当上面全失败时用，例如 wsl.exe 不在 PATH）
 *
 * 本模块刻意零内部依赖（只用 node 内建），避免与 wsl.js / paths.js / bridge.js
 * 形成循环 import（它们都反过来 import 本模块）。
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

/** 仅在「环境变量与 wsl.exe 都拿不到」时才用的最终兜底，全插件只此一处。 */
export const FALLBACK_DISTRO = 'Ubuntu-24.04';

const CACHE_MS = Number(process.env.DSH_WSL_DISTRO_CACHE_MS) || 60_000;
let _cache = { at: 0, value: null };

/** 显式环境变量指定的发行版（最高优先级的「自动」来源） */
export function envDistro() {
  const v = process.env.DSH_WSL_DISTRO || process.env.WSL_DISTRO || '';
  return v.trim() || null;
}

function wslExe() {
  if (process.platform !== 'win32') return null;
  const sys = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(sys, 'System32', 'wsl.exe');
}

/**
 * 同步解析默认发行版。给 convertPath / hostPath 这类同步函数用。
 * 永远返回一个非空字符串（最差是 FALLBACK_DISTRO），便于直接拼路径。
 */
export function defaultDistroSync(options = {}) {
  const env = envDistro();
  if (env) return env;

  const now = Date.now();
  if (!options.force && _cache.value && now - _cache.at < CACHE_MS) return _cache.value;

  const exe = wslExe();
  if (!exe) return _cache.value || FALLBACK_DISTRO;
  try {
    const out = execFileSync(exe, ['-l', '-q'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      // WSL_UTF8=1 让 wsl.exe 用 UTF-8 输出，否则 -l 是 UTF-16 + 乱码
      env: { ...process.env, WSL_UTF8: '1' },
    });
    const first = String(out)
      .replace(/\u0000/g, '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)[0] || null;
    if (first) {
      _cache = { at: now, value: first };
      return first;
    }
    return _cache.value || FALLBACK_DISTRO;
  } catch {
    return _cache.value || FALLBACK_DISTRO;
  }
}

/** 清空缓存（测试或用户在配置里改了默认发行版后强制重新探测） */
export function clearDistroCache() {
  _cache = { at: 0, value: null };
}
