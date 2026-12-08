# R1 调研：客户端如何判定「当前会话当前模型属于哪个服务商」

- 调研对象：DeepSeek Harness **0.2.2-rc.5**（`$DSH` = 本机全局 npm 安装目录下的 `@deepseek-ai/dsh`，下文记作 `$DSH`）
- 调研日期：2026-12-07
- 结论用途：`dsh-opencode-status` 客户端首屏默认 provider（`opencode` / `commandcode`），无法判定时回退 Command Code
- 调研方式：只读安装目录（`$DSH/node_modules/@deepseek-ai/*`）源码 + 本机 profile/投影缓存事实；未修改任何文件、未改 profile、未读取凭据

---

## 结论

**可行，且不需要新增任何运行时依赖、不需要 `ctx.remote`。** 推荐一条零新增 `dsh.client.inject` 的路径（A），和一条 `ctx` 侧等价路径（B），两者读的是**同一个快照源**。

1. **「当前活动会话 id」有稳定可行的读法**：DSH 客户端不把当前会话写进 URL 路由，而是由 `ui-workspace` 导航用 `sessions.retain(target, { source: 'mainView' })` 持有一条引用；`ui-session` 自身就是靠扫描 `ctx.sessions.list` 里 `retainedBy.mainView > 0` 的行来定义「主视图会话」。第三方插件用同样的扫描即可（路径 A 用 `useSessions` 标准 hook，路径 B 用 `ctx.sessions.list`）。这是**全仓通行的约定**（`ui-layout` / `ui-open-in-app` / `ui-workspace` / `ui-settings-general` / `ui-cordis` / `liveshare` 共 8 个包、10+ 处同写法，见 E1b），但**没有出现在面向插件作者的文档里**，属于「公开数据 + 内部约定」。
2. **该会话当前模型有现成的投影**：`dsh-agent` 注册了 `modelSelection` 会话投影，wire 视图是 `{ lastUsed, next }`，`next = pending ?? lastUsed`；它是 summary 键（未声明 `summary: false`），所以**会话列表行自带该值**（当前已打开的会话还会额外从 follow/control 基线拿到全量可见键，E26b），客户端落进每个会话的 `projectionStore`，并暴露在 `ctx.sessions.list.getSnapshot().projectionsBySession[id].values.modelSelection`。判定 provider 就是读 `next?.provider ?? lastUsed?.provider`。
3. **不需要 `ctx.remote`**：投影是宿主算好推给客户端的成品值，客户端不做折叠、不需要 `remote.session.modelCatalog()`。只有两种情况才需要 remote：想读「部署默认模型」（`catalog.default`，片段 5）或想直连 `projections()` / `observeProjections()` 端点（后者只推 change 帧、不带基线，还得自己配一次 `projections()`，本文不展开）。
4. **是否需要新增 `dsh.client.inject`**：路径 A **完全不需要**（只用槽位标准 props）；路径 B/C 需要给 `package.json` 的 `dsh.client.inject` 增加 `"@deepseek-ai/dsh-api-session-controller"`，并在 `client.js` 把 `exports.inject` 从 `['slots']` 扩成 `['slots','sessions']`。**建议同时改两处**：`dsh.client.inject` 只保证模块到达顺序，真正决定激活的是 Cordis 的 `inject`。
5. **回退策略（写入实现时照此执行）**：`provider` 映射表只认 `opencode-go → opencode`、`commandcode-goat → commandcode`；**任何其它值 / 读不到 / 列表未就绪 / 无会话 / 异常，一律 `commandcode`**，且必须 `try/catch` 静默降级，不抛错、不阻塞渲染。**已实测**：本地 profile 的 `commandcode-goat` 会话投影真实存在（见「依据 F2」）。
6. **同步方式是订阅（push），不是轮询**：`ctx.sessions.list` 是快照 store（`subscribe` 返回取消函数），`binding.session.projections.faceOf(key)` 是身份稳定的可观察面。列表快照在每次投影 store 变化时重建，因此订阅一次即可拿到模型切换、重连、列表变更。
7. **必须显式处理的坑**：重连时 `handleConnected()` 会 `clear()` 所有投影 store，随后才用新基线填回——期间 `modelSelection` 会短暂变 `undefined`。若此时立刻回退到 Command Code，UI 会「闪」一下。建议**记住上一次成功判定的 provider**，只在「从未判定成功」时才用回退值。

