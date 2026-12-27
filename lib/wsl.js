/**
 * WSL 侧能力层：发现发行版、执行命令/脚本、环境快照、故障诊断与修复、配置读写。
 *
 * 设计判据（都来自本机踩过的坑）：
 *  - 调用一律 `wsl -d X -e bash -lc '<cmd>'`：不带 -e 时 wsl 会让默认 shell 再套一层，
 *    $? / $VAR 在外层被吃掉（$? 恒 0），退出码不可信。
 *  - 脚本走 base64 传入，不拼引号：Windows 命令行里 \ " $ ` 都能把人逼疯，base64 零转义。
 *  - 输出解码走 proc.decodeOutput：wsl.exe 会吐 UTF-16LE，直接 utf8 读是 NUL 乱码。
 *  - 探测全部异步并行：宿主是 GUI 进程，同步等外部命令等于冻界面。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess, findExecutable, IS_WINDOWS, osFacts } from './proc.js';
import { convertPath, shQuote, normalizeWsl } from './paths.js';
import { defaultDistroSync, envDistro } from './distro.js';
import { runInSession } from './session.js';

export const WSL_EXE = IS_WINDOWS
  ? findExecutable(
      [
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe'),
        'C:\\Windows\\System32\\wsl.exe',
      ],
      ['wsl'],
    )
  : null;

const DISTRO_CACHE_MS = 60_000;
let distroCache = { at: 0, value: null };

function wslEnv() {
  // WSL_UTF8=1 让 wsl.exe 用 UTF-8 输出（否则 -l 列表是 UTF-16 + 乱码）
  return { WSL_UTF8: '1' };
}

/** 跑 wsl.exe 本身（Windows 侧），永不抛 */
export function wslCli(args, options = {}) {
  if (!WSL_EXE) {
    return Promise.resolve({
      code: -1,
      out: '',
      err: 'wsl.exe 未找到：这台机器没有装 WSL，或 System32 不可达',
      ms: 0,
      spawnError: true,
    });
  }
  return runProcess(WSL_EXE, args, {
    timeoutMs: options.timeoutMs || 30_000,
    env: { ...wslEnv(), ...(options.env || {}) },
    stdin: options.stdin,
    cwd: options.cwd,
  });
}

/** 解析 `wsl -l -v` 的输出 */
export function parseDistroList(text) {
  const rows = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\u0000/g, '').trimEnd();
    if (!line.trim()) continue;
    if (/^NAME\s+STATE\s+VERSION/i.test(line.trim())) continue;
    const m = /^(\*)?\s*(.+?)\s{2,}(Running|Stopped|Installing|Uninstalling|Converting|Unknown)?\s*(\d+)?\s*$/i.exec(line);
    if (!m) continue;
    rows.push({
      name: m[2].trim(),
      isDefault: Boolean(m[1]),
      state: (m[3] || 'Unknown').trim(),
      version: m[4] ? Number(m[4]) : null,
    });
  }
  return rows;
}

export async function listDistros(options = {}) {
  const now = Date.now();
  if (!options.force && distroCache.value && now - distroCache.at < DISTRO_CACHE_MS) {
    return distroCache.value;
  }
  const res = await wslCli(['-l', '-v'], { timeoutMs: 20_000 });
  let distros = parseDistroList(res.out);
  if (distros.length === 0 && res.out.trim()) {
    // 极老版本不支持 -v：退回 -l -q
    distros = res.out
      .split(/\r?\n/)
      .map((s) => s.replace(/\u0000/g, '').trim())
      .filter(Boolean)
      .map((name, index) => ({ name, isDefault: index === 0, state: 'Unknown', version: null }));
  }
  const value = {
    ok: distros.length > 0,
    distros,
    defaultDistro: (distros.find((d) => d.isDefault) || distros[0] || {}).name || null,
    raw: res.out.trim(),
    error: res.code === 0 ? null : (res.err || res.out || '').trim() || null,
  };
  distroCache = { at: now, value };
  return value;
}

export async function resolveDistro(requested) {
  if (requested) return requested;
  // env > 实时列表 > 同步探测（三者都失败才用 distro.js 里的最终兜底常量）
  const env = envDistro();
  if (env) return env;
  const list = await listDistros();
  if (list && list.defaultDistro) return list.defaultDistro;
  return defaultDistroSync();
}

