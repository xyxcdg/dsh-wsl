/**
 * 常驻 WSL 会话（warm shell）—— 「映射加速」的执行核心。
 *
 * 问题：wsl_sh 现在每次调用都 spawn 一次 `wsl.exe -d X -e bash -lc '<cmd>'`，
 * 每次都要付一次 WSL 进程冷启动 + 登录 shell 初始化（几十到几百 ms，机器忙时更久）。
 * 映射功能要让「在 WSL 里跑的任务、输出更快完成」——最快的办法不是优化单条命令，
 * 而是**只冷启动一次**，之后所有命令都复用同一只活着的 bash。
 *
 * 做法：起一只 `wsl.exe ... bash`，读它 stdin 上的 base64 命令行、eval、把
 * stdout+stderr 合并回吐，并用一枚随机哨兵标记每次结束 + 退出码，Node 侧按行解析。
 * 单条请求串行化（一条命令没回来前不派下一条），超时/断链就杀掉整只会话，
 * 调用方自动回落冷启动路径（wsl.js 负责 fallback），绝不把失败吞成"成功"。
 *
 * 三条硬约束（本机踩过）：
 *  1) 每条命令在子 shell 里跑且 stdin 接 /dev/null —— 否则命令一旦 read 会吃掉
 *     后续协议行，整条会话错位。
 *  2) 合并 stdout/stderr 到同一条流（顺序保真），退出码单独回传，绝不用"没报错"当成功。
 *  3) 任何异常都 reject；本模块永远不假装跑成功，由上层决定回落。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { findExecutable, IS_WINDOWS, killTree } from './proc.js';
import { defaultDistroSync } from './distro.js';

export const WSL_EXE = IS_WINDOWS
  ? findExecutable(
      [
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe'),
        'C:\\Windows\\System32\\wsl.exe',
      ],
      ['wsl'],
    )
  : null;

// 会话内执行的 bootstrap：读 base64 行 → eval → 回哨兵行。
// stdout 直通（原样顺序），stderr 单独收进临时文件、以 base64 走一条独立标记行
// (<MARK>_ERR <b64>) 回传，Node 侧据此还原 err —— 保持 stdout/stderr 分离契约。
const BOOTSTRAP = [
  '[ "$DSH_WSL_LOGIN" = "1" ] && [ -r /etc/profile ] && . /etc/profile >/dev/null 2>&1 || true',
  '[ "$DSH_WSL_LOGIN" = "1" ] && [ -r "$HOME/.profile" ] && . "$HOME/.profile" >/dev/null 2>&1 || true',
  'MARK="$1"',
  'while IFS= read -r __l; do',
  '  [ -z "$__l" ] && continue',
  '  __c=$(printf %s "$__l" | base64 -d 2>/dev/null)',
  '  __errf=$(mktemp 2>/dev/null || echo /tmp/dshwsl-err.$$)',
  '  ( eval "$__c" ) </dev/null 2>"$__errf"',
  '  __rc=$?',
  '  __eb=$(base64 "$__errf" 2>/dev/null | tr -d "\\n")',
  '  rm -f "$__errf"',
  '  printf "\\n%s_ERR %s\\n" "$MARK" "$__eb"',
  '  printf "\\n%s %s\\n" "$MARK" "$__rc"',
  'done',
].join('\n');

const IDLE_CLOSE_MS_DEFAULT = 10 * 60 * 1000;

/** 一只常驻会话 */
class WarmSession {
  constructor(distro, user, loginShell = true) {
    this.distro = distro;
    this.user = user || null;
    this.loginShell = loginShell !== false;
    this.key = `${distro}|${user || ''}|${this.loginShell ? 'login' : 'plain'}`;
    this.child = null;
    this.decoder = new StringDecoder('utf8');
    this.buf = '';
    this.marker = '';
    this.pending = null; // {resolve, reject, timer}
    this.queue = Promise.resolve(); // 串行化
    this.state = 'idle'; // idle | starting | ready | dead
    this.startedAt = 0;
    this.requests = 0;
    this.idleMs = IDLE_CLOSE_MS_DEFAULT;
    this.idleTimer = null;
    this.lastError = null;
  }