> 若三条路径都不可用（例如宿主没有挂 `dsh-agent-loop`，投影键根本不存在；或客户端被裁剪成没有 `sessions` 服务），结论就是：**首屏无法判定，直接默认 Command Code**。这条兜底本身是安全的——本地 profile 的部署默认模型（`agent-default-model`）恰好就是 `commandcode-goat`，且 0.2.2-rc.5 默认 web profile 一定会挂 `api-session-controller` + `client-ui-session`（依据 E16、F1）。

---

## 依据

所有 `文件:行号` 均相对 `$DSH/node_modules/@deepseek-ai/`（= 下文简称 `@`），版本 0.2.2-rc.5。

### A. 「当前活动会话 id」

| 编号 | 位置 | 事实 |
|---|---|---|
| E1 | `@dsh-client-ui-session/src/client/index.ts:460-475` | `publishMain()` 用 `Object.values(byId).find(candidate => (candidate.retainedBy.mainView ?? 0) > 0)?.id` 计算「主视图会话」，再据此选 binding。这就是官方对「当前会话」的定义 |
| E2 | `@dsh-api-session-controller/src/client/contract/sessions.ts:49-74` | `ISessions.list: ObservableSnapshot<SessionListState>`；`retain` / `retainInfo` / `binding` 等方法在此声明（注释明确 `list` 是「Host catalog and local reference-source counts」） |
| E3 | `@dsh-api-session-controller/src/client/sessions/service.ts:61-70` | `SessionListState = { ids, byId, phase, projectionsBySession }`——**当前会话与它的投影在同一个快照里** |
| E4 | `@dsh-api-session-controller/src/client/sessions/service.ts:27-58` | `SessionSummary`：`retainedBy: SessionRetainInfo['retainedBy']`（L41-42，「Local ownership counts; Host metadata refreshes cannot overwrite them」）、`projectionValues?`（L52-57） |
| E5 | `@dsh-api-session-controller/src/client/sessions/service.ts:558-560` | `binding(id)` 返回**已经存在且仍存活**的 binding，不延长生命周期（正是「借用」，不产生 retain 计数） |
| E6 | `@dsh-api-session-controller/src/client/sessions/service.ts:562-585` | `retainScope`：`retainedBy[source] += 1`；`source` 是 `SessionReferenceSource` 字典键（`mainView` 由 ui-session 声明） |
| E7 | `@dsh-client-ui-session/src/client/index.ts:189-193` | ui-session 自己 `declare module` 增加 `SessionReferenceSourceMap { mainView: unknown }` |
| E8 | `@dsh-client-ui-session/src/client/index.ts:689-716` | `inject = ['sessions','slots','remote','remoteAccess']`；`slots.provideRoot({ hooks: { sessions: ctx.sessions.list, sessionStatus } })` + `installScope('session', …)` → **root scope 槽位自动获得 `useSessions`** |
| E9 | `@dsh-client-ui-session/src/client/index.ts:157-165` | `GlobalStandardProps` 声明：`/** Session list and current selection. */ useSessions: UseSessions`（L158-159） |
| E10 | `@dsh-client-ui-sidebar/src/client/contract/slots.ts:75`、`@dsh-client-ui-sidebar/src/client/SidebarRoot.tsx:470` | `'sidebar.footer.action': { kind: 'list'; scope: 'root'; owner: SidebarFooterActionOwnerProps }`，owner 只传 `{ wide }` |
| E11 | `@dsh-client-ui-layout/src/client/index.ts:107`、`@dsh-client-ui-layout/src/client/AppFrame.tsx:281` | `'shell.overlay': { kind: 'list'; scope: 'root' }`，`renderSlot('shell.overlay', {})`——**没有 sessionId** |
| E1b | 同一约定的官方自用点：`@dsh-client-ui-layout/src/client/DocumentTitle.tsx:21`（浏览器标题）、`@dsh-client-ui-open-in-app/src/client/index.ts:80`、`@dsh-client-ui-workspace/src/client/tree.ts:40`、`…/shortcuts.ts:67`、`…/rows/WorkspaceBrowser.tsx:329,715,842,971`、`@dsh-client-ui-settings-general/src/client/SettingsRoot.tsx:145`、`@dsh-client-ui-cordis/src/client/CordisPanel.tsx:129`、`@dsh-experimental-liveshare/src/client/viewer-session-plugin.ts:261` | 8 个包、10+ 处全部使用同一行代码取「当前会话」。这是事实上的跨包约定，而不是某个包的私有技巧 |
| E12 | `@dsh-cordis-client-runner/src/client/slot-catalog.ts:4296-4307`（`sidebar.footer.action` 条目） | 官方 slot 目录逐个列出 `standardProps`，`sidebar.footer.action` 明确含 `useSessions`（L4302）/ `useSessionStatus` / `useSessionRetainInfo` / `useSessionAccess` |
| E13 | `@dsh-client-ui-workspace/src/client/navigation.ts:519-551` | `replaceMain()`：`this.sessions.retain(target, { source: 'mainView' })` → 设置 selection → `previous?.release()`。**这是 mainView 计数的唯一生产者** |
| E14 | `@dsh-client-ui-workspace/src/client/navigation.ts:173-176` | `private readonly selection = createSnapshotStore<MainSelection>({}, { persist: { name: 'dsh.sessions.current' } })`——selection 是**私有** store（`UiWorkspace` 接口 `L40-146` 只暴露动作，没有 getter），但会持久化到 `localStorage['dsh.sessions.current']` |
| E15 | 反证：`@dsh-client-ui-*/src` 内检索 `location.hash` / `pushState` / `popstate` / `hashchange` | 无命中。`URLSearchParams` 的命中都只用于拼**宿主 HTTP 端点**的 query（`@dsh-client-file-upload/src/client/runtime.ts:200`、`@dsh-client-ui-deliverables/src/presented.ts:64`、`@dsh-client-ui-plugin-manager/src/client/detail-store.ts:87`），与前端路由无关 → **没有「从 URL 读当前会话」的路径** |
| E16 | `@dsh-web-app/cordis.patch.yml:116-118`、`:276-278` | 0.2.2-rc.5 默认 web profile 的 bundle 就包含 `session-controller`（`@deepseek-ai/dsh-api-session-controller`）与 `ui-session`（`@deepseek-ai/dsh-client-ui-session`）→ 路径 A/B 的前置服务默认存在 |

