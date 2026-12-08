# V1 验证：Command Code 支持（H1 宿主端 + C1 客户端）

- 验证对象：`dsh-plugins/dsh-opencode-status`（工作树，未提交）
- 验证时间：2026-12-07 23:49 – 2026-12-08 00:1x（Asia/Shanghai）
- 验证角色：独立验证（verifier），**不修改** `src/`、`test/`、`package.json`、`README.md`、`CHANGELOG.md`，不提交 git
- 被验版本指纹（本文件所有结论对应这份树）：

| 文件 | sha256（前 16 位） | mtime |
| --- | --- | --- |
| `src/index.js` | `eb7ca4e1da0e7a61` | 2026-12-07T23:21:40 |
| `src/client.js` | `46d3faddfe17bcf0` | 2026-12-07T23:58:47 |
| `test/index.test.js` | `2af7fd4d92d03136` | 2026-12-07T23:41:59 |
| `test/client.test.js` | `2bcb6239db4733fc` | 2026-12-07T23:59:08 |

- 环境：macOS / Node v22.23.4 / 本地 web profile（`~/.dsh/profiles/web`，插件以软链指向本工作区）
- 一次性验证脚本全部放 `/tmp/verify/`（不入库）；真实端点只做**只读 GET**，未写任何外部状态，输出不含密钥、账号 id 或邮箱

---

## 通过项

### 1. 测试与语法检查

| 命令 | 结果 |
| --- | --- |
| `cd dsh-plugins/dsh-opencode-status && npm test` | `# tests 94 / # pass 94 / # fail 0`（约 0.38s） |
| `cd dsh-plugins/dsh-opencode-status && node --check src/client.js` | 通过（exit 0） |
| `cd dsh-plugins/dsh-opencode-status && node --check src/index.js` | 通过（exit 0） |

**基线对照**（把 `HEAD` 用 `git archive` 展开到 `/tmp/oc-baseline`，软链 `node_modules` 后跑 `node --test`）：

```
$ cd /tmp/oc-baseline && node --test --test-reporter=tap | grep -cE '^ok [0-9]+ - '
46
$ cd dsh-plugins/dsh-opencode-status && node --test --test-reporter=tap | grep -cE '^ok [0-9]+ - '
94
```

- 基线 **46**（与任务书给的改前基线一致），当前 **94**，净增 **48**，未低于基线。
- 分布：`test/index.test.js` 66 条（`^test(` 计数，基线 45）+ `test/client.test.js` 27 条（新增文件）+ 1 条 `test/index.js` 目录入口垫片（基线与现在都有，非用例）。
- 备注：`t2` 报告 67、`t3` 收尾后为 94；差异是后续增量（client 测试与宿主测试补充），不是回归。

### 2. 宿主端路由契约（桩 ctx，独立脚本 `/tmp/verify/host-check.mjs`，19/19 通过）

自建 `request/invoke` 桩（`Readable` 造 req、假 `res` 收集 status/headers/body），不 import 仓库测试：

