/**
 * @local/dsh-wsl 的纯逻辑层（零 dsh 依赖，可直接 node 调用做自测）。
 *
 * 七个工具的分工（别混用）：
 *   wsl_status   —— 先看环境：能不能干、坑在哪（不执行用户命令）
 *   wsl_sh       —— 进 WSL 执行（命令 / 脚本 / 指定 cwd / user / distro）
 *   win_exec     —— 回 Windows 执行（PowerShell / cmd / 直接 spawn）
 *   path_convert —— 两侧路径互转 + 存在性
 *   file_bridge  —— 跨端读/写/复制/哈希/列目录（处理 CRLF、BOM、+x）
 *   wsl_doctor   —— 诊断断裂面，并可选修复（interop 等），修完重新探测
 *   wsl_config   —— 读/写 .wslconfig 与 /etc/wsl.conf（带备份、说明生效条件）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WINDOWS } from './proc.js';
import { convertMany, convertPath } from './paths.js';
import {
  wslStatus,
  runWsl,
  wslDoctor,
  listDistros,
  readWslConf,
  writeWslConf,
  readWslconfig,
  writeWslconfig,
  shutdownWsl,
  wslCli,
  WSL_EXE,
} from './wsl.js';
import { runWin, winStatus, POWERSHELL } from './win.js';
import { inspect, readText, writeText, copyFile, hashFile, listDir } from './bridge.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.dirname(HERE);
export const STATE_DIR = path.join(PKG_ROOT, 'state');
export const LOG_DIR = path.join(PKG_ROOT, 'logs');
for (const dir of [STATE_DIR, LOG_DIR]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
}
const CONFIG_FILE = path.join(STATE_DIR, 'config.json');
const LOG_FILE = path.join(LOG_DIR, 'dsh-wsl.log');

export const DEFAULTS = {
  distro: '', // '' = 用默认发行版
  timeoutMs: 120000,
  loginShell: true,
  writeLog: true,
};

export function readConfig() {
  const fromDisk = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') Object.assign(fromDisk, parsed);
  } catch { /* 没有配置就用默认 */ }
  const merged = { ...DEFAULTS };
  for (const [key, value] of Object.entries(fromDisk)) {
    if (value !== undefined && value !== null) merged[key] = value;
  }
  if (process.env.DSH_WSL_DISTRO) merged.distro = process.env.DSH_WSL_DISTRO;
  if (process.env.DSH_WSL_TIMEOUT_MS) merged.timeoutMs = Number(process.env.DSH_WSL_TIMEOUT_MS) || merged.timeoutMs;
  return merged;
}