### B. 该会话当前模型 provider / model

| 编号 | 位置 | 事实 |
|---|---|---|
| E17 | `@dsh-agent/src/model-selection.ts:72-90` | `modelSelectionProjectionDefinition`：`key: 'modelSelection'`、`stateVersion: 3`、state `{ lastUsed, pending }`、wire `viewSchema: z.object({ lastUsed, next })`、`view: state => ({ lastUsed: state.lastUsed, next: state.pending ?? state.lastUsed })`。**`wire` 存在且未写 `summary: false` ⇒ 进入 summary 键集** |
| E18 | `@dsh-agent/src/types.ts:80-100` | `ModelSelectionProjection { lastUsed: ModelSelection \| null; next: ModelSelection \| null }`，并 `declare module` 合并进 `SessionProjectionMap` |
| E19 | `@dsh-session-projection/src/index.ts:112-124`、`:390-400` | `wire.summary` 缺省为 `true`；`acquire()` 里 `summary: wire.summary !== false` |
| E20 | `@dsh-api-session-controller/src/list.ts:145-194`、`:304-330` | 宿主 `list()` 对每个会话 `projectionsFor()`：`summaryKeys()` 取 summary 键集，在线会话走 `hintsOf('sequenced', sessionProjections.snapshot(session, keys))`，冷会话走 `cachedSnapshot(header, keys)`；`hintsOf` 在 `:340-348` |
| E21 | `@dsh-api-session-controller/src/list.ts:100-111` | 反例对照：`imageLimits` 注册时显式 `summary: false`（L108），因此**不**进列表行——证明该机制确实在过滤，`modelSelection` 是被保留的那个 |
| E22 | `@dsh-api-session-controller/src/client/sessions/manager.ts:427-437` | 列表响应回来时逐行 `applyListBlock(s.sessionId, s.projections)`；实现在 `:664-678`（`sequenced` → `store.apply(key, value, seq)`，`cached` → `store.applyCached(values)`） |
| E23 | `@dsh-api-session-controller/src/client/sessions/manager.ts:753-799` | `buildListSnapshot()` 把每个会话的 `projectionStore.values()` 放进 `projectionValues`，并在 `:795-798` 生成 `projectionsBySession` |
| E24 | `@dsh-api-session-controller/src/client/sessions/projection-store.ts:99-118` | `faceOf(key)` 返回身份稳定的 `ObservableSnapshot`（缺键 = `undefined` 快照，不是缺面）；`get(key)` 直读 |
| E25 | 同上 `:159-166`、`:194-212`、`:214-220` | 高 seq 胜出；`seed()` 先用 follow 尾部基线播种；`clear()` 在重连时清空 |
| E26 | `@dsh-api-session-controller/src/client/sessions/session.ts:166-179`、`:204`、`:782` | `Session.projections: ProjectionValueStore`（manager 注入同一实例）；`if (projections !== undefined) this.projections.seed(projections)` 把 follow 基线写进同一 store |
| E26b | `$DSH/docs/subsystems/session-projection.md:163` | 官方原文：「a list row carries that summary projection, never the full projection… so **an opened Session, its follow baseline, and the control baseline carry every projected value**」→ 当前会话即使不在 summary 键集里，也能从 follow/control 拿到 |
| E27 | `@dsh-client-ui-model-selection/src/client/service.ts:38`、`:67-91` | `ModelDirectoryResolver.inject = ['sessions','remote','remote.session']`；`directoryFor()` 用 `sessions.binding(sessionId).session.projections.faceOf('modelSelection')` 作为选择源 |
| E28 | `@dsh-client-ui-model-selection/src/client/directory.ts:158-195` | 官方合并规则：`const intended = projected?.next ?? catalog.value?.default`（L162）；`projected === undefined` 或 catalog 未 ready 时 `status: 'loading'`、`routable: null`（L167-178） |
| E29 | `@dsh-api-session-controller/lib/typert.remote-client.d.ts:27` | 若坚持走 remote：`modelCatalog: () => Promise<RemoteResult<ModelCatalog>>`；`@dsh-api-session-controller/src/catalog.ts:20-23,68` 里 `default = ctx.agentDefaultModel.currentSelection()` |
| E30 | `@dsh-agent-default-model/src/index.ts:67-94` | `currentSelection()` 来自配置（`provider`/`model`/`reasoningEffort`），`saveSelection()` 会在用户选模型时改写配置 → **`catalog.default` 会漂移，不等于「当前会话」** |

