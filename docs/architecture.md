# 架构

技术栈为 Tauri 2 / Rust、TypeScript 原生 DOM / Vite，不增加数据库、UI 框架、通用任务平台或后台服务。桌面交互使用 prevent-default 控制浏览器快捷键、官方 clipboard-manager 写入用户主动复制的纯文本；输入编辑仍由 WebView 负责。sing-box 是独立子进程，负责协议、配置语义、DNS、路由与转发。

## 所有权与业务链路

- `main.rs` 装配启动、IPC 注册与窗口事件；commands.rs 负责薄命令适配和原生文件框，命令调用用例，不直接编排下载。
- `profile/catalog.rs` 负责明确来源归属、节点对应和来源内同步；`profile/service.rs` 管理共用预览票据与手动节点事务；`profile/subscriptions.rs` 负责一个在途获取、刷新、更换地址和取消。`profile/import.rs` 及 Clash / 链接适配只提取闭合节点参数，订阅规则不参与配置编译。`profile/routing.rs` 是有序闭合策略模型；`profile/config.rs` 将固定输入编译为 sing-box 配置，不自行匹配流量。
- SettingsStore 串行原子写入，节点、分流、核心与下载偏好分别校对修订。分流保存时原子合并来源增删及更新偏好，内容版本不写入用户规则表。
- RuleService 复用 Application 已有后台唤醒循环，一次处理一个固定来源，读取网络偏好快照，下载、核心校验后原子发布不可变版本索引。运行、候选、恢复、包内引用保留，固定目录回收无引用内容。
- SessionService 接纳 `connect(nodeId)`、保存规则后应用、停止和一次恢复，冻结节点参数、有序规则、具体来源及核心版本。托盘、页面和退出使用相同的实际运行事实。
- SessionService 同时接纳只选择节点，统一派生改选、连接、停止能力。选择、连接目标、实际运行和成功恢复依据分开；显式连接保存选择，应用设置针对实际节点，成功确认不反写用户选择。`desktop/tray.rs` 只负责公开状态投影、原生菜单及明确事件，`desktop.rs` 保留窗口、导航和宿主故障回退。
- worker 独占受保护核心、TUN、临时 DNS、候选替换和清理。preparation.rs 冻结输入与本次绕过解析结果，resolver.rs 独占短期 DNS 实例和候选目录。准备在独立可取消任务执行，命令循环保持可响应；候选完整校验后才停旧。新连接失败最多恢复一次旧实际结果；准备失败不停止旧连接，清理失败阻止新 TUN。
- RuntimeService 管理正式核心与校验；runtime/process.rs 共用 Child、reader 和真实退出处理，runtime/control.rs 共用本机鉴权端点及禁代理、禁重定向 HTTP。平台进程组/Job、两种固定用途的残留记录、系统授权和网络适配留在 platform。
- ActivityCollector 跟随 worker 中的真实核心，探测能力后只读采样本机鉴权接口；连接按运行时 tag 清单归因。原始配置不注入监控，不能用展示故障推断网络已停止。
- CoreService / ManagedCore 保留官方材料、来源、版本采用及回退；UpdateService 只负责应用更新，复用官方 Tauri updater，不覆盖外部核心。

核心采用集中在 `core/adoption.rs`，由 CoreService 决定资格并提交选择；ManagedCore 独占单个准备槽及缓存恢复，package 负责字节校验与文件操作。设置中的 active/previous/trial 表达已提交选择，Prepared 保留未完成采用的来源依据；文件发布和选择提交之间允许重启后继续，不增加跨文件事务日志。设置重置由 SessionService 接纳，在现有门禁内备份并重新恢复本地核心状态。

受控替换固定当前核心，不同时试用待更新核心；首次停止状态启动才可采用新核心并最多回退一次。两类用例均最多两次核心启动，不递归叠加连接回退与核心回退。原始配置继续使用普通 RuntimeService，停止后重新校验启动。

## 授权协议与资源释放

控制线程独占通道和系统授权进程所有者，worker 持有机器级租约。握手协议 8 验证同构建、进程/安装身份和随机 nonce，之后只接收闭合节点/规则/官方版本及有界签名程序分块，不接受任意管理员路径、命令、DNS 解析结果或 URL。macOS 用系统管理员授权启动本次运行的 worker，正常断开保留健康会话，不登记持久网络服务；历史 helper 只按既有安全撤销路径处理。