| # | 覆盖点 | 断言要点 |
| --- | --- | --- |
| 1 | `commandcode` GET 状态 | 三窗口 `rolling/weekly/monthly`；5h 与周按 `used/cap` 换算百分比且 `usedPct + remainingPct === 100`；月 `capSource=nominal`、`cap` 等于该 plan 的名义上限；`plan.id` 与名义表一致；三个上游调用都打 `https://api.commandcode.ai/alpha/...` 且都用同一 `Bearer` 头 |
| 2 | `opencode` GET 状态 | 只打 `{base}/v1/usage`；`plan=null`；三窗口按百分比口径；`monthlyUsedPct` 与窗口一致 |
| 3 | `PUT /config`（两个 provider 各一次） | `body.provider` 决定落盘的 `keyRef` 与地址；写 CC 不动 OC 密钥、反之亦然；响应只回显 `••••4321` 掩码；持久化 patch 与响应都不含明文密钥 |
| 4 | `POST /sync` | `query` 优先于 `body`；未带 provider 时按配置；`{provider:'openai'}`、`{provider:''}`、`{provider:42}` 与 `?provider=nope` 全部 400 `INVALID`；force 会重新打上游 |
| 5 | `GET /config` | 顶层字段＝当前 provider，`providers` 给两套完整视图；两边密钥都只回显掩码；`?provider=zzz` → 400 |
| 6 | `needs_config` | 两个 provider 各自提示对应产品名（`Command Code` / `OpenCode GO`）；`windows=[]`；**0 次上游请求** |
| 7 | `?provider=` 与缓存隔离 | 键＝`provider\|baseUrl\|keyRef`：切 provider 立即重拉（不复用对方缓存）、切回命中自己的 30s 缓存、`?force=1` 只冲当前 provider、不带 `?provider=` 落回配置值（两把密钥都在 → `commandcode`） |
| 8 | `?provider=` 非法值 | `status`/`config`/`sync` 三个路由都 400 `INVALID`，且不探测上游 |
| 9 | 围栏 GET（7 种不可信来源 × 2 条路由） | 伪造 Host + 同源 Origin、伪造 Host 无 Origin、合法 Host + `sec-fetch-site: cross-site`、合法 Host + 跨源 Origin、缺失 Host、`attacker.test`（DNS rebinding 形态）、非 bind 的 `192.0.2.7` —— **全部 403 `FORBIDDEN`**，且 message 是 `拒绝不可信的读请求来源`（由 `assertTrustedRead` 直接抛出，不是异常兜底），被拒请求 0 次触达上游 |
| 10 | 围栏 PUT/POST（同样 7 种 × 2 条路由） | 全部 403 `拒绝不可信的写请求来源`；403 优先于 415；`updates=[]`、凭据未被写入 |
| 11 | 415 | 可信来源 + `text/plain` / `x-www-form-urlencoded` / `multipart/form-data` / 无 `content-type` → 全部 415 `UNSUPPORTED_MEDIA_TYPE`，且不回显请求体 |
| 12 | 可信来源放行 | `127.0.0.1:3080`、`127.0.0.2:3080`、`localhost:3080`、`[::1]:3080`、同源 Origin、`webServer.host` bind 地址、`connection.trustedHosts` 白名单（含带端口精确匹配）都能 200 |
| 13 | 错误不泄漏 | 401/403/404/429/500/503/418 分别映射 `AUTH_FAILED`/`UPSTREAM_FORBIDDEN`/`NOT_FOUND`/`RATE_LIMITED`/`GATEWAY_ERROR`/…；网络→`NETWORK_ERROR`、Abort→`TIMEOUT`、非法 JSON→`GATEWAY_ERROR`；响应不含上游文本、不含请求侧密钥、不含 `/Users/` `node_modules` `.js:NN` |
| 14 | 415/403/400 错误体 | 不含密钥 canary、不含内部路径 |
| 15 | `connection.isTrusted` 委托 | 宿主官方判定拒绝时，即使 Host 是 `127.0.0.1` 也 403；官方判定放行时非 loopback 也 200（读与写都委托） |
| 16 | 405 | GET-only 收 PUT/POST、GET/PUT 收 POST、POST-only 收 GET 一律 405 `METHOD` |
| 17 | 其它 | `cache-control: no-store`；>64KB → 413；非对象 JSON → 400 |
| 18 | 旧配置兼容 | 只有旧凭据 → `opencode`；两把都配 / 都没配 → `commandcode`；`opencodeBaseUrl` 覆盖旧 `baseUrl` |
| 19 | 误填 Base URL | `commandcodeBaseUrl` 填 `/provider/v1`、`/alpha`、带尾斜杠都仍打主机根 `/alpha/*` |

### 3. 围栏变异验证（关键要求 2）

做法：把工作树复制到 `/tmp/verify/mutants/<id>`（排除 `.git`/`node_modules`，软链回原 `node_modules`），对 `src/index.js` 做**单点变异**后跑仓库自带 `node --test`，看测试是否变红（脚本 `/tmp/verify/mutation-check.mjs`）。