### C. `dsh.client.inject` 的真实语义与「第三方插件能不能用」

| 编号 | 位置 | 事实 |
|---|---|---|
| E31 | `@dsh-client-modules/src/client/manifest.ts:44-50` | `WebBootEntry.inject` 注释：「names package rows whose factories must arrive before this row materializes, while Cordis separately uses the same package edges to compose entries」 |
| E32 | `@dsh-client-modules/src/client/manifest.ts:170-195` | `parseDshClient()` 校验 `dsh.client.platform` / `inject` / `external` / `immediately`；`inject` 必须是字符串数组 |
| E33 | `@dsh-client-modules/src/client/system.ts:253-280` | `arriveGraphRow()` 先 `for (const packageName of row.inject) await arriveDependency(...)`，再 `arrive(row)`；图里没有该行时**静默跳过**（不报错） |
| E34 | `@dsh-client-modules/src/index.ts:543-575` | 宿主侧 `orderByModuleGraph()` 用同一批 `external`/`inject` 边排序，含自引用与环检测 |
| E35 | `@dsh-client-modules/src/client/entries.ts:182-192` | 每个模块由 `loader.create({ name: id })` 挂成 Cordis 插件 → **模块导出的 `apply` / `inject` 就是插件契约**（现有 `dsh-opencode-status` 的 `exports.apply` / `exports.inject` 正是这套） |
| E36 | `@dsh-client-ui-model-selection/package.json`(`dsh.client.inject`)、`src/client/index.ts:107` | 官方同一插件两处声明：package.json 里 `["@deepseek-ai/dsh-api-session-controller", …]`，`inject = ['commandUi','locale','sessions','slots','remote','remote.session']` |
| E37 | `@dsh-agent-preset/skills/dsh-doc/references/practices.md:35-36` | 官方给插件作者的规则：「Do not `require('@deepseek-ai/dsh-client-ui-primitives')` or load any other Harness Client package as a module; **`dsh.client.inject` entries only order activation and stay allowed**」；「Read session data through the slot props' selector hooks」——**这正是路径 A 的依据** |

### D. 本地事实（profile / 投影缓存，只读，用于确认 provider id 与真实形状）