  _launch() {
    if (!WSL_EXE) throw new Error('wsl.exe 未找到：这台机器没有装 WSL');
    const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    this.marker = `__DSHWSL_${stamp}__`;
    const b64 = Buffer.from(BOOTSTRAP, 'utf8').toString('base64');
    const launcher =
      `__f=$(mktemp /tmp/dshwsl-sess.XXXXXX); ` +
      `printf %s '${b64}' | base64 -d > "$__f"; ` +
      `bash "$__f" '${this.marker}'; rm -f "$__f"`;
    const args = ['-d', this.distro];
    if (this.user) args.push('-u', this.user);
    // 把登录 shell 开关传进 bootstrap：loginShell:false 时不 source profile，
    // 避免常驻会话偷偷带上登录环境（与冷启动 -c 语义不一致）。
    args.push('-e', 'env', `DSH_WSL_LOGIN=${this.loginShell ? '1' : '0'}`, 'bash', '-c', launcher);

    const child = spawn(WSL_EXE, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.state = 'starting';

    child.stdout.on('data', (d) => {
      this.buf += this.decoder.write(d);
      this._drain();
    });
    // 会话自己的 stderr 只作诊断留存，不进命令输出（命令的 stderr 已在子 shell 里并到 stdout）
    child.stderr.on('data', (d) => {
      this.lastError = this.decoder.write(d).slice(0, 2000) || this.lastError;
    });
    child.on('error', (err) => this._die(err && err.message ? err.message : String(err)));
    child.on('exit', (code, signal) => {
      if (this.state !== 'closing') this._die(`会话进程退出 code=${code} signal=${signal || ''}`);
    });

    this.startedAt = Date.now();
    this.state = 'ready';
    return child;
  }

  _die(reason) {
    if (this.state === 'dead' || this.state === 'closing') return;
    this.state = 'dead';
    this.lastError = reason || this.lastError;
    const p = this.pending;
    this.pending = null;
    if (p) {
      clearTimeout(p.timer);
      p.reject(new Error(`常驻会话失效：${reason || '未知'}`));
    }
    if (this.child && this.child.pid) killTree(this.child.pid);
    this.child = null;
  }

  _drain() {
    const p = this.pending;
    if (!p) return;
    const token = '\n' + this.marker + ' ';
    const i = this.buf.indexOf(token);
    if (i < 0) return;
    const nl = this.buf.indexOf('\n', i + token.length);
    if (nl < 0) return; // 退出码那行还没写完
    const rc = parseInt(this.buf.slice(i + token.length, nl).trim(), 10);
    let raw = this.buf.slice(0, i);
    this.buf = this.buf.slice(nl + 1);
    // 从 stdout 缓冲里剥离 stderr 标记行 <MARK>_ERR <b64>，还原 err
    let err = '';
    const errTok = '\n' + this.marker + '_ERR ';
    const ei = raw.indexOf(errTok);
    if (ei >= 0) {
      const eStart = ei + errTok.length;
      const eEnd = raw.indexOf('\n', eStart);
      const b64 = (eEnd < 0 ? raw.slice(eStart) : raw.slice(eStart, eEnd)).trim();
      if (b64) { try { err = Buffer.from(b64, 'base64').toString('utf8'); } catch { /* ignore */ } }
      raw = raw.slice(0, ei);
    }
    this.pending = null;
    clearTimeout(p.timer);
    this._touchIdle();
    p.resolve({ out: raw, err, code: Number.isFinite(rc) ? rc : -1 });
  }

  _touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleMs > 0) {
      this.idleTimer = setTimeout(() => {
        if (!this.pending && this.state === 'ready') this.close();
      }, this.idleMs);
      if (this.idleTimer.unref) this.idleTimer.unref();
    }
  }

  /** 执行一条命令（body 已是可直接 eval 的 bash，含 cd/export 前置） */
  exec(body, opts = {}) {
    const run = () => new Promise((resolve, reject) => {
      if (this.state === 'dead' || !this.child) {
        try { this._launch(); } catch (e) { reject(e); return; }
      }
      const timeoutMs = Number(opts.timeoutMs) || 120000;
      const line = Buffer.from(String(body), 'utf8').toString('base64');
      const timer = setTimeout(() => {
        const p = this.pending;
        this.pending = null;
        this._die(`命令超时 ${timeoutMs}ms`);
        if (p) p.reject(new Error(`常驻会话命令超时 ${timeoutMs}ms，已重置会话`));
      }, timeoutMs);
      this.pending = { resolve, reject, timer };
      try {
        this.child.stdin.write(line + '\n');
        this.requests += 1;
      } catch (e) {
        clearTimeout(timer);
        this.pending = null;
        this._die(String(e && e.message ? e.message : e));
        reject(e);
      }
    });
    // 串行化：上一条结束（成功或失败）才派下一条
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  info() {
    return {
      key: this.key,
      distro: this.distro,
      user: this.user,
      loginShell: this.loginShell,
      idleMs: this.idleMs,
      state: this.state,
      pid: this.child ? this.child.pid : null,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
      requests: this.requests,
      busy: Boolean(this.pending),
      lastError: this.lastError || null,
    };
  }

  close() {
    this.state = 'closing';
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const p = this.pending;
    this.pending = null;
    if (p) {
      clearTimeout(p.timer);
      p.reject(new Error('常驻会话被主动关闭'));
    }
    if (this.child && this.child.pid) {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      killTree(this.child.pid);
    }
    this.child = null;
    this.state = 'dead';
  }
}