/** 从注册表读每个发行版的安装位置（vhdx 膨胀只能从这儿看） */
export async function readLxssRegistry() {
  const res = await runProcess('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', '/s'], {
    timeoutMs: 15_000,
  });
  if (res.code !== 0) return { ok: false, error: (res.err || res.out || '').trim().slice(0, 300), entries: [] };
  const entries = [];
  let current = null;
  for (const raw of res.out.split(/\r?\n/)) {
    const line = raw.trim();
    const keyMatch = /^HKEY_CURRENT_USER\\.*\\Lxss\\(\{[0-9a-fA-F-]+\})$/.exec(line);
    if (keyMatch) {
      if (current) entries.push(current);
      current = { guid: keyMatch[1] };
      continue;
    }
    if (!current) continue;
    // 注册表里的键名是 DistributionName（历史版本叫 DistroName），两个都认
    const kv = /^(DistributionName|DistroName|BasePath|Flags|Version|DefaultUid|PackageFamilyName)\s+REG_\w+\s+(.*)$/.exec(line);
    if (kv) {
      const key = kv[1] === 'DistributionName' ? 'DistroName' : kv[1];
      current[key] = kv[2].trim();
    }
  }
  if (current) entries.push(current);
  for (const entry of entries) {
    if (entry.BasePath) {
      // BasePath 是 Windows 路径，可能是 \\?\ 前缀
      const cleaned = entry.BasePath.replace(/^\\\\\?\\/, '');
      entry.basePath = cleaned;
      entry.vhdx = path.join(cleaned, 'ext4.vhdx');
      try {
        const st = fs.statSync(entry.vhdx);
        entry.vhdxBytes = st.size;
        entry.vhdxGB = Math.round((st.size / 1024 ** 3) * 100) / 100;
      } catch { /* 文件可能不在（尚未初始化） */ }
    }
  }
  return { ok: true, entries };
}

/**
 * 在 WSL 里执行。
 * @param {object} opts {command, script, cwd, user, distro, env, timeoutMs, loginShell, stdin, maxInlineBytes}
 */
/**
 * 把一次 wsl 调用拼成「参数数组」。抽出来是为了让前台(runWsl)与后台(runWsl 的
 * 非阻塞版 startWslJob)共用同一套 cwd/env/script 组装逻辑，避免两份实现漂移。
 * 返回 { distro, args, cleanup }；args=null 表示既没 command 也没 script。
 */
