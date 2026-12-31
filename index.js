/**
 * Host half of @local/dsh-wsl —— Windows ↔ WSL 双向桥。
 *
 * 注册 10 个工具（wsl_status / wsl_sh / win_exec / path_convert / file_bridge /
 * wsl_doctor / wsl_config / wsl_config_audit / wsl_mirror / wsl_job），并把同样能力挂到 /dsh-wsl/api/* 供面板同源读取。
 * 全部逻辑在 ./lib/*.js（纯 ESM、零依赖），所以 `node bin/cli.mjs` 与
 * `node verify.mjs` 能在不启动 DSH 的情况下测同一套代码 —— 调试不必反复重启宿主。
 */
import {
  toolDefinitions,
  toolStatus,
  toolDoctor,
  readConfig,
  log,
  PKG_ROOT,
} from './lib/core.js';
import { shutdownWsl } from './lib/wsl.js';

const PREFIX = '/dsh-wsl';

function sendJson(res, status, payload) {
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  } catch { /* 客户端已断开 */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString();
      if (raw.length > 200000) {
        // 413 而不是 500：请求体过大是客户端问题，不该报成服务端错误
        const err = new Error('body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  let pathname = '/';
  try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; }
  catch { pathname = req.url || '/'; }
  const route = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) || '/' : pathname;

  try {
    if (req.method === 'GET' && (route === '/api/status' || route === '/')) {
      sendJson(res, 200, { ok: true, text: await toolStatus({ refresh: true }) });
      return;
    }
    if (req.method === 'GET' && route === '/api/doctor') {
      sendJson(res, 200, { ok: true, text: await toolDoctor({}) });
      return;
    }
    if (req.method === 'GET' && route === '/api/config') {
      sendJson(res, 200, { ok: true, config: readConfig(), root: PKG_ROOT });
      return;
    }
    // 写操作要自定义头：挡住任意网页顺手 POST 到本地端口
    if (req.method === 'POST' && req.headers['x-dsh-wsl'] !== '1') {
      sendJson(res, 403, { ok: false, error: 'missing X-DSH-WSL header' });
      return;
    }
    if (req.method === 'POST' && route === '/api/doctor') {
      const body = await readBody(req);
      sendJson(res, 200, { ok: true, text: await toolDoctor({ fix: Boolean(body.fix) }) });
      return;
    }
    if (req.method === 'POST' && route === '/api/shutdown') {
      sendJson(res, 200, { ok: true, ...(await shutdownWsl(readConfig().distro || undefined)) });
      return;
    }
    sendJson(res, 404, { ok: false, error: `unknown route: ${req.method} ${route}` });
  } catch (error) {
    log('route-fail', `${req.method} ${route}: ${String((error && error.stack) || error)}`);
    const status = (error && error.statusCode) || 500;
    sendJson(res, status, { ok: false, error: String((error && error.message) || error) });
  }
}

/**
 * 韧性挂载：宿主大版本升级后 API 可能改名/移除。所有宿主能力先探测再调，
 * 失败只降级（少一个工具 / 少一条路由），**绝不抛出** —— 抛出会让宿主判
 * 「required plugin did not activate」把整个应用卡在启动期。
 */
function resilientMount(ctx, kind, build) {
  const warn = (tag, error) => {
    try { console.warn(`[dsh-wsl] ${kind} ${tag}: ${String((error && error.message) || error || '')}`); } catch { /* ignore */ }
  };
  try {
    if (!ctx || typeof ctx.inject !== 'function') {
      warn('ctx.inject 不可用（宿主 API 变了？），跳过');
      return;
    }
    ctx.inject([kind], (scope) => {
      try {
        if (!scope || typeof scope.effect !== 'function') {
          warn('scope.effect 不可用，直接执行');
          try { build(scope); } catch (error) { warn('直接执行失败（已降级）', error); }
          return;
        }
        scope.effect(() => {
          try { build(scope); } catch (error) { warn('effect 内失败（已降级）', error); }
        });
      } catch (error) { warn('mount 失败（已降级）', error); }
    });
  } catch (error) { warn('inject 失败（已降级）', error); }
}

export function apply(ctx) {
  resilientMount(ctx, 'tools', (scope) => {
    for (const definition of toolDefinitions) {
      scope.effect(() => scope.tools.register(definition));
    }
    log('tools-registered', toolDefinitions.map((d) => d.name).join(', '));
  });

  resilientMount(ctx, 'webServer', (scope) => {
    scope.effect(() => scope.webServer.register({ kind: 'prefix', path: PREFIX, handler: handle }));
    log('routes-registered', `${PREFIX}/api/status|doctor|config|shutdown`);
  });
}
