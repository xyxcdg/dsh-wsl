#!/usr/bin/env node
/**
 * dsh-wsl 命令行入口 —— 与插件工具同一套逻辑，但不需要启动 DSH。
 *
 * 为什么要有它：插件的 lib/*.js 不会随 dsh-hmr 热重载（只有入口会），
 * 改一次 lib 就要重启整个桌面端才能验证。有了这个 CLI，改完直接跑：
 *
 *   node bin/cli.mjs status
 *   node bin/cli.mjs sh "uname -a && whoami"
 *   node bin/cli.mjs sh '{"script":"cd /tmp && ls | head","timeoutMs":20000}'
 *   node bin/cli.mjs script ./x.sh
 *   node bin/cli.mjs win "Get-Date"
 *   node bin/cli.mjs path 'C:\Users\33848' /home
 *   node bin/cli.mjs doctor --fix
 *   node bin/cli.mjs file inspect C:\Users\33848\.wslconfig
 *
 * 约定：第二个参数以 { 开头 → 当 JSON 参数；否则按工具的自然短写处理。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  toolStatus,
  toolSh,
  toolWin,
  toolPath,
  toolBridge,
  toolDoctor,
  toolConfig,
  toolJob,
  toolDefinitions,
} from '../lib/core.js';

const TOOLS = {
  status: toolStatus,
  sh: toolSh,
  win: toolWin,
  path: toolPath,
  file: toolBridge,
  doctor: toolDoctor,
  config: toolConfig,
  job: toolJob,
};

function usage() {
  const lines = [
    'dsh-wsl CLI —— Windows ↔ WSL 桥（与插件同一套代码）',
    '',
    '用法: dsh-wsl <command> [args]',
    '',
    '  status [--refresh]                 环境体检',
    '  sh "<命令>" 或 sh \'{"command":"…"}\'   在 WSL 执行',
    '  script <文件> [--cwd <dir>]        把文件当 bash 脚本在 WSL 执行',
    '  win "<PowerShell>"                在 Windows 执行',
    '  path <p1> [p2…]                   路径互转',
    '  file <inspect|read|write|copy|hash|ls> <path>',
    '  doctor [--fix]                    断裂面诊断（--fix 修 interop）',
    '  config <wslconfig|wslconf|plugin> read|write|shutdown',
    '  job <list|status|tail|kill> [jobId] [--maxbytes N]',
    '  tools                             列出插件暴露的工具名',
    '',
    '任意 command 都支持把完整 JSON 参数当第二个参数传：',
    '  dsh-wsl sh \'{"script":"ls -la","cwd":"/root","user":"root"}\'',
  ];
  return lines.join('\n');
}

function parseJsonish(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === '-h' || command === '--help') {
    console.log(usage());
    return 0;
  }
  if (command === 'tools') {
    console.log(toolDefinitions.map((d) => `${d.name}\t${d.description.slice(0, 60)}…`).join('\n'));
    return 0;
  }
  const fn = TOOLS[command];
  if (!fn) {
    console.error(`未知命令: ${command}\n`);
    console.log(usage());
    return 2;
  }

  let args = {};
  const jsonArg = parseJsonish(argv[1]);
  if (jsonArg && !Array.isArray(jsonArg)) {
    args = jsonArg;
  } else if (command === 'status') {
    args = { refresh: argv.includes('--refresh') };
  } else if (command === 'doctor') {
    args = { fix: argv.includes('--fix'), verbose: argv.includes('--verbose') };
  } else if (command === 'sh' || command === 'win') {
    if (argv[1]) args = command === 'sh' ? { command: argv[1] } : { script: argv[1] };
    const cwdIndex = argv.indexOf('--cwd');
    if (cwdIndex > 0 && argv[cwdIndex + 1]) args.cwd = argv[cwdIndex + 1];
    const userIndex = argv.indexOf('--user');
    if (userIndex > 0 && argv[userIndex + 1]) args.user = argv[userIndex + 1];
  } else if (command === 'script') {
    const file = argv[1];
    if (!file) {
      console.error('需要脚本文件路径');
      return 2;
    }
    args = { script: fs.readFileSync(path.resolve(file), 'utf8') };
    const cwdIndex = argv.indexOf('--cwd');
    if (cwdIndex > 0 && argv[cwdIndex + 1]) args.cwd = argv[cwdIndex + 1];
  } else if (command === 'path') {
    args = { paths: argv.slice(1).filter((a) => !a.startsWith('--')) };
  } else if (command === 'file') {
    // 两种写法：file <action> <path> [text]   或   file '{"action":"write",…}'
    const second = parseJsonish(argv[1]);
    if (second && !Array.isArray(second)) {
      args = second;
    } else {
      const action = argv[1] || 'inspect';
      args = { action, path: argv[2] };
      if (action === 'write') {
        if (argv[3] === undefined) {
          console.error('file write 需要第三个参数（内容）；要清空文件请显式传空串 ""');
          return 2;
        }
        args.text = argv[3];
      }
      if (action === 'copy') {
        args.from = argv[2];
        args.to = argv[3];
        delete args.path;
      }
      for (const flag of ['eol', 'distro']) {
        const index = argv.indexOf(`--${flag}`);
        if (index > 0 && argv[index + 1]) args[flag] = argv[index + 1];
      }
      if (argv.includes('--executable')) args.executable = true;
      if (argv.includes('--bom')) args.bom = true;
    }
  } else if (command === 'config') {
    args = { target: argv[1] || 'wslconfig', action: argv[2] || 'read' };
    const patchIndex = argv.indexOf('--patch');
    if (patchIndex > 0) {
      const parsed = parseJsonish(argv[patchIndex + 1] || '');
      if (parsed) args.patch = parsed;
    }
    const textIndex = argv.indexOf('--text');
    if (textIndex > 0 && argv[textIndex + 1]) args.text = argv[textIndex + 1];
  } else if (command === 'job') {
    args = { action: argv[1] || 'list', jobId: argv[2] };
    const mbIndex = argv.indexOf('--maxbytes');
    if (mbIndex > 0 && argv[mbIndex + 1]) args.maxBytes = Number(argv[mbIndex + 1]);
    if (argv.includes('--head')) args.tail = false;
  }

  const out = await fn(args);
  console.log(out);
  return 0;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(`CLI 崩溃: ${error && error.stack ? error.stack : error}`);
  process.exitCode = 1;
});
