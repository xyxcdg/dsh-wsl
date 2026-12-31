/**
 * WSL 配置离线审计（纯 JS、只读、零 WSL 调用）。
 *
 * 目标：在写 .wslconfig / /etc/wsl.conf 之前，先把「解析器会静默忽略/覆盖、
 * 但会导致 OOM、CPU 过配、interop 失效、行尾/BOM 问题」的坑用带行号的清单点出来。
 * 本模块不读取 WSL 内部文件，不启动 wsl.exe，也不写任何文件；
 * 不传 text 时只在 target=wslconfig 下读当前用户主目录的 .wslconfig（只读）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WSL2_BOOL_KEYS = new Set([
  'localhostforwarding', 'nestedvirtualization', 'guiapplications', 'dnstunneling',
  'firewall', 'autoproxy', 'debugconsole', 'safemode', 'sparsevhd', 'dnsproxy',
  'hostaddressloopback', 'ipv6', 'pagereporting', 'usewindowsdnscache', 'besteffortdnsparsing',
]);

const KNOWN_KEYS = {
  wslconfig: {
    wsl2: new Set([
      'memory', 'processors', 'swap', 'swapfile', 'localhostforwarding', 'kernel',
      'kernelcommandline', 'nestedvirtualization', 'guiapplications', 'networkingmode',
      'dnstunneling', 'firewall', 'autoproxy', 'defaultvhdsize', 'debugconsole',
      'vmidletimeout', 'safemode', 'maxcrashdumpcount', 'automemoryreclaim', 'sparsevhd',
      'dnsproxy', 'ignoredports', 'hostaddressloopback', 'ipv6', 'pagereporting',
      'kernelmodules',
    ]),
    experimental: new Set([
      'automemoryreclaim', 'sparsevhd', 'usewindowsdnscache', 'dnstunneling', 'firewall',
      'autoproxy', 'besteffortdnsparsing', 'ignoredports', 'hostaddressloopback',
      'initialautoproxytimeout',
    ]),
  },
  wslconf: {
    automount: new Set(['enabled', 'mountfstype', 'options', 'root']),
    network: new Set(['generatehosts', 'generateresolvconf', 'hostname']),
    interop: new Set(['enabled', 'appendwindowspath']),
    user: new Set(['default']),
    boot: new Set(['systemd', 'command']),
    gpu: new Set(['enabled']),
  },
};

const KNOWN_SECTIONS = {
  wslconfig: new Set(['wsl2', 'experimental']),
  wslconf: new Set(['automount', 'network', 'interop', 'user', 'boot', 'gpu']),
};

const BOOL_KEYS_WSL2 = new Set([...WSL2_BOOL_KEYS]);
const BOOL_KEYS_WSL = new Set([
  'automount.enabled', 'network.generatehosts', 'network.generateresolvconf',
  'interop.enabled', 'interop.appendwindowspath', 'boot.systemd', 'gpu.enabled',
]);

const NETWORK_MODES = new Set(['nat', 'mirrored', 'bridged', 'virtioproxy']);
const RECLAIM_MODES = new Set(['disabled', 'gradual', 'dropcache']);

export function defaultWslconfigPath() {
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.wslconfig');
}

function normalizeTarget(target) {
  const t = String(target || '').trim().toLowerCase();
  if (t === 'wslconf' || t === 'wsl.conf' || t === '/etc/wsl.conf') return 'wslconf';
  return 'wslconfig';
}

/** 把 4GB / 512MB / 1024（无单位按 MB）解析成 MB；非法返回 null。 */
export function parseSizeMB(value) {
  const m = /^(\d+(?:\.\d+)?)\s*([KMGT]?B)?$/i.exec(String(value == null ? '' : value).trim());
  if (!m) return null;
  const amount = Number(m[1]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = (m[2] || 'MB').toUpperCase();
  const mult = { B: 1 / (1024 * 1024), KB: 1 / 1024, MB: 1, GB: 1024, TB: 1024 * 1024 }[unit];
  return amount * mult;
}

function eolInfo(raw) {
  let crlf = 0;
  for (let i = 0; i + 1 < raw.length; i++) if (raw[i] === '\r' && raw[i + 1] === '\n') crlf++;
  let cr = 0;
  let lf = 0;
  for (const ch of raw) { if (ch === '\r') cr++; else if (ch === '\n') lf++; }
  const lfOnly = lf - crlf;
  const crOnly = cr - crlf;
  let eol = 'none';
  if (crlf > 0 && lfOnly === 0 && crOnly === 0) eol = 'crlf';
  else if (lf > 0 && cr === 0) eol = 'lf';
  else if (crlf > 0 || lfOnly > 0 || crOnly > 0) eol = 'mixed';
  return { eol, crlf, lfOnly, crOnly };
}

function cleanValue(value) {
  const s = String(value == null ? '' : value).trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1);
  return s;
}

