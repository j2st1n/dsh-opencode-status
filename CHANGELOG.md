# Changelog

## 0.7.0

- **DSH 支持范围改为 `^0.4.0-rc.1`**：`engines.dsh` 从 `^0.3.0-rc.2` 改为 `^0.4.0-rc.1`（等价 `>=0.4.0-rc.1 <0.5.0-0`；下界带 prerelease 后缀才能匹配运行版本 `0.4.0-rc.1`，接受 `0.4.0` 与后续 `0.4.x`，拒绝 `0.5.0` 的预发布与正式版）。按 DSH 0.3.0-rc.2 至 0.4.0-rc.1 的升级指南与 0.4.0-rc.1 安装目录源码核对：本插件使用的 `webServer.register`/`host`/`protocol`、`credentials` 的 `resolve`/`describe`/`set`/`unset`、`settings.update`、schemastery `Config` 的 `volatile` 字段，以及客户端的 `__ModuleLoader__.load`、`slots`、`useSessions`/`modelSelection` 投影仍兼容，未命中破坏面，无运行时代码改动。本次未重启宿主，实际装载与面板 UI 待重启后人工复验。
- **兼容声明改为仅面向 DSH 0.4.x**：`0.7.0` 不再声明支持 DSH 0.3.x，仍在使用 DSH 0.3.x 的用户请留在 `0.6.0`。因支持范围跨 minor 切换，按 0.x 的 semver 约定升 minor；版本号同步升至 `0.7.0`（`package.json` / `package-lock.json` / 客户端文件头）。
- README 兼容性小节与 `test/index.test.js` 的 `engines.dsh` 断言改用新范围，并校验 README/CHANGELOG 与新声明一致；`node --test` 121/121 通过。

## 0.6.0

- **DSH 支持范围改为 `^0.3.0-rc.2`**：`engines.dsh` 从 `>=0.2.0 <0.3.0-0` 改为 `^0.3.0-rc.2`（下界带 prerelease 后缀，才能匹配运行版本 `0.3.0-rc.2`；接受 `0.3.0` 与后续 `0.3.x`，拒绝 `0.4.0`）。0.3.0-rc.2 升级审计确认本插件未命中破坏面，只是版本声明过窄；已重启确认插件装载（`fiberPhase=active`）。
- **不再声明支持 DSH 0.2.x**：仍在使用 DSH 0.2.x 的用户请留在 `0.5.0`，先升级 DSH 再升级本插件。由于 DSH 支持范围收窄，按 0.x 的 semver 约定升 minor；版本号同步升至 `0.6.0`（`package.json` / `package-lock.json` / 客户端文件头）。此前 DSH 0.3 适配只改了 `engines.dsh`，漏了版本号与文档，本次补齐。
- README 兼容性小节与 `test/index.test.js` 的 `engines.dsh` 断言改用新范围；无运行时代码改动，`npm test` 121/121 通过。

## 0.5.0

- **新增 Command Code 支持，与 OpenCode GO 并存于同一个用量面板**：
  - 宿主端把数据源抽成 provider 适配层（`opencode` / `commandcode`），路由与缓存只消费归一化后的 `rolling`(5h) / `weekly`(周) / `monthly`(月) 三窗口状态。OpenCode 仍读 `GET {baseUrl}/v1/usage`；Command Code 读 API 根上的三个只读端点 `GET /alpha/billing/credits`、`GET /alpha/billing/subscriptions`、`GET /alpha/usage/summary`。
  - Command Code 的 5h 与周窗口取 `windowLimits.{fiveHour,weekly}` 的 `used` / `cap`（credits 单位，实时值），`exceeded: true` 映射为 `rate-limited`；月窗口按 `planId` 的名义月上限出百分比，并用 `usage/summary` 已用 credits 与 `billing/credits` 剩余 credits 交叉核对：偏差 ≤5% 用名义值，>5% 改用实测值并写 `MONTH_CAP_LIVE`；计费周期开始 10 分钟内先不输出月百分比（`PERIOD_FLIP_GUARD`）；未知 `planId` 写 `PLAN_UNKNOWN` 并退回实测上限。
  - 三端点并行请求、**按端点降级**：额度来源（credits）失败时三个窗口一起降级为「数据不可用」但仍返回结构化状态；subscriptions 失败只丢套餐名与月重置时刻；usage/summary 失败只改月已用量口径。任一情况都写稳定 warning code，不整体抛错。
  - 百分比口径：OpenCode 沿用上游 percent；Command Code 由 `round((1 - used/cap) * 100)` 得剩余、再派生已用，同一窗口剩余与已用恒和 100。两者都经宿主取整并钳制到 0–100。
