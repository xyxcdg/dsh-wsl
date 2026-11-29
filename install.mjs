#!/usr/bin/env node
/**
 * 把本插件装进指定的 DSH profile（幂等，可反复跑）。
 *
 * 安装 = 三件事，缺一不会生效：
 *   ① node_modules/@local/dsh-wsl → 本插件目录（junction，Windows 上不需要管理员）
 *   ② profile package.json 的 dependencies 加 "link:…"（pnpm/dsh 认这个来源）
 *   ③ profile package.json 的 dsh.profile.bundles 加包名（不列进去＝装了但不激活）
 *
 * 用法：
 *   node install.mjs                 # 默认 desktop
 *   node install.mjs --profile all   # desktop + headless
 *   node install.mjs --profile headless --uninstall
 *
 * 每一步都回读校验；任何一步失败就停并打印原因，不写"看起来成功"。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'));
const PKG_NAME = PKG.name;               // @local/dsh-wsl
const SHORT = PKG_NAME.split('/').pop(); // dsh-wsl
const DSH_HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE || 'C:\\Users\\33848', '.dsh');

function parseArgs(argv) {
  const out = { profile: 'desktop', uninstall: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--uninstall') out.uninstall = true;
  }
  return out;
}

function profileDir(name) {
  return path.join(DSH_HOME, 'profiles', name);
}

function log(line) {
  console.log(line);
}

function fail(message) {
  console.error(`✘ ${message}`);
  process.exitCode = 1;
  throw new Error(message);
}

function ensureJunction(linkPath, targetPath) {
  const target = path.resolve(targetPath);
  let stat = null;
  try { stat = fs.lstatSync(linkPath); } catch { /* 不存在 */ }
  if (stat) {
    let current = null;
    try { current = fs.realpathSync(linkPath); } catch { current = null; }
    if (current && path.resolve(current).toLowerCase() === target.toLowerCase()) {
      return { action: 'keep', target: current };
    }
    // 存在但指向别处：删掉重建（junction 用 rmdir，符号链接用 unlink）
    try { fs.rmdirSync(linkPath); } catch { try { fs.unlinkSync(linkPath); } catch { /* ignore */ } }
  }
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, 'junction');
  const check = fs.realpathSync(linkPath);
  return { action: stat ? 'relinked' : 'created', target: check };
}

function backup(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
  const dst = `${file}.bak-dshwsl-${stamp}`;
  fs.copyFileSync(file, dst);
  return dst;
}

function installInto(name, uninstall) {
  const dir = profileDir(name);
  const pkgFile = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgFile)) {
    log(`- ${name}: 跳过（没有 profile：${dir}）`);
    return null;
  }
  const original = fs.readFileSync(pkgFile, 'utf8');
  const json = JSON.parse(original);
  json.dependencies = json.dependencies || {};
  json.dsh = json.dsh || {};
  json.dsh.profile = json.dsh.profile || {};
  json.dsh.profile.bundles = json.dsh.profile.bundles || [];

  const linkPath = path.join(dir, 'node_modules', '@local', SHORT);
  const result = { profile: name, dir, actions: [] };

  if (uninstall) {
    try { fs.rmdirSync(linkPath); } catch { try { fs.unlinkSync(linkPath); } catch { /* ignore */ } }
    delete json.dependencies[PKG_NAME];
    json.dsh.profile.bundles = json.dsh.profile.bundles.filter((b) => b !== PKG_NAME);
    result.actions.push('removed link + deps + bundles');
  } else {
    const link = ensureJunction(linkPath, HERE);
    result.actions.push(`link ${link.action} → ${link.target}`);
    json.dependencies[PKG_NAME] = `link:${HERE.replace(/\\/g, '/')}`;
    result.actions.push('deps set');
    if (!json.dsh.profile.bundles.includes(PKG_NAME)) {
      json.dsh.profile.bundles.push(PKG_NAME);
      result.actions.push('bundles appended');
    } else {
      result.actions.push('bundles already present');
    }
  }

  const nextText = JSON.stringify(json, null, 2) + '\n';
  if (nextText !== original) {
    result.backup = backup(pkgFile);
    // 先写临时文件再改名：避免写一半把 profile 弄坏（profile 坏了整个 DSH 起不来）
    const tmp = `${pkgFile}.tmp-${Date.now()}`;
    fs.writeFileSync(tmp, nextText, 'utf8');
    JSON.parse(fs.readFileSync(tmp, 'utf8')); // 回读校验
    fs.renameSync(tmp, pkgFile);
    result.actions.push(`package.json rewritten（备份 ${path.basename(result.backup)}）`);
  } else {
    result.actions.push('package.json 无变化');
  }

  // 回读校验三件
  const after = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  result.verify = {
    inDeps: Boolean(after.dependencies && after.dependencies[PKG_NAME]),
    inBundles: Boolean(after.dsh && after.dsh.profile && after.dsh.profile.bundles.includes(PKG_NAME)),
    resolvable: fs.existsSync(path.join(linkPath, 'index.js')),
  };
  return result;
}

const args = parseArgs(process.argv.slice(2));
const targets = args.profile === 'all' ? ['desktop', 'headless'] : [args.profile];
log(`${args.uninstall ? '卸载' : '安装'} ${PKG_NAME}（${HERE}）`);
log(`DSH_HOME = ${DSH_HOME}`);
log('');

let bad = 0;
for (const name of targets) {
  const result = installInto(name, args.uninstall);
  if (!result) continue;
  log(`▶ ${name}`);
  for (const action of result.actions) log(`   · ${action}`);
  if (result.verify) {
    const ok = args.uninstall
      ? !result.verify.inDeps && !result.verify.inBundles
      : result.verify.inDeps && result.verify.inBundles && result.verify.resolvable;
    log(`   回读：deps=${result.verify.inDeps} bundles=${result.verify.inBundles} 入口可解析=${result.verify.resolvable} → ${ok ? 'OK' : 'FAILED'}`);
    if (!ok) bad += 1;
  }
}
log('');
if (bad === 0) {
  log('完成。工具要在 DSH 重启后才会出现在工具表里（插件工具在启动时静态注册）。');
  log('不重启也能验证逻辑：node bin/cli.mjs status / node verify.mjs');
} else {
  log(`${bad} 个 profile 校验未通过，见上面 FAILED。`);
  process.exitCode = 1;
}
