# @local/dsh-wsl — Windows ↔ WSL 双向桥

让 agent 在 Windows 与 WSL 之间无缝干活：**进 WSL 执行**、**回 Windows 执行**、**路径互转**、
**跨端搬文件（自动处理 CRLF/BOM/+x）**、**环境体检与断裂面自愈**、**改 WSL 配置**。

宿主是 Windows（DSH 桌面端 / Electron），而 agent 的 shell 常常已经在 WSL 里 —— 这个插件把
两个方向都补齐，并且把「两边看起来一样、实际不一样」的地方（编码、行尾、退出码、路径、9p）
全部显式处理掉。

> **当前版本 1.1.0**（LPCF 第四轮增量：新增只读离线配置审计工具 `wsl_config_audit` / CLI `config-audit`：纯 JS 检查 `.wslconfig` 与 `wsl.conf` 的 BOM、行尾、语法、重复键、取值与已知坑，不启动 WSL、不写文件）。

> **设计框架 / 模块职责 / 扩展规范 / 演进路线**：见 [docs/FRAMEWORK.md](docs/FRAMEWORK.md)。

---

## 需求（Requirements）

### 宿主侧（Windows）
- **Windows 10 1809+ / Windows 11**，`wsl.exe` 可用。没装 WSL 的机器，`wsl_status` 会明确报「没装」并给出安装命令。
- **WSL2**（非 WSL1）—— 插件按 WSL2 的 `/mnt/…` 9p 挂载与 `wsl -d X -e bash -lc` 语义设计。
- **一个已安装的 Linux 发行版**，实测 Ubuntu 24.04。发行版名**不写死**：`distro` 参数/配置 → `DSH_WSL_DISTRO` / `WSL_DISTRO` → `wsl -l -q` 自动探测（60 秒缓存）→ 兜底常量（见 `lib/distro.js`），换台机器不用改代码。
- **DSH（DeepSeek Harness）**：本插件是 DSH 的一个 bundle，装在 `desktop` 或 `headless`（QQ 机器人那套）profile 里，装法见「三、装 / 卸」。
- **Node.js**：只用于**安装与离线自测**（`node install.mjs` / `node bin/cli.mjs` / `node verify.mjs`）；插件本体跑在 DSH 宿主进程内，不需要另外常驻一个 Node。

### WSL 侧（Linux）
- **只要能跑 `bash` 就行 —— 不需要在 WSL 里装 Node 或 DSH。** 插件做的事是「把命令送进 WSL 执行并取回结果」（`wsl -d X -e bash -lc '<cmd>'`），不代表要在 Linux 里再跑一套 agent。
- 干活用到什么就装什么（`git` / `python3` / 编译器 / 抓包工具……）—— 那些是**干活的依赖**，不是**插件的依赖**。

### 可选（性能与稳定性建议，非硬性）
- **给 WSL 分足内存**：`.wslconfig` 里宿主 16GB 时建议 `memory=6GB` + `swap=2GB`（2GB 时编译/装包必 OOM）。用 `wsl_config` 改，见「九、本机推荐配置」。
- **`/etc/wsl.conf` 设 `[interop] enabled=true`**：避免 interop 莫名失效（`binfmt_misc/WSLInterop` 消失、`cmd.exe` 报 `Exec format error`），见「八、已知边界」「九」。

> **需求是否满足，一条命令验证**：`node bin/cli.mjs status` 打出 WSL 快照、`node bin/cli.mjs sh "uname -a && whoami"` 有输出 = 需求齐了、插件可用。任一项失败，先跑 `node bin/cli.mjs doctor` 看断在哪一环。

### v1.1 修复（已实测）

- **loginShell 真传到常驻会话**：warm 会话原来永远 source profile，loginShell:false 只影响冷启动；现在 bootstrap 读 DSH_WSL_LOGIN，会话 key 含 login/plain 两态互不复用。
- **warmIdleMs 生效**：配置项原来定义了没人读（会话固定 10 分钟空闲关）；现在 	oolSh → runWsl → runInSession(idleMs) → WarmSession 整条链贯通。
- **配置回写不固化环境变量**：	oolConfig plugin write 改为以磁盘原始 JSON 为底（eadDiskConfig/writeDiskConfig），写前备份、原子替换，DSH_WSL_DISTRO 之类临时覆盖不再被写进 state/config.json。

---

## 一、九个工具