- **路由参数与缓存隔离**：`GET /api/opencode-status`、`GET /api/opencode-status/config` 接受 `?provider=` 临时切换数据源，`POST /api/opencode-status/sync` 接受 query 或 body 的 `provider`，`PUT /api/opencode-status/config` 用 `body.provider` 决定本次保存作用于哪个 provider；非法值统一 `400 INVALID`。状态缓存改为按 `provider|baseUrl|keyRef` 分键（容量上限 8，正常使用最多 2 条），切换 provider 立即重新拉取，切回仍是有效期的旧 provider 直接复用其那份结果；「上次同步」时间也按同一键隔离，不会被另一个 provider 的时间串台。
- **客户端 provider 切换**：用量视图顶部新增分段控件（`radiogroup` 语义、两个真按钮、键盘可达），未配置密钥的一侧带小圆点提示；切换时清空旧 provider 的窗口数据避免串台，并按新 provider 重新拉取。footer 按钮、悬浮微卡、面板标题与 `aria-label` 都跟随当前 provider 名称（响应 `label` 为权威，本地表只做服务端不可达时的兜底）。
- **默认跟随当前会话模型所属服务商**：首屏（footer 与面板共用的 `useDetectedProvider`）通过槽位标准 props 的 `useSessions` 读主视图会话（`retainedBy.mainView > 0`）的 `modelSelection` 投影，取 `next ?? lastUsed` 的 `provider`，只认 `opencode-go → opencode`、`commandcode-goat → commandcode`，并按名字含 `opencode` / `commandcode` 放宽；**任何其它值 / 读不到 / 列表未就绪 / 无会话 / 重连期间投影被清空 / 异常一律回退 Command Code**。全程 `try/catch` 静默降级；走订阅而非轮询，重连清空投影的窗口里保留上一次判定值，避免面板闪回。
- **手选优先并持久化**：用户手动切换后本次页面会话内不再被推断覆盖；手选值另存 `localStorage`（键 `dsh-opencode-status.provider`，只记用户显式选择；`localStorage` 不可用时静默跳过）。首屏判定顺序为「手选记忆 > 会话投影推断 > Command Code 回退」，因此页面重新加载后会先恢复上次手选并视为已钉住，只有没有记忆时才按会话模型推断。
- **设置视图按服务商分组**：一次 `GET /config` 返回两套 provider 视图（含各自 `baseUrl` / `keyRef` / 密钥掩码与 `configured` 状态），设置视图据此渲染两个分组，保存只提交本组（`body.provider`），不会顺手改另一个服务商的配置；月窗口在 Command Code 下追加「套餐月额度 N credits · 剩余 M」说明行，OpenCode 不追加（口径不同，不能一概而论）。
- **兼容旧配置与旧客户端**：旧版单 provider 字段 `baseUrl` / `keyRef` 仍可读，只作为 OpenCode GO 的别名；只有「旧字段被改过且没有任何新式字段」的旧条目才映射回 opencode，老用户的地址与凭据名保持不变。旧客户端（body 无 `provider`）的 PUT 仍只写旧字段、不改 `provider`，避免浏览器缓存里的旧版把用户刚选好的 provider 悄悄改回 opencode。新用户未显式配置时默认 `commandcode`。
- **错误口径结构化**：上游状态映射为稳定错误码（`AUTH_FAILED` / `UPSTREAM_FORBIDDEN` / `NOT_FOUND` / `RATE_LIMITED` / `GATEWAY_ERROR` / `UPSTREAM_REJECTED` / `TIMEOUT` / `NETWORK_ERROR`），响应只暴露 `code` / `message` / `status` / `endpoint`，不含请求头或上游响应体（上游可能回显凭据或账号标识）。
- **文档与版本**：README 新增「支持的服务」与「默认策略」两节，修正 0.4.x「上游只提供百分比、没有余额接口」的一概而论（该结论只对 OpenCode 成立，Command Code 有 credits 余额与套餐上限）；SECURITY 补出 `api.commandcode.ai` 的 `/alpha/*` 只读 GET、Bearer 凭据与「alpha 属官方 CLI 内部接口、字段可能变更、插件按缺失降级」的边界，既有围栏说明未改；`package.json` 版本升至 `0.5.0`，`description` / `keywords` 覆盖 Command Code。
- **测试**：`npm test` 121/121 通过（0.4.9 基线 46，新增 75）。新增覆盖 commandcode 三端点归一化与 credits 口径、百分比互斥取整、超额映射、5% 容差与 `MONTH_CAP_LIVE`、周期翻转保护与 10 分钟边界、单端点降级与稳定 warning code、结构化错误不含密钥、`?provider=` 覆盖与缓存隔离、`POST /sync` 的 query/body provider 与非法值 400、`GET /config` 两套视图、旧配置与旧客户端 PUT 兼容、`PUT` 带 provider 落盘、Base URL 误填后缀纠正、`needs_config` 按 provider 提示，以及客户端侧的 provider 名映射、会话投影推断与回退、手选记忆优先、切换状态机与围栏不回归。另补跨厂商凭据围栏（`CROSS_VENDOR_BASEURL` / `CROSS_VENDOR_KEYREF`，解析层 + 写入层双层校验，变异自检确认可杀死）、`cacheKey` 的 provider 隔离维度（环境变量共享网关场景）、宿主异常文本不回显绝对路径。

## 0.4.9

