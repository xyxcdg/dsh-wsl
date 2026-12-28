# @local/dsh-wsl 设计框架

> 版本基准：v1.0.0（commit 928029c 之上）。本文描述**当前真实结构**与**演进约束**，不是
> 规划稿式画饼：每一条映射都能在 `lib/*.js`、`index.js`、`verify.mjs` 里对到代码。

---

## 一、定位与边界

**一句话**：在 Windows 宿主里给 agent 一副「两边都能干活」的手 —— 进 WSL 执行、回 Windows
执行、路径互转、跨端搬文件、体检自愈、改 WSL 配置。

**明确不做**（边界写死在 README 与工具描述里，避免能力漂移）：

| 不做 | 原因 |
|---|---|
| `wsl --import/--export/--mount/--compact` | 静默改动发行版 vhdx，不适合放在随口可调的工具面；需要时用 `wsl_sh` 显式跑 |
| 常驻代理进程 / 守护服务 | 插件跑在 DSH 宿主进程内；随宿主生灭，零额外部署 |
| 在 WSL 里装 Node/DSH | Linux 侧只需要 `bash`；干活依赖由用户按需装 |
| 提权管理员操作 | `win_exec` 以宿主权限运行；管理员用专门工具链 |
| 写死发行版名 | 统一走 `lib/distro.js` 解析链（配置 → 环境变量 → `wsl -l -q` 探测 → 兜底） |

**硬约束**（都是本机实测踩出来的，改动不得回退）：

1. 全程异步 `spawn`，禁止 `execSync/spawnSync`（冻 GUI）。
2. `spawn` 必挂 `'error'` 监听（否则 ENOENT → uncaughtException → 宿主退出）。
3. `wsl.exe` 输出按 UTF-16LE/UTF-8 自动判定（`proc.js: decodeOutput`）。
4. 固定 `wsl -d X -e bash -lc`，退出码真透传（不加 `-e` 会把 `$?` 吃掉）。
5. 脚本一律 base64 传入、PowerShell 一律 `-EncodedCommand`，零引号转义。
6. `write` 传 `undefined` 硬拒绝（历史上会静默清空且看起来成功）。
7. 任何降级都必须**显式标出来**（`warmFallback`、`mapped:false`、`relative`），不把失败吞成成功。

---

## 二、分层架构

```
┌──────────────────────────────────────────────────────────────────────┐
│ L1 暴露面   index.js (DSH 工具注册 + /dsh-wsl/api/* 路由)              │
│             bin/cli.mjs (离线 CLI，同一套 lib)                         │
├──────────────────────────────────────────────────────────────────────┤
│ L2 工具面   lib/core.js：9 个工具实现 + toolDefinitions + guarded 壳   │
│             toolStatus/Sh/Job/Path/Bridge/Doctor/Config/Mirror/Win     │
├──────────────────────────────────────────────────────────────────────┤
│ L3 能力层   wsl.js    WSL 调用构造/状态/诊断/配置                      │
│             win.js    PowerShell 编码/执行/状态                        │
│             bridge.js 跨端文件读写复制哈希                             │
│             paths.js  路径双向转换与引用                               │
│             jobs.js   后台任务全生命周期                               │
│             mirror.js 命令/路径镜像（纯函数）                          │
│             session.js 常驻暖会话（warm shell）                        │
│             distro.js 发行版解析与缓存                                 │
├──────────────────────────────────────────────────────────────────────┤
│ L4 基础层   proc.js：runProcess / decodeOutput / killTree / findExec   │
│             paths / fs / os / child_process（仅 Node 内建，零 npm）    │
└──────────────────────────────────────────────────────────────────────┘
```

**依赖方向严格单向**：L1 → L2 → L3 → L4。L3 内部只允许「叶子模块互不依赖、只依赖 L4」，
例外是 `wsl.js` 可调 `session.js`（warm 回落冷启动）与 `core.js` 可调全部 L3。

**单一事实源**：同一逻辑只写一处 —— `buildWslInvocation` 同时服务前台 `runWsl` 与后台
`startWslJob`（避免两份实现漂移）；`lib/distro.js` 统一发行版解析（旧版曾在五处硬编码）。

---

## 三、模块职责与导出面（当前真实）