| 工具 | 干什么 | 什么时候用 |
|---|---|---|
| `wsl_status` | 环境快照：wsl.exe/版本/发行版/内核/内存/swap/根分区/vhdx 实占/.wslconfig，并自动点出已知坑 | 动手前先看「能不能干、坑在哪」 |
| `wsl_sh` | 在 WSL 执行 `command` 或 `script`（base64 传入，零转义），支持 `cwd`（Windows 路径自动转 `/mnt/…`）、`user`、`env`、`stdin`、超时杀进程树；`background:true` 转后台任务（返回 jobId）；输出过长时 `maxChars`+`tail` 只回切片、全量落盘并给分页读取指引 | 跑 Linux 命令、apt、python、git、长任务 |
| `wsl_job` | 管理 `wsl_sh` 的后台任务：`action=list`（默认）/`status`/`tail`/`kill`，`jobId` 指定目标，`maxChars`+`tail` 控制回显 | 查后台进度、看输出尾部、终止长任务 |
| `win_exec` | 回 Windows 执行：`script`（PowerShell，自动 base64）/ `command`（cmd）/ `file`+`args`（直接 spawn） | 调 Windows 程序、schtasks、注册表、GUI |
| `path_convert` | 双向路径转换 + 存在性。支持 `C:\x`、`C:/x`、`\\?\C:\x`、`/mnt/c/x`、`/home/x`、`\\wsl$\D\x`、`\\wsl.localhost\D\x`、相对路径（不猜，标 `relative`） | 给 WSL 命令准备绝对路径 / 把 WSL 报错里的路径翻回 Windows |
| `file_bridge` | `inspect`（大小/行尾/BOM/二进制/+x）、`read`、`write`（`eol=lf\|crlf`、`bom`、`executable`）、`copy`（两端 sha256）、`hash`、`ls` | 跨端搬文件、修 CRLF 脚本、写 .sh 并 chmod +x |
| `wsl_doctor` | 13 项断裂面诊断 + `fix:true` 自愈（注册 WSLInterop，修完重新探测回读） | 命令找不到 / 乱码 / 没权限 / 连不上 / 慢 |
| `wsl_config` | 读写 `.wslconfig`（只改指定键、其它保留、自动备份）、读写 `/etc/wsl.conf`、`wsl --shutdown` | 调内存/swap/网络/挂载、修 interop 持久化 |
| `wsl_mirror` | **映射（一面双向镜子）**：`action=translate`（默认）把一条命令/路径两侧对照（`dir`↔`ls -la`、`type`↔`cat`、`C:\x`↔`/mnt/c/x`…，纯函数零开销）；`map` 增删命令镜像表；`status`/`warm`/`close` 管理常驻暖会话；`bench` 实测冷启动 vs 常驻毫秒差 | 让同一件事在 Windows/WSL 看到同样结果，并给 WSL 命令提速 |

---

## 二、这一版专门解决的真问题（都是本机实测出来的）

1. **`wsl.exe` 输出是 UTF-16LE** —— 按 utf8 读得到 NUL 交错乱码（不报错，静默乱码）。
   `lib/proc.js` 的 `decodeOutput` 按 BOM + 零字节比例判定。
2. **`wsl` 不加 `-e` 时 `$?`/`$VAR` 会被外层 shell 吃掉** —— 退出码恒 0，看起来"成功"。
   本插件固定 `wsl -d X -e bash -lc '<cmd>'`，退出码真透传（实测 `exit 7` → 7）。
3. **Windows 命令行里的引号转义是灾难** —— 脚本一律 base64 传进 WSL，PowerShell 一律
   `-EncodedCommand`。中文、`"`、`` ` ``、`$`、换行全都零转义（实测通过）。
4. **PowerShell 的 stderr 会变成 CLIXML**（`#< CLIXML … <Objs …>`）—— 加 `-OutputFormat Text`。
5. **CRLF 的 `.sh` 不是"报 bad interpreter"那么简单** —— 实测报的是
   `cannot execute: required file not found`（因为 `#!/bin/bash\r` 找不到解释器），
   比 bad interpreter 更隐蔽。`file_bridge` 的 `eol:lf` 直接修掉。
6. **`write` 传 `undefined` 会把文件清空且看起来成功** —— 已改成硬拒绝（要清空必须显式传 `""`）。
7. **WSL `interop` 会莫名失效**（`/proc/sys/fs/binfmt_misc/WSLInterop` 不见，
   `cmd.exe` 报 `Exec format error`）—— `wsl_doctor fix:true` 临时注册 + 实测 `cmd.exe` 回读；
   `wsl_config target=wslconf` 写 `[interop] enabled=true` 做持久化。
8. **同步 `spawn` 会冻住 GUI**（历史事故：3 次 `execSync(powershell)` ≈ 10 秒主线程阻塞）
   —— 全部异步 `spawn`，且必挂 `'error'` 监听（否则 ENOENT 变 uncaughtException → 宿主退出）。
9. **`/mnt/c` 是 9p**：没有 inotify、`du` 的 st_blocks 是假值（要用 `--apparent-size`）、
   大量小文件慢。`wsl_doctor` 会把文件系统类型和性能建议一起报出来。