- 文档同步：`SECURITY.md` 新增来源围栏说明——各路由以 `kind: 'exact'` 注册会绕过宿主 `/api` 前缀准入，插件自补等价围栏（Host 白名单、拒绝 `Sec-Fetch-Site: cross-site`、Origin 同 authority），伪造来源返回 403；写请求另加 `application/json` 校验且在解析请求体之前拦截。同时说明围栏在宿主 `ctx.get('connection')` 返回 `null` 时回退到本地等价实现并仍拒绝不可信来源（有回归用例覆盖），并明确边界：只防浏览器来源与 DNS rebinding，不防同主机其他进程。

无代码改动。

## 0.4.8

- **修复折叠 rail 下悬停微卡被侧栏裁切**：侧栏折叠后 `.sidebarCol` 带 `overflow: hidden`，36px 宽的 rail 触发器会让绝对定位卡片被挤扁再裁掉。现在折叠态先量触发器位置，改用 `position: fixed` 把 236px 宽卡片放到图标上方并夹在视口内；折叠/展开切换时按当前几何重新量测，拿不到矩形时回落到兜底坐标。展开态仍为触发器上方绝对定位。卡片另加 `maxHeight: min(320px, 60vh)` + `overflowY: auto` 作兜底（卡片 `pointerEvents: 'none'`，滚轮到不了它，仅在极端矮视口下触发裁剪）。
- 窗口数据为空时微卡显示「暂无窗口数据」，不再渲染空行。
- **修复来源围栏在宿主 `connection` 为 `null` 时抛 `TypeError`**：`ctx.get('connection')` 在真实宿主返回 `null`（不是 `undefined`），旧判定 `!== undefined` 会读 `null.isTrusted` 抛错，被包成 500 并回传内部错误文本——伪造 Host 的请求既没被 403 拦截又泄漏了错误信息。现改为 `!= null`，缺失 connection 时正确回退本地围栏并返回 403；新增回归用例覆盖「伪造 Host → 403」与「环回 → 200」的对照。
- 测试补充折叠/展开悬停卡片定位、`connection` 为 `null` 的围栏回归等用例；`npm test` 46/46 全绿。
- 清理注释中的本机绝对路径（一次性验证脚本改写为「手工验证，未入库」），不涉及代码逻辑。

## 0.4.7

- **修复悬浮微卡三条进度条长度不可比**：右侧「百分比」与「倒计时」两列原本是 `minWidth` 自适应，`⏱ 18d15h` 比 `⏱ 3h26m` 宽，会把该行进度条挤短——于是 99% 的条反而比 87% 的短，三条进度条的满格基准各不相同。现在两列改为固定宽度（标签 28 / 百分比 32 / 倒计时 50），三条进度条共用同一基准，长度可以直接横向比较。
- 进度条轨道对比度从 16% 提到 28%，能看清 100% 的边界位置。
- 移除标题旁的 `GO` 徽章：标题已经是「OpenCode GO 用量」，徽章属于重复。

## 0.4.6

- **移除「可用时长估算」**：按当前速率推算「还能撑多久」需要先累计 10 分钟采样、再与重置时间比较，实际信息量低于直接看进度条；功能整体删除，包括采样记录、`localStorage` 持久化、「采样中」状态与时长粗化。面板只保留剩余百分比与 `⏱` 重置倒计时。
- **移除头部「最紧张 <窗口>」摘要**：三条进度条并列时哪个窗口最紧一眼可见，摘要属于重复表达；头部只保留连接状态（`已连接` / `异常`）。
- 旧版本写入的 `dsh-opencode-status.eta-samples` 键会在插件激活时清理一次，不影响任何其他数据。
- 测试 56 → 42：删除估算与采样相关用例；轮询生命周期、可访问性、安全与竞态用例全部保留。

## 0.4.5

- **修复用量面板长期停在「采样中」、估算始终不出现的问题**：
  - 现象：面板三个窗口的估算位置长期只显示「采样中」，攒不出「约 X 后耗尽 / 可支撑到重置」；刷新页面或重启 DSH 后依旧如此，用户无法判断该等还是该重启。
  - 主因（采样停摆）：30 秒状态轮询原本建在侧栏按钮组件 `FooterEntry` 的挂载 `useEffect` 里——侧栏收起、布局切换导致组件卸载，或页面隐藏时 `clearInterval` 之后 `visibilitychange` 事件丢失，ticker 都不会再被重建，采样永久停止；面板读到的其实是冻结在 1–2 个内存样本的快照，而「采样中」这个状态本身（有样本但不足 3 个点、或首尾跨度不足 10 分钟）恰好掩盖了「轮询已经死了」。诊断时实测页面根本没有在按 30 秒轮询状态接口（7/7 探测直接穿透到上游），周 / 月窗口的 `resetAt` 与 `usedPct` 在真实数据里全程恒定。
  - 次因（`resetAt` 被误当作窗口重置）：`recordSamples` 原先用 `resetAt !== entry.resetAt` 判定「窗口已重置」并清空历史。但 5h 滚动窗口是滑动窗口，早先用量的过期会让重置时间不断前移——窗口根本没有重置——于是每次采样都清空历史，样本永远攒不到 3 个点。构造 `resetAt` 每 30 秒前移、`usedPct` 单调上升的 22 样本序列可 100% 复现同样的「采样中」。
  - 不是接口数据、也不是估算算法的问题：真实 24 条响应回放显示估算链路本身健康（每 5 个样本 +1% 的健康输入在第 21 个样本、跨过 10 分钟门槛后即给出「约 3h30m 后耗尽」）。
