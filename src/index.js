/**
 * dsh-opencode-status — Host half.
 *
 * 本机 HTTP 路由（loopback，Cache-Control: no-store）：
 *   GET  /api/opencode-status          摘要与配额窗口数据（?provider= 临时切换、?force= 跳过缓存）
 *   GET  /api/opencode-status/config   脱敏配置（?provider= 查看指定 provider）
 *   PUT  /api/opencode-status/config   创建/更新配置（body.provider 选择保存到哪个 provider）
 *   POST /api/opencode-status/sync     强制同步最新配额（query 或 body 的 provider 选择数据源）
 *
 * 配置走 DSH 0.2.x 的 Config schema：地址与 keyRef 声明为 volatile 字段，宿主据此生成配置表单，
 * 并以 { get() } live ref 的形式传入 apply。地址持久化通过可选的 settings 服务完成
 * （update(profile 条目 id, patch)），密钥始终存放在 credentials。
 *
 * 数据源按 provider 适配层组织，路由与缓存只消费归一化后的三窗口状态：
 *   opencode     GET {base}/v1/usage
 *   commandcode  GET {origin}/alpha/billing/credits
 *                GET {origin}/alpha/billing/subscriptions
 *                GET {origin}/alpha/usage/summary
 *
 * 归一化后的窗口：id rolling(5h) / weekly(周) / monthly(月)，每个窗口给出互斥整数百分比
 * （usedPct + remainingPct === 100）、status 与 resetAt；commandcode 额外带 credits 口径。
 */
import z from '@deepseek-ai/schemastery'

export const name = 'opencode-status'
export const inject = ['credentials', 'webServer']

// profile 条目 id（见 cordis.patch.yml），也是 settings 表单的命名空间。
const NS = /** @type {any} */ ('opencode-status')

const PROVIDER_IDS = /** @type {const} */ (['opencode', 'commandcode'])
const DEFAULT_PROVIDER = 'commandcode'

const OPENCODE_LABEL = 'OpenCode GO'
const COMMANDCODE_LABEL = 'Command Code'

// 旧版单 provider 配置的默认值：保留原样，老用户不显式配置时行为不变。
const DEFAULT_KEY_REF = /** @type {any} */ ('OPENCODE_GO_API_KEY')
const OPENCODE_KEY_REF = 'OPENCODE_GO_API_KEY'
const COMMANDCODE_KEY_REF = 'COMMANDCODE_GOAT_API_KEY'

const OPENCODE_BASE_URL = 'https://opencode.ai/zen/go'
const COMMANDCODE_BASE_URL = 'https://api.commandcode.ai'

const DEFAULT_CACHE_TTL_MS = 30_000
const REQUEST_TIMEOUT_MS = 10_000
// 月上限「实测 vs 名义」的容差：≤5% 认为一致，用名义值。
const MONTH_CAP_TOLERANCE = 0.05
// 计费周期刚开始的这段时间里，credits 与聚合端点可能还没对齐，先不输出月百分比。
const PERIOD_FLIP_GUARD_MS = 10 * 60_000

/**
 * commandcode planId → 名义月上限（credits）与展示名。
 * /alpha/billing/subscriptions 只给 planId，名义上限由这张表兜底。
 */
const COMMANDCODE_PLANS = {
  'individual-goat': { cap: 70, name: 'GOAT' },
  'individual-go': { cap: 10, name: 'Go' },
  'individual-pro': { cap: 80, name: 'Pro' },
  'individual-max': { cap: 150, name: 'Max' },
  'individual-ultra': { cap: 300, name: 'Ultra' },
  'teams-pro': { cap: 40, name: 'Teams Pro' },
}

const envBaseUrl = normalizeBase(process.env.OPENCODE_BASE_URL)
const defaultBaseUrl = isAbsoluteHttpUrl(envBaseUrl) ? envBaseUrl : OPENCODE_BASE_URL

const envCommandcodeBaseUrl = normalizeBase(process.env.COMMANDCODE_BASE_URL)
const defaultCommandcodeBaseUrl = isAbsoluteHttpUrl(envCommandcodeBaseUrl)
  ? envCommandcodeBaseUrl
  : COMMANDCODE_BASE_URL

/**
 * provider 元数据：路由、设置页与测试共用一份事实来源。
 * opencode 的默认地址沿用环境变量默认值（旧 Config 的 baseUrl 默认值），保证老用户地址不变。
 */
export const providerCatalog = {
  opencode: { label: OPENCODE_LABEL, defaultBaseUrl: defaultBaseUrl, defaultKeyRef: OPENCODE_KEY_REF },
  commandcode: {
    label: COMMANDCODE_LABEL,
    defaultBaseUrl: defaultCommandcodeBaseUrl,
    defaultKeyRef: COMMANDCODE_KEY_REF,
  },
}

// DSH 0.2.x 用插件导出的 Config 取代已移除的 settings 配置注册接口。
export const Config = z.object({
  // 面板与路由的默认 provider；请求上的 ?provider= 只临时覆盖，不落盘。
  // 刻意不给 schema 默认值：宿主总会用 Config 解析配置，若这里给默认值，
  // apply 收到的 provider 就永远是 'commandcode'，"用户从未选过 provider" 这一状态
  // 会被抹平，凭据回退（只配 OPENCODE_GO_API_KEY 的老用户）就再也走不到了。
  // 默认值改由 DEFAULT_PROVIDER 在运行时兜底，显式选择则由 PUT 写入。
  provider: z.union([z.const('opencode'), z.const('commandcode')]).volatile(),
  // 每个 provider 一套地址与凭据名。同样不给 schema 默认值：只有旧条目才会出现
  // 「旧 baseUrl/keyRef 有值、新字段全空」的形态，据此把老用户映射回 opencode。
  opencodeBaseUrl: z.string().volatile(),
  opencodeKeyRef: z.string().volatile(),
  commandcodeBaseUrl: z.string().volatile(),
  commandcodeKeyRef: z.string().volatile(),
  // 旧版单 provider 字段：仍然可读，只作为 opencode 的别名；新配置写入 opencode*/commandcode*。
  // 环境变量只作为未持久化配置时的默认值；非法值不覆盖官方端点。
  baseUrl: z.string().default(defaultBaseUrl).volatile(),
  keyRef: z.string().default(DEFAULT_KEY_REF).volatile(),
})

function normalizeBase(input) {
  return String(input ?? '').trim().replace(/\/+$/, '')
}