| 变异 | 期望 | 实测 | 失败的用例（节选） |
| --- | --- | --- | --- |
| `M0` 对照组（不改） | 全绿 | **GREEN** 94/94 | — |
| `M1` 掏空 `assertTrustedRead` | 变红 | **RED** fail 4 | `GET 路由同样做 Host/来源 fence…`、`无 connection 服务…必须 403 而非 500…`、`宿主提供 connection.isTrusted…`、`来源围栏不回归…` |
| `M2` `isTrustedRequest` 恒真 | 变红 | **RED** fail 6 | 上述 4 条 + `写请求跨源 Origin 返回 403…` + `写请求 Host 白名单拒绝 DNS rebinding…` |
| `M3` 写围栏删掉 Host/来源判定 | 变红 | **RED** fail 3 | `写请求跨源 Origin…`、`写请求 Host 白名单…`、`来源围栏不回归…` |
| `M4` 删掉写请求 content-type 校验 | 变红 | **RED** fail 2 | `写请求 content-type 非 application/json 返回 415…`、`来源围栏不回归…` |
| `M5` 围栏抛无 `statusCode` 的错误 | 变红（应出现 500） | **RED** fail 4 | 同上 4 条 —— 证明 403 来自**显式 statusCode**，不是错误被吞后统一回 403 |
| `M6` 围栏判定被 `try/catch` 吞掉 | 变红 | **RED** fail 2 | `宿主提供 connection.isTrusted…`、`写请求 Host 白名单…` —— 证明不存在「靠 catch 兜底成 403」的假实现 |
| `M7b` 缓存键改常量 | 变红 | **RED** fail 2 | `热改 baseUrl / keyRef 后缓存立即失效…`、`?provider= 覆盖数据源…缓存隔离` |
| `M7c` 缓存键去掉 `baseUrl` | 变红 | **RED** fail 1 | `热改 baseUrl / keyRef 后缓存立即失效…` |
| `M9` guard 把所有异常兜成 403 | 变红 | **RED** fail 6 | 7 条（含 405/413/400/415 分支）—— 证明「假围栏」无法通过测试 |
| `M8` 忽略 `?provider=` | 变红 | **RED** fail 3 | `?provider= 覆盖数据源…`、`needs_config 按 provider…`、`GET 状态…` |

**结论**：`assertTrustedRead` 被掏空、`isTrustedRequest` 恒真、写围栏判定被删、415 校验被删、围栏抛错无状态码、围栏异常被吞——**六种围栏变异全部被测试杀死**；因此「伪造 Host 403 不靠 try/catch 兜底」这条成立，实现里 `assertTrustedRead/assertTrustedWrite` 是显式分支（`src/index.js:905-923` 与 `925-938` 的 `guard`），错误由 `statusCode:403` 决定，不是由 catch 决定。

### 4. Command Code 真实端点只读核验

凭据只从 `~/.dsh/.credentials.yaml` 读入 shell 变量，**不打印**；下列输出均为脱敏后的数值字段。

```bash
KEY=$(grep -m1 'COMMANDCODE_GOAT_API_KEY' ~/.dsh/.credentials.yaml | sed 's/^[^:]*:[[:space:]]*//')
curl -s -o /tmp/cc-credits.json -w 'HTTP %{http_code}\n' -H "Authorization: Bearer $KEY" https://api.commandcode.ai/alpha/billing/credits
# HTTP 200
curl -s -o /tmp/cc-subs.json -w 'HTTP %{http_code}\n' -H "Authorization: Bearer $KEY" https://api.commandcode.ai/alpha/billing/subscriptions
# HTTP 200
curl -s -o /tmp/cc-summary.json -w 'HTTP %{http_code}\n' -H "Authorization: Bearer $KEY" https://api.commandcode.ai/alpha/usage/summary
# HTTP 200
```

脱敏解析结果（结构示例；数值为验证当时的实测快照，非长期数据）：

```json
{
  "monthlyCredits": <number>,
  "fiveHour": { "used": <number>, "cap": 14, "exceeded": false, "resetAt": <epoch-ms>, "iso": "<ISO8601>" },
  "weekly":   { "used": <number>, "cap": 35, "exceeded": false, "resetAt": <epoch-ms>, "iso": "<ISO8601>" }
}
planId = <该账号的套餐 id>（status=active，currentPeriodStart / currentPeriodEnd 均为 ISO8601）
```

- `fiveHour` / `weekly` 的 `used/cap/resetAt` 均为有限数值，`resetAt` 是**未来**的 epoch 毫秒，可被 `parseTimestamp` 直接消费。
- 名义上限对齐：`monthlyCredits + totalCredits（同步快照）` 与该 plan 名义上限的偏差 **0.40% ≤ 5%**，落在容差内；端到端跑插件得到 `capSource=nominal`、`cap` 取名义值、月窗口正常输出百分比，偏差 **0.000%**。
- **端到端**（一次性脚本，未入库：用桩 ctx 挂 `apply()`，让插件自己向真实端点发只读 GET）：