- **修复方式**：
  - 轮询提升为模块级幂等 ticker：`ensureStatusPolling` 只安装一次，footer 只幂等调用、组件卸载不再拆除，并随插件生命周期释放——`apply` 内改用 `ctx.effect(() => ensureStatusPolling())` 注册 disposer，插件 dispose / HMR 重载时 `clearInterval`、移除 `visibilitychange` 监听并复位状态，不再出现新旧 ticker 并存、每 30 秒发两次请求。页面隐藏期间保留 ticker（交给浏览器节流），恢复可见时立即补拉一次。
  - `recordSamples` 删除 `resetAt !== entry.resetAt` 清空条件，只按 `usedPct` 真实回落（`used < last.used`）清空历史，`resetAt` 仅更新基准。源码注释写明前提（同一窗口内 `usedPct` 单调不减）与已知漏检（重置恰好发生在两次轮询之间、且新窗口用量已超过旧值时不会清空），并明确不能改用 `resetAt` 兜底。同一 `fetchedAt` 去重与 60 分钟 / 每窗口 120 条上限保持不变。
  - 采样持久化到 `localStorage`（键 `dsh-opencode-status.eta-samples`，v2；每窗口最近 60 分钟、最多 120 条、按 `fetchedAt` 去重，只存窗口 id、`fetchedAt`、用量百分比与 `resetAt`，不含任何密钥或凭证），并按账号隔离：payload 带 `baseUrl` 与可获取时的密钥末四位掩码（不是密钥本身），恢复延迟到首个 status/config 身份响应，`baseUrl` 或双方已知末四位不匹配则整体丢弃并清除存储；运行时换 `baseUrl` / 换账号、设置保存与清除 Key 后立即作废旧历史。判据遵循「缺证据不下结论」：末四位晚到且相同只补写身份、不清历史；旧版 v1 无归属信息，整体丢弃不恢复。页面刷新与 DSH 重启后接着采样，不必再从 1 个点重新等满 10 分钟。
- **诚实性边界不变**：估算门槛与呈现规则一字未改——仍然要求样本 ≥3 个、首尾跨度 ≥10 分钟、速率 >0；速率为 0 / 剩余为 0 / `resetAt` 缺失或过期时该位置依旧完全不渲染，绝不补「--」「0m」占位。`estimateEta` / `etaView` 函数体与 0.4.4 逐字相同，「采样中」的文案与语义（只说明状态、不含任何数字）也保持原样；本次没有删掉「采样中」、没有放宽门槛、没有为了让数字出现而编造估算。
- 测试 49 → 56（48 → 55 个 `test()`，另 1 条文件级条目）：按修复契约反转了「`resetsAt` 变化即清空」的旧断言，把旧的轮询源码字符串断言改为可控定时器 + 可见性的运行时用例，并新增模块级 ticker 生命周期、`resetAt` 前移累积出估算、`usedPct` 回落清空、同一 `fetchedAt` 去重、`localStorage` 恢复与重载续采、v2 账号隔离（含「末四位晚到、同账号不清空」与「换账号整体丢弃」）等真实运行时回归；其余既有断言未改，`npm test` 56/56 全绿。
- 已知限制（均为 low，不影响本次修复）：持久化归属里的 `baseUrl` 按字符串精确比较，同一地址的不同写法（如结尾斜杠差异）会被判为换了账号并丢弃旧历史；轮询 disposer 是模块级共享函数、没有代际 token，正常 DSH「先 dispose 旧实例再 apply 新实例」的顺序不会触发问题，但旧实例的 disposer 迟到调用可能清掉新一代 ticker。

## 0.4.4

- **去掉面板内的两处重复**：
  - 状态行原本是「OpenCode GO 已连接」，而标题已经是「OpenCode GO 用量」，同一产品名在 40px 内出现两次；现在状态行只表达连接状态（「已连接」/「异常」）。
  - 头部「最紧张」摘要不再带百分比：该数字在对应窗口行已经出现一次（`最紧张 月窗口` + `月窗口 剩余 78%` 是同一个数），现在摘要只给判断，具体数值保留在悬停 `title` 里。
- 测试 49 保持全绿：更新 2 处头部摘要断言，并新增「该百分比只在窗口行出现一次」的反向断言。

## 0.4.3

