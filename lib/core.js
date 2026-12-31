/**
 * @local/dsh-wsl 的纯逻辑层（零 dsh 依赖，可直接 node 调用做自测）。
 *
 * 十个工具的分工（别混用）：
 *   wsl_status   —— 先看环境：能不能干、坑在哪（不执行用户命令）
 *   wsl_sh       —— 进 WSL 执行（命令 / 脚本 / 指定 cwd / user / distro）
 *   win_exec     —— 回 Windows 执行（PowerShell / cmd / 直接 spawn）
 *   path_convert —— 两侧路径互转 + 存在性
 *   file_bridge  —— 跨端读/写/复制/哈希/列目录（处理 CRLF、BOM、+x）
 *   wsl_doctor   —— 诊断断裂面，并可选修复（interop 等），修完重新探测
 *   wsl_config   —— 读/写 .wslconfig 与 /etc/wsl.conf（带备份、说明生效条件）
 *   wsl_config_audit —— 离线只读审计 .wslconfig / wsl.conf（语法、重复键、取值与已知坑）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WINDOWS } from './proc.js';
import { convertMany, convertPath, shQuote } from './paths.js';
import { defaultDistroSync } from './distro.js';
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
import { startWslJob, getJob, listJobs, tailJob, killJob } from './jobs.js';
import { mirrorCommand, mirrorPath, classifyInput, loadCommandMap, DEFAULT_COMMAND_MAP } from './mirror.js';
import { sessionStatus, closeSessions, warmUp } from './session.js';
import { toolConfigAudit, auditConfigText } from './config-audit.js';
export { toolConfigAudit, auditConfigText };

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.dirname(HERE);
export const STATE_DIR = path.join(PKG_ROOT, 'state');
export const LOG_DIR = path.join(PKG_ROOT, 'logs');
export const OUTPUT_DIR = path.join(LOG_DIR, 'output');
export const JOB_DIR = path.join(STATE_DIR, 'jobs');
for (const dir of [STATE_DIR, LOG_DIR, OUTPUT_DIR, JOB_DIR]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
}
const CONFIG_FILE = path.join(STATE_DIR, 'config.json');
const LOG_FILE = path.join(LOG_DIR, 'dsh-wsl.log');

export const DEFAULTS = {
  distro: '', // '' = 用默认发行版
  timeoutMs: 120000,
  loginShell: true,
  writeLog: true,
  // 映射 / 加速（默认开）
  warm: true, // true = 用常驻 WSL 会话跑命令（省掉每次 wsl.exe 冷启动）
  warmIdleMs: 600000, // 常驻会话空闲多久自动关（毫秒）
  mirror: true, // true = wsl_sh 自动把 Windows 命令/裸路径镜像成 WSL 等价写法
  mirrorPaths: true, // mirror 时是否连路径一起镜像（C:\x → /mnt/c/x）
};

// config.json 很小，但 log() 每次写日志都会 readConfig()。用 (mtime,size) 缓存
// 吸收重复的读盘 + JSON.parse：文件没改就只 stat 一次。文件不存在时 key 恒为
// 'none'，同样命中缓存（默认值 + 环境变量）。config.json 改动会更新 mtime → 立即失效。
let _cfgCache = { key: '\u0000', value: null };
export function readConfig() {
  let cacheKey = 'none';
  try {
    const st = fs.statSync(CONFIG_FILE);
    cacheKey = `${st.mtimeMs}:${st.size}`;
  } catch { /* 没有配置文件，用默认 */ }
  if (_cfgCache.value && _cfgCache.key === cacheKey) return _cfgCache.value;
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
  _cfgCache = { key: cacheKey, value: merged };
  return merged;
}

/** 只读磁盘原始配置（不带默认值/环境变量合并）。回写配置只能以它为底，防止把
 *  DSH_WSL_DISTRO / DSH_WSL_TIMEOUT_MS 这类临时覆盖固化进 state/config.json。 */
export function readDiskConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* 没有或坏了都当空对象 */ }
  return {};
}

/** 原子写配置：先备份旧文件，再写临时文件 + rename（避免半截 JSON）。 */
export function writeDiskConfig(next) {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
      fs.copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.bak-${stamp}`);
    }
  } catch { /* 备份失败不影响写入 */ }
  const tmp = `${CONFIG_FILE}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
  _cfgCache = { key: '\u0000', value: null };
}