| 编号 | 位置 | 事实 |
|---|---|---|
| F1 | `~/.dsh/profiles/web/cordis.patch.yml:53-58` | `llm-pi-ai.providers` 里两个 provider id：`opencode-go`（L53）与 `commandcode-goat`（L55，`baseURL: https://api.commandcode.ai/provider/v1`） |
| F1b | `~/.dsh/profiles/web/cordis.patch.yml:174-179` | `agent-default-model`：`provider: commandcode-goat`（L177）、`model: deepseek/deepseek-v4.1-flash`、`reasoningEffort: max` → **部署默认就是 Command Code**，回退不会「跳变」 |
| F2 | `~/.dsh/storages/session_projcache/sessions/*.json`（`rows.modelSelection.val`） | 真实持久化形状：`{"lastUsed":{"provider":"commandcode-goat","model":"deepseek/deepseek-v4.1-flash","reasoningEffort":"max"},"pending":null}`（缓存存 state，wire 视图读出的是 `{lastUsed,next}`）→ 证明 `modelSelection` 既是注册键、又进了持久化缓存（冷会话列表行也能拿到） |
| F3 | `@dsh-llm-pi-ai/src/provider-data.generated.ts:35-36` | `pi-ai` 内置目录里 `opencode` 与 `opencode-go` 并存 → **provider id 是配置/目录里的字符串，不是 DSH 常量**，映射必须容错 |

### E. 不可用条件（证据）

| 编号 | 位置 | 条件 |
|---|---|---|
| X1 | `@dsh-api-session-controller/src/client/sessions/service.ts:277-279` | 首屏初始快照就是 `{ ids: [], byId: {}, phase: 'pending', projectionsBySession: {} }` → 列表未就绪 |
| X2 | `@dsh-api-session-controller/src/client/sessions/manager.ts:735-751` | `handleConnected()`：`for (const store of this.projectionStores.values()) store.clear()`，再 `refreshList()` + 重新拉订阅 → **重连窗口内投影为空** |
| X3 | `@dsh-api-session-controller/src/client/sessions/projection-store.ts:214-220` | `clear()` 删除行并通知订阅者（值变 `undefined`） |
| X4 | `@dsh-api-session-controller/src/list.ts:304-330` | 冷会话只有 `cachedSnapshot` 命中才有值；缓存缺失（首次、被清理、stateVersion 不匹配）时为 `undefined` |
| X5 | `@dsh-api-session-controller/src/client/sessions/service.ts:558-560` | `binding(id)` 在「没有 retain」时返回 `undefined`（路径 C 的前置条件） |
| X6 | `@dsh-client-ui-session/src/client/index.ts:541-543` | `isMain()` 只认 `retainedBy.mainView`；被寻址子代理会话只有在主视图里被 retain 时才算「当前」，否则不选它 |
| X7 | `@dsh-client-ui-model-selection/src/client/service.ts:79-80`、`directory.ts:152-156` | 子代理会话**不能**做模型选择 RPC（`throws 'model selection is unavailable for addressed subagent sessions'`）——但**读投影不受影响** |
| X8 | `@dsh-client-modules/src/client/system.ts:275-278` | `dsh.client.inject` 里声明的包在图中不存在时静默跳过 → 无 `sessions` 服务的裁剪环境里插件不会被激活（不会抛错） |

---

## 最小片段

> 以下片段是**可直接粘进 `src/client.js`** 的纯 JS（该插件是手写 CommonJS-in-AMD 风格 bundle，无构建步骤），风格与现有代码一致：不新增依赖、不用 JSX、只用 `React.createElement` 的别名 `h`。
> 等级：**A = 公开 API（文档/导出类型有据）**、**B = 内部约定（官方同仓自用，未写进插件文档）**、**C = 需降级（勿依赖，仅兜底）**。

### 片段 1（A/B 复用的纯逻辑，可单测）

```js
/** 会话投影里的 provider → 用量面板的服务商。只认这两个；其它一律回退 Command Code。 */
const SERVICE_OF_PROVIDER = { 'opencode-go': 'opencode', 'commandcode-goat': 'commandcode' }
const FALLBACK_SERVICE = 'commandcode'

/** 当前主视图会话（与 ui-session 的 publishMain 同规则）。等级 B。 */
function currentSessionRow(list) {
  const byId = list && list.byId ? list.byId : {}
  for (const row of Object.values(byId)) {
    if (row && (row.retainedBy && row.retainedBy.mainView ? row.retainedBy.mainView : 0) > 0) return row
  }
  return undefined
}

/** 从 SessionListState 判定默认服务商。永不抛错；判定不出返回 FALLBACK_SERVICE。等级 A+B。 */
function serviceOfSession(list) {
  const row = currentSessionRow(list)
  const snapshot = row && list.projectionsBySession ? list.projectionsBySession[row.id] : undefined
  const projection = snapshot && snapshot.values ? snapshot.values.modelSelection : undefined
  const selection = projection ? (projection.next || projection.lastUsed) : undefined
  return (selection && SERVICE_OF_PROVIDER[selection.provider]) || FALLBACK_SERVICE
}
```