export function log(tag, message) {
  const line = `${new Date().toISOString()} [${tag}] ${message}\n`;
  try {
    if (readConfig().writeLog !== false) fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch { /* 日志失败不能影响主流程 */ }
}

function fmtHeader(fields) {
  return fields.filter(Boolean).join(' | ');
}

function tailBlock(label, text, limit = 20000) {
  const body = String(text == null ? '' : text);
  if (!body.trim()) return '';
  const clipped = body.length > limit ? `${body.slice(0, limit)}\n…（已截断，共 ${body.length} 字符）` : body;
  return `${label}\n${clipped.replace(/\s+$/, '')}`;
}

// ------------------------------------------------------------------ 各工具实现

export async function toolStatus(args = {}) {
  const cfg = readConfig();
  if (!IS_WINDOWS) {
    return `宿主不是 Windows（当前 ${process.platform}），WSL 桥不可用。`;
  }
  const status = await wslStatus({ distro: args.distro || cfg.distro || undefined, force: Boolean(args.refresh) });
  if (!status.ok && status.reason) {
    return `WSL 不可用：${status.reason}\n宿主：${status.host.platform} ${status.host.release} 内存 ${status.host.totalMemMB}MB`;
  }
  const lines = [];
  lines.push(fmtHeader([
    status.ok ? 'WSL 可用' : 'WSL 有异常',
    status.host.hostname,
    `${status.host.cpus} 核`,
    `内存 ${(status.host.totalMemMB / 1024).toFixed(1)}GB`,
  ]));
  lines.push(`wsl.exe: ${status.wsl.exe || '(未找到)'}`);
  lines.push(`版本: ${status.wsl.version || '(读不到)'}`);
  const distroLines = (status.wsl.distros || [])
    .map((d) => `${d.isDefault ? '*' : ' '}${d.name} [${d.state}${d.version ? `, v${d.version}` : ''}]`)
    .join('  ');
  lines.push(`发行版: ${distroLines || '(无)'}`);
  if (status.wsl.vhdx) {
    lines.push(`vhdx: ${status.wsl.vhdx.path}${status.wsl.vhdx.sizeGB ? `（实占 ${status.wsl.vhdx.sizeGB}GB）` : ''}`);
  } else if (status.wsl.vhdxAll && status.wsl.vhdxAll.length) {
    lines.push(`vhdx: 当前发行版未在注册表匹配到；其它发行版：${status.wsl.vhdxAll.map((v) => `${v.distro}=${v.sizeGB}GB`).join(', ')}`);
  }
  if (status.inside && status.inside.ok) {
    const i = status.inside;
    lines.push(`发行版内部: user=${i.user || '?'} os=${i.os || '?'}`);
    lines.push(`内核: ${i.kernel || '?'} | 内存 ${i.mem_total_mb || '?'}MB / swap ${i.swap_total_mb || '?'}MB | load ${i.loadavg || '?'}`);
    lines.push(`根分区: ${i.root_fs || '?'}${i.mnt_c ? ` | /mnt/c: ${i.mnt_c}` : ' | ⚠ /mnt/c 未挂载'}`);
    lines.push(`locale=${i.locale || '?'} | binfmt interop=${i.interop_binfmt || '?'} | resolv=${i.resolv || '?'}`);
  } else if (status.inside) {
    lines.push(`⚠ 发行版内部探测失败（exit ${status.inside.code}）：${status.inside.err || ''}`);
  }
  const cfgValues = status.wslconfig && status.wslconfig.values ? status.wslconfig.values : {};
  if (status.wslconfig && status.wslconfig.exists) {
    const flat = Object.entries(cfgValues).map(([k, v]) => `${k.replace(/^wsl2\./, '')}=${v}`).join(' ');
    lines.push(`.wslconfig: ${flat}`);
  } else {
    lines.push('.wslconfig: 没有（全部走默认：内存=宿主一半、swap=宿主 1/4）');
  }
  if (status.warnings && status.warnings.length) {
    lines.push('⚠ 注意：');
    for (const warning of status.warnings) lines.push(`  - ${warning}`);
  }
  lines.push(`耗时 ${status.ms}ms`);
  log('status', `${status.ok ? 'ok' : 'degraded'} ${status.ms}ms`);
  return lines.join('\n');
}

export async function toolSh(args = {}) {
  const cfg = readConfig();
  if (!IS_WINDOWS) return '宿主不是 Windows，wsl_sh 不可用。';
  const started = Date.now();
  const res = await runWsl({
    distro: args.distro || cfg.distro || undefined,
    command: args.command,
    script: args.script,
    cwd: args.cwd,
    user: args.user,
    env: args.env,
    loginShell: args.loginShell == null ? cfg.loginShell !== false : Boolean(args.loginShell),
    timeoutMs: Number(args.timeoutMs) || cfg.timeoutMs,
    stdin: args.stdin,
  });
  const head = `[${res.ok ? 'exit 0' : `exit ${res.code}`} | ${res.ms}ms | ${res.distro}${res.cwd ? ` | cwd=${res.cwd}` : ''}]`;
  const body = [
    head,
    tailBlock('--- stdout ---', res.out) || '--- stdout ---\n(空)',
    res.err && res.err.trim() ? tailBlock('--- stderr ---', res.err, 8000) : null,
  ].filter(Boolean);
  log('sh', `${res.ok ? 'ok' : `fail(${res.code})`} ${res.ms}ms ${String(args.command || args.script || '').slice(0, 80)}`);
  if (res.killed) body.push('（超时已终止进程树）');
  return body.join('\n');
}

export async function toolWin(args = {}) {
  if (!IS_WINDOWS) return '宿主不是 Windows，win_exec 不可用。';
  const cfg = readConfig();
  const res = await runWin({
    script: args.script,
    command: args.command,
    shell: args.shell || 'auto',
    file: args.file,
    args: args.args,
    cwd: args.cwd,
    env: args.env,
    stdin: args.stdin,
    timeoutMs: Number(args.timeoutMs) || cfg.timeoutMs,
  });
  const head = `[${res.ok ? 'exit 0' : `exit ${res.code}`} | ${res.ms}ms | shell=${res.shell}${res.exe ? ` (${res.exe})` : ''}]`;
  const body = [head, tailBlock('--- stdout ---', res.out) || '--- stdout ---\n(空)'];
  if (res.err && res.err.trim()) body.push(tailBlock('--- stderr ---', res.err, 8000));
  if (res.killed) body.push('（超时已终止进程树）');
  log('win', `${res.ok ? 'ok' : `fail(${res.code})`} ${res.ms}ms ${res.shell}`);
  return body.join('\n');
}

export async function toolPath(args = {}) {
  const cfg = readConfig();
  const list = Array.isArray(args.paths) ? args.paths : [args.paths].filter(Boolean);
  if (!list.length) return '给 paths（字符串或字符串数组）。';
  let distro = args.distro || cfg.distro || '';
  if (!distro) {
    const known = await listDistros();
    distro = known.defaultDistro || 'Ubuntu-24.04';
  }
  const rows = convertMany(list, { distro });
  const wantExists = args.checkExists !== false;
  const lines = [`发行版基准：${distro}`];
  for (const row of rows) {
    lines.push('');
    lines.push(`输入  : ${row.input}`);
    lines.push(`形态  : ${row.kind}${row.note ? `（${row.note}）` : ''}`);
    lines.push(`Windows: ${row.win || '(不可映射)'}`);
    lines.push(`WSL    : ${row.wsl || '(不可映射)'}`);
    if (wantExists && row.win) {
      try {
        const st = fs.statSync(row.win);
        lines.push(`存在  : 是${st.isDirectory() ? '（目录）' : `（${st.size} 字节，mtime ${st.mtime.toISOString()}）`}`);
      } catch {
        lines.push('存在  : 否（或该端不可达）');
      }
    }
  }
  if (rows.length > 1) {
    lines.push('');
    lines.push('一键取 WSL 形式：' + rows.map((r) => r.wsl).filter(Boolean).join(' '));
  }
  return lines.join('\n');
}

export async function toolBridge(args = {}) {
  const cfg = readConfig();
  const action = args.action || 'inspect';
  const options = { distro: args.distro || cfg.distro || undefined };
  switch (action) {
    case 'inspect': {
      const info = await inspect(args.path, { ...options, checkExec: true });
      if (!info.exists) return `不存在或不可达：${args.path}\n${info.error || ''}\nWindows 视角: ${info.win || '-'}\nWSL 视角: ${info.wsl || '-'}`;
      const lines = [
        `路径: ${info.win}`,
        `WSL : ${info.wsl}`,
        info.isDirectory ? '类型: 目录' : `类型: 文件 ${info.sizeHuman}（${info.sizeBytes} 字节）`,
        `mtime: ${info.mtime} | mode: ${info.mode}`,
      ];
      if (!info.isDirectory) {
        lines.push(`行尾: ${info.eol}${info.eol === 'mixed' ? `（CRLF ${info.crlf} / LF ${info.lf} —— 混用，脚本会出问题）` : ''}`);
        lines.push(`BOM: ${info.bom ? '有（JSON/YAML/SH 常因此解析失败）' : '无'} | 二进制: ${info.binary ? '是' : '否'}`);
        if (info.executable != null) lines.push(`可执行位: ${info.executable ? '有' : '无（.sh 需要 chmod +x）'}`);
      }
      return lines.join('\n');
    }
    case 'read': {
      const res = await readText(args.path, { ...options, maxBytes: args.maxBytes, eol: args.eol });
      if (!res.ok) return `读取失败：${res.error}`;
      return [
        `路径: ${res.path} | ${res.sizeBytes} 字节 | 行尾 ${res.eol} | BOM ${res.bom ? '有' : '无'}`,
        tailBlock('--- 内容 ---', res.text, Number(args.maxBytes) || 200000),
      ].join('\n');
    }
    case 'write': {
      const res = await writeText(args.path, args.text, {
        ...options,
        eol: args.eol || 'lf',
        bom: Boolean(args.bom),
        executable: Boolean(args.executable),
      });
      if (!res.ok) return `写入失败：${res.error}`;
      return [
        `已写入: ${res.path}`,
        `WSL 侧: ${res.wsl}`,
        `字节: ${res.bytes} | 行尾: ${res.eolApplied} | BOM: ${res.bom ? '有' : '无'}${res.executable != null ? ` | +x: ${res.executable ? '已设置' : '设置失败'}` : ''}`,
        res.backup ? `备份: ${res.backup}` : '（原文件不存在，无备份）',
      ].join('\n');
    }
    case 'copy': {
      const res = await copyFile(args.from || args.path, args.to, { ...options, eol: args.eol || 'keep' });
      if (!res.ok && res.error) return `复制失败：${res.error}`;
      return [
        `源: ${res.from.win} → WSL ${res.from.wsl}`,
        `目: ${res.to.win} → WSL ${res.to.wsl}`,
        `字节: ${res.bytes} | 行尾转换: ${res.converted ? '是' : '否'}`,
        `sha256 源: ${res.from.sha256}`,
        `sha256 目: ${res.to.sha256}`,
        res.note,
      ].join('\n');
    }
    case 'hash': {
      const res = await hashFile(args.path, options);
      if (!res.ok) return `哈希失败：${res.error}`;
      return `路径: ${res.path}\nWSL : ${res.wsl}\n大小: ${res.sizeBytes} 字节\nsha256: ${res.sha256}`;
    }
    case 'ls': {
      const res = await listDir(args.path, { ...options, limit: args.limit });
      if (!res.ok) return `列目录失败：${res.error}`;
      const lines = [`${res.path}（共 ${res.total} 项${res.truncated ? '，已截断' : ''}）`];
      for (const entry of res.entries) {
        lines.push(`  ${entry.dir ? '[D]' : '   '} ${entry.name}${entry.sizeBytes != null ? `  ${entry.sizeBytes}B` : ''}`);
      }
      return lines.join('\n');
    }
    default:
      return `未知 action：${action}（可用 inspect / read / write / copy / hash / ls）`;
  }
}

export async function toolDoctor(args = {}) {
  const cfg = readConfig();
  const result = await wslDoctor({ distro: args.distro || cfg.distro || undefined, fix: Boolean(args.fix) });
  const lines = [
    `${result.ok ? '体检通过（无高危项）' : '体检发现高危项'}：${result.total - result.failed}/${result.total} 正常，发行版 ${result.distro}`,
  ];
  for (const check of result.checks) {
    const mark = check.ok ? 'OK  ' : check.severity === 'high' ? 'FAIL' : 'WARN';
    lines.push(`${mark} ${check.id}: ${check.detail}`);
    if (!check.ok && check.hint) lines.push(`     → ${check.hint}`);
    if (check.fixed) lines.push('     → 本次已自动修复并回读通过');
  }
  if (result.fixesApplied && result.fixesApplied.length) {
    lines.push(`已自动修复: ${result.fixesApplied.join(', ')}`);
  }
  if (args.verbose) lines.push(`facts: ${JSON.stringify(result.facts)}`);
  log('doctor', `${result.ok ? 'ok' : 'issues'} failed=${result.failed}/${result.total} fixed=${(result.fixesApplied || []).length}`);
  return lines.join('\n');
}

export async function toolConfig(args = {}) {
  const cfg = readConfig();
  const target = args.target || 'wslconfig';
  const action = args.action || 'read';

  if (target === 'plugin') {
    if (action === 'read') return `插件配置（${CONFIG_FILE}）：\n${JSON.stringify(readConfig(), null, 2)}`;
    const patch = args.patch || {};
    const current = readConfig();
    const next = { ...current, ...patch };
    try {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
      return `已写入 ${CONFIG_FILE}\n${JSON.stringify(next, null, 2)}\n（每次调用都重读磁盘，改完即生效，不用重启 DSH）`;
    } catch (error) {
      return `写入失败：${String((error && error.message) || error)}`;
    }
  }

  if (target === 'wslconfig') {
    if (action === 'read') {
      const current = readWslconfig();
      const flat = Object.entries(current.values).map(([k, v]) => `  ${k} = ${v}`).join('\n') || '  (空)';
      return `文件: ${current.path}（${current.exists ? '存在' : '不存在'}）\n${flat}\n\n宿主内存 ${Math.round((await wslStatus({ distro: cfg.distro || undefined })).host.totalMemMB)}MB`;
    }
    if (action === 'write') {
      const res = writeWslconfig(args.patch || {});
      return `已写入 ${res.path}\n${res.backup ? `备份: ${res.backup}\n` : ''}--- 新内容 ---\n${res.text}\n${res.applies}`;
    }
    if (action === 'shutdown') {
      const res = await shutdownWsl(args.distro || cfg.distro || undefined);
      return `${res.ok ? '已终止' : '终止失败'}：${res.args.join(' ')}\n${res.out || res.err}\n下次调用会自动重新启动发行版。`;
    }
  }

  if (target === 'wslconf') {
    if (action === 'read') {
      const res = await readWslConf(args.distro || cfg.distro || undefined);
      return `发行版 ${res.distro} 的 /etc/wsl.conf（${res.exists ? '存在' : '不存在'}）：\n${res.text || '(空)'}`;
    }
    if (action === 'write') {
      if (!args.text) return 'target=wslconf 且 action=write 时必须给 text（整份 /etc/wsl.conf 内容）';
      const res = await writeWslConf(args.distro || cfg.distro || undefined, args.text);
      return `${res.ok ? '已写入' : '写入失败'}：${res.out || res.err}\n${res.applies}`;
    }
    if (action === 'shutdown') {
      const res = await shutdownWsl(args.distro || cfg.distro || undefined);
      return `${res.ok ? '已终止' : '终止失败'}：${args.applies || ''}\n${res.out || res.err}`;
    }
  }

  return `未支持：target=${target} action=${action}（可用 target=wslconfig|wslconf|plugin；action=read|write|shutdown）`;
}

// ------------------------------------------------------------------ 工具定义

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (args, value) => [{
    type: 'text',
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }],
};