/**
 * 纯函数审计：输入配置文本，输出结构化报告；不读盘、不写盘、不启进程。
 * @param {string} text
 * @param {{target?:string, source?:string, hostMemoryGB?:number, hostProcessors?:number}} [options]
 */
export function auditConfigText(text, options = {}) {
  const target = normalizeTarget(options.target);
  const raw = String(text == null ? '' : text);
  const issues = [];
  const pushIssue = (severity, code, line, message, hint, extra = {}) => {
    issues.push({ severity, code, line: line || 0, message, hint: hint || '', ...extra });
  };
  const hostMemRaw = Number(options.hostMemoryGB);
  const hostMemGB = Number.isFinite(hostMemRaw) && hostMemRaw > 0 ? hostMemRaw : os.totalmem() / (1024 ** 3);
  const hostCpuRaw = Number(options.hostProcessors);
  const hostProcessors = Number.isFinite(hostCpuRaw) && hostCpuRaw > 0 ? Math.floor(hostCpuRaw) : (os.cpus() || []).length || 1;
  const hostMemMB = hostMemGB * 1024;
  const hasBom = raw.charCodeAt(0) === 0xFEFF;
  const body = hasBom ? raw.slice(1) : raw;
  const eol = eolInfo(raw);
  if (hasBom) {
    pushIssue('error', 'bom', 1, '文件带 UTF-8 BOM：首段名可能被读成「\uFEFF[段]」而不生效或解析失败', '去掉 BOM（UTF-8 无 BOM）后重写配置');
  }
  if (target === 'wslconf') {
    if (eol.eol === 'crlf' || eol.eol === 'mixed') {
      pushIssue('warning', 'wslconf-crlf', 1, `wsl.conf 行尾为 ${eol.eol}（CRLF ${eol.crlf} / LF ${eol.lfOnly}）：Linux 侧建议只用 LF`, '用 LF 重写 /etc/wsl.conf，避免 \\r 被带进属性值');
    }
  } else if (eol.eol === 'mixed') {
    pushIssue('warning', 'mixed-eol', 1, `行尾混用（CRLF ${eol.crlf} / LF ${eol.lfOnly}）；INI 读取结果可能因编辑器而异`, '统一为 CRLF 或 LF');
  }

  const lines = body.split(/\r\n|\n|\r/);
  let currentSection = null;
  let comments = 0;
  const sectionsSeen = new Map(); // lower -> { name, line, count }
  const parsed = new Map();      // section -> Map(keyLower -> { key, value, line })
  const entries = [];
  const keySeen = new Map();    // section\0keyLower -> first line

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') || trimmed.startsWith(';')) { comments++; continue; }
    const sec = /^\[([^\]]*)\]$/.exec(trimmed);
    if (sec) {
      const section = sec[1].trim().toLowerCase();
      if (!section) { pushIssue('error', 'empty-section', lineNo, '空段名 [] 无效'); continue; }
      const existing = sectionsSeen.get(section);
      if (existing) {
        existing.count++;
        pushIssue('warning', 'duplicate-section', lineNo, `段 [${section}] 重复定义（首次在第 ${existing.line} 行）；读取器通常合并/后者覆盖，容易产生歧义`, '把同一段的键合并到一处', { section });
      } else {
        sectionsSeen.set(section, { name: section, line: lineNo, count: 1 });
      }
      currentSection = section;
      if (!parsed.has(section)) parsed.set(section, new Map());
      continue;
    }
    if (trimmed.startsWith('[')) {
      pushIssue('error', 'malformed-section', lineNo, `段头格式错误：${trimmed.slice(0, 60)}`, '段头必须形如 [wsl2] 或 [interop]，不能有多余字符');
      continue;
    }
    const eq = rawLine.indexOf('=');
    if (eq <= 0) {
      pushIssue('error', 'syntax', lineNo, `无法解析的行：${trimmed.slice(0, 70)}`, '只接受 [段] / key=value / # 或 ; 开头的注释 / 空行');
      continue;
    }
    const keyRaw = rawLine.slice(0, eq).trim();
    const valueRaw = rawLine.slice(eq + 1).trim();
    if (!keyRaw) { pushIssue('error', 'empty-key', lineNo, 'key 为空'); continue; }
    if (!currentSection) {
      if (target === 'wslconfig') {
        pushIssue('error', 'top-level-key', lineNo, `顶层键 ${keyRaw}= 没有段头：.wslconfig 不会生效`, '放到 [wsl2]（或 [experimental]）段内', { key: keyRaw });
      } else {
        pushIssue('warning', 'top-level-key', lineNo, `顶层键 ${keyRaw}= 没有段头：/etc/wsl.conf 按段解析，可能被忽略`, '补上 [automount]/[network]/[interop]/[user]/[boot] 等段头', { key: keyRaw });
      }
      continue;
    }
    const key = keyRaw.toLowerCase();
    if (!valueRaw) {
      pushIssue('warning', 'empty-value', lineNo, `${keyRaw}= 的值为空（会被忽略或按默认处理）`, '若想删除该键请删掉整行，或填入明确值', { section: currentSection, key: keyRaw });
      continue;
    }
    const composite = `${currentSection}\u0000${key}`;
    if (keySeen.has(composite)) {
      pushIssue('warning', 'duplicate-key', lineNo, `[${currentSection}] ${keyRaw} 重复（首次在第 ${keySeen.get(composite)} 行）：通常是最后一次生效，前面的值被静默覆盖`, '删掉重复行，只保留一个确定值', { section: currentSection, key: keyRaw });
    } else {
      keySeen.set(composite, lineNo);
    }
    const entry = { section: currentSection, keyRaw, key, value: valueRaw, line: lineNo };
    entries.push(entry);
    parsed.get(currentSection).set(key, { key: keyRaw, value: valueRaw, line: lineNo });
  }

  // 段名 / 键名收录检查（未知项只警告、不拦截：WSL 新版本可能新增键）
  for (const sec of sectionsSeen.values()) {
    if (!KNOWN_SECTIONS[target].has(sec.name)) {
      pushIssue('warning', 'unknown-section', sec.line, `未收录的段 [${sec.name}]（可能拼写错误，或 WSL 新版本新增）`, '核对官方文档；本审计器不会因未知段阻断', { section: sec.name });
    }
  }
  const reportedUnknown = new Set();
  for (const entry of entries) {
    const known = KNOWN_KEYS[target][entry.section];
    if (!known || known.has(entry.key)) continue;
    const tag = `${entry.section}.${entry.key}`;
    if (reportedUnknown.has(tag)) continue;
    reportedUnknown.add(tag);
    pushIssue('warning', 'unknown-key', entry.line, `[${entry.section}] 未收录的键 ${entry.keyRaw}（可能拼写错误，或新版本 WSL 新增）`, '核对拼写与官方文档；本审计器不会因未知键阻断', { section: entry.section, key: entry.keyRaw });
  }

  const expectBool = (entry) => {
    const v = cleanValue(entry.value);
    if (!/^(true|false)$/i.test(v)) {
      pushIssue('error', 'invalid-boolean', entry.line, `[${entry.section}] ${entry.keyRaw}=${entry.value} 不是布尔值`, '只写 true 或 false（不带引号/数字）', { section: entry.section, key: entry.keyRaw });
    }
  };
  const expectSize = (entry, { allowZero = false } = {}) => {
    const mb = parseSizeMB(cleanValue(entry.value));
    if (mb == null || (!allowZero && mb <= 0)) {
      pushIssue('error', 'invalid-size', entry.line, `[${entry.section}] ${entry.keyRaw}=${entry.value} 不是合法容量`, '写成 6GB / 2048MB / 1TB 这类「数字+单位」；不带单位按 MB', { section: entry.section, key: entry.keyRaw });
    }
    return mb;
  };
  const expectInt = (entry, { allowZero = true } = {}) => {
    const v = cleanValue(entry.value);
    if (!/^\d+$/.test(v) || (!allowZero && Number(v) === 0)) {
      pushIssue('error', 'invalid-integer', entry.line, `[${entry.section}] ${entry.keyRaw}=${entry.value} 不是合法整数`, allowZero ? '写非负整数' : '写正整数', { section: entry.section, key: entry.keyRaw });
      return null;
    }
    return Number(v);
  };

  for (const entry of entries) {
    const { section, key, value } = entry;
    const val = cleanValue(value);
    if (target === 'wslconfig') {
      if (BOOL_KEYS_WSL2.has(key) && (section === 'wsl2' || section === 'experimental')) {
        // dnsTunneling/firewall/autoProxy 等同为布尔；空白值已在上方警告并跳过
        expectBool(entry);
        continue;
      }
      if (section === 'wsl2' && key === 'memory') {
        const mb = expectSize(entry);
        if (mb != null && mb > 0) {
          if (mb < hostMemMB * 0.25) pushIssue('warning', 'memory-low', entry.line, `wsl2.memory=${value}（${Math.round(mb)}MB）低于宿主内存（${Math.round(hostMemMB)}MB）的 25%，编译/装包容易 OOM`, '宿主 16GB 时建议 6GB；按实际余量调整', { section, key: entry.keyRaw });
          if (mb > hostMemMB) pushIssue('warning', 'memory-over-host', entry.line, `wsl2.memory=${value}（${Math.round(mb)}MB）超过宿主总内存 ${Math.round(hostMemMB)}MB，会挤占 Windows 自身`, '下调到宿主内存以内，给 Windows 留余量', { section, key: entry.keyRaw });
        }
        continue;
      }
      if (section === 'wsl2' && key === 'swap') {
        const mb = expectSize(entry, { allowZero: true });
        if (mb === 0) pushIssue('warning', 'swap-zero', entry.line, `wsl2.swap=${value}：内存打满时没有交换缓冲，会直接 OOM kill`, '建议给 2GB 左右 swap（宿主紧张时按余量调整）', { section, key: entry.keyRaw });
        continue;
      }
      if (section === 'wsl2' && key === 'defaultvhdsize') { expectSize(entry); continue; }
      if (section === 'wsl2' && key === 'processors') {
        const n = expectInt(entry, { allowZero: false });
        if (n != null && n > hostProcessors) pushIssue('warning', 'processors-over-host', entry.line, `wsl2.processors=${value} 超过宿主逻辑核数 ${hostProcessors}`, '设为不超过宿主逻辑核数的值，避免宿主卡顿', { section, key: entry.keyRaw });
        continue;
      }
      if (section === 'wsl2' && key === 'vmidletimeout') { expectInt(entry, { allowZero: true }); continue; }
      if (section === 'experimental' && key === 'initialautoproxytimeout') { expectInt(entry, { allowZero: true }); continue; }
      if (section === 'wsl2' && key === 'maxcrashdumpcount') { expectInt(entry, { allowZero: true }); continue; }
      if ((section === 'wsl2' || section === 'experimental') && key === 'networkingmode') {
        if (!NETWORK_MODES.has(val.toLowerCase())) pushIssue('warning', 'invalid-networking-mode', entry.line, `wsl2.networkingMode=${value} 不在已知取值（nat/mirrored/bridged/virtioproxy）中`, '常见值为 nat（默认）或 mirrored；新版 WSL 可能支持更多值', { section, key: entry.keyRaw });
        continue;
      }
      if ((section === 'wsl2' || section === 'experimental') && key === 'automemoryreclaim') {
        if (!RECLAIM_MODES.has(val.toLowerCase())) pushIssue('warning', 'invalid-reclaim-mode', entry.line, `autoMemoryReclaim=${value} 不在已知取值（disabled/gradual/dropcache）中`, '常用 gradual；按 WSL 版本文档选择', { section, key: entry.keyRaw });
        continue;
      }
      if ((section === 'wsl2' || section === 'experimental') && key === 'ignoredports') {
        const ports = val.split(',').map((s) => s.trim()).filter(Boolean);
        const bad = val.toLowerCase() === 'none' ? [] : ports.filter((p) => !/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535);
        if (val.toLowerCase() !== 'none' && (!ports.length || bad.length)) pushIssue('warning', 'invalid-ignored-ports', entry.line, `ignoredPorts=${value} 应为逗号分隔的 1-65535 端口（或 none）`, '例如 ignoredPorts=3000,8080', { section, key: entry.keyRaw });
        continue;
      }
      if (section === 'wsl2' && (key === 'swapfile' || key === 'kernel')) {
        if (!/^([A-Za-z]:[\\/]|\\\\)/.test(val)) pushIssue('warning', 'path-not-absolute', entry.line, `wsl2.${entry.keyRaw}=${value} 看起来不是 Windows 绝对路径`, '使用如 C:\\temp\\swap.vhdx 的路径（带盘符或 UNC）', { section, key: entry.keyRaw });
        continue;
      }
    } else {
      const dotted = `${section}.${key}`;
      if (BOOL_KEYS_WSL.has(dotted)) {
        expectBool(entry);
        if (dotted === 'interop.enabled' && val.toLowerCase() === 'false') {
          pushIssue('warning', 'interop-disabled', entry.line, 'interop.enabled=false：WSL 内不能直接调用 Windows 程序（cmd.exe/powershell）', '需要跨端互操作时设为 enabled=true', { section, key: entry.keyRaw });
        }
        if (dotted === 'automount.enabled' && val.toLowerCase() === 'false') {
          pushIssue('warning', 'automount-disabled', entry.line, 'automount.enabled=false：/mnt/c 等 Windows 盘不会挂载', '需要读写 Windows 盘时设为 enabled=true', { section, key: entry.keyRaw });
        }
        continue;
      }
      if (dotted === 'automount.root' && !val.startsWith('/')) {
        pushIssue('error', 'invalid-root', entry.line, `automount.root=${value} 必须是 Linux 绝对路径`, '例如 root=/mnt/ 或 root=/', { section, key: entry.keyRaw });
        continue;
      }
      if (dotted === 'automount.options' && !/\bmetadata\b/i.test(val)) {
        pushIssue('info', 'automount-metadata', entry.line, 'mountOptions 未包含 metadata：/mnt/c 上 chmod +x / 可执行位不可靠', '需要脚本可执行位时可用 options=metadata,umask=22,fmask=11（需重启 WSL）', { section, key: entry.keyRaw });
        continue;
      }
      if (dotted === 'user.default' && !val) {
        pushIssue('error', 'empty-user', entry.line, 'user.default 为空', '写发行版内实际存在的用户名', { section, key: entry.keyRaw });
        continue;
      }
    }
  }

  if (target === 'wslconf') {
    const interop = parsed.get('interop');
    if (!interop || !interop.has('enabled')) {
      pushIssue('info', 'interop-missing', 0, '未显式设置 [interop] enabled=true（默认通常启用；若 cmd.exe 报 Exec format error 可显式加上）', '需要跨端调用 Windows 程序时在 [interop] 写 enabled=true');
    }
  }

  if (!entries.length && !hasBom && eol.eol === 'none') {
    pushIssue('info', 'empty-config', 0, '配置为空（全部使用 WSL 默认值）', '需要调优时再按需加段落与键');
  }

  const sevRank = { error: 0, warning: 1, info: 2 };
  issues.sort((a, b) => ((a.line || Number.MAX_SAFE_INTEGER) - (b.line || Number.MAX_SAFE_INTEGER)) || (sevRank[a.severity] - sevRank[b.severity]));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const issue of issues) counts[issue.severity]++;
  const verdict = counts.error > 0 ? 'fail' : counts.warning > 0 ? 'warn' : 'pass';
  return {
    ok: counts.error === 0,
    target,
    source: options.source || 'text',
    verdict,
    counts,
    issues,
    stats: {
      lines: lines.length,
      sections: sectionsSeen.size,
      keys: entries.length,
      comments,
      eol: eol.eol,
      bom: hasBom,
      hostMemoryGB: Number(hostMemGB.toFixed(2)),
      hostProcessors,
    },
  };
}