```
GET /api/opencode-status?provider=commandcode -> HTTP 200
provider=commandcode | label=Command Code | mode=ready | ok=true | error=null | warnings=[]
plan={"id":<planId>,"name":<planName>,"cap":<nominalCap>,"status":"active",...}
rolling usedPct=<n> remainingPct=<100-n> resetAt=<epoch-ms> credits={used,cap:14,remaining}
weekly  usedPct=<n> remainingPct=<100-n> resetAt=<epoch-ms> credits={used,cap:35,remaining}
monthly usedPct=<n> remainingPct=<100-n> resetAt=<epoch-ms> credits={used,remaining,cap,capSource:"nominal"}
=== 真实端点核验：7/7 通过 ===
```

- 脱敏断言（脚本内自动执行）：响应体不含 `Bearer`、不含凭据明文、不含 `user_…` 形态账号 id、不含邮箱正则、不含内部路径。

### 5. 客户端检查（R1 机制不可用也要能渲染）

`node --check src/client.js` 通过（见第 1 节）。独立脚本 `/tmp/verify/client-check.mjs`（自建 mini React 运行时 + vm 加载 `src/client.js`，14/14 通过）：

| # | 场景 | 结果 |
| --- | --- | --- |
| A1 | 宿主**没有** `useSessions`（没装 ui-session） | footer（宽/折叠）与面板都能渲染、`activeProvider()`＝`commandcode`、首屏请求带 `provider=commandcode`、`apply` 阶段 0 异常 |
| A2 | `useSessions` 返回 `null`（列表未就绪 / 无主视图会话） | 渲染成功、落 `commandcode`、不抛错 |
| A3 | 空会话列表 / 只有 `mainView:0` 的会话 | 回退 `commandcode` |
| A4 | 选择器收到畸形列表（投影 getter 抛错、`byId:null`、`42`、`'nope'`…） | 不抛错，保持 `commandcode` |
| A5 | `useSessions` 传成 `null` / 字符串 / 对象（旧宿主） | 按不可用处理，不抛错，展示值 `commandcode` |
| B1 | 主视图会话模型 provider=`opencode-go` | 首屏跟随 `opencode`，请求带 `provider=opencode`，不再拉 CC |
| B2 | `commandcode-goat` | 跟随 `commandcode` |
| B3 | 手选 `opencode` 后 | `providerPinned=true`、清空旧 provider 数据、localStorage 只记手选、后续会话变 CC 也不覆盖 |
| B4 | 重连窗口（投影被 clear） | 保留上一次判定（`opencode`），`detectProviderOrNull` 返回 `null` 而非 `commandcode` |
| C1 | 面板标题 / 窗口 / credits 口径 | CC 有「套餐月额度 <cap> credits · 剩余 <n>」，OC 无 `credits` 字样（不编造额度） |
| C2 | 分段切换控件 | 2 个真 `<button role="radio">`、`aria-checked` 正确、未配置侧有 `（未配置）` |
| C3 | 设置视图 | 4 个输入（两 provider × Base URL/API Key）、2 个 password、只出现 `••••9876` 掩码、PUT body 显式带 `provider` |
| C4 | 网络不可达 | `store.error` 是字符串、provider 保持、面板不白屏、不泄漏密钥 |
| C5 | `inject` / 槽位 | 仍是 `['slots']`，`shell.overlay` 槽位把标准 props（含 `useSessions`）原样透传 |

补充（`/tmp/verify/session-change-refetch.mjs`）：首屏判定 CC 后会话切到 opencode → 状态更新为 `opencode` 并**立即**发 `GET /api/opencode-status?provider=opencode`（不靠等 30s）。

### 6. 客户端变异验证

脚本 `/tmp/verify/client-mutation.mjs`（复制树 + 单点变异 `src/client.js` + 跑 `node --test`）：

| 变异 | 实测 |
| --- | --- |
| `C0` 对照组 | **GREEN** 94/94 |
| `C1` 回退值改 `opencode` | **RED** fail 11 |
| `C2` 会话推断短路（永远 null） | **RED** fail 3 |
| `C3` 整段删除 Esc 关闭分支 | **RED** fail 3 |
| `C4` 删掉焦点归还 | **RED** fail 2 |
| `C5` 切换后不重新拉取 | **RED** fail 1 |
| `C6` 切换时不清空旧数据 | **RED** fail 1 |
| `C7` 手选不钉住 | **RED** fail 1 |
| `C9` 读接口不带 `?provider=` | **RED** fail 4 |
| `C10` OpenCode 也显示 credits 口径 | **RED** fail 2 |

