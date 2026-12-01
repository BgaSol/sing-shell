# 开发与验证

节点订阅回归位于 `src-tauri/tests/subscriptions.rs`，用本地 HTTP 服务验证添加 / 更换地址的预览与原子提交、来源同步和身份对应、失败 / 取消 / 迟到结果、URL 脱敏，以及 schema 5 到 6 的私有备份迁移。会话单测覆盖参数更新和移除与实际运行输入的区分；前端 `node-model` 和升级校验脚本一起维护。默认测试不获取私人订阅或修改真实 TUN；正式发行仍需五个原生平台与实际包验证。

原生网络验收使用 `scripts/fixtures/network-node.json` 的测试节点，仅在运行时填入回环端口；profile 回归直接将同一份输入反序列化为生产 Node，防止节点格式变更后验收脚本仍发送旧字段。

工具链由 `.node-version`（Node.js）和 `rust-toolchain.toml`（Rust / rustfmt）固定。系统依赖按 [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) 安装，不依赖 SoDeck 目录或开发者的绝对路径。

| 命令 | 内容 |
| --- | --- |
| `npm ci` | 按 npm 锁文件安装 |
| `npm run dev` | Tauri 开发应用，Vite 使用 1421 端口 |
| `npm run check` | TypeScript 类型及 Rust 格式 |
| `npm run scripts:test` | 工程入口一致性检查 |
| `npm run web:build` | 前端生产构建 |
| `npm run test` | Rust 核心生命周期集成测试 |
| `npm run build` | Tauri 生产编译与平台安装包 |
| `node scripts/smoke.mjs` | 构建后启动 release 程序，等待前端、IPC 并验证版本/目标和退出 |

主版本只修改 `src-tauri/tauri.conf.json`；Cargo 使用内部版本 `0.0.0`。提交 `package-lock.json` 和 `src-tauri/Cargo.lock`。

## 回归范围

`scripts/interaction.test.mjs` 覆盖输入优先、区域选区/全选、纯文本复制、菜单快照与异步失效、资源释放和错误反馈；分流行回归验证可复制错误区不启动排序。Rust `desktop/webview.rs` 验证精确应用入口、开发源与正式资源的区分及快捷键放行边界。DOM 模拟不代替原生菜单、IME、触控或系统剪贴板验证。

生产包用 `scripts/smoke.mjs` 在隔离目录检查真实前端就绪、托盘、关闭拦截与退出；交互相关模拟测试不能作为系统菜单、系统剪贴板或实际输入法验收的替代证据。

`src-tauri/tests/lifecycle.rs` 经 SessionService 驱动本仓库编译的真实夹具进程，验证：

- 配置引用、保存恢复、空格及非 ASCII 路径、相对文件路径。
- 已运行时拒绝重复启动及更换配置。
- 无效配置导入不覆盖原选择，启动时重新校验被修改的文件。
- 异常退出识别及后续重新启动。
- 停止和应用销毁后的进程 / 监听端口回收。
- stdout / stderr 采集、长日志拆分、损坏设置保护、同目录实例锁。

实际核心集成测试独立执行。下载并解压官方核心，将绝对路径写入 `SING_SHELL_TEST_CORE` 后运行：

```sh
cargo test --manifest-path src-tauri/Cargo.toml --locked --test real_core -- --ignored
```

测试以混合入口的 SOCKS5 协议转发本机 TCP 往返。受管核心专项还需将原始归档的绝对路径写入 `SING_SHELL_TEST_ARCHIVE`，验证准备不覆盖外部程序、配置兼容和准备后篡改拒绝。不修改系统代理或访问第三方站点；默认测试明确跳过真实核心项，不能当作已验证。

`src-tauri/tests/managed_core.rs` 使用两个不同版本的真实夹具进程、本地固定发行源与归档，覆盖无前端首次自动下载、pending 配置、运行中准备不切换、偏好修订、取消、兼容失败、启动观察、一次回退、启动中断恢复及缓存修复。测试端点只在 test-fixtures 构建中可用，不进入生产客户端；不操作桌面或用户真实代理。

## 持续集成与平台