轻量 Poll 不夹带完整日志或连接。活动、日志按需只读分页；日志使用来源游标和固定读取终点，完整页最多 256 KiB，主缓存、worker 历史和停机尾页共用预算。日志的只读错误不改变网络状态；控制队列、HTTP、字段、页数和编码字节均有界。Stop 取消准备和采集，等待真实子进程及任务结束后释放本次 DNS、核心、TUN 和配置目录；Quit 另结束通道和授权程序/启动器。超时保持 cleanupRequired 和同一所有者供重试。

受保护配置目录使用随机会话 ID，当前目录单独登记以便崩溃后的清理；目录删除仍限定本应用 runtime 范围。进程残留记录绑定 PID、启动身份与实际映像，不能误杀复用 PID。控制端失联触发清理，核心运行中崩溃不自动重连。

random.rs 复用 Rustls/Ring 的安全随机源，统一生成 24 字节、48 位十六进制令牌；握手、控制密钥、会话目录和临时 DNS 键共用这一格式，失败直接返回错误。准备与正式目录的恢复共用目录名校验，接受当前 48 位格式及仅用于清理兼容的旧 64 位格式，不扫描其他目录。认证用户的 64 位缓存身份摘要独立于随机令牌，握手协议与缓存隔离不变。

controller.rs 独占控制线程、通道与关闭意图，以 Absent/Opening/Ready/Closing 区分控制会话；业务 Phase 仍表达网络。状态与本应用网络占用由同一路径发布，排队操作、准备、真实进程、清理和退出未确认均不能提前解除占用。空闲 Ready 可解除本应用占用，worker 持有的保护目录 Lease 则直到最终退出才释放。只读查询不创建控制会话。

entry.rs 在身份握手后取得 Lease，再发送 Owned 或有界 Rejected 启动应答；Busy 不等于本实例的残留。新 Owned 会话先通过 Stop 完成正式/解析残留和目录恢复，再允许 CoreBegin/Start。停止、失败和退出共用 worker 的 release_connection，清理成功后释放实际上下文和日志密钥副本；失败保留原资源供重试。SessionService 明确普通断开与 shutdown，兼容配置导入和返回 TUN 的 use_tun 统一编排上下文转换，退出/更新统一由 lifecycle 调用 shutdown；最终关闭和析构不重新提权。

## 状态与前端

节点连接用例位于 `session/connection.rs`，连接所选、明确切换和重连当前共用一次输入冻结、执行与确认；重连不写选择，采用当前稳定节点的新参数并固定实际核心版本。`session/view.rs` 从短暂克隆的实际输入和运行状态派生能力/差异，锁外只读规则元数据，不在轮询中落地文件。有效比较忽略规则提交标识而保留来源内容摘要，完整 Version 仍用于 worker 独立验证。

Admission 的 ConnectionEdit 只管理分流与 IPv4 写入，与 Runtime/Selection/NodeRemoval 互斥；元数据管理和下载继续独立，Stop 可以接纳。`connection-actions.ts` 只协调本窗口连接等待、重复点击、读取恢复与停止代次，顶部和节点页不分别编排连接；托盘直接使用相同后端用例，写入中拒绝过期操作而不等待前端。ConfigurationReader 在全量读取失败后保持需要重读，轻量会话不能用缓存配置解锁写入。

desktop/webview.rs 独占主窗口创建和浏览器快捷键配置，读取平台合并后的 main 配置并约束顶层导航/新窗口；实例租约取得及 Application/Smoke 管理完成后才创建窗口。interaction.ts 独占应用级选择、全选、上下文菜单、纯文本复制和默认拖放抑制，内容创建处用 data-copyable 声明公开阅读区域。菜单在同一入口串行创建，以代次使旧回调失效，保留单份文本快照和有界原生资源；日志不再单独注册 document-copy，仍独占跟随/暂停。window.ts 只管理自绘窗口按钮，desktop.ts 继续拥有退出预检。

四页为节点、分流、活动、设置，设置为连续单页。main.ts 只装配，settings.ts 组合启动、更新及原始配置兼容模块，shell.ts 只管理顶部连接与全局反馈；connection-settings.ts 管理全局 IPv4 保存。api.ts/ contracts.ts 分开公开 IPC 与类型，app-state.ts 独占配置读取合并。写中触发刷新会强制再读，旧响应不能覆盖写后结果；轻量会话携带修订，变化才读取配置。活动和日志按当前视图与窗口可见性读取。Logs 在 Rust 统一处理 UTF-8、ANSI 和可见文本脱敏，只存有限色名的文字片段；原始 stdout capture 与展示隔离。前端日志读取和 DOM 独立于连接/会话事件，复用主时钟，代次失效丢弃迟到页，暂停不继续拉取。