// 日志文件上限 2MB，超过就转到 .1（只保留一份旧档），避免长期调用无限增长。
const LOG_MAX_BYTES = 2 * 1024 * 1024;
let _logOps = 0;
function _rotateLogIfNeeded() {
  try {
    if (fs.statSync(LOG_FILE).size <= LOG_MAX_BYTES) return;
    try { fs.rmSync(`${LOG_FILE}.1`, { force: true }); } catch { /* ignore */ }
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch { /* 文件还没创建或轮转失败都不影响主流程 */ }
}

export function log(tag, message) {
  const line = `${new Date().toISOString()} [${tag}] ${message}\n`;
  try {
    if (readConfig().writeLog !== false) {
      if ((_logOps++ % 200) === 0) _rotateLogIfNeeded();
      // 异步追加：日志是旁路，绝不能因为磁盘慢（尤其 /mnt/c 9p）把宿主事件循环卡住。
      // 失败静默（日志本身出问题不该影响主流程）。O_APPEND 保证每次追加原子、顺序按调用序。
      fs.appendFile(LOG_FILE, line, () => {});
    }
  } catch { /* 日志失败不能影响主流程 */ }
}

function fmtHeader(fields) {
  return fields.filter(Boolean).join(' | ');
}

let _outSeq = 0;
// 把完整输出落盘到 logs/output/，返回绝对路径；失败返回 null（不抛）。
function persistOutput(body) {
  try {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    _outSeq += 1;
    const name = `${stamp}-${String(_outSeq).padStart(4, '0')}.log`;
    const full = path.join(OUTPUT_DIR, name);
    fs.writeFileSync(full, body, 'utf8');
    return full;
  } catch {
    return null;
  }
}

// 输出截断：默认显示开头 cap 字符；opts.tail=true 显示末尾。超限时把完整输出落盘并给分页读取指引。
// opts: { tail:boolean, saveFull:boolean, maxChars:number }
function tailBlock(label, text, limit = 20000, opts = {}) {
  const body = String(text == null ? '' : text);
  if (!body.trim()) return '';
  const cap = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : limit;
  if (body.length <= cap) return `${label}\n${body.replace(/\s+$/, '')}`;
  const useTail = Boolean(opts.tail);
  const shown = useTail ? body.slice(body.length - cap) : body.slice(0, cap);
  const omitted = body.length - cap;
  const bytes = Buffer.byteLength(body, 'utf8');
  const parts = [
    `${label}\n${shown.replace(/\s+$/, '')}`,
    `…（已截断：显示${useTail ? '末尾' : '开头'} ${cap} 字符，共 ${body.length} 字符 / ${bytes} 字节，省略 ${omitted} 字符）`,
  ];
  const saved = opts.saveFull === false ? null : persistOutput(body);
  if (saved) {
    parts.push(`完整输出已落盘: ${saved}`);
    parts.push(`分页读取: file_bridge action=read path="${saved}" offset=0 maxBytes=200000（用返回的 nextOffset 继续）`);
  } else {
    parts.push('（完整输出落盘失败：logs/output 不可写）');
  }
  return parts.join('\n');
}

// ------------------------------------------------------------------ 各工具实现

// 退出码语义：把插件自己造的负数码与 bash 常见码翻成一句人话，附在行首 [exit N (...)]
// 目的：光看 -9 / 96 / -2 无法判断是「用户 kill 的」还是「cwd 不存在」，容易误判成命令本身出错。
export function exitReason(code) {
  const n = Number(code);
  if (n === 0 || code == null) return '';
  const map = {
    '-1': 'WSL 不可用：找不到 wsl.exe',
    '-2': '命令构造失败：脚本编码/临时文件写入出错',
    '-9': '被终止：kill 或超时',
    '96': '工作目录不存在或无法进入',
    '126': '命令存在但不可执行（权限/格式，如 CRLF）',
    '127': '命令未找到',
    '130': '被 Ctrl-C 中断',
    '137': '被 SIGKILL 终止',
  };
  return map[String(n)] || '';
}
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
  if (args.background) {
    const job = await startWslJob({
      distro: args.distro || cfg.distro || undefined,
      command: args.command,
      script: args.script,
      cwd: args.cwd,
      user: args.user,
      env: args.env,
      loginShell: args.loginShell == null ? cfg.loginShell !== false : Boolean(args.loginShell),
      stdin: args.stdin,
      label: args.label,
    });
    log('sh-bg', `start ${job.id} ${String(args.command || args.script || '').slice(0, 60)}`);
    if (job.status === 'failed') {
      return `后台启动失败：${job.error || '未知错误'}（jobId=${job.id}）`;
    }
    return [
      `已在后台启动：jobId = ${job.id}`,
      `pid = ${job.runnerPid || '-'} | distro = ${job.distro || '(默认)'}`,
      '用 wsl_job 查看：',
      `  action=status jobId=${job.id}   # 元数据/是否结束`,
      `  action=tail   jobId=${job.id}   # 看输出（可 maxBytes 分页）`,
      `  action=kill   jobId=${job.id}   # 终止进程树`,
      '（输出落盘在 state/jobs/，进程结束后仍可读）',
    ].join('\n');
  }
  // ── 映射：把 Windows 命令/裸路径镜像成 WSL 等价写法（可用 mirror:false 关掉单次）──
  let effCommand = args.command;
  let mirrorInfo = null;
  const useMirror = args.mirror == null ? cfg.mirror !== false : Boolean(args.mirror);
  if (useMirror && args.command && !args.raw) {
    const mr = mirrorCommand(args.command, 'wsl', { mapPaths: cfg.mirrorPaths !== false, commandMap: loadCommandMap(STATE_DIR) });
    if (mr.mapped && mr.out !== args.command) {
      effCommand = mr.out;
      mirrorInfo = mr;
    }
  }
  const useWarm = args.warm == null ? cfg.warm !== false : Boolean(args.warm);
  const res = await runWsl({
    distro: args.distro || cfg.distro || undefined,
    command: effCommand,
    script: args.script,
    cwd: args.cwd,
    user: args.user,
    env: args.env,
    loginShell: args.loginShell == null ? cfg.loginShell !== false : Boolean(args.loginShell),
    timeoutMs: Number(args.timeoutMs) || cfg.timeoutMs,
    stdin: args.stdin,
    warm: useWarm,
    idleMs: cfg.warmIdleMs,
  });
  const page = { maxChars: args.maxChars, tail: Boolean(args.tail) };
  const rcSh = exitReason(res.ok ? 0 : res.code);
  const warmTag = res.warm ? ' | 映射·warm' : (res.warmFallback ? ' | 映射·冷启动回落' : '');
  const head = `[${res.ok ? 'exit 0' : `exit ${res.code}${rcSh ? ` (${rcSh})` : ''}`} | ${res.ms}ms | ${res.distro}${res.cwd ? ` | cwd=${res.cwd}` : ''}${warmTag}]`;
  const body = [head];
  if (mirrorInfo) {
    body.push(`映射: ${mirrorInfo.command.from || '(路径)'} → ${String(effCommand).slice(0, 120)}${mirrorInfo.pathCount ? `（含 ${mirrorInfo.pathCount} 个路径镜像）` : ''}`);
  }
  if (res.warmFallback) body.push(`（常驻会话不可用，已回落冷启动：${res.warmFallback}）`);
  body.push(tailBlock('--- stdout ---', res.out, 20000, page) || '--- stdout ---\n(空)');
  if (res.err && res.err.trim()) body.push(tailBlock('--- stderr ---', res.err, 8000, page));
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
  const rcWin = exitReason(res.ok ? 0 : res.code);
  const head = `[${res.ok ? 'exit 0' : `exit ${res.code}${rcWin ? ` (${rcWin})` : ''}`} | ${res.ms}ms | shell=${res.shell}${res.exe ? ` (${res.exe})` : ''}]`;
  const page = { maxChars: args.maxChars, tail: Boolean(args.tail) };
  const body = [head, tailBlock('--- stdout ---', res.out, 20000, page) || '--- stdout ---\n(空)'];
  if (res.err && res.err.trim()) body.push(tailBlock('--- stderr ---', res.err, 8000, page));
  if (res.killed) body.push('（超时已终止进程树）');
  log('win', `${res.ok ? 'ok' : `fail(${res.code})`} ${res.ms}ms ${res.shell}`);
  return body.join('\n');
}