已用 `node -e` 就地跑过 8 条用例（`opencode-go→opencode`、`commandcode-goat→commandcode`、其它 provider、无 mainView、无投影、空列表、`next=null` 回落 `lastUsed`、`undefined` 入参），**8/8 通过**。

### 片段 2（路径 A：零新增 inject，组件层）— 推荐首选

```js
// FooterEntry / OverlayPanel 都从槽位拿到标准 props（sidebar.footer.action 与 shell.overlay 都是
// scope:'root'，因此都有 useSessions）。选择器必须返回原始值，否则 uSES 每次渲染都会认为变了。
function FooterEntry(props) {
  const service = props.useSessions(serviceOfSession) // 纯函数直接当选择器：返回字符串，引用稳定
  useEffect(() => { setDetectedService(service) }, [service]) // 同步给 apply 层的 ticker / 面板
  // ...原有渲染
}

// shell.overlay 现在注册时是 () => h(OverlayPanel)，需要补上 props：
// ctx.slots.register({ name: 'shell.overlay', id: 'opencode-status-panel', order: 5 }, (props) => h(OverlayPanel, props))
```

- 等级：**A**（`useSessions` 是 `GlobalStandardProps` 里声明的标准 hook，官方文档 `$DSH/docs/subsystems/slots.md:105-120` 与 slot 目录 `slot-catalog.ts:4296-4307` 都列了它）+ **B**（`retainedBy.mainView` 约定）。
- 代价：**完全不改 `package.json`**，`exports.inject` 仍是 `['slots']`。
- 注意：`ui-session` 若不在 profile 里，该槽位本身就会因「strict standard hook 'sessions' has no source」组装失败——这是宿主既有行为，不是本插件的问题。

### 片段 3（路径 B：`ctx` 层订阅，供 ticker 与面板共用同一值）

```json
// package.json —— 只加这一行 inject 条目（模块到达顺序；缺图时静默跳过）
"dsh": {
  "client": {
    "platform": "web",
    "inject": ["@deepseek-ai/dsh-api-session-controller"]
  }
}
```

```js
// src/client.js
let detectedService = FALLBACK_SERVICE
const detectedListeners = new Set()
function setDetectedService(next) {
  if (next === detectedService) return
  detectedService = next
  for (const listener of detectedListeners) { try { listener(next) } catch {} }
}

function apply(ctx) {
  // ...既有注册
  // 路径 B：与 useSessions 读的是同一个 store（ui-session 的 provideRoot 用的就是 ctx.sessions.list）
  ctx.effect(() => {
    const sync = () => { setDetectedService(serviceOfSession(ctx.sessions.list.getSnapshot())) }
    sync()
    return ctx.sessions.list.subscribe(sync) // 返回取消订阅函数，交给 ctx.effect 释放
  }, 'opencode-status: detected provider')
}

exports.apply = apply
exports.inject = ['slots', 'sessions'] // 加 'sessions' 后，无 session 服务的环境里插件不激活（不抛错）
```

- 等级：**A**（`ISessions.list` 是 `contract/sessions.ts` 里导出并带 JSDoc 的接口字段）+ **B**（`projectionsBySession` 的消费方式是本仓自用约定）。
- 这是**给 `apply` 层用的推荐形态**：ticker 不依赖 footer 是否挂载，也不需要 React。

### 片段 4（路径 C：按 binding 读，和官方 model-selection 同源）

```js
function serviceOfBinding(ctx, sessionId) {
  const binding = sessionId === undefined ? undefined : ctx.sessions.binding(sessionId)
  const face = binding && binding.session.projections.faceOf('modelSelection')
  const projection = face ? face.getSnapshot() : undefined
  const selection = projection ? (projection.next || projection.lastUsed) : undefined
  return (selection && SERVICE_OF_PROVIDER[selection.provider]) || FALLBACK_SERVICE
}
// 需要实时跟随：返回的 face 有 subscribe(() => void) 与 getSnapshot()，可直接接 ctx.effect
```

- 等级：**A**（`binding()` / `ProjectionsFace.faceOf()` 都是导出类型 `contract/sessions.ts:146-168`、`contract/session.ts:56-65`）。
- 前置条件：会话必须已被 `mainView` retain（正常浏览主对话时成立，见 E13）；在「全局面板 + 无会话」时 `binding` 为 `undefined`。
- 与路径 A/B 的差别：C 是**按会话的推送面**，A/B 是**列表快照**。两者数据同源（E26 证明 Session 与列表共用同一个 `ProjectionValueStore`），**不要为了保险各写一套映射**——共享片段 1。