| 模块 | 职责 | 关键导出 |
|---|---|---|
| `index.js` | 挂载工具与 HTTP 路由；`resilientMount` 保证宿主升级后最多少一个工具、绝不卡启动 | `apply` |
| `lib/core.js` | 9 个工具的实现与 schema；输出截断落盘；退出码语义；日志 | `toolStatus` `toolSh` `toolWin` `toolJob` `toolPath` `toolBridge` `toolDoctor` `toolConfig` `toolMirror` `toolDefinitions` `exitReason` `readConfig` `log` |
| `lib/wsl.js` | `wsl.exe` 调用、发行版列表、状态快照（15s 缓存）、doctor 13 项、`.wslconfig`/`wsl.conf` 读写、shutdown | `wslCli` `listDistros` `resolveDistro` `buildWslInvocation` `runWsl` `wslStatus` `wslDoctor` `readWslconfig` `writeWslconfig` `readWslConf` `writeWslConf` `shutdownWsl` `parseDistroList` `parseIni` |
| `lib/session.js` | 常驻 `bash`：base64 行协议、哨兵标记、stdout/stderr 分离、超时杀整只 | `runInSession` `warmUp` `sessionStatus` `closeSessions` |
| `lib/jobs.js` | 后台任务：元数据 + stdout/stderr 落盘、tail 分页、kill 进程树 | `startWslJob` `getJob` `listJobs` `tailJob` `killJob` |
| `lib/bridge.js` | `inspect/read/write/copy/hash/ls`，写前备份、EOL/BOM/+x 处理 | `hostPath` `inspect` `hashFile` `readText` `writeText` `copyFile` `listDir` `translateList` `humanSize` |
| `lib/paths.js` | 路径种类识别与双向转换、引用转义 | `winToWslMount` `wslToWinPath` `detectPathKind` `convertPath` `convertMany` `shQuote` `cmdQuote` |
| `lib/mirror.js` | 命令首词等价表 + 路径镜像 + 输入分类（纯函数） | `DEFAULT_COMMAND_MAP` `loadCommandMap` `translateCommand` `mirrorCommand` `mirrorPath` `classifyInput` |
| `lib/distro.js` | 发行版解析链与 60s 缓存 | `envDistro` `defaultDistroSync` `clearDistroCache` `FALLBACK_DISTRO` |
| `lib/proc.js` | 进程执行基础件（异步、智能解码、超时杀树） | `runProcess` `decodeOutput` `killTree` `findExecutable` `osFacts` |
| `lib/win.js` | PowerShell/直 spawn 执行与状态 | `runWin` `winStatus` `encodePowerShell` `pickShell` `POWERSHELL` |
| `install.mjs` | 装/卸到 profile：junction + `link:` 依赖 + bundles 登记，全部回读校验 | CLI（非导出库） |
| `verify.mjs` | 114 项机械自测（`--quick` 免落盘） | CLI（非导出库） |

---

## 四、统一契约

### 4.1 结果对象（不抛异常，失败编码进结果）

```js
{ ok: boolean, code: number, out: string, err: string, ms: number,
  distro: string, cwd: string|null,
  warm?: true,            // 走了常驻会话
  warmFallback?: string,  // 暖会话失败回落冷启动的原因（显式，不吞）
  killed?: true, spawnError?: true, signal?: string }
```

### 4.2 退出码语义（`exitReason`）

`-1` WSL 不可用 ｜ `-2` 命令构造失败 ｜ `-9` 超时/被终止 ｜ `96` cwd 不可进入 ｜
`126` 不可执行 ｜ `127` 命令未找到 ｜ `130` Ctrl-C ｜ `137` SIGKILL。
`exit 0` 不加噪声。

### 4.3 输出回显契约

- 默认单次最多 `maxChars`（20000）字符；`tail:true` 显示末尾。
- 超限把**完整输出**落盘 `logs/output/<时间戳>-<序号>.log`，并附分页读取指引。
- 日志 `logs/dsh-wsl.log` 异步追加、2MB 轮转一份 `.1`。

### 4.4 写操作的三条安全线

1. HTTP POST 必须带 `X-DSH-WSL: 1` 自定义头（挡任意网页顺手 POST 本地端口）。
2. 请求体 > 200000 字节直接 **413** 并断开（客户端问题，不报 500）。
3. 任何覆盖写先留 `.bak-<时间戳>`（`.wslconfig`、`wsl.conf`、`file_bridge write`）。

### 4.5 韧性挂载与降级

- 宿主 API 变了（`ctx.inject` / `scope.effect` 缺失）→ 记 `console.warn`，少注册工具，
  **绝不抛**（否则宿主判 required plugin failed，整应用卡启动）。