节点页的 node-model.ts 只派生来源内筛选和显示顺序，node-subscriptions.ts 管理表单、操作回执与取消。节点和来源按钮保持稳定 DOM，任务进度复用既有时钟单独读取，不重建表单。保存成功与后续重读错误分别处理。订阅使用普通权限 reqwest 直访地址，禁用更新镜像和隐式代理选择；SubscriptionFetch 纳入现有退出等待，NodeRemoval 串行接纳断开与删除，Stop / Quit 保持优先。

activity-model.ts 的 ActivityReader 独占连接查询、全局游标与在途读取，按代次丢弃离页、隐藏、切视图及会话变化后的迟到结果；重复刷新只合并一次待读。activity.ts 负责视图编排和会话内 sequence 标识的稳定行，同一查询页按核心出口分组为双轨，未知出口独立保留；不引入第二套后端过滤或全量历史缓存。会话 summary 与本页计数分开。事件保留自己的在途标记和应用级游标，日志继续使用 LogReader；不抽取通用读取基类或修改 worker 协议。

分流使用 profile/change.rs 的有限操作，在 SettingsStore 写锁内构造完整候选并原子保存，与来源偏好一起提交；没有页面整表草稿。模态表单一次提交，开关/出口/顺序自动保存；连接入口等待本前端在途网络设置写入。SessionService 的运行指纹是待应用的唯一依据，后台来源版本更新仍独立于 routingRevision。

排序使用 `reorder(id, beforeId)` 一次定位，行内绕过使用 `bypass(id, enabled)`，复用完整候选校验与修订比较，不接收整表预览。routing-model.ts 的 RoutingEdits 管理确认快照、一个在途写入及未知结果的读取恢复；成功回执与后续刷新分别处理。routing.ts 持有稳定行 DOM 和最近删除回执；routing-reorder.ts 仅处理指针/键盘预览、插入位置、滚动和取消，通过回调提交一次最终位置，不访问 IPC 或复制设置。导航和连接入口取消未提交交互，已提交保存继续等待回执。

routing-row.ts 统一普通规则与默认规则的六列 DOM 和直接控件状态，不持有快照或访问 IPC。routing.ts 负责事件绑定、保存和错误目标；来源详情仍独立管理。默认行与仅包含真实策略的 #policy-list 相邻，共享列表外框但不进入排序命中区、策略 Map 或 IPC 策略数组，后端继续以 defaultExit 编译 route.final。固定禁用状态与页面只读状态共同决定控件可用性，刷新不能解除固有限制。

更新开关分别合并写入，下载网络以已有 network.revision 独立校对，同时递增 preferencesRevision 唤醒配置读取。IPv4 连接选项继续独立 connectionRevision。导入采用单预览槽与 Import 门禁，取消、迟到结果和新弹窗相互隔离，预览携带节点修订。

Modal 管理唯一编辑会话与提交回调，不承载表单 DSL。退出先冻结包含顶部栏在内的状态操作，等待保存，再处理当前编辑；保留 documentId/requestId 预检和 Admission 关闭/等待/释放顺序。收起不丢弃内容，自绘关闭按钮仍触发原生 CloseRequested。

SessionService 的返回 TUN 用例先检查目标资格，再真实停止、清理和校对修订，最后原子保存模式与恢复意图；缺失官方核心时明确要求先准备，不提交半成品。配置导入在 Selection 门禁内核对文件框快照的节点/核心修订，CoreService 只验证路径对应配置，SessionService 完整关闭空闲授权会话后提交配置、兼容事实和撤销旧恢复意图。文件选择 IPC 等待原生回调及实际业务完成，区分取消和提交，不把打开文件框当成导入成功。失败保持有效设置和真实停止结果，不自动重启。

IPv4 保留独立 connectionRevision 和一个在途保存；写入回执确认偏好，统一配置读取更新全局快照。写成功但刷新失败与写失败分别反馈，等待该次失败保存的连接请求中止，退出只等待收尾。实际运行使用 worker 返回的选项和服务端指纹，托盘按后端接纳快照冻结输入，不依赖网页任务队列。

## 持久化与恢复