export function formatAuditReport(report) {
  const label = report.target === 'wslconf' ? '/etc/wsl.conf' : '.wslconfig';
  const lines = [
    `WSL 配置离线审计（${label}）`,
    `来源：${report.source}`,
    `结论：${report.verdict} | ERROR ${report.counts.error} / WARN ${report.counts.warning} / INFO ${report.counts.info}`,
  ];
  if (!report.issues.length) {
    lines.push('未发现可识别问题。');
  } else {
    for (const issue of report.issues) {
      const mark = issue.severity === 'error' ? 'ERROR' : issue.severity === 'warning' ? 'WARN ' : 'INFO ';
      const loc = issue.line ? `L${issue.line}` : '-';
      const target = issue.section ? ` [${issue.section}]` : '';
      const key = issue.key ? ` ${issue.key}` : '';
      lines.push(`[${mark}] ${loc}${target}${key} (${issue.code}) — ${issue.message}`);
      if (issue.hint) lines.push(`       提示：${issue.hint}`);
    }
  }
  const s = report.stats;
  lines.push(`统计：lines=${s.lines} sections=${s.sections} keys=${s.keys} comments=${s.comments} eol=${s.eol} bom=${s.bom ? 'yes' : 'no'} | 宿主基准 memory=${s.hostMemoryGB}GB cpus=${s.hostProcessors}`);
  lines.push('（只读离线审计：未启动 WSL、未写入任何配置；配置生效仍需 `wsl --shutdown` 后重进）');
  return lines.join('\n');
}