**存活变异**：`C3b`（Esc 条件改成 `if (false && e.key === 'Escape')`）与 `C8`（换会话推断后不 `refreshStatus()`）——见「缺口」小节。

### 7. 运行态只读复核（`http://127.0.0.1:3080`，全部 GET/PUT 但只读种子；均为只读探针，被拒请求不产生副作用）

| 探针 | 结果 |
| --- | --- |
| `GET /api/opencode-status` | 200，`provider=commandcode`，三窗口 91/96/98，`plan.cap=70`，`warnings=[]`，`error=null` |
| `GET /api/opencode-status?provider=opencode` | 200，`provider=opencode`，`ok=true`（说明运行中的宿主已是多 provider 版本，且两个 provider 的真实上游都可用） |
| `GET /api/opencode-status?provider=zzz` | 400 `INVALID` |
| `GET /api/opencode-status`（`Host: evil.example.test:3080`） | 403 `FORBIDDEN`（运行态围栏生效） |
| `GET /api/opencode-status/config` | 200，两套 provider 视图，两边都只回显 `••••xxxx` 掩码 |
| `GET /api/opencode-status/config?provider=opencode` | 200，`keyRef=OPENCODE_GO_API_KEY` |
| `PUT /api/opencode-status`（GET-only 端点） | 405 `METHOD`，未执行任何写 |
| `PUT /api/opencode-status/config`（`text/plain`） | 415 `UNSUPPORTED_MEDIA_TYPE` |
| `PUT /api/opencode-status/config`（伪造 Host） | 403 `FORBIDDEN`，事后回查 config 未变（hint 仍为原值） |
| `PUT /api/opencode-status/config`（`{"provider":"openai"}`） | 400 `INVALID`，事后 `provider` 仍为 `commandcode` |
| 所有响应脱敏扫描 | 未发现 `Bearer ` 明文、`user_…`、邮箱、内部路径 |

**运行中宿主确实已加载新代码**（不只是「看起来像」）：对比响应键——

| 版本 | `GET /api/opencode-status` 顶层键 |
| --- | --- |
| 运行态 `127.0.0.1:3080` | `ok,mode,fetchedAt,provider,label,plan,config,monthlyUsedPct,windows,warnings,error` |
| `HEAD`（0.4.9，`/tmp/oc-baseline` 桩跑） | `ok,mode,fetchedAt,config,windows,error` |

运行态带 `provider/label/plan/warnings/monthlyUsedPct`，`HEAD` 不带——说明 H1 的宿主端改动已经生效在正在服务的进程里。

### 8. 文档与版本一致性（旁证，非本任务范围）

`npm test` 中包含 `package.json` 版本与 `CHANGELOG` 顶部一致性断言，当前 `0.5.0` 两侧一致；本任务不重复评审 D1。

---

## 缺口

### G1（低）`test/client.test.js` 的 Esc 关闭断言是源码字符串匹配，可被「条件恒假」绕过

- 证据：`C3b` 变异把 `if (e.key === 'Escape') {` 改成 `if (false && e.key === 'Escape') {`（功能上 Esc 不再关闭面板），`node --test` 仍 **94/94 全绿**。
- 原因：`test/client.test.js:872`、`test/client.test.js:941` 用 `assert.match(text, /e\.key === 'Escape'/)`；`test/index.test.js:862` 同样只匹配源码片段。字符串仍在，行为已失效。
- 整段删除（`C3`）会被杀死（fail 3），说明覆盖面是「有没有这段代码」而不是「按下 Esc 会不会关」。
- 影响：低（不是新引入的回归，属既有测试手法；但 V1 的「不抛错 / 行为不回归」结论不能只靠它）。
- 建议（不在本任务改动范围）：给面板加一个 `handleKeyDown` 的可注入替身，断言「派发 `Escape` 后 `store.state.open === false`」，或把 `onKeyDown` 逻辑抽成纯函数单测。

### G2（低）`test/client.test.js` 未覆盖「换会话后重新拉取新 provider 数据」