- 暖会话失败 → 回落冷启动，输出标 `warmFallback`。
- 发行版解析失败 → 兜底常量，不抛。
- 镜像不确定 → 原样放行并标 `mapped:false`（绝不猜）。

---

## 五、九工具 → 模块映射

| 工具 | 入口 | 主用模块 | 备注 |
|---|---|---|---|
| `wsl_status` | `core.toolStatus` | `wsl.js` `distro.js` | 15s 状态缓存，`refresh` 强制刷新 |
| `wsl_sh` | `core.toolSh` | `wsl.js` `session.js` `jobs.js` `mirror.js` | 默认 warm + mirror；带 `stdin`/超大脚本/后台走冷启动 |
| `wsl_job` | `core.toolJob` | `jobs.js` | list/status/tail/kill |
| `win_exec` | `core.toolWin` | `win.js` | PowerShell 自动 base64；`-OutputFormat Text` 防 CLIXML |
| `path_convert` | `core.toolPath` | `paths.js` | 相对路径标 `relative` 不猜 |
| `file_bridge` | `core.toolBridge` | `bridge.js` `paths.js` | 写前备份、sha256 校验 |
| `wsl_doctor` | `core.toolDoctor` | `wsl.js` | 13 项检查；`fix:true` 注册 WSLInterop 后回读 |
| `wsl_config` | `core.toolConfig` | `wsl.js` `core.js` | 只改指定键、其它保留、自动备份 |
| `wsl_mirror` | `core.toolMirror` | `mirror.js` `session.js` | translate/map/status/warm/close/bench |

---

## 六、扩展规范（新增工具 / 模块的检查清单）

**新增一个工具**（顺序固定）：

1. 逻辑写进 `lib/*.js`（纯函数优先；有副作用时返回 `{ok, code, ...}` 契约对象）。
2. 在 `lib/core.js` 实现 `toolXxx(args)`，用 `guarded('wsl_xxx', fn)` 包一层。
3. 在 `toolDefinitions` 里加 schema：`name`、`description`（含什么时候用/不用）、
   `parameters`（`additionalProperties:false`）、`output: TEXT_OUTPUT`、`execute`。
4. 在 `verify.mjs` 加至少一条「结果判据」测试（验值，不验没报错）。
5. 在 README「九个工具」表与映射表同步一行；更新本文件 §五。
6. 跑 `node verify.mjs --quick` 与全量；`lib/*.js` 不进热更 → 想生效要重启宿主，
   或先用 `node bin/cli.mjs` 验证同一套代码。

**新增一个能力模块**：

- 只依赖 `node:*` 内建与 `lib/proc.js`/`lib/paths.js`（零 npm 依赖是硬约束）。
- 导出风格统一：具名 `export function`，不搞默认导出。
- 失败语义：要么 `throw` 让上层回落（如 `runInSession`），要么返回结果对象（如 `runProcess`），
  同一模块内保持一致并写进头注释。

**命名与目录**：

```
dsh-wsl-plugin/
  index.js  install.mjs  verify.mjs  package.json  cordis.patch.yml
  bin/cli.mjs
  lib/          能力模块（纯 ESM）
  docs/         设计文档（本文件）
  _work/        临时验证脚本（git 删除/忽略，不入库）
  state/ logs/  运行时产物（.gitignore）
```

---

### 4.6 v1.1 修复（已落地，实测 119/119）

1. **loginShell 真传到常驻会话**：原来 warm 会话永远 source profile，loginShell:false 只影响冷启动路径。
   现在 bootstrap 读 DSH_WSL_LOGIN 开关；会话 key 含 login/plain 两态，互不复用。
2. **warmIdleMs 生效**：配置项原来定义了但从未被任何代码读取（会话永远固定 10 分钟）。
   现在 	oolSh → unWsl → unInSession({idleMs}) → WarmSession.idleMs 整条链贯通，warmUp 也接受 idleMs。
3. **插件配置回写不固化环境变量**：	oolConfig target=plugin action=write 原来以 eadConfig()
   （已合并 DSH_WSL_DISTRO / DSH_WSL_TIMEOUT_MS）为底回写，会把临时覆盖落盘成永久值。
   现在新增 eadDiskConfig() / writeDiskConfig()：只读磁盘原始 JSON、写前备份、临时文件+rename 原子替换、清缓存。

## 七、测试与验收框架

`verify.mjs` 分组（`--quick` 跳过需真跑/落盘项）：