10. **发行版名不能写死** —— 旧版把 `Ubuntu-24.04` 硬编码在五处，换台机器就整盘失效。
    现在统一走 `lib/distro.js`：`DSH_WSL_DISTRO`/`WSL_DISTRO` 环境变量 → `wsl -l -q` 自动探测
    （60 秒缓存）→ 兜底常量；任何一步失败都不抛，只降级。
11. **退出码带语义**：`toolSh`/`toolWin`/`wsl_job` 的头部把 `-1/-2/-9/96/126/127/130/137`
    翻成人话（如 `96 → 工作目录不存在或无法进入`），`exit 0` 不加噪声。看日志/回显不用再背码表。
12. **超大请求体是客户端问题，不是服务端错误** —— HTTP 路由的 `readBody` 超过 200000 字节直接
    回 **413**（而非 500），并主动断开，避免一个坏请求把面板拖住。
13. **日志写 9p 不能同步阻塞** —— `log()` 改成 `fs.appendFile` fire-and-forget（`O_APPEND`
    单次写原子），密集调用不再卡事件循环。

### 映射加速（`wsl_mirror`）

「映射」= 一面双向镜子：Windows 与 WSL 同时照见同一件事。两层：

- **命令/路径镜像**（纯函数、零开销、瞬时）：`wsl_mirror action=translate` 只翻首词已知等价项
  （`dir`→`ls -la`、`type`→`cat`、`copy`→`cp`…），路径 `C:\x`↔`/mnt/c/x`。不确定的一律原样放行
  并标 `mapped:false`，绝不猜。
- **常驻暖会话**（真正的提速层）：`wsl_sh` / `wsl_mirror status` 默认走一只长期活着的 `bash`
  （`lib/session.js` 的 WarmSession），只冷启动一次，之后每条命令压到 ~7-15ms。**bench 实测
  冷启动 328ms → 常驻 7ms，约 46.9×，每条省约 321ms**。失败静默回落冷启动并在输出标
  `映射·冷启动回落` + `warmFallback` 原因，绝不把失败当成功。

常驻会话的三条硬约束：退出码真透传；stdout / stderr **分离**（stderr 走独立 base64 标记行回传，
不并进 stdout）；异步不冻 GUI，超时杀整只并回落。带 `stdin` 的调用不走暖会话（协议占用 stdin），
自动回落冷启动。

两个实测坑：① CLI 一次性进程起常驻 `bash` 后，子进程句柄让 Node 事件循环不退出 —— 跑完必须
`closeSessions()` + `process.exit()`；② `warmUp`/`bench` 传空 `distro` 会变成 `wsl.exe -d undefined`
秒退（`code=4294967295`），必须用 `defaultDistroSync()` 兜底。

---

## 三、装 / 卸

```bat
:: 装到 desktop（默认）
node install.mjs
:: desktop + headless（QQ 机器人那套）
node install.mjs --profile all
:: 卸
node install.mjs --profile all --uninstall
```

安装做三件事，缺一不生效：`node_modules/@local/dsh-wsl` junction、profile `dependencies`
加 `link:`、profile `dsh.profile.bundles` 加包名。每一步都回读校验，`package.json` 改动先备份
（`.bak-dshwsl-<时间戳>`）再原子替换（临时文件 + rename）。

> `lib/*.js` **不会**被 dsh-hmr 热重载（只有入口会）。所以改 lib 后：
> 要么重启 DSH，要么用 `bin/cli.mjs` 直接验证同一套代码。

---

## 四、不启动 DSH 也能测（调试主路径）

```bat
node bin/cli.mjs status
node bin/cli.mjs sh "uname -a && whoami"
node bin/cli.mjs sh '{"script":"cd /tmp && ls | head","timeoutMs":20000}'
node bin/cli.mjs script .\x.sh --cwd /root
node bin/cli.mjs win "Get-Date; '中文'"
node bin/cli.mjs path "C:\Users\33848" /root /mnt/c/Windows
node bin/cli.mjs file inspect "C:\Users\33848\.wslconfig"
node bin/cli.mjs doctor --fix
node bin/cli.mjs config wslconfig read
node bin/cli.mjs mirror "dir C:\Users"        :: 命令镜像
node bin/cli.mjs mirror "C:\Users\33848"      :: 路径镜像
node bin/cli.mjs bench "echo hi" 3            :: 冷启动 vs 常驻提速实测
```

全量自测（114 项，真跑 WSL 与 Windows 命令）：

```bat
node verify.mjs          :: 全量，约 20-30 秒
node verify.mjs --quick  :: 只测纯函数与不落盘项
```

覆盖：路径转换 20 项、输出解码 4 项、Windows 侧 10 项、WSL 侧 15 项、文件桥 15 项、
配置读写 6 项（含"写完必须原样还原"）、诊断 8 项、工具定义与输出壳 15 项、
发行版解析 / 退出码语义 / 请求体上限 12 项、映射与常驻会话加速 9 项。
判据都是「结果」不是「没报错」：退出码真透传、中文逐字符往返、CRLF 逐字节看、超时真杀进程。