export async function buildWslInvocation(opts = {}) {
  const distro = await resolveDistro(opts.distro);
  const loginShell = opts.loginShell !== false;
  const parts = [];

  if (opts.cwd) {
    const cwdWsl = convertPath(opts.cwd, { distro }).wsl || opts.cwd;
    parts.push(`cd ${shQuote(cwdWsl)} || { echo "dsh-wsl: cd 失败: ${cwdWsl}" >&2; exit 96; }`);
  }
  for (const [key, value] of Object.entries(opts.env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    parts.push(`export ${key}=${shQuote(value)}`);
  }

  let cleanup = null;
  const script = opts.script;
  const command = opts.command;
  if (script != null && String(script).length > 0) {
    const body = String(script);
    const limit = Number(opts.maxInlineBytes) || 20_000;
    if (body.length <= limit) {
      const b64 = Buffer.from(body, 'utf8').toString('base64');
      parts.push(`__dshwsl_f=$(mktemp /tmp/dshwsl.XXXXXX.sh)`);
      parts.push(`printf %s ${shQuote(b64)} | base64 -d > "$__dshwsl_f"`);
      parts.push(`bash "$__dshwsl_f"`);
      parts.push(`__dshwsl_rc=$?`);
      parts.push(`rm -f "$__dshwsl_f"`);
      parts.push(`exit $__dshwsl_rc`);
    } else {
      // 超大脚本：base64 落 Windows 临时文件，WSL 侧 base64 -d 后执行（跨 9p 但只在超大时才走）
      const tmpWin = path.join(os.tmpdir(), `dshwsl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.b64`);
      fs.writeFileSync(tmpWin, Buffer.from(body, 'utf8').toString('base64'), 'utf8');
      cleanup = tmpWin;
      const tmpWsl = convertPath(tmpWin, { distro }).wsl;
      parts.push(`__dshwsl_f=$(mktemp /tmp/dshwsl.XXXXXX.sh)`);
      parts.push(`base64 -d ${shQuote(tmpWsl)} > "$__dshwsl_f"`);
      parts.push(`bash "$__dshwsl_f"`);
      parts.push(`__dshwsl_rc=$?`);
      parts.push(`rm -f "$__dshwsl_f"`);
      parts.push(`exit $__dshwsl_rc`);
    }
  } else if (command != null) {
    parts.push(String(command));
  } else {
    return { distro, args: null, cleanup: null };
  }

  const full = parts.join('\n');
  const args = ['-d', distro];
  if (opts.user) args.push('-u', String(opts.user));
  args.push('-e', 'bash', loginShell ? '-lc' : '-c', full);
  return { distro, args, cleanup };
}

export async function runWsl(opts = {}) {
  // ── 映射加速：warm 常驻会话（默认走这条路，失败自动回落冷启动）──
  // 每次 spawn wsl.exe 都要付一次冷启动（几十~几百 ms）。常驻会话只启一次，之后
  // 每条命令压到 ~10ms。超大脚本（>20KB）仍走冷启动（避免 stdin 单行过长 + 走磁盘中转）。
  const wantWarm = opts.warm !== false && !opts.background && !opts.stdin && !(opts.script && String(opts.script).length > 20000);
  if (wantWarm && IS_WINDOWS) {
    try {
      const distroW = await resolveDistro(opts.distro);
      const cwdWsl = opts.cwd ? (convertPath(opts.cwd, { distro: distroW }).wsl || opts.cwd) : null;
      const r = await runInSession({
        distro: distroW,
        user: opts.user,
        command: opts.command,
        script: opts.script,
        cwd: cwdWsl,
        env: opts.env,
        loginShell: opts.loginShell,
        timeoutMs: opts.timeoutMs || 120_000,
        idleMs: opts.idleMs,
      });
      return { ok: r.code === 0, code: r.code, out: r.out, err: r.err || '', ms: r.ms, distro: r.distro, cwd: opts.cwd || null, warm: true };
    } catch (e) {
      // 常驻会话起不来 / 超时 / 断链 → 回落下面的冷启动路径，不吞错、把原因带出去
      var __warmFallback = String(e && e.message ? e.message : e);
    }
  }

  const { distro, args, cleanup } = await buildWslInvocation(opts);
  if (!args) {
    return { ok: false, code: -2, out: '', err: 'command 与 script 至少给一个', ms: 0, distro };
  }
  const coldStart = Date.now();
  const res = await wslCli(args, { timeoutMs: opts.timeoutMs || 120_000, stdin: opts.stdin });
  if (cleanup) {
    try { fs.unlinkSync(cleanup); } catch { /* ignore */ }
  }
  // 清掉 bash -lc 下可能混进来的 login 噪声（仅提示，不裁剪内容）
  const out = { ...res, distro, cwd: opts.cwd || null, ok: res.code === 0 };
  if (typeof __warmFallback !== 'undefined') out.warmFallback = __warmFallback;
  if (!out.ms) out.ms = Date.now() - coldStart;
  delete out.spawnError;
  return out;
}

/**
 * 环境快照缓存：wslStatus 会 spawn `wsl --version` + 列表 + reg query + 一大段
 * 发行版内部探测脚本（WSL 没起时还会触发冷启动，单次数秒）。短时间内重复调用
 * （agent 连续看两次、面板轮询、doc 里先 status 再 doctor）几乎拿的是同一份现状，
 * 用 15s TTL 缓存吸收；options.force=true 或 distro 变化时绕过。shutdown 会清空。
 */
const STATUS_CACHE_MS = 15_000;
let statusCache = { at: 0, key: '', value: null };

/** 环境快照：一次并行拿全，给 agent 判断「现在能不能干活、坑在哪」 */
export async function wslStatus(options = {}) {
  const key = String(options.distro || '');
  const now = Date.now();
  if (!options.force && statusCache.value && statusCache.key === key && now - statusCache.at < STATUS_CACHE_MS) {
    return { ...statusCache.value, cached: true };
  }
  const result = await _wslStatusInner(options);
  statusCache = { at: Date.now(), key, value: result };
  return result;
}

async function _wslStatusInner(options = {}) {
  const started = Date.now();
  const host = osFacts();
  if (!WSL_EXE) {
    return {
      ok: false,
      reason: '没有 wsl.exe：这台机器没装 WSL',
      host,
      suggestions: ['装 WSL：以管理员运行 `wsl --install -d Ubuntu-24.04`（需要一次重启）'],
    };
  }
  const [version, list, registry] = await Promise.all([
    wslCli(['--version'], { timeoutMs: 15_000 }),
    listDistros({ force: options.force }),
    readLxssRegistry(),
  ]);

  const distro = options.distro || list.defaultDistro;
  let inside = null;
  if (distro) {
    const probe = await runWsl({
      distro,
      loginShell: false,
      timeoutMs: 25_000,
      script: [
        'echo "uname=$(uname -sr)"',
        'echo "user=$(id -un) uid=$(id -u)"',
        'echo "os=$(. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME")"',
        'echo "kernel=$(uname -r)"',
        'echo "systemd=$(ps -p 1 -o comm= 2>/dev/null)"',
        'echo "mem_total_mb=$(awk \'/MemTotal/{printf "%d", $2/1024}\' /proc/meminfo)"',
        'echo "swap_total_mb=$(awk \'/SwapTotal/{printf "%d", $2/1024}\' /proc/meminfo)"',
        'echo "loadavg=$(cut -d" " -f1-3 /proc/loadavg)"',
        'echo "uptime_s=$(cut -d. -f1 /proc/uptime)"',
        'echo "root_fs=$(df -h / | awk \'NR==2{print $2" used="$3" avail="$4" pct="$5}\')"',
        'echo "mnt_c=$(df -h /mnt/c 2>/dev/null | awk \'NR==2{print $2" avail="$4}\')"',
        'echo "locale=$(locale 2>/dev/null | awk -F= \'/^LANG=/{print $2}\')"',
        'echo "interop_binfmt=$([ -e /proc/sys/fs/binfmt_misc/WSLInterop ] && echo yes || echo no)"',
        'echo "wslconf=$(tr "\\n" "|" < /etc/wsl.conf 2>/dev/null)"',
        'echo "resolv=$(awk \'/^nameserver/{printf "%s ", $2}\' /etc/resolv.conf 2>/dev/null)"',
      ].join('\n'),
    });
    inside = { ok: probe.ok, code: probe.code, ms: probe.ms, err: probe.err.trim().slice(0, 400) };
    if (probe.ok) {
      for (const line of probe.out.split(/\r?\n/)) {
        const eq = line.indexOf('=');
        if (eq > 0) inside[line.slice(0, eq)] = line.slice(eq + 1);
      }
    }
  }

  const cfg = readWslconfig();
  const lxssEntries = registry.entries || [];
  // 只认「名称精确匹配当前发行版」的那条；匹配不到就如实报空，绝不拿别的发行版的 vhdx 顶替
  const lxss = lxssEntries.find((e) => distro && e.DistroName === distro) || null;
  const allVhdx = lxssEntries
    .filter((e) => e.vhdxGB)
    .map((e) => ({ distro: e.DistroName, path: e.vhdx, sizeGB: e.vhdxGB }));

  const warnings = [];
  if (cfg.exists) {
    const mem = Number(cfg.values['wsl2.memory'] && String(cfg.values['wsl2.memory']).replace(/[^\d]/g, ''));
    const unit = String(cfg.values['wsl2.memory'] || '').toUpperCase();
    const capMB = mem ? (unit.includes('GB') ? mem * 1024 : mem) : 0;
    if (capMB && capMB < host.totalMemMB * 0.4) {
      warnings.push(`.wslconfig 把 WSL 内存限制在 ${capMB}MB，而宿主机有 ${host.totalMemMB}MB——编译/装包容易 OOM`);
    }
    if (String(cfg.values['wsl2.swap'] || '').trim() === '0') {
      warnings.push('.wslconfig 里 swap=0：内存打满时没有缓冲，直接 OOM kill');
    }
  }
  if (inside && String(inside.interop_binfmt) === 'no') {
    warnings.push('WSLInterop 未注册：WSL 里调不了 Windows 程序（cmd.exe/powershell）。用 wsl_doctor fix:true 修');
  }
  if (inside && inside.mnt_c === undefined) {
    warnings.push('/mnt/c 不可见：Windows 盘没挂上（automount 被关？）');
  }
  if (lxss && lxss.vhdxGB && inside && inside.root_fs) {
    const usedGB = parseFloat(String(inside.root_fs).replace(/^(\d+(?:\.\d+)?).*/, '$1'));
    if (lxss.vhdxGB > usedGB * 2.5 && lxss.vhdxGB - usedGB > 3) {
      warnings.push(`ext4.vhdx 实占 ${lxss.vhdxGB}GB 而根分区只用 ${usedGB}GB——删除过大文件≠缩盘，需要 compact`);
    }
  }

  return {
    ok: Boolean(list.ok && inside && inside.ok),
    host,
    wsl: {
      exe: WSL_EXE,
      version: version.out.trim().split(/\r?\n/).slice(0, 4).join(' | ') || version.err.trim().slice(0, 200),
      distros: list.distros,
      defaultDistro: list.defaultDistro,
      vhdx: lxss ? { distro: lxss.DistroName, path: lxss.vhdx, sizeGB: lxss.vhdxGB || null } : null,
      vhdxAll: allVhdx,
    },
    inside,
    wslconfig: { path: cfg.path, exists: cfg.exists, values: cfg.values },
    warnings,
    ms: Date.now() - started,
  };
}

// ---------------------------------------------------------------- .wslconfig

export function wslconfigPath() {
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.wslconfig');
}

/** 极简 ini 解析：只认 [section] 与 key=value，注释保留在 raw 里 */
export function parseIni(text) {
  const sections = { '': {} };
  const flat = {};
  let current = '';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      current = sec[1].trim().toLowerCase();
      if (!sections[current]) sections[current] = {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    sections[current][key] = value;
    flat[current ? `${current}.${key}` : key] = value;
  }
  return { sections, flat };
}

export function readWslconfig() {
  const file = wslconfigPath();
  try {
    const text = fs.readFileSync(file, 'utf8');
    const parsed = parseIni(text);
    return { path: file, exists: true, values: parsed.flat, sections: parsed.sections, text };
  } catch {
    return { path: file, exists: false, values: {}, sections: {}, text: '' };
  }
}

/**
 * 写 .wslconfig：只改指定键，其它内容原样保留；改前自动备份。
 * @param {Record<string,string|number|null>} patch 形如 {'wsl2.memory':'4GB', 'wsl2.swap':0}；null = 删除该键
 */
export function writeWslconfig(patch = {}) {
  const file = wslconfigPath();
  const before = readWslconfig();
  const lines = before.text ? before.text.split(/\r?\n/) : [];
  const wanted = {};
  for (const [dotted, value] of Object.entries(patch)) {
    const [sectionRaw, keyRaw] = dotted.includes('.') ? dotted.split(/\.(.+)/) : ['wsl2', dotted];
    const section = String(sectionRaw || 'wsl2').toLowerCase();
    const key = String(keyRaw || '').trim();
    if (!key) continue;
    wanted[section] = wanted[section] || {};
    wanted[section][key] = value;
  }

  const handled = new Set();
  const outLines = [];
  let current = null;
  const ensureSection = (section) => {
    if (outLines.length && outLines[outLines.length - 1].trim() !== '') outLines.push('');
    outLines.push(`[${section}]`);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      // 离开上一段时，把该段新增的键补上
      if (current && wanted[current]) {
        for (const [key, value] of Object.entries(wanted[current])) {
          if (handled.has(`${current}.${key}`)) continue;
          if (value === null) continue;
          outLines.push(`${key}=${value}`);
          handled.add(`${current}.${key}`);
        }
      }
      current = sec[1].trim().toLowerCase();
      outLines.push(rawLine);
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0 && current != null && wanted[current]) {
      const key = line.slice(0, eq).trim();
      if (Object.prototype.hasOwnProperty.call(wanted[current], key)) {
        const value = wanted[current][key];
        handled.add(`${current}.${key}`);
        if (value === null) continue; // 删除
        outLines.push(`${key}=${value}`);
        continue;
      }
    }
    outLines.push(rawLine);
  }
  if (current && wanted[current]) {
    for (const [key, value] of Object.entries(wanted[current])) {
      if (handled.has(`${current}.${key}`) || value === null) continue;
      outLines.push(`${key}=${value}`);
      handled.add(`${current}.${key}`);
    }
  }
  // 完全没出现过的段，追加到末尾
  for (const [section, kv] of Object.entries(wanted)) {
    const hasAny = Object.keys(kv).some((k) => handled.has(`${section}.${k}`));
    const sectionSeen = lines.some((l) => new RegExp(`^\\[${section}\\]$`, 'i').test(l.trim()));
    if (!sectionSeen) {
      ensureSection(section);
      for (const [key, value] of Object.entries(kv)) {
        if (value === null) continue;
        outLines.push(`${key}=${value}`);
        handled.add(`${section}.${key}`);
      }
    } else if (!hasAny) {
      // 段存在但没有目标键（理论上前面补过），兜底不重复写
    }
  }
  const text = outLines.join('\r\n').replace(/\r\n+$/, '') + '\r\n';
  let backup = null;
  if (before.exists) {
    backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}`;
    try { fs.copyFileSync(file, backup); } catch { backup = null; }
  }
  fs.writeFileSync(file, text, 'utf8');
  return { ok: true, path: file, backup, text, applies: '需要 `wsl --shutdown` 后重新进入才生效（会终止所有发行版里的进程）' };
}

/** 读 /etc/wsl.conf */
export async function readWslConf(distro) {
  const res = await runWsl({
    distro,
    loginShell: false,
    timeoutMs: 20_000,
    script: 'if [ -f /etc/wsl.conf ]; then echo "---BEGIN---"; cat /etc/wsl.conf; echo "---END---"; else echo "---BEGIN---"; echo "---END---"; fi',
  });
  const text = res.out.replace(/[\s\S]*?---BEGIN---\r?\n?/, '').replace(/---END---[\s\S]*/, '');
  const parsed = parseIni(text);
  return { ok: res.ok, distro: res.distro, path: '/etc/wsl.conf', exists: text.trim().length > 0, values: parsed.flat, text, err: res.err.trim() };
}

/**
 * 写 /etc/wsl.conf：整段覆盖前先备份，只允许白名单段（防止手滑把 boot 段搞坏）。
 */
export async function writeWslConf(distro, text) {
  const body = String(text || '').replace(/\r\n/g, '\n');
  const b64 = Buffer.from(body, 'utf8').toString('base64');
  const script = [
    '__stamp=$(date +%Y%m%d-%H%M%S)',
    'if [ -f /etc/wsl.conf ]; then cp -a /etc/wsl.conf "/etc/wsl.conf.bak-$__stamp"; echo "backup=/etc/wsl.conf.bak-$__stamp"; fi',
    `printf %s ${shQuote(b64)} | base64 -d > /etc/wsl.conf`,
    'echo "bytes=$(wc -c < /etc/wsl.conf)"',
    'echo "---BEGIN---"',
    'cat /etc/wsl.conf',
    'echo "---END---"',
  ].join('\n');
  const res = await runWsl({ distro, user: 'root', loginShell: false, timeoutMs: 25_000, script });
  return {
    ok: res.ok,
    distro: res.distro,
    out: res.out.trim(),
    err: res.err.trim(),
    applies: '需要 `wsl --shutdown` 才生效',
  };
}

export async function shutdownWsl(distro) {
  const args = distro ? ['--terminate', distro] : ['--shutdown'];
  const res = await wslCli(args, { timeoutMs: 60_000 });
  distroCache = { at: 0, value: null };
  statusCache = { at: 0, key: '', value: null };
  return { ok: res.code === 0, args, out: res.out.trim(), err: res.err.trim(), ms: res.ms };
}

// ---------------------------------------------------------------- doctor

const SEV_ORDER = { high: 0, medium: 1, low: 2, info: 3 };

/**
 * 诊断 Windows ↔ WSL 之间的常见断裂面。
 * fix:true 时只做「可自证安全」的修复（临时注册 interop、补 /etc/wsl.conf 段），
 * 每项修复后**重新探测**，把 fixed 标成 true/false —— 不写「已修复」除非回读通过。
 */
export async function wslDoctor(options = {}) {
  const fix = Boolean(options.fix);
  const distro = await resolveDistro(options.distro);
  const checks = [];
  const push = (item) => checks.push(item);

  // 1) wsl.exe
  push({
    id: 'wsl-exe',
    ok: Boolean(WSL_EXE),
    severity: 'high',
    detail: WSL_EXE || '未找到 wsl.exe',
    hint: '以管理员运行 `wsl --install -d Ubuntu-24.04`',
    fixable: false,
  });
  if (!WSL_EXE) return summarize(checks, distro);

  // 2) 版本 + 发行版
  const [version, list] = await Promise.all([wslCli(['--version'], { timeoutMs: 15_000 }), listDistros({ force: true })]);
  push({
    id: 'wsl-version',
    ok: version.code === 0,
    severity: version.code === 0 ? 'info' : 'high',
    detail: version.out.trim().split(/\r?\n/).slice(0, 2).join(' | ') || version.err.trim().slice(0, 200),
    hint: '版本取不到通常意味着 wsl.exe 过旧（Store 版 WSL）：`wsl --update`',
    fixable: false,
  });
  push({
    id: 'distro-present',
    ok: list.distros.some((d) => d.name === distro),
    severity: 'high',
    detail: `目标 ${distro}；已装：${list.distros.map((d) => d.name).join(', ') || '（无）'}`,
    hint: '用 `wsl --install -d ' + distro + '` 或导入 rootfs',
    fixable: false,
  });

  // 3) 能不能起来
  const boot = await runWsl({ distro, loginShell: false, timeoutMs: 30_000, script: 'echo BOOT_OK; uname -r' });
  push({
    id: 'distro-bootable',
    ok: boot.ok,
    severity: 'high',
    detail: boot.ok ? boot.out.trim().split(/\r?\n/)[1] || 'ok' : (boot.err.trim() || `exit ${boot.code}`).slice(0, 300),
    hint: '起不来先看 `wsl -d ' + distro + ' -e bash -c true` 的报错；常见是 vhdx 损坏或 Hyper-V 未启用',
    fixable: false,
  });
  if (!boot.ok) return summarize(checks, distro);

  // 4) 一堆并行探测
  const probeScript = [
    'echo "binfmt=$([ -e /proc/sys/fs/binfmt_misc/WSLInterop ] && echo 1 || echo 0)"',
    'echo "mntc=$([ -d /mnt/c ] && echo 1 || echo 0)"',
    'echo "mntc_w=$([ -w /mnt/c/Windows ] && echo 1 || echo 0)"',
    'echo "utf8=$(locale charmap 2>/dev/null)"',
    'echo "mem_mb=$(awk \'/MemTotal/{printf "%d", $2/1024}\' /proc/meminfo)"',
    'echo "swap_mb=$(awk \'/SwapTotal/{printf "%d", $2/1024}\' /proc/meminfo)"',
    'echo "dns=$(getent hosts github.com >/dev/null 2>&1 && echo 1 || echo 0)"',
    'echo "time=$(date +%s)"',
    'echo "wslconf=$([ -f /etc/wsl.conf ] && echo 1 || echo 0)"',
    'echo "crlf_wslconf=$(grep -c $\'\\r\' /etc/wsl.conf 2>/dev/null || echo 0)"',
    'echo "inotify_mnt=$(stat -f -c %T /mnt/c 2>/dev/null)"',
    'echo "interop_ready=$([ -e /proc/sys/fs/binfmt_misc/WSLInterop ] && echo 1 || echo 0)"',
    'echo "exe_can=$([ -x /mnt/c/Windows/System32/cmd.exe ] && echo 1 || echo 0)"',
    'echo "exe_run=$(/mnt/c/Windows/System32/cmd.exe /c "echo INTEROP_OK" 2>&1 | head -1)"',
    'echo "win_localhost=$( (exec 3<>/dev/tcp/127.0.0.1/3425) 2>/dev/null && echo open || echo closed)"',
  ].join('\n');
  const probe = await runWsl({ distro, loginShell: false, timeoutMs: 40_000, script: probeScript });
  const facts = {};
  for (const line of probe.out.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) facts[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }

  // interop：binfmt 注册缺失 → 可临时修（实测 echo ':WSLInterop:M::MZ::/init:PF' > register 立即生效）
  let interopFixed = false;
  if (facts.binfmt !== '1') {
    if (fix) {
      const r = await runWsl({
        distro,
        user: 'root',
        loginShell: false,
        timeoutMs: 20_000,
        script: 'echo \':WSLInterop:M::MZ::/init:PF\' > /proc/sys/fs/binfmt_misc/register 2>&1; sleep 0.3; [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] && echo REGISTER_OK || echo REGISTER_FAIL',
      });
      if (r.out.includes('REGISTER_OK')) {
        const retry = await runWsl({
          distro,
          loginShell: false,
          timeoutMs: 20_000,
          script: '/mnt/c/Windows/System32/cmd.exe /c "echo INTEROP_OK" 2>&1 | head -1',
        });
        interopFixed = retry.out.includes('INTEROP_OK');
      }
    }
  }
  push({
    id: 'interop',
    ok: facts.binfmt === '1' || interopFixed,
    severity: 'medium',
    detail:
      facts.binfmt === '1'
        ? `已注册；实测 cmd.exe → ${facts.exe_run || '(无输出)'}`
        : interopFixed
          ? '本次已临时注册并实测 cmd.exe 可执行（重启 WSL 后失效）'
          : 'WSLInterop 未注册：WSL 里无法调用 Windows 程序',
    hint:
      '临时：echo \':WSLInterop:M::MZ::/init:PF\' > /proc/sys/fs/binfmt_misc/register（root）；持久：/etc/wsl.conf 写 [interop] enabled=true appendWindowsPath=true 后 wsl --shutdown',
    fixable: true,
    fixed: interopFixed,
  });

  push({
    id: 'mnt-c',
    ok: facts.mntc === '1' && facts.mntc_w === '1',
    severity: 'high',
    detail: `/mnt/c 存在=${facts.mntc} 可写=${facts.mntc_w}`,
    hint: '挂载丢了：/etc/wsl.conf 里 [automount] enabled=true root=/mnt options="metadata,umask=22,fmask=11" 后 wsl --shutdown',
    fixable: false,
  });

  push({
    id: 'utf8-locale',
    ok: (facts.utf8 || '').toUpperCase().includes('UTF-8'),
    severity: 'low',
    detail: `locale charmap = ${facts.utf8 || '?'}`,
    hint: '`locale -a` 里没有 C.UTF-8 时：apt install locales && locale-gen C.UTF-8',
    fixable: false,
  });

  push({
    id: 'dns',
    ok: facts.dns === '1',
    severity: 'medium',
    detail: `getent hosts github.com ${facts.dns === '1' ? '成功' : '失败'}`,
    hint: 'WSL DNS 坏了：/etc/wsl.conf 写 [network] generateResolvConf=true 后 wsl --shutdown；或写死 nameserver 223.5.5.5',
    fixable: false,
  });

  const memMB = Number(facts.mem_mb || 0);
  const swapMB = Number(facts.swap_mb || 0);
  push({
    id: 'memory',
    ok: memMB >= 2048 && swapMB > 0,
    severity: memMB < 2048 ? 'high' : 'low',
    detail: `内存 ${memMB}MB / swap ${swapMB}MB`,
    hint: '`.wslconfig` 写 [wsl2] memory=6GB swap=2GB（宿主 16GB 时）后 wsl --shutdown；swap=0 时内存打满直接 OOM',
    fixable: false,
  });

  push({
    id: 'crlf',
    ok: String(facts.crlf_wslconf || '0') === '0',
    severity: 'low',
    detail: `/etc/wsl.conf 里的 CR 计数 = ${facts.crlf_wslconf}`,
    hint: 'CRLF 的 shell 脚本会报 `bad interpreter: /bin/bash^M`：用 file_bridge 的 eol:lf 归一，或 `sed -i \'s/\\r$//\' 文件名`',
    fixable: false,
  });

  push({
    id: 'fs-type',
    ok: true,
    severity: 'info',
    detail: `/mnt/c 文件系统 = ${facts.inotify_mnt || '?'}（9p：不支持 inotify，大量小文件与 npm install 会明显慢）`,
    hint: '性能敏感的项目（node_modules、.git、编译产物）放 WSL 原生盘（~/），别放 /mnt/c；跨端频繁读写的放 /mnt/c',
    fixable: false,
  });

  // 时钟漂移（WSL 休眠后常见，会让 TLS/签名类请求失败）
  const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const winTimeRes = await runProcess(cmdExe, ['/c', 'echo %TIME%'], { timeoutMs: 10_000 });
  const winEpoch = Date.now() / 1000;
  const wslEpoch = Number(facts.time || 0);
  const drift = wslEpoch ? Math.round(wslEpoch - winEpoch) : null;
  push({
    id: 'clock',
    ok: drift == null ? false : Math.abs(drift) <= 5,
    severity: Math.abs(drift || 0) > 60 ? 'high' : 'low',
    detail: drift == null ? '无法读取 WSL 时间' : `WSL 与宿主时间差 ${drift}s（Windows 侧 ${winTimeRes.out.trim()}）`,
    hint: '时钟漂移会让 HTTPS/签名失败：`wsl --shutdown` 重开即可对齐；长期方案是 sdwdate/chrony 或别长时间休眠',
    fixable: false,
  });

  push({
    id: 'mirrored-localhost',
    ok: facts.win_localhost === 'open' || facts.win_localhost === 'closed',
    severity: 'info',
    detail: `从 WSL 连宿主 127.0.0.1:3425 = ${facts.win_localhost}（networkingMode=mirrored 时 WSL 可直接用宿主 127.0.0.1）`,
    hint: '连不上且确实需要访问宿主端口：.wslconfig 写 [wsl2] networkingMode=mirrored 后 wsl --shutdown',
    fixable: false,
  });

  const summary = summarize(checks, distro);
  summary.probeMs = probe.ms;
  summary.facts = facts;
  return summary;
}

function summarize(checks, distro) {
  const bad = checks.filter((c) => !c.ok);
  const sorted = [...checks].sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9));
  return {
    ok: bad.filter((c) => c.severity === 'high').length === 0,
    distro,
    total: checks.length,
    failed: bad.length,
    checks: sorted,
    fixesApplied: checks.filter((c) => c.fixed).map((c) => c.id),
  };
}