function asText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/** 统一执行壳：永远返回字符串；异常也变成可读结果，不让工具链报错。 */
async function guarded(label, fn) {
  try {
    return asText(await fn());
  } catch (error) {
    log('tool-throw', `${label}: ${error && error.stack ? error.stack : error}`);
    return asText({ ok: false, error: `工具内部异常：${String((error && error.message) || error)}` });
  }
}

const TIMEOUT_PARAM = {
  type: 'number',
  description: '超时毫秒，默认 120000；到点会 taskkill 整个进程树（返回 killed=true）。长任务（apt/编译/下载）请调大。',
};

export const toolDefinitions = [
  {
    name: 'wsl_status',
    description: 'Windows ↔ WSL 环境体检（只读，不执行用户命令）：wsl.exe 版本、发行版列表与默认发行版、运行状态、发行版内部用户/内核/内存/swap/根分区//mnt/c、vhdx 实占、.wslconfig 关键项，以及会自动点出已知坑（swap=0、内存上限过低、interop 未注册、/mnt/c 丢失、vhdx 膨胀）。判断「现在能不能跨端干活、该走哪条路」时先调它。',
    parameters: {
      type: 'object',
      properties: {
        distro: { type: 'string', description: '指定发行版（默认用默认发行版）' },
        refresh: { type: 'boolean', description: 'true = 忽略 60 秒缓存，强制重查' },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('wsl_status', () => toolStatus(args || {})); },
  },
  {
    name: 'wsl_sh',
    description: '在 WSL（Linux）里执行命令或脚本。三种用法：①command 一行命令；②script 多行脚本（自动 base64 传入，零转义，可含引号/管道/heredoc）；③cwd 指定工作目录（Windows 路径会自动转成 /mnt/…）。返回 exit code、stdout/stderr、耗时。要点：DSH 宿主在 Windows，所以这里不需要先跑 wsl.exe；PATH/登录环境默认走 bash -lc。需要 Windows 侧命令请用 win_exec，不要在这里套 cmd.exe（除非 interop 已修）。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '一行 bash 命令（与 script 二选一）' },
        script: { type: 'string', description: '多行 bash 脚本（推荐；base64 传入，引号/换行/中文都安全）' },
        cwd: { type: 'string', description: '工作目录，Windows（C:\\x）或 WSL（/mnt/c/x、/root）路径都行' },
        distro: { type: 'string', description: '发行版名，默认用默认发行版' },
        user: { type: 'string', description: '以哪个用户执行（默认发行版默认用户；装包/改系统文件用 root）' },
        env: { type: 'object', description: '额外环境变量（会 export 进脚本）', additionalProperties: { type: 'string' } },
        stdin: { type: 'string', description: '要喂给命令的标准输入' },
        loginShell: { type: 'boolean', description: '默认 true（bash -lc，带上 /etc/profile 的 PATH）；要最小环境用 false' },
        timeoutMs: TIMEOUT_PARAM,
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('wsl_sh', () => toolSh(args || {})); },
  },
  {
    name: 'win_exec',
    description: '在 Windows 侧执行（宿主原生命令，不是 WSL）：默认走 PowerShell（自动 base64 编码，零转义，中文安全，优先 pwsh 7 退回 5.1），也可 shell=cmd 或 shell=direct（直接 spawn 某个 exe）。用于：调 Windows 程序/服务、schtasks、注册表、剪贴板、GUI 启动、读取 Windows 侧状态。注意它会以 DSH 宿主的权限运行（通常非提权），需要管理员时用 admin 工具链。',
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'PowerShell 脚本（推荐，多行安全）' },
        command: { type: 'string', description: '单行命令；shell=cmd 时作为 cmd /c 的命令行' },
        shell: { type: 'string', enum: ['auto', 'pwsh', 'powershell', 'cmd', 'direct'], description: '默认 auto（pwsh→powershell）；direct 需要 file' },
        file: { type: 'string', description: 'shell=direct 时要执行的 exe 绝对路径' },
        args: { type: 'array', items: { type: 'string' }, description: 'shell=direct 时的参数数组' },
        cwd: { type: 'string', description: '工作目录（Windows 路径）' },
        env: { type: 'object', description: '额外环境变量', additionalProperties: { type: 'string' } },
        stdin: { type: 'string', description: '标准输入' },
        timeoutMs: TIMEOUT_PARAM,
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('win_exec', () => toolWin(args || {})); },
  },
  {
    name: 'path_convert',
    description: 'Windows ↔ WSL 路径互转（含存在性检查）。支持 C:\\x、C:/x、\\\\?\\C:\\x、/mnt/c/x、/home/x、\\\\wsl$\\Distro\\x、\\\\wsl.localhost\\Distro\\x、以及相对路径（不猜，原样标记）。一次可传多个路径。用途：给 WSL 命令准备绝对路径、把 WSL 报错里的路径翻回 Windows、或检查某个文件两端是否都可见。',
    parameters: {
      type: 'object',
      properties: {
        paths: {
          anyOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
          description: '一个路径或路径数组',
        },
        distro: { type: 'string', description: '发行版名（决定 \\\\wsl$ 里的主机名，默认默认发行版）' },
        checkExists: { type: 'boolean', description: '是否检查存在性，默认 true' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('path_convert', () => toolPath(args || {})); },
  },
  {
    name: 'file_bridge',
    description: '跨端文件操作（宿主统一用 Node fs，自动处理 Windows 原生路径与 \\\\wsl$ 路径）。action：inspect（大小/行尾/BOM/是否二进制/+x）、read、write（可指定 eol=lf|crlf 与 bom，解决 CRLF 脚本 bad interpreter）、copy（跨端复制并给两端 sha256 校验）、hash、ls。写文件前自动备份同名 .bak-时间戳。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['inspect', 'read', 'write', 'copy', 'hash', 'ls'], description: '默认 inspect' },
        path: { type: 'string', description: '目标路径（Windows 或 WSL 形式都行）' },
        from: { type: 'string', description: 'copy 的源路径' },
        to: { type: 'string', description: 'copy 的目标路径' },
        text: { type: 'string', description: 'write 的内容' },
        eol: { type: 'string', enum: ['keep', 'lf', 'crlf'], description: '行尾处理：write 默认 lf，copy 默认 keep' },
        bom: { type: 'boolean', description: 'write 时是否加 UTF-8 BOM（默认不加；.ps1 在某些宿主下需要 BOM）' },
        executable: { type: 'boolean', description: 'write 后 chmod +x（仅 WSL 原生盘有效）' },
        maxBytes: { type: 'number', description: 'read 的最大字节数，默认 2MB' },
        limit: { type: 'number', description: 'ls 的最大条数，默认 200' },
        distro: { type: 'string', description: '发行版名（解析 \\\\wsl$ 与 chmod 时用）' },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('file_bridge', () => toolBridge(args || {})); },
  },
  {
    name: 'wsl_doctor',
    description: 'Windows ↔ WSL 断裂面诊断：wsl.exe/版本/发行版是否在、能否启动、interop（WSL 里能不能调 Windows 程序）、/mnt/c 挂载与可写、locale、DNS、内存与 swap、CRLF、文件系统类型（9p 无 inotify）、时钟漂移、mirrored 网络。fix:true 时只做可自证安全的修复（注册 WSLInterop），修完重新探测并回读验证。跨端出现「命令找不到 / 乱码 / 没权限 / 连不上 / 慢」时先跑它。',
    parameters: {
      type: 'object',
      properties: {
        distro: { type: 'string', description: '发行版名' },
        fix: { type: 'boolean', description: 'true = 尝试自动修复可修项（当前：临时注册 WSLInterop）' },
        verbose: { type: 'boolean', description: 'true = 附原始探测 facts' },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('wsl_doctor', () => toolDoctor(args || {})); },
  },
  {
    name: 'wsl_config',
    description: '读写 WSL 配置：target=wslconfig 改 %USERPROFILE%\\.wslconfig（memory/swap/processors/networkingMode/automount…，只改指定键、其它原样保留、自动备份）；target=wslconf 改发行版内 /etc/wsl.conf（需 root，自动备份）；target=plugin 改本插件默认发行版与超时。action=shutdown 执行 wsl --shutdown/--terminate 让配置生效（会终止发行版内所有进程）。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['wslconfig', 'wslconf', 'plugin'], description: '默认 wslconfig' },
        action: { type: 'string', enum: ['read', 'write', 'shutdown'], description: '默认 read' },
        patch: { type: 'object', description: 'wslconfig/plugin 的写入内容（键值对，如 {"wsl2.memory":"6GB","wsl2.swap":"2GB"}；值为 null 表示删除该键）', additionalProperties: true },
        text: { type: 'string', description: 'target=wslconf 且 action=write 时的整份 /etc/wsl.conf 内容' },
        distro: { type: 'string', description: '发行版名' },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('wsl_config', () => toolConfig(args || {})); },
  },
];

export const __internals = {
  convertPath,
  convertMany,
  wslStatus,
  winStatus,
  runWsl,
  runWin,
  wslDoctor,
  readWslconfig,
  parseIniSafe: readWslconfig,
  WSL_EXE,
  POWERSHELL,
  paths: path,
};