/**
 * 工具入口：字符串输出。传 text 时完全离线；不传 text 且 target=wslconfig 时只读 ~/.wslconfig。
 */
export async function toolConfigAudit(args = {}) {
  const target = normalizeTarget(args.target);
  const options = {
    target,
    source: '内存文本（args.text）',
    hostMemoryGB: Number(args.hostMemoryGB) || undefined,
    hostProcessors: Number(args.hostProcessors) || undefined,
  };
  let text = args.text;
  if (text == null) {
    if (target === 'wslconf') {
      return [
        'WSL 配置离线审计（/etc/wsl.conf）',
        '需要传 text：离线审计不启动 WSL。先用 `wsl_config target=wslconf action=read` 取回文本，再把 text 传入。',
      ].join('\n');
    }
    const file = defaultWslconfigPath();
    try {
      text = fs.readFileSync(file, 'utf8');
      options.source = file;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return [
          'WSL 配置离线审计（.wslconfig）',
          `来源：${file}`,
          '结论：pass | 文件不存在（全部走 WSL 默认配置）',
          '（只读离线审计：未启动 WSL、未写入任何配置）',
        ].join('\n');
      }
      return `读取 ${file} 失败：${String((error && error.message) || error)}`;
    }
  }
  const report = auditConfigText(typeof text === 'string' ? text : String(text), options);
  return formatAuditReport(report);
}