### 片段 5（可选：部署默认模型作为「提示」，不覆盖回退规则）

```js
// 仅在路径 A/B 都拿不到、但仍想贴近用户配置时使用；需要 inject 里同时有 'remote','remote.session'
async function defaultHintOf(ctx) {
  const response = await ctx.remote.session.modelCatalog() // RemoteResult<ModelCatalog>
  return response.ok ? response.value.default.provider : undefined // 例如 'commandcode-goat'
}
```

- 等级：**A**（`typert.remote-client.d.ts:27`），但语义是**部署默认**，会随用户在任意会话里选模型而漂移（E30）。**不要**用它替换「无法判定 → Command Code」的规则；最多作为 UI 提示。

### 片段 6（C 级降级，明确「勿依赖」：从 localStorage 读 sessionId）

```js
// 仅作「首屏一帧」的兜底：navigation 的 selection store 以 persist 名 'dsh.sessions.current' 落盘。
// 私有实现细节，键名与格式可能变化；不响应变更（要变更仍得订阅 sessions.list）。
function sessionIdFromStorage() {
  try {
    const raw = localStorage.getItem('dsh.sessions.current')
    return raw === null ? undefined : JSON.parse(raw).sessionId
  } catch { return undefined }
}
```

- 等级：**C**。依据 E14（`persist: { name: 'dsh.sessions.current' }`）+ web shell 里 `createSnapshotStore(init, { persist })` 的 `localStorage.getItem(name)` 行为（`dsh-web-frontend/dist/assets/index-*.js` 的 store 实现）。**建议不实现**：片段 1/2 已经覆盖首屏，且这是跨插件读私有存储。

---

## 失效条件与回退

| # | 条件 | 表现 | 回退行为 | 证据 |
|---|---|---|---|---|
| 1 | 真的没有会话（新装 profile、全部归档、空工作区） | `byId` 为空或没有任何 `retainedBy.mainView` | 返回 `commandcode` | X1、E1 |
| 2 | 连接未就绪（首屏第一帧） | `phase === 'pending'`、`projectionsBySession` 为空 | 返回 `commandcode`，待列表到达后自动切换 | X1、E22 |
| 3 | 重连/换代 | `handleConnected()` 清空所有投影 → `modelSelection` 短暂 `undefined` | **保持上一次判定值**，不要立刻回退（否则闪一下） | X2、X3 |
| 4 | 冷会话且缓存缺失 | 列表行存在，但 `projectionsBySession[id].values.modelSelection` 缺失 | 返回 `commandcode`；可 `void ctx.sessions.refreshProjections(id)` 触发一次读（可选） | X4、`contract/sessions.ts:101-106` |
| 5 | 新建空白会话（还没跑过模型） | 投影存在但 `next === null && lastUsed === null` | 返回 `commandcode`（**这符合语义**：用户还没选模型） | E17、E30 |
| 6 | 主视图显示的是被寻址子代理会话 | 能读到该子会话自己的 `modelSelection`；但模型选择 RPC 不可用 | 只读，不回退；**不要**因此调用 `selectModel` | X6、X7 |
| 7 | 宿主没挂 `dsh-agent-loop`（`modelSelection` 单元未注册） | `summaryKeys()` 不含该键 → 永远 `undefined` | 返回 `commandcode` | E19、E20 |
| 8 | provider id 被改名/换成自定义 | 映射表未命中 | 返回 `commandcode`（exact-first；t3 验收要求的「名字含 opencode / commandcode」可作次选，仍未命中即回退） | F3 |
| 9 | 插件比 `api-session-controller` 更早激活 | `ctx.sessions` 为 `undefined` | 路径 A 不受影响；路径 B 靠 `inject` 不激活而非抛错 | X8、E33 |
| 10 | 代码抛错（快照形状变化、`values` 为 null 等） | 渲染中断 | 全部包在 `try/catch`，异常 → `commandcode` | —— |

**同步方式（明确结论）**：

- 用**订阅**，不要轮询：
  - 路径 A：`props.useSessions(selector)`（uSES，选择器返回原始值即可）
  - 路径 B：`ctx.sessions.list.subscribe(sync)`（返回取消函数，放进 `ctx.effect`）
  - 路径 C：`face.subscribe(listener)`