export async function toolJob(args = {}) {
  const action = args.action || 'list';
  if (action === 'list') {
    const jobs = listJobs();
    if (!jobs.length) return '没有后台任务。用 wsl_sh 传 background=true 启动。';
    const lines = [`后台任务 ${jobs.length} 个（state/jobs/）：`];
    for (const j of jobs) {
      lines.push(`  ${j.id}  [${j.status}]  ${j.distro || '(默认)'}  pid=${j.runnerPid || '-'}  ${j.startedAt || ''}  ${(j.label || j.command || '').slice(0, 50)}`);
    }
    return lines.join('\n');
  }
  if (!args.jobId) return `action=${action} 需要 jobId。可用 action=list 查看。`;
  if (action === 'kill') {
    const res = await killJob(args.jobId);
    return res.ok ? `已终止 ${args.jobId}（进程树）` : `终止失败：${res.error || '未知'}`;
  }
  const job = getJob(args.jobId);
  if (!job) return `没有该任务：${args.jobId}（action=list 查看）`;
  if (action === 'status') {
    const rc = exitReason(job.exitCode);
    return [
      `jobId: ${job.id}`,
      `状态: ${job.status}${job.exitCode != null ? ` | exit=${job.exitCode}${rc ? ` (${rc})` : ''}` : ''}${job.killed ? '（已终止）' : ''}`,
      `pid: ${job.runnerPid || '-'} | distro: ${job.distro || '(默认)'}${job.cwd ? ` | cwd=${job.cwd}` : ''}`,
      `开始: ${job.startedAt || '-'}${job.endedAt ? ` | 结束: ${job.endedAt}` : ''}`,
      `命令: ${String(job.command || job.script || '').slice(0, 200).replace(/\n/g, ' ⏎ ')}`,
      `输出: ${job.outFile || '-'}`,
      '（看内容用 action=tail；要读全量用 file_bridge read 该 outFile）',
    ].join('\n');
  }
  if (action === 'tail') {
    const t = tailJob(args.jobId, { maxBytes: args.maxBytes });
    if (!t.ok) return `读取出错：${t.error}`;
    const page = { maxChars: args.maxChars, tail: args.tail !== false, saveFull: false };
    const rcT = exitReason(t.exitCode);
    const parts = [`jobId: ${args.jobId} | 状态: ${t.status}${t.exitCode != null ? ` exit=${t.exitCode}${rcT ? ` (${rcT})` : ''}` : ''}`];
    parts.push(t.out && t.out.trim() ? tailBlock('--- stdout ---', t.out, 20000, page) : '--- stdout ---\n(暂无输出)');
    if (t.err && t.err.trim()) parts.push(tailBlock('--- stderr ---', t.err, 8000, page));
    if (t.truncated) parts.push(`（输出较大，已取末尾 ${Number(args.maxBytes) || 65536} 字节；完整文件：${t.outFile}）`);
    return parts.join('\n');
  }
  return `未知 action：${action}（可用 list / status / tail / kill）`;
}