- 证据：`C8` 变异删掉 `useDetectedProvider` 里换会话分支的 `refreshStatus()`，测试仍 **94/94 全绿**。用独立探针（`/tmp/verify/session-change-refetch.mjs` + 变异体）可复现差异：真实现「换会话 → provider 变 opencode 并发 `?provider=opencode` 请求」，变异体「provider 变 opencode 但 0 请求」。
- 影响：低（首屏与切换路径都覆盖了；只有「已判定后换会话」这一路径无断言）。真实行为靠 30s 轮询或用户打开面板兜底，不会白屏（本次已验证自主补拉时序，见「未覆盖项」的时序说明）。
- 建议：在 `test/client.test.js` 的「运行时首屏」组里补一条「先判定 CC，再渲染 `useSessions: () => 'opencode'`，断言出现 `provider=opencode` 的状态请求」。

### G3（低）缓存隔离测试没有构造「两个 provider 共用同一 baseUrl + 同一 keyRef」的极端配置

- 证据：`M7` 变异（`cacheKey` 去掉 `providerId`，即 `` `${providerId}|${baseUrl}|${keyRef}` `` → `` `${baseUrl}|${keyRef}` ``）在现有 94 条测试下**全绿存活**。
- 但该维度**确实必要**：用 `/tmp/verify/cache-key-gap.mjs` 构造「两 provider 同 baseUrl、同 keyRef」后，真实现切到 `opencode` 返回 `provider=opencode / OpenCode GO / 3 窗口` 且重新打上游（3→4 次调用）；变异体则返回 `provider=commandcode / Command Code` 并命中 CC 的缓存（3 次调用）——**串台**。
- 影响：低。默认配置下 `opencode` 与 `commandcode` 的 baseUrl/keyRef 天然不同，键仍是唯一的；只有用户把两个 provider 都指到同一代理地址与同一凭据名时才会暴露。属**测试覆盖缺口**，不是当前实现的缺陷。
- 建议：`test/index.test.js` 的缓存隔离用例补一个共享 baseUrl/keyRef 的构造。

### G4（低，既有行为，非本次改动引入）宿主服务异常文本会被原样回显，含绝对路径

- 证据（一次性探针脚本，未入库）：

  | 路径 | HTTP | 响应 message |
  | --- | --- | --- |
  | `settings.update` 抛 `EACCES: ... open '<DSH_HOME>/profiles/<profile>/cordis.patch.yml'` | 409 `PERSIST_FAILED` | `Base URL 持久化失败: EACCES: permission denied, open '<DSH_HOME>/profiles/<profile>/cordis.patch.yml'` |
  | `credentials.set` 抛 `EROFS: ... open '<DSH_HOME>/.credentials.yaml'` | 409 `KEY_NOT_WRITABLE` | `密钥写入失败: EROFS: read-only file system, open '<DSH_HOME>/.credentials.yaml'` |

- **对照组**：上游（Command Code / OpenCode）的错误已被结构化白名单化，即使上游响应体里塞 `<LOCAL_PATH>/secret CANARY-TOKEN`，也只会得到 `上游返回 HTTP 500`，无泄漏。即本次 H1 新增的 commandcode 适配层**没有引入**新的泄漏面。
- 该路径在 `HEAD`（0.4.9）就存在（回滚后的基线副本同探针复现，且旧版连上游文本也会回显），本次多 provider 改动**不改变**它。
- 影响：低。可达性要求「已通过 Host/来源围栏的请求」＋「宿主服务自身抛异常」，即用户自己的浏览器 + 本地磁盘故障；泄漏的是**本机路径**，不是凭据。但确实违反 V1 验收里「错误响应不含内部路径」的字面要求，且路径里会带出操作系统用户名。
- 建议（后续独立任务，不阻塞本次）：`persistConfig` / 密钥写入分支只回 `code` + 固定文案，把原始 `error.message` 降级进结构化日志或裁掉绝对路径。

### 非缺口但需知情的两点

- `test/client.test.js` 与 `test/index.test.js` 存在**双向耦合**（宿主测试断言了客户端的具体文案形态：`aria-label` 模板、设置标题、rail 标签）。本次验证期间 `src/client.js` 又被作者更新了 3 次（23:55–23:58），每次都需要同步 `test/index.test.js`。当前这棵树是绿的（94/94），但后续任何单侧文案改动都可能误红另一侧。
- 运行中的 `dsh web`（本地开发实例）已加载的是**多 provider 版本**的宿主端：`?provider=opencode` 返回 200，且响应键包含 `HEAD` 没有的 `provider/label/plan/warnings`（见第 7 节对照表）。但**客户端 bundle 是否已换成 C1 的新 UI 未能在无页面令牌的情况下验证**（见「未覆盖项」）。

