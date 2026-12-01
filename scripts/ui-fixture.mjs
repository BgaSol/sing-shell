// Isolated browser fixture: never imported by the application or included in its build.
import { createServer } from "vite";
import { readFileSync } from "node:fs";
const appVersion = JSON.parse(
  readFileSync("src-tauri/tauri.conf.json", "utf8"),
).version;
function bootstrap(appVersion) {
  window.__SING_SHELL_FIXTURE__ = true;
  document.documentElement.classList.toggle(
    "macos", new URLSearchParams(location.search).get("platform") === "mac",
  );
  const logStarted = Date.now();
  const clone = (value) => structuredClone(value);
  const scenario = new URLSearchParams(location.search).get("routingScenario");
  const nodesScenario = new URLSearchParams(location.search).get("nodesScenario");
  const coreScenario = new URLSearchParams(location.search).get("coreScenario");
  let activityScenario = new URLSearchParams(location.search).get(
    "activityScenario",
  );
  let activityEpoch = 0,
    activityStep = 0,
    activityReads = 0;
  const activityRequests = [];
  const callbacks = new Map();
  let callbackId = 0,
    ticket = 0,
    documentId = "",
    exitId = 0,
    failedReads = 0;
  const definitions = [
    ["cn-domain", "国内站点", true],
    ["cn-ip", "中国大陆 IP", false],
    ["google", "Google 服务", true],
    ["github", "GitHub", true],
    ["telegram", "Telegram", true],
  ].map(([id, name, domains]) => ({
    id,
    name,
    domains,
    repository: id === "cn-ip" ? "Loyalsoldier/geoip" : "SagerNet/sing-geosite",
    branch: id === "cn-ip" ? "release" : "rule-set",
    file:
      id === "cn-ip"
        ? "srs/cn.srs"
        : `geosite-${id === "cn-domain" ? "cn" : id}.srs`,
    license: id === "cn-ip" ? "CC-BY-SA-4.0" : "GPL-3.0-or-later",
  }));
  const policies = definitions.slice(0, 2).map((d) => ({
    id: d.id,
    name: d.name,
    enabled: true,
    exit: "direct",
    match: { kind: "source", sourceId: d.id },
  }));
  policies.push({
    id: "remote",
    name: "远程控制",
    enabled: true,
    exit: "direct",
    bypassTun: true,
    match: {
      kind: "custom",
      domains: [{ value: "id.example.com", includeSubdomains: false }],
      ipCidrs: ["203.0.113.10/32", "2001:db8:71::1/128"],
    },
  });
  policies.push({
    id: "work",
    name: "工作服务",
    enabled: true,
    exit: "proxy",
    match: {
      kind: "custom",
      domains: [
        { value: "example.com", includeSubdomains: true },
        { value: "api.example.net", includeSubdomains: false },
      ],
      ipCidrs: ["192.0.2.0/24", "2001:db8::/32"],
    },
  });
  const settings = {
    schemaVersion: 6,
    nodesRevision: 0,
    routingRevision: 0,
    preferencesRevision: 0,
    coreRevision: 0,
    connectionRevision: 0,
    profile: {
      subscriptions: [],
      mode: "generated",
      connection: { ipv4Compatibility: false },
      selectedNode: null,
      nodes: [
        ["香港 · 主线路", ["工作", "常用"], "trojan"],
        ["东京 · 备用", ["备用"], "vless"],
        ["新加坡", [], "shadowsocks"],
        [
          "洛杉矶 · 长名称节点，用于检查列表的自动换行与紧凑布局",
          ["备用", "测试"],
          "vmess",
        ],
      ].map(([name, tags, protocol], i) => ({
        id: `node-${i}`,
        name,
        tags,
        protocol,
        server: `node-${i}.example.com`,
        port: 443,
        origin: {kind:"manual"},
      })),
      routing: { defaultExit: "proxy", policies },
    },
    rulePreferences: definitions
      .slice(0, 2)
      .map((d) => ({ sourceId: d.id, automatic: true, intervalHours: 24 })),
    coreSource: { mode: "managed" },
    managed: {
      active: {
        version: "1.14.4",
        target: "x86_64-pc-windows-msvc",
        hash: null,
      },
      previous: null,
      trial: null,
    },
    configPath: null,
    pendingConfigPath: null,
    updatePreferences: {
      automatic: true,
      automaticCore: true,
      network: {
        revision: 0,
        fallbackEnabled: true,
        disabledBuiltins: [],
        customMirrors: [],
      },
    },
    startup: { restoreCoreOnLaunch: false, resumeCore: false },
    desktop: { backgroundNoticeShown: true },
  };
  if (nodesScenario === "empty") settings.profile.nodes = [];
  if (nodesScenario === "regions")
    settings.profile.nodes = ["🇯🇵 日本专线 01", "SG-02", "🇺🇸 美国备用", "工作节点", "香港 → 日本", "vless · JP.example.com", "🇯🇵"].map((name, index) => ({
      ...clone(settings.profile.nodes[index % settings.profile.nodes.length]),
      id: `node-${index}`, name, tags: ["地区测试"],
    }));
  if (nodesScenario === "long-list") {
    const examples = settings.profile.nodes;
    settings.profile.nodes = Array.from({ length: 130 }, (_, index) => ({
      ...clone(examples[index % examples.length]),
      id: `node-${index}`,
      server: `node-${index}.example.com`,
    }));
  }
  if (nodesScenario === "many-sources")
    settings.profile.subscriptions = Array.from({ length: 30 }, (_, index) => ({
      id: `source-${index}`,
      name: `订阅 ${index + 1} · ${"LongSourceName".repeat(4)}`,
      host: "subscription.example.test",
      revision: 1,
      updatedAt: null,
      count: 0,
    }));
  if (nodesScenario === "notices") settings.profile.mode = "externalConfig";
  if (scenario === "empty") policies.splice(0);
  if (scenario === "readonly") settings.profile.mode = "externalConfig";
  if (scenario === "same-name")
    policies.push({
      id: "default",
      name: "其余流量",
      enabled: true,
      exit: "proxy",
      bypassTun: false,
      match: {
        kind: "custom",
        domains: [{ value: "example.com", includeSubdomains: false }],
        ipCidrs: [],
      },
    });
  if (scenario === "long-list") {
    for (let index = policies.length; index < 100; index++)
      policies.push({
        id: `fixture-${index}`,
        name: `自定义服务 ${index + 1}`,
        enabled: true,
        exit: "direct",
        bypassTun: false,
        match: {
          kind: "custom",
          domains: [
            { value: `service-${index}.example.com`, includeSubdomains: false },
          ],
          ipCidrs: [],
        },
      });
  }
  const coreState = {
    maintenance: {
      phase: "idle",
      candidate: null,
      error: null,
      downloadedBytes: 0,
      totalBytes: null,
      network: null,
      lastCheckedAt: 0,
      nextCheckAt: 0,
      failureKind: null,
      warning: null,
      preparedVersion: null,
    },
    initialized: true,
    usable: true,
    notice: null,
    configError: null,
    restore: "none",
    canStart: false,
    canSelectNode: true,
    canConnect: true,
    canStop: false,
    canReconnect: false,
    canEditConnection: true,
    reconnectBlockedReason: null,
    connectionAction: null,
    canImport: true,
    canRetry: true,
    maintaining: false,
    adoptionWait: null,
    authorizationStage: null,
    phase: "stopped",
    pendingChanges: false,
    runningNode: null,
    runningNodeState: "none",
    runningConnectionOptions: null,
    runningBypass: false,
    target: null,
    operation: null,
    activity: null,
    sessionId: null,
    network: { interface: false, ipv4: false, ipv6: false, routes: false },
  };
  const runtime = {
    cleanupPending: false,
    status: "stopped",
    pid: null,
    version: null,
    error: null,
  };
  if (coreScenario) {
    coreState.maintenance.phase = "ready";
    coreState.maintenance.preparedVersion = "1.14.5";
    coreState.adoptionWait = coreScenario === "commandError" ? "firstStart" : coreScenario;
    settings.managed.trial = "awaitingStart";
    if (coreScenario === "running") {
      runtime.pid = 12345;
      runtime.version = "1.14.4";
      runtime.status = "running";
      coreState.canRetry = false;
    }
    if (coreScenario === "cleanup") {
      runtime.cleanupPending = true;
      coreState.canRetry = false;
    }
    if (coreScenario === "paused") coreState.maintenance.phase = "paused";
  }
  if (nodesScenario === "notices")
    coreState.configError = "演示：配置尚未通过校验，请检查本地配置。".repeat(8);
  let exitRequest = null,
    pending = null;
  const events = [];
  let applied = null;
  const effective = () => JSON.stringify([
    coreState.runningNode ? settings.profile.nodes.find(n=>n.id===coreState.runningNode.id)?.id : null,
    { ...settings.profile.routing, policies: settings.profile.routing.policies.filter(p=>p.enabled).map(p=>({...p, name:""})) },
    settings.profile.connection,
  ]);
  const snapshot = () => ({
    settings: clone(settings),
    core: {
      ...clone(coreState),
      pendingChanges: !!runtime.pid && applied !== effective(),
      runningNode: coreState.runningNode ? {
        ...clone(coreState.runningNode),
        name: settings.profile.nodes.find(n=>n.id===coreState.runningNode.id)?.name ?? coreState.runningNode.name,
      } : null,
    },
    runtime: clone(runtime),
    runtimeBusy: false,
    storageError: null,
    closing: false,
  });
  const sources = () =>
    definitions.map((definition) => ({
      definition,
      version: {
        sourceId: definition.id,
        commit: "8b8788649349cf73fcd12fc81a5cae580e60360c",
        sha256: "a".repeat(64),
        size: 100,
      },
      status: { phase: "idle", lastAttempt: 0, lastSuccess: 0, error: null },
      preference:
        settings.rulePreferences.find((p) => p.sourceId === definition.id) ??
        null,
    }));
  const connect = (id) => {
    const node = settings.profile.nodes.find((n) => n.id === id);
    if (!node) throw Error("节点不存在");
    coreState.runningNode = clone(node);
    coreState.runningNodeState = "current";
    coreState.canReconnect = true;
    coreState.runningConnectionOptions = clone(settings.profile.connection);
    coreState.runningBypass = settings.profile.routing.policies.some(
      (p) => p.enabled && p.bypassTun,
    );
    coreState.canStop = true;
    coreState.canImport = false;
    coreState.phase = "running";
    coreState.pendingChanges = false;
    applied = effective();
    runtime.pid = 12345;
    runtime.status = "running";
    runtime.version = "1.14.4";
    if (settings.profile.selectedNode !== id) {
      settings.profile.selectedNode = id;
      settings.nodesRevision++;
    }
    coreState.sessionId = `fixture-session-${++activityEpoch}`;
    coreState.activity = {
      sessionId: coreState.sessionId,
      state: "ready",
      observed: 12,
      active: 9,
      upload: 123456,
      download: 987654,
      uploadRate: 8192,
      downloadRate: 49152,
      sampledAt: Date.now(),
      error: null,
    };
    events.push({
      sequence: events.length + 1,
      at: Date.now(),
      kind: "connection",
      outcome: "succeeded",
      message: `演示：${node.name} 已连接`,
    });
  };
  const activityItems = () => {
    const targets = [
      "api.github.com:443",
      "www.google.com:443",
      "www.bilibili.com:443",
      "registry.npmjs.org:443",
      "dns.alidns.com:853",
      "gateway.discord.gg:443",
      "www.zhihu.com:443",
      "fonts.gstatic.com:443",
      "api.example.com:443",
      "192.0.2.8:443",
      "github.com:443",
      "www.taobao.com:443",
    ];
    const count =
      activityScenario === "pages" || activityScenario === "sparse" ? 240 : 12;
    const items = Array.from({ length: count }, (_, i) => {
      const direct = [2, 4, 6, 9, 11].includes(i % 12);
      const exit =
        activityScenario === "proxy"
          ? "proxy"
          : activityScenario === "direct"
            ? "direct"
            : activityScenario === "sparse"
              ? i < 100
                ? "proxy"
                : "direct"
              : (activityScenario === "unknown" ||
                    activityScenario === "live") &&
                  i === 0 &&
                  activityStep === 0
                ? null
                : direct
                  ? "direct"
                  : "proxy";
      const target =
        activityScenario === "long" && i === 0
          ? `${"very-long-".repeat(22)}example.com:443`
          : activityScenario === "long" && i === 1
            ? "[2001:db8:abcd:1234:5678:90ab:cdef:1234]:443"
            : targets[i % 12];
      return {
        sequence: count - i,
        id:
          activityScenario === "reused-id"
            ? "same-core-id"
            : `fixture-${count - i}`,
        target,
        host: target.split(":")[0],
        protocol: i % 12 === 4 ? "udp" : "tcp",
        process: i % 3 === 0 ? "C:\\Apps\\Code.exe" : null,
        exit,
        policyId: direct ? "cn-domain" : "work",
        policyName: direct ? "国内站点" : "工作服务",
        rule: `rule_set=policy-${direct ? "cn-domain" : "work"} => route(${exit ?? "unknown"})`,
        started: new Date(logStarted - i * 2000).toISOString(),
        upload: 12345 + i * 100 + activityStep,
        download: 54321 + i * 1000 + activityStep,
        active:
          i % 12 < 9 &&
          !(activityScenario === "live" && activityStep > 0 && i === 1),
        lastSeen: logStarted + activityStep,
      };
    });
    if (activityScenario === "live" && activityStep > 0)
      items.unshift({
        ...items[0],
        sequence: 13,
        id: "fixture-13",
        target: "new.example.com:443",
        exit: "proxy",
      });
    return items;
  };
  const readActivity = async (query) => {
    activityRequests.push(clone(query));
    activityRequests.splice(0, Math.max(0, activityRequests.length - 100));
    if (
      query.limit < 1 ||
      query.limit > 100 ||
      new TextEncoder().encode(query.search).length > 256 ||
      !["all", "active", "ended"].includes(query.state)
    )
      throw Error("活动查询参数无效");
    if (query.sessionId !== null && query.sessionId !== coreState.sessionId)
      throw Error("活动会话已改变，请刷新");
    const usable =
      runtime.pid &&
      settings.profile.mode === "generated" &&
      activityScenario !== "unavailable";
    const all = usable ? activityItems() : [];
    const summary = usable
      ? {
          ...coreState.activity,
          state:
            activityScenario === "stale" || activityScenario === "initial"
              ? "stale"
              : activityScenario === "overflow"
                ? "overflow"
                : "ready",
          active: all.filter((c) => c.active).length,
          observed: all.length,
          uploadRate:
            activityScenario === "initial" || activityScenario === "stale"
              ? null
              : 8192,
          downloadRate:
            activityScenario === "initial" || activityScenario === "stale"
              ? null
              : 49152,
          sampledAt:
            activityScenario === "initial" ? null : logStarted + activityStep,
          error: activityScenario === "stale" ? "演示：活动响应中断" : null,
        }
      : {
          sessionId: coreState.sessionId,
          state: "unavailable",
          observed: 0,
          active: 0,
          upload: 0,
          download: 0,
          uploadRate: null,
          downloadRate: null,
          sampledAt: null,
          error: null,
        };
    const items = all.filter(
      (c) =>
        (query.state === "all" || (query.state === "active") === c.active) &&
        (query.after === null || c.sequence < query.after) &&
        `${c.target} ${c.policyName}`
          .toLowerCase()
          .includes(query.search.toLowerCase()),
    );
    const selected = items.slice(0, query.limit);
    const result = {
      summary: clone(summary),
      items: clone(selected),
      next: items.length > query.limit ? selected.at(-1).sequence : null,
      truncated: summary.state === "overflow",
    };
    const read = ++activityReads;
    if (activityScenario === "delay")
      await new Promise((resolve) => setTimeout(resolve, 600));
    if (
      activityScenario === "error" ||
      (activityScenario === "recover" && read === 2)
    )
      throw Error("演示：活动读取失败");
    return result;
  };
  window.__SING_SHELL_ACTIVITY_FIXTURE__ = {
    requests: activityRequests,
    scenario(value) {
      activityScenario = value;
      activityReads = 0;
    },
    advance() {
      activityStep++;
    },
    reconnect() {
      connect(settings.profile.nodes[0].id);
    },
  };
  if (activityScenario) connect(settings.profile.nodes[0].id);
  if (nodesScenario === "regions") window.__NODE_REGION_FIXTURE__ = {
    prepareTarget() {
      connect("node-0");
      settings.profile.selectedNode = "node-1";
      coreState.target = clone(settings.profile.nodes[2]);
      settings.nodesRevision++;
    },
    removeRunning() {
      coreState.target = null;
      settings.profile.nodes = settings.profile.nodes.filter(n=>n.id!==coreState.runningNode.id);
      coreState.runningNodeState = "removed";
      settings.nodesRevision++;
    },
    raw() { settings.profile.mode = "externalConfig"; settings.nodesRevision++; },
    nodeNames() { return settings.profile.nodes.map(n=>n.name); },
  };
  let subscriptionTask = {operationId:0,sourceId:null,phase:"idle",preview:null,changes:null,error:null,skipped:0};
  let subscriptionDraft = null;
  const nativeMenus = new Map();
  window.__interactionFixture = { copied: [], menus: nativeMenus };
  window.__TAURI_INTERNALS__ = {
    transformCallback(fn) {
      const id = ++callbackId;
      callbacks.set(id, fn);
      return id;
    },
    unregisterCallback(id) {
      callbacks.delete(id);
    },
    async invoke(command, args = {}) {
      switch (command) {
        case "plugin:menu|new": {
          const rid = ++callbackId;
          nativeMenus.set(rid, args.options);
          return [rid, args.options.id];
        }
        case "plugin:menu|popup":
          return;
        case "plugin:resources|close":
          nativeMenus.delete(args.rid);
          return;
        case "plugin:clipboard-manager|write_text":
          window.__interactionFixture.copied.push(args.text);
          return;
        case "subscription_task": return clone(subscriptionTask);
        case "subscription_prepare": {
          const address = new URL(args.url);
          if(!["http:","https:"].includes(address.protocol))throw Error("订阅地址无效");
          subscriptionDraft = {...args, name:args.name.trim()||address.hostname};
          subscriptionTask={operationId:++ticket,sourceId:args.id,phase:"ready",preview:{ticket,nodesRevision:settings.nodesRevision,items:[{line:1,error:null,duplicate:false,node:{id:"preview",name:nodesScenario === "regions" ? "🇯🇵 订阅日本" : "订阅测试节点",protocol:"trojan",server:"subscription.example.test",port:443,origin:{kind:"manual"},tags:[]}}]},changes:null,error:null,skipped:0};
          return {operationId:ticket};
        }
        case "subscription_cancel": if(subscriptionTask.operationId===args.operationId){subscriptionTask.phase="cancelled";subscriptionTask.preview=null;} return;
        case "subscription_commit": {
          if(!subscriptionDraft || subscriptionTask.preview?.ticket!==args.ticket)throw Error("预览已失效");
          const id=subscriptionDraft.id??`subscription-${ticket}`;
          const existing=settings.profile.subscriptions.find(s=>s.id===id);
          if(existing){existing.name=subscriptionDraft.name;existing.revision++;existing.updatedAt=Date.now();}
          else settings.profile.subscriptions.push({id,name:subscriptionDraft.name,host:new URL(subscriptionDraft.url).hostname,revision:1,updatedAt:Date.now(),count:1});
          settings.profile.nodes=settings.profile.nodes.filter(n=>n.origin.kind!=="subscription"||n.origin.id!==id);
          settings.profile.nodes.push({...clone(subscriptionTask.preview.items[0].node),id:`subscription-node-${ticket}`,origin:{kind:"subscription",id}});
          settings.nodesRevision++;subscriptionTask.preview=null;
          return [id,{added:1,updated:0,removed:0}];
        }
        case "subscription_refresh": {
          const source=settings.profile.subscriptions.find(s=>s.id===args.id);if(!source)throw Error("订阅已删除");
          source.updatedAt=Date.now();source.revision++;settings.nodesRevision++;
          if (nodesScenario === "regions") {
            const node = settings.profile.nodes.find(n=>n.origin.kind==="subscription"&&n.origin.id===args.id);
            if (node) node.name = "🇸🇬 订阅新加坡";
          }
          subscriptionTask={operationId:++ticket,sourceId:args.id,phase:"succeeded",preview:null,changes:{added:0,updated:0,removed:0},error:null,skipped:0};return {operationId:ticket};
        }
        case "subscription_rename": {const source=settings.profile.subscriptions.find(s=>s.id===args.id);if(!source)throw Error("订阅已删除");source.name=args.name;source.revision++;settings.nodesRevision++;return;}
        case "subscription_remove": {
          if(args.disconnect){coreState.runningNode=null;coreState.runningNodeState="none";coreState.canReconnect=false;coreState.canStop=false;coreState.phase="stopped";runtime.pid=null;runtime.status="stopped";}
          settings.profile.subscriptions=settings.profile.subscriptions.filter(s=>s.id!==args.id);settings.profile.nodes=settings.profile.nodes.filter(n=>n.origin.kind!=="subscription"||n.origin.id!==args.id);settings.nodesRevision++;return;
        }
        case "plugin:app|version":
          return `${appVersion} · 浏览器测试数据`;
        case "plugin:event|listen":
          return ++callbackId;
        case "plugin:event|unlisten":
          return;
        case "app_snapshot":
          if (failedReads > 0) {
            failedReads--;
            throw Error("演示：状态读取失败");
          }
          return snapshot();
        case "session_snapshot":
          return {
            ...snapshot(),
            settings: undefined,
            revisions: [
              settings.nodesRevision,
              settings.routingRevision,
              settings.coreRevision,
              settings.preferencesRevision,
              settings.connectionRevision,
            ],
            startup: clone(settings.startup),
          };
        case "frontend_ready":
          documentId = args.document;
          return;
        case "desktop_snapshot":
          return { error: null, navigation: null, exitRequest };
        case "desktop_navigation_done":
        case "exit_presented":
        case "set_update_draft_dirty":
          return;
        case "request_exit":
          exitRequest = { id: ++exitId, document: documentId };
          return;
        case "exit_decision":
          exitRequest = null;
          return;
        case "update_snapshot":
          return {
            items: {},
            initialized: true,
            checking: false,
            lastCheckedAt: 0,
            nextCheckAt: 0,
          };
        case "builtin_mirrors":
          return [];
        case "login_startup_read":
          return { enabled: false, state: "disabled", reason: null };
        case "login_startup_set":
          return {
            enabled: args.enabled,
            state: args.enabled ? "enabled" : "disabled",
            reason: null,
          };
        case "set_restore_core":
          settings.startup.restoreCoreOnLaunch = args.enabled;
          return;
        case "rule_sources":
          return clone(sources());
        case "rule_preference":
          settings.rulePreferences = settings.rulePreferences
            .filter((p) => p.sourceId !== args.preference.sourceId)
            .concat(args.preference);
          return;
        case "rule_update":
        case "rule_cancel":
          return;
        case "session_connect":
          connect(args.nodeId);
          return;
        case "session_select_node":
          if (args.expectedRevision !== settings.nodesRevision)
            throw Error("节点列表已改变");
          if (
            settings.profile.mode !== "generated" ||
            !settings.profile.nodes.some((n) => n.id === args.nodeId)
          )
            throw Error("节点不可选择");
          if (settings.profile.selectedNode !== args.nodeId) {
            settings.profile.selectedNode = args.nodeId;
            settings.nodesRevision++;
          }
          return;
        case "set_connection_options":
          if (args.expectedRevision !== settings.connectionRevision)
            throw Error("连接设置修订冲突");
          settings.profile.connection = clone(args.options);
          settings.connectionRevision++;
          if (runtime.pid) coreState.pendingChanges = true;
          return clone(settings);
        case "core_action":
          if (args.action === "stop") {
            coreState.runningNode = null;
            coreState.canStop = false;
            coreState.canImport = true;
            coreState.phase = "stopped";
            coreState.activity = null;
            coreState.sessionId = null;
            runtime.pid = null;
            runtime.status = "stopped";
          }
          if (args.action === "reconnect") {
            applied = effective();
            coreState.pendingChanges = false;
            coreState.runningConnectionOptions = clone(
              settings.profile.connection,
            );
            coreState.runningBypass = settings.profile.routing.policies.some(
              (p) => p.enabled && p.bypassTun,
            );
          }
          return;
        case "profile_rename_node": {
          const node = settings.profile.nodes.find((n) => n.id === args.id);
          node.name = args.name;
          node.tags = clone(args.tags);
          settings.nodesRevision++;
          return {
            revision: settings.nodesRevision,
            routingRevision: settings.routingRevision,
            ...clone(settings.profile),
          };
        }
        case "profile_delete_node":
          settings.profile.nodes = settings.profile.nodes.filter(
            (n) => n.id !== args.id,
          );
          settings.nodesRevision++;
          return;
        case "profile_import_preview":
          pending = {
            ticket: ++ticket,
            nodesRevision: settings.nodesRevision,
            items: args.input
              .split("\n")
              .filter(Boolean)
              .map((line, i) => ({
                line: i + 1,
                duplicate: args.input.split("\n").filter(Boolean).slice(0,i).includes(line),
                error: line.startsWith("bad") ? "无法识别节点链接" : null,
                node: line.startsWith("bad")
                  ? null
                  : {
                      id: `import-${i}`,
                      name: nodesScenario === "regions" || line.includes("<") ? line : "新导入节点",
                      server: "import.example.com",
                      port: 443,
                      protocol: "trojan",
                      origin: {kind:"manual"},
                      tags: [],
                    },
              })),
          };
          return clone(pending);
        case "profile_import_cancel":
          pending = null;
          return;
        case "profile_import_commit":
          if (!pending || pending.ticket !== args.ticket)
            throw Error("预览已失效");
          settings.profile.nodes.push(
            ...pending.items.filter((i) => i.node && !i.duplicate && !i.error).map((i) => i.node),
          );
          settings.nodesRevision++;
          pending = null;
          return;
        case "routing_change": {
          if (settings.profile.mode !== "generated")
            throw Error("原始配置模式下不能修改分流");
          if (scenario === "slow-save")
            await new Promise((resolve) => setTimeout(resolve, 2500));
          if (scenario === "save-failure")
            throw Error("演示：设置写入失败，草稿已保留");
          if (scenario === "conflict") {
            settings.routingRevision++;
            throw Error("分流已改变，草稿已保留，请载入最新规则核对");
          }
          if (args.expectedRevision !== settings.routingRevision)
            throw Error("分流修订冲突");
          const routing = clone(settings.profile.routing),
            c = args.change;
          const index = routing.policies.findIndex((p) => p.id === c.id),
            policy = routing.policies[index];
          let removed = null;
          if (c.kind === "add")
            routing.policies.push({
              ...clone(c.policy),
              name:
                c.policy.name ||
                c.policy.match.domains[0]?.value ||
                c.policy.match.ipCidrs[0],
            });
          if (c.kind === "edit") {
            const i = routing.policies.findIndex((p) => p.id === c.policy.id);
            routing.policies[i] = clone(c.policy);
          }
          if (c.kind === "exit") {
            policy.exit = c.exit;
            if (c.exit === "proxy") policy.bypassTun = false;
          }
          if (c.kind === "enabled") policy.enabled = c.enabled;
          if (c.kind === "reorder") {
            if (
              !policy ||
              c.beforeId === c.id ||
              (c.beforeId !== null &&
                !routing.policies.some((p) => p.id === c.beforeId))
            )
              throw Error("排序目标已改变");
            routing.policies.splice(index, 1);
            const target =
              c.beforeId === null
                ? routing.policies.length
                : routing.policies.findIndex((p) => p.id === c.beforeId);
            routing.policies.splice(target, 0, policy);
          }
          if (c.kind === "bypass") {
            if (
              !policy ||
              policy.exit !== "direct" ||
              policy.match.kind !== "custom"
            )
              throw Error("绕过 TUN 仅支持自定义直连规则");
            policy.bypassTun = c.enabled;
          }
          if (c.kind === "default") routing.defaultExit = c.exit;
          if (c.kind === "remove") {
            removed = {
              policy: clone(policy),
              index,
              preference:
                settings.rulePreferences.find(
                  (p) => p.sourceId === policy.match.sourceId,
                ) ?? null,
            };
            routing.policies.splice(index, 1);
          }
          if (c.kind === "restore") {
            routing.policies.splice(
              c.removed.index,
              0,
              clone(c.removed.policy),
            );
            if (c.removed.preference)
              settings.rulePreferences.push(clone(c.removed.preference));
          }
          if (c.kind === "addSources")
            for (const id of c.ids) {
              const d = definitions.find((d) => d.id === id);
              routing.policies.push({
                id: "source-" + id,
                name: d.name,
                enabled: true,
                exit: ["cn-domain", "cn-ip"].includes(id) ? "direct" : "proxy",
                bypassTun: false,
                match: { kind: "source", sourceId: id },
              });
            }
          if (
            routing.policies.some(
              (p) =>
                p.bypassTun &&
                p.match.kind === "custom" &&
                p.match.domains.some((d) => d.includeSubdomains),
            )
          )
            throw Error("绕过 TUN 仅支持精确域名");
          settings.profile.routing = routing;
          settings.routingRevision++;
          settings.rulePreferences = definitions
            .filter((d) =>
              routing.policies.some(
                (p) => p.match.kind === "source" && p.match.sourceId === d.id,
              ),
            )
            .map(
              (d) =>
                settings.rulePreferences.find((p) => p.sourceId === d.id) ?? {
                  sourceId: d.id,
                  automatic: true,
                  intervalHours: 24,
                },
            );
          if (runtime.pid) coreState.pendingChanges = true;
          if (scenario === "refresh-failure") failedReads = 1;
          if (scenario === "lost-receipt") {
            failedReads = 2;
            throw Error("演示：保存回执丢失");
          }
          return {
            routing: clone(routing),
            routingRevision: settings.routingRevision,
            removed,
          };
        }
        case "set_automatic_updates":
          settings.updatePreferences[
            args.component === "app" ? "automatic" : "automaticCore"
          ] = args.enabled;
          settings.preferencesRevision++;
          return clone(settings);
        case "set_download_network":
          if (
            args.expectedRevision !==
            settings.updatePreferences.network.revision
          )
            throw Error("下载网络修订冲突");
          settings.updatePreferences.network = {
            ...clone(args.network),
            revision: args.expectedRevision + 1,
          };
          settings.preferencesRevision++;
          return clone(settings);
        case "check_updates":
          return;
        case "core_maintenance":
          if (args.action === "check" || !coreScenario) return;
          if (coreScenario === "commandError") throw Error("演示：当前操作冲突，请稍后重试");
          coreState.maintaining = true;
          coreState.maintenance.phase = "preparing";
          setTimeout(() => {
            if (!coreState.maintaining) return;
            settings.managed.active.version = "1.14.5";
            settings.coreRevision++;
            coreState.maintaining = false;
            coreState.adoptionWait = null;
            coreState.maintenance.phase = "idle";
            coreState.maintenance.preparedVersion = null;
            coreState.notice = "sing-box 1.14.5 已就绪，下次连接使用";
          }, 1800);
          return { operationId: 1 };
        case "cancel_core_maintenance":
          coreState.maintaining = false;
          coreState.adoptionWait = "paused";
          coreState.maintenance.phase = "paused";
          return;
        case "session_use_tun":
          if (args.expectedRevision !== settings.nodesRevision)
            throw Error("节点修订冲突");
          runtime.pid = null;
          runtime.status = "stopped";
          coreState.phase = "stopped";
          coreState.canStop = false;
          coreState.canImport = true;
          coreState.sessionId = null;
          coreState.activity = null;
          settings.profile.mode = "generated";
          coreState.canSelectNode = true;
          coreState.canConnect = true;
          settings.startup.resumeCore = false;
          settings.nodesRevision++;
          return;
        case "choose_file":
          return false;
        case "activity_snapshot":
          return readActivity(args.query);
        case "read_events":
          return clone(events.filter((e) => e.sequence > args.after));
        case "read_logs": {
          const scenario = new URLSearchParams(location.search).get(
            "logScenario",
          );
          const until =
            args.until ??
            (scenario === "live"
              ? Math.floor((Date.now() - logStarted) / 500) + 1000
              : 1000);
          const after =
            args.cursor?.streamId === "fixture-logs" ? args.cursor.sequence : 0;
          const first = Math.max(after + 1, until - 999);
          const end = Math.min(until, first + 99);
          const items = [];
          for (let sequence = first; sequence <= end; sequence++)
            items.push({
              sequence,
              receivedAt: Date.now(),
              source: "stderr",
              parts: [
                {
                  text: sequence % 7 === 0 ? "ERROR" : "INFO",
                  color: sequence % 7 === 0 ? "red" : "cyan",
                },
                { text: "[22187] [", color: null },
                {
                  text: String(2727696528 + sequence),
                  color: ["green", "blue", "purple", "yellow"][sequence % 4],
                },
                {
                  text: " 0ms] inbound/tun[tun-in]: 中文👩‍💻 example.com:443 <script> 只作为文本显示",
                  color: null,
                },
              ],
            });
          if (scenario === "error") throw Error("fixture read error");
          if (scenario === "delay")
            await new Promise((resolve) => setTimeout(resolve, 600));
          return {
            streamId: "fixture-logs",
            page: {
              items,
              until,
              next: items.at(-1)?.sequence ?? after,
              more: end < until,
              gap: after > 0 && first > after + 1,
            },
          };
        }
        default:
          throw Error(`浏览器夹具未实现：${command}`);
      }
    },
  };
}
const server = await createServer({
  configFile: "vite.config.ts",
  server: { host: "127.0.0.1", port: 1422, strictPort: true },
  plugins: [
    {
      name: "isolated-ui-fixture",
      transformIndexHtml() {
        return [
          {
            tag: "script",
            attrs: { src: "/__fixture.js" },
            injectTo: "head-prepend",
          },
        ];
      },
      configureServer(server) {
        server.middlewares.use("/__settings-layout", (_req, res) => {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(readFileSync("scripts/settings-layout.html", "utf8"));
        });
        server.middlewares.use("/__node-layout", (_req, res) => {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(readFileSync("scripts/node-layout.html", "utf8"));
        });
        server.middlewares.use("/__node-regions", (_req, res) => {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(readFileSync("scripts/node-regions.html", "utf8"));
        });
        server.middlewares.use("/__fixture.js", (_req, res) => {
          res.setHeader("Content-Type", "application/javascript");
          res.end(`(${bootstrap.toString()})(${JSON.stringify(appVersion)});`);
        });
      },
    },
  ],
});
await server.listen();
console.log("Isolated UI fixture: http://127.0.0.1:1422");