- **修掉主面板的中英夹杂**：面板头部「最紧张」摘要此前复用了 `shortLabel`（`Weekly` / `Monthly`），而那是给 220px 悬浮微卡窄列准备的紧凑缩写。现在头部改用中文窗口名（`最紧张 月窗口 78%`），`shortLabel` 本身也改为 `5h` / `周` / `月`，两个位置都不再出现英文整词。
- **新增「采样中」提示**：已有采样点但还攒不够（少于 3 个点，或跨度不足 10 分钟）时，原本的位置显示「采样中」，`title` 说明已有几个点、跨了多少分钟。此前这种情况与「插件没加载」在界面上完全一样，都是空白，用户无法判断该等还是该重启。它只说明状态、不含任何数字，速率为 0 / 剩余为 0 / 重置过期时仍然完全不渲染。
- 面板头部标题在窄视口下可省略（`flexShrink:1` + ellipsis），把空间让给右侧摘要，避免中文全名撑破一行。
- 测试 48 → 49：新增「采样中 → 真实估算」的状态迁移用例与悬浮卡不显示采样提示的断言。

## 0.4.2

- **估算时长按两位有效数字粗化**：`<1h` 取 5 分钟、`1–10h` 取 30 分钟、`≥10h` 取 1 小时、`≥48h` 取 1 天（下限 5 分钟，不会出现「约 0m」）。上游只给整数 percent，量化误差会让 ETA 的真实区间比点值宽 2–3 倍，分钟级精度属于虚假精确；现在 `约 13h10m 后耗尽` 显示为 `约 13h 后耗尽`，`约 1h54m` 显示为 `约 2h`。
- 修复 220ms 悬停定时器在组件卸载时未清理的问题（原先可能在卸载后对已卸载组件 `setState`）。
- 修复底部操作条「刷新」按钮缺少 React `key` 导致的开发期警告。
- 测试 47 → 48：新增 ETA 粗化的四档边界用例与最小 5 分钟下限断言。

## 0.4.1

- 新增**按当前消耗速率的可用时长估算**：用量面板的窗口行在「剩余 %」与「⏱ 重置倒计时」之间给出「按现在的用法还能撑多久」。估算用最近的实测采样外推（只用首尾两点，不做回归），三种状态严格区分：
  - `约 13h10m 后耗尽`（警告色）：按当前速率会在窗口重置前用完；
  - `可支撑到重置`（中性色）：按当前速率能撑到重置，不再显示多余数字；
  - **完全不渲染**：样本不足（少于 3 个采样点，或首尾跨度不足 10 分钟）、速率为 0、剩余为 0、重置时间缺失或已过期时，该位置直接不出现，也不用「估算中」「--」之类占位凑数。
- 三条诚实性边界（本功能的定位是「仅供参考的描述」，不是预测）：
  1. **只基于页面打开期间的采样**：采样存在模块级内存里（每窗口最近 60 分钟、最多 120 个点，按 `fetchedAt` 去重），页面刷新或重启即清空，需要重新积累约 10 分钟才可能再次出现估算；不落盘、不上报、不做跨会话推断。
  2. **整数 percent 下估不出来就不显示**：上游只给整数百分比，最小窗口 10 分钟内 1%→2% 的量化误差会把 ETA 放大成很宽的区间（示例场景真实区间约 8h47m–26h20m，界面只能显示一个点值），所以样本或跨度不足时宁可不出数，也不给一个看起来精确的假时长。行内保留「约」字，`title` 写明「按最近 N 分钟的消耗速率估算（按当前速率），仅供参考」，全文不用「预计 / 将」这类预测口吻。
  3. **先与重置时间比较再下结论**：「可支撑到重置」与「约 X 后耗尽」是对比 `resetAt` 后的二选一（仅当 `etaMs < untilResetMs` 才判耗尽），不是两套独立文案；重置时间缺失或已过期时两者都不给。
- 重置安全：`usedPct` 回落或 `resetsAt` 变化视为窗口已重置，立即清空该窗口历史样本重新积累，避免算出负数或荒谬时长。
- 布局与可访问性：估算与「剩余 %」「⏱」同处一行且 `nowrap`，面板行高不变（实测 17px，有没有估算都一样）；「剩余 %」、档位徽标、估算、倒计时均 `flexShrink: 0` 不截断，只有窗口标签可收缩为 ellipsis；不改动进度条的 `aria-valuetext`，不新增行。
- 220ms 悬浮微卡**有意不展示**估算：外宽约 220px，一行塞不下「名称 / 条 / 剩余 / 估算 / 倒计时」五项，缩字号、砍进度条或截断文案都不可接受，因此宁可不显示（估算逻辑与面板共用同一套，只是呈现密度不同）。
- 纯前端实现：无新增依赖、无新增网络请求与端点，数据仍只来自既有的 30 秒轮询与手动刷新。
- 测试：42 → 47，新增 5 个真实运行时用例（估算 null 场景、时长文案短于/长于重置、采样去重/回落/`resetsAt` 清空、120 上限与 60 分钟裁剪、三态渲染与布局 props）；既有用例全部保留，唯一断言调整是把 F2 静态用例收紧为「采样先于落库」的结构断言。
- 版本号升至 `0.4.1`（`0.4.0` 的可访问性与信息设计改动见下一条）。

## 0.4.0