export async function toolPath(args = {}) {
  const cfg = readConfig();
  const list = Array.isArray(args.paths) ? args.paths : [args.paths].filter(Boolean);
  if (!list.length) return '给 paths（字符串或字符串数组）。';
  let distro = args.distro || cfg.distro || '';
  if (!distro) {
    const known = await listDistros();
    distro = (known && known.defaultDistro) || defaultDistroSync();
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
    // 含空格的路径必须带引号，否则这行复制进 shell 会被拆成多个参数
    const q = rows.map((r) => r.wsl).filter(Boolean).map((s) => (/\s/.test(s) ? shQuote(s) : s));
    lines.push('一键取 WSL 形式：' + q.join(' '));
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
      const res = await readText(args.path, { ...options, maxBytes: args.maxBytes, offset: args.offset, eol: args.eol });
      if (!res.ok) return `读取失败：${res.error}`;
      const segEnd = res.nextOffset != null ? res.nextOffset : res.offset + res.sizeBytes;
      const pageHint = res.hasMore ? `，还有后续（用 offset=${res.nextOffset} 继续）` : '（已到末尾）';
      return [
        `路径: ${res.path} | 总 ${res.totalBytes} 字节 | 本段 [${res.offset}, ${segEnd}) ${res.sizeBytes} 字节${pageHint} | 行尾 ${res.eol} | BOM ${res.bom ? '有' : '无'}`,
        tailBlock('--- 内容 ---', res.text, Number(args.maxBytes) || 200000, { saveFull: false }),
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
    // 回写只以磁盘原始配置为底 + patch；绝不把 readConfig() 的环境变量合并结果落盘。
    const disk = readDiskConfig();
    const next = { ...disk };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) { delete next[key]; continue; }
      if (value !== undefined) next[key] = value;
    }
    try {
      writeDiskConfig(next);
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

/**
 * wsl_mirror —— 「一面镜子，照 Windows 也照 WSL」。
 *
 * 翻译是纯函数、不启 WSL（瞬时）；另带 bench/status/warm/close 用来观测与预热
 * 常驻会话（映射加速的执行核心）。
 */
export async function toolMirror(args = {}) {
  const cfg = readConfig();
  const action = args.action || 'translate';

  if (action === 'translate') {
    const out = [];
    if (args.command) {
      const cls = classifyInput(args.command);
      const toWsl = mirrorCommand(args.command, 'wsl', { mapPaths: args.mapPaths !== false, commandMap: loadCommandMap(STATE_DIR) });
      const toWin = mirrorCommand(args.command, 'win', { mapPaths: args.mapPaths !== false, commandMap: loadCommandMap(STATE_DIR) });
      out.push(`原文: ${args.command}`);
      out.push(`像是: ${cls.side}（${cls.reason}）`);
      out.push(`→ WSL : ${toWsl.out}${toWsl.mapped ? '' : '   (无等价规则，原样)'}`);
      out.push(`→ Win : ${toWin.out}${toWin.mapped ? '' : '   (无等价规则，原样)'}`);
      if (toWsl.command && toWsl.command.rule) out.push(`规则: ${toWsl.command.rule}`);
    }
    const paths = args.paths || (args.path ? [args.path] : []);
    if (paths.length) {
      for (const p of paths) {
        const r = mirrorPath(p);
        out.push(`路径 ${p}\n  win: ${r.win || '-'}\n  wsl: ${r.wsl || '-'}${r.exists != null ? `\n  存在: ${r.exists}` : ''}`);
      }
    }
    if (!args.command && !paths.length) out.push('给 command（镜像命令）或 path/paths（镜像路径）。');
    return out.join('\n');
  }

  if (action === 'map') {
    const mapFile = path.join(STATE_DIR, 'command-map.json');
    if (args.remove) {
      let cur = {};
      try { cur = JSON.parse(fs.readFileSync(mapFile, 'utf8')); } catch { cur = {}; }
      delete cur[String(args.remove).toLowerCase()];
      fs.writeFileSync(mapFile, JSON.stringify(cur, null, 2), 'utf8');
      return `已移除规则: ${args.remove}（覆盖文件：${mapFile}）`;
    }
    if (args.key) {
      let cur = {};
      try { cur = JSON.parse(fs.readFileSync(mapFile, 'utf8')); } catch { cur = {}; }
      const entry = {};
      if (args.wsl) entry.wsl = String(args.wsl);
      if (args.win) entry.win = String(args.win);
      if (args.note) entry.note = String(args.note);
      if (!entry.wsl && !entry.win) return '至少给 wsl 或 win 一个等价写法。';
      cur[String(args.key).toLowerCase()] = entry;
      fs.writeFileSync(mapFile, JSON.stringify(cur, null, 2), 'utf8');
      return `已写入规则 ${args.key}: ${JSON.stringify(entry)}（覆盖文件：${mapFile}）`;
    }
    // list
    const map = loadCommandMap(STATE_DIR);
    const keys = Object.keys(map).sort();
    const lines = [`命令镜像表（${keys.length} 条；state/command-map.json 可增删覆盖）：`];
    for (const k of keys) {
      const e = map[k];
      const dirs = [e.wsl ? `wsl="${e.wsl}"` : null, e.win ? `win="${e.win}"` : null].filter(Boolean).join('  ');
      lines.push(`  ${k.padEnd(10)} ${dirs}${e.note ? `   # ${e.note}` : ''}`);
    }
    return lines.join('\n');
  }

  if (action === 'status') {
    if (!IS_WINDOWS) return '宿主不是 Windows。';
    const st = sessionStatus();
    if (!st.count) return '常驻会话: 0 个（下一条 wsl_sh 会自动起一只并复用）';
    const lines = [`常驻会话 ${st.count} 个：`];
    for (const s of st.sessions) {
      lines.push(`  ${s.key}  state=${s.state}  pid=${s.pid || '-'}  uptime=${Math.round(s.uptimeMs / 1000)}s  requests=${s.requests}${s.busy ? '  (busy)' : ''}${s.lastError ? `  lastError=${s.lastError}` : ''}`);
    }
    return lines.join('\n');
  }

  if (action === 'warm') {
    if (!IS_WINDOWS) return '宿主不是 Windows。';
    const info = await warmUp({ distro: args.distro || cfg.distro || defaultDistroSync(), loginShell: cfg.loginShell !== false, idleMs: cfg.warmIdleMs });
    return `已预热常驻会话: ${info.key} pid=${info.pid}`;
  }

  if (action === 'close') {
    closeSessions();
    return '已关闭全部常驻会话（下一条 wsl_sh 会重新起）。';
  }

  if (action === 'bench') {
    if (!IS_WINDOWS) return '宿主不是 Windows。';
    const cmd = args.cmd || 'echo bench';
    const iters = Math.max(1, Math.min(10, Number(args.iters) || 3));
    const distro = args.distro || cfg.distro || defaultDistroSync();
    const coldMs = [];
    for (let i = 0; i < iters; i++) {
      const r = await runWsl({ distro, command: cmd, warm: false, timeoutMs: 60000 });
      coldMs.push(r.ms);
    }
    await warmUp({ distro });
    const warmMs = [];
    for (let i = 0; i < iters; i++) {
      const r = await runWsl({ distro, command: cmd, warm: true, timeoutMs: 60000 });
      warmMs.push(r.ms);
    }
    const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
    const c = avg(coldMs); const w = avg(warmMs);
    return [
      `命令镜像加速基准（cmd="${cmd}", 各 ${iters} 次）：`,
      `  冷启动（每次新 wsl.exe）: ${coldMs.join(', ')} ms  → 平均 ${c} ms`,
      `  常驻会话（复用 warm shell）: ${warmMs.join(', ')} ms  → 平均 ${w} ms`,
      `  提速: ${w > 0 ? (c / w).toFixed(1) : '∞'}×  |  每条省约 ${Math.max(0, c - w)} ms`,
    ].join('\n');
  }

  return `未知 action：${action}（可用 translate / map / status / warm / close / bench）`;
}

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
        background: { type: 'boolean', description: 'true = 后台启动，立即返回 jobId，不阻塞（长任务/服务用）；用 wsl_job 查看输出与终止' },
        label: { type: 'string', description: '后台任务标签（便于 wsl_job list 识别）' },
        maxChars: { type: 'number', description: '前台输出最多显示多少字符（默认 20000，超出把完整内容落盘并给分页指引）' },
        tail: { type: 'boolean', description: 'true = 超限时显示末尾而非开头（看最新输出时用）' },
        warm: { type: 'boolean', description: '默认 true（走常驻 WSL 会话，省掉每次 wsl.exe 冷启动；失败自动回落）；false = 强制冷启动' },
        mirror: { type: 'boolean', description: '默认 true（自动把 Windows 命令/裸路径镜像成 WSL 等价写法，如 dir→ls -la）；false = 原样执行' },
        raw: { type: 'boolean', description: 'true = 完全不做镜像，命令逐字执行' },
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
        maxChars: { type: 'number', description: '输出最多显示多少字符（默认 20000，超出把完整内容落盘并给分页指引）' },
        tail: { type: 'boolean', description: 'true = 超限时显示末尾而非开头' },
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
        maxBytes: { type: 'number', description: 'read 的单段最大字节数，默认 2MB（分页读取用）' },
        offset: { type: 'number', description: 'read 的起始字节偏移，默认 0；配合返回的 nextOffset 分页读完大文件' },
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
  {
    name: 'wsl_config_audit',
    description: 'WSL 配置离线审计（纯 JS、只读、不启动 wsl.exe、不写文件）：检查 .wslconfig 或 /etc/wsl.conf 文本的 BOM、行尾、语法、重复段/键、未知键、取值合法性（内存/swap/CPU/布尔/网络模式）与已知坑（swap=0、内存过小或超出宿主、processors 超核、interop/automount 关闭、wsl.conf 缺 metadata 提示、CRLF）。返回带行号的问题清单与修改提示。target=wslconfig 且不传 text 时只读本机 ~/.wslconfig；wslconf 离线时需传入 text（来自 wsl_config read 的输出）。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['wslconfig', 'wslconf'], description: '审 .wslconfig（默认）还是 /etc/wsl.conf 文本' },
        text: { type: 'string', description: '要审计的配置全文；不传且 target=wslconfig 时只读当前用户 ~/.wslconfig；target=wslconf 时必传' },
        hostMemoryGB: { type: 'number', description: '可选：用于内存占比判断的宿主内存 GB（默认本机物理内存；离线测另一台机器的配置时可指定）' },
        hostProcessors: { type: 'number', description: '可选：用于 processors 超核判断的宿主逻辑核数（默认本机 CPU 逻辑核数）' },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('wsl_config_audit', () => toolConfigAudit(args || {})); },
  },
  {
    name: 'wsl_mirror',
    description: '「一面镜子，照 Windows 也照 WSL」——双向镜像 + 加速观测。action=translate（默认）把一条命令/路径两侧对照（dir↔ls -la、type↔cat、C:\\x↔/mnt/c/x 等，纯函数瞬时、不启 WSL）；action=map 查看/增删命令镜像表（写 state/command-map.json）；action=bench 实测「冷启动 vs 常驻会话」毫秒差（证明映射加速）；action=status 看常驻会话；action=warm 预热；action=close 关闭。注：wsl_sh 默认已启用 warm（常驻会话省冷启动）+ mirror（自动镜像），此工具用于对照、管理与基准。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['translate', 'map', 'status', 'warm', 'close', 'bench'], description: '默认 translate' },
        command: { type: 'string', description: 'translate：要镜像的一条命令' },
        path: { type: 'string', description: 'translate：要镜像的单个路径' },
        paths: { type: 'array', items: { type: 'string' }, description: 'translate：多个路径' },
        mapPaths: { type: 'boolean', description: 'translate：是否连路径一起镜像（默认 true）' },
        key: { type: 'string', description: 'map：新增/覆盖的命令词（如 pwd、dotnet）' },
        wsl: { type: 'string', description: 'map：该命令在 WSL 的等价写法' },
        win: { type: 'string', description: 'map：该命令在 Windows 的等价写法' },
        note: { type: 'string', description: 'map：备注' },
        remove: { type: 'string', description: 'map：要移除的命令词' },
        cmd: { type: 'string', description: 'bench：基准用的命令（默认 echo bench）' },
        iters: { type: 'number', description: 'bench：每种方式跑几次（默认 3）' },
        distro: { type: 'string', description: '发行版名' },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('wsl_mirror', () => toolMirror(args || {})); },
  },
  {
    name: 'wsl_job',
    description: '管理 wsl_sh 后台任务（background=true 启动的）：action=list 列全部；status 看某任务元数据/是否结束；tail 看输出（默认末尾，maxBytes 分页读大文件）；kill 终止进程树。任务元数据与 stdout/stderr 落盘在插件 state/jobs/，进程结束后仍可读。用于长任务（长时间脚本/服务/编译）不阻塞会话，跑完再取结果。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'status', 'tail', 'kill'], description: '默认 list' },
        jobId: { type: 'string', description: '任务 id（list 里可见）' },
        maxBytes: { type: 'number', description: 'tail 时从输出文件末尾读多少字节，默认 65536' },
        maxChars: { type: 'number', description: 'tail 时最多显示多少字符（默认 20000）' },
        tail: { type: 'boolean', description: 'tail 时显示末尾（默认 true）' },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args) { return guarded('wsl_job', () => toolJob(args || {})); },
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
  mirrorCommand,
  mirrorPath,
  classifyInput,
  loadCommandMap,
  DEFAULT_COMMAND_MAP,
  sessionStatus,
  closeSessions,
  warmUp,
  auditConfigText,
};