`.github/workflows/check.yml` 从 `scripts/targets.mjs` 读取五原生目标，执行类型、格式、脚本、Rust 测试、生产构建和 smoke。ARM64 通过 Rust host 检查；Linux smoke 使用独立 D-Bus / Xvfb，设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1`。

依赖更新由 [.github/dependabot.yml](../.github/dependabot.yml) 配置：在默认分支生效后，每月检查根目录 npm、`src-tauri` Cargo 和 GitHub Actions 引用。每类最多保持两个未关闭的常规更新 PR，小版本和补丁更新分组，主版本更新单独审查。更新 PR 运行现有五平台 Check，由维护者审查合并。仓库同时启用 Dependabot 安全告警与安全更新；安全修复 PR 独立于月度常规更新计划和数量限制。Node.js / Rust 工具链版本与受管 sing-box 核心材料继续按现有流程维护。

并行测试目录使用进程 ID、时间戳及进程内原子序号，并以 `create_dir` 拒绝复用已有目录，避免时钟精度不足造成不同测试争用同一实例锁。

原有生命周期回归外，测试覆盖旧设置拒绝与备份初始化、修订冲突、慢校验取消/快照读取、关闭接纳、正式版本选择、坏签名与版本篡改、原站/镜像 404、网络限额和线路重试。smoke 在隔离数据目录中模拟未保存草稿并请求关闭，确认窗口仍保留到统一退出入口，防止窗口先销毁、进程却停留后台；不需要桌面输入。真实升级由不发行的 `upgrade-fixture` 驱动官方 updater；更高版本仅用临时配置生成，正式版本来源仍只有 Tauri 配置。

矩阵存在不等于验收通过。打包工作流通过独立 `verify` 下载原始 Artifact，运行 `scripts/verify-package.mjs`，检查原生实际包、签名、设置保留、原生升级及真实核心。具体范围见[分发](distribution.md)。

## 桌面与恢复回归

托盘投影单元回归区分选择、实际运行、切换目标、停止和清理；节点集成回归覆盖选择持久化、独立修订、幂等、旧修订拒绝、原子写入失败及成功恢复依据不覆盖选择。实际应用 smoke 在存在托盘时构建 2,000 个原生节点菜单项，检查改选勾选、重命名和模式变化后恢复原菜单；只操作隔离 smoke 菜单，不保存节点或发起网络连接。该检查不代表菜单展开中的鼠标、键盘及滚动已人工验证。

Windows 原生 Check 和包验收先核对任务栏通知区域，再用独立原生窗口直接测量 Shell_NotifyIconW 注册与更新能力。接口可用时要求应用托盘创建与菜单验证实际通过；不能仅把保留窗口回退当作托盘通过。Windows ARM64 托管运行器存在 Explorer 已就绪但直接 API 注册和更新均返回 E_FAIL 的限制：仅凭同次实测报告确认这一状态后，分别记录原生 2,000 项菜单验证与前台窗口回退，任务栏图标和交互明确列为未覆盖，不修改应用失败处理。

锁定的托盘库在注册未成功时仍会保留图标句柄，后续通知区域更新才报错，因此只看构造成功不足以证明宿主可用。隔离 smoke 在会话初始化前验证原生菜单并保存证据，宿主接口可用时结束前再次检查；桌面报告同时保留原始错误。没有独立原生失败证据、其他架构或其他错误仍令验收失败。

生产 worker 网络集成额外验证运行 A 时只选 B 不改 PID、转发及待应用状态；选择其他节点后应用连接选项仍重连原运行节点，保留选择并恢复双栈转发。

startup_restore 覆盖无前端的一次恢复、主动停止/来源选择/关闭恢复开关撤销、启动与诊断并行、失败不重试、旧数据保护和字段级持久化、意图保存失败仍停止。instance 单元测试覆盖真实管道/socket 激活和退出拒绝；登录项测试只操作测试注册表或可丢弃文件。

Windows 的 `scripts/windows-installer.test.mjs` 使用 Tauri 下载的 NSIS 编译器实际编译并执行安装 hook 夹具，覆盖旧用户级更新、自定义中文/空格路径、跨范围重复安装拦截、保留数据卸载后的残留路径以及卸载范围校正，只写独立测试注册表。编译器不存在时明确跳过；Check 在 Windows NSIS 打包后执行此回归。系统级实际安装/更新/卸载由 Package 的两种范围验收负责，不能用夹具或构建成功替代。

## 节点、分流与授权网络验收

profile 回归覆盖 schema 5 与旧结构显式备份初始化、独立修订、原子导入、票据重放拒绝和快照凭据保护；单元覆盖协议解析、未知字段、网段规范化和固定规则摘要。设置 `SING_SHELL_TEST_CORE` 后执行 `cargo test --manifest-path src-tauri/Cargo.toml --locked --test profile -- --include-ignored`，以官方 1.14.4 检查全部支持协议配置，再运行两个受控加密出口实测域名、CIDR、集合和默认动作。出口探针只替换传输和入口，不重写生成的路由或 SRS；不改变系统网络。

`import_links` 覆盖 VLESS `encryption=none` 的等价转换、严格单次解码、TLS 别名冲突、传输字段边界、行号与安全错误。profile 集成覆盖预览/提交/选择、存储重开、生成配置保真，以及新预览整体失败、取消、过期、修订冲突和原子写入失败；过期与迟到完成使用确定性状态测试。官方配置检查包含完整 VLESS + TLS + WebSocket 分享链接和显式 SNI 的 gRPC 样例。Windows 手动执行这些集成测试也须加 `--features test-fixtures`，使测试程序包含原生对话框 manifest；`npm run test` 已包含该参数。

工程脚本回归覆盖严格 UTF-8 文件读取、编码字节限额、全局规则排序和前端 IPC 注册完整性。协议检查包含 VMess、WebSocket、gRPC、TLS 和 Reality；配置通过不能代替各远端协议的真实服务器互通。

文件读取/严格 UTF-8 解码失败、预览异常、全部无效和部分有效时的票据/按钮状态，以及恶意名称按文本显示，由 `scripts/profiles.test.mjs` 回归。合法链接预览不启动核心；未提供 SNI 的链接能导入不代表远端握手已验证。

真实 TUN 仅在可丢弃的原生运行器运行 `.github/workflows/network-preflight.yml`。基础探测限制为两个测试 IP；生产 worker 集成使用正式授权通道、独立官方核心验证、生成配置、TCP/UDP IPv4/IPv6 和接口退出观测。实际包复用该链路，需环境 `SING_SHELL_NETWORK_PREFLIGHT=1`，并已由系统提权；不会在维护者日常桌面运行。

macOS 网络 CI 使用独立 root 入口验证同一生产 worker；它不能代表普通用户的系统管理员授权弹窗已验证。完整安装包可通过 `SING_SHELL_NETWORK_PREFLIGHT=1 "/Applications/Sing Shell.app/Contents/MacOS/sing-shell" --smoke-test --network-authorization` 验证系统弹窗、双方身份与握手及 worker 退出，不传节点、不启动核心，不能以 root 运行该探针。系统允许仍由用户完成。

实机使用 `SING_SHELL_MACOS_AUTHORIZATION=1` 的网络集成模式，经普通安装应用的系统授权启动 worker，验证真实 TUN、加密 IPv4/IPv6 TCP/UDP、同一控制进程内断开与重连复用，再显式 shutdown 验证 helper/授权启动器退出；不在用户机器注入核心或控制端崩溃。该变量只选择验收范围，不改变生产授权路径。崩溃清理由五个可丢弃原生运行器验证。

macOS 网络集成额外检查有效系统解析器，通过系统 getaddrinfo 查询域名，并比较连接前后的网络服务 DNS 偏好；断开及可丢弃运行器的 worker 强杀后均检查临时解析器消失。该域名查询需访问当前配置的外部 DoH 上游，报告与直接 IP 转发分别记录；它不是生产每次连接的外网探测。纯逻辑回归覆盖局部／半区路由、Linux 策略表、独立 scoped DNS、迟到启动取消以及清理失败重试，普通单元测试不提权或修改宿主网络。

授权协议 8 回归覆盖延迟就绪、错误身份不发送确认、取消、超时、超限、错误 nonce、旧协议、机器级锁取得后的启动应答、初次清理门禁、空闲占用和关闭超时原所有者保留。网络 fixture 的 disconnect/reconnect/shutdown 分开，不以 fixture 返回后的析构证明正常断开；默认 1.14.4 场景同时通过签名材料准备并采用 1.14.5，再用原会话连接。其他基线可明确提供 SING_SHELL_NEXT_CORE_VERSION / SING_SHELL_NEXT_CORE_MATERIAL，未提供支持的第二版本时在报告记录跳过。macOS 原生回归覆盖运行映像被替换后的拒绝、套接字身份和含引号、命令替换及换行路径的授权参数传递，不实际提权。旧服务迁移回归使用用户 EX_CONFIG 样本，未知格式、其他归属、有 PID 或活动数不为零的作业不得停用。隧道回归覆盖关闭超时保留同一线程、重试回收及只读状态；纯节点恢复不依赖原始配置路径。

原生 smoke 分别断言收起与真正退出，读取登录项适配测试 IO。实际包额外用官方 sing-box 执行启动恢复、收起后的 SOCKS5 回环、第二实例唤回同一窗口、PID 保留和真正退出后的端口释放。Linux Xvfb 配合 Openbox 验证实际最小化。合成登录参数不代表真实注销/登录；物理托盘展示、macOS 系统允许提示和实际登录会话未执行时记录为跳过。

## 0.6 界面与规则回归

`node scripts/ui-fixture.mjs` 在 127.0.0.1:1422 启动独立浏览器夹具，明确标示测试数据，复用真实前端页面但替换 IPC；不被应用导入或打入生产。用真实浏览器验证模态滚动、焦点、Esc、输入保留、单页设置、原始配置兼容、导入预览和活动详情。它不能证明真实代理或 TUN。

顶部与设置布局回归使用 `/__settings-layout`，复用真实页面检查 960×720、620×560、760px 断点两侧、高窗口、放大文字、兼容配置和 macOS 标题栏留白模拟；自动断言全局 IPv4、静态品牌、统一 SVG viewBox 与可见图形、窗口按钮数量、退出可达、版本来源、保存反馈不推动主行、返回 TUN 以及主体随顶部增高且无横向溢出。macOS CSS 模拟不代替原生窗口验收。`connection-settings.test.mjs` 覆盖保存等待、失败、结果未知和刷新失败，`config-compatibility.test.mjs` 覆盖原生操作等待、重试、取消和折叠保留；`interface_workflows.rs` 验证导入原子撤销旧恢复意图及旧修订拒绝。

`window.test.mjs` 直接调用生产图标和窗口初始化入口，覆盖静态重复挂载、浏览器平台布局、真实最大化/还原投影、按钮节点稳定、迟到查询丢弃和原生读取失败。11 项顶部浏览器用例进一步检查所有图形与描边在 viewBox 内、对称图形中心、窗口/弹窗按钮居中、同时展示断开与重新连接、长反馈、窄窗口放大文字和三种 macOS 布局。macOS 隔离 smoke 在主线程读取三个原生按钮的 AppKit 坐标，断言中心距顶部 24±1 逻辑像素且整组位于 82px 预留区内，坐标同时进入实际包桌面证据；不在普通运行中测量或移动按钮。

节点布局回归打开同一服务的 `/__node-layout`，通过真实页面 iframe 自动检查默认／高窗口、空列表、搜索无结果、长列表分页、大量长名称来源、错误与模式提示、760px 断点、620×560 和放大字体。断言来源分隔线覆盖剩余高度、主内容区统一滚动、末项可达、无横向溢出以及切页隐藏；每项结果在页面显示。`?nodesScenario=empty`、`long-list`、`many-sources`、`notices` 可单独复现对应状态；不包含真实订阅请求或网络连接。

活动模型由 `scripts/activity-model.test.mjs` 验证单请求与合并刷新、筛选/全局游标、换会话、离页/隐藏/切换日志的迟到结果、失败保留与恢复，以及未知出口分组和全局统计边界。活动夹具 `?activityScenario=mixed` 自动建立演示会话，另支持 `proxy`、`direct`、`unknown`、`reused-id`、`long`、`pages`、`sparse`、`live`、`initial`、`stale`、`overflow`、`unavailable`、`delay`、`error` 和 `recover`；查询实际执行状态/搜索/limit/next。`sparse` 首 100 条全为代理，下一页有直连；`live` 通过夹具的 advance 动作加入连接、补全出口并结束一项，reconnect 动作更换真实会话标识。检查 960×720、620×560、放大字体和强制颜色；轮询必须保留同一详情节点、展开、焦点及主滚动位置。

分流模型回归使用可控 Promise，验证保存冻结、失败保留草稿、修订及迟到表单保护、单条合入不覆盖其他规则、全局排序和一次移除撤销。routing-row.test.mjs 直接驱动真实页面编排与共享行，覆盖默认行固有限制、独立单选组和错误、0/1/100 条容量、来源详情只读，以及默认行作为相邻 DOM 时的拖动取消和键盘末尾锚点；失败目标已消失时错误仍在页内可见。浏览器夹具 `?routingScenario=slow-save`、`slow-validation`、`save-failure`、`conflict` 分别注入慢保存、慢校验、写入失败和修订冲突，`empty`、`readonly`、`same-name`、`long-list` 提供零策略、原始配置、默认同名/同 ID 与 100 条策略场景；只模拟这些交互结果，域名／IP 完整校验继续由 Rust 测试负责。

`src-tauri/tests/rules.rs` 覆盖独立修订、来源增删与偏好合并、固定输入指纹、缓存引用与回收；提供官方核心时额外加载全部包内 SRS 并拒绝坏格式。profile 官方集成验证多域名/IP 显式 OR、用户顺序、真实受控加密出口和鉴权活动 API，不改系统网络。

五平台 network-integration 另外验证同一授权 worker 的候选替换、坏候选不停止旧 PID、核心活动采集和替换后双栈 TCP/UDP；不在维护者日常机器运行。安装包验证从 0.5.4 原生升级，确认旧设置原字节保留并阻止隐式恢复，再验证同代高版本候选升级。

## Fake-IP 真实核心回归

SING_SHELL_TEST_CORE 指向官方 1.14.4 后，执行 cargo test --manifest-path src-tauri/Cargo.toml --features test-fixtures --locked --test fakeip -- --ignored。测试复用生产 DNS/路由编译，使用回环 DNS、IPv6 节点入口、合成测试证书及受控 IPv4 TLS / IPv6 握手失败出口；检查候选 check 不锁库、跨核心重连旧映射和真实 IP 规则。证书与私钥只用于受控测试，不是发行签名材料。

Native TUN Preflight 的 scripts/fakeip-check.mjs 在五原生运行器显式运行此测试，报告独立于基础 TCP/UDP 预检；实际包验收也运行同源测试。受控 TUN 另外核对系统解析得到 Fake-IP、候选替换后的映射和 IPv4 兼容实际状态及 IPv6 拒绝。未覆盖的真实节点、独立 DoH/ECH、物理切网和缓存池回绕长跑需按发行记录写明。

真实网络夹具地址已移到 198.51.100.* / 203.0.113.*，避免与 198.18.0.0/15 Fake-IP 池冲突。

## TUN 绕过回归

纯回归覆盖规则缺省兼容、两处出口切换、精确匹配和保留地址约束、固定结果完整性、DNS 查询响应、双栈排除与剩余路由覆盖、准备任务异常后的资源回收。离线 check 与正式编译分别验证；默认测试不解析真实域名或修改网络。

随机令牌回归直接使用生产生成器登记准备/正式目录，再验证中断恢复与清理；48 位握手和仅清理兼容的 64 位目录记录分别约束，缓存用户摘要保持独立。CIDR 回归覆盖保存重开与指纹、字段错误和失败原字节保留、映射 IPv6、排除计数与排序、TUN 主机地址、Fake-IP 宽/窄规则以及原生路由输出。路由聚合还验证跨族、缺口、非法相关记录和 Linux 跨表，不能以覆盖合并掩盖排除失败。

scripts/bypass-preflight.mjs 在可丢弃五原生运行器保留旧 TUN 的错误 hosts 回答，再启动无 TUN 官方核心验证独立解析入口；Linux 使用物理接口 DNS。提供 SING_SHELL_TEST_CORE 后，显式运行 lib 的 official_bypass_resolver_freezes_results_and_releases_process 测试，通过生产 resolver 路径检查双栈固定结果及进程/目录释放，无 TUN。

生产 network-integration 与实际包验收同时验证精确域名和 IPv4/IPv6 排除、系统真实 DNS、原生有效路由、剩余双栈加密转发、失败候选保留旧 PID/固定 DNS/排除，以及停止和异常清理。Windows 验收夹具直接调用 GetBestRoute2 及接口别名 API，避免 PowerShell/CIM 查询在 ARM64 托管环境阻塞；只读探针不进入正式包。真实 RustDesk 两端 P2P、动态对端发现和第三方 DoH 不属于这些自动化结论，需单独实机验收。

## 离线受保护核心安装回归

设置 SING_SHELL_TEST_CORE 和 CORE_VERSION 后显式运行 cargo test --manifest-path src-tauri/Cargo.toml --features test-fixtures --locked --lib first_install_is_offline -- --ignored，验证完整本地分块安装、来源复核、损坏拒绝及中断清理；不改变系统网络。核心材料测试另确认已批准版本的获取和 recheck 不发出 HTTP 请求。默认 Rust 测试仍明确跳过需要官方程序的项。

原生网络与实际包验收从空受保护版本目录开始，通过认证通道上传已验签程序；实际包分别验证 1.14.4 与 1.14.5。清空版本目录只允许可丢弃 GitHub Actions 运行器，不用于维护者电脑。原始配置旧格式与核心恢复升级基线继续验证 1.14.4。

连接保存回归另覆盖 ConnectionEdit/Runtime 双向互斥、状态读取不落地规则文件、当前节点新参数和另选目标分离、仅来源提交标识变化不触发待采用。`connection-actions.test.mjs` 检查本窗口等待保存期间的重复点击、取消后迟到完成、回执后重读失败和停止优先；`app-state.test.mjs` 保证失败全量读不能由旧缓存轮询解锁。网络集成通过生产 SessionService 重连采用当前节点更新参数，同时保留另选目标，另验无变化重连重新准备绕过地址。