- 可访问性与键盘：用量面板从无语义裸容器改为 `role="dialog"`，`aria-label` 随视图变化（「OpenCode GO 用量」/「OpenCode GO 连接配置」）；`Esc` 关闭面板，`Tab` 在面板内首尾循环；打开时焦点移入面板（容器 `tabIndex: -1`），关闭（含 Esc）后焦点归还打开前的触发按钮，点击面板外关闭时不抢焦点（焦点留在用户新点的控件上）。面板允许点击外部关闭、属非模态，因此**不声明** `aria-modal`（WAI-ARIA 要求 `aria-modal=true` 时外部内容不可交互，而本面板没有 inert 实现，声明反而误导读屏）。
- 进度条语义化：每个窗口轨道改为 `role="progressbar"`，带 `aria-valuemin=0` / `aria-valuemax=100` / `aria-valuenow`（取整后的剩余额度）与 `aria-valuetext`（「剩余 X%，已用 Y%，档位」）；数据不可用时只给 `aria-valuetext="数据不可用"`，不输出 `aria-valuenow`。
- 告警不再只靠颜色：剩余 ≤20% 追加 `⚠ 即将耗尽`、≤50% 追加 `⚠ 偏低` 的文字徽标，并并入 `aria-valuetext`；颜色阈值与颜色逻辑一字未改，色觉障碍用户与灰度截图同样能读出档位。
- 信息去重与层级：
  - 窗口行主百分比只显示剩余额度，进度条条长与主百分比同源（条长 = 剩余占比，条色 = 剩余档位），「已用」降级到 `title` 与 `aria-valuetext`，同一行不再并列「已用 X% / 剩余 Y%」表达同一个数字。
  - 头部去掉与标题行重复的 host；「月剩余 N%」改为判断性摘要「最紧张 <窗口> N%」（取剩余最小的窗口），具体数字只保留在窗口行。
  - 免责说明（上游 `/v1/usage` 只提供百分比、界面不展示金额余额）移出用量视图正文，落到设置视图底部，用量视图只保留结论。
- 相对时间：底部操作条与悬浮卡的上次同步改为相对时间（刚刚 / 12s 前 / 3 分钟前 / …），绝对时刻（HH:MM:SS）保留在 `title`；同步数据超过 2 分钟追加「· 可能已过期」并用警告色，避免把旧额度当实时值。
- 倒计时图标：窗口行与悬浮卡的倒计时由 `↻` 改为 `⏱`，与刷新动作的 `↻` 区分，两个语义不再共用一个图标。
- 宽度自适应：面板宽度改为 `width: min(360px, calc(100vw - 24px))` + `maxWidth: calc(100vw - 24px)` + `boxSizing: border-box`；窄视口（<372px）不再右侧溢出，宽视口仍固定 360px。
- 数值规整：宿主对三个窗口与月度百分比的 used/remaining 统一取整并双侧钳制到 0–100，且由取整后的 used 反推 remaining，保证两者恒和 100（12.5 → 13/87，旧实现为 13/88）；上游拉取失败时不再前移「上次同步」，失败不会伪装成新鲜数据。
- 轮询策略：仍为 30 秒自动刷新；页面不可见（`document.hidden`）时暂停轮询，元素重新可见时立即补拉一次，避免后台空转和回到前台看到陈旧值；手动刷新仍是唯一绕过服务端 30 秒缓存的入口。
- 动效收敛：状态灯呼吸动画由无限循环改为进场一次（`ocPulse 1.2s ease-out 1 both`）并绑定 `fetchedAt`，只在数据真正更新时触发；`prefers-reduced-motion: reduce` 下禁用动画。
- 测试：用例从 36 增至 42，新增 dialog/`aria-label`/无 `aria-modal`、progressbar 数值语义、非颜色档位标记、免责说明位置、最紧张摘要、相对时间与过期提示、百分比规整（含 12.5 边界）等断言；原有用例（含安全、配置、竞态回归）全部保留，未削弱。
- 版本号升至 `0.4.0`；README 的功能特性与交互说明同步更新。`0.3.0` 已于 2026-11-08 单独发布，其改动不在本版本内重复。

## 0.3.0