- 列表 store 在**任何**投影 store 变化时都会重建快照（`manager.ts:318-330` 的 `subscribeAny` → `notifier.markDirty()` → `buildListSnapshot()`），所以订阅 `list` 就能覆盖「模型切换 / 重连 / 列表增删」三类事件。
- 现有插件的 30 秒 ticker 与「当前 provider」是两件事：**provider 判定不要塞进 ticker**（会有一帧延迟且浪费），ticker 只消费 `detectedService`。

---

## 风险与版本边界

**版本边界**

- 全部证据取自 **0.2.2-rc.5**；插件 `engines.dsh` 是 `>=0.2.0 <0.3.0-0`。0.2.0–0.2.1 未逐版核对，`projectionsBySession` / `mainView` / `modelSelection` 的 wire 形状按 rc.5 记录。
- `modelSelection` 的 **`stateVersion: 3`**（`model-selection.ts:74`）；跨会话持久化缓存也带版本（`F2` 里 `"ver": 3`）。若宿主升版改了 `lastUsed`/`next` 形状，`selection.provider` 读取会退化为 `undefined` → 自动回退，不会崩。
- `wire.summary` 是注册期事实，但它只决定「**列表行**是否携带」：当前会话一旦被打开（主视图必然 retain → `open()` → follow 基线 + control 帧），其 `projectionStore` 仍会被 `seed()`/`apply()` 填上**全部客户端可见键**（E25、E26），所以路径 A/B 对「当前会话」依然有效。若未来 `modelSelection` 改成 `summary: false`，受影响的只有**冷会话**（未打开的行拿不到），路径 C 完全不受影响——这也是「路径 C 值得保留为一行兜底」的理由。

**内部 API 风险（按等级）**

| 依赖 | 等级 | 风险 | 缓解 |
|---|---|---|---|
| `useSessions` 标准 props | A | 低（文档 + slot 目录都列了） | —— |
| `ISessions.list` / `SessionListState` | A | 低（导出类型 + JSDoc） | —— |
| `retainedBy.mainView > 0` 选「当前会话」 | B | 中：约定未写进插件文档，但 ui-session/ui-layout/ui-open-in-app/ui-workspace/ui-settings-general 都在用；**改了会同时影响宿主自己的标题与快捷键** | 判不出就回退；不要把「唯一当前会话」当成强保证（并行会话/侧栏 tab 场景下可能多于一行，`find` 取第一个即可） |
| `projectionsBySession[id].values.modelSelection` | B | 中：字段是本仓自用；`values` 的键集随宿主注册变化 | 双重可选链 + `try/catch`；失败回退 |
| `binding().session.projections.faceOf(key)` | A | 低（导出类型），但依赖会话已被 retain | 有 `binding` 才用 |
| provider id 字符串 `opencode-go` / `commandcode-goat` | 配置事实 | 中：用户可在 `cordis.patch.yml` 改名 | 集中一张映射表 + 回退；**只做精确匹配，不做前缀猜测**（t3 的验收里写「provider 名含 opencode / commandcode」，实现时按该验收放宽，但要保留 exact-first） |
| `catalog.default`（`remote.session.modelCatalog`） | A | 语义陷阱：会随用户最近一次选择漂移 | 只作提示，不替代回退规则 |
| `localStorage['dsh.sessions.current']` | C | 高：私有键、无变更通知、多标签可能不同步 | **不实现**；若要实现必须 `try/catch` 且只用于第一帧 |

**未验证项 / 建议的后续验证**

1. **浏览器运行态未验证**：本次未在真实页面里跑通（`http://127.0.0.1:3080/` 返回 `401 dsh web authentication required`，需要页面 URL 里的令牌；调研按只读边界未处理凭据）。建议 t3 落地后，在真实侧栏用「切换会话模型 → 观察 provider 自动跟随」验证一次。
2. **`retainedBy.mainView` 在「右侧栏 chat tab / 被寻址子代理」下的计数**未实测；代码上 `replaceMain` 是唯一生产者（E13），语义应为「主视图当前会话」，但建议真实页面复核一次。
3. **`next` 与 `pending` 的时序**：用户刚切换模型、尚未发起请求时 `next` 已更新（`model/selection` 事件），此时判定为「将要使用」的 provider——这正是「默认跟随」想要的语义；`lastUsed` 只在从未选择过时兜底。
4. 若最终选择**不新增任何 inject**（只走片段 2），t3 里「默认 provider」的一切逻辑都是组件级；ticker 需要从组件 `useEffect` 里接收 `detectedService`，请确认侧栏折叠（rail 态）时 footer 组件确实仍挂载（现有实现折叠态是可点击真按钮，应成立；未实测）。