---

## 未覆盖项

1. **真实浏览器 UI 未验证**。`http://127.0.0.1:3080/` 与客户端 bundle 路径都返回 401（需 `dsh web` 打印的页面令牌），未处理凭据，因此**无法**验证：分段切换控件的实际点击效果、rail 折叠态下 footer 是否常挂、`mainView` 计数在右侧栏 tab 下的行为、悬浮微卡的视觉。宿主端 API 已通过运行态只读探针验证（第 7 节），客户端结论仅来自 vm 沙箱 + 真实 React 语义替身。
2. **客户端改动需要重启 `dsh web` 或页面刷新才生效**（client bundle 由宿主构建/注入，`src/client.js` 改动不会热更到已打开的页面）。本次未重启服务（避免打断用户会话），因此「新 UI 在真实页面可用」属于**待验证**。
3. **OpenCode GO 真实额度端点的语义细节**仅用桩验证（`{base}/v1/usage` 的 `percent` 口径）；运行态 `?provider=opencode` 返回 200 且 `ok=true` 说明上游连通，但未逐字段核对它与 OpenCode 官方文档的对应关系（R1 范围外）。
4. **并发时序的极端窗口**：`refreshStatus` 现在会「同一 provider 才复用、provider 变了在旧请求落地后补一次」，独立探针（`/tmp/verify/switch-inflight-probe.mjs`）在当前源码上**未再复现**「切换被去重吞掉」；但只覆盖了「单个在途 GET + 一次切换」，未做多请求并发压测。
5. **`planId` 名义上限表**（GOAT=70 等 6 项）只核对了验证账号对应的一项真实命中；其余套餐（go / pro / max / ultra / teams-pro）没有对应账号，无法用真实端点验证，仅由桩与 fixture 覆盖。
6. **`PERIOD_FLIP_GUARD`（周期开始 10 分钟内不出月百分比）**只有 fixture 验证；本次实测周期已开始约 9 小时，未命中该分支（无真实样本）。
7. **其它宿主形态**：只在 `web` profile（软链安装）验证。`headless` profile、插件以 npm 包安装（非软链）、`dsh.client.inject` 非空等形态未验证。
8. **`connection.isTrusted` 的真宿主行为**只按签名做桩（`trustedHosts` / `isTrusted(req)`）；真实 `client-connection` 服务在远程访问（非 loopback bind）下的放行策略未验证，运行态只测了 loopback。

---

## 命令清单（可复现）

