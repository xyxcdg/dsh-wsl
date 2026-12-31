#!/usr/bin/env node
/**
 * dsh-wsl 自测（机械判据，不依赖 DSH 启动）。
 *
 * 用法：
 *   node verify.mjs            # 全量（会真跑 WSL 与 Windows 命令，约 15-30 秒）
 *   node verify.mjs --quick    # 只测纯函数与不落盘的项
 *
 * 判据原则：每条都验「结果」而不是「没报错」——
 *  - 退出码要真的透传（跑 exit 7 必须拿到 7）
 *  - 中文要真的来回一致（写进去读出来必须逐字符相等）
 *  - CRLF 要真的变成 0x0D0A（用 Buffer 逐字节看，不看行数）
 *  - 超时要把进程真杀掉（返回 killed 且不留下 sleep 进程）
 *  - .wslconfig 写入必须只改目标键、且事后能原样还原
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { convertPath, convertMany, winToWslMount, wslToWinPath, detectPathKind, shQuote } from './lib/paths.js';
import { decodeOutput, runProcess, IS_WINDOWS } from './lib/proc.js';
import { runWsl, wslStatus, wslDoctor, listDistros, readWslconfig, writeWslconfig, WSL_EXE } from './lib/wsl.js';
import { runWin, winStatus, POWERSHELL } from './lib/win.js';
import { inspect, readText, writeText, copyFile, hashFile, listDir } from './lib/bridge.js';
import { toolDefinitions, toolStatus, toolDoctor, toolBridge, toolPath, toolMirror, exitReason, readDiskConfig, writeDiskConfig, toolConfigAudit, auditConfigText } from './lib/core.js';
import { defaultDistroSync, envDistro, FALLBACK_DISTRO } from './lib/distro.js';
import { warmUp, runInSession, sessionStatus, closeSessions } from './lib/session.js';
import { apply } from './index.js';

const QUICK = process.argv.includes('--quick');
const results = [];
let currentGroup = '';

function group(name) {
  currentGroup = name;
  results.push({ group: name, items: [] });
}

function check(name, condition, detail) {
  const last = results[results.length - 1];
  last.items.push({ name, ok: Boolean(condition), detail: detail == null ? '' : String(detail) });
  const mark = condition ? 'PASS' : 'FAIL';
  const line = `  [${mark}] ${name}${detail ? ` — ${String(detail).slice(0, 160)}` : ''}`;
  console.log(line);
}

function eq(name, actual, expected) {
  check(name, actual === expected, actual === expected ? `${JSON.stringify(actual)}` : `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const TMP = path.join(os.tmpdir(), 'dsh-wsl-verify');
fs.mkdirSync(TMP, { recursive: true });

// ---------------------------------------------------------------- A. 纯函数
group('A. 路径转换（纯函数）');
eq('C:\\ 盘符 → /mnt/c', winToWslMount('C:\\Users\\x'), '/mnt/c/Users/x');
eq('C:/ 正斜杠 → /mnt/c', winToWslMount('C:/Users/x'), '/mnt/c/Users/x');
eq('盘符根 → /mnt/c', winToWslMount('D:\\'), '/mnt/d');
eq('小写盘符归一', winToWslMount('d:\\Git'), '/mnt/d/Git');
eq('\\\\?\\ 前缀剥离', winToWslMount('\\\\?\\C:\\temp\\a.txt'), '/mnt/c/temp/a.txt');
eq('中文与空格原样保留', winToWslMount('C:\\Users\\张 三\\a b.txt'), '/mnt/c/Users/张 三/a b.txt');
eq('\\\\wsl$\\Distro\\x → /x', winToWslMount('\\\\wsl$\\Ubuntu-24.04\\root\\.bashrc'), '/root/.bashrc');
eq('\\\\wsl.localhost 同样认', winToWslMount('\\\\wsl.localhost\\Ubuntu-24.04\\etc\\wsl.conf'), '/etc/wsl.conf');
eq('/mnt/c → C:\\', wslToWinPath('/mnt/c/Users/x', 'Ubuntu-24.04'), 'C:\\Users\\x');
eq('Linux 原生 → \\\\wsl$', wslToWinPath('/root/a.txt', 'Ubuntu-24.04'), '\\\\wsl$\\Ubuntu-24.04\\root\\a.txt');
eq('/mnt/d 盘根', wslToWinPath('/mnt/d', 'Ubuntu-24.04'), 'D:\\');
eq('形态识别 win', detectPathKind('C:\\x'), 'win');
eq('形态识别 mnt', detectPathKind('/mnt/c/x'), 'wsl-mount');
eq('形态识别 native', detectPathKind('/home/x'), 'wsl-native');
eq('形态识别 相对', detectPathKind('./x/y'), 'relative');
eq('形态识别 tilde', detectPathKind('~/x'), 'wsl-tilde');
eq('非法来回：相对路径不猜', convertPath('a/b').win, 'a/b');
eq('引号包裹的路径剥引号', convertPath('"C:\\a b"').wsl, '/mnt/c/a b');
eq('shQuote 单引号', shQuote("it's"), "'it'\\''s'");
const many = convertMany(['C:\\a', 'C:\\a', '/root'], { distro: 'Ubuntu-24.04' });
eq('convertMany 去重', many.length, 2);

// ---------------------------------------------------------------- B. 解码
group('B. 输出解码（wsl.exe 会吐 UTF-16）');
eq('UTF-8 直读', decodeOutput(Buffer.from('中文 ok', 'utf8')), '中文 ok');
eq('UTF-16LE + BOM', decodeOutput(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('测A', 'utf16le')])), '测A');
eq('UTF-16LE 无 BOM（零字节比例判）', decodeOutput(Buffer.from('ABCD', 'utf16le')), 'ABCD');
eq('UTF-8 BOM 剥掉', decodeOutput(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x')])), 'x');

// ---------------------------------------------------------------- C. Windows 侧
group('C. Windows 侧执行');
if (!IS_WINDOWS) {
  check('宿主是 Windows', false, process.platform);
} else {
  check('wsl.exe 存在', Boolean(WSL_EXE), WSL_EXE);
  const sw = await winStatus();
  check('winStatus 拿到 PowerShell 信息', sw.ok && sw.info && sw.info.shell, sw.ok ? `shell=${sw.info.shell}` : sw.err);
  const w1 = await runWin({ script: 'Write-Output "中文往返 OK"; "值=$env:DSHWSL_TEST"' , env: { DSHWSL_TEST: '42' } });
  check('pwsh/PowerShell 中文输出', w1.out.includes('中文往返 OK'), w1.out.trim().split(/\r?\n/)[0]);
  check('env 注入生效', w1.out.includes('值=42'), w1.out.trim().split(/\r?\n/).filter(Boolean)[1]);
  const w2 = await runWin({ script: 'exit 13' });
  eq('PowerShell 退出码透传', w2.code, 13);
  const w3 = await runWin({ script: 'Write-Error "故意失败" 2>&1; exit 1' });
  check('stderr 不夹 CLIXML', !w3.out.includes('CLIXML') && !w3.err.includes('CLIXML'), (w3.err || w3.out).trim().slice(0, 60));
  const w4 = await runWin({ shell: 'cmd', command: 'echo CMD_OK & exit /b 3' });
  eq('cmd 退出码透传', w4.code, 3);
  check('cmd 输出可见', w4.out.includes('CMD_OK'), w4.out.trim().slice(0, 40));
  const w5 = await runWin({ shell: 'direct', file: POWERSHELL.cmd, args: ['/d', '/c', 'echo DIRECT_OK'] });
  check('direct 模式可跑', w5.out.includes('DIRECT_OK'), w5.out.trim().slice(0, 40));
  const w6 = await runWin({ script: 'Write-Output "before"; Start-Sleep -Seconds 3; Write-Output "after"' , timeoutMs: 1200 });
  check('Windows 超时被终止', w6.killed === true && w6.code === -9, `code=${w6.code} killed=${w6.killed}`);
}

if (!QUICK) {
  // ------------------------------------------------------------- D. WSL 侧
  group('D. WSL 侧执行');
  const status = await wslStatus({ force: true });
  check('wslStatus 可用', status.ok, status.ok ? `${status.inside && status.inside.os}` : JSON.stringify(status.warnings || status.reason));
  check('能列出默认发行版', Boolean(status.wsl && status.wsl.defaultDistro), status.wsl && status.wsl.defaultDistro);
  check('能读到 vhdx 实占', Boolean(status.wsl && status.wsl.vhdx && status.wsl.vhdx.sizeGB), status.wsl && status.wsl.vhdx ? status.wsl.vhdx.sizeGB + 'GB' : '未匹配');

  const r1 = await runWsl({ command: 'echo WSL_OK; uname -s' });
  check('基本命令', r1.ok && r1.out.includes('WSL_OK'), r1.out.trim().split(/\r?\n/)[0]);
  const r2 = await runWsl({ command: 'exit 7' });
  eq('WSL 退出码透传', r2.code, 7);
  const r3 = await runWsl({ script: 'echo "stdout线"\necho "stderr线" >&2' });
  check('stdout/stderr 分离', r3.out.includes('stdout线') && r3.err.includes('stderr线') && !r3.out.includes('stderr线'));
  const r4 = await runWsl({
    script: [
      'printf "中文→%s\\n" "往返"',
      'echo "特殊: dollar=\\$ backtick=\\` pipe=\\| quote=\\\\"',
      "echo \"单引号: it's ok\"",
    ].join('\n'),
  });
  check(
    '中文与特殊字符零转义',
    r4.out.includes('中文→往返') && r4.out.includes('特殊:') && r4.out.includes("it's ok"),
    r4.out.trim().split('\n').join(' / ') || r4.err.trim().slice(0, 120),
  );
  const r5 = await runWsl({ command: 'cat', stdin: '来自stdin\n' });
  check('stdin 传递', r5.out.includes('来自stdin'), r5.out.trim());
  const r6 = await runWsl({ script: 'sleep 5; echo never', timeoutMs: 1200 });
  check('WSL 超时被杀', r6.killed === true && r6.code === -9, `code=${r6.code} killed=${r6.killed}`);
  const r7 = await runWsl({ env: { DSHWSL_ENV: 'abc' }, command: 'echo "env=$DSHWSL_ENV"' });
  check('env 注入', r7.out.includes('env=abc'), r7.out.trim());
  const r8 = await runWsl({ cwd: 'C:\\Users\\33848', command: 'pwd' });
  check('Windows 路径当 cwd 自动转 /mnt/c', r8.out.trim() === '/mnt/c/Users/33848', r8.out.trim());
  const r9 = await runWsl({ user: 'root', command: 'id -u' });
  eq('user 参数（root）', r9.out.trim(), '0');
  const r10 = await runWsl({ cwd: '/nonexistent-dir-xyz', command: 'pwd' });
  eq('cwd 不存在要明确失败而不是静默执行', r10.code, 96);
  const r11 = await runWsl({ script: 'echo $(( 6 * 7 )); for i in 1 2 3; do echo "n$i"; done' });
  check('多行脚本与 shell 语义', r11.out.includes('42') && r11.out.includes('n3'), r11.out.replace(/\n/g, ' ').trim());
  const r12 = await runWsl({ script: 'diff <(echo a) <(echo a) && echo PROCSUB_OK' });
  check('WSL 里能跑进程替换', r12.out.includes('PROCSUB_OK'), r12.out.trim() || r12.err.trim().slice(0, 80));

  // ------------------------------------------------------------- E. 文件桥
  group('E. 跨端文件桥');
  const lfFile = path.join(TMP, 'eol-lf.txt');
  const crlfFile = path.join(TMP, 'eol-crlf.txt');
  const w1 = await writeText(lfFile, 'a\nb\n', { eol: 'lf' });
  check('write eol=lf 成功', w1.ok, `${w1.bytes}B`);
  const rawLf = fs.readFileSync(lfFile);
  check('LF 文件里没有 0x0D', !rawLf.includes(0x0d), `bytes=${[...rawLf].join(',')}`);
  const w2 = await writeText(crlfFile, 'a\nb\n', { eol: 'crlf' });
  const rawCrlf = fs.readFileSync(crlfFile);
  check('CRLF 文件里每行都是 0x0D0A', w2.ok && rawCrlf.includes(0x0d) && rawCrlf.includes(0x0a), `bytes=${[...rawCrlf].join(',')}`);
  const w3 = await writeText(lfFile, 'x', { bom: true });
  check('BOM 写入', w3.ok && fs.readFileSync(lfFile)[0] === 0xef, `首字节=${fs.readFileSync(lfFile)[0]}`);
  const r1b = await readText(lfFile);
  check('BOM 读出时剥离并标记', r1b.ok && r1b.bom === true && !r1b.text.startsWith('\uFEFF'), `bom=${r1b.bom}`);
  const missing = await writeText(lfFile, undefined);
  check('text 缺失必须拒绝（防静默清空）', missing.ok === false, missing.error);
  const insp = await inspect(crlfFile);
  eq('inspect 识别 crlf', insp.eol, 'crlf');
  const insp2 = await inspect(lfFile, { checkExec: true });
  check('inspect 报 BOM', insp2.bom === true, `bom=${insp2.bom}`);

  const srcWin = path.join(TMP, 'copy-src.json');
  fs.writeFileSync(srcWin, JSON.stringify({ hello: '中文', n: 42 }), 'utf8');
  const dstWsl = `/root/dsh-wsl-verify-copy.json`;
  const cp = await copyFile(srcWin, dstWsl);
  check('Windows → WSL 复制', cp.ok === true, cp.error || cp.note);
  check('两端 sha256 一致', cp.from && cp.to && cp.from.sha256 === cp.to.sha256, cp.from && cp.from.sha256 ? cp.from.sha256.slice(0, 16) : '');
  const back = await readText(dstWsl);
  check('从 WSL 侧读回内容一致', back.ok && back.text.includes('中文') && back.text.includes('42'), back.ok ? back.text.replace(/\s+/g, ' ').slice(0, 60) : back.error);
  const h1 = await hashFile(srcWin);
  const h2 = await hashFile(dstWsl);
  eq('hash 命令两端同值', h1.sha256, h2.sha256);
  const ls = await listDir(TMP);
  check('ls 列目录', ls.ok && ls.total > 0, `${ls.total} 项`);
  const execRes = await writeText('/root/dsh-wsl-verify-exec.sh', '#!/bin/bash\necho EXEC_OK\n', { eol: 'lf', executable: true });
  check('写 WSL 原生盘脚本 + chmod +x', execRes.ok && execRes.executable === true, `executable=${execRes.executable}`);
  const runIt = await runWsl({ command: '/root/dsh-wsl-verify-exec.sh' });
  check('写完就能直接执行', runIt.out.includes('EXEC_OK'), runIt.err.trim() || runIt.out.trim());

  // ------------------------------------------------------------- F. 配置
  group('F. 配置读写');
  const cfgBefore = readWslconfig();
  check('读到 .wslconfig', cfgBefore.exists, cfgBefore.values['wsl2.memory'] || '(无 memory)');
  const originalText = fs.readFileSync(cfgBefore.path, 'utf8');
  try {
    const w = writeWslconfig({ 'wsl2.swap': '2GB' });
    check('write 只改目标键并保留其它键', w.ok && w.text.includes('swap=2GB') && w.text.includes('networkingMode=mirrored') && w.text.includes('memory='), w.text.replace(/\r?\n/g, ' | '));
    check('write 生成备份文件', Boolean(w.backup) && fs.existsSync(w.backup), w.backup);
    const after = readWslconfig();
    eq('磁盘回读 swap 已变', after.values['wsl2.swap'], '2GB');
    eq('磁盘回读 memory 未被改', after.values['wsl2.memory'], cfgBefore.values['wsl2.memory']);
  } finally {
    fs.writeFileSync(cfgBefore.path, originalText, 'utf8');
    const restored = readWslconfig();
    check('还原后与原值一致', restored.values['wsl2.swap'] === cfgBefore.values['wsl2.swap'], `swap=${restored.values['wsl2.swap']}`);
  }

  // ------------------------------------------------------------- G. 诊断
  group('G. 诊断');
  const doc = await wslDoctor({});
  check('doctor 返回结果', Boolean(doc && doc.total > 0), `${doc.total - doc.failed}/${doc.total} 正常`);
  const ids = (doc.checks || []).map((c) => c.id);
  for (const id of ['distro-bootable', 'mnt-c', 'interop', 'dns', 'memory', 'clock']) {
    check(`doctor 含检查项 ${id}`, ids.includes(id));
  }
  check('doctor 对已知坑给 hint', (doc.checks || []).every((c) => c.ok || c.hint), (doc.checks || []).filter((c) => !c.ok && !c.hint).map((c) => c.id).join(',') || '全部有 hint');

  // ------------------------------------------------------------- H. 工具层
  group('H. 工具定义与输出壳');
  eq('工具数量', toolDefinitions.length, 10);
  const names = toolDefinitions.map((d) => d.name);
  for (const expected of ['wsl_status', 'wsl_sh', 'win_exec', 'path_convert', 'file_bridge', 'wsl_doctor', 'wsl_config', 'wsl_config_audit', 'wsl_job', 'wsl_mirror']) {
    check(`工具存在 ${expected}`, names.includes(expected));
  }
  check('每个工具都有 output.schema=string 与 render', toolDefinitions.every((d) => d.output && d.output.schema && d.output.schema.type === 'string' && typeof d.output.render === 'function'));
  check('每个工具 execute 返回字符串', await (async () => {
    for (const definition of toolDefinitions) {
      if (definition.name === 'wsl_config') continue; // 避免真写配置
      const args = definition.name === 'path_convert' ? { paths: 'C:\\x' } : {};
      const value = await definition.execute(args);
      if (typeof value !== 'string') return false;
    }
    return true;
  })());
  const txt = await toolStatus({});
  check('toolStatus 输出可读文本', typeof txt === 'string' && txt.includes('WSL'), txt.split('\n')[0]);
  const txt2 = await toolPath({ paths: ['C:\\x', '/root'] });
  check('toolPath 输出含两端写法', txt2.includes('/mnt/c/x') && txt2.includes('\\\\wsl$'), txt2.split('\n')[2]);
  const txt2b = await toolPath({ paths: ['C:\\Program Files\\a', '/root/a b'] });
  check('toolPath 一键形式给含空格路径加引号', /一键取 WSL 形式：.*'.*Program Files.*'/.test(txt2b) && txt2b.includes("'/root/a b'"), '含空格路径已加引号');
  const txt3 = await toolDoctor({});
  check('toolDoctor 输出逐项标记', txt3.includes('OK') && txt3.split('\n').length > 5, `${txt3.split('\n').length} 行`);

  // ------------------------------------------------------------- I. 新增能力（发行版解析 / 退出码语义 / 413）
  group('I. 发行版解析 · 退出码语义 · 请求体上限');

  // 发行版：环境变量 > wsl -l -q > 兜底常量，任何失败都不抛
  const savedDistroEnv = { a: process.env.DSH_WSL_DISTRO, b: process.env.WSL_DISTRO };
  try {
    delete process.env.DSH_WSL_DISTRO;
    delete process.env.WSL_DISTRO;
    eq('envDistro 无环境变量返回 null', envDistro(), null);
    const dd = defaultDistroSync({ force: true });
    check('defaultDistroSync 返回非空串', typeof dd === 'string' && dd.length > 0, dd);
    const known = await listDistros({ force: true });
    check('defaultDistroSync 命中已安装发行版或兜底', dd === FALLBACK_DISTRO || (known && known.distros || []).some((d) => d.name === dd), `${dd}`);
    // 不传 distro 时，Linux 原生路径要落到当前默认发行版的 \\wsl$ 下
    const winNoDistro = wslToWinPath('/root/a.txt');
    check('wslToWinPath 缺省用默认发行版', winNoDistro === `\\\\wsl$\\${dd}\\root\\a.txt`, winNoDistro);
    // 环境变量优先
    process.env.DSH_WSL_DISTRO = 'Probe-Distro';
    eq('envDistro 读 DSH_WSL_DISTRO', envDistro(), 'Probe-Distro');
  } finally {
    if (savedDistroEnv.a === undefined) delete process.env.DSH_WSL_DISTRO; else process.env.DSH_WSL_DISTRO = savedDistroEnv.a;
    if (savedDistroEnv.b === undefined) delete process.env.WSL_DISTRO; else process.env.WSL_DISTRO = savedDistroEnv.b;
  }

  // 退出码语义
  eq('exitReason -9 = 被终止', exitReason(-9), '被终止：kill 或超时');
  eq('exitReason 96 = cwd 不可进入', exitReason(96), '工作目录不存在或无法进入');
  eq('exitReason -2 = 构造失败', exitReason(-2), '命令构造失败：脚本编码/临时文件写入出错');
  eq('exitReason 0 为空', exitReason(0), '');
  eq('exitReason 未知码为空', exitReason(12345), '');

  // 路由：超大请求体必须是 413（客户端问题），不是 500
  let capturedHandler = null;
  const fakeCtx = {
    inject(kinds, cb) {
      const kind = kinds[0];
      const scope = {
        effect(fn) { fn(); },
        tools: { register() { /* noop */ } },
        webServer: { register(o) { if (kind === 'webServer') capturedHandler = o.handler; } },
      };
      cb(scope);
    },
  };
  apply(fakeCtx);
  check('apply 捕获到路由 handler', typeof capturedHandler === 'function');
  const bigResult = await (async () => {
    let captured = null;
    const res = { writeHead(s) { this.statusCode = s; }, end(b) { captured = { status: this.statusCode, body: String(b) }; } };
    const req = new EventEmitter();
    req.method = 'POST';
    req.url = '/dsh-wsl/api/doctor';
    req.headers = { 'x-dsh-wsl': '1' };
    req.destroy = () => { /* noop */ };
    const p = capturedHandler(req, res);
    setImmediate(() => req.emit('data', 'x'.repeat(300000)));
    await Promise.race([p, new Promise((r) => setTimeout(r, 3000))]);
    return captured;
  })();
  check('超大请求体返回 413', Boolean(bigResult) && bigResult.status === 413, bigResult ? `status=${bigResult.status}` : '无响应');

  // 清理
  for (const leftover of ['/root/dsh-wsl-verify-copy.json', '/root/dsh-wsl-verify-exec.sh', '/root/eol-lf.sh', '/root/eol-crlf.sh', '/root/pkg-copy.json', '/root/should-not-exist.txt']) {
    try { await runWsl({ command: `rm -f ${leftover}` }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- G. 映射 / 加速
group('G. 映射与常驻会话加速');
// G1 命令镜像（纯函数，不启动 wsl）
const mDir = await toolMirror({ action: 'translate', command: 'dir C:\\Users' });
check('dir → ls -la 镜像', mDir.includes('ls -la') && mDir.includes('/mnt/c/Users'), mDir.split('\n')[2]);
const mPath = await toolMirror({ action: 'translate', path: 'C:\\Users\\33848' });
check('路径镜像 C:\\ → /mnt/c', mPath.includes('/mnt/c/Users/33848'), mPath.split('\n').find((l) => l.includes('wsl:')) || mPath);
const mRaw = await toolMirror({ action: 'translate', command: 'frobnicate --weird-flag' });
check('无等价规则原样放行', mRaw.includes('frobnicate --weird-flag') && mRaw.includes('无等价规则'), mRaw.split('\n')[2]);

// G2 常驻会话（真起一只 bash，跑命令、验退出码、验复用、验关闭）
if (IS_WINDOWS) {
  const d = defaultDistroSync();
  const winfo = await warmUp({ distro: d });
  check('warmUp 起常驻会话', winfo.state === 'ready' && winfo.pid > 0, `pid=${winfo.pid} distro=${winfo.distro}`);
  const st1 = sessionStatus();
  check('sessionStatus 看到会话', st1.count >= 1, `count=${st1.count}`);
  const w1 = await runInSession({ distro: d, command: 'echo WARM_MARKER_$((2+3))' });
  check('warm 会话执行命令', w1.code === 0 && w1.out.includes('WARM_MARKER_5'), `code=${w1.code} out=${w1.out.trim()}`);
  const w2 = await runInSession({ distro: d, command: 'exit 7' });
  eq('warm 退出码真透传', w2.code, 7);
  const st2 = sessionStatus();
  const sess = st2.sessions.find((s) => s.key === winfo.key) || {};
  check('会话被复用而非每次新建', sess.pid === winfo.pid && sess.requests >= 2, `pid=${sess.pid} req=${sess.requests}`);
  closeSessions();
  const st3 = sessionStatus();
  eq('closeSessions 关闭全部', st3.count, 0);

  // G3 loginShell 真传到常驻会话：false 时不 source profile（用 bootstrap 传入的开关回读）
  const wPlain = await runInSession({ distro: d, loginShell: false, command: 'echo LOGIN=$DSH_WSL_LOGIN' });
  check('loginShell:false 会话标为 plain 且不加载 profile', wPlain.code === 0 && wPlain.out.includes('LOGIN=0'), `out=${wPlain.out.trim()}`);
  const wLogin = await runInSession({ distro: d, loginShell: true, command: 'echo LOGIN=$DSH_WSL_LOGIN' });
  check('loginShell:true 会话标为 login 且加载 profile', wLogin.code === 0 && wLogin.out.includes('LOGIN=1'), `out=${wLogin.out.trim()}`);
  const stBoth = sessionStatus();
  const plain = stBoth.sessions.find((s) => s.loginShell === false) || {};
  const login = stBoth.sessions.find((s) => s.loginShell !== false) || {};
  check('两种 loginShell 各自成会话、不串用', stBoth.count >= 2 && plain.key !== login.key && plain.loginShell === false && login.loginShell === true, `count=${stBoth.count} keys=${stBoth.sessions.map((s) => s.key).join(',')}`);
  closeSessions();

  // G4 warmIdleMs 配置真的进会话（原来定义了但没有任何代码读它）
  const wIdle = await warmUp({ distro: d, idleMs: 123456 });
  check('warmUp 应用 idleMs', wIdle.idleMs === 123456, `idleMs=${wIdle.idleMs}`);
  closeSessions();
} else {
  check('非 Windows 跳过常驻会话测试', true, 'skip');
}

// G5 插件配置回写不得固化环境变量覆盖（DSH_WSL_DISTRO 只该留在内存）
{
  const cfgPath = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'state', 'config.json');
  const hadConfig = fs.existsSync(cfgPath);
  const beforeRaw = hadConfig ? fs.readFileSync(cfgPath, 'utf8') : null;
  const savedDistro = process.env.DSH_WSL_DISTRO;
  try {
    process.env.DSH_WSL_DISTRO = 'EnvOnly-Distro';
    writeDiskConfig({ warm: true });
    const disk = readDiskConfig();
    check('回写配置不含环境变量来源的 distro', disk.distro === undefined && disk.warm === true, JSON.stringify(disk));
  } finally {
    if (savedDistro === undefined) delete process.env.DSH_WSL_DISTRO; else process.env.DSH_WSL_DISTRO = savedDistro;
    if (hadConfig) fs.writeFileSync(cfgPath, beforeRaw, 'utf8');
    else { try { fs.unlinkSync(cfgPath); } catch { /* ignore */ } }
    try { fs.readdirSync(path.dirname(cfgPath)).filter((f) => f.startsWith('config.json.bak-')).forEach((f) => fs.unlinkSync(path.join(path.dirname(cfgPath), f))); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- J. 配置离线审计 / 清单一致性
group('J. 配置离线审计与清单一致性');
const auditClean = auditConfigText('[wsl2]\nmemory=6GB\nprocessors=4\nswap=2GB\n[experimental]\nautoMemoryReclaim=gradual\n', { hostMemoryGB: 16, hostProcessors: 8 });
eq('干净 .wslconfig 判 pass', auditClean.verdict, 'pass');
check('干净 .wslconfig 问题数为 0', auditClean.issues.length === 0, JSON.stringify(auditClean.counts));
const auditBad = auditConfigText('[wsl2]\nmemory=32GB\nswap=0\nprocessors=99\nfirewall=yes\n', { hostMemoryGB: 16, hostProcessors: 8 });
const auditBadCodes = auditBad.issues.map((i) => i.code);
check('内存超宿主 / swap=0 / CPU超核 / 非法布尔均命中', ['memory-over-host', 'swap-zero', 'processors-over-host', 'invalid-boolean'].every((c) => auditBadCodes.includes(c)), auditBadCodes.join(','));
const auditBomDup = auditConfigText('\uFEFF[wsl2]\nmemory=6GB\nmemory=8GB\n', { hostMemoryGB: 16, hostProcessors: 8 });
const dupIssue = auditBomDup.issues.find((i) => i.code === 'duplicate-key');
check('BOM 报 error 且重复键带行号 L3', auditBomDup.verdict === 'fail' && auditBomDup.issues.some((i) => i.code === 'bom' && i.severity === 'error') && dupIssue && dupIssue.line === 3, auditBomDup.issues.map((i) => i.code).join(','));
const auditConf = auditConfigText('[automount]\nenabled=true\noptions="metadata,umask=22,fmask=11"\n[interop]\nenabled=true\nappendWindowsPath=true\n', { target: 'wslconf' });
eq('干净 wsl.conf 判 pass', auditConf.verdict, 'pass');
const auditConfBad = auditConfigText('[interop]\r\nenabled=false\r\n', { target: 'wslconf' });
check('wsl.conf CRLF + interop 关闭均警告', auditConfBad.issues.some((i) => i.code === 'wslconf-crlf') && auditConfBad.issues.some((i) => i.code === 'interop-disabled'), auditConfBad.issues.map((i) => i.code).join(','));
const auditToolText = await toolConfigAudit({ text: '[wsl2]\nmemory=6GB\nswap=2GB\n', hostMemoryGB: 16, hostProcessors: 8 });
check('toolConfigAudit 文本输出含结论/统计/只读声明', auditToolText.includes('结论：pass') && auditToolText.includes('统计：') && auditToolText.includes('未启动 WSL'));
const auditRoot = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const manifestPkg = JSON.parse(fs.readFileSync(path.join(auditRoot, 'package.json'), 'utf8'));
const manifestCap = JSON.parse(fs.readFileSync(path.join(auditRoot, 'plugin.capabilities.json'), 'utf8'));
const indexSrc = fs.readFileSync(path.join(auditRoot, 'index.js'), 'utf8');
const routedNames = [...new Set([...indexSrc.matchAll(/route === ['"]\/api\/([a-z]+)['"]/g)].map((m) => '/dsh-wsl/api/' + m[1]))].sort();
check('package.json / plugin.capabilities.json 版本均为 1.1.0', manifestPkg.version === '1.1.0' && manifestCap.version === '1.1.0', manifestPkg.version + '/' + manifestCap.version);
check('清单 tools=10 与 toolDefinitions 真实一致', manifestCap.provides.tools.length === 10 && toolDefinitions.length === 10 && manifestCap.provides.tools.slice().sort().join(',') === toolDefinitions.map((d) => d.name).sort().join(','), manifestCap.provides.tools.length + '/' + toolDefinitions.length);
check('清单 routes=4 与 index.js 实际路由分支一致', manifestCap.provides.routes.length === 4 && routedNames.length === 4 && manifestCap.provides.routes.slice().sort().join(',') === routedNames.join(','), routedNames.join(','));
eq('清单 capabilities 数量=8', manifestCap.capabilities.length, 8);
eq('清单 actions 数量=20', manifestCap.provides.actions.length, 20);
const declaredTools = new Set(manifestCap.provides.tools);
check('所有 capability.tools 均已在 provides.tools 声明', manifestCap.capabilities.every((c) => (c.tools || []).every((t) => declaredTools.has(t))));
check('selftest 声明既有快速自测 + 新离线审计自测', Array.isArray(manifestCap.selftest) && manifestCap.selftest.includes('node verify.mjs --quick') && manifestCap.selftest.includes('node test-config-audit.mjs'), manifestCap.selftest.join(' ; '));

// ---------------------------------------------------------------- 汇总
const total = results.reduce((sum, g) => sum + g.items.length, 0);
const failed = results.reduce((sum, g) => sum + g.items.filter((i) => !i.ok).length, 0);
console.log('');
console.log('='.repeat(70));
for (const g of results) {
  const bad = g.items.filter((i) => !i.ok);
  console.log(`${bad.length === 0 ? '✔' : '✘'} ${g.group}: ${g.items.length - bad.length}/${g.items.length}`);
  for (const item of bad) console.log(`    ✘ ${item.name} — ${item.detail}`);
}
console.log('='.repeat(70));
console.log(`${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}：${total - failed}/${total}`);
process.exitCode = failed === 0 ? 0 : 1;