| 组 | 覆盖 |
|---|---|
| A 路径转换 | 20 项（含 `\\?\`、`wsl$`、相对路径、引号转义） |
| B 输出解码 | UTF-16LE/BE/UTF-8/无 BOM |
| C Windows 侧执行 | PowerShell 编码、中文往返、退出码、stderr |
| D WSL 侧执行 | 真跑、退出码透传、cwd、超时杀进程树 |
| E 文件桥 | CRLF 逐字节、BOM、sha256、write undefined 拒绝 |
| F 后台任务与配置 | job 生命周期、`.wslconfig` 写后原样还原 |
| G 诊断与工具壳 | doctor、工具 schema/输出壳、退出码语义 |
| H 发行版/请求体/日志 | 解析链、413 上限、异步日志 |
| I 映射与常驻会话 | 镜像纯函数、warm 提速、失败回落 |

**判据原则**（写进 verify.mjs 头注释）：每条验「结果」不验「没报错」——
退出码真透传、中文逐字符相等、CRLF 真 0x0D0A、超时真杀进程、配置写后能原样还原。

**验收口径**：改动后至少 `node verify.mjs --quick` 全绿（当前 43/43），完整项能跑就全量
（114 项）。这是「机械可复现」的底线。

---

## 八、演进路线（可做项，按优先级）

### P1 · 观测与可靠性（不改行为，纯增强）

1. **结构化错误分类**：把 `spawnError / timeout / distro-missing / wsl-unavailable` 归一
   成 `errorKind` 字段，方便上层 agent 判断该重试还是该换路。
2. **状态/会话的生命周期可见性**：`wsl_mirror status` 已有会话信息，补充「最近一次 warm
   回落原因的时间戳」，排查「为什么变慢」不用翻日志。
3. **日志轮转异步化**：当前轮转 `statSync/renameSync` 每 200 次跑一次，可挪到写回调后的
   微任务，彻底消除偶发同步 IO。

### P2 · 性能

4. **warm 会话并发**：现在单会话串行化（一条没回来不派下一条）；可做「按需扩容到 N 个
   会话」的池化，给并行短命令提速（需先处理协议标记的唯一性）。
5. **输出落盘按需**：超限才写盘（现已如此），可加按天分目录 + 30 天清理。
6. **status 缓存跨进程**：重启宿主后首次 status 仍要 ~秒级，可把快照落 state 文件带时间戳。

### P3 · 能力扩展

7. **`wsl_mirror` 命令表补齐**：常见 Windows/POSIX 等价（`find`↔`where`、`taskkill`↔`kill` 等），
   仍保持「不确定一律原样放行」。
8. **`file_bridge` 增量同步**：目录级 `sync`（mtime+size 比对），跨 9p 搬大量小文件时有用。
9. **doctor 增项**：镜像网络模式探测、9p 读写基准、distro 版本兼容性提示。

### 不做（明确排除）

- 自动 `--import/--export/--compact`、自动提权、自动在 WSL 装包 —— 都属于「静默改环境」，
  交给显式命令。

---

## 九、风险与已知边界

| 风险/边界 | 现状处置 |
|---|---|
| `/mnt/c` 是 9p：无 inotify、`du` 的 st_blocks 假值、小文件慢 | doctor 报告文件系统类型；README 注明用 `--apparent-size` |
| `/mnt/c` 上 `chmod +x` 不可靠 | 脚本放 WSL 原生盘；`file_bridge` 只在 WSL 原生盘 chmod |
| `warm` 会话超时杀整只 | 下一次调用自动重建会话；输出标 `warmFallback` |
| 超大脚本（>20KB）与带 `stdin` 调用走冷启动 | 有意：避免 stdin 单行过长与协议占用 |
| 宿主升级后 API 改名 | `resilientMount` 降级挂载，不卡启动 |
| `lib/*.js` 不随 dsh-hmr 热更 | 改后重启宿主或走 CLI/verify 验证同一套代码 |
| 无 `wsl.exe` 的机器 | `wsl_status` 明确报「没装」并给安装命令；`WSL_EXE=null` 时所有 WSL 工具返回构造失败而不是崩溃 |

---

## 十、变更管理

- 仓库：`https://github.com/xyxcdg/dsh-wsl`（`main` 分支）。
- 每次改动：更新本文件相关章节 → 跑 `verify.mjs --quick` → commit 说明「改了什么/为什么/
  验收数字」→ push 后用 `git ls-remote origin HEAD` 与 `git rev-parse HEAD` 比对（须相等）。
- 回滚：`git revert <commit>`；运行时产物（state/logs）不入库，天然可弃。