- 重构点击交互：侧栏常驻按钮改为打开用量面板（默认用量视图），不再直接弹出连接配置表单；参考 dsh-cpa-status 的双视图范式。
- 用量面板新增固定底部操作条：`↻ 刷新` 通过 `POST /api/opencode-status/sync` 绕过 30 秒缓存强制重新拉取当前剩余额度（带 `content-type: application/json`，刷新期间按钮禁用并显示旋转 +「刷新中…」），完成后侧栏与面板数值同步更新；右侧固定展示「上次同步 HH:MM:SS」（取 `status.fetchedAt`）。刷新失败时在面板内显示错误文案，不再静默。
- 设置改为面板内的独立视图（Base URL + API Key），底部 `⚙ 设置` 进入、`← 返回用量` 退出；保存成功后自动回到用量视图。`mode === 'needs_config'` 时面板直接显示设置视图；「取消」保持 0.2.3 语义：丢弃未保存的编辑并关闭面板。
- 用量面板的三个窗口行同时给出已用 % 与剩余 %、重置倒计时和进度条；颜色按剩余额度阈值（>50 正常、>20 警告、其余错误）着色，与 cpa 的 QuotaBar 语义一致；窗口 `status` 非 `ok` 时给出可见提示。
- 重新设计 220ms 悬浮微卡：标题 + GO 标识 + 最近同步时间，三个窗口的紧凑行（名称 / 剩余 % / ↻ 重置倒计时 / 细进度条），底部「点击查看详情」；卡片为纯展示（无假按钮），并设置 `pointer-events: none` 不遮挡 footer 按钮的点击。
- 侧栏常驻按钮按剩余额度着色（>50 正常、>20 警告、否则错误），文案改为「月剩余 N%」摘要；rail 模式（`wide === false`）渲染为真正的 `button`（键盘可达），点击同样打开用量视图。
- 保留 30 秒 GET 自动刷新；打开面板 / 切换视图只走 30 秒缓存，不触发额外的上游探测，手动刷新是唯一绕过缓存的入口。
- 测试目录新增 `test/index.js` 目录入口垫片：Node 22.23 的 `node --test <dir>` 不再展开目录参数，垫片让 `node --test dsh-plugins/dsh-opencode-status/test/` 与 `node --test` 两种调用方式都能执行同一套用例。
- 明确额度语义：上游 `/v1/usage` 只返回 rolling/weekly/monthly 百分比，没有 USD 余额接口（anomalyco/opencode#10448 仍 open），面板只表述「剩余额度 / 可用百分比」，不编造金额。
- store 用 `view: 'status' | 'settings'` 表达面板视图，不引入已废弃的 `editing` 标识。
- 修复评审 F2/F3：手动刷新发起时推进请求序号 `statusEpoch`，更早发出的在途 GET 响应（含失败）不再覆盖 `store.status` / `store.error`，手动刷新自身结果仍正常落库，30 秒轮询行为不变；设置视图的「← 返回用量」在 status 尚未加载（null）时也可见，仅 `mode === 'needs_config'` 时隐藏。
- 测试更新：新增刷新按钮 `POST /sync` 且带 JSON 内容类型、设置入口与视图切换、悬浮卡上次同步、侧栏着色与 rail button、剩余额度阈值着色、窗口异常提示、版本号与文档一致性断言；原有安全与配置用例保持通过（共 35 个用例，含最小 React stub 下的客户端加载、rail button、设置视图返回入口冒烟，以及 F2 的静态断言与「旧 GET 在 POST 之后返回/失败」运行时竞态回归）。
- 版本号升至 `0.3.0`；README 的功能特性与配置说明同步更新。

## 0.2.3

- 修复配置面板「取消」按钮点击无反应：该按钮此前只翻转 `editing` 标记，而 0.1.5 的弹窗重构之后已没有任何渲染逻辑读取它。现在「取消」会丢弃未保存的编辑并关闭面板，重新打开时表单从已保存配置重新渲染。
- 移除 store 中已废弃的 `editing` 字段及其全部写入点。
- 测试增至 26 个用例，新增客户端「取消」处理函数的静态回归。

## 0.2.2

- 修复 content-type 回归用例被 Host fence 掩盖的问题：原用例没带 `Host`，请求在来源检查阶段就被拒绝，因此删掉 content-type 校验后测试仍然全绿。现在用例明确带可信 `Host`、断言 `415 UNSUPPORTED_MEDIA_TYPE` 与错误消息，并校验凭据未被修改。
- `GET` 路由补上与写请求相同的 Host/来源 fence，闭合 DNS rebinding 的读取路径（此前攻击者可读取配额、`baseUrl` 与密钥尾四位掩码）。默认部署（loopback / bind 地址 / `connection.trustedHosts`）不受影响；宿主提供 `connection.isTrusted` 时，读与写都委托官方判定。
- 写请求 content-type 不合法时由 `403 FORBIDDEN` 改为 `415 UNSUPPORTED_MEDIA_TYPE`，与宿主 `client-connection` 的语义保持一致。
- 新增两条回归：GET 的 rebinding / 缺 Host / loopback 放行；`connection.isTrusted` 委托在读写两条路径上的放行与拒绝。
- 文档：README 安全说明区分「默认部署只监听 loopback」与「绑定其它地址时依赖 bind 地址白名单或 `trustedHosts`」，补充读路径 fence 与 415 语义；修复 CHANGELOG 中重复的 `## 0.2.0` 标题。
- 测试增至 25 个用例。

## 0.2.1