---

## 五、HTTP 面（面板同源用）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dsh-wsl/api/status` | 同 `wsl_status` 文本 |
| GET | `/dsh-wsl/api/doctor` | 只读诊断 |
| GET | `/dsh-wsl/api/config` | 插件配置 + 目录 |
| POST | `/dsh-wsl/api/doctor` | `{fix:true}` 自愈（需头 `X-DSH-WSL: 1`） |
| POST | `/dsh-wsl/api/shutdown` | `wsl --shutdown`（需头 `X-DSH-WSL: 1`） |

写操作要求自定义头，挡掉「任意网页顺手 POST 到本地端口」。请求体上限 200000 字节，超限回 413。

---

## 六、插件自己的配置

`state/config.json`（每次调用重读磁盘，改完即生效，不用重启）：

```json
{ "distro": "", "timeoutMs": 120000, "loginShell": true, "writeLog": true }
```

环境变量覆盖：`DSH_WSL_DISTRO`、`DSH_WSL_TIMEOUT_MS`。
发行版解析优先级：`distro` 配置/参数 → `DSH_WSL_DISTRO`/`WSL_DISTRO` → `wsl -l -q` 探测到的默认
发行版（缓存 60 秒，`DSH_WSL_DISTRO_CACHE_MS` 可调）→ 兜底常量 `Ubuntu-24.04`。
日志：`logs/dsh-wsl.log`（每次 wsl_sh / win_exec / doctor 一行）。

---

## 七、回滚

| 改了 | 回滚 |
|---|---|
| profile 安装 | `node install.mjs --profile all --uninstall`（或用 `.bak-dshwsl-*` 还原 package.json） |
| `.wslconfig` | `wsl_config` 自动留 `.bak-<时间戳>`；或手工改回 |
| `/etc/wsl.conf` | `wsl_config` 自动留 `/etc/wsl.conf.bak-<时间戳>` |
| `file_bridge write` 覆盖的文件 | 自动留同名 `.bak-<时间戳>` |

---

## 八、已知边界

- 需要 `wsl.exe`（没装 WSL 的机器上 `wsl_status` 会明确报「没装」并给安装命令）。
- `~` 路径依赖发行版用户，Windows 侧无法解析 —— `path_convert` 会如实标 `wsl-tilde` 不猜。
- `win_exec` 以 DSH 宿主的权限运行（通常非提权）；要管理员用专门的 admin 工具链。
- `wsl -d X -e bash` 冷启动有固定开销（本机约 170-330ms/次）；密集小命令**默认已走常驻暖会话**
  压到 ~7-15ms，失败才回落冷启动。超大脚本（>20KB）与带 `stdin` 的调用仍走冷启动。
- `/mnt/c` 上 `chmod +x` 不可靠（除非 `[automount] options=metadata`），脚本请放 WSL 原生盘。
- 有意不提供 `wsl --import/--export/--mount/--compact` 这类生命周期操作：它们会静默改动
  发行版磁盘（删除/覆盖 vhdx），不适合放进一个「随口就能调」的工具面；需要时用 `wsl_sh` 显式跑。

---

## 九、本机推荐配置（已按此落地并实测）

| 文件 | 推荐值 | 为什么 |
|---|---|---|
| `.wslconfig` → `[wsl2] memory` | `6GB`（宿主 16GB 时） | 2GB 时编译/装包必 OOM；6GB 留足页缓存又不动宿主 |
| `.wslconfig` → `[wsl2] swap` | `2GB` | `swap=0` 时内存打满直接 OOM kill，连缓冲都没有 |
| `/etc/wsl.conf` → `[interop] enabled` | `true` + `appendWindowsPath=true` | interop 会莫名失效（`binfmt_misc/WSLInterop` 消失、`cmd.exe` 报 `Exec format error`），持久化后每次重启自动恢复 |

改完要 `wsl --shutdown` 才生效（会终止所有发行版里的进程 —— 本机 WSL 里若跑着 codex app-server，先确认它空闲再重启）。

**2026-11-29 本机实测结果**（改配置 + `wsl --shutdown` + 重进）：

```
内存 5923MB / swap 2048MB          ← memory=6GB swap=2GB 生效
binfmt=WSLInterop present          ← 由 [interop] enabled=true 自动接管（非手工临时注册）
cmd.exe /c echo interop-ok → interop-ok
PATH 里 /mnt/c 条目 40 个           ← appendWindowsPath=true 生效
uptime 0 minutes                   ← 确认是新实例
wsl_doctor → 13/13 全绿
codex app-server 自动重新拉起（新 pid，Windows 侧无感）
```