const pool = new Map();

function keyOf(distro, user, loginShell = true) {
  return `${distro}|${user || ''}|${loginShell !== false ? 'login' : 'plain'}`;
}

/**
 * 在常驻会话里执行。distro 必须已经解析好（由调用方 resolveDistro 传入）。
 * 返回 { out, code, ms, distro, warm:true }；失败 reject（由上层回落冷启动）。
 */
export async function runInSession({ distro, user, command, script, cwd, env, loginShell, timeoutMs, idleMs }) {
  if (!IS_WINDOWS) throw new Error('宿主不是 Windows，常驻会话不可用');
  if (!distro) distro = defaultDistroSync();

  const parts = [];
  if (cwd) {
    const cwdWsl = cwd; // 调用方已转成 WSL 路径
    parts.push(`cd '${String(cwdWsl).replace(/'/g, `'\\''`)}' || { echo "dsh-wsl: cd 失败: ${cwdWsl}" >&2; exit 96; }`);
  }
  for (const [k, v] of Object.entries(env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    parts.push(`export ${k}='${String(v).replace(/'/g, `'\\''`)}'`);
  }
  if (script != null && String(script).length > 0) {
    parts.push(String(script));
  } else if (command != null) {
    parts.push(String(command));
  } else {
    throw new Error('command 与 script 至少给一个');
  }
  const body = parts.join('\n');

  const wantLogin = loginShell !== false;
  const k = keyOf(distro, user, wantLogin);
  let sess = pool.get(k);
  if (!sess || sess.state === 'dead') {
    sess = new WarmSession(distro, user, wantLogin);
    pool.set(k, sess);
  }
  const wantIdle = Number(idleMs);
  if (Number.isFinite(wantIdle) && wantIdle > 0 && wantIdle !== sess.idleMs) {
    sess.idleMs = wantIdle;
    sess._touchIdle();
  }
  const started = Date.now();
  const { out, err, code } = await sess.exec(body, { timeoutMs });
  return { out, err: err || '', code, ms: Date.now() - started, distro, warm: true };
}

/** 预热：起会话但不跑命令（拿 status 用） */
export async function warmUp({ distro, user, loginShell, idleMs }) {
  if (!IS_WINDOWS) throw new Error('宿主不是 Windows');
  if (!distro) distro = defaultDistroSync();
  const wantLogin = loginShell !== false;
  const k = keyOf(distro, user, wantLogin);
  let sess = pool.get(k);
  if (!sess || sess.state === 'dead') {
    sess = new WarmSession(distro, user, wantLogin);
    pool.set(k, sess);
  }
  const wantIdle = Number(idleMs);
  if (Number.isFinite(wantIdle) && wantIdle > 0) sess.idleMs = wantIdle;
  // 跑一条 true 把会话真正拉起来（spawn 只创建句柄，bash 要读第一行才真正活）
  await sess.exec('true', { timeoutMs: 30000 });
  sess.requests -= 1; // 预热不算业务请求
  return sess.info();
}

export function sessionStatus() {
  const rows = [];
  for (const s of pool.values()) rows.push(s.info());
  return { count: rows.length, sessions: rows };
}

export function closeSessions() {
  for (const s of pool.values()) s.close();
  pool.clear();
  return { closed: true };
}