function isAbsoluteHttpUrl(input) {
  try {
    const u = new URL(input)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

/** PUT/POST 只接受 JSON 请求体，允许带 charset 参数。 */
function isJsonContentType(value) {
  return typeof value === 'string' && /^application\/json\s*(?:;|$)/i.test(value.trim())
}

/** 百分比取整并钳制到 0–100：上游给小数或越界值时，界面不会出现 12.34% 或 120%。 */
function normalizePct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.round(Math.min(100, Math.max(0, value)))
}

/** 从上游「已用百分比」派生互斥整数对：先取整 used，再 remaining = 100 - used，保证两者之和恒为 100。 */
function pctPair(percent) {
  const usedPct = normalizePct(percent)
  if (usedPct === null) return { usedPct: null, remainingPct: null }
  return { usedPct, remainingPct: 100 - usedPct }
}

/**
 * commandcode 的百分比口径：额度来源是 credits 的 used/cap，
 * 先按 round((1 - used/cap) * 100) 得剩余，再派生 used = 100 - remaining（与 pctPair 同口径互斥）。
 */
function pctPairFromUsage(used, cap) {
  if (typeof used !== 'number' || !Number.isFinite(used)) return { usedPct: null, remainingPct: null }
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return { usedPct: null, remainingPct: null }
  const remainingPct = normalizePct((1 - used / cap) * 100)
  if (remainingPct === null) return { usedPct: null, remainingPct: null }
  return { usedPct: 100 - remainingPct, remainingPct }
}

/** 上游时间戳：epoch 毫秒原样保留，ISO 字符串按 Date.parse 归一化，无法解析时为 null。 */
function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** 读取请求头；Node 的 headers 是名字归一化后的普通对象。 */
function headerValue(headers, name) {
  const value = headers?.[name]
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
}

/** 与 DSH client-connection 的 isLoopbackHostname 对齐：localhost、[::1] 与 127/8。 */
function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** 按指定 scheme 解析裸 authority（host 或 host:port）；非法值返回 undefined。 */
function parseAuthority(authority, scheme = 'http:') {
  try {
    return new URL(`${scheme}//${authority}`)
  } catch {
    return undefined
  }
}

/** 绑定地址的 URL 主机名形式：IPv6 加方括号，去掉接口 zone。 */
function bindHostname(bindHost) {
  if (typeof bindHost !== 'string' || bindHost === '') return undefined
  const zoneAt = bindHost.indexOf('%')
  const bare = zoneAt === -1 ? bindHost : bindHost.slice(0, zoneAt)
  try {
    return new URL(`http://${bare.includes(':') ? `[${bare}]` : bare}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/** 对齐 DSH 的 isTrustedAuthority：无端口条目匹配任意端口，带端口条目精确匹配。 */
function isTrustedAuthority(hostUrl, trustedHosts, scheme) {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry, scheme)
    if (entryUrl === undefined) return false
    const otherScheme = entryUrl.protocol === 'http:' ? 'https:' : 'http:'
    const explicitPort = entryUrl.port !== '' ? entryUrl.port : new URL(`${otherScheme}//${entry}`).port
    return explicitPort === ''
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/** Origin 的 http(s) scheme；非法或非 http(s) 值返回 undefined。 */
function originScheme(origin) {
  try {
    const url = new URL(origin)
    return url.protocol === 'https:' ? 'https:' : url.protocol === 'http:' ? 'http:' : undefined
  } catch {
    return undefined
  }
}

/** 对齐 DSH 的 isSameAuthorityOrigin：Host 按 Origin 的 scheme 归一化默认端口后比较。 */
function isSameAuthorityOrigin(origin, host) {
  const scheme = originScheme(origin)
  if (scheme === undefined) return false
  const hostUrl = parseAuthority(host, scheme)
  return hostUrl !== undefined && new URL(origin).host === hostUrl.host
}

/** 读取配置字段：volatile 字段是 { get() } live ref，普通配置对象则是具体值。 */
function readConfigField(config, key) {
  const value = config?.[key]
  return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

/** 读取宿主服务；未提供或未注入时 cordis 会抛错，这里统一降级为 undefined。 */
function readService(read) {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** provider 名归一化：只接受两个已知值，其它返回 null。 */
function readProviderName(value) {
  const name = String(value ?? '').trim().toLowerCase()
  return PROVIDER_IDS.includes(/** @type {any} */ (name)) ? name : null
}

/**
 * 旧版 baseUrl（未改过的默认值不算「旧配置」，否则新用户永远停在 opencode）。
 *
 * 额外挡住一种语义污染：旧 `baseUrl` 只属于 opencode，若里面出现 Command Code 的地址
 * （典型路径见 RV1 的 H3——旧客户端把 GET /config 顶层 baseUrl 原样回写），
 * 它就不再是合法的 opencode 别名，一律当作「未设置」处理，让地址回落到 opencode 自己的默认值。
 * 否则 OpenCode 的请求会打到 api.commandcode.ai，并把 OpenCode 的密钥发过去。
 */
function legacyBaseUrl(config) {
  const value = normalizeBase(readConfigField(config, 'baseUrl'))
  if (!isAbsoluteHttpUrl(value)) return ''
  const normalized = normalizeBase(value)
  if (normalized === normalizeBase(defaultBaseUrl)) return ''
  if (isForeignVendorBaseUrl(normalized)) return ''
  return normalized
}

/** 该地址是否属于 Command Code 侧（主机名与 commandcode 默认地址相同）。 */
function isForeignVendorBaseUrl(value) {
  try {
    return new URL(value).host === new URL(defaultCommandcodeBaseUrl).host
  } catch {
    return false
  }
}

/** 取 URL 的 host（含端口）；非法值返回 null。 */
function urlHost(value) {
  try {
    return new URL(value).host
  } catch {
    return null
  }
}

/** 两家 provider 的对手方。 */
function otherProviderId(providerId) {
  return providerId === 'opencode' ? 'commandcode' : 'opencode'
}

/** 读某个 provider 的**显式**地址字段（不做任何兜底或校验）。 */
function explicitBaseUrlOf(config, providerId) {
  return normalizeBase(readConfigField(config, `${providerId}BaseUrl`)) || ''
}

/**
 * 跨厂商拦截：该地址是否其实属于**另一家**。
 *
 * 返回对方 provider 名表示命中；返回 null 表示放行。判定**刻意是不对称的**：
 *
 * - `opencode` 侧（严格）：主机等于 Command Code 的默认主机**或**其显式主机 → 一律拦截。
 *   OpenCode 的密钥绝不能流向 CC 官方端点，也不能流向用户给 CC 配的代理——
 *   配置层面无法区分「有意共用网关」与「旧客户端回写/误填」，而放行的代价是密钥外泄，
 *   所以这里 fail-closed。需要共享自建网关的部署，只在 commandcode 侧写代理、OpenCode 留默认。
 * - `commandcode` 侧（宽松）：只在主机等于 OpenCode 的**默认主机**（opencode.ai）时拦截。
 *   若用户给 CC 配了自建代理、而 OpenCode 恰好也用同一主机，那是用户的 CC 代理配置本身，
 *   拦下来会直接破坏合法的自建部署；CC 的密钥发往自己的代理不构成跨厂商外泄。
 */
function crossVendorBaseUrl(providerId, value, config) {
  const host = urlHost(value)
  if (host === null) return null
  if (host === urlHost(providerCatalog[providerId].defaultBaseUrl)) return null
  const otherId = otherProviderId(providerId)
  // 对方官方默认主机：两个方向都拦截（opencode.ai 与 api.commandcode.ai 各自都不该被对方占用）。
  if (host === urlHost(providerCatalog[otherId].defaultBaseUrl)) return otherId
  // 对方的自建主机：只对 opencode 侧拦截（见上方注释的取舍）。
  if (providerId !== 'opencode') return null
  const otherDeclaredHost = urlHost(explicitBaseUrlOf(config, otherId))
  if (otherDeclaredHost !== null && host === otherDeclaredHost) return otherId
  return null
}

/**
 * 解析 provider 的有效地址，并对**显式字段**应用跨厂商围栏。
 *
 * 围栏不能只做在旧 baseUrl 别名上：显式 `opencodeBaseUrl` 写在前面会短路，
 * 只要换个字段名就能把 OpenCode 请求（连同 OPENCODE_GO_API_KEY）指向 Command Code
 * 或用户的 CC 代理主机。命中时回退该 provider 的默认地址并记 warning，不静默沿用。
 */
function resolveBaseUrl(providerId, config, warnings) {
  const declared = explicitBaseUrlOf(config, providerId)
  if (declared !== '' && isAbsoluteHttpUrl(declared)) {
    if (crossVendorBaseUrl(providerId, declared, config) !== null) {
      warnings?.push(`CROSS_VENDOR_BASEURL:${providerId}`)
      return providerCatalog[providerId].defaultBaseUrl
    }
    return declared
  }
  if (providerId === 'opencode') {
    return legacyBaseUrl(config) || providerCatalog.opencode.defaultBaseUrl
  }
  return providerCatalog[providerId].defaultBaseUrl
}

/**
 * 解析 provider 的有效 keyRef，并做对称的跨厂商防护。
 *
 * `opencodeKeyRef = COMMANDCODE_GOAT_API_KEY` 会让 OpenCode 用 Command Code 的密钥
 * 去打 opencode.ai（反之亦然）。这类配置只能手工写入（PUT 不接受 keyRef），
 * 但同属「凭据被发往另一家」的同类风险，一并收敛：命中时回退本家默认凭据名并记 warning。
 */
function resolveKeyRef(providerId, config, warnings) {
  const otherKeyRef = providerCatalog[otherProviderId(providerId)].defaultKeyRef
  const ownDefaultKeyRef = providerCatalog[providerId].defaultKeyRef
  const declared = readConfigField(config, `${providerId}KeyRef`)
  const name = typeof declared === 'string' ? declared.trim() : ''
  if (name !== '') {
    if (name === otherKeyRef) {
      warnings?.push(`CROSS_VENDOR_KEYREF:${providerId}`)
      return ownDefaultKeyRef
    }
    return name
  }
  if (providerId === 'opencode') {
    // 旧 keyRef 仍作为 opencode 的别名；同样要挡住指向 CC 默认凭据名的情况。
    const legacy = readConfigField(config, 'keyRef')
    if (typeof legacy === 'string' && legacy !== '' && legacy !== DEFAULT_KEY_REF) {
      if (legacy === otherKeyRef) {
        warnings?.push(`CROSS_VENDOR_KEYREF:${providerId}`)
        return ownDefaultKeyRef
      }
      return legacy
    }
  }
  return ownDefaultKeyRef
}

/** 旧版 keyRef 是否被改过（默认的 OPENCODE_GO_API_KEY 不算）。 */
function legacyKeyRef(config) {
  const value = readConfigField(config, 'keyRef')
  return typeof value === 'string' && value !== '' && value !== DEFAULT_KEY_REF ? value : ''
}

/** 是否出现过新式 provider 字段：出现过就说明配置已被新版本写过，不再回退旧行为。 */
function newStyleConfigured(config) {
  return ['opencodeBaseUrl', 'opencodeKeyRef', 'commandcodeBaseUrl', 'commandcodeKeyRef'].some((key) => {
    const value = readConfigField(config, key)
    return typeof value === 'string' && value.trim() !== ''
  })
}

function onlyOpencodeConfigured(config) {
  const opencode = Boolean(
    normalizeBase(readConfigField(config, 'opencodeBaseUrl')) || readConfigField(config, 'opencodeKeyRef'),
  )
  const commandcode = Boolean(
    normalizeBase(readConfigField(config, 'commandcodeBaseUrl')) || readConfigField(config, 'commandcodeKeyRef'),
  )
  return opencode && !commandcode
}

function onlyCommandcodeConfigured(config) {
  const opencode = Boolean(
    normalizeBase(readConfigField(config, 'opencodeBaseUrl')) || readConfigField(config, 'opencodeKeyRef'),
  )
  const commandcode = Boolean(
    normalizeBase(readConfigField(config, 'commandcodeBaseUrl')) || readConfigField(config, 'commandcodeKeyRef'),
  )
  return commandcode && !opencode
}

/**
 * 配置里的 provider 判定（纯函数，不含请求级覆盖，也不读凭据）。
 *
 * `provider` 字段没有 schema 默认值，因此它的**缺失**本身就等于「用户从未显式选过 provider」：
 *   - 显式写了 'opencode' → 直接用；
 *   - 显式写了 'commandcode' → 也直接用（这是用户的选择，不能再被 legacy 规则改回 opencode，
 *     否则「旧条目上只切 provider」会被静默改回去）；
 *   - 缺失 → 走 legacy 推断：旧字段或仅 opencode 字段 → opencode；仅 commandcode 字段 → commandcode；
 *     完全没有信号 → null，由调用方结合凭据判定（见 apply 内的 resolveProvider）。
 */
function providerFromConfig(config) {
  const explicit = readProviderName(readConfigField(config, 'provider'))
  if (explicit !== null) return explicit
  const legacy = Boolean(legacyBaseUrl(config) || legacyKeyRef(config)) && !newStyleConfigured(config)
  if (legacy || onlyOpencodeConfigured(config)) return 'opencode'
  if (onlyCommandcodeConfigured(config)) return 'commandcode'
  return null
}

/**
 * HTTP 状态 → 稳定错误码。5xx 沿用旧版 GATEWAY_ERROR，避免老客户端按 code 分流时行为变化；
 * 401/403/404/429 各自给出可分辨的码，便于界面区分「密钥无效」与「限流」。
 * 错误消息只带状态码与端点：上游响应体可能回显凭据或带账号标识，
 * 一律不进错误消息，保证任何响应与日志都不含密钥明文。
 */
function upstreamErrorCode(status) {
  if (status === 401) return 'AUTH_FAILED'
  if (status === 403) return 'UPSTREAM_FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 429) return 'RATE_LIMITED'
  if (status >= 500) return 'GATEWAY_ERROR'
  if (status >= 400) return 'UPSTREAM_REJECTED'
  return 'GATEWAY_ERROR'
}

function upstreamError(message, { code, status = null, endpoint = null } = {}) {
  return Object.assign(new Error(message), { code, status, endpoint })
}

/** 结构化错误载荷：响应里只暴露 code / message / status / endpoint，不含请求头与凭据。 */
function errorPayload(error) {
  const payload = {
    code: typeof error?.code === 'string' && error.code ? error.code : 'INTERNAL',
    message: String(error?.message ?? error),
  }
  if (typeof error?.status === 'number') payload.status = error.status
  if (typeof error?.endpoint === 'string' && error.endpoint) payload.endpoint = error.endpoint
  return payload
}

/** 带超时的 JSON GET；错误统一映射为结构化错误（401/403/404/429/5xx/网络/超时）。 */
async function requestJson(url, apiKey, endpoint) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: ctrl.signal,
    })
    if (!res.ok) {
      throw upstreamError(`上游返回 HTTP ${res.status}`, {
        code: upstreamErrorCode(res.status),
        status: res.status,
        endpoint,
      })
    }
    try {
      return await res.json()
    } catch {
      throw upstreamError('上游响应不是合法 JSON', { code: 'GATEWAY_ERROR', status: res.status, endpoint })
    }
  } catch (error) {
    // 已经结构化的错误（HTTP 状态 / JSON 解析）原样抛出。
    if (error && typeof error.code === 'string' && error.code) throw error
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw upstreamError('上游请求超时', { code: 'TIMEOUT', endpoint })
    }
    throw upstreamError('无法连接上游服务', { code: 'NETWORK_ERROR', endpoint })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * commandcode 的 alpha 端点在 API 根上（不在 /provider/v1 下）。
 * 容忍用户把 /provider/v1 或 /alpha 误填进 Base URL。
 */
function commandcodeRoot(baseUrl) {
  return normalizeBase(baseUrl).replace(/\/(?:provider\/v1|alpha)$/i, '')
}

/** 归一化 opencode 的 /v1/usage 响应。 */
async function loadOpencode({ baseUrl, apiKey }) {
  const data = await requestJson(`${normalizeBase(baseUrl)}/v1/usage`, apiKey, 'usage')
  const u = data?.usage ?? {}
  const windows = [
    {
      id: 'rolling',
      label: '滚动窗口 (5h)',
      shortLabel: '5h',
      ...pctPair(u.rolling?.percent),
      status: u.rolling?.status ?? 'ok',
      resetAt: u.rolling?.resetsAt ? parseTimestamp(u.rolling.resetsAt) : null,
    },
    {
      id: 'weekly',
      label: '周窗口',
      shortLabel: '周',
      ...pctPair(u.weekly?.percent),
      status: u.weekly?.status ?? 'ok',
      resetAt: u.weekly?.resetsAt ? parseTimestamp(u.weekly.resetsAt) : null,
    },
    {
      id: 'monthly',
      label: '月窗口',
      shortLabel: '月',
      ...pctPair(u.monthly?.percent),
      status: u.monthly?.status ?? 'ok',
      resetAt: u.monthly?.resetsAt ? parseTimestamp(u.monthly.resetsAt) : null,
    },
  ]
  return {
    windows,
    plan: null,
    monthlyUsedPct: typeof u.monthly?.percent === 'number' ? normalizePct(u.monthly.percent) : null,
    warnings: [],
    error: null,
  }
}

/** 5h / 周窗口来自 credits.windowLimits：used/cap 是实时值，resetAt 是 epoch 毫秒。 */
function normalizeCreditWindow(limit, spec, warnings) {
  const used = typeof limit?.used === 'number' && Number.isFinite(limit.used) ? limit.used : null
  const cap = typeof limit?.cap === 'number' && Number.isFinite(limit.cap) ? limit.cap : null
  const pair = pctPairFromUsage(used, cap)
  if (pair.remainingPct === null) warnings.push(`WINDOW_UNAVAILABLE:${spec.id}`)
  return {
    id: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    ...pair,
    status: pair.remainingPct === null ? 'unavailable' : limit?.exceeded === true ? 'rate-limited' : 'ok',
    resetAt: parseTimestamp(limit?.resetAt),
    credits: {
      used,
      cap,
      remaining: used !== null && cap !== null ? Math.max(0, cap - used) : null,
      unit: 'credits',
    },
  }
}

/** subscriptions → 套餐信息：planId 决定名义月上限，currentPeriodStart/End 决定月窗口重置。 */
function normalizePlan(subscription, warnings) {
  const id = typeof subscription?.planId === 'string' && subscription.planId !== '' ? subscription.planId : null
  const meta = id !== null ? COMMANDCODE_PLANS[id] ?? null : null
  if (id !== null && meta === null) warnings.push('PLAN_UNKNOWN')
  const periodStart = parseTimestamp(subscription?.currentPeriodStart)
  const periodEnd = parseTimestamp(subscription?.currentPeriodEnd)
  if (id === null && periodStart === null) return null
  return {
    id,
    name: meta?.name ?? id,
    cap: meta?.cap ?? null,
    status: typeof subscription?.status === 'string' ? subscription.status : null,
    periodStart,
    periodEnd,
  }
}

/**
 * 月窗口：cap 优先用 planId 名义值；与实测（totalCredits + monthlyCredits）偏差 >5% 时改用实测值，
 * 并写入 MONTH_CAP_LIVE。周期刚开始的 10 分钟内不输出月百分比（PERIOD_FLIP_GUARD）。
 */
function normalizeMonthlyWindow({ credits, summary, plan, now, warnings }) {
  const creditsBlock = credits?.credits ?? {}
  const remainingBlocks = typeof creditsBlock.monthlyCredits === 'number' && Number.isFinite(creditsBlock.monthlyCredits)
    ? creditsBlock.monthlyCredits
    : null
  const consumedBlocks = typeof summary?.totalCredits === 'number' && Number.isFinite(summary.totalCredits)
    ? summary.totalCredits
    : null
  const live = remainingBlocks !== null && consumedBlocks !== null ? consumedBlocks + remainingBlocks : null
  const nominal = typeof plan?.cap === 'number' && Number.isFinite(plan.cap) && plan.cap > 0 ? plan.cap : null

  let cap = null
  let capSource = 'unavailable'
  // live=0 不是有效上限：周期刚重置时 summary.totalCredits 可能还是 0 而 monthlyCredits 已回满，
  // 或两个端点都读到 0。把 0 当 cap 会让月窗口直接掉成 unavailable（M4，用户可见回归），
  // 因此 0 一律视为「实测不可用」，退回名义表。
  const liveUsable = live !== null && live > 0
  if (nominal !== null && liveUsable) {
    // M2：容差比较走整数化后的比例，避免 71.05/70 这类边界因浮点抖动随机翻面。
    if (Math.round(Math.abs(live - nominal) / nominal * 10000) <= Math.round(MONTH_CAP_TOLERANCE * 10000)) {
      cap = nominal
      capSource = 'nominal'
    } else {
      cap = live
      capSource = 'live'
      warnings.push('MONTH_CAP_LIVE')
    }
  } else if (nominal !== null) {
    // 缺 usage/summary（或实测为 0）时无法核对，但仍可用名义上限出百分比，并标注「未核对」。
    cap = nominal
    capSource = 'nominal'
    warnings.push('MONTH_CAP_UNVERIFIED')
  } else if (liveUsable) {
    cap = live
    capSource = 'live'
    warnings.push('MONTH_CAP_LIVE')
  }

  const used = consumedBlocks !== null
    ? consumedBlocks
    : cap !== null && remainingBlocks !== null
      ? Math.max(0, cap - remainingBlocks)
      : null

  let pair = pctPairFromUsage(used, cap)
  let status = 'ok'
  // M3：只在 periodStart 落在「过去 GUARD 窗口内」时才 pending。
  // 旧写法 now - periodStart < GUARD 对**未来**的 periodStart 恒为真（差值为负），
  // 上游若给出未来的周期起点（时区/时钟偏差、提前续期），月窗口会永久 pending。
  const sincePeriodStart = plan?.periodStart != null ? now - plan.periodStart : null
  if (sincePeriodStart !== null && sincePeriodStart >= 0 && sincePeriodStart < PERIOD_FLIP_GUARD_MS) {
    // 周期刚翻转：credits 与聚合端点可能还没对齐，先不输出百分比。
    pair = { usedPct: null, remainingPct: null }
    status = 'pending'
    warnings.push('PERIOD_FLIP_GUARD')
  } else if (pair.remainingPct === null) {
    status = 'unavailable'
    warnings.push('WINDOW_UNAVAILABLE:monthly')
  }

  return {
    id: 'monthly',
    label: '月窗口',
    shortLabel: '月',
    ...pair,
    status,
    resetAt: plan?.periodEnd ?? null,
    credits: {
      used,
      remaining: remainingBlocks,
      cap,
      capSource,
      unit: 'credits',
    },
  }
}

/** 降级窗口：端点不可用时保留窗口本身，只是没有百分比，界面据此显示「数据不可用」。 */
function degradedWindow(spec) {
  return {
    id: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    usedPct: null,
    remainingPct: null,
    status: 'unavailable',
    resetAt: null,
    credits: { used: null, cap: null, remaining: null, unit: 'credits' },
  }
}

/**
 * 归一化 commandcode 的三个端点：
 * - credits 是唯一实时额度来源；它失败时三个窗口一起降级，但仍返回结构化状态（不整体抛错）。
 * - subscriptions 失败只降级套餐信息（无名义上限、无月重置时刻），月窗口改用实测上限。
 * - usage/summary 失败只降级月已用量（改用 cap - monthlyCredits 反推）。
 */
async function loadCommandcode({ baseUrl, apiKey, now }) {
  const root = commandcodeRoot(baseUrl)
  const [creditsResult, subscriptionsResult, summaryResult] = await Promise.allSettled([
    requestJson(`${root}/alpha/billing/credits`, apiKey, 'credits'),
    requestJson(`${root}/alpha/billing/subscriptions`, apiKey, 'subscriptions'),
    requestJson(`${root}/alpha/usage/summary`, apiKey, 'usage'),
  ])

  const warnings = []
  if (creditsResult.status === 'rejected') warnings.push('ENDPOINT_FAILED:credits')
  if (subscriptionsResult.status === 'rejected') warnings.push('ENDPOINT_FAILED:subscriptions')
  if (summaryResult.status === 'rejected') warnings.push('ENDPOINT_FAILED:usage')

  const credits = creditsResult.status === 'fulfilled' ? creditsResult.value : null
  const subscription = subscriptionsResult.status === 'fulfilled' ? subscriptionsResult.value?.data ?? null : null
  const summary = summaryResult.status === 'fulfilled' ? summaryResult.value : null
  const plan = normalizePlan(subscription, warnings)
  const windowSpecs = [
    { source: 'fiveHour', id: 'rolling', label: '滚动窗口 (5h)', shortLabel: '5h' },
    { source: 'weekly', id: 'weekly', label: '周窗口', shortLabel: '周' },
  ]
  // 月窗口不来自 windowLimits，因此没有 source（RV1 的 M7 指出的死字段）。
  const monthlySpec = { id: 'monthly', label: '月窗口', shortLabel: '月' }

  if (credits === null) {
    // 额度来源整体不可用：三个窗口一律降级（保留窗口本身，百分比为 null），
    // 除了 ENDPOINT_FAILED:credits 再按窗口 id 写 WINDOW_UNAVAILABLE，界面据此统一显示「数据不可用」。
    for (const spec of [...windowSpecs, monthlySpec]) warnings.push(`WINDOW_UNAVAILABLE:${spec.id}`)
    const windows = [...windowSpecs.map(degradedWindow), degradedWindow(monthlySpec)]
    return {
      windows,
      plan,
      monthlyUsedPct: null,
      warnings,
      error: errorPayload(creditsResult.reason),
    }
  }

  const limits = credits?.windowLimits ?? {}
  const windows = windowSpecs.map((spec) => normalizeCreditWindow(limits[spec.source], spec, warnings))
  const monthly = normalizeMonthlyWindow({ credits, summary, plan, now, warnings })
  windows.push(monthly)
  return { windows, plan, monthlyUsedPct: monthly.usedPct, warnings, error: null }
}

/**
 * provider 适配器：地址/凭据解析 + 上游抓取 + 归一化。路由与缓存只依赖这里输出的状态。
 *
 * defaultBaseUrl 从 providerCatalog 取（那里是默认地址的唯一字面量来源），
 * 让适配器自身成为「该 provider 的完整行为」的一站式入口——清空地址恢复默认时直接读它，
 * 不必在路由里再回头查 providerCatalog，避免两套默认值各自漂移。
 */
const providers = {
  opencode: {
    label: OPENCODE_LABEL,
    defaultBaseUrl: providerCatalog.opencode.defaultBaseUrl,
    // 显式字段与旧 baseUrl 别名都要过跨厂商围栏（见 resolveBaseUrl 的注释）。
    baseUrl: (config, warnings) => resolveBaseUrl('opencode', config, warnings),
    keyRef: (config, warnings) => resolveKeyRef('opencode', config, warnings),
    load: loadOpencode,
  },
  commandcode: {
    label: COMMANDCODE_LABEL,
    defaultBaseUrl: providerCatalog.commandcode.defaultBaseUrl,
    baseUrl: (config, warnings) => resolveBaseUrl('commandcode', config, warnings),
    keyRef: (config, warnings) => resolveKeyRef('commandcode', config, warnings),
    load: loadCommandcode,
  },
}

/** 合并解析阶段与上游端点的 warning：保持出现顺序并按字符串去重（同一 code 只报一次）。 */
function mergeWarnings(resolveWarnings, payloadWarnings) {
  const merged = []
  for (const list of [resolveWarnings, Array.isArray(payloadWarnings) ? payloadWarnings : []]) {
    for (const item of list ?? []) {
      if (!merged.includes(item)) merged.push(item)
    }
  }
  return merged
}

export function apply(ctx, config = {}) {
  /**
   * 归一化状态缓存，键为 `provider|baseUrl|keyRef`：两个 provider 各占一份，
   * 切换后互不覆盖对方仍在有效期的结果，热改配置则因键变化立即重新拉取。
   * 容量上限只为防配置被反复改写导致条目堆积，正常使用最多两条。
   */
  const CACHE_MAX_ENTRIES = 8
  /** @type {Map<string, { at: number, data: any }>} */
  const usageCache = new Map()
  // 每个缓存键的最后一次成功拉取时间：失败分支沿用它，避免「上次同步」在拉取失败时反而前移，
  // 也不会把别的 provider 的时间串到当前 provider。
  /** @type {Map<string, number>} */
  const lastSuccessAt = new Map()

  function invalidateCache() {
    usageCache.clear()
  }

  /** 写入缓存并维护容量上限（Map 的插入顺序天然就是 LRU 顺序）。 */
  function writeCache(key, entry) {
    usageCache.delete(key)
    usageCache.set(key, entry)
    while (usageCache.size > CACHE_MAX_ENTRIES) {
      const oldest = usageCache.keys().next().value
      usageCache.delete(oldest)
    }
  }

  /** settings 以 profile 条目 id 作为命名空间；优先取 loader 分配的条目 id。 */
  function settingsNamespace() {
    const entryId = readService(() => ctx.fiber?.entry?.options?.id)
    return typeof entryId === 'string' && entryId ? entryId : NS
  }

  /**
   * 可选的 settings 服务（DSH 0.2.x 用它持久化 volatile 配置）。
   * 宿主未提供时返回 null，由调用方降级为明确错误响应。
   */
  function settingsService() {
    const service = readService(() => (typeof ctx.get === 'function' ? ctx.get('settings') : undefined))
    if (service && typeof service.update === 'function') return service
    // 兼容把服务直接挂在 ctx 上的宿主；未注入时 cordis 的读取已由 readService 兜住。
    const direct = readService(() => ctx.settings)
    return direct && typeof direct.update === 'function' ? direct : null
  }

  /** 持久化 volatile 配置：宿主没有 settings 服务时给出明确错误，而不是静默丢弃。 */
  async function persistConfig(patch) {
    const settings = settingsService()
    if (!settings) {
      throw Object.assign(new Error('当前宿主未提供 settings 服务，无法持久化 Base URL'), {
        statusCode: 409,
        code: 'SETTINGS_UNAVAILABLE',
      })
    }
    try {
      await settings.update(settingsNamespace(), patch)
    } catch {
      // 不回显宿主异常的原始文本：settings 实现常带绝对路径/文件名/凭据路径，
      // 原样回传等于把本机目录结构暴露给任何能访问本路由的页面（V1-G4）。
      throw Object.assign(new Error('Base URL 持久化失败（宿主 settings 拒绝写入）'), {
        statusCode: 409,
        code: 'PERSIST_FAILED',
      })
    }
  }

  async function getApiKey(keyRef) {
    const resolved = await ctx.credentials.resolve(keyRef).catch(() => undefined)
    return resolved?.value || null
  }

  /** 凭据脱敏描述：只回显 configured/source/writable 与后四位掩码，绝不回传明文。 */
  async function describeApiKey(keyRef) {
    let info = {}
    try {
      info = (await ctx.credentials.describe(keyRef)) ?? {}
    } catch {
      info = {}
    }
    let hint = null
    if (info.configured) {
      const resolved = await ctx.credentials.resolve(keyRef).catch(() => undefined)
      hint = resolved?.value ? `••••${resolved.value.slice(-4)}` : '••••'
    }
    return {
      configured: Boolean(info.configured),
      source: info.source ?? null,
      writable: info.writable === true,
      hint,
    }
  }

  /** 单个 provider 的脱敏配置视图（设置页按 provider 分组渲染）。 */
  async function describeProvider(providerId, overrideBaseUrl) {
    const adapter = providers[providerId]
    // 脱敏视图不消费 warning：解析层兜住地址即可，状态接口才需要把拦截原因报出来。
    const keyRef = adapter.keyRef(config)
    return {
      provider: providerId,
      label: adapter.label,
      baseUrl: overrideBaseUrl ?? adapter.baseUrl(config),
      keyRef,
      apiKey: await describeApiKey(keyRef),
    }
  }

  /**
   * 当前选中的 provider。配置里没有任何信号时按凭据来判：
   * 只配了旧版 OPENCODE_GO_API_KEY 的老用户仍留在 opencode（不改变老用户行为），
   * 否则（含两者都没配、或两者都配了）落到默认 commandcode。
   */
  async function resolveProvider() {
    const configured = providerFromConfig(config)
    if (configured !== null) return configured
    const hasOpencode = (await getApiKey(providers.opencode.keyRef(config))) !== null
    const hasCommandcode = (await getApiKey(providers.commandcode.keyRef(config))) !== null
    return hasOpencode && !hasCommandcode ? 'opencode' : DEFAULT_PROVIDER
  }

  /** 脱敏配置：顶层字段仍是「当前选中 provider」，providers 给出两套完整视图。 */
  async function publicConfig(providerId, overrideBaseUrl) {
    const selected = await describeProvider(providerId, overrideBaseUrl)
    const all = {}
    for (const id of PROVIDER_IDS) all[id] = id === selected.provider ? selected : await describeProvider(id)
    return { ...selected, providers: all }
  }

  /**
   * 归一化状态。路由、缓存与来源围栏都只依赖这里的输出：
   * 兼容字段 ok/mode/fetchedAt/config/windows/error 原样保留，新增 provider/label/plan/warnings。
   */
  async function buildStatus({ force = false, provider: overrideProvider = null, baseUrlOverride = null } = {}) {
    const providerId = overrideProvider ?? await resolveProvider()
    const adapter = providers[providerId]
    // 解析阶段的 warning（跨厂商地址/凭据被拦下）先落到这里，稍后与上游端点的 warning 合并。
    const resolveWarnings = []
    const baseUrl = baseUrlOverride ?? adapter.baseUrl(config, resolveWarnings)
    const keyRef = adapter.keyRef(config, resolveWarnings)
    const key = await getApiKey(keyRef)
    const cacheKey = `${providerId}|${baseUrl}|${keyRef}`

    if (!key) {
      return {
        ok: false,
        mode: 'needs_config',
        fetchedAt: Date.now(),
        provider: providerId,
        label: adapter.label,
        plan: null,
        config: { provider: providerId, baseUrl, hasKey: false },
        monthlyUsedPct: null,
        windows: [],
        warnings: resolveWarnings,
        error: { code: 'NOT_CONFIGURED', message: `需要配置 ${adapter.label} API Key` },
      }
    }

    const now = Date.now()
    // 缓存键同时包含 provider、baseUrl 与 keyRef：切换 provider 或热改配置后立即重新拉取；
    // 切回之前用过的 provider 时若仍在 30s 内则直接复用它的那份结果。
    const cached = usageCache.get(cacheKey)
    if (!force && cached !== undefined && now - cached.at < DEFAULT_CACHE_TTL_MS) {
      return cached.data
    }

    try {
      const payload = await adapter.load({ baseUrl, apiKey: key, now })
      const windows = Array.isArray(payload?.windows) ? payload.windows : []
      const error = payload?.error ?? null
      const result = {
        // ok 只看「有没有可展示的窗口数据」：单端点失败只降级对应窗口（写进 warnings），
        // 不该把整个面板判成异常。上游失败由 error 单独表达（M1）。
        ok: windows.some((w) => typeof w.remainingPct === 'number'),
        mode: 'ready',
        fetchedAt: now,
        provider: providerId,
        label: adapter.label,
        plan: payload?.plan ?? null,
        config: { provider: providerId, baseUrl, hasKey: true },
        monthlyUsedPct: payload?.monthlyUsedPct ?? null,
        windows,
        warnings: mergeWarnings(resolveWarnings, payload?.warnings),
        error,
      }
      if (result.ok) {
        writeCache(cacheKey, { at: now, data: result })
        lastSuccessAt.set(cacheKey, now)
      }
      return result
    } catch (error) {
      return {
        ok: false,
        mode: 'ready',
        // 拉取失败不前移「上次同步」：沿用同一 provider+地址+keyRef 的最后一次成功时间；
        // 该组合从未成功过则为 null，界面改说「同步失败」。
        fetchedAt: lastSuccessAt.get(cacheKey) ?? null,
        provider: providerId,
        label: adapter.label,
        plan: null,
        config: { provider: providerId, baseUrl, hasKey: true },
        monthlyUsedPct: null,
        windows: [],
        warnings: resolveWarnings,
        error: errorPayload(error),
      }
    }
  }

  function sendJson(res, status, body) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  async function readBody(req) {
    const chunks = []
    let totalBytes = 0
    for await (const chunk of req) {
      totalBytes += chunk.length
      if (totalBytes > 64 * 1024) throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
      chunks.push(chunk)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    if (!text.trim()) return {}
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw Object.assign(new Error('请求体必须是合法的 JSON'), { statusCode: 400, code: 'INVALID' })
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw Object.assign(new Error('请求体必须是 JSON 对象'), { statusCode: 400, code: 'INVALID' })
    }
    return data
  }

  /** 解析 ?provider=：未带该参数返回 undefined，带了非法值抛出 400。 */
  function queryProvider(searchParams, route) {
    if (!searchParams.has('provider')) return undefined
    const name = readProviderName(searchParams.get('provider'))
    if (name === null) {
      throw Object.assign(new Error(`${route} 的 provider 只能是 opencode 或 commandcode`), {
        statusCode: 400,
        code: 'INVALID',
      })
    }
    return name
  }

  /** connection 服务（DSH Web 的 Host/Origin fence 所有者）及其 trustedHosts。 */
  function connectionService() {
    return readService(() => (typeof ctx.get === 'function' ? ctx.get('connection') : undefined))
  }

  function connectionTrustedHosts() {
    const trusted = readService(() => connectionService()?.trustedHosts)
    return Array.isArray(trusted) ? trusted.filter((entry) => typeof entry === 'string') : []
  }

  /** 监听器 scheme（https 由 TLS 配置决定，从不取自请求头）。 */
  function listenerScheme() {
    const protocol = readService(() => ctx.webServer?.protocol)
    return protocol === 'https:' || protocol === 'http:' ? protocol : 'http:'
  }

  /**
   * 本地 Host/Origin fence，与 DSH client-connection 的 isTrustedApiRequest 等价：
   * Host 必须是 loopback、监听器 bind 地址或 connection.trustedHosts 中的地址；
   * 拒绝 sec-fetch-site: cross-site；带 Origin 时必须是同一 authority（默认端口按 Origin 的 scheme 归一化）。
   */
  function trustedByLocalFence(req) {
    const headers = req.headers ?? {}
    const host = headerValue(headers, 'host')
    if (host === undefined || host === '') return false
    const origin = headerValue(headers, 'origin')
    const scheme = (origin !== undefined && originScheme(origin)) || listenerScheme()
    const hostUrl = parseAuthority(host, scheme)
    if (hostUrl === undefined) return false
    const bind = bindHostname(readService(() => ctx.webServer?.host))
    const hostTrusted = isLoopbackHostname(hostUrl.hostname)
      || (bind !== undefined && hostUrl.hostname === bind)
      || isTrustedAuthority(hostUrl, connectionTrustedHosts(), scheme)
    if (!hostTrusted) return false
    if (headerValue(headers, 'sec-fetch-site') === 'cross-site') return false
    if (origin === undefined || origin === '') return true
    return isSameAuthorityOrigin(origin, host)
  }

  /** 优先使用宿主的官方 fence，缺失 connection 服务时回退到等价的本地实现。 */
  function isTrustedRequest(req) {
    // 真实宿主 ctx.get('connection') 返回 null（不是 undefined）；用 != null 同时覆盖两者，
    // 否则会读 null.isTrusted 抛 TypeError，被 guard 包成 500 并回传内部错误文本。
    const connection = connectionService()
    if (connection != null && typeof connection.isTrusted === 'function') {
      return readService(() => connection.isTrusted(req)) === true
    }
    return trustedByLocalFence(req)
  }

  /**
   * 读请求防护：与写请求共用同一套 Host/来源白名单。
   * 只读路径同样会被 DNS rebinding 利用（攻击者页面可读取 baseUrl、掩码与用配额），
   * 因此 GET 不再放行任意来源。
   */
  function assertTrustedRead(req) {
    if (!isTrustedRequest(req)) {
      throw Object.assign(new Error('拒绝不可信的读请求来源'), { statusCode: 403, code: 'FORBIDDEN' })
    }
  }

  /** 写请求防护：先做 Host/来源白名单（DNS rebinding 与跨站防护），再校验请求内容类型。 */
  function assertTrustedWrite(req) {
    if (!isTrustedRequest(req)) {
      throw Object.assign(new Error('拒绝不可信的写请求来源'), { statusCode: 403, code: 'FORBIDDEN' })
    }
    if (!isJsonContentType((req.headers ?? {})['content-type'])) {
      // 与宿主 client-connection 对齐：实体格式不受支持时返回 415，而不是 403。
      throw Object.assign(new Error('写请求必须使用 application/json'), {
        statusCode: 415,
        code: 'UNSUPPORTED_MEDIA_TYPE',
      })
    }
  }

  function guard(handler, { writeMethods = [], fencedRead = false } = {}) {
    return async (req, res) => {
      try {
        const method = String(req.method ?? '').toUpperCase()
        if (writeMethods.includes(method)) assertTrustedWrite(req)
        else if (fencedRead && method === 'GET') assertTrustedRead(req)
        await handler(req, res)
      } catch (error) {
        sendJson(res, error?.statusCode ?? 500, {
          error: { code: error?.code ?? 'INTERNAL', message: String(error?.message ?? error) },
        })
      }
    }
  }

  // 路由 1：获取状态。?provider= 只临时切换数据源，?force= 跳过 30s 缓存。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/opencode-status',
      handler: guard(async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: { code: 'METHOD', message: 'GET only' } })
        const url = new URL(req.url ?? '/', 'http://localhost')
        const provider = queryProvider(url.searchParams, '/api/opencode-status')
        sendJson(res, 200, await buildStatus({ force: url.searchParams.has('force'), provider: provider ?? null }))
      }, { fencedRead: true }),
    }),
  )

  // 路由 2：配置。?provider= 查看指定 provider；PUT 的 body.provider 决定保存到哪个 provider。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/opencode-status/config',
      handler: guard(async (req, res) => {
        if (req.method === 'GET') {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const provider = queryProvider(url.searchParams, '/api/opencode-status/config')
          return sendJson(res, 200, await publicConfig(provider ?? await resolveProvider()))
        }
        if (req.method !== 'PUT') {
          return sendJson(res, 405, { error: { code: 'METHOD', message: 'GET/PUT only' } })
        }
        const body = await readBody(req)

        // body.provider：本次保存作用于哪个 provider；未带时按旧客户端语义落到 opencode。
        let explicitProvider = null
        if (body.provider !== undefined) {
          explicitProvider = readProviderName(body.provider)
          if (explicitProvider === null) {
            return sendJson(res, 400, {
              error: { code: 'INVALID', message: 'provider 只能是 opencode 或 commandcode' },
            })
          }
        }

        // 空串 =「清空恢复默认」：0.4.9 的旧客户端就是这样，把它变成 400 是回归（M5）。
        // 因此空串归一化为 resetBaseUrl，而不是「未提供」，最终落到该 provider 的默认地址。
        const baseUrlProvided = body.baseUrl !== undefined && body.baseUrl !== null
        const normalizedRequested = baseUrlProvided ? normalizeBase(body.baseUrl) : null
        const resetBaseUrl = baseUrlProvided && normalizedRequested === ''
        if (!resetBaseUrl && normalizedRequested !== null && !isAbsoluteHttpUrl(normalizedRequested)) {
          return sendJson(res, 400, { error: { code: 'INVALID', message: 'Base URL 必须是有效的 http(s) 地址' } })
        }
        const requestedBaseUrl = resetBaseUrl ? null : normalizedRequested

        // 可选：一次写入两套 provider 地址（设置页「保存全部」路径）。
        const providerBaseUrls = {}
        for (const id of PROVIDER_IDS) {
          const field = `${id}BaseUrl`
          if (body[field] === undefined || body[field] === null) continue
          const value = normalizeBase(body[field])
          if (!isAbsoluteHttpUrl(value)) {
            return sendJson(res, 400, { error: { code: 'INVALID', message: 'Base URL 必须是有效的 http(s) 地址' } })
          }
          providerBaseUrls[field] = value
        }

        const newKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
        const clearKey = body.clearApiKey === true
        if (clearKey && newKey) {
          return sendJson(res, 400, { error: { code: 'INVALID', message: '不能同时设置新密钥并清除密钥' } })
        }

        // 旧客户端（body 无 provider）只认 opencode：它的设置页从来只有一套地址与一个凭据名。
        // 因此这次写入永远作用在 opencode 上；区别只在落盘字段——
        // 纯旧配置继续写旧 baseUrl，已迁移过的配置写 opencodeBaseUrl，且都不改 provider，
        // 免得上层浏览器缓存里的旧客户端把用户刚选好的 provider 悄悄改回 opencode。
        const legacyWrite = explicitProvider === null && !newStyleConfigured(config)
          && Object.keys(providerBaseUrls).length === 0
        const target = explicitProvider ?? 'opencode'
        const currentBaseUrl = providers[target].baseUrl(config)
        // OpenCode 的**有效**地址（含旧 baseUrl 别名与环境变量默认值）。
        // legacyWrite 的「未变化」基线与跨服务商外发防护都以它为准，而不是顶层 currentBaseUrl。
        const opencodeBaseUrl = providers.opencode.baseUrl(config)
        // resetBaseUrl（空串）落到该 provider 的默认地址；其余情况沿用请求值/已有值。
        const nextBaseUrl = resetBaseUrl
          ? providers[target].defaultBaseUrl
          : requestedBaseUrl ?? providerBaseUrls[`${target}BaseUrl`] ?? currentBaseUrl

        /** 需要落盘的 patch；与当前有效值完全一致时返回 null（避免无意义的 settings 写入）。 */
        function planPatch() {
          if (legacyWrite) {
            if (resetBaseUrl) {
              // 纯旧配置下「清空 = 恢复默认」：显式写回默认地址（不写空串，宿主 settings 未必接受 null）。
              // 已经是默认地址时不产生写入（用例：stable.updates 为空）。
              return opencodeBaseUrl === providers.opencode.defaultBaseUrl
                ? null
                : { baseUrl: providers.opencode.defaultBaseUrl }
            }
            // H3：基线用 opencodeBaseUrl（OpenCode 的有效地址），不是顶层 currentBaseUrl。
            // 顶层 baseUrl 在默认 provider 是 commandcode 时等于 api.commandcode.ai，把它当基线会让
            // 「旧客户端原样回写」被判成未变化而跳过，或反过来把 OpenCode 请求指向 commandcode 域名。
            return requestedBaseUrl === null || requestedBaseUrl === opencodeBaseUrl
              ? null
              : { baseUrl: requestedBaseUrl }
          }
          const patch = { ...providerBaseUrls }
          if (requestedBaseUrl !== null) patch[`${target}BaseUrl`] = requestedBaseUrl
          if (explicitProvider !== null) {
            // H2：显式选 provider 时无条件随请求写该 provider 的地址（当前有效值），
            // 否则 legacy 推断会在下一次读取时把它改回 opencode —— 用户以为切了其实没切。
            // 选「写地址」而不是「让已持久化 provider 优先于 legacy 规则」，是因为前者同时
            // 让新配置自带完整信息（provider + 地址成对落盘），不依赖读取端记住历史。
            patch.provider = explicitProvider
            if (patch[`${target}BaseUrl`] === undefined) patch[`${target}BaseUrl`] = nextBaseUrl
          }
          const unchanged = Object.entries(patch).every(([key, value]) => {
            if (!key.endsWith('BaseUrl')) return value === providerFromConfig(config)
            const id = key.slice(0, -'BaseUrl'.length)
            return providers[id] !== undefined && providers[id].baseUrl(config) === value
          })
          return unchanged ? null : patch        }

        const patch = planPatch()
        if (patch !== null) {
          // 写入层的跨厂商校验（解析层之外的第二道闸）。脏地址一旦落盘就等于埋了雷：
          // 之后任何读取层改动/回归都会立刻变成真实的凭据外发，且用户会看到设置里
          // 存着一个明知会被忽略的地址。
          //
          // 处理方式按「谁在写」区分：
          //   - 显式 provider（新客户端/用户明确操作）→ 400 拒绝，fail-closed，配置错误立刻可见；
          //   - 无 provider（0.4.9 旧客户端）→ 丢弃该字段 + 记录，仍然返回成功。
          //     旧客户端是把我们自己在 GET /config 顶层显示的地址原样回写，它没有 provider 概念，
          //     对它报 400 会让老用户的「保存」整体失败——那是比脏字段更严重的回归。
          const writeWarnings = []
          for (const [key, value] of Object.entries(patch)) {
            if (!key.endsWith('BaseUrl')) continue
            const id = key.slice(0, -'BaseUrl'.length)
            if (providers[id] === undefined) continue
            const foreign = crossVendorBaseUrl(id, value, config)
            if (foreign === null) continue
            if (explicitProvider !== null) {
              return sendJson(res, 400, {
                error: {
                  code: 'CROSS_VENDOR_BASEURL',
                  message:
                    `${providers[id].label} 的 Base URL 不能指向 ${providers[foreign].label} 的地址（${value}），`
                    + '这会把一家的密钥发往另一家。请改成该服务商自己的地址，或留空使用默认值。',
                },
              })
            }
            // 旧客户端：丢掉这个字段，不让它落盘，但其余配置照常保存。
            delete patch[key]
            writeWarnings.push(`CROSS_VENDOR_BASEURL:${id}`)
          }
          if (Object.keys(patch).length === 0) {
            // 唯一要写的字段被丢弃后没有别的内容可写，直接返回当前视图（不写盘）。
            return sendJson(res, 200, {
              saved: true,
              provider: target,
              warnings: writeWarnings,
              config: await publicConfig(target),
              status: await buildStatus({ force: true, provider: target }),
            })
          }
          try {
            await persistConfig(patch)
          } catch (error) {
            return sendJson(res, error?.statusCode ?? 409, {
              error: { code: error?.code ?? 'SETTINGS_UNAVAILABLE', message: String(error?.message ?? error) },
            })
          }
        }

        const keyRef = providers[target].keyRef(config)
        try {
          if (clearKey) await ctx.credentials.unset(keyRef)
          else if (newKey) await ctx.credentials.set(keyRef, newKey)
        } catch (error) {
          // 同理不回显宿主异常原文（可能含绝对路径）；只回稳定 code + 固定文案。
          return sendJson(res, 409, {
            error: { code: 'KEY_NOT_WRITABLE', message: '密钥写入失败（宿主凭据服务拒绝写入）' },
          })
        }

        invalidateCache()

        // 持久化成功后本次响应回显保存值；宿主刷新 live ref 后后续请求自动一致。
        sendJson(res, 200, {
          saved: true,
          provider: target,
          config: await publicConfig(target, nextBaseUrl),
          status: await buildStatus({ force: true, provider: target, baseUrlOverride: nextBaseUrl }),
        })
      }, { writeMethods: ['PUT'], fencedRead: true }),
    }),
  )

  // 路由 3：显式同步。保留 GET ?force=1 兼容旧客户端，新客户端使用该端点；
  // provider 可来自 query（?provider=）或 JSON body（{ provider }），未给则用配置里的 provider。
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/opencode-status/sync',
      handler: guard(async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD', message: 'POST only' } })
        const url = new URL(req.url ?? '/', 'http://localhost')
        const fromQuery = queryProvider(url.searchParams, '/api/opencode-status/sync')
        const body = await readBody(req)
        let fromBody = null
        if (body.provider !== undefined) {
          fromBody = readProviderName(body.provider)
          if (fromBody === null) {
            return sendJson(res, 400, { error: { code: 'INVALID', message: 'provider 只能是 opencode 或 commandcode' } })
          }
        }
        sendJson(res, 200, await buildStatus({ force: true, provider: fromQuery ?? fromBody ?? null }))
      }, { writeMethods: ['POST'] }),
    }),
  )
}