schema 6 使用 nodesRevision、routingRevision、coreRevision、preferencesRevision 和 connectionRevision。节点与订阅同属一个目录，来源自身 revision 核对在途获取资格，节点改选等无关写入按最新设置合并。公开 DTO 排除私有 URL、NodeSpec、lastConnection、控制密钥。schema 5 只做一次闭合迁移，私有备份后保留所有节点和既有意图；失败不覆盖原件，更旧、未知和损坏结构仍阻止写入/恢复，不做双读双写或通用迁移框架。

最后成功连接保存固定 NodeSpec、有序规则、逐来源版本和核心版本。名称/标签、禁用策略内容、更新频率、随机端口/密钥不影响有效运行指纹。主动停止撤销恢复意图，内部退出清理保留意图；一次恢复不套用最新草稿，材料缺失或平台要求交互授权时等待手动连接。

私有文件同步后原子替换，Windows 限定当前用户或管理员与 SYSTEM，Unix 0700/0600。日志/活动均驻本机有界内存。规则上游身份由授权侧独立验证，核心来源由项目签名材料离线验证，普通用户可写缓存的自报 hash 不是管理员信任依据。

## 平台与发行

沿用现有 Windows Job、Unix 进程组、临时 DNS 与登录项适配。实际启动、授权、双栈、清理和签名包必须由五目标原生运行器验证，ARM64 不用交叉编译替代。工程命令见[开发](development.md)，发行交接见[分发](distribution.md)。

## 连接输入与 DNS 编译

profile/connection.rs 的 ConnectionInput 是冻结业务输入；SessionService 统一构造，恢复先核对目录资格，再使用成功快照。节点更新和移除不改变实际输入，另派生 current / updated / removed；应用设置保留实际节点，已移除节点拒绝重新应用。启动确认在同次设置写入中核对 ID、归属和参数，防止迟到回执恢复失效记录。connectionRevision 独立于节点、路由和下载偏好。公开状态携带 worker 的实际运行选项，随机路径/密钥不进入有效指纹。

profile/bypass.rs 从有效规则收集目标并验证完整解析结果。ip_network.rs 仅适配用户输入和错误，用 ipnet 保留合法地址/前缀；规范化及相交使用库能力。设置与 ConnectionInput 保持字符串，worker 的 Targets / Resolved 和路由观察使用 IpNet，配置输出才转回规范字符串并保留既有排序。绕过校验在截断前拒绝 IPv4-mapped IPv6；不聚合用户条件或绕过集合。业务输入保留绕过意图，RunningConnection 另持本次固定地址；后者不持久化、不接受 IPC 提交。普通分流仍由核心匹配，显式绕过在系统路由层优先。

profile/config.rs 用固定材料路径与运行绑定一次编译，DNS 域名投影区分客户端 Fake-IP 回答与核心内部真实 Lookup；缓存、活动 API、绕过 hosts 和排除前缀在同一次编译组装。profile/tun.rs 持有带主机地址的 typed TUN 常量和唯一 Fake-IP 池，配置、业务保护和系统观察共用。build_check 保持离线检查，compile_runtime 要求完整运行结果。

network/routes.rs 只在平台边界适配 default、Darwin 缩写和 scoped IPv6，Windows 原生前缀直接构造 IpNet。先核验排除空洞，再将实际路由、排除集合及既有无需接管范围用 ipnet 聚合证明完整覆盖；不使用手写掩码或区间扫描。Linux 在全部相关表核验排除，只允许单张有效策略表证明覆盖。相关目的记录无效时不能报告就绪，不在壳中写系统路由。

session/tunnel/cache.rs 只派生受保护路径和检查链接，不实现数据库或映射。认证平台层返回核验过的用户身份，缓存按用户稳定隔离；机器级租约保持单写者，候选 check 与正式启动分开。

## 核心交付材料

core/material.rs 负责带用途标识的 Ed25519 签名材料、固定官方资产和程序摘要；复用 Rustls 现有验证实现，无新增生产依赖。普通核心维护只获取项目验证发布的稳定版，签名材料放在已选、上一版本及候选的来源记录中，不依赖单个归档缓存保留。

session/tunnel/install.rs 只处理认证通道上的 64 KiB 分块和固定受保护路径。管理员侧完整验签/哈希后才能执行 version/check，随后原子发布程序及来源记录；中断暂存不算安装完成，重试可以复用已发布但记录未提交的相同字节。核心安装在首次启动试用标记之前执行，安装失败不消耗启动回退；活动 worker 仍按原边界收尾。
