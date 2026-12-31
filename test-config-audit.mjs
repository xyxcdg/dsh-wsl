#!/usr/bin/env node
/**
 * wsl_config_audit 的离线自测：零 WSL、零第三方依赖、零生产写入。
 * 隔离：所有夹具与 USERPROFILE/HOME 都在 os.tmpdir() 临时目录内；
 * 同时记录插件 state / 日志 / 真实 ~/.wslconfig 的 sha256，前后必须一致。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditConfigText, formatAuditReport, defaultWslconfigPath } from './lib/config-audit.js';
import { toolDefinitions } from './lib/core.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const REAL_HOME = process.env.USERPROFILE || os.homedir();
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  [FAIL] ${name}${detail ? ' — ' + detail : ''}`); }
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function hashTree(target, out = {}) {
  if (!fs.existsSync(target)) { out[target] = 'MISSING'; return out; }
  const st = fs.statSync(target);
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(target).sort()) hashTree(path.join(target, name), out);
  } else if (st.isFile()) {
    out[target] = sha256(fs.readFileSync(target));
  }
  return out;
}
function snapshotProduction() {
  return {
    state: hashTree(path.join(ROOT, 'state')),
    log: hashTree(path.join(ROOT, 'logs', 'dsh-wsl.log')),
    homeWslconfig: hashTree(path.join(REAL_HOME, '.wslconfig')),
  };
}
const digest = (snap) => sha256(Buffer.from(JSON.stringify(snap), 'utf8'));
const codes = (r) => r.issues.map((i) => i.code);
const has = (r, severity, code) => r.issues.some((i) => i.severity === severity && i.code === code);
const HOST = { hostMemoryGB: 16, hostProcessors: 8 };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsl-config-audit-'));
const tmpHome = path.join(tmp, 'home');
fs.mkdirSync(tmpHome, { recursive: true });
const prodBefore = snapshotProduction();
const prodDigestBefore = digest(prodBefore);
const savedEnv = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
let tmpFixtureHashBefore = null;
try {
  console.log('A. 纯函数：.wslconfig 正常/取值/已知坑');
  const clean = auditConfigText('[wsl2]\nmemory=6GB\nprocessors=4\nswap=2GB\n[experimental]\nautoMemoryReclaim=gradual\n', HOST);
  check('干净 .wslconfig 判 pass 且 0 问题', clean.verdict === 'pass' && clean.issues.length === 0, JSON.stringify(clean.counts));
  check('统计 sections=2 keys=4', clean.stats.sections === 2 && clean.stats.keys === 4, `${clean.stats.sections}/${clean.stats.keys}`);
  const low = auditConfigText('[wsl2]\nmemory=2GB\nswap=2GB\n', HOST);
  check('memory=2GB 命中 memory-low（宿主 16GB）', low.verdict === 'warn' && has(low, 'warning', 'memory-low'), codes(low).join(','));
  const over = auditConfigText('[wsl2]\nmemory=32GB\nswap=2GB\n', HOST);
  check('memory=32GB 命中 memory-over-host', has(over, 'warning', 'memory-over-host'), codes(over).join(','));
  const badSize = auditConfigText('[wsl2]\nmemory=6GBX\n', HOST);
  check('非法 memory 容量报 error invalid-size', badSize.verdict === 'fail' && has(badSize, 'error', 'invalid-size'), codes(badSize).join(','));
  const swapZero = auditConfigText('[wsl2]\nswap=0\n', HOST);
  check('swap=0 命中 swap-zero 警告', has(swapZero, 'warning', 'swap-zero') && swapZero.ok, codes(swapZero).join(','));
  const cpuBad = auditConfigText('[wsl2]\nprocessors=abc\n', HOST);
  check('processors=abc 报 invalid-integer', has(cpuBad, 'error', 'invalid-integer'), codes(cpuBad).join(','));
  const cpuZero = auditConfigText('[wsl2]\nprocessors=0\n', HOST);
  check('processors=0 报 invalid-integer', has(cpuZero, 'error', 'invalid-integer'), codes(cpuZero).join(','));
  const cpuOver = auditConfigText('[wsl2]\nprocessors=99\n', HOST);
  check('processors=99 超宿主 8 核命中 processors-over-host', has(cpuOver, 'warning', 'processors-over-host'), codes(cpuOver).join(','));
  const boolBad = auditConfigText('[wsl2]\nfirewall=yes\n', HOST);
  check('布尔值 firewall=yes 报 invalid-boolean', has(boolBad, 'error', 'invalid-boolean'), codes(boolBad).join(','));
  const netBad = auditConfigText('[wsl2]\nnetworkingMode=warp\n', HOST);
  check('networkingMode=warp 报 invalid-networking-mode 警告', has(netBad, 'warning', 'invalid-networking-mode') && netBad.ok, codes(netBad).join(','));
  const reclaimBad = auditConfigText('[wsl2]\nautoMemoryReclaim=weird\n', HOST);
  check('autoMemoryReclaim=weird 报 invalid-reclaim-mode 警告', has(reclaimBad, 'warning', 'invalid-reclaim-mode'), codes(reclaimBad).join(','));

  console.log('B. 解析/结构：BOM、重复、顶层键、语法、未知项');
  const bom = auditConfigText('\uFEFF[wsl2]\nmemory=6GB\n', HOST);
  check('BOM 报 error bom 且仍解析出 wsl2 段', bom.verdict === 'fail' && has(bom, 'error', 'bom') && bom.stats.sections === 1, codes(bom).join(','));
  const dupKey = auditConfigText('[wsl2]\nmemory=6GB\nmemory=8GB\n', HOST);
  check('重复键报 duplicate-key 且带行号 L3', has(dupKey, 'warning', 'duplicate-key') && dupKey.issues.find((i) => i.code === 'duplicate-key').line === 3, codes(dupKey).join(','));
  const dupSec = auditConfigText('[wsl2]\nprocessors=4\n[wsl2]\nmemory=6GB\n', HOST);
  check('重复段报 duplicate-section', has(dupSec, 'warning', 'duplicate-section') && dupSec.stats.sections === 1, codes(dupSec).join(','));
  const top = auditConfigText('memory=6GB\nswap=2GB\n', HOST);
  check('顶层键报 error top-level-key（不会生效）', has(top, 'error', 'top-level-key') && top.verdict === 'fail', codes(top).join(','));
  const syntax = auditConfigText('[wsl2]\nthis is not ini\n', HOST);
  check('无法解析行报 error syntax', has(syntax, 'error', 'syntax'), codes(syntax).join(','));
  const unknown = auditConfigText('[wsl9]\nfoo=bar\n[wsl2]\nmemory=6GB\nswap=2GB\nfutureKey=1\n', HOST);
  check('未知段/键只警告不阻断', unknown.ok && unknown.verdict === 'warn' && has(unknown, 'warning', 'unknown-section') && has(unknown, 'warning', 'unknown-key'), codes(unknown).join(','));
  const empty = auditConfigText('', HOST);
  check('空文本判 pass 并给 empty-config 提示', empty.verdict === 'pass' && has(empty, 'info', 'empty-config'), codes(empty).join(','));
  const crlf = auditConfigText('[wsl2]\r\nmemory=6GB\r\nswap=2GB\r\n', HOST);
  check('wslconfig 纯 CRLF 正常通过', crlf.verdict === 'pass' && crlf.stats.eol === 'crlf', crlf.stats.eol);
  const mixed = auditConfigText('[wsl2]\r\nmemory=6GB\nswap=2GB\n', HOST);
  check('.wslconfig 混用行尾报 mixed-eol 警告', has(mixed, 'warning', 'mixed-eol'), codes(mixed).join(','));

  console.log('C. 纯函数：wsl.conf 规则');
  const confClean = auditConfigText('[automount]\nenabled = true\noptions = "metadata,umask=22,fmask=11"\n[network]\ngenerateHosts = true\ngenerateResolvConf = true\n[interop]\nenabled = true\nappendWindowsPath = true\n[boot]\nsystemd = true\n', { target: 'wslconf' });
  check('干净 wsl.conf 判 pass 且 0 问题', confClean.verdict === 'pass' && confClean.issues.length === 0, codes(confClean).join(','));
  const confCrlf = auditConfigText('[interop]\r\nenabled=true\r\n', { target: 'wslconf' });
  check('wsl.conf CRLF 报 wslconf-crlf 警告', has(confCrlf, 'warning', 'wslconf-crlf'), codes(confCrlf).join(','));
  const interopOff = auditConfigText('[interop]\nenabled=false\n', { target: 'wslconf' });
  check('interop.enabled=false 报 interop-disabled 警告', has(interopOff, 'warning', 'interop-disabled'), codes(interopOff).join(','));
  const autoOff = auditConfigText('[automount]\nenabled=false\n[interop]\nenabled=true\n', { target: 'wslconf' });
  check('automount.enabled=false 报 automount-disabled 警告', has(autoOff, 'warning', 'automount-disabled'), codes(autoOff).join(','));
  const rootBad = auditConfigText('[automount]\nroot=mnt\n[interop]\nenabled=true\n', { target: 'wslconf' });
  check('automount.root 非绝对路径报 error invalid-root', has(rootBad, 'error', 'invalid-root'), codes(rootBad).join(','));
  const noMeta = auditConfigText('[automount]\nenabled=true\noptions=umask=22\n[interop]\nenabled=true\n', { target: 'wslconf' });
  check('mountOptions 缺 metadata 给 info（不阻断）', noMeta.ok && has(noMeta, 'info', 'automount-metadata'), codes(noMeta).join(','));
  const interopMissing = auditConfigText('[boot]\nsystemd=true\n', { target: 'wslconf' });
  check('缺 [interop] enabled 仅 info 且 pass', interopMissing.verdict === 'pass' && has(interopMissing, 'info', 'interop-missing'), codes(interopMissing).join(','));
  const confBool = auditConfigText('[interop]\nenabled=1\n', { target: 'wslconf' });
  check('wsl.conf 非布尔值报 invalid-boolean', has(confBool, 'error', 'invalid-boolean'), codes(confBool).join(','));
  const fmt = formatAuditReport(clean);
  check('格式化文本含结论/统计/只读声明', fmt.includes('结论：pass') && fmt.includes('统计：') && fmt.includes('未启动 WSL'), fmt.split('\n')[2]);

  console.log('D. 工具入口 + os.tmpdir()/env 隔离');
  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  const resolved = defaultWslconfigPath();
  check('USERPROFILE 覆盖后默认路径落入 os.tmpdir 夹具', resolved === path.join(tmpHome, '.wslconfig') && resolved.startsWith(os.tmpdir()), resolved);
  const fakeCfg = path.join(tmpHome, '.wslconfig');
  fs.writeFileSync(fakeCfg, '[wsl2]\nmemory=6GB\nswap=0\nprocessors=4\n', 'utf8');
  tmpFixtureHashBefore = sha256(fs.readFileSync(fakeCfg));
  const tool = toolDefinitions.find((d) => d.name === 'wsl_config_audit');
  check('工具注册存在且参数 schema 含 text/target', Boolean(tool) && tool.parameters.properties.text && tool.parameters.properties.target);
  const viaTool = await tool.execute({});
  check('不传 text 时只读临时 ~/.wslconfig 并命中 swap-zero', viaTool.includes('来源：' + fakeCfg) && viaTool.includes('swap-zero') && !viaTool.includes('来源：' + path.join(REAL_HOME, '.wslconfig')), viaTool.split('\n')[1]);
  check('读取夹具未改动其字节', sha256(fs.readFileSync(fakeCfg)) === tmpFixtureHashBefore);
  const inline = await tool.execute({ text: '[wsl2]\nmemory=6GB\nswap=2GB\n', hostMemoryGB: 16, hostProcessors: 8 });
  check('传 text 时完全按内存文本审计 pass', inline.includes('结论：pass') && inline.includes('来源：内存文本'), inline.split('\n')[2]);
  const confNoText = await tool.execute({ target: 'wslconf' });
  check('wslconf 不传 text 给出取文本指引（离线不启 WSL）', confNoText.includes('需要传 text') && confNoText.includes('wsl_config'), confNoText.split('\n')[1]);
  const missingHome = path.join(tmp, 'empty-home'); fs.mkdirSync(missingHome);
  process.env.USERPROFILE = missingHome;
  const noFile = await tool.execute({});
  check('临时 home 无 .wslconfig 时报文件不存在且 pass', noFile.includes('文件不存在') && noFile.includes('结论：pass'), noFile.split('\n')[2]);
  process.env.USERPROFILE = tmpHome;

  console.log('E. CLI lint 子进程（隔离环境）');
  const sample = path.join(tmp, 'sample.wslconfig');
  fs.writeFileSync(sample, '[wsl2]\nmemory=32GB\nswap=0\nprocessors=99\nfirewall=maybe\n', 'utf8');
  const cli = spawnSync(process.execPath, ['bin/cli.mjs', 'lint', 'wslconfig', '--file', sample, '--host-memory', '16', '--host-cpus', '8'], {
    cwd: ROOT, env: { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome }, encoding: 'utf8', timeout: 30000,
  });
  check('CLI lint 退出码 0', cli.status === 0, `status=${cli.status}`);
  check('CLI lint 输出 ERROR 与 4 类命中', cli.stdout.includes('结论：fail') && cli.stdout.includes('memory-over-host') && cli.stdout.includes('swap-zero') && cli.stdout.includes('processors-over-host') && cli.stdout.includes('invalid-boolean'), (cli.stdout || cli.stderr || '').split('\n')[2]);
  const confFile = path.join(tmp, 'wsl.conf');
  fs.writeFileSync(confFile, '[interop]\nenabled = false\n', 'utf8');
  const cliConf = spawnSync(process.execPath, ['bin/cli.mjs', 'lint', 'wslconf', '--file', confFile], { cwd: ROOT, env: { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome }, encoding: 'utf8', timeout: 30000 });
  check('CLI lint wslconf 命中 interop-disabled', cliConf.status === 0 && cliConf.stdout.includes('interop-disabled') && cliConf.stdout.includes('/etc/wsl.conf'), (cliConf.stdout || cliConf.stderr || '').split('\n')[2]);

  console.log('F. 清单与版本一致性');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const cap = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.capabilities.json'), 'utf8'));
  check('package/capabilities 版本均为 1.1.0', pkg.version === '1.1.0' && cap.version === '1.1.0', `${pkg.version}/${cap.version}`);
  check('capabilities tools 数量=10 且与 toolDefinitions 名称集合一致', cap.provides.tools.length === 10 && toolDefinitions.length === 10 && cap.provides.tools.slice().sort().join(',') === toolDefinitions.map((d) => d.name).sort().join(','), `${cap.provides.tools.length}/${toolDefinitions.length}`);
  check('routes=4 capabilities=8 actions=20', cap.provides.routes.length === 4 && cap.capabilities.length === 8 && cap.provides.actions.length === 20, `${cap.provides.routes.length}/${cap.capabilities.length}/${cap.provides.actions.length}`);
  const declared = new Set(cap.provides.tools);
  check('所有 capability 引用的工具都已在 provides.tools 声明', cap.capabilities.every((c) => (c.tools || []).every((t) => declared.has(t))));
} catch (error) {
  fail++; console.log(`  [FAIL] 未捕获异常 — ${error && error.stack ? error.stack : error}`);
} finally {
  if (savedEnv.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedEnv.USERPROFILE;
  if (savedEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = savedEnv.HOME;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}
const prodAfter = snapshotProduction();
const prodDigestAfter = digest(prodAfter);
check('生产数据哈希前后一致（state + 日志 + 真实 ~/.wslconfig）', prodDigestBefore === prodDigestAfter && JSON.stringify(prodBefore) === JSON.stringify(prodAfter), `files=${Object.keys(prodBefore.state).length + Object.keys(prodBefore.log).length + Object.keys(prodBefore.homeWslconfig).length} sha256=${prodDigestBefore.slice(0, 16)}…`);
check('隔离临时目录已清理', !fs.existsSync(tmp));
console.log('='.repeat(64));
console.log(`RESULT: PASS ${pass} / FAIL ${fail}`);
process.exitCode = fail === 0 ? 0 : 1;