- package.json 增加 `engines.dsh: ">=0.2.0 <0.3.0-0"` 兼容声明，版本升到 0.2.1。上界写成 `<0.3.0-0` 是为了让 0.3.0 的预发布版同样 UNMET；已用宿主 app-boot 的 `evaluatePluginCompatibility` 实测：`0.2.2-rc.1` → COMPATIBLE，`0.3.0-rc.1` / `0.3.0-rc.2` / `0.3.0` → UNMET（旧的 `>=0.2.0 <0.3.0` 会把 `0.3.0-rc.1`、`0.3.0-rc.2` 误判为 COMPATIBLE）。
- 请求体 JSON 解析失败时返回 `400` + 错误码 `INVALID`（此前会落到 guard 的 500）；`64KB` 请求体上限仍返回 `413`，非对象 JSON 同样返回 `400 INVALID`。
- 状态缓存（30s TTL）命中条件增加 baseUrl 与 keyRef 比对：在设置页热改配置后，下一次 `GET /api/opencode-status` 立即重新拉取，不再等 TTL 过期；`PUT` 里的显式缓存失效保留。
- `PUT` / `POST` 写请求增加与宿主 `client-connection` 对齐的来源防护：`content-type` 必须为 `application/json`（允许 charset）；`Host` 白名单要求 hostname 属于 loopback（`localhost`、`[::1]`、`127/8`）、等于 `ctx.webServer.host` 的 bind 地址，或命中 `ctx.get('connection')?.trustedHosts`（宿主提供官方 `isTrusted(req)` 时直接采用其结论）；拒绝 `sec-fetch-site: cross-site`；带 `Origin` 时必须是同一 authority（`Host` 的默认端口按 `Origin` 的 scheme 归一化，对齐 `isSameAuthorityOrigin`）。否则返回 `403 FORBIDDEN` 且不触碰凭据与配置。`GET` 行为不变，不支持的写方法仍返回 `405`。
- 客户端强制刷新（`POST /api/opencode-status/sync`）补上 `content-type: application/json`，避免被新的写请求防护拦截。
- 测试增至 23 个用例，新增 malformed JSON→400、跨源 Origin→403、非 JSON content-type→403、热改配置缓存失效、`engines.dsh` 与客户端请求头断言，以及 DNS rebinding→403（零写入）与 loopback/localhost/bind/trustedHosts 浏览器形态→200 两条回归。
- 残余风险（后续项）：写端点只做来源校验、不做浏览器会话鉴权，同机进程仍可直接访问 loopback 端点；后续可把写操作迁到带鉴权的 `/api` RPC（复用宿主 `connection.admit` 的 Peer 鉴权）。

## 0.2.0

- 适配 DSH 0.2.x：宿主端改用官方 `Config`（schemastery）schema，`baseUrl` 与 `keyRef` 声明为 `volatile` 字段，删除已被移除的旧配置注册调用，修复插件在 0.2.2-rc.1 上无法激活的问题。
- `apply(ctx, config)` 同时兼容 plain 配置值与 volatile live ref（`{ get() }` 形态），字段缺失时回退到环境变量 / 官方端点与默认密钥引用。
- Base URL 修改通过宿主的 settings 服务持久化到 profile 条目 `opencode-status`；宿主未提供该服务或写入失败时返回 `SETTINGS_UNAVAILABLE` / `PERSIST_FAILED` 的 409 响应，不再抛到路由外。
- 保持对外行为不变：4 个 HTTP 端点（含 GET/PUT 配置与 POST 同步）的状态码与响应结构、30s 缓存、10s 超时、64KB 请求体上限、`no-store`、405 分支、密钥脱敏提示与错误码均未改变；API Key 仍只存放于 credentials。
- 依赖升级到 `@deepseek-ai/schemastery@^3.19.0`（volatile 字段支持）。
- 测试迁移到新的 Config 读取路径，并补充 volatile ref、settings 成功 / 缺失 / 失败三条路径与 Config 导出断言。

## 0.1.5

- 消除点击弹窗中的重复进度条展示：用量进度条与倒计时全部由 220ms 悬浮微卡呈现（免点即看），点击按钮直达「⚙ OpenCode GO 连接配置」管理卡片（配置 Base URL、设置 API Key、清除 Key 与强制同步）。

## 0.1.4

- 增加侧边栏鼠标悬停（Hover 220ms）3 维用量卡片预览：5h 滚动窗口、周窗口、月窗口实时用量条与重置倒计时鼠标悬停即看，免去频繁点击与关闭的交互负担。

## 0.1.3

- 优化 README 安装命令为官方 npm 源优先。

## 0.1.2

- 修复自定义 `keyRef` 配置下凭据读取、写入与清除目标不一致的问题
- 让 `OPENCODE_BASE_URL` 正确作为未配置 profile 的默认地址
- 实现 `/api/opencode-status/sync` 并让客户端通过该接口强制刷新
- 增加凭据引用、同步路由和环境变量默认值回归测试

## 0.1.1

- 放大右上角设置（⚙）、刷新（↻）、关闭（✕）触控区域，提升交互手感与可点击性
- 统一侧栏状态指示灯对齐基准线与自适应弹性文本

## 0.1.0

- 侧栏极简状态胶囊按钮（`● OpenCode · 月用量 58%`），异常自动变色，默认不打扰
- 点击弹出轻量悬浮面板，展示 Rolling (5h)、Weekly、Monthly 进度条与重置倒计时
- 支持直接在面板内配置 OpenCode API Key 与 Base URL，密钥安全保存在宿主凭据库
- 支持手动刷新与自动缓存