```bash
# ---- 测试与语法（在仓库根目录执行）----
npm test                                     # 验证时为 94/94 通过
node --check src/client.js                   # 通过
node --check src/index.js                    # 通过

# ---- 基线（HEAD 46 条）----
rm -rf /tmp/oc-baseline && mkdir -p /tmp/oc-baseline
git archive HEAD | tar -x -C /tmp/oc-baseline
ln -s "$PWD/node_modules" /tmp/oc-baseline/node_modules
cd /tmp/oc-baseline && node --test --test-reporter=tap | grep -cE '^ok [0-9]+ - '   # 46

# ---- 独立验证脚本（均在 /tmp，不入库）----
node /tmp/verify/host-check.mjs              # 19/19：两 provider 路由、needs_config、?provider=、缓存隔离、围栏 403/415、错误不泄漏
node /tmp/verify/client-check.mjs            # 14/14：R1 不可用仍渲染并默认 CC、跟随推断、切换、设置、可访问性
node /tmp/verify/mutation-check.mjs          # 围栏/缓存/路由单点变异：除 M7（G3）外全部被杀死
node /tmp/verify/client-mutation.mjs         # 客户端单点变异：C3b（G1）、C8（G2）存活，其余全部被杀死
node /tmp/verify/cache-key-gap.mjs           # 证明 providerId 是必要隔离维度（G3 的补充证据）
node /tmp/verify/leak-probe.mjs              # 宿主服务异常回显内部路径（G4，HEAD 亦存在）
node /tmp/verify/fuzz-upstream.mjs           # 15 种畸形上游响应：全部结构化、无内部信息泄漏
node /tmp/verify/real-endpoint.mjs           # 真实端点端到端只读：7/7
node /tmp/verify/switch-inflight-probe.mjs   # 切换时在途请求时序
node /tmp/verify/session-change-refetch.mjs  # 换会话后补拉新 provider 数据（G2 的补充证据）

# ---- 真实端点只读（凭据只进变量，不打印）----
# 凭据来源：宿主凭据库（路径因宿主配置而异，勿写死）。以下以环境变量示意。
KEY="$COMMANDCODE_API_KEY"
curl -s -o /tmp/cc-credits.json     -w 'HTTP %{http_code}\n' -H "Authorization: Bearer $KEY" https://api.commandcode.ai/alpha/billing/credits
curl -s -o /tmp/cc-subs.json        -w 'HTTP %{http_code}\n' -H "Authorization: Bearer $KEY" https://api.commandcode.ai/alpha/billing/subscriptions
curl -s -o /tmp/cc-summary.json     -w 'HTTP %{http_code}\n' -H "Authorization: Bearer $KEY" https://api.commandcode.ai/alpha/usage/summary

# ---- 运行态只读探针（不写状态）----
curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3080/api/opencode-status
curl -s -w '\nHTTP %{http_code}\n' 'http://127.0.0.1:3080/api/opencode-status?provider=opencode'
curl -s -w '\nHTTP %{http_code}\n' 'http://127.0.0.1:3080/api/opencode-status?provider=zzz'
curl -s -w '\nHTTP %{http_code}\n' -H 'Host: evil.example.test:3080' http://127.0.0.1:3080/api/opencode-status
curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3080/api/opencode-status/config
curl -s -w '\nHTTP %{http_code}\n' -X PUT -H 'content-type: application/json' --data '{}' http://127.0.0.1:3080/api/opencode-status
curl -s -w '\nHTTP %{http_code}\n' -X PUT -H 'content-type: text/plain' --data 'x' http://127.0.0.1:3080/api/opencode-status/config
curl -s -w '\nHTTP %{http_code}\n' -X PUT -H 'Host: evil.example.test' -H 'content-type: application/json' \
  --data '{"provider":"opencode","apiKey":"should-not-be-written"}' http://127.0.0.1:3080/api/opencode-status/config
curl -s -w '\nHTTP %{http_code}\n' -X PUT -H 'content-type: application/json' \
  --data '{"provider":"openai"}' http://127.0.0.1:3080/api/opencode-status/config
```

> 上面三条 `PUT` 全是**故意触发拒绝路径**的探针：命中 405/415/403/400 时不执行写入；事后已回查 `GET /config` 确认 `provider` 与两边密钥掩码均未变化。仓库与 profile 未被修改，未提交、未推送。

---

## 结论

| 验收项 | 结论 |
| --- | --- |
| npm test 全绿、用例数不低于基线 46 | **通过**：94/94，基线 46 |
| 桩 ctx 下两 provider 的 GET/PUT/POST 契约、`needs_config`、`?provider=`、缓存隔离 | **通过**：19/19（独立脚本）；缓存隔离的**实现**正确，测试覆盖有 1 处缺口（G3） |
| 伪造 Host / 跨站 GET/PUT → 403，PUT 非 JSON → 415，且不靠 try/catch 兜底 | **通过**：7 种来源 × 3 路由全 403；6 种围栏变异全部被测试杀死（M1/M2/M3/M5/M6 与 M9） |
| 错误响应不含内部路径或密钥 | **上游侧通过**；**宿主服务异常文本侧不满足**（G4，HEAD 既有，低危，非本次引入） |
| Command Code 真实端点只读核验（200、used/cap/resetAt 可解析、月 cap 偏差 ≤5%、脱敏） | **通过**：三端点 200；5h/周 `used/cap/resetAt` 可解析；月 cap 偏差 0.40%（离线核算）/ 0.000%（端到端）；输出脱敏 |
| `node --check src/client.js` 通过；R1 不可用仍渲染并默认 Command Code、不抛错 | **通过**：语法 OK；A1–A5、B1–B4、C1–C5 全绿（14/14） |
| 本文件记录命令、输出摘要、结论与未覆盖项 | **本文件** |

**总体判定：通过（PASS）**，附 4 条低危缺口（G1–G4，均为测试覆盖或既有行为，不阻塞下游评审/集成）。其中 G1、G2、G3 建议在 I1 集成阶段顺手补测试；G4 建议另立小任务处理（不在本次 in-scope）。
