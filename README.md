# dsh-opencode-status

OpenCode GO 与 Command Code 用量面板插件（DeepSeek Harness）：侧栏常驻极简单行胶囊按钮，点击即打开用量面板，在同一个面板里切换服务商，查看 5h 滚动窗口、周窗口、月窗口的剩余额度与重置倒计时，并可手动刷新或进入独立设置视图。

## 支持的服务

| 服务商 | 默认 Base URL | 凭据引用 | 额度口径 |
| --- | --- | --- | --- |
| **OpenCode GO** | `https://opencode.ai/zen/go` | `OPENCODE_GO_API_KEY` | 5h / 周 / 月三个窗口只有百分比 |
| **Command Code** | `https://api.commandcode.ai` | `COMMANDCODE_GOAT_API_KEY` | 5h / 周按 credits 的 used / cap；月按套餐额度 + 实时 credits 余额 |

- **OpenCode GO**：读 `{baseUrl}/v1/usage`，上游只返回 rolling / weekly / monthly 的整数百分比，没有 USD 余额或 credits 接口（[anomalyco/opencode#10448](https://github.com/anomalyco/opencode/issues/10448) 仍 open）。因此该服务商界面只展示「剩余额度 / 可用百分比」，不编造金额余额。
- **Command Code**：读 API 根上的三个只读端点 `GET /alpha/billing/credits`、`GET /alpha/billing/subscriptions`、`GET /alpha/usage/summary`。
  - 5h 与周窗口来自 `windowLimits.{fiveHour,weekly}` 的 `used` / `cap`（单位 credits，实时值）与 `resetAt`，`exceeded: true` 时该窗口显示为限流状态。
  - 月窗口来自套餐（`planId`）的名义月上限——名义值取自插件内置的 `planId → credits` 对照表（未知 `planId` 不猜，直接用实测值），并用 `usage/summary` 的已用 credits 与 `billing/credits` 的剩余 credits 交叉核对：偏差 ≤5% 用名义值，>5% 改用实测值并给出 `MONTH_CAP_LIVE` 提示；拿不到 `usage/summary`（或实测值恰为 0，例如周期刚重置）时无法核对，仍用名义值出百分比但标注 `MONTH_CAP_UNVERIFIED`，不会把月窗口判成不可用；计费周期开始 10 分钟内两边可能还没对齐，此时先不输出月百分比（`PERIOD_FLIP_GUARD`）。
  - 月窗口下方补一行「套餐月额度 N credits · 剩余 M」，这是 credits 余额/额度，不是金额估算。端点不可用时按端点降级：credits（额度来源）失败时三个窗口一起显示「数据不可用」，subscriptions 失败只丢套餐名与月重置时刻，usage/summary 失败只改月已用量的推算方式；每种情况都带稳定提示码，不会整体失败。

## 功能特性

- **服务商切换**：用量视图顶部的分段控件（`radiogroup` 语义，两个真按钮，键盘可达）在 OpenCode GO 与 Command Code 之间切换，切换后立即按新服务商拉取数据；未配置密钥的一侧按钮带小圆点提示，避免切过去才发现没密钥。
- **默认跟随当前会话模型**：首屏默认取「当前会话当前模型所属服务商」，判定不出时用 Command Code（详见下方「默认策略」）。用户手动切换后按用户选择，不再被推断覆盖。
- **点击打开用量面板**：侧栏常驻按钮（`● Command Code · 月剩余 70%`，名称随当前服务商变化）点击后打开的是用量面板（默认用量视图），不再是只弹出连接配置表单；按剩余额度着色（>50 正常、>20 警告、其余错误），rail 模式下同样是可点击的真按钮。
- **固定底部操作条**：
  - `↻ 刷新`：通过 `POST /api/opencode-status/sync`（带当前 `provider`）绕过 30 秒缓存，强制重新拉取当前服务商的剩余额度；刷新期间按钮禁用并显示旋转与「刷新中…」，完成后面板与侧栏数值同步更新，失败时在面板内显示错误文案而不是静默。
  - `⚙ 设置`：进入面板内的独立连接设置视图，可随时 `← 返回用量`。
  - 右侧显示相对时间「上次同步 12s 前」（刚刚 / Ns 前 / N 分钟前 / N 小时前 / N 天前），绝对时刻 HH:MM:SS 保留在 `title`；同步数据超过 2 分钟追加「· 可能已过期」并用警告色，避免把旧额度当成实时值。
- **3 维度用量行**：主百分比只给剩余额度，进度条条长与它同源（条长 = 剩余占比，条色 = 剩余档位），「已用」放在 `title` 与 `aria-valuetext` 里，同一行不再重复表达同一个数字；窗口状态非 `ok` 时给出可见提示。
  - **滚动窗口 (5h)**：`剩余 70% · ⏱ 4h20m`
  - **周窗口**：剩余 % + ⏱ 重置倒计时
  - **月窗口**：剩余 % + ⏱ 重置倒计时（Command Code 追加 credits 说明行）
  - 面板头部只显示连接状态（`已连接` / `异常`），不再给「最紧张」摘要——哪个窗口最紧，看三条进度条一眼就知道。
- **可访问性与键盘交互**：
  - 面板是 `role="dialog"`，`aria-label` 随视图与当前服务商切换（「<服务商> 用量」/「<服务商> 连接配置」，服务商名如 `OpenCode GO`、`Command Code`）。
  - `Esc` 关闭面板；`Tab` 在面板内首尾循环；打开时焦点移入面板，关闭（含 Esc）后归还到打开前的触发按钮，点击面板外关闭时不抢焦点。
  - 面板允许点击外部关闭，属非模态对话框，因此**不声明** `aria-modal`。
  - 每个窗口的进度条是 `role="progressbar"`，带 `aria-valuemin` / `aria-valuemax` / `aria-valuenow`（取整剩余额度）与 `aria-valuetext`（「剩余 X%，已用 Y%，档位」）；数据不可用时只报「数据不可用」，不给数值。
  - 低额度除颜色外还有文字徽标（`⚠ 即将耗尽` ≤20%、`⚠ 偏低` ≤50%），色觉障碍与灰度截图也能读出档位。
  - 面板宽度为 `min(360px, calc(100vw - 24px))`，窄窗口（<372px）不再右侧溢出。
- **连接设置视图**（按服务商分组）：两组「Base URL + API Key」分别对应 OpenCode GO 与 Command Code，保存只提交当前这一组，不会顺带改另一个服务商的配置；未配置（`mode === 'needs_config'`）时面板直接显示设置视图；保存成功后自动回到用量视图；「取消」丢弃未保存的编辑并关闭面板。密钥分别存入宿主凭据库（`OPENCODE_GO_API_KEY` / `COMMANDCODE_GOAT_API_KEY`），API 响应只回 `••••` 掩码。数据口径说明放在此视图底部，不占用用量视图。
- **220ms 悬浮微卡**：鼠标悬停常驻按钮 220ms 后在面板关闭且连接正常时出现，展示「当前服务商 用量」标题 + 最近同步时间（相对时间）、三个窗口的紧凑行（名称 / 剩余 % / ⏱ 重置倒计时 / 细进度条）与底部「点击查看详情」；纯展示卡片，不拦截按钮点击。
- **缓存与刷新**：服务端 30 秒缓存 + 客户端 30 秒自动刷新。缓存按 `provider|baseUrl|keyRef` 隔离：两个服务商各占一份，来回切换不会互相覆盖仍在有效期的结果；改动地址或凭据名后下一次读取立即重新拉取。自动轮询是插件级单例：插件激活时安装一次，侧栏按钮组件卸载（侧栏收起、布局切换）不会停表，只有插件被卸载 / 热替换时才随生命周期释放；页面隐藏期间保留 ticker、由浏览器自行节流，恢复可见时立即补拉一次。打开面板、切换视图不会额外探测上游，手动刷新是唯一绕过缓存的入口。
- **额度口径按服务商区分**：OpenCode GO 只有百分比（上游无余额接口），Command Code 有 credits 的 used / cap 与套餐月额度。两个服务商的百分比都由宿主统一取整并钳制到 0–100，同一窗口的剩余与已用恒和 100；界面不会给 OpenCode 编造 credits 或金额，也不会把 Command Code 的 credits 说成金额。

### 默认策略

首屏与「换会话」时决定看哪个服务商的用量：

1. **用户手选优先**：在用量视图顶部切换过服务商后，本次页面会话内不再被推断结果覆盖。手选值会写入 `localStorage` 的 `dsh-opencode-status.provider`（只记用户显式选择，不记推断结果；`localStorage` 不可用时静默跳过），**首屏也会优先读这个键**——页面重新加载后仍记得上次的手选，并把它当作「已钉住」，不再被会话模型推断覆盖。想重新跟随会话模型，在面板里再点一次另一个服务商，或在设置里清掉该项。
2. **否则跟随当前会话模型**：通过槽位标准 props 的 `useSessions` 读「主视图会话」（`retainedBy.mainView > 0`，与宿主 `ui-session` 同规则）的 `modelSelection` 投影，取 `next ?? lastUsed` 的 `provider`。只认 `opencode-go → OpenCode GO`、`commandcode-goat → Command Code`；同时按名字含 `opencode` / `commandcode` 放宽，便于在配置里改名后仍能识别。
3. **判定不出时用 Command Code**：无会话、会话列表未就绪、投影缺失（宿主没挂会话投影）、重连期间投影被清空、`useSessions` 不可用时，一律回退到 Command Code。

推断走订阅（会话列表 / 投影变化时重算），不轮询；重连清空投影的窗口里保留上一次判定值，避免面板闪一下。整套推断包在 `try/catch` 里静默降级，读不到就回退，绝不阻塞渲染。

## 安装与更新

### 兼容性（DSH 0.4.0-rc.1）

- 本版本（`0.7.x`）面向 **DeepSeek Harness 0.4.0-rc.1**；`package.json` 通过 `engines.dsh: "^0.4.0-rc.1"` 声明有界兼容范围（等价于 `>=0.4.0-rc.1 <0.5.0-0`，上界带 `-0` 显式排除 0.5.0 的预发布版）：接受 `0.4.0-rc.1`、`0.4.0` 与后续的 `0.4.x`，拒绝 `0.5.0-rc.1` 等 `0.5.0` 预发布版及 `0.5.0`。下界必须带 prerelease 后缀（`^0.4.0` 会拒绝 `0.4.0-rc.1`）。已按 DSH 0.3.0-rc.2 至 0.4.0-rc.1 的升级指南与 0.4.0-rc.1 安装目录源码核实所用宿主接口；本次未重启宿主，实际装载与面板 UI 待重启后人工复验。
- `0.7.0` 不再声明支持 DSH 0.3.x：仍在使用 DSH 0.3.x 的用户请留在 `0.6.0`，升级 DSH 到 0.4.0-rc.1 后再升级本插件。0.4.0-rc.1 兼容审计确认本插件未命中破坏面，只是 `engines.dsh` 声明不覆盖当前运行时。
- DSH 0.2.x 起移除了旧的插件配置注册接口，改为读取插件导出的 schemastery `Config`：地址与凭据名字段声明为 `volatile`，由宿主生成配置表单并以 live ref 传入 `apply(ctx, config)`；0.4.0-rc.1 仍沿用这条路径。因此 `0.1.x` 及更早版本在新宿主上无法激活；在 DSH 0.4.0-rc.1 上请使用 `0.7.0`。
- 升级方式：先把 DSH 升级到 0.4.0-rc.1，再执行下面的安装命令（默认拉取 `@latest`），然后重启 `dsh web`。Base URL 会以插件配置写入当前 profile 的 `cordis.patch.yml`，API Key 仍保存在宿主凭据库，无需迁移。

### 1. 官方 npm 安装（推荐）

```sh
dsh plugin --profile web add dsh-opencode-status
```

### 2. GitHub 仓库直接安装

```sh
dsh plugin --profile web add github:j2st1n/dsh-opencode-status
```

> **说明**：
> - 无需指定版本号，默认拉取 `@latest` 最新版本；
> - 请使用 `0.7.0` 及以上版本（支持 DSH 0.4.0-rc.1）；`0.6.0` 的 `engines.dsh` 只匹配 DSH 0.3.x，`0.5.0` 及更早版本只匹配 DSH 0.2.x，均无法在 0.4 上激活；
> - 安装后重启 `dsh web` 即可立即生效。

### 3. 卸载

```sh
dsh plugin --profile web remove dsh-opencode-status
```

## 配置

点侧栏常驻按钮打开用量面板，再点面板底部「⚙ 设置」进入连接设置视图；未配置时面板会直接显示设置视图。设置视图里两个服务商各有一组独立配置，保存只作用于点击「保存并连接」的那一组：

| 服务商 | Base URL 默认值 | Base URL 环境变量（仅未持久化时生效） | API Key 凭据引用 |
| --- | --- | --- | --- |
| OpenCode GO | `https://opencode.ai/zen/go` | `OPENCODE_BASE_URL` | `OPENCODE_GO_API_KEY` |
| Command Code | `https://api.commandcode.ai` | `COMMANDCODE_BASE_URL` | `COMMANDCODE_GOAT_API_KEY` |

- **Base URL**：Command Code 的地址填主机根即可（`https://api.commandcode.ai`）；误填 `/provider/v1` 或 `/alpha` 后缀会被忽略。
- **API Key**：粘贴对应服务商的 Key（也可直接写进上表的环境变量/宿主凭据库）。
- 保存成功后自动回到用量视图，并按该服务商重新拉取用量；「取消」丢弃未保存的编辑并关闭面板，重新打开时表单从已保存配置重新渲染。

配置存储方式（DSH 0.4.0-rc.1）：
- **Base URL 与凭据名**属于插件 `Config` 的 `volatile` 字段，两套分别落盘：`opencodeBaseUrl` / `opencodeKeyRef` 与 `commandcodeBaseUrl` / `commandcodeKeyRef`；配置里另有一个 `provider` 字段作为面板与路由的默认数据源（请求上的 `?provider=` 只临时覆盖、不落盘，设置页保存时才会写入它）。修改时通过宿主的 settings 服务写回当前 profile 条目（`opencode-status`），重启后依然生效；宿主未提供 settings 服务时，改地址会返回明确的错误响应，插件不会崩溃。
- **API Key** 只写入宿主凭据库（分别引用 `OPENCODE_GO_API_KEY` 与 `COMMANDCODE_GOAT_API_KEY`），HTTP 响应仅返回 `••••` 加尾 4 位的掩码提示，不回传明文。
- **兼容旧配置**：旧版的单 provider 字段 `baseUrl` / `keyRef` 仍然可读，只作为 OpenCode GO 的别名。只有旧字段被改过、且没有任何新式字段的旧条目才会被映射回 OpenCode GO，老用户的地址与凭据名保持不变。配置里完全没有 provider 信号时按凭据兜底：只配了 `OPENCODE_GO_API_KEY` 一个 Key 的老用户仍留在 OpenCode GO，其余（两个都配或都没配）落到默认的 Command Code。旧版客户端（不认识 `provider`）提交的保存请求仍只写旧字段，不会把用户刚选好的服务商改回 OpenCode GO。
- 状态缓存命中时会校验 `provider`、baseUrl 与 keyRef，因此在设置页改动配置后，下一次读取立即生效，无需等待 30s 缓存过期。

## 安全说明

- 出站目标只有这两个上游（每个 provider 的 Base URL 可在设置里改，但仍是「由 provider 决定的只读 GET」）：`https://opencode.ai/zen/go`（`GET /v1/usage`）与 `https://api.commandcode.ai`（`GET /alpha/billing/credits`、`/alpha/billing/subscriptions`、`/alpha/usage/summary`），均为只读 `GET` + `Authorization: Bearer <凭据库中的 Key>`；不回传任何上游响应体到界面或日志。`alpha` 前缀是官方 CLI 内部使用的接口，不属于公开稳定 API，字段可能变更，插件按缺失降级而不是报错。详见 [SECURITY.md](./SECURITY.md)。
- 默认部署只监听本机 loopback，所有响应带 `Cache-Control: no-store`；绑定其它地址时（`--host` / 反代），写请求是否放行取决于 bind 地址白名单与 `connection.trustedHosts`。
- `GET` 与 `PUT` / `POST` 共用同一套 Host/来源防护，读路径同样会拒绝 DNS rebinding（攻击者页面无法读取配额、`baseUrl` 或密钥掩码）：
  - **Host 白名单**：Host 必须可解析，且 hostname 属于 loopback（`localhost`、`[::1]`、`127/8`）、等于监听器 bind 地址（`ctx.webServer.host`），或命中 `ctx.get('connection')?.trustedHosts`；宿主提供官方 `isTrusted(req)` 时直接采用其结论；
  - 请求带 `sec-fetch-site: cross-site` 时直接拒绝；
  - 带 `Origin` 头时必须是同一 authority（Host 的默认端口按 Origin 的 scheme 归一化，对齐 `isSameAuthorityOrigin`），否则返回 `403 FORBIDDEN`，且不会读取或写入凭据与配置。
- 写请求在上述防护之外还要求 `content-type: application/json`（允许 `charset` 参数），不满足时返回 `415 UNSUPPORTED_MEDIA_TYPE`（与宿主 `client-connection` 语义一致）。
- 不支持的方法仍返回 `405`（先于来源判定）。
- 请求体上限 64KB，超出返回 `413`；JSON 解析失败返回 `400`（错误码 `INVALID`）；`provider` 只接受 `opencode` / `commandcode`，其它值返回 `400`。
- API Key 只在宿主凭据库中保存，HTTP 响应仅回传尾 4 位掩码；上游错误只暴露 `code` / `message` / `status` / `endpoint`，不含请求头或响应体。
- **残余风险**：端点只做来源校验，不做浏览器会话鉴权，同机进程仍可直接访问 loopback 端点；后续可把操作迁到带鉴权的 `/api` RPC（复用宿主 `connection.admit` 的 Peer 鉴权）。

## License

[Apache-2.0](./LICENSE)
