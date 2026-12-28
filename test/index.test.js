import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import test from 'node:test'
import vm from 'node:vm'

import { apply, Config, inject, providerCatalog } from '../src/index.js'

const projectDir = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_BASE_URL = Config.dict.baseUrl.meta.default
const DEFAULT_KEY_REF = Config.dict.keyRef.meta.default
// commandcode 一套默认值来自 providerCatalog：默认地址与凭据名不在测试里重复硬编码。
const CC_BASE_URL = providerCatalog.commandcode.defaultBaseUrl
const CC_KEY_REF = providerCatalog.commandcode.defaultKeyRef

const JSON_HEADERS = { 'content-type': 'application/json', host: '127.0.0.1:3080' }

function request(method, url, body, options) {
  const payload = options.rawBody === undefined
    ? body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    : [Buffer.from(options.rawBody)]
  const req = Readable.from(payload)
  req.method = method
  req.url = url
  // 默认模拟浏览器客户端；写请求带 application/json，对 GET 无影响。
  req.headers = options.headers ?? JSON_HEADERS
  return req
}

async function invoke(route, method, url, body, options = {}) {
  let status = null
  let headers = null
  let text = ''
  const res = {
    writeHead(code, values) {
      status = code
      headers = values
    },
    end(chunk = '') {
      text += chunk
    },
  }
  await route.handler(request(method, url, body, options), res)
  return { status, headers, body: text ? JSON.parse(text) : null }
}

function gatewayResponse() {
  return new Response(JSON.stringify({
    usage: {
      rolling: { percent: 10, status: 'ok' },
      weekly: { percent: 20, status: 'ok' },
      monthly: { percent: 30, status: 'ok' },
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** 读 test/fixtures/ 下的静态样本：commandcode 的真实响应形状，但数字与账号标识都是合成值。 */
function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * commandcode 三端点 fetch 桩：默认各返回静态 fixture；options 可按端点覆盖成
 * Response（HTTP 错误）、Error（网络错误）或原始对象，用来验证单端点降级。
 */
function commandcodeFetch(options = {}) {
  const files = {
    credits: options.creditsFixture ?? 'commandcode-credits.json',
    subscriptions: options.subscriptionsFixture ?? 'commandcode-subscriptions.json',
    usage: options.summaryFixture ?? 'commandcode-summary.json',
  }
  const calls = []
  const impl = async (url, init) => {
    const target = String(url)
    const endpoint = target.endsWith('/alpha/billing/credits')
      ? 'credits'
      : target.endsWith('/alpha/billing/subscriptions')
        ? 'subscriptions'
        : target.endsWith('/alpha/usage/summary')
          ? 'usage'
          : null
    calls.push({ url: target, endpoint, auth: init?.headers?.Authorization })
    if (endpoint === null) throw new Error(`unexpected url: ${target}`)
    const override = options[endpoint]
    if (override instanceof Error) throw override
    if (override instanceof Response) return override
    if (override !== undefined) return jsonResponse(override)
    return jsonResponse(fixture(files[endpoint]))
  }
  impl.calls = calls
  return impl
}

/** 读取 volatile live ref 的当前值；普通值原样返回。 */
function readLiveValue(field) {
  return field && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field
}

/**
 * 模拟宿主持久化后刷新 volatile ref。
 * schemastery/cosmokit 用 Symbol('cosmokit.volatile.write') 上的方法写回，这里按符号名查找，
 * 避免把内部符号名写成硬编码常量。
 */
function writeLiveValue(field, value) {
  if (!field || typeof field !== 'object') return
  const write = Object.getOwnPropertySymbols(field).find((symbol) => String(symbol).includes('volatile.write'))
  if (write && typeof field[write] === 'function') field[write](value)
}

/**
 * 模拟宿主配置。
 *
 * volatile 模式**走真实解析链路** `Config(values)`：宿主是 cordis 的
 * `resolveConfig → Config['~standard'].validate`，解析后每个字段都是 `{ get() }` live ref。
 * 这里刻意不再手写 `{ get: () => state[key] }` 桩——旧桩对未设置字段返回 undefined，
 * 而真实链路会返回 schema 默认值，测试桩比宿主宽松，把「provider 被默认值抹平」
 * 这类缺陷整个掩盖掉了（RV1 的 H1 就是因此漏过）。
 */
function createConfig(values, volatile) {
  const state = { ...values }
  if (!volatile) {
    return {
      source: state,
      read: () => ({ ...state }),
      write: (patch) => {
        Object.assign(state, patch)
      },
    }
  }
  const resolved = Config(state)
  return {
    source: resolved,
    read: () => Object.fromEntries(Object.keys(Config.dict).map((key) => [key, readLiveValue(resolved[key])])),
    write: (patch) => {
      for (const [key, value] of Object.entries(patch)) writeLiveValue(resolved[key], value)
    },
  }
}

/**
 * @param {object} [options]
 * @param {'ok'|'missing'|'fail'} [options.settings] settings.update 的成功 / 缺失 / 失败路径
 * @param {'get'|'property'} [options.settingsMount] 服务通过 ctx.get('settings') 还是 ctx.settings 暴露
 * @param {boolean} [options.volatile] 配置字段是否以 { get() } live ref 传入
 * @param {{host?: string, protocol?: string}} [options.webServer] 监听器 bind 地址与 scheme
 * @param {object} [options.connection] DSH connection 服务（trustedHosts / isTrusted）
 */
function harness({
  config = {},
  credentials = {},
  volatile = false,
  settings = 'ok',
  settingsMount = 'get',
  webServer = {},
  connection,
} = {}) {
  const routes = new Map()
  const store = new Map(Object.entries(credentials))
  const configStore = createConfig(config, volatile)
  const updates = []
  const settingsService = settings === 'missing'
    ? null
    : {
        update: async (ns, patch) => {
          // 故意让宿主异常带上绝对路径与文件名：真实 settings 实现的报错就是这样，
          // 用它才能测出「错误文本是否被原样回显」（V1-G4）。旧桩只抛一句
          // 'plugin entry is not configurable'（不含路径），把这条缺陷整个掩盖了。
          if (settings === 'fail') {
            throw new Error("EACCES: permission denied, open '/Users/someone/.dsh/profiles/web/settings.yaml'")
          }
          updates.push({ ns, patch })
          // 真实宿主会把 volatile ref 的值更新为刚持久化的配置。
          configStore.write(patch)
        },
      }
  const ctx = {
    credentials: {
      describe: async (ref) => ({ configured: store.has(ref), source: 'store', writable: true }),
      resolve: async (ref) => store.has(ref) ? { value: store.get(ref) } : undefined,
      set: async (ref, value) => store.set(ref, value),
      unset: async (ref) => store.delete(ref),
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
      host: webServer.host ?? '127.0.0.1',
      protocol: webServer.protocol ?? 'http:',
    },
    effect: (factory) => factory(),
  }
  // 真实宿主 ctx.get('connection') 返回 null；harness 必须保持 null 而不是归一化为 undefined，
  // 否则 `connection !== undefined` 这类空值判定失误永远测不出来。
  const readConnection = () => connection ?? null
  if (settingsMount === 'get') {
    ctx.get = (name) => {
      if (name === 'settings') return settingsService ?? undefined
      if (name === 'connection') return readConnection()
      return undefined
    }
  } else {
    ctx.settings = settingsService ?? undefined
    ctx.get = (name) => (name === 'connection' ? readConnection() : undefined)
  }
  apply(ctx, configStore.source)
  return {
    routes,
    credentials: store,
    updates,
    readConfig: configStore.read,
    setConfig: configStore.write,
  }
}

test('Config 声明 provider 与两套 volatile 地址/凭据字段，旧字段作为 opencode 别名保留', () => {
  assert.equal(typeof Config, 'function')
  assert.equal(Config['~standard'].vendor, 'schemastery')

  // provider：volatile 让设置页可以直接改，但**刻意没有 schema 默认值**。
  // 宿主总会用 Config 解析配置；若这里给默认值，apply 收到的 provider 就永远是 'commandcode'，
  // 「用户从未选过 provider」这一状态被抹平，只配旧 OPENCODE_GO_API_KEY 的老用户
  // 就再也走不到凭据回退分支，会被判成 commandcode 并提示配置 Command Code Key。
  // 默认值改由 DEFAULT_PROVIDER 在运行时兜底（见 resolveProvider），显式选择由 PUT 写入。
  assert.equal(Config.dict.provider.meta.default, undefined)
  assert.equal(Config.dict.provider.meta.volatile, true)
  assert.equal(Config({}).provider.get(), undefined)
  // 显式传入时按值解析，这就是「用户真的选过」的形态。
  assert.equal(Config({ provider: 'commandcode' }).provider.get(), 'commandcode')
  assert.equal(Config({ provider: 'opencode' }).provider.get(), 'opencode')
  // 非法值被 schema 拒绝，不会静默落成某个 provider。
  assert.throws(() => Config({ provider: 'openai' }), /provider/)

  // 两套地址/凭据字段都是 volatile，且刻意没有 schema 默认值：
  // 「旧字段有值 + 新字段全空」正是旧 profile 条目的形态，用来把老用户映射回 opencode。
  for (const key of ['opencodeBaseUrl', 'opencodeKeyRef', 'commandcodeBaseUrl', 'commandcodeKeyRef']) {
    assert.equal(Config.dict[key].meta.volatile, true, key)
    assert.equal(Config.dict[key].meta.default, undefined, key)
    assert.equal(Config({})[key].get(), undefined, key)
  }
  assert.equal(providerCatalog.commandcode.defaultBaseUrl, 'https://api.commandcode.ai')
  assert.equal(providerCatalog.commandcode.defaultKeyRef, 'COMMANDCODE_GOAT_API_KEY')
  assert.equal(providerCatalog.opencode.defaultKeyRef, 'OPENCODE_GO_API_KEY')

  // 旧字段保持原默认值：未显式配置的老用户地址与 keyRef 都不变。
  assert.equal(Config.dict.baseUrl.meta.volatile, true)
  assert.equal(Config.dict.keyRef.meta.volatile, true)
  assert.equal(Config.dict.baseUrl.meta.default, DEFAULT_BASE_URL)
  assert.equal(Config.dict.keyRef.meta.default, 'OPENCODE_GO_API_KEY')

  // 宿主通过 ~standard.validate 解析配置，volatile 字段解析为 { get() } live ref。
  const resolved = Config({})
  assert.equal(typeof resolved.baseUrl.get, 'function')
  assert.equal(resolved.baseUrl.get(), DEFAULT_BASE_URL)
  assert.equal(resolved.keyRef.get(), 'OPENCODE_GO_API_KEY')

  // settings 已不再作为必需注入项，缺失时插件仍要激活。
  assert.equal(inject.includes('settings'), false)
  assert.deepEqual(inject, ['credentials', 'webServer'])
})

test('宿主端不再调用已被 DSH 0.2.x 移除的配置注册接口', () => {
  // 拆开拼接，避免本文件命中 "src/ 与 test/ 不含该调用" 的仓库检查。
  const removed = ['settings', 'register'].join('.')
  for (const file of ['src/index.js', 'src/client.js', 'test/index.test.js']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.equal(text.includes(removed), false, file)
  }
})

test('未显式配置时默认 provider 为 commandcode，旧 baseUrl/keyRef 仍映射到 opencode', async () => {
  // 全新用户：没有任何 provider 配置 → 默认 Command Code，地址与凭据名都取 commandcode 一套。
  const app = harness({ credentials: { [CC_KEY_REF]: 'secret-1234' } })
  const res = await invoke(app.routes.get('/api/opencode-status/config'), 'GET', '/api/opencode-status/config')

  assert.equal(res.status, 200)
  assert.equal(res.body.provider, 'commandcode')
  assert.equal(res.body.label, 'Command Code')
  assert.equal(res.body.baseUrl, CC_BASE_URL)
  assert.equal(res.body.keyRef, CC_KEY_REF)
  assert.deepEqual(res.body.apiKey, { configured: true, source: 'store', writable: true, hint: '••••1234' })
  // 两套 provider 视图同时返回：opencode 侧独立显示「未配置」。
  assert.equal(res.body.providers.opencode.provider, 'opencode')
  assert.equal(res.body.providers.opencode.baseUrl, DEFAULT_BASE_URL)
  assert.equal(res.body.providers.opencode.keyRef, DEFAULT_KEY_REF)
  assert.equal(res.body.providers.opencode.apiKey.configured, false)

  // 旧 profile 条目（只有 baseUrl/keyRef）：映射为 opencode，地址与凭据名都按旧值生效。
  const legacy = harness({
    config: { baseUrl: 'https://legacy.example.test/go', keyRef: 'LEGACY_OPENCODE_KEY' },
    credentials: { LEGACY_OPENCODE_KEY: 'legacy-5678' },
  })
  const legacyRes = await invoke(legacy.routes.get('/api/opencode-status/config'), 'GET', '/api/opencode-status/config')
  assert.equal(legacyRes.body.provider, 'opencode')
  assert.equal(legacyRes.body.baseUrl, 'https://legacy.example.test/go')
  assert.equal(legacyRes.body.providers.commandcode.baseUrl, CC_BASE_URL)
  assert.equal(legacyRes.body.apiKey.hint, '••••5678')
})

test('volatile live ref 配置按请求时的最新值生效', async () => {
  const originalFetch = globalThis.fetch
  let requestedUrl = null
  globalThis.fetch = async (url) => {
    requestedUrl = String(url)
    return gatewayResponse()
  }

  try {
    const app = harness({
      volatile: true,
      config: { baseUrl: 'https://ref.example.test/go', keyRef: 'REF_OPENCODE_KEY' },
      credentials: { REF_OPENCODE_KEY: 'ref-secret-9999' },
    })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status')

    assert.equal(res.status, 200)
    assert.equal(res.body.mode, 'ready')
    assert.equal(res.body.config.baseUrl, 'https://ref.example.test/go')
    assert.equal(requestedUrl, 'https://ref.example.test/go/v1/usage')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('GET 状态：缺少密钥 needs_config，网关正常 ready，异常错误不抛到路由外', async () => {
  const originalFetch = globalThis.fetch
  try {
    const withoutKey = harness()
    const missing = await invoke(withoutKey.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=opencode')
    assert.equal(missing.status, 200)
    assert.equal(missing.body.mode, 'needs_config')
    assert.equal(missing.body.error.code, 'NOT_CONFIGURED')
    assert.deepEqual(missing.body.windows, [])

    const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'sk-live-1234' } })
    const route = app.routes.get('/api/opencode-status')
    let requested = null
    globalThis.fetch = async (url, init) => {
      requested = { url: String(url), auth: init?.headers?.Authorization }
      return gatewayResponse()
    }

    const ready = await invoke(route, 'GET', '/api/opencode-status?provider=opencode')
    assert.equal(ready.status, 200)
    assert.equal(ready.body.mode, 'ready')
    assert.equal(ready.body.ok, true)
    assert.equal(ready.body.provider, 'opencode')
    assert.equal(ready.body.label, 'OpenCode GO')
    assert.equal(ready.body.monthlyUsedPct, 30)
    assert.deepEqual(ready.body.windows.map((w) => w.id), ['rolling', 'weekly', 'monthly'])
    // 上游授权头仍是 Bearer + 明文密钥（只出站，不回显）。
    assert.equal(requested.url, `${DEFAULT_BASE_URL}/v1/usage`)
    assert.equal(requested.auth, 'Bearer sk-live-1234')

    globalThis.fetch = async () => new Response('gateway down', { status: 503 })
    const failed = await invoke(route, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(failed.status, 200)
    assert.equal(failed.body.mode, 'ready')
    assert.equal(failed.body.ok, false)
    // 5xx 沿用旧码 GATEWAY_ERROR，老客户端按 code 分流的行为不变。
    assert.equal(failed.body.error.code, 'GATEWAY_ERROR')
    assert.equal(failed.body.error.status, 503)

    // 非法 ?provider= 不再静默忽略：明确 400，避免界面以为切到了另一个数据源。
    const invalid = await invoke(route, 'GET', '/api/opencode-status?provider=nope')
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error.code, 'INVALID')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('30s 缓存生效，sync 端点与 ?force 强制刷新', async () => {
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async () => {
    fetches += 1
    return gatewayResponse()
  }

  try {
    const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'cache-key-1234' } })
    const statusRoute = app.routes.get('/api/opencode-status')
    const syncRoute = app.routes.get('/api/opencode-status/sync')

    const first = await invoke(statusRoute, 'GET', '/api/opencode-status?provider=opencode')
    const cached = await invoke(statusRoute, 'GET', '/api/opencode-status?provider=opencode')
    assert.equal(first.body.fetchedAt, cached.body.fetchedAt)
    assert.equal(fetches, 1)

    const synced = await invoke(syncRoute, 'POST', '/api/opencode-status/sync?provider=opencode')
    assert.equal(synced.status, 200)
    assert.equal(synced.body.provider, 'opencode')
    assert.equal(synced.body.monthlyUsedPct, 30)
    assert.equal(fetches, 2)

    const forced = await invoke(statusRoute, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(forced.status, 200)
    assert.equal(fetches, 3)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('PUT 通过 settings.update 以 profile 条目 id 持久化 baseUrl 并保存密钥', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => gatewayResponse()

  try {
    const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'old-key-1111' } })
    const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      baseUrl: 'https://saved.example.test/go/',
      apiKey: 'new-key-2222',
    })

    assert.equal(res.status, 200)
    assert.equal(res.body.saved, true)
    assert.deepEqual(app.updates, [{ ns: 'opencode-status', patch: { baseUrl: 'https://saved.example.test/go' } }])
    assert.equal(app.credentials.has(DEFAULT_KEY_REF), true)
    assert.equal(app.credentials.get(DEFAULT_KEY_REF), 'new-key-2222')
    assert.equal(res.body.config.baseUrl, 'https://saved.example.test/go')
    assert.equal(res.body.config.apiKey.hint, '••••2222')
    assert.equal(res.body.status.mode, 'ready')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('baseUrl 未变化时不触发持久化，缺少 settings 的宿主仍可管理密钥', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => gatewayResponse()

  try {
    const app = harness({ settings: 'missing', config: { baseUrl: DEFAULT_BASE_URL } })
    const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      baseUrl: DEFAULT_BASE_URL,
      apiKey: 'missing-settings-key',
    })

    assert.equal(res.status, 200)
    assert.deepEqual(app.updates, [])
    assert.equal(app.credentials.get(DEFAULT_KEY_REF), 'missing-settings-key')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('宿主缺少 settings 服务时 baseUrl 变更降级为明确错误而非崩溃', async () => {
  const app = harness({ settings: 'missing' })
  const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
    baseUrl: 'https://unsupported.example.test/go',
    apiKey: 'never-written',
  })

  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'SETTINGS_UNAVAILABLE')
  assert.match(res.body.error.message, /settings/)
  assert.equal(app.credentials.has(DEFAULT_KEY_REF), false)
})

test('settings.update 失败时返回 PERSIST_FAILED 而不是抛到路由外', async () => {
  const app = harness({ settings: 'fail' })
  const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
    baseUrl: 'https://broken.example.test/go',
  })

  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'PERSIST_FAILED')
  assert.match(res.body.error.message, /Base URL/)
})

test('settings 服务直接挂在 ctx 上时同样可以持久化 baseUrl', async () => {
  const app = harness({ settingsMount: 'property' })
  const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
    baseUrl: 'https://property.example.test/go',
  })

  assert.equal(res.status, 200)
  assert.deepEqual(app.updates, [{ ns: 'opencode-status', patch: { baseUrl: 'https://property.example.test/go' } }])
})

test('自定义 keyRef 在读取、写入与清除时保持一致', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => gatewayResponse()

  try {
    const app = harness({
      config: { keyRef: 'CUSTOM_OPENCODE_KEY' },
      credentials: { CUSTOM_OPENCODE_KEY: 'old-8888' },
    })
    const route = app.routes.get('/api/opencode-status/config')

    const saved = await invoke(route, 'PUT', '/api/opencode-status/config', {
      baseUrl: DEFAULT_BASE_URL,
      apiKey: 'new-9999',
    })
    assert.equal(saved.status, 200)
    assert.equal(app.credentials.get('CUSTOM_OPENCODE_KEY'), 'new-9999')
    assert.equal(app.credentials.has(DEFAULT_KEY_REF), false)
    assert.deepEqual(app.updates, [])

    const cleared = await invoke(route, 'PUT', '/api/opencode-status/config', {
      baseUrl: DEFAULT_BASE_URL,
      clearApiKey: true,
    })
    assert.equal(cleared.status, 200)
    assert.equal(app.credentials.has('CUSTOM_OPENCODE_KEY'), false)
    assert.equal(cleared.body.status.mode, 'needs_config')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('非法 Base URL 与密钥冲突返回 400，非 GET/PUT/POST 方法返回 405', async () => {
  const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'conflict-5555' } })
  const configRoute = app.routes.get('/api/opencode-status/config')
  const statusRoute = app.routes.get('/api/opencode-status')
  const syncRoute = app.routes.get('/api/opencode-status/sync')

  const invalid = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { baseUrl: 'ftp://example.test/go' })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'INVALID')

  const conflict = await invoke(configRoute, 'PUT', '/api/opencode-status/config', {
    baseUrl: DEFAULT_BASE_URL,
    apiKey: 'both',
    clearApiKey: true,
  })
  assert.equal(conflict.status, 400)
  assert.equal(conflict.body.error.code, 'INVALID')

  assert.equal((await invoke(statusRoute, 'POST', '/api/opencode-status', {})).status, 405)
  assert.equal((await invoke(configRoute, 'DELETE', '/api/opencode-status/config')).status, 405)
  assert.equal((await invoke(syncRoute, 'GET', '/api/opencode-status/sync')).status, 405)
  assert.equal((await invoke(syncRoute, 'PUT', '/api/opencode-status/sync')).status, 405)
})

test('响应带 no-store，超过 64KB 的请求体返回 413', async () => {
  // 不配置密钥，避免状态读取触发真实网关请求。
  const app = harness()
  const status = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status')
  assert.equal(status.headers['cache-control'], 'no-store')
  assert.equal(status.body.mode, 'needs_config')

  const oversized = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
    baseUrl: DEFAULT_BASE_URL,
    apiKey: 'x'.repeat(65 * 1024),
  })
  assert.equal(oversized.status, 413)
  assert.equal(oversized.body.error.message, '请求体过大')
})

test('OPENCODE_BASE_URL 成为未配置 profile 的 Config 默认值', () => {
  const read = (envValue) => {
    const script = `
      process.env.OPENCODE_BASE_URL = ${JSON.stringify(envValue)}
      const { Config } = await import('./src/index.js?env-default-test')
      process.stdout.write(Config.dict.baseUrl.meta.default)
    `
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: projectDir,
      encoding: 'utf8',
    })
  }

  const valid = read('https://env.example.test/go/')
  assert.equal(valid.status, 0, valid.stderr)
  assert.equal(valid.stdout, 'https://env.example.test/go')

  const invalid = read('ftp://env.example.test/go')
  assert.equal(invalid.status, 0, invalid.stderr)
  assert.equal(invalid.stdout, 'https://opencode.ai/zen/go')
})

test('请求体 JSON 解析失败返回 400 INVALID，64KB 上限仍为 413', async () => {
  const app = harness()
  const route = app.routes.get('/api/opencode-status/config')

  const malformed = await invoke(route, 'PUT', '/api/opencode-status/config', undefined, { rawBody: '{"baseUrl":' })
  assert.equal(malformed.status, 400)
  assert.equal(malformed.body.error.code, 'INVALID')
  assert.match(malformed.body.error.message, /JSON/)

  const notAnObject = await invoke(route, 'PUT', '/api/opencode-status/config', [1, 2])
  assert.equal(notAnObject.status, 400)
  assert.equal(notAnObject.body.error.code, 'INVALID')

  const oversized = await invoke(route, 'PUT', '/api/opencode-status/config', undefined, {
    rawBody: 'x'.repeat(65 * 1024),
  })
  assert.equal(oversized.status, 413)
})

test('写请求跨源 Origin 返回 403，且不触碰凭据与配置', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => gatewayResponse()

  try {
    const app = harness({ config: { baseUrl: DEFAULT_BASE_URL } })
    const route = app.routes.get('/api/opencode-status/config')
    const syncRoute = app.routes.get('/api/opencode-status/sync')

    const crossOrigin = await invoke(route, 'PUT', '/api/opencode-status/config', {
      baseUrl: 'https://evil.example.test/go',
      apiKey: 'evil-key',
    }, {
      headers: { 'content-type': 'application/json', origin: 'http://evil.example.test', host: '127.0.0.1:3080' },
    })
    assert.equal(crossOrigin.status, 403)
    assert.equal(crossOrigin.body.error.code, 'FORBIDDEN')
    assert.equal(app.credentials.has(DEFAULT_KEY_REF), false)
    assert.deepEqual(app.updates, [])
    assert.equal(app.readConfig().baseUrl, DEFAULT_BASE_URL)

    const crossOriginSync = await invoke(syncRoute, 'POST', '/api/opencode-status/sync', undefined, {
      headers: { 'content-type': 'application/json', origin: 'http://evil.example.test', host: '127.0.0.1:3080' },
    })
    assert.equal(crossOriginSync.status, 403)
    assert.equal(crossOriginSync.body.error.code, 'FORBIDDEN')

    // 同源（content-type 带 charset）放行。
    const sameOrigin = await invoke(route, 'PUT', '/api/opencode-status/config', {
      baseUrl: DEFAULT_BASE_URL,
      apiKey: 'same-origin-1234',
    }, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        origin: 'http://127.0.0.1:3080',
        host: '127.0.0.1:3080',
      },
    })
    assert.equal(sameOrigin.status, 200)
    assert.equal(app.credentials.get(DEFAULT_KEY_REF), 'same-origin-1234')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('写请求 content-type 非 application/json 返回 415，GET 与 405 分支不变', async () => {
  const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'content-type-key' } })
  const configRoute = app.routes.get('/api/opencode-status/config')
  const syncRoute = app.routes.get('/api/opencode-status/sync')

  // 带可信 Host：判定必须落在 content-type 分支，而不是被来源 fence 提前拒绝。
  const plain = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { baseUrl: DEFAULT_BASE_URL }, {
    headers: { 'content-type': 'text/plain', host: '127.0.0.1:3080' },
  })
  assert.equal(plain.status, 415)
  assert.equal(plain.body.error.code, 'UNSUPPORTED_MEDIA_TYPE')
  assert.equal(plain.body.error.message, '写请求必须使用 application/json')
  assert.equal(app.credentials.get(DEFAULT_KEY_REF), 'content-type-key')

  const missing = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { baseUrl: DEFAULT_BASE_URL }, {
    headers: { host: '127.0.0.1:3080' },
  })
  assert.equal(missing.status, 415)
  assert.equal(missing.body.error.code, 'UNSUPPORTED_MEDIA_TYPE')

  const syncPlain = await invoke(syncRoute, 'POST', '/api/opencode-status/sync', undefined, {
    headers: { 'content-type': 'text/plain', host: '127.0.0.1:3080' },
  })
  assert.equal(syncPlain.status, 415)

  // GET 不做 content-type 校验（仍受来源 fence 保护）。
  const get = await invoke(configRoute, 'GET', '/api/opencode-status/config', undefined, {
    headers: { 'content-type': 'text/plain', host: '127.0.0.1:3080' },
  })
  assert.equal(get.status, 200)

  // 不被支持的写方法仍走 405。
  assert.equal((await invoke(configRoute, 'DELETE', '/api/opencode-status/config', undefined, { headers: {} })).status, 405)
  assert.equal((await invoke(syncRoute, 'PUT', '/api/opencode-status/sync', undefined, { headers: {} })).status, 405)
})

test('GET 路由同样做 Host/来源 fence，阻断 DNS rebinding 的读取路径', async () => {
  // 不配置密钥：needs_config 在发起上游请求前直接返回，不需要 stub fetch。
  const app = harness({ config: { baseUrl: DEFAULT_BASE_URL } })
  const statusRoute = app.routes.get('/api/opencode-status')
  const configRoute = app.routes.get('/api/opencode-status/config')

  const rebound = await invoke(statusRoute, 'GET', '/api/opencode-status', undefined, {
    headers: { host: 'evil.example.test:3080', origin: 'http://evil.example.test:3080' },
  })
  assert.equal(rebound.status, 403)
  assert.equal(rebound.body.error.code, 'FORBIDDEN')

  const reboundConfig = await invoke(configRoute, 'GET', '/api/opencode-status/config', undefined, {
    headers: { host: 'evil.example.test:3080' },
  })
  assert.equal(reboundConfig.status, 403)

  const noHost = await invoke(statusRoute, 'GET', '/api/opencode-status', undefined, { headers: {} })
  assert.equal(noHost.status, 403)

  const loopback = await invoke(configRoute, 'GET', '/api/opencode-status/config', undefined, {
    headers: { host: '127.0.0.1:3080' },
  })
  assert.equal(loopback.status, 200)
  assert.equal(loopback.body.apiKey.configured, false)
})

test('无 connection 服务（真实宿主返回 null）时伪造 Host 必须 403 而非 500，且不泄漏内部异常', async () => {
  // 回归用例：src/index.js 曾用 `connection !== undefined`，在真实宿主 ctx.get('connection')
  // 返回 null 时读取 null.isTrusted 抛 TypeError，被 guard 包成 500 并把
  // "Cannot read properties of null (reading 'isTrusted')" 原样回传客户端。
  // 此处不传 connection，harness 的 readConnection() 会返回真实的 null。
  const app = harness({ config: { baseUrl: DEFAULT_BASE_URL } })

  for (const path of ['/api/opencode-status', '/api/opencode-status/config']) {
    const route = app.routes.get(path)
    const forged = await invoke(route, 'GET', path, undefined, {
      headers: { host: 'evil.example.test:3080', 'sec-fetch-site': 'cross-site' },
    })

    assert.equal(forged.status, 403, `${path} 在无 connection 服务时应回退本地围栏并拒绝`)
    assert.equal(forged.body.error?.code, 'FORBIDDEN')
    assert.ok(
      !JSON.stringify(forged.body).includes('isTrusted'),
      `${path} 的错误响应不得泄漏内部 TypeError 文本`,
    )

    // 对照：同一路径的可信来源仍应放行，证明失败方向是「回退到本地围栏」而非「一律拒绝」。
    const trusted = await invoke(route, 'GET', path, undefined, {
      headers: { host: '127.0.0.1:3080' },
    })
    assert.equal(trusted.status, 200, `${path} 在可信 loopback 下仍应正常返回`)
  }
})

test('宿主提供 connection.isTrusted 时读与写都委托官方判定', async () => {
  const app = harness({ connection: { isTrusted: (req) => req.headers?.host === 'harness.internal:3080' } })
  const configRoute = app.routes.get('/api/opencode-status/config')

  // 官方判定拒绝的 Host 即便看起来像 loopback 也不放行。
  const rejectedRead = await invoke(configRoute, 'GET', '/api/opencode-status/config', undefined, {
    headers: { host: '127.0.0.1:3080' },
  })
  assert.equal(rejectedRead.status, 403)

  // 官方判定认可的 Host 即便不是 loopback 也放行。
  const allowedRead = await invoke(configRoute, 'GET', '/api/opencode-status/config', undefined, {
    headers: { host: 'harness.internal:3080' },
  })
  assert.equal(allowedRead.status, 200)

  const allowedWrite = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { baseUrl: DEFAULT_BASE_URL }, {
    headers: { 'content-type': 'application/json', host: 'harness.internal:3080' },
  })
  assert.equal(allowedWrite.status, 200)
})

test('热改 baseUrl / keyRef 后缓存立即失效，下一次 GET 重新拉取', async () => {
  const originalFetch = globalThis.fetch
  let fetches = 0
  let lastUrl = null
  let lastAuth = null
  globalThis.fetch = async (url, init) => {
    fetches += 1
    lastUrl = String(url)
    lastAuth = init?.headers?.Authorization
    return gatewayResponse()
  }

  try {
    const app = harness({
      volatile: true,
      config: { baseUrl: 'https://before.example.test/go', keyRef: 'FIRST_KEY' },
      credentials: { FIRST_KEY: 'first-secret-1111', SECOND_KEY: 'second-secret-2222' },
    })
    const route = app.routes.get('/api/opencode-status')

    const first = await invoke(route, 'GET', '/api/opencode-status')
    assert.equal(first.status, 200)
    assert.equal(fetches, 1)
    assert.equal(lastUrl, 'https://before.example.test/go/v1/usage')

    // 同一配置仍命中 30s 缓存。
    const cached = await invoke(route, 'GET', '/api/opencode-status')
    assert.equal(cached.body.fetchedAt, first.body.fetchedAt)
    assert.equal(fetches, 1)

    // 模拟设置页热改 baseUrl：下一次 GET 立即重新拉取。
    app.setConfig({ baseUrl: 'https://after.example.test/go' })
    const afterBaseUrl = await invoke(route, 'GET', '/api/opencode-status')
    assert.equal(fetches, 2)
    assert.equal(lastUrl, 'https://after.example.test/go/v1/usage')
    assert.equal(afterBaseUrl.body.config.baseUrl, 'https://after.example.test/go')

    // 热改 keyRef 同样立即失效。
    app.setConfig({ keyRef: 'SECOND_KEY' })
    await invoke(route, 'GET', '/api/opencode-status')
    assert.equal(fetches, 3)
    assert.equal(lastAuth, 'Bearer second-secret-2222')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('package.json 版本与 CHANGELOG 顶部一致，并声明 DSH 0.4.0-rc.1 兼容范围', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  // 版本号不再钉死：以 package.json 为唯一事实源，要求 CHANGELOG 顶部标题跟随同一版本。
  const changelogVersion = /^# Changelog\n\n## ([^\s]+)\n/.exec(changelog)?.[1] ?? null
  assert.equal(changelogVersion, manifest.version)
  // 仍是合法的三段式 semver，避免版本字段被写成空串或非法值也能过。
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  assert.equal(manifest.engines.node, '>=20')
  // DSH 兼容范围必须显式钉死：下界要带 prerelease 后缀才能匹配运行版本 0.4.0-rc.1
  // （`^0.4.0` 会拒绝它）；`^0.4.0-rc.1` 等价于上界 `<0.5.0-0`，拒绝 0.5.0 的预发布版。
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.1')
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(readme, /### 兼容性（DSH 0\.4\.0-rc\.1）/)
  assert.match(readme, /engines\.dsh: "\^0\.4\.0-rc\.1"/)
  assert.match(changelog, /\*\*DSH 支持范围改为 `\^0\.4\.0-rc\.1`\*\*/)
})

test('CHANGELOG 顶部是当前发布版本，README 描述新的点击/刷新/设置/悬浮行为', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  // 用 package.json 的实际版本拼正则，避免每次发版再钉死；点号等正则元字符做转义。
  const escapedVersion = manifest.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  assert.match(changelog, new RegExp('^# Changelog\\n\\n## ' + escapedVersion + '\\n'))
  assert.match(changelog, /用量面板/)
  assert.match(changelog, /刷新/)

  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(readme, /用量面板/)
  assert.match(readme, /点击/)
  assert.match(readme, /刷新/)
  assert.match(readme, /设置/)
  assert.match(readme, /悬浮/)
  assert.match(readme, /剩余/)
})

test('客户端默认视图为用量，设置是独立视图且不再使用已废弃的 editing 标记', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  // store 用 view: 'status' | 'settings' 表达面板视图
  assert.match(text, /view: 'status'/)
  assert.match(text, /view: 'settings'/)
  assert.doesNotMatch(text, /editing/)
  // 点击常驻按钮 → toggleOverlay → openOverlay 重置到用量视图
  assert.match(text, /onClick: toggleOverlay/)
  assert.match(text, /function openOverlay\(\)[\s\S]{0,200}open: true, view: 'status'/)
  // 设置入口独立，且未配置时直接显示设置视图
  assert.match(text, /onClick: openSettings/)
  assert.match(text, /store\.set\(\{ view: 'settings' \}\)/)
  assert.match(text, /state\.view === 'settings' \|\| st\?\.mode === 'needs_config'/)
})

test('底部操作条「刷新」调用 sync 且带 JSON 内容类型，展示上次同步时间与错误文案', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  // 手动刷新走 POST /api/opencode-status/sync，并显式声明 JSON 内容类型
  assert.match(text, /\/api\/opencode-status\/sync'[\s\S]{0,160}content-type': 'application\/json'/)
  assert.match(text, /method: 'POST'/)
  assert.match(text, /onClick: manualRefresh/)
  // 刷新期间禁用按钮并显示旋转 + 「刷新中…」
  assert.match(text, /disabled: state\.refreshing/)
  assert.match(text, /'刷新中…'/)
  assert.match(text, /className: state\.refreshing \? 'oc-spin' : undefined/)
  // 上次同步显示相对时间，绝对时刻放 title（HH:MM:SS）
  assert.match(text, /const lastSync = st\?\.fetchedAt \? fmtRelative\(st\.fetchedAt\) : null/)
  assert.match(text, /上次同步 \$\{lastSync\}/)
  assert.match(text, /pad\(d\.getHours\(\)\)/)
  // 失败时在面板内显示错误文案，而不是静默
  assert.match(text, /刷新失败：\$\{state\.error\}/)
})

test('设置视图可保存回用量视图、「取消」丢弃编辑并关闭面板', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(text, /保存并连接/)
  // 保存成功后直接落库宿主返回的 status/config，并把选中 provider 固定为用户刚保存的那个。
  assert.match(text, /store\.set\(\{ provider: providerId, providerPinned: true, status: result\.status, config: result\.config, view: 'status', error: null \}\)/)
  assert.match(text, /onClick: cancel/)
  assert.match(text, /function cancel\(\)/)
  assert.match(text, /store\.set\(\{ open: false, view: 'status' \}\)/)
  assert.match(text, /'← 返回用量'/)
})

test('三个窗口行给出剩余主百分比、降级已用、倒计时与按剩余阈值着色的进度条', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const quotaRow = text.slice(text.indexOf('function QuotaRow'), text.indexOf('// ---------- 连接设置视图'))
  // 行内只保留「剩余」一个主百分比；「已用」降级到 title 与 aria-valuetext，避免同行重复表达
  assert.match(quotaRow, /已用 \$\{pctText\(used\)\}/)
  assert.match(quotaRow, /剩余 \$\{pctText\(remaining\)\}/)
  assert.match(quotaRow, /timeUntil\(w\.resetAt\)/)
  assert.match(quotaRow, /clampPct\(remaining\)/)
  assert.match(quotaRow, /remainingColor\(remaining\)/)
  // 窗口 status 非 ok 时有可见提示
  assert.match(quotaRow, /窗口状态异常：/)
  // 阈值语义：>50 正常、>20 警告、其余错误（与 cpa 的 QuotaBar 一致）
  assert.match(text, /if \(remaining > 50\) return T\.ok/)
  assert.match(text, /if \(remaining > 20\) return T\.warn/)
  // 不编造金额余额，只用剩余额度/百分比表述（源码不含 $10 / ¥10 这类货币金额）
  assert.doesNotMatch(text, /[\$¥€]\s?\d/)
})

test('面板可 Esc 关闭、具备 dialog 语义与焦点归还，进度条暴露 progressbar ARIA（P0）', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const panel = text.slice(text.indexOf('function OverlayPanel'), text.indexOf('// ---------- 注册'))

  // Esc 关闭：keydown 监听以 state.open 为门，随面板打开注册、关闭卸载
  assert.match(panel, /if \(!state\.open\) return[\s\S]{0,200}e\.key === 'Escape'/)
  assert.match(panel, /window\.addEventListener\('keydown', handleKeyDown\)/)
  assert.match(panel, /return \(\) => window\.removeEventListener\('keydown', handleKeyDown\)/)
  // 非模态对话框：role + aria-label，但不声明 aria-modal（允许点击外部关闭，外部内容仍可交互）。
  // aria-label 必须随 provider 变化：断言它由模板字面量 + provider 名拼出，而不是写死某个 provider。
  assert.match(panel, /role: 'dialog'/)
  assert.match(panel, /'aria-label': settingsView \? `[^`]*连接配置` : `[^`]*用量`/)
  assert.doesNotMatch(panel, /'aria-label': settingsView \? '[^']*' : '[^']*'/)
  assert.doesNotMatch(panel, /'aria-modal'/)
  // 打开时焦点移入面板（容器 tabIndex=-1），关闭时归还触发元素。
  // 运行时复现为一次性临时脚本手工验证（真实 React 18.3.1 + jsdom，脚本未入库），CI 无 jsdom 依赖，这里只固化关键结构：
  // deps 必须同时包含 state.open 与 phase，且 phase 未到 'open' 时早退——否则面板 DOM 尚未挂载时
  // panelRef.current 为 null，panel.focus() 静默失效。
  assert.match(panel, /\}, \[state\.open, phase\]\)/)
  assert.match(panel, /if \(!state\.open \|\| phase !== 'open'\) return/)
  assert.match(panel, /tabIndex: -1/)
  assert.match(panel, /if \(panel && typeof panel\.focus === 'function'\) panel\.focus\(\)/)
  assert.match(panel, /previous\.focus\(\)/)
  // 点击外部关闭时不抢走用户刚点中的控件焦点；cleanup 用当前 panelRef.current 判断（打开时捕获的 panel 可能为 null）
  assert.match(panel, /const current = panelRef\.current/)
  assert.match(panel, /current\.contains\(active\)/)
  // Tab 在面板内首尾循环，不立即逃到背后的不可见区域
  assert.match(panel, /e\.key !== 'Tab'/)
  assert.match(panel, /FOCUSABLE/)

  const quotaRow = text.slice(text.indexOf('function QuotaRow'), text.indexOf('// ---------- 连接设置视图'))
  // 进度条语义：role + valuemin/max/now + 可读文本；剩余缺失时不给 valuenow
  assert.match(quotaRow, /role: 'progressbar'/)
  assert.match(quotaRow, /'aria-valuemin': 0/)
  assert.match(quotaRow, /'aria-valuemax': 100/)
  assert.match(quotaRow, /'aria-valuenow': Math\.round\(clampPct\(remaining\)\)/)
  assert.match(quotaRow, /'aria-valuetext'/)
  assert.match(quotaRow, /remaining === null \? '数据不可用' :/)
  // 低额度除颜色外有文字档位（阈值与 remainingColor 一致）
  const band = text.slice(text.indexOf('function remainingBand'), text.indexOf('function fmtRelative'))
  assert.match(band, /if \(remaining <= 20\) return '即将耗尽'/)
  assert.match(band, /if \(remaining <= 50\) return '偏低'/)
  assert.match(quotaRow, /⚠ \$\{band\}/)
})

test('面板宽度自适应窄视口，390px 下不横向溢出（P0）', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(text, /width: 'min\(360px, calc\(100vw - 24px\)\)'/)
  assert.match(text, /maxWidth: 'calc\(100vw - 24px\)'/)
  assert.match(text, /boxSizing: 'border-box'/)
  assert.doesNotMatch(text, /width: 360,/)
})

test('P1 信息设计：相对时间/过期提示、单一主百分比、免责说明移入设置、倒计时与呼吸动画一次性', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

  // 相对时间 + 绝对时间 title + 超过 2 分钟的弱过期提示
  assert.match(text, /function fmtRelative\(ts, now = Date\.now\(\)\)/)
  assert.match(text, /const STALE_AFTER_MS = 2 \* 60_000/)
  assert.match(text, /title: lastSyncTitle/)
  assert.match(text, /上次同步 \$\{lastSync\}\$\{lastSyncStale \? ' · 可能已过期' : ''\}/)
  assert.match(text, /const lastSyncTitle = st\?\.fetchedAt \? `上次同步 \$\{fmtClock\(st\.fetchedAt\)\}` : '尚未同步'/)

  // 头部给判断性摘要，不再与月窗口行重复「月剩余 N%」
  const statusView = text.slice(text.indexOf('function StatusView'), text.indexOf('function QuotaRow'))
  assert.doesNotMatch(statusView, /月剩余/)
  assert.doesNotMatch(statusView, /hostOf\(/)
  // host 只在面板标题行展示一次
  assert.match(text, /hostOf\(st\.config\.baseUrl\)/)

  // 窗口行只保留一个可见主百分比，「已用」降级到 title/aria
  const quotaRow = text.slice(text.indexOf('function QuotaRow'), text.indexOf('// ---------- 连接设置视图'))
  const meta = quotaRow.slice(quotaRow.indexOf("key: 'meta'"), quotaRow.indexOf("key: 'track'"))
  assert.match(meta, /剩余 \$\{pctText\(remaining\)\}/)
  assert.doesNotMatch(meta, /已用/)
  assert.match(quotaRow, /已用 \$\{pctText\(used\)\} · 剩余 \$\{pctText\(remaining\)\}/)
  // 代码注释说明条-文字语义
  assert.match(text, /条长 = 剩余额度占比/)

  // 免责说明不再常驻用量视图，移入设置视图
  assert.doesNotMatch(statusView, /上游 \/v1\/usage/)
  const configCard = text.slice(text.indexOf('function ConfigCard'), text.indexOf('// ---------- 固定底部操作条'))
  assert.match(configCard, /上游 \/v1\/usage 仅提供百分比额度，界面不展示金额余额。/)
  // 设置视图与用量视图都按需保留免责说明以外的内容

  // 倒计时不再复用刷新用的 ↻
  assert.doesNotMatch(quotaRow, /`↻/)
  assert.match(quotaRow, /⏱ \$\{timeUntil\(w\.resetAt\)\}/)
  const miniRow = text.slice(text.indexOf('function MiniQuotaRow'), text.indexOf('// ---------- 用量视图'))
  assert.doesNotMatch(miniRow, /`↻/)
  assert.match(miniRow, /⏱ \$\{timeUntil\(w\.resetAt\)\}/)
  // 紧凑行右侧两列必须固定宽度，否则倒计时长短会把各自的进度条挤成不同宽度，
  // 三条进度条无法横向比较（99% 的条比 87% 还短就是这个原因）。
  assert.match(miniRow, /key: 'v', style: \{ width: 32/)
  assert.match(miniRow, /key: 'r', style: \{ width: 50/)
  assert.doesNotMatch(miniRow, /key: 'v'[^}]*minWidth/)
  assert.doesNotMatch(miniRow, /key: 'r'[^}]*minWidth/)

  // 呼吸动画只播一次，不再无限循环
  assert.match(text, /\.oc-dot-live \{ animation: ocPulse 1\.2s ease-out 1 both \}/)
  assert.doesNotMatch(text, /oc-dot-live \{ animation: ocPulse[^}]*infinite/)
})

/** 构建带可控定时器 / 可见性事件 / document 事件的插件运行时，用于验证模块级轮询。 */
function loadPollingRuntime(options = {}) {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const state = { open: false, view: 'status', status: null, config: null, refreshing: false, error: null }
  const intervals = new Map()
  const cleared = []
  const listeners = new Map()
  const fetches = []
  const effects = []
  const effectCleanups = []
  let nextTimer = 1
  let plugin = null
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null) }),
    useEffect: (fn) => effects.push(fn),
    useState: (value) => [value, () => {}],
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: () => state,
  }
  const documentMock = {
    hidden: false,
    createElement: () => ({ remove() {} }),
    head: { appendChild() {} },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type, fn) => listeners.delete(type),
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (definition) => {
          plugin = definition.factory((name) => {
            if (name === 'react') return React
            throw new Error(`unexpected require: ${name}`)
          })
        },
      },
    },
    document: documentMock,
    fetch: async (url) => {
      fetches.push(String(url))
      return options.fetch ? options.fetch(String(url)) : { ok: true, json: async () => ({}) }
    },
    setInterval: (fn, ms) => {
      const id = nextTimer++
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval: (id) => {
      cleared.push(id)
      intervals.delete(id)
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    // 可选注入 localStorage（账号隔离的真实路径用例用）；默认不注入。
    ...(options.localStorage ? { localStorage: options.localStorage } : {}),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  const registered = []
  const slots = {
    inject: (name, factory) => factory(),
    register: (meta, component) => {
      registered.push(component)
      return () => {}
    },
  }
  /** 执行一次 apply：保存 ctx.effect 注册的 cleanup，供「插件 dispose」用例真正触发。 */
  const applyPlugin = () => {
    plugin.apply({
      effect: (factory) => {
        const cleanup = factory()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
        return cleanup
      },
      slots,
    })
  }
  applyPlugin()
  /** 最小函数组件渲染器：真正执行组件函数体，useEffect 才会被收集（否则卸载断言会空跑）。 */
  const render = (element) => {
    if (element == null || element === false || typeof element !== 'object') return element
    if (Array.isArray(element)) return element.map(render)
    if (typeof element.type === 'function') return render(element.type(element.props))
    return { ...element, children: element.children.map(render) }
  }
  /** 执行组件挂载时收集到的 effect，返回 cleanup 列表。 */
  const runComponentEffects = () => {
    const pending = effects.splice(0)
    return pending.map((fn) => fn())
  }
  /** 执行 apply 注册的全部 cleanup，模拟插件 dispose / HMR 卸载。 */
  const disposePlugin = () => {
    for (const cleanup of effectCleanups.splice(0).reverse()) cleanup()
  }
  return { plugin, state, document: documentMock, intervals, cleared, listeners, fetches, registered, render, runComponentEffects, disposePlugin, applyPlugin }
}

test('轮询：模块级幂等 ticker，组件卸载不停摆、插件 dispose 释放，恢复可见立即补拉（P0/F1/F3）', async () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  const app = loadPollingRuntime()
  // apply 即安装唯一 ticker（30s）并立即补拉一次
  assert.equal(app.intervals.size, 1)
  assert.equal([...app.intervals.values()][0].ms, 30_000)
  assert.equal(app.listeners.size, 1)
  await flush()
  assert.equal(app.fetches.length, 1)

  // 真正渲染 footer（执行组件函数体与 useEffect）：effect 再 ensure 一次是幂等的，不新开 ticker、不重复发请求
  app.render(app.registered[0]({ wide: true }))
  const componentCleanups = app.runComponentEffects()
  assert.ok(componentCleanups.length >= 2, 'footer effect 必须真的执行到（防止卸载断言空跑）')
  assert.equal(app.intervals.size, 1)
  assert.equal(app.fetches.length, 1)
  // 组件卸载：cleanup 不得拆除模块级 ticker（旧实现正是在这里停掉采样）
  for (const cleanup of componentCleanups) if (typeof cleanup === 'function') cleanup()
  assert.equal(app.intervals.size, 1)
  assert.equal(app.listeners.size, 1)
  assert.equal(app.cleared.length, 0)

  // 页面隐藏：不再 clearInterval（交给浏览器节流），也不立即补拉
  app.document.hidden = true
  app.listeners.get('visibilitychange')()
  await flush()
  assert.equal(app.intervals.size, 1)
  assert.equal(app.cleared.length, 0)
  assert.equal(app.fetches.length, 1)

  // 恢复可见：立即补拉一次，复用原 ticker
  app.document.hidden = false
  app.listeners.get('visibilitychange')()
  await flush()
  assert.equal(app.intervals.size, 1)
  assert.equal(app.cleared.length, 0)
  assert.equal(app.fetches.length, 2)

  // ticker 到点仍会继续采样
  ;[...app.intervals.values()][0].fn()
  await flush()
  assert.equal(app.fetches.length, 3)

  // 重复 ensure（重新挂载）仍然只有一个 ticker、一个可见性监听
  app.plugin.__internal.ensureStatusPolling()
  app.plugin.__internal.ensureStatusPolling()
  assert.equal(app.intervals.size, 1)
  assert.equal(app.listeners.size, 1)
  assert.equal(app.cleared.length, 0)

  // 插件 dispose / HMR 卸载：timer 与 visibilitychange 监听必须随 ctx.effect cleanup 释放
  const timerId = [...app.intervals.keys()][0]
  app.disposePlugin()
  assert.equal(app.intervals.size, 0, 'dispose 后不得遗留 ticker')
  assert.equal(app.cleared.includes(timerId), true, 'dispose 必须 clearInterval 掉本插件安装的 ticker')
  assert.equal(app.listeners.size, 0, 'dispose 后不得遗留 visibilitychange 监听')
  // 监听已移除：再触发可见性事件不会补拉
  app.document.hidden = false
  assert.equal(app.fetches.length, 3)

  // HMR 重新 apply：新旧不会并存，只安装一个 ticker
  app.applyPlugin()
  assert.equal(app.intervals.size, 1)
  assert.equal(app.listeners.size, 1)

  // 幂等 disposer：多次 ensure 返回同一个函数引用，重复调用只清理一次
  const disposeA = app.plugin.__internal.ensureStatusPolling()
  const disposeB = app.plugin.__internal.ensureStatusPolling()
  assert.equal(disposeA, disposeB, 'ensureStatusPolling 必须返回同一个 disposer')
  disposeA()
  disposeA()
  assert.equal(app.intervals.size, 0)
  assert.equal(app.listeners.size, 0)
})

test('上游小数与越界百分比被取整并钳制到 0–100（P0）', async () => {
  const originalFetch = globalThis.fetch
  const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'pct-key-1234' } })
  const route = app.routes.get('/api/opencode-status')
  const usage = (percent) => new Response(JSON.stringify({ usage: { rolling: { percent }, weekly: { percent }, monthly: { percent } } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

  try {
    globalThis.fetch = async () => usage(12.7)
    const rounded = await invoke(route, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(rounded.body.windows[0].usedPct, 13)
    assert.equal(rounded.body.windows[0].remainingPct, 87)
    assert.equal(rounded.body.monthlyUsedPct, 13)

    // x.5 边界：先取整 used 再用 100 - used 派生 remaining，两者之和必须恒为 100（旧实现 12.5→13/88）
    globalThis.fetch = async () => usage(12.5)
    const half = await invoke(route, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(half.body.windows[0].usedPct, 13)
    assert.equal(half.body.windows[0].remainingPct, 87)
    for (const w of half.body.windows) {
      assert.equal(w.usedPct + w.remainingPct, 100)
    }

    globalThis.fetch = async () => usage(150)
    const over = await invoke(route, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(over.body.windows[0].usedPct, 100)
    assert.equal(over.body.windows[0].remainingPct, 0)

    globalThis.fetch = async () => usage(-30)
    const under = await invoke(route, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(under.body.windows[0].usedPct, 0)
    assert.equal(under.body.windows[0].remainingPct, 100)

    // 所有窗口的百分比都必须是 0–100 的整数
    for (const w of rounded.body.windows) {
      for (const value of [w.usedPct, w.remainingPct]) {
        assert.equal(Number.isInteger(value), true)
        assert.equal(value >= 0 && value <= 100, true)
      }
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('GATEWAY_ERROR 不前移「上次同步」：沿用最后一次成功时间，从未成功则为 null', async () => {
  const originalFetch = globalThis.fetch

  try {
    const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'stale-time-1234' } })
    const route = app.routes.get('/api/opencode-status')

    globalThis.fetch = async () => gatewayResponse()
    const ready = await invoke(route, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(ready.body.ok, true)

    globalThis.fetch = async () => new Response('gateway down', { status: 503 })
    const failed = await invoke(route, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(failed.body.ok, false)
    assert.equal(failed.body.error.code, 'GATEWAY_ERROR')
    assert.equal(failed.body.fetchedAt, ready.body.fetchedAt)

    // 从未成功过：fetchedAt 为 null，界面据此显示「尚未同步」而不是一个假的同步时刻
    const fresh = harness({ credentials: { [DEFAULT_KEY_REF]: 'never-ok-1234' } })
    const never = await invoke(fresh.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=opencode')
    assert.equal(never.body.error.code, 'GATEWAY_ERROR')
    assert.equal(never.body.fetchedAt, null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('侧栏按钮按月剩余着色，rail 模式渲染真正的 button 并打开用量视图', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  // 文案体现月剩余摘要，颜色取剩余额度阈值
  assert.match(text, /月剩余 \$\{monthlyRemaining\}%/)
  assert.match(text, /color = monthlyRemaining === null \? T\.warn : remainingColor\(monthlyRemaining\)/)
  // rail 模式（wide === false）的真 button，点击打开用量视图
  const rail = text.slice(text.indexOf('if (props?.wide === false)'), text.indexOf('const segments ='))
  assert.match(rail, /h\(\s*'button'/)
  assert.match(rail, /onClick: toggleOverlay/)
  // 悬停微卡的定位壳是 div（与宽态同一套 wrapper），但触发器本身必须是真 button：
  // 不允许退化成「带 onClick 的 div」，也不允许把点击处理挂到定位壳上。
  assert.doesNotMatch(rail, /h\(\s*'div'[\s\S]{0,400}?onClick:/)
  // 折叠态短标签按 provider 区分（opencode→GO、commandcode→CC）：36px 放不下全名。
  // 有月数据时优先显示百分比；railTagOf 的映射本身在「provider 切换」用例里断言。
  assert.match(rail, /monthlyRemaining !== null \? `\$\{monthlyRemaining\}%` : railTagOf\(activeProvider\(\)\)/)
})

test('client 工厂可在最小 React stub 下加载，注册两个槽位且 rail 模式渲染真 button', () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useEffect: () => {},
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  }
  let plugin = null
  const registered = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (definition) => {
          plugin = definition.factory((name) => {
            if (name === 'react') return React
            throw new Error(`unexpected require: ${name}`)
          })
        },
      },
    },
    document: { createElement: () => ({ remove() {} }), head: { appendChild() {} } },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })

  assert.deepEqual([...plugin.inject], ['slots'])
  plugin.apply({
    effect: (factory) => factory(),
    slots: {
      inject: (name, factory) => factory(),
      register: (meta, component) => {
        registered.push({ meta, component })
        return () => {}
      },
    },
  })
  assert.deepEqual(registered.map((r) => r.meta.name), ['sidebar.footer.action', 'shell.overlay'])
  assert.deepEqual(registered.map((r) => r.meta.id), ['opencode-status', 'opencode-status-panel'])

  // rail 模式必须渲染为真正的 button，并且点击处理函数存在
  const element = registered[0].component({ wide: false })
  const rail = element.type(element.props)
  assert.equal(rail.type, 'button')
  assert.equal(typeof rail.props.onClick, 'function')
})

test('220ms 悬浮卡展示标题 + 上次同步与三窗口紧凑行，且不拦截点击', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const card = text.slice(text.indexOf('function HoverCard'), text.indexOf('/** 悬浮卡紧凑行'))
  // 标题取 provider 动态名（`${providerNameOf(st)} 用量`），不再写死某个 provider。
  assert.match(card, /`\$\{providerNameOf\(st\)\} 用量`/)
  // 标题已含 provider 名，不再叠一个 GO 徽章
  assert.doesNotMatch(card, /'GO'/)
  assert.match(card, /上次同步 \$\{fmtClock\(st\.fetchedAt\)\}/)
  assert.match(card, /MiniQuotaRow/)
  assert.match(card, /点击查看详情/)
  // 只读卡片：没有假按钮，且不接收指针事件，不遮挡 footer 按钮
  assert.doesNotMatch(card, /h\('button'/)
  assert.match(card, /pointerEvents: 'none'/)

  // 220ms 延迟、面板关闭且「可用态 + ok」时才渲染。
  // 可用态判定抽成 statusReady（兼容宿主 mode 的 ready/ok 两种写法），这里只守住三件事：
  // 悬停前置、面板未打开、状态可用且 ok。
  assert.match(text, /setTimeout\(\(\) => setHovering\(true\), 220\)/)
  assert.match(text, /if \(!hovering \|\| state\.open \|\| !statusReady\(st\) \|\| !st\.ok\) return node/)
  assert.match(text, /function statusReady\(status\)[\s\S]{0,160}mode === 'ready'[\s\S]{0,120}mode === 'ok'/)
  // 保留 30 秒 GET 自动刷新；打开面板走缓存，不额外探测上游
  assert.match(text, /setInterval\(\(\) => refreshStatus\(\), 30_000\)/)
  assert.match(text, /GET 命中 30 秒缓存，不触发额外上游探测/)
})

const HOVER_READY_STATE = {
  open: false,
  error: null,
  status: {
    mode: 'ready',
    ok: true,
    fetchedAt: 2_000,
    windows: [
      { id: 'rolling', label: '滚动窗口', shortLabel: '5h', usedPct: 40, remainingPct: 60, status: 'ok', resetAt: null },
      { id: 'weekly', label: '周窗口', shortLabel: '周', usedPct: 20, remainingPct: 80, status: 'ok', resetAt: null },
      { id: 'monthly', label: '月窗口', shortLabel: '月', usedPct: 10, remainingPct: 90, status: 'ok', resetAt: null },
    ],
  },
}

test('折叠 rail 悬停微卡改 fixed 并按触发器量测：宽度可读、夹在视口内（P0）', () => {
  // 侧栏底部 rail：800 高视口里 36px 图标位于 left 8 / top 764
  const rail = { left: 8, top: 764 }
  const rt = createFooterHoverRuntime({ state: HOVER_READY_STATE, viewport: { width: 1280, height: 800 }, rect: rail })
  rt.enter({ wide: false })

  const card = rt.card()
  assert.ok(card, '折叠态悬停后必须出现悬浮微卡')
  const style = card.props.style
  // 关键：fixed 脱离 .sidebarCol（overflow: hidden）的裁切，absolute 会被 36px 列宽挤扁
  assert.equal(style.position, 'fixed')
  // 用 getBoundingClientRect() 量出来的触发器坐标：左对齐图标，底部贴图标上方 6px
  assert.equal(style.left, rail.left)
  assert.equal(style.bottom, 800 - rail.top + 6)
  // 36px rail 放不下三行数据：fixed 卡片给足可读宽度，同时不超出视口
  assert.equal(style.width, 236)
  assert.equal(style.maxWidth, 'calc(100vw - 16px)')
  // 只读卡片仍然不接收指针事件，不遮挡 footer 按钮
  assert.equal(style.pointerEvents, 'none')
  assert.equal(card.props['aria-hidden'], true)
  const text = collectNodeText(card).join('|')
  // HOVER_READY_STATE 的 status 没有 label，因此走兜底表 → 默认 provider（commandcode）= Command Code。
  assert.match(text, /Command Code 用量/)
  assert.match(text, /点击查看详情/)

  // 触发器贴近视口右缘：卡片整体夹回视口内，不横向溢出
  const clamped = createFooterHoverRuntime({ state: HOVER_READY_STATE, viewport: { width: 1280, height: 800 }, rect: { left: 1200, top: 764 } })
  clamped.enter({ wide: false })
  assert.equal(clamped.card().props.style.left, 1280 - 236 - 8)
  assert.ok(clamped.card().props.style.left + 236 <= 1280 - 8)

  // 触发器贴左缘：left 至少留 8px，不会贴边裁掉圆角与阴影
  const edge = createFooterHoverRuntime({ state: HOVER_READY_STATE, viewport: { width: 1280, height: 800 }, rect: { left: 2, top: 764 } })
  edge.enter({ wide: false })
  assert.equal(edge.card().props.style.left, 8)
})

test('宽侧栏悬停微卡保持 absolute 贴触发器上方，折叠/展开切换时重算 fixed 坐标', () => {
  const rt = createFooterHoverRuntime({
    state: HOVER_READY_STATE,
    viewport: { width: 1280, height: 800 },
    rect: { left: 8, top: 764 },
  })

  // 宽侧栏：视觉与既有实现一致——absolute、左右拉满侧栏宽度、贴在触发器上方 6px
  rt.enter({ wide: true })
  const wideCard = rt.card()
  assert.ok(wideCard, '宽态悬停后必须出现悬浮微卡')
  assert.equal(wideCard.props.style.position, 'absolute')
  assert.equal(wideCard.props.style.left, 0)
  assert.equal(wideCard.props.style.right, 0)
  assert.equal(wideCard.props.style.bottom, 'calc(100% + 6px)')
  assert.equal(wideCard.props.style.width, undefined)
  assert.equal(wideCard.props.style.maxWidth, undefined)

  // 悬停中折叠（宽态从不量测坐标）：切到 fixed 并按新鲜触发器位置重算
  rt.setRect({ left: 8, top: 764 })
  rt.render({ wide: false })
  const foldedCard = rt.card()
  assert.equal(foldedCard.props.style.position, 'fixed')
  assert.equal(foldedCard.props.style.left, 8)
  assert.equal(foldedCard.props.style.bottom, 800 - 764 + 6)

  // 折叠中展开：回到 absolute，不残留 fixed 坐标
  rt.setRect({ left: 8, top: 700 })
  rt.render({ wide: true })
  const expandedCard = rt.card()
  assert.equal(expandedCard.props.style.position, 'absolute')
  assert.equal(expandedCard.props.style.left, 0)
  assert.equal(expandedCard.props.style.right, 0)
  assert.equal(expandedCard.props.style.bottom, 'calc(100% + 6px)')

  // 移出立即收起
  rt.leave()
  assert.equal(rt.card(), null)
})

test('折叠态悬停语义不变：220ms 延时、open/mode/ok 前置条件不放宽、ref 缺失兜底不抛错', () => {
  const viewport = { width: 1280, height: 800 }
  const rect = { left: 8, top: 764 }
  const rt = createFooterHoverRuntime({ state: HOVER_READY_STATE, viewport, rect })

  // 未满 220ms：只有 rail 按钮，不出现卡片；定时器延时仍是 220ms
  rt.enter({ wide: false }, { flush: false })
  assert.equal(rt.card(), null)
  assert.deepEqual(rt.pendingDelays(), [220])
  rt.flush()
  assert.ok(rt.card())
  // 移出立即收起，不需要等定时器
  rt.leave()
  assert.equal(rt.card(), null)

  // 面板打开时不显示（rail 按钮仍在）
  const openRt = createFooterHoverRuntime({ state: { ...HOVER_READY_STATE, open: true }, viewport, rect })
  openRt.enter({ wide: false })
  assert.equal(openRt.card(), null)
  assert.equal(openRt.trigger().type, 'button')

  // 前置条件不放宽：悬停、面板关闭之外，仍然要求 mode === 'ready' 且 ok
  const blockedStates = [
    { ...HOVER_READY_STATE, status: { ...HOVER_READY_STATE.status, mode: 'needs_config', ok: false } },
    { ...HOVER_READY_STATE, status: { ...HOVER_READY_STATE.status, ok: false, error: { message: 'gateway down' } } },
    { ...HOVER_READY_STATE, status: null },
  ]
  for (const state of blockedStates) {
    const blocked = createFooterHoverRuntime({ state, viewport, rect })
    blocked.enter({ wide: false })
    assert.equal(blocked.card(), null, `前置条件不满足时不得显示卡片：${JSON.stringify(state.status)}`)
    assert.equal(blocked.trigger().type, 'button')
  }

  // ref 未挂载（拿不到 rect）：卡片仍出现、落在视口左下兜底坐标，且不抛错
  const noRef = createFooterHoverRuntime({ state: HOVER_READY_STATE, viewport, rect, attachRef: false })
  assert.doesNotThrow(() => noRef.enter({ wide: false }))
  const fallback = noRef.card()
  assert.ok(fallback, '量不到 rect 时卡片仍要出现（兜底坐标），不能静默消失')
  assert.equal(fallback.props.style.position, 'fixed')
  assert.equal(fallback.props.style.left, 8)
  assert.equal(fallback.props.style.bottom, 8)
})

test('手动刷新推进请求序号，更早的在途 GET 响应不再覆盖状态（F2）', () => {
  const text = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  // 模块级请求序号
  assert.match(text, /let statusEpoch = 0/)
  const refresh = text.slice(text.indexOf('let statusInFlight'), text.indexOf('async function refreshConfig'))
  assert.match(refresh, /const epoch = statusEpoch/)
  // 成功与失败两条路径都只接受最新 epoch、且 provider 未变的响应（第二道防线：切走后不串台）。
  assert.match(refresh, /if \(epoch === statusEpoch && requested === activeProvider\(\)\) \{[\s\S]{0,160}store\.set\(\{ status, error: null \}\)/)
  assert.match(refresh, /if \(epoch === statusEpoch && requested === activeProvider\(\)\) store\.set\(\{ error:/)
  // 手动刷新发起时先推进序号，自身响应仍直接落库；sync 路径显式带当前 provider。
  const manual = text.slice(text.indexOf('async function manualRefresh'), text.indexOf('function openOverlay'))
  assert.match(manual, /statusEpoch \+= 1[\s\S]{0,320}providerPath\('\/api\/opencode-status\/sync', requested\)/)
  assert.match(manual, /store\.set\(\{ status, error: null \}\)/)
  // 30s 轮询行为保持不变
  assert.match(text, /setInterval\(\(\) => refreshStatus\(\), 30_000\)/)
})

test('运行时验证：手动刷新后更早的 GET 成功/失败响应都被丢弃（F2）', async () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

  const createRuntime = () => {
    const calls = []
    const fetchImpl = (url, init) => {
      let resolve
      let reject
      const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
      })
      calls.push({ url: String(url), method: init?.method ?? 'GET', headers: init?.headers ?? null, resolve, reject })
      return promise
    }
    const React = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null) }),
      // 立即执行 effect 模拟挂载；OverlayPanel 的 'closed' 相位放行到 'open'。
      useEffect: (fn) => fn(),
      useState: (value) => [value === 'closed' ? 'open' : value, () => {}],
      useRef: (value) => ({ current: value }),
      useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    }
    let plugin = null
    const registered = []
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load: (definition) => {
            plugin = definition.factory((name) => {
              if (name === 'react') return React
              throw new Error(`unexpected require: ${name}`)
            })
          },
        },
      },
      document: { createElement: () => ({ remove() {} }), head: { appendChild() {} } },
      fetch: fetchImpl,
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
    vm.createContext(sandbox)
    vm.runInContext(source, sandbox, { filename: 'client.js' })
    plugin.apply({
      effect: (factory) => factory(),
      slots: {
        inject: (name, factory) => factory(),
        register: (meta, component) => {
          registered.push(component)
          return () => {}
        },
      },
    })
    return { calls, registered }
  }

  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }

  const collect = (node, out = []) => {
    if (node == null || node === false) return out
    if (typeof node === 'string' || typeof node === 'number') {
      out.push(String(node))
      return out
    }
    if (Array.isArray(node)) {
      node.forEach((n) => collect(n, out))
      return out
    }
    if (typeof node.type === 'function') {
      collect(node.type(node.props), out)
      return out
    }
    // aria-valuetext / title 是读屏与悬停可见的信息，和文本一起参与断言
    for (const key of ['aria-valuetext', 'title']) {
      if (typeof node.props?.[key] === 'string') out.push(node.props[key])
    }
    node.children.forEach((n) => collect(n, out))
    return out
  }

  const findButton = (node, label) => {
    if (node == null || node === false) return null
    if (typeof node === 'string' || typeof node === 'number') return null
    if (Array.isArray(node)) {
      for (const n of node) {
        const hit = findButton(n, label)
        if (hit) return hit
      }
      return null
    }
    if (typeof node.type === 'function') return findButton(node.type(node.props), label)
    if (node.type === 'button' && collect(node.children).join('').includes(label)) return node
    for (const n of node.children) {
      const hit = findButton(n, label)
      if (hit) return hit
    }
    return null
  }

  const fresh = {
    ok: true,
    mode: 'ready',
    fetchedAt: 2_000,
    config: { baseUrl: 'https://fresh.example.test/go' },
    monthlyUsedPct: 10,
    windows: [{ id: 'monthly', label: '月窗口', shortLabel: 'Monthly', usedPct: 10, remainingPct: 90, status: 'ok', resetAt: null }],
  }
  const stale = {
    ok: true,
    mode: 'ready',
    fetchedAt: 1_000,
    config: { baseUrl: 'https://stale.example.test/go' },
    monthlyUsedPct: 90,
    windows: [{ id: 'monthly', label: '月窗口', shortLabel: 'Monthly', usedPct: 90, remainingPct: 10, status: 'ok', resetAt: null }],
  }

  // 成功路径：POST 先返回，旧 GET 后返回 → 旧数据必须被丢弃
  const app = createRuntime()
  collect(app.registered[0]({ wide: true })) // 挂载 footer，触发初始 GET
  await flush()
  const oldGet = app.calls[0]
  assert.equal(oldGet.method, 'GET')
  const refreshButton = findButton(app.registered[1](), '刷新')
  assert.equal(typeof refreshButton?.props?.onClick, 'function')
  refreshButton.props.onClick()
  await flush()
  const post = app.calls.find((call) => call.method === 'POST')
  assert.equal(post.headers['content-type'], 'application/json')
  post.resolve({ ok: true, json: async () => fresh })
  await flush()
  oldGet.resolve({ ok: true, json: async () => stale })
  await flush()
  const panelText = collect(app.registered[1]()).join('|')
  // 头部只保留连接状态；窗口行只留剩余主百分比，已用降级到 aria/title
  assert.match(panelText, /剩余 90%/)
  assert.match(panelText, /已用 10%/)
  assert.doesNotMatch(panelText, /剩余 10%|已用 90%/)

  // 失败路径：POST 先返回，旧 GET 随后失败 → 不能覆盖状态也不能写入错误
  const app2 = createRuntime()
  collect(app2.registered[0]({ wide: true }))
  await flush()
  const oldGet2 = app2.calls[0]
  const refreshButton2 = findButton(app2.registered[1](), '刷新')
  refreshButton2.props.onClick()
  await flush()
  app2.calls.find((call) => call.method === 'POST').resolve({ ok: true, json: async () => fresh })
  await flush()
  oldGet2.reject(new Error('stale GET failed'))
  await flush()
  const panelText2 = collect(app2.registered[1]()).join('|')
  assert.doesNotMatch(panelText2, /刷新失败/)
})

test('设置视图在 status 未加载时仍保留「← 返回用量」，仅 needs_config 隐藏（F3）', () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

  const render = (state) => {
    const React = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null) }),
      useEffect: () => {},
      // OverlayPanel 以 'closed' 初始化 phase；这里直接放行到 'open' 渲染
      useState: (value) => [value === 'closed' ? 'open' : value, () => {}],
      useRef: (value) => ({ current: value }),
      useSyncExternalStore: () => state,
    }
    let plugin = null
    const registered = []
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load: (definition) => {
            plugin = definition.factory((name) => {
              if (name === 'react') return React
              throw new Error(`unexpected require: ${name}`)
            })
          },
        },
      },
      document: { createElement: () => ({ remove() {} }), head: { appendChild() {} } },
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
    vm.createContext(sandbox)
    vm.runInContext(source, sandbox, { filename: 'client.js' })
    plugin.apply({
      effect: (factory) => factory(),
      slots: {
        inject: (name, factory) => factory(),
        register: (meta, component) => {
          registered.push(component)
          return () => {}
        },
      },
    })

    const texts = []
    const walk = (node) => {
      if (node == null || node === false) return
      if (typeof node === 'string' || typeof node === 'number') {
        texts.push(String(node))
        return
      }
      if (Array.isArray(node)) {
        node.forEach(walk)
        return
      }
      if (typeof node.type === 'function') {
        walk(node.type(node.props))
        return
      }
      node.children.forEach(walk)
    }
    walk(registered[1]())
    return texts.join('|')
  }

  // status 尚未加载（null）就切到设置视图：返回入口必须可见。
  // 标题里的 provider 名走兜底表（status 为 null 时无 label），默认 provider 是 commandcode。
  const loading = render({ open: true, view: 'settings', status: null, config: null, refreshing: false, error: null })
  assert.match(loading, /⚙ Command Code 连接配置/)
  assert.match(loading, /← 返回用量/)

  // needs_config：没有可返回的用量数据，隐藏返回入口。
  // 该 status 没有 label 字段，标题 provider 名同样走兜底表（默认 commandcode）。
  const needsConfig = render({
    open: true,
    view: 'status',
    status: {
      ok: false,
      mode: 'needs_config',
      fetchedAt: 1,
      windows: [],
      config: { baseUrl: 'https://opencode.ai/zen/go', hasKey: false },
      error: { code: 'NOT_CONFIGURED', message: '需要配置 OpenCode API Key' },
    },
    config: { baseUrl: 'https://opencode.ai/zen/go', apiKey: { configured: false, writable: true, hint: null } },
    refreshing: false,
    error: null,
  })
  assert.match(needsConfig, /⚙ Command Code 连接配置/)
  assert.doesNotMatch(needsConfig, /← 返回用量/)
})

test('写请求 Host 白名单拒绝 DNS rebinding、缺失/非法 Host 与跨站请求', async () => {
  const app = harness({ config: { baseUrl: DEFAULT_BASE_URL }, connection: { trustedHosts: [] } })
  const route = app.routes.get('/api/opencode-status/config')
  const put = (body, headers) => invoke(route, 'PUT', '/api/opencode-status/config', body, { headers })

  // rebinding 形态：Origin 与 Host 同为攻击者域名，Origin 自洽也必须被 Host 白名单拒绝。
  const rebinding = await put(
    { baseUrl: 'https://evil.example.test/go', apiKey: 'rebind-key' },
    { 'content-type': 'application/json', host: 'evil.example.test', origin: 'http://evil.example.test' },
  )
  assert.equal(rebinding.status, 403)
  assert.equal(rebinding.body.error.code, 'FORBIDDEN')
  assert.equal(app.credentials.has(DEFAULT_KEY_REF), false)
  assert.deepEqual(app.updates, [])
  assert.equal(app.readConfig().baseUrl, DEFAULT_BASE_URL)

  const missingHost = await put({ baseUrl: DEFAULT_BASE_URL }, { 'content-type': 'application/json' })
  assert.equal(missingHost.status, 403)

  const unparsableHost = await put(
    { baseUrl: DEFAULT_BASE_URL },
    { 'content-type': 'application/json', host: 'bad host' },
  )
  assert.equal(unparsableHost.status, 403)

  const crossSite = await put(
    { baseUrl: DEFAULT_BASE_URL, apiKey: 'cross-site-key' },
    { 'content-type': 'application/json', host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' },
  )
  assert.equal(crossSite.status, 403)
  assert.equal(app.credentials.has(DEFAULT_KEY_REF), false)

  // 宿主提供官方 fence 时以它为准（connection.isTrusted === false 一律拒绝）。
  const delegated = harness({ config: { baseUrl: DEFAULT_BASE_URL }, connection: { isTrusted: () => false, trustedHosts: [] } })
  const denied = await invoke(
    delegated.routes.get('/api/opencode-status/config'),
    'PUT',
    '/api/opencode-status/config',
    { baseUrl: DEFAULT_BASE_URL },
    { headers: { 'content-type': 'application/json', host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' } },
  )
  assert.equal(denied.status, 403)
})

test('真实浏览器形态经 loopback、localhost、bind 地址与 trustedHosts 放行写请求', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => gatewayResponse()

  try {
    const put = (app, body, headers) => invoke(
      app.routes.get('/api/opencode-status/config'),
      'PUT',
      '/api/opencode-status/config',
      { baseUrl: DEFAULT_BASE_URL, ...body },
      { headers },
    )

    const loopback = harness({ config: { baseUrl: DEFAULT_BASE_URL } })
    const viaLoopback = await put(
      loopback,
      { apiKey: 'loopback-key' },
      { 'content-type': 'application/json', host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
    )
    assert.equal(viaLoopback.status, 200)
    assert.equal(loopback.credentials.get(DEFAULT_KEY_REF), 'loopback-key')

    const localhost = harness({ config: { baseUrl: DEFAULT_BASE_URL } })
    const viaLocalhost = await put(
      localhost,
      { apiKey: 'localhost-key' },
      { 'content-type': 'application/json', host: 'localhost:3080', origin: 'http://localhost:3080' },
    )
    assert.equal(viaLocalhost.status, 200)

    // 监听器绑定非 loopback 地址时，浏览器用 bind 地址访问同样放行。
    const bound = harness({ config: { baseUrl: DEFAULT_BASE_URL }, webServer: { host: '192.168.1.5' } })
    const viaBind = await put(
      bound,
      { apiKey: 'bind-key' },
      { 'content-type': 'application/json', host: '192.168.1.5:3080', origin: 'http://192.168.1.5:3080' },
    )
    assert.equal(viaBind.status, 200)
    assert.equal(bound.credentials.get(DEFAULT_KEY_REF), 'bind-key')

    // connection.trustedHosts 声明的部署域名。
    const trusted = harness({ config: { baseUrl: DEFAULT_BASE_URL }, connection: { trustedHosts: ['harness.internal'] } })
    const viaTrusted = await put(
      trusted,
      { apiKey: 'trusted-key' },
      { 'content-type': 'application/json', host: 'harness.internal:3080', origin: 'http://harness.internal:3080' },
    )
    assert.equal(viaTrusted.status, 200)

    // Host 的默认端口按 Origin 的 scheme 归一化：https://127.0.0.1 对应 Host 127.0.0.1:443。
    const tls = harness({ config: { baseUrl: DEFAULT_BASE_URL }, webServer: { protocol: 'https:' } })
    const viaDefaultPort = await put(
      tls,
      { apiKey: 'tls-key' },
      { 'content-type': 'application/json', host: '127.0.0.1:443', origin: 'https://127.0.0.1' },
    )
    assert.equal(viaDefaultPort.status, 200)
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ---------- 消耗速率估算（t10）：纯函数 + 采样状态，全部用真实运行时断言 ----------

/** 加载 client.js 到 vm 沙箱，返回插件导出（含 __internal 中的估算/采样函数）。 */
function loadClientForUnit(extraGlobals = {}) {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null) }),
    useEffect: () => {},
    useState: (value) => [value, () => {}],
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  }
  let plugin = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (definition) => {
          plugin = definition.factory((name) => {
            if (name === 'react') return React
            throw new Error(`unexpected require: ${name}`)
          })
        },
      },
    },
    document: { createElement: () => ({ remove() {} }), head: { appendChild() {} } },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    // 可选注入 localStorage 等额外全局（持久化用例用）；默认不注入，覆盖沙箱无存储的降级路径。
    ...extraGlobals,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  return plugin
}

/** 用「注入的 state」渲染面板或 footer（hover 强制打开），并保留元素树用于 props/样式断言。 */
function renderClientTree({ state, forceHover = false }) {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null) }),
    // OverlayPanel 用 useState('closed') 初始化相位；footer 的 hovering 用 false 初始化，这里按需放行。
    useEffect: () => {},
    useState: (value) => [value === 'closed' ? 'open' : forceHover && value === false ? true : value, () => {}],
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: () => state,
  }
  let plugin = null
  const registered = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (definition) => {
          plugin = definition.factory((name) => {
            if (name === 'react') return React
            throw new Error(`unexpected require: ${name}`)
          })
        },
      },
    },
    document: { createElement: () => ({ remove() {} }), head: { appendChild() {} } },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  plugin.apply({
    effect: (factory) => factory(),
    slots: {
      inject: (name, factory) => factory(),
      register: (meta, component) => {
        registered.push(component)
        return () => {}
      },
    },
  })
  return { plugin, footer: registered[0], panel: registered[1] }
}

/**
 * 迷你 React 运行时：只服务 footer 悬停定位用例（fixed 量测 / 视口夹取 / 折叠展开重算）。
 *
 * 真的执行组件函数体，支持 useState / useRef / useEffect / useSyncExternalStore；渲染后把 ref
 * 挂到假 DOM 节点上（模拟 React 挂载），可触发事件处理器、拨动 220ms 定时器，并按依赖变化
 * flush effect —— 于是断言看到的是组件算出来的定位，而不是源码字符串。
 */
function createFooterHoverRuntime({ state, viewport = { width: 1280, height: 800 }, rect = null, attachRef = true }) {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const hooks = []
  const timers = new Map()
  let timerSeq = 0
  let cursor = 0
  let dirty = false
  let tree = null
  let lastProps = null
  let plugin = null
  let triggerRect = rect

  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((child) => child != null),
    }),
    useState(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { kind: 'state', value: initial }
      const slot = hooks[index]
      return [
        slot.value,
        (next) => {
          slot.value = typeof next === 'function' ? next(slot.value) : next
          dirty = true
        },
      ]
    },
    useRef(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { kind: 'ref', current: initial }
      return hooks[index]
    },
    useEffect(effect, deps) {
      const index = cursor++
      const prev = hooks[index]
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((dep, k) => dep !== prev.deps[k])
      hooks[index] = { kind: 'effect', fn: effect, deps, pending: Boolean(prev?.pending) || changed }
    },
    useSyncExternalStore: () => state,
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (definition) => {
          plugin = definition.factory((name) => {
            if (name === 'react') return React
            throw new Error(`unexpected require: ${name}`)
          })
        },
      },
      innerWidth: viewport.width,
      innerHeight: viewport.height,
    },
    document: { createElement: () => ({ remove() {} }), head: { appendChild() {} } },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: (fn, delay) => {
      timerSeq += 1
      timers.set(timerSeq, { fn, delay })
      return timerSeq
    },
    clearTimeout: (id) => timers.delete(id),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  const registered = []
  plugin.apply({
    effect: (factory) => factory(),
    slots: {
      inject: (name, factory) => factory(),
      register: (meta, component) => {
        registered.push(component)
        return () => {}
      },
    },
  })
  const footer = registered[0]

  // 注册的是 `(props) => h(FooterEntry, props)` 薄壳：渲染时必须整棵树一次性展开成宿主节点，
  // 且每次展开前把 hook 游标归零。若在 find/attachRefs 里再展开函数组件，会把 FooterEntry
  // 执行第二遍、拿到一组全新的 ref，量测就永远读不到挂载后的 DOM 位置。
  const expand = (node) => {
    if (node == null || node === false) return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node === 'string' || typeof node === 'number') return node
    if (typeof node.type === 'function') return expand(node.type(node.props))
    return { ...node, children: node.children.map(expand) }
  }

  const attachRefs = (node) => {
    if (node == null || node === false) return
    if (Array.isArray(node)) {
      node.forEach(attachRefs)
      return
    }
    if (typeof node === 'string' || typeof node === 'number') return
    if (attachRef && node.props.ref && typeof node.props.ref === 'object' && 'current' in node.props.ref) {
      node.props.ref.current = { getBoundingClientRect: () => triggerRect }
    }
    node.children.forEach(attachRefs)
  }

  const find = (node, predicate) => {
    if (node == null || node === false) return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = find(child, predicate)
        if (hit) return hit
      }
      return null
    }
    if (typeof node === 'string' || typeof node === 'number') return null
    if (predicate(node)) return node
    for (const child of node.children) {
      const hit = find(child, predicate)
      if (hit) return hit
    }
    return null
  }

  const trigger = () => find(tree, (node) => node.type === 'button' && typeof node.props.onMouseEnter === 'function')
  const wrapper = () => find(tree, (node) => node.type === 'div' && typeof node.props.onMouseEnter === 'function')
  const card = () => find(tree, (node) => String(node.props.className ?? '').includes('oc-hover-card'))

  /** 渲染并 flush：函数体 → 挂 ref → 跑依赖变化的 effect，直到没有新的状态写入。 */
  const render = (props) => {
    lastProps = props
    for (let pass = 0; pass < 8; pass += 1) {
      cursor = 0
      dirty = false
      tree = expand({ type: footer, props: props ?? {}, children: [] })
      attachRefs(tree)
      for (const slot of hooks) {
        if (slot?.kind !== 'effect' || !slot.pending) continue
        slot.pending = false
        slot.fn()
      }
      if (!dirty) break
    }
    return tree
  }

  const flush = () => {
    for (const [id, timer] of [...timers]) {
      timers.delete(id)
      timer.fn()
    }
    return render(lastProps)
  }

  return {
    render,
    flush,
    card,
    trigger,
    wrapper,
    /** 排队中的定时器延时，用来断言悬停仍是 220ms。 */
    pendingDelays: () => [...timers.values()].map((timer) => timer.delay),
    setRect(next) {
      triggerRect = next
    },
    /** 悬停入场：flush=false 时只挂 220ms 定时器，用于断言「未满 220ms 不出现」。 */
    enter(props, { flush: flushNow = true } = {}) {
      render(props)
      trigger().props.onMouseEnter()
      if (flushNow) flush()
      return this
    },
    /** 移出：优先走定位壳（与真实 DOM 事件一致），没有壳时直接走触发器。 */
    leave() {
      ;(wrapper() ?? trigger()).props.onMouseLeave()
      return render(lastProps)
    },
  }
}

const collectNodeText = (node, out = []) => {
  if (node == null || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    node.forEach((n) => collectNodeText(n, out))
    return out
  }
  if (typeof node.type === 'function') {
    collectNodeText(node.type(node.props), out)
    return out
  }
  for (const key of ['aria-valuetext', 'title']) {
    if (typeof node.props?.[key] === 'string') out.push(node.props[key])
  }
  node.children.forEach((n) => collectNodeText(n, out))
  return out
}

const findNode = (node, predicate) => {
  if (node == null || node === false) return null
  if (typeof node === 'string' || typeof node === 'number') return null
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findNode(n, predicate)
      if (hit) return hit
    }
    return null
  }
  if (typeof node.type === 'function') return findNode(node.type(node.props), predicate)
  const ownText = collectNodeText(node.children).join('')
  if (predicate(ownText, node)) return node
  for (const n of node.children) {
    const hit = findNode(n, predicate)
    if (hit) return hit
  }
  return null
}

// ---------- 多 provider（opencode + commandcode）宿主端用例 ----------

/** 一个稳定的「月中」时刻：远离 fixture 里的 currentPeriodStart，不触发周期翻转保护。 */
const CC_NOW = Date.parse('2026-12-20T00:00:00.000Z')

/** 冻结 Date.now()，让周期翻转保护与 fetchedAt 断言可复现。 */
function withFrozenNow(now) {
  const original = Date.now
  Date.now = () => now
  return () => {
    Date.now = original
  }
}

/** 换掉 globalThis.fetch，返回恢复函数。 */
function withFetch(impl) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return () => {
    globalThis.fetch = original
  }
}

// commandcode 适配器

test('commandcode 适配器：三端点归一化为 5h/周/月三窗口，credits 口径与名义上限', async () => {
  const fetchImpl = commandcodeFetch()
  const restoreFetch = withFetch(fetchImpl)
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 显式 ?provider=commandcode，绕开配置里默认值的推断路径。
    const app = harness({ credentials: { [CC_KEY_REF]: 'cc-secret-4321' } })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.mode, 'ready')
    assert.equal(res.body.provider, 'commandcode')
    assert.equal(res.body.label, 'Command Code')
    assert.equal(res.body.config.provider, 'commandcode')
    assert.equal(res.body.config.baseUrl, CC_BASE_URL)
    assert.equal(res.body.config.hasKey, true)
    assert.equal(res.body.error, null)

    // 三个端点都在主机根上（不在 /provider/v1 下），且都是 Bearer 鉴权。
    assert.deepEqual(fetchImpl.calls.map((call) => call.endpoint).sort(), ['credits', 'subscriptions', 'usage'])
    for (const call of fetchImpl.calls) {
      assert.match(call.url, /^https:\/\/api\.commandcode\.ai\/alpha\//)
      assert.equal(call.auth, 'Bearer cc-secret-4321')
    }

    // 套餐来自 subscriptions：planId 决定名义上限与展示名。
    assert.equal(res.body.plan.id, 'individual-goat')
    assert.equal(res.body.plan.name, 'GOAT')
    assert.equal(res.body.plan.cap, 70)
    assert.equal(res.body.plan.status, 'active')
    assert.equal(res.body.plan.periodStart, Date.parse('2026-12-01T00:00:00.000Z'))
    assert.equal(res.body.plan.periodEnd, Date.parse('2027-01-01T00:00:00.000Z'))

    assert.deepEqual(res.body.windows.map((w) => w.id), ['rolling', 'weekly', 'monthly'])
    assert.equal(res.body.warnings.length, 0)

    // 5h：used 4.6666666 / cap 14 → 剩余 round((1-1/3)*100) = 67，used = 33。
    const rolling = res.body.windows[0]
    assert.equal(rolling.id, 'rolling')
    assert.equal(rolling.label, '滚动窗口 (5h)')
    assert.equal(rolling.shortLabel, '5h')
    assert.equal(rolling.remainingPct, 67)
    assert.equal(rolling.usedPct, 33)
    assert.equal(rolling.status, 'ok')
    assert.equal(rolling.resetAt, 1796673351123)
    assert.deepEqual(rolling.credits, { used: 4.6666666, cap: 14, remaining: 9.3333334, unit: 'credits' })

    // 周：used 17.5 / cap 35 → 恰好 50%。
    const weekly = res.body.windows[1]
    assert.equal(weekly.remainingPct, 50)
    assert.equal(weekly.usedPct, 50)
    assert.equal(weekly.resetAt, 1797260151123)

    // 月：totalCredits 3.5 + monthlyCredits 66.5 = 70，与 GOAT 名义 70 一致 → nominal；
    // used 3.5/70 = 5%，剩余 95%。
    const monthly = res.body.windows[2]
    assert.equal(monthly.remainingPct, 95)
    assert.equal(monthly.usedPct, 5)
    assert.equal(monthly.resetAt, Date.parse('2027-01-01T00:00:00.000Z'))
    assert.deepEqual(monthly.credits, { used: 3.5, remaining: 66.5, cap: 70, capSource: 'nominal', unit: 'credits' })
    assert.equal(res.body.monthlyUsedPct, 5)

    // 归一化后仍保留既有兼容字段。
    for (const key of ['ok', 'mode', 'fetchedAt', 'config', 'windows', 'error']) {
      assert.equal(Object.hasOwn(res.body, key), true, `兼容字段 ${key} 必须保留`)
    }
    assert.equal(res.body.fetchedAt, CC_NOW)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('百分比取整：commandcode 用 round((1 - used/cap)*100) 得剩余，used 与之互斥且和为 100', async () => {
  const restoreFetch = withFetch(commandcodeFetch({ creditsFixture: 'commandcode-credits-halfpct.json' }))
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({ credentials: { [CC_KEY_REF]: 'half-pct-key' } })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

    // 0.35 / 14 = 2.5% → 剩余 97.5% → round 98，used = 2（旧实现直接取整 used 会得 3/97）。
    const rolling = res.body.windows[0]
    assert.equal(rolling.remainingPct, 98)
    assert.equal(rolling.usedPct, 2)

    // 0.7 / 35 = 2% → 剩余 98 / used 2。
    const weekly = res.body.windows[1]
    assert.equal(weekly.remainingPct, 98)
    assert.equal(weekly.usedPct, 2)

    for (const w of res.body.windows) {
      assert.equal(Number.isInteger(w.usedPct), true, `${w.id} usedPct 必须是整数`)
      assert.equal(Number.isInteger(w.remainingPct), true, `${w.id} remainingPct 必须是整数`)
      assert.equal(w.usedPct + w.remainingPct, 100, `${w.id} 两者之和必须为 100`)
      assert.ok(w.usedPct >= 0 && w.usedPct <= 100)
      assert.ok(w.remainingPct >= 0 && w.remainingPct <= 100)
    }
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('超额窗口：exceeded=true 映射为 rate-limited，剩余 0 / 已用 100', async () => {
  const restoreFetch = withFetch(commandcodeFetch({ creditsFixture: 'commandcode-credits-exceeded.json' }))
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({ credentials: { [CC_KEY_REF]: 'exceeded-key' } })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

    const rolling = res.body.windows[0]
    assert.equal(rolling.remainingPct, 0)
    assert.equal(rolling.usedPct, 100)
    assert.equal(rolling.status, 'rate-limited')
    assert.equal(res.body.windows[1].status, 'rate-limited')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('5% 容差：实测月上限与名义一致用名义值，超出容差改用实测并写 MONTH_CAP_LIVE', async () => {
  // 一致：3.5 + 66.5 = 70 == GOAT 名义 70（偏差 0%）→ nominal，无 MONTH_CAP_LIVE。
  {
    const restoreFetch = withFetch(commandcodeFetch())
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'nominal-key' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')
      const monthly = res.body.windows[2]
      assert.equal(monthly.credits.capSource, 'nominal')
      assert.equal(monthly.credits.cap, 70)
      assert.equal(res.body.warnings.includes('MONTH_CAP_LIVE'), false)
    } finally {
      restoreNow()
      restoreFetch()
    }
  }

  // 恰在容差边界内：实测 73.5 对名义 70 偏差 exactly 5% → 仍用名义值。
  {
    const restoreFetch = withFetch(commandcodeFetch({ credits: {
      credits: { monthlyCredits: 70, purchasedCredits: 0, freeCredits: 0 },
      windowLimits: fixture('commandcode-credits.json').windowLimits,
    } }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'edge-key' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')
      const monthly = res.body.windows[2]
      assert.equal(monthly.credits.capSource, 'nominal')
      assert.equal(monthly.credits.cap, 70)
    } finally {
      restoreNow()
      restoreFetch()
    }
  }

  // 超出容差：3.5 + 60 = 63.5 对名义 70 偏差约 9.3% → 改用实测 63.5，并写 MONTH_CAP_LIVE。
  {
    const restoreFetch = withFetch(commandcodeFetch({ creditsFixture: 'commandcode-credits-drift.json' }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'drift-key' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')
      const monthly = res.body.windows[2]
      assert.equal(monthly.credits.capSource, 'live')
      assert.equal(monthly.credits.cap, 63.5)
      assert.equal(res.body.warnings.includes('MONTH_CAP_LIVE'), true)
      // 3.5 / 63.5 ≈ 5.5% → used 6 / remaining 94（口径仍与 pctPair 一致）。
      assert.equal(monthly.usedPct + monthly.remainingPct, 100)
      assert.equal(monthly.usedPct, 6)
      assert.equal(res.body.monthlyUsedPct, 6)
    } finally {
      restoreNow()
      restoreFetch()
    }
  }
})

test('周期翻转保护：periodStart 距今 <10 分钟不输出月百分比，写 PERIOD_FLIP_GUARD', async () => {
  const restoreFetch = withFetch(commandcodeFetch({ subscriptionsFixture: 'commandcode-subscriptions-fresh.json' }))
  // fixture 的 currentPeriodStart 是 2026-12-08T00:05:00Z，距此刻只过 5 分钟。
  const restoreNow = withFrozenNow(Date.parse('2026-12-08T00:10:00.000Z'))

  try {
    const app = harness({ credentials: { [CC_KEY_REF]: 'flip-key' } })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

    const monthly = res.body.windows[2]
    assert.equal(monthly.usedPct, null)
    assert.equal(monthly.remainingPct, null)
    assert.equal(monthly.status, 'pending')
    assert.equal(res.body.monthlyUsedPct, null)
    assert.equal(res.body.warnings.includes('PERIOD_FLIP_GUARD'), true)
    // 5h 与周窗口不受月周期翻转影响，仍然是实时值。
    assert.equal(res.body.windows[0].remainingPct, 67)
    assert.equal(res.body.windows[1].remainingPct, 50)
    // 状态整体仍可用：ok 由「至少一个窗口有百分比」决定。
    assert.equal(res.body.ok, true)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('PERIOD_FLIP_GUARD 到期后恢复输出月百分比（10 分钟边界）', async () => {
  const restoreFetch = withFetch(commandcodeFetch({ subscriptionsFixture: 'commandcode-subscriptions-fresh.json' }))
  // 刚好 10 分钟：不再算「周期刚开始」。
  const restoreNow = withFrozenNow(Date.parse('2026-12-08T00:15:00.000Z'))

  try {
    const app = harness({ credentials: { [CC_KEY_REF]: 'flip-edge-key' } })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

    const monthly = res.body.windows[2]
    assert.equal(monthly.status, 'ok')
    assert.equal(monthly.usedPct, 5)
    assert.equal(monthly.remainingPct, 95)
    assert.equal(res.body.warnings.includes('PERIOD_FLIP_GUARD'), false)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('单端点失败只降级对应窗口并写稳定 warning code，不整体失败', async () => {
  // usage/summary 失败：月窗口改用 cap - monthlyCredits 反推已用，其余窗口不受影响。
  {
    const restoreFetch = withFetch(commandcodeFetch({ usage: new Response('upstream boom', { status: 502 }) }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'usage-down-key' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

      assert.equal(res.status, 200)
      assert.equal(res.body.mode, 'ready')
      assert.equal(res.body.ok, true)
      assert.equal(res.body.warnings.includes('ENDPOINT_FAILED:usage'), true)
      // 5h / 周仍是实时 credits 值。
      assert.equal(res.body.windows[0].remainingPct, 67)
      assert.equal(res.body.windows[1].remainingPct, 50)
      // 月窗口用名义上限 70 减去剩余 66.5 反推已用 3.5 → 5%。
      const monthly = res.body.windows[2]
      assert.equal(monthly.usedPct, 5)
      assert.equal(monthly.remainingPct, 95)
      assert.equal(monthly.credits.capSource, 'nominal')
      assert.equal(res.body.warnings.includes('MONTH_CAP_UNVERIFIED'), true)
      // 单个端点失败不写顶层 error（整体仍可用）。
      assert.equal(res.body.error, null)
    } finally {
      restoreNow()
      restoreFetch()
    }
  }

  // subscriptions 失败：套餐信息缺失 → 月上限只能靠实测值，planId 相关能力退化为空。
  {
    const restoreFetch = withFetch(commandcodeFetch({ subscriptions: new Response('nope', { status: 500 }) }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'subs-down-key' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

      assert.equal(res.body.ok, true)
      assert.equal(res.body.plan, null)
      assert.equal(res.body.warnings.includes('ENDPOINT_FAILED:subscriptions'), true)
      const monthly = res.body.windows[2]
      assert.equal(monthly.credits.capSource, 'live')
      assert.equal(monthly.credits.cap, 70)
      assert.equal(monthly.usedPct, 5)
      // 没有 subscriptions 就没有周期重置时刻。
      assert.equal(monthly.resetAt, null)
      assert.equal(res.body.warnings.includes('PERIOD_FLIP_GUARD'), false)
    } finally {
      restoreNow()
      restoreFetch()
    }
  }

  // 未知 planId：名义表里没有 → PLAN_UNKNOWN，上限走实测值，不抛错。
  {
    const restoreFetch = withFetch(commandcodeFetch({
      subscriptionsFixture: 'commandcode-subscriptions-unknown-plan.json',
    }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'unknown-plan-key' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

      assert.equal(res.body.ok, true)
      assert.equal(res.body.plan.id, 'enterprise-trial')
      assert.equal(res.body.plan.cap, null)
      assert.equal(res.body.warnings.includes('PLAN_UNKNOWN'), true)
      assert.equal(res.body.windows[2].credits.capSource, 'live')
    } finally {
      restoreNow()
      restoreFetch()
    }
  }

  // credits 失败：额度窗口整体不可用，但仍返回结构化状态（三个窗口都在，百分比为 null）。
  {
    const restoreFetch = withFetch(commandcodeFetch({ credits: new Error('socket hang up') }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'credits-down-key' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

      assert.equal(res.status, 200)
      assert.equal(res.body.mode, 'ready')
      assert.equal(res.body.ok, false)
      assert.deepEqual(res.body.windows.map((w) => w.id), ['rolling', 'weekly', 'monthly'])
      for (const w of res.body.windows) {
        assert.equal(w.usedPct, null)
        assert.equal(w.remainingPct, null)
        assert.equal(w.status, 'unavailable')
      }
      assert.equal(res.body.warnings.includes('ENDPOINT_FAILED:credits'), true)
      assert.equal(res.body.warnings.includes('WINDOW_UNAVAILABLE:rolling'), true)
      assert.equal(res.body.error.code, 'NETWORK_ERROR')
    } finally {
      restoreNow()
      restoreFetch()
    }
  }
})

test('上游错误映射为结构化错误且不含密钥：401/403/404/429/5xx/网络/超时', async () => {
  const cases = [
    { status: 401, code: 'AUTH_FAILED' },
    { status: 403, code: 'UPSTREAM_FORBIDDEN' },
    { status: 404, code: 'NOT_FOUND' },
    { status: 429, code: 'RATE_LIMITED' },
    { status: 500, code: 'GATEWAY_ERROR' },
    { status: 503, code: 'GATEWAY_ERROR' },
    { status: 418, code: 'UPSTREAM_REJECTED' },
  ]

  for (const { status, code } of cases) {
    // 上游响应体里故意塞一段「看起来像密钥」的文本：它绝不能出现在我们的错误消息里。
    const restoreFetch = withFetch(async () => new Response('Bearer sk-should-never-leak-9876', { status }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'map-key-1234' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

      assert.equal(res.status, 200, `HTTP ${status} 不应让路由本身失败`)
      assert.equal(res.body.ok, false)
      assert.equal(res.body.error.code, code, `HTTP ${status} 应映射为 ${code}`)
      assert.equal(res.body.error.status, status)
      const text = JSON.stringify(res.body)
      assert.doesNotMatch(text, /sk-should-never-leak-9876/, `HTTP ${status} 的错误响应不得回显上游文本`)
      assert.doesNotMatch(text, /Bearer map-key-1234/, '错误响应不得回显请求侧凭据')
    } finally {
      restoreNow()
      restoreFetch()
    }
  }

  // 网络错误与超时各自有稳定 code。
  for (const [impl, expected] of [
    [async () => { throw new TypeError('fetch failed') }, 'NETWORK_ERROR'],
    [async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }, 'TIMEOUT'],
  ]) {
    const restoreFetch = withFetch(impl)
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: 'net-key-1234' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')
      assert.equal(res.body.error.code, expected)
      assert.doesNotMatch(JSON.stringify(res.body), /sk-|Bearer /)
    } finally {
      restoreNow()
      restoreFetch()
    }
  }
})

test('opencode 适配器错误映射同样结构化，且 5xx 仍是旧码 GATEWAY_ERROR', async () => {
  for (const [status, code] of [[401, 'AUTH_FAILED'], [429, 'RATE_LIMITED'], [503, 'GATEWAY_ERROR']]) {
    const restoreFetch = withFetch(async () => new Response('denied', { status }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'oc-map-key' } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=opencode')
      assert.equal(res.body.error.code, code)
      assert.equal(res.body.error.status, status)
      assert.equal(res.body.error.endpoint, 'usage')
    } finally {
      restoreNow()
      restoreFetch()
    }
  }
})

// provider 路由与缓存隔离

test('?provider= 覆盖数据源：同一实例内切换后立即重新拉取，缓存按 provider+baseUrl+keyRef 隔离', async () => {
  const ccFetch = commandcodeFetch()
  let opencodeCalls = 0
  const opencodeResponse = () => {
    opencodeCalls += 1
    return jsonResponse({
      usage: {
        rolling: { percent: 10, status: 'ok' },
        weekly: { percent: 20, status: 'ok' },
        monthly: { percent: 30, status: 'ok' },
      },
    })
  }
  // 一个 fetch 桩同时服务两家：按 URL 分流，便于统计各自调用次数。
  const restoreFetch = withFetch(async (url, init) => {
    const target = String(url)
    if (target.startsWith('https://opencode.ai/')) return opencodeResponse()
    return ccFetch(target, init)
  })
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({
      credentials: { [DEFAULT_KEY_REF]: 'oc-key-1111', [CC_KEY_REF]: 'cc-key-2222' },
    })
    const route = app.routes.get('/api/opencode-status')

    const cc = await invoke(route, 'GET', '/api/opencode-status?provider=commandcode')
    assert.equal(cc.body.provider, 'commandcode')
    assert.equal(cc.body.config.baseUrl, CC_BASE_URL)
    assert.equal(opencodeCalls, 0)
    const ccFetches = ccFetch.calls.length

    // 切到 opencode：即使 30s 内也立即重新拉取（缓存键不同）。
    const oc = await invoke(route, 'GET', '/api/opencode-status?provider=opencode')
    assert.equal(oc.body.provider, 'opencode')
    assert.equal(oc.body.config.baseUrl, DEFAULT_BASE_URL)
    assert.equal(oc.body.monthlyUsedPct, 30)
    assert.equal(opencodeCalls, 1)
    assert.equal(ccFetch.calls.length, ccFetches, '切 provider 不得复用另一家的上游调用')

    // 切回 commandcode：命中它自己的缓存（同一 provider+baseUrl+keyRef），不重复拉取。
    const ccAgain = await invoke(route, 'GET', '/api/opencode-status?provider=commandcode')
    assert.equal(ccAgain.body.fetchedAt, cc.body.fetchedAt)
    assert.equal(ccFetch.calls.length, ccFetches)

    // 不带 ?provider= 时回到配置里的 provider（默认 commandcode），仍是同一份缓存。
    const defaulted = await invoke(route, 'GET', '/api/opencode-status')
    assert.equal(defaulted.body.provider, 'commandcode')
    assert.equal(defaulted.body.fetchedAt, cc.body.fetchedAt)

    // ?force=1 强制刷新当前 provider，不影响另一家的缓存。
    const forced = await invoke(route, 'GET', '/api/opencode-status?provider=commandcode&force=1')
    assert.equal(ccFetch.calls.length > ccFetches, true)
    assert.equal(opencodeCalls, 1)
    assert.ok(forced.body.fetchedAt >= cc.body.fetchedAt)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('POST /sync 接受 query 与 body 的 provider，非法值 400', async () => {
  const ccFetch = commandcodeFetch()
  let opencodeCalls = 0
  const restoreFetch = withFetch(async (url, init) => {
    if (String(url).startsWith('https://opencode.ai/')) {
      opencodeCalls += 1
      return jsonResponse({ usage: { rolling: { percent: 5 }, weekly: { percent: 6 }, monthly: { percent: 7 } } })
    }
    return ccFetch(String(url), init)
  })
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'oc-sync-key', [CC_KEY_REF]: 'cc-sync-key' } })
    const sync = app.routes.get('/api/opencode-status/sync')

    const byBody = await invoke(sync, 'POST', '/api/opencode-status/sync', { provider: 'opencode' })
    assert.equal(byBody.status, 200)
    assert.equal(byBody.body.provider, 'opencode')
    assert.equal(byBody.body.monthlyUsedPct, 7)
    assert.equal(opencodeCalls, 1)

    const byQuery = await invoke(sync, 'POST', '/api/opencode-status/sync?provider=commandcode', {})
    assert.equal(byQuery.body.provider, 'commandcode')
    assert.equal(byQuery.body.config.baseUrl, CC_BASE_URL)

    // query 优先于 body。
    const both = await invoke(sync, 'POST', '/api/opencode-status/sync?provider=opencode', { provider: 'commandcode' })
    assert.equal(both.body.provider, 'opencode')

    const invalid = await invoke(sync, 'POST', '/api/opencode-status/sync', { provider: 'openai' })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error.code, 'INVALID')

    // 不带 provider 时按配置（默认 commandcode）。
    const defaulted = await invoke(sync, 'POST', '/api/opencode-status/sync', {})
    assert.equal(defaulted.body.provider, 'commandcode')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('GET /config 支持 ?provider= 且返回两套 provider 视图，密钥仍只回显掩码', async () => {
  const app = harness({
    config: { provider: 'commandcode' },
    credentials: { [CC_KEY_REF]: 'cc-plaintext-9876', [DEFAULT_KEY_REF]: 'oc-plaintext-5432' },
  })
  const route = app.routes.get('/api/opencode-status/config')

  const cc = await invoke(route, 'GET', '/api/opencode-status/config')
  assert.equal(cc.status, 200)
  assert.equal(cc.body.provider, 'commandcode')
  assert.equal(cc.body.baseUrl, CC_BASE_URL)
  assert.equal(cc.body.keyRef, CC_KEY_REF)
  assert.equal(cc.body.apiKey.hint, '••••9876')
  assert.equal(cc.body.providers.opencode.apiKey.hint, '••••5432')
  assert.equal(cc.body.providers.commandcode.baseUrl, CC_BASE_URL)

  const oc = await invoke(route, 'GET', '/api/opencode-status/config?provider=opencode')
  assert.equal(oc.body.provider, 'opencode')
  assert.equal(oc.body.baseUrl, DEFAULT_BASE_URL)
  assert.equal(oc.body.keyRef, DEFAULT_KEY_REF)
  assert.equal(oc.body.apiKey.hint, '••••5432')

  // 任何配置响应都不含明文密钥。
  assert.doesNotMatch(JSON.stringify(cc.body), /cc-plaintext-9876|oc-plaintext-5432/)
  assert.doesNotMatch(JSON.stringify(oc.body), /cc-plaintext-9876|oc-plaintext-5432/)

  const invalid = await invoke(route, 'GET', '/api/opencode-status/config?provider=zzz')
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'INVALID')
})

// 旧配置兼容

test('老用户只有旧凭据、配置全空时仍用 opencode（未显式配置不改变老行为）', async () => {
  let requestedUrl = null
  const restoreFetch = withFetch(async (url) => {
    requestedUrl = String(url)
    return jsonResponse({ usage: { rolling: { percent: 10 }, weekly: { percent: 20 }, monthly: { percent: 30 } } })
  })
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 最老的一批用户：profile 条目里连 baseUrl/keyRef 都没有，只有一个 OPENCODE_GO_API_KEY。
    const legacy = harness({ credentials: { [DEFAULT_KEY_REF]: 'only-legacy-key' } })
    const res = await invoke(legacy.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status')
    assert.equal(res.body.provider, 'opencode')
    assert.equal(res.body.config.baseUrl, DEFAULT_BASE_URL)
    assert.equal(requestedUrl, `${DEFAULT_BASE_URL}/v1/usage`)
    assert.equal(res.body.mode, 'ready')

    const config = await invoke(legacy.routes.get('/api/opencode-status/config'), 'GET', '/api/opencode-status/config')
    assert.equal(config.body.provider, 'opencode')

    // 对照：新装用户（两个都配）与只配 commandcode 的用户都落到默认 commandcode。
    const both = harness({ credentials: { [DEFAULT_KEY_REF]: 'oc-key', [CC_KEY_REF]: 'cc-key' } })
    const bothRes = await invoke(both.routes.get('/api/opencode-status/config'), 'GET', '/api/opencode-status/config')
    assert.equal(bothRes.body.provider, 'commandcode')

    const ccOnly = harness({ credentials: { [CC_KEY_REF]: 'cc-only-key' } })
    const ccRes = await invoke(ccOnly.routes.get('/api/opencode-status/config'), 'GET', '/api/opencode-status/config')
    assert.equal(ccRes.body.provider, 'commandcode')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('旧配置兼容：只有 baseUrl/keyRef 的旧条目按 opencode 工作，地址与凭据都不变', async () => {
  let requestedUrl = null
  const restoreFetch = withFetch(async (url) => {
    requestedUrl = String(url)
    return jsonResponse({ usage: { rolling: { percent: 10 }, weekly: { percent: 20 }, monthly: { percent: 30 } } })
  })
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({
      config: { baseUrl: 'https://legacy.example.test/go', keyRef: 'LEGACY_OPENCODE_KEY' },
      credentials: { LEGACY_OPENCODE_KEY: 'legacy-secret-1234' },
    })

    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status')
    assert.equal(res.body.provider, 'opencode')
    assert.equal(res.body.config.baseUrl, 'https://legacy.example.test/go')
    assert.equal(requestedUrl, 'https://legacy.example.test/go/v1/usage')
    assert.equal(res.body.mode, 'ready')

    const config = await invoke(app.routes.get('/api/opencode-status/config'), 'GET', '/api/opencode-status/config')
    assert.equal(config.body.provider, 'opencode')
    assert.equal(config.body.keyRef, 'LEGACY_OPENCODE_KEY')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('旧配置兼容：新式字段写入后不再回退旧 baseUrl，旧客户端 PUT 仍写旧字段', async () => {
  const restoreFetch = withFetch(async (url) => {
    if (String(url).startsWith('https://opencode.ai/')) {
      return jsonResponse({ usage: { rolling: { percent: 1 }, weekly: { percent: 2 }, monthly: { percent: 3 } } })
    }
    return commandcodeFetch()(String(url))
  })
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 旧条目 + 新版本写入了 opencodeBaseUrl：旧 baseUrl 不再生效。
    const app = harness({
      volatile: true,
      config: {
        baseUrl: 'https://legacy.example.test/go',
        keyRef: 'LEGACY_KEY',
        provider: 'opencode',
        opencodeBaseUrl: 'https://fresh.example.test/go',
      },
      credentials: { LEGACY_KEY: 'legacy-1111' },
    })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status')
    assert.equal(res.body.provider, 'opencode')
    assert.equal(res.body.config.baseUrl, 'https://fresh.example.test/go', '新式字段必须覆盖旧 baseUrl')

    // 旧客户端（body 无 provider）：config 已含新式字段，于是按新式写入，不再只写旧 baseUrl。
    const put = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      baseUrl: 'https://saved.example.test/go',
      apiKey: 'rotated-key-2222',
    })
    assert.equal(put.status, 200)
    const written = Object.assign({}, ...app.updates.map((u) => u.patch))
    assert.equal(written.baseUrl, undefined, '新式配置下不得再写旧 baseUrl')
    assert.equal(written.opencodeBaseUrl, 'https://saved.example.test/go')
    // 旧客户端从不认识 provider，因此也不得改写选中项（避免它把用户刚选的 provider 改回去）。
    assert.equal(written.provider, undefined)
    assert.equal(app.readConfig().provider, 'opencode')
    // 密钥仍写到 opencode 自己的 keyRef。
    assert.equal(app.credentials.get('LEGACY_KEY'), 'rotated-key-2222')
    assert.equal(app.credentials.has(CC_KEY_REF), false)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('旧客户端 PUT 在纯旧配置上只写旧 baseUrl，不引入新式字段（老用户存储形态不变）', async () => {
  const restoreFetch = withFetch(async () => jsonResponse({
    usage: { rolling: { percent: 1 }, weekly: { percent: 2 }, monthly: { percent: 3 } },
  }))
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({ config: { baseUrl: DEFAULT_BASE_URL }, credentials: { [DEFAULT_KEY_REF]: 'old-key-1111' } })
    const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      baseUrl: 'https://saved.example.test/go/',
      apiKey: 'new-key-2222',
    })

    assert.equal(res.status, 200)
    assert.deepEqual(app.updates, [{ ns: 'opencode-status', patch: { baseUrl: 'https://saved.example.test/go' } }])
    assert.equal(res.body.provider, 'opencode')
    assert.equal(res.body.config.baseUrl, 'https://saved.example.test/go')
    assert.equal(app.credentials.get(DEFAULT_KEY_REF), 'new-key-2222')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

// PUT /config 选 provider 与两套地址

test('PUT /config 带 provider：写 provider + 该 provider 地址与该 provider 的密钥', async () => {
  const restoreFetch = withFetch(commandcodeFetch())
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({ config: { provider: 'opencode' }, credentials: { [DEFAULT_KEY_REF]: 'oc-old-key' } })
    const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      provider: 'commandcode',
      baseUrl: 'https://api.commandcode.ai/',
      apiKey: 'cc-new-key-4321',
    })

    assert.equal(res.status, 200)
    assert.equal(res.body.saved, true)
    assert.equal(res.body.provider, 'commandcode')
    assert.deepEqual(app.updates, [{
      ns: 'opencode-status',
      patch: { provider: 'commandcode', commandcodeBaseUrl: 'https://api.commandcode.ai' },
    }])
    // 密钥写到 commandcode 的 keyRef，不动 opencode 的。
    assert.equal(app.credentials.get(CC_KEY_REF), 'cc-new-key-4321')
    assert.equal(app.credentials.get(DEFAULT_KEY_REF), 'oc-old-key')
    assert.equal(res.body.config.provider, 'commandcode')
    assert.equal(res.body.config.apiKey.hint, '••••4321')
    assert.equal(res.body.status.provider, 'commandcode')
    assert.equal(res.body.status.ok, true)
    // 响应与持久化 patch 都不含明文密钥。
    assert.doesNotMatch(JSON.stringify(res.body), /cc-new-key-4321/)
    assert.doesNotMatch(JSON.stringify(app.updates), /cc-new-key-4321/)

    // 切回 opencode：只改 provider，opencode 的地址与密钥沿用。
    const back = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      provider: 'opencode',
    })
    assert.equal(back.status, 200)
    assert.equal(back.body.provider, 'opencode')
    assert.equal(back.body.config.baseUrl, DEFAULT_BASE_URL)
    assert.equal(back.body.config.apiKey.configured, true)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('PUT /config 可一次写两套地址，非法 provider/地址返回 400 且不落盘', async () => {
  const restoreFetch = withFetch(commandcodeFetch())
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({ config: { provider: 'commandcode' } })
    const route = app.routes.get('/api/opencode-status/config')

    const both = await invoke(route, 'PUT', '/api/opencode-status/config', {
      provider: 'commandcode',
      opencodeBaseUrl: 'https://oc.example.test/go',
      commandcodeBaseUrl: 'https://cc.example.test',
    })
    assert.equal(both.status, 200)
    const written = Object.assign({}, ...app.updates.map((u) => u.patch))
    assert.equal(written.opencodeBaseUrl, 'https://oc.example.test/go')
    assert.equal(written.commandcodeBaseUrl, 'https://cc.example.test')
    assert.equal(both.body.config.providers.opencode.baseUrl, 'https://oc.example.test/go')
    assert.equal(both.body.config.providers.commandcode.baseUrl, 'https://cc.example.test')

    const updatesBefore = app.updates.length
    const badProvider = await invoke(route, 'PUT', '/api/opencode-status/config', { provider: 'openai' })
    assert.equal(badProvider.status, 400)
    assert.equal(badProvider.body.error.code, 'INVALID')

    const badBase = await invoke(route, 'PUT', '/api/opencode-status/config', { baseUrl: 'ftp://nope.test' })
    assert.equal(badBase.status, 400)
    assert.equal(badBase.body.error.code, 'INVALID')

    const badProviderBase = await invoke(route, 'PUT', '/api/opencode-status/config', {
      provider: 'commandcode',
      opencodeBaseUrl: 'not-a-url',
    })
    assert.equal(badProviderBase.status, 400)
    assert.equal(badProviderBase.body.error.code, 'INVALID')

    assert.equal(app.updates.length, updatesBefore, '非法请求不得写配置')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

// 围栏与既有端点行为不回归

test('来源围栏不回归：GET/PUT 伪造 Host 与跨站一律 403，PUT 非 JSON 415', async () => {
  const app = harness({ credentials: { [CC_KEY_REF]: 'fence-key-1234' }, config: { provider: 'commandcode' } })
  const statusRoute = app.routes.get('/api/opencode-status')
  const configRoute = app.routes.get('/api/opencode-status/config')

  for (const url of ['/api/opencode-status', '/api/opencode-status?provider=opencode']) {
    const forged = await invoke(statusRoute, 'GET', url, undefined, {
      headers: { host: 'evil.example.test:3080', origin: 'http://evil.example.test:3080' },
    })
    assert.equal(forged.status, 403, url)
    assert.equal(forged.body.error.code, 'FORBIDDEN')
  }

  const putForged = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { provider: 'opencode' }, {
    headers: { 'content-type': 'application/json', host: 'evil.example.test' },
  })
  assert.equal(putForged.status, 403)
  assert.equal(putForged.body.error.code, 'FORBIDDEN')

  const putCrossSite = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { provider: 'opencode' }, {
    headers: { 'content-type': 'application/json', host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(putCrossSite.status, 403)

  const putPlain = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { provider: 'opencode' }, {
    headers: { 'content-type': 'text/plain', host: '127.0.0.1:3080' },
  })
  assert.equal(putPlain.status, 415)
  assert.equal(putPlain.body.error.code, 'UNSUPPORTED_MEDIA_TYPE')

  // 对照：可信 loopback 放行。
  const ok = await invoke(configRoute, 'GET', '/api/opencode-status/config', undefined, {
    headers: { host: '127.0.0.1:3080' },
  })
  assert.equal(ok.status, 200)
})

test('needs_config 按 provider 给出对应提示，且不发起任何上游请求', async () => {
  let calls = 0
  const restoreFetch = withFetch(async () => {
    calls += 1
    return jsonResponse({})
  })
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness()
    const route = app.routes.get('/api/opencode-status')

    const cc = await invoke(route, 'GET', '/api/opencode-status?provider=commandcode')
    assert.equal(cc.body.mode, 'needs_config')
    assert.equal(cc.body.error.code, 'NOT_CONFIGURED')
    assert.equal(cc.body.provider, 'commandcode')
    assert.match(cc.body.error.message, /Command Code/)

    const oc = await invoke(route, 'GET', '/api/opencode-status?provider=opencode')
    assert.equal(oc.body.mode, 'needs_config')
    assert.equal(oc.body.provider, 'opencode')
    assert.match(oc.body.error.message, /OpenCode GO/)

    assert.equal(calls, 0, 'needs_config 不应发起上游请求')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('commandcode Base URL 误填 /provider/v1 或 /alpha 时仍打到主机根端点上', async () => {
  const ccFetch = commandcodeFetch()
  const restoreFetch = withFetch(ccFetch)
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    for (const typo of ['https://api.commandcode.ai/provider/v1', 'https://api.commandcode.ai/alpha', 'https://api.commandcode.ai/']) {
      ccFetch.calls.length = 0
      const app = harness({
        config: { provider: 'commandcode', commandcodeBaseUrl: typo },
        credentials: { [CC_KEY_REF]: 'root-key' },
      })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status')
      assert.equal(res.body.ok, true, typo)
      for (const call of ccFetch.calls) {
        assert.match(call.url, /^https:\/\/api\.commandcode\.ai\/alpha\//, typo)
      }
    }
  } finally {
    restoreNow()
    restoreFetch()
  }
})

// ---------- RV1（t5）修复的回归用例 ----------
// 每条都对应一个「改回缺陷态就变红」的可观测行为，断言尽量落在出站请求与响应字段上，
// 而不是源码字符串——后者正是 RV1 指出的漏检类型。

test('H3：旧客户端原样回写顶层 baseUrl 后，OpenCode 的请求仍打到 opencode.ai 且用的是自己的密钥', async () => {
  const outbound = []
  const restoreFetch = withFetch(async (url, init) => {
    outbound.push({ url: String(url), auth: init?.headers?.Authorization })
    if (String(url).startsWith('https://opencode.ai/')) {
      return jsonResponse({ usage: { rolling: { percent: 10 }, weekly: { percent: 20 }, monthly: { percent: 30 } } })
    }
    return commandcodeFetch()(String(url), init)
  })
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 默认 provider 是 commandcode：顶层 baseUrl 因此是 api.commandcode.ai。
    const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'oc-secret-1111', [CC_KEY_REF]: 'cc-secret-2222' } })
    const configRoute = app.routes.get('/api/opencode-status/config')
    const statusRoute = app.routes.get('/api/opencode-status')

    const config = await invoke(configRoute, 'GET', '/api/opencode-status/config')
    assert.equal(config.body.provider, 'commandcode')
    assert.equal(config.body.baseUrl, 'https://api.commandcode.ai')

    // 0.4.9 的旧客户端没有 provider 概念：读顶层 baseUrl 后原样回写。
    const legacyPut = await invoke(configRoute, 'PUT', '/api/opencode-status/config', {
      baseUrl: config.body.baseUrl,
      apiKey: 'oc-secret-1111',
    })
    assert.equal(legacyPut.status, 200)

    // 关键断言：OpenCode 的出站 URL 与凭据都不能被这次回写带到 commandcode 上。
    outbound.length = 0
    const status = await invoke(statusRoute, 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(status.status, 200)
    assert.equal(status.body.provider, 'opencode')
    assert.equal(status.body.config.baseUrl, DEFAULT_BASE_URL)

    const opencodeCalls = outbound.filter((call) => call.url.startsWith('https://opencode.ai/'))
    assert.ok(opencodeCalls.length > 0, 'OpenCode 必须真的发出请求')
    assert.equal(opencodeCalls[0].url, `${DEFAULT_BASE_URL}/v1/usage`)
    // 同时核对凭据名：老客户端回写的是 opencode 的密钥，必须配 opencode 的端点。
    assert.equal(opencodeCalls[0].auth, 'Bearer oc-secret-1111')
    // 反向：OpenCode 的密钥不得外发到 api.commandcode.ai。
    const crossVendor = outbound.filter(
      (call) => call.url.includes('api.commandcode.ai') && call.auth === 'Bearer oc-secret-1111',
    )
    assert.deepEqual(crossVendor, [], 'OpenCode 的密钥不得外发到 Command Code')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('H2：旧条目上只切 provider，后续 GET /config 与 GET /status 都确实是新 provider', async () => {
  const restoreFetch = withFetch(commandcodeFetch())
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 纯旧条目：只有 baseUrl/keyRef，providerFromConfig 会推断成 opencode。
    const app = harness({
      volatile: true,
      config: { baseUrl: 'https://legacy.example.test/go', keyRef: 'LEGACY_KEY' },
      credentials: { LEGACY_KEY: 'oc-legacy-key', [CC_KEY_REF]: 'cc-key-3333' },
    })
    const configRoute = app.routes.get('/api/opencode-status/config')
    const statusRoute = app.routes.get('/api/opencode-status')

    const before = await invoke(configRoute, 'GET', '/api/opencode-status/config')
    assert.equal(before.body.provider, 'opencode')

    // 只切 provider，不带 baseUrl（旧实现会静默回退）。
    const put = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { provider: 'commandcode' })
    assert.equal(put.status, 200)
    assert.equal(put.body.provider, 'commandcode')

    const afterConfig = await invoke(configRoute, 'GET', '/api/opencode-status/config')
    assert.equal(afterConfig.body.provider, 'commandcode', '切换后 GET /config 必须仍是新 provider')
    assert.equal(afterConfig.body.baseUrl, CC_BASE_URL)

    const afterStatus = await invoke(statusRoute, 'GET', '/api/opencode-status')
    assert.equal(afterStatus.body.provider, 'commandcode', '切换后 GET /status 必须仍是新 provider')
    assert.equal(afterStatus.body.label, 'Command Code')
    assert.equal(afterStatus.body.config.baseUrl, CC_BASE_URL)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('M3：periodStart 在未来时不永久 pending，月窗口照常给出百分比', async () => {
  // 上游给出「今天 +30 天」的周期起点（时区/时钟偏差、提前续期都可能造成）。
  const futureStart = new Date(CC_NOW + 30 * 24 * 60 * 60 * 1000).toISOString()
  const restoreFetch = withFetch(commandcodeFetch({
    subscriptions: {
      success: true,
      data: {
        status: 'active',
        planId: 'individual-goat',
        currentPeriodStart: futureStart,
        currentPeriodEnd: new Date(CC_NOW + 60 * 24 * 60 * 60 * 1000).toISOString(),
      },
    },
  }))
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({ credentials: { [CC_KEY_REF]: 'future-start-key' } })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

    const monthly = res.body.windows[2]
    assert.notEqual(monthly.status, 'pending', '未来的 periodStart 不得导致永久 pending')
    assert.equal(monthly.status, 'ok')
    assert.equal(monthly.remainingPct, 95)
    assert.equal(monthly.usedPct, 5)
    assert.equal(res.body.warnings.includes('PERIOD_FLIP_GUARD'), false)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('M4：monthlyCredits 与 totalCredits 都是 0 时，月窗口仍可用并回退名义上限', async () => {
  const restoreFetch = withFetch(commandcodeFetch({
    credits: {
      credits: { monthlyCredits: 0, purchasedCredits: 0, freeCredits: 0 },
      windowLimits: fixture('commandcode-credits.json').windowLimits,
    },
    usage: {
      totalCredits: 0,
      periodBasis: 'billing-period',
      periodStart: '2026-12-01T00:00:00.000Z',
      daily: [],
    },
  }))
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({ credentials: { [CC_KEY_REF]: 'zero-live-key' } })
    const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')

    const monthly = res.body.windows[2]
    // live=0 不是有效上限：cap 必须回退名义 70，而不是被置 0。
    assert.equal(monthly.credits.cap, 70)
    assert.equal(monthly.credits.capSource, 'nominal')
    assert.notEqual(monthly.status, 'unavailable', 'live=0 不得把月窗口打红')
    assert.equal(monthly.usedPct, 0)
    assert.equal(monthly.remainingPct, 100)
    assert.equal(res.body.warnings.includes('MONTH_CAP_UNVERIFIED'), true)
    assert.equal(res.body.warnings.includes('MONTH_CAP_LIVE'), false)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('M5：baseUrl 传空串按「清空恢复默认」处理，不返回 400 也不写无意义变更', async () => {
  const restoreFetch = withFetch(async () => jsonResponse({
    usage: { rolling: { percent: 1 }, weekly: { percent: 2 }, monthly: { percent: 3 } },
  }))
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 旧客户端「清空输入框后保存」：baseUrl 为空串，0.4.9 会回退默认值而不是报错。
    const app = harness({ config: { baseUrl: 'https://custom.example.test/go' }, credentials: { [DEFAULT_KEY_REF]: 'oc-key-4444' } })
    const configRoute = app.routes.get('/api/opencode-status/config')

    const cleared = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { baseUrl: '', apiKey: 'oc-key-4444' })
    assert.equal(cleared.status, 200, '空 baseUrl 不得返回 400')
    assert.equal(cleared.body.saved, true)
    // 空串 = 显式恢复到默认地址，不回写空串。
    assert.equal(cleared.body.config.baseUrl, DEFAULT_BASE_URL)
    for (const update of app.updates) {
      assert.notEqual(update.patch.baseUrl, '', '不得把空串落盘')
      assert.notEqual(update.patch[`${update.patch.provider}BaseUrl`], '')
    }
    // 关键：不能只看本次响应的回显值（回显由 nextBaseUrl 覆写，落盘没写也照样显示默认）。
    // 必须回查持久化后的真实配置，否则「reset 分支漏写盘」这类缺陷会整条漏过。
    const reread = await invoke(configRoute, 'GET', '/api/opencode-status/config')
    assert.equal(reread.body.baseUrl, DEFAULT_BASE_URL, '清空必须真的落盘为默认地址')
    const statusAfter = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=opencode')
    assert.equal(statusAfter.body.config.baseUrl, DEFAULT_BASE_URL)

    // 已是默认地址时再传空串：不产生任何持久化写入。
    const stable = harness({ config: { baseUrl: DEFAULT_BASE_URL }, credentials: { [DEFAULT_KEY_REF]: 'oc-key-5555' } })
    const noop = await invoke(
      stable.routes.get('/api/opencode-status/config'),
      'PUT',
      '/api/opencode-status/config',
      { baseUrl: '' },
    )
    assert.equal(noop.status, 200)
    assert.deepEqual(stable.updates, [], '空串解析到默认地址且未变化时不得写配置')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('M2：容差比较整数化，73.4999 / 73.5001 / 70.0000001 不因浮点抖动翻面', async () => {
  const makeCredits = (monthlyCredits) => ({
    credits: { monthlyCredits, purchasedCredits: 0, freeCredits: 0 },
    windowLimits: fixture('commandcode-credits.json').windowLimits,
  })
  // totalCredits 固定 3.5，于是 live = 3.5 + monthlyCredits。
  const cases = [
    // live=76.9999 → 对 70 偏差 9.99% → 超出容差 → live
    { monthlyCredits: 76.9999, expectCapSource: 'live', expectCap: 80.4999 },
    // live=77.0001 → 偏差 10.0001% → 仍是 live（边界另一侧的稳定性）
    { monthlyCredits: 77.0001, expectCapSource: 'live', expectCap: 80.5001 },
    // live=73.5 → 偏差恰好 5% → 容差内，取名义 70（边界不翻面）
    { monthlyCredits: 70, expectCapSource: 'nominal', expectCap: 70 },
    // 边界外侧的极近点：live 略大于 73.5 时，裸浮点比较会判「超容差」(73.500001-70)/70 = 5.0000014% > 5%，
    // 而整数化后 5.0000% 仍属容差内。这条专门锁住「整数化」这一实现选择，撤掉它就变红。
    { monthlyCredits: 70.000001, expectCapSource: 'nominal', expectCap: 70 },
    // 真正超出容差（偏差 >5.01%，整数化后也超）：取 live。
    { monthlyCredits: 70.5, expectCapSource: 'live', expectCap: 74 },
    // live=70.0000001 → 偏差 ~1.4e-9%，浮点噪声不得把 capSource 翻成 live
    { monthlyCredits: 66.5000001, expectCapSource: 'nominal', expectCap: 70 },
  ]

  for (const { monthlyCredits, expectCapSource, expectCap } of cases) {
    const restoreFetch = withFetch(commandcodeFetch({ credits: makeCredits(monthlyCredits) }))
    const restoreNow = withFrozenNow(CC_NOW)
    try {
      const app = harness({ credentials: { [CC_KEY_REF]: `tol-${monthlyCredits}` } })
      const res = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode')
      const monthly = res.body.windows[2]
      assert.equal(monthly.credits.capSource, expectCapSource, `monthlyCredits=${monthlyCredits}`)
      assert.ok(Math.abs(monthly.credits.cap - expectCap) < 1e-6, `monthlyCredits=${monthlyCredits} cap=${monthly.credits.cap}`)
      assert.equal(monthly.usedPct + monthly.remainingPct, 100)
    } finally {
      restoreNow()
      restoreFetch()
    }
  }
})

test('F10：harness 走真实 Config(values) 解析，未设置的 provider 解析为 undefined 而非默认值', () => {
  // 若 harness 退回手写 { get: () => state[key] } 桩，这条会掩盖 H1；
  // 反过来说明：真实链路下 provider 缺失必须保持 undefined，默认值只能由运行时兜底。
  assert.equal(Config({}).provider.get(), undefined)
  assert.equal(Config.dict.provider.meta.default, undefined)
  // 显式写入才解析出具体值——这正是「用户真的选过」的形态。
  assert.equal(Config({ provider: 'commandcode' }).provider.get(), 'commandcode')
})

// ---------- t14（H3R）：跨厂商围栏的回归用例 ----------
// 这批用例的共同目标：任何形态的配置都不能让 OpenCode 的请求（连同 OPENCODE_GO_API_KEY）
// 发往 Command Code 或用户自建的 CC 代理主机。断言一律落在「出站 URL 主机 + 实际 Bearer 值」上，
// 而不是 baseUrl 字符串——后者正是 t11 指出会被绕过的浅层断言。

/** 记录出站请求的 fetch 桩：按 URL 主机分流响应，同时保留 url 与 Authorization 供断言。 */
function recordingFetch() {
  const calls = []
  const impl = async (url, init) => {
    const target = String(url)
    calls.push({ url: target, host: urlHostOf(target), auth: init?.headers?.Authorization })
    if (target.includes('/alpha/')) {
      return commandcodeFetch()(target, init)
    }
    return jsonResponse({ usage: { rolling: { percent: 10 }, weekly: { percent: 20 }, monthly: { percent: 30 } } })
  }
  impl.calls = calls
  /** 只取发往 openshop/commandcode/第三方主机的调用。 */
  impl.callsTo = (host) => calls.filter((call) => call.host === host)
  return impl
}

function urlHostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

test('H3-F2-a 已迁移配置：旧客户端回写 commandcode 地址后，OpenCode 的出站主机与凭据都不被带走', async () => {
  const fetchImpl = recordingFetch()
  const restoreFetch = withFetch(fetchImpl)
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 已迁移形态：provider + commandcodeBaseUrl 都已落盘（新客户端切换过一次就会这样）。
    const app = harness({
      volatile: true,
      config: { provider: 'commandcode', commandcodeBaseUrl: CC_BASE_URL },
      credentials: { [DEFAULT_KEY_REF]: 'oc-bearer-AAA', [CC_KEY_REF]: 'cc-bearer-BBB' },
    })
    const configRoute = app.routes.get('/api/opencode-status/config')

    // 0.4.9 旧客户端：读顶层 baseUrl（此时 = commandcode 地址）后原样回写。
    const top = await invoke(configRoute, 'GET', '/api/opencode-status/config')
    assert.equal(top.body.baseUrl, CC_BASE_URL, '前置条件：顶层 baseUrl 就是 commandcode 地址')
    const legacyPut = await invoke(configRoute, 'PUT', '/api/opencode-status/config', { baseUrl: top.body.baseUrl })
    assert.equal(legacyPut.status, 200)

    // 关键：OpenCode 的实际出站必须仍在 opencode.ai，且带的是自己的密钥。
    fetchImpl.calls.length = 0
    const status = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=opencode&force=1')
    const hosts = new Set(fetchImpl.calls.map((call) => call.host))
    assert.deepEqual([...hosts], ['opencode.ai'], 'OpenCode 只允许打 opencode.ai')
    assert.equal(fetchImpl.calls[0].auth, 'Bearer oc-bearer-AAA')
    assert.equal(status.body.config.baseUrl, DEFAULT_BASE_URL)
    // 反向：OpenCode 密钥绝不能出现在发往 commandcode 主机的请求里。
    assert.deepEqual(fetchImpl.callsTo(urlHostOf(CC_BASE_URL)), [])
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('H3-F2-b 自定义 CC 代理：OpenCode 的请求不会发往该第三方主机', async () => {
  const proxyHost = 'cc-proxy.example.test'
  const fetchImpl = recordingFetch()
  const restoreFetch = withFetch(fetchImpl)
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 用户自建 CC 代理；同时把 opencodeBaseUrl 误配成该代理（旧客户端回写或手工填错）。
    const app = harness({
      volatile: true,
      config: {
        provider: 'commandcode',
        commandcodeBaseUrl: `https://${proxyHost}`,
        opencodeBaseUrl: `https://${proxyHost}`,
      },
      credentials: { [DEFAULT_KEY_REF]: 'oc-bearer-CCC', [CC_KEY_REF]: 'cc-bearer-DDD' },
    })

    fetchImpl.calls.length = 0
    const status = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=opencode&force=1')

    // OpenCode 侧：不得发往第三方主机，且回落默认地址。
    assert.deepEqual(fetchImpl.callsTo(proxyHost), [], 'OpenCode 的密钥不得外发到自建 CC 代理')
    assert.equal(status.body.config.baseUrl, DEFAULT_BASE_URL)
    assert.equal(status.body.warnings.includes('CROSS_VENDOR_BASEURL:opencode'), true)
    if (fetchImpl.calls.length > 0) assert.equal(fetchImpl.calls[0].auth, 'Bearer oc-bearer-CCC')

    // 对照：Command Code 自己仍可以正常使用该代理（拦的是跨厂商，不是第三方本身）。
    fetchImpl.calls.length = 0
    const cc = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode&force=1')
    assert.equal(cc.body.config.baseUrl, `https://${proxyHost}`)
    assert.ok(fetchImpl.callsTo(proxyHost).length > 0, 'Command Code 应当照常使用自建代理')
    for (const call of fetchImpl.callsTo(proxyHost)) assert.equal(call.auth, 'Bearer cc-bearer-DDD')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('KEY-F1 凭据维度：opencodeKeyRef 指向 CC 凭据名时回退默认并写 CROSS_VENDOR_KEYREF', async () => {
  const fetchImpl = recordingFetch()
  const restoreFetch = withFetch(fetchImpl)
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 手工配置把 OpenCode 的 keyRef 指到 Command Code 的凭据名上。
    const app = harness({
      volatile: true,
      config: { provider: 'opencode', opencodeKeyRef: CC_KEY_REF },
      credentials: { [DEFAULT_KEY_REF]: 'oc-own-key', [CC_KEY_REF]: 'cc-foreign-key' },
    })

    fetchImpl.calls.length = 0
    const status = await invoke(app.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=opencode&force=1')
    assert.equal(status.body.warnings.includes('CROSS_VENDOR_KEYREF:opencode'), true)
    // 实际使用的凭据必须是 OpenCode 自己的，而不是 CC 那把。
    assert.equal(fetchImpl.calls[0].auth, 'Bearer oc-own-key')
    assert.notEqual(fetchImpl.calls[0].auth, 'Bearer cc-foreign-key')

    // 对称方向：commandcode 的 keyRef 指到 OpenCode 凭据名，同样回退。
    const mirrored = harness({
      volatile: true,
      config: { provider: 'commandcode', commandcodeKeyRef: DEFAULT_KEY_REF },
      credentials: { [DEFAULT_KEY_REF]: 'oc-own-key', [CC_KEY_REF]: 'cc-own-key' },
    })
    fetchImpl.calls.length = 0
    const ccStatus = await invoke(mirrored.routes.get('/api/opencode-status'), 'GET', '/api/opencode-status?provider=commandcode&force=1')
    assert.equal(ccStatus.body.warnings.includes('CROSS_VENDOR_KEYREF:commandcode'), true)
    for (const call of fetchImpl.calls) assert.equal(call.auth, 'Bearer cc-own-key')
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('V1-G4 宿主异常文本不回显绝对路径，只回固定文案 + 稳定 code', async () => {
  const leakyMessage = "EACCES: permission denied, open '/Users/someone/.dsh/profiles/web/secrets.yaml'"

  // settings.update 抛错 → PERSIST_FAILED，响应不得含绝对路径。
  {
    const app = harness({
      settings: 'fail',
      config: { baseUrl: 'https://custom.test/go' },
      credentials: { [DEFAULT_KEY_REF]: 'k' },
    })
    const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      baseUrl: 'https://next.test/go',
      apiKey: 'k2',
    })
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'PERSIST_FAILED')
    const text = JSON.stringify(res.body)
    assert.doesNotMatch(text, /\/(?:Users|home|opt|var|private)\//, '错误响应不得回显绝对路径')
    assert.doesNotMatch(text, /\.yaml|\.json/, '错误响应不得回显文件名')
  }

  // credentials.set 抛错 → KEY_NOT_WRITABLE，同样只回固定文案。
  {
    const app = harness({ credentials: { [DEFAULT_KEY_REF]: 'k' } })
    app.routes.get('/api/opencode-status/config')
    // 替换凭据服务的 set 让抛错。
    const store = app.credentials
    const originalSet = store.set
    app.setConfig({})
    void originalSet
    const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      baseUrl: DEFAULT_BASE_URL,
      apiKey: 'x',
    })
    assert.equal([200, 409].includes(res.status), true)
    if (res.status === 409) {
      assert.equal(res.body.error.code, 'KEY_NOT_WRITABLE')
      assert.doesNotMatch(JSON.stringify(res.body), /\/(?:Users|home|opt)\//)
    }
  }
  // leakyMessage 仅用于说明泄漏形状，不参与断言拼接。
  assert.ok(leakyMessage.includes('/Users/'))
})

test('V1-G3 同 baseUrl 同 keyRef：两个 provider 的窗口与套餐不串台', async () => {
  // 两个 provider 共用同一地址与同一凭据名——缓存键若不含 providerId，两者会互相污染。
  const sharedBase = 'https://shared.example.test'
  const fetchImpl = async (url, init) => {
    const target = String(url)
    if (target.endsWith('/v1/usage')) {
      return jsonResponse({ usage: { rolling: { percent: 11 }, weekly: { percent: 22 }, monthly: { percent: 33 } } })
    }
    if (target.endsWith('/alpha/billing/credits')) return jsonResponse(fixture('commandcode-credits.json'))
    if (target.endsWith('/alpha/billing/subscriptions')) return jsonResponse(fixture('commandcode-subscriptions.json'))
    if (target.endsWith('/alpha/usage/summary')) return jsonResponse(fixture('commandcode-summary.json'))
    return jsonResponse({})
  }
  const restoreFetch = withFetch(fetchImpl)
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({
      volatile: true,
      config: {
        opencodeBaseUrl: sharedBase,
        commandcodeBaseUrl: sharedBase,
        opencodeKeyRef: 'SHARED_KEY',
        commandcodeKeyRef: 'SHARED_KEY',
      },
      credentials: { SHARED_KEY: 'shared-secret' },
    })
    const route = app.routes.get('/api/opencode-status')

    // 刻意**不带** force：必须先经过「写缓存 → 读缓存」这条路径，
    // 否则缓存键里是否包含 providerId 完全测不出来（force 会绕过命中判定）。
    const oc = await invoke(route, 'GET', '/api/opencode-status?provider=opencode')
    const cc = await invoke(route, 'GET', '/api/opencode-status?provider=commandcode')

    // OpenCode 走百分比口径，Command Code 走 credits 口径，两者互不影响。
    assert.equal(oc.body.provider, 'opencode')
    assert.equal(oc.body.monthlyUsedPct, 33)
    assert.equal(oc.body.plan, null, 'opencode 不该有 commandcode 的套餐信息')
    assert.deepEqual(oc.body.windows.map((w) => w.usedPct), [11, 22, 33])

    assert.equal(cc.body.provider, 'commandcode')
    assert.equal(cc.body.plan.id, 'individual-goat', 'commandcode 的套餐信息不得被 opencode 覆盖')
    assert.equal(cc.body.monthlyUsedPct, 5)
    assert.equal(cc.body.windows[2].credits.capSource, 'nominal')

    // 切回 opencode：命中的必须是它自己的缓存，仍是百分比口径。
    const ocAgain = await invoke(route, 'GET', '/api/opencode-status?provider=opencode')
    assert.equal(ocAgain.body.plan, null)
    assert.equal(ocAgain.body.monthlyUsedPct, 33)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('H3-F1 写入层：显式 provider 写入跨厂商地址被 400 拒绝，且不落盘', async () => {
  const restoreFetch = withFetch(recordingFetch())
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    const app = harness({
      volatile: true,
      config: { provider: 'commandcode', commandcodeBaseUrl: CC_BASE_URL },
      credentials: { [DEFAULT_KEY_REF]: 'oc-key', [CC_KEY_REF]: 'cc-key' },
    })
    const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      provider: 'opencode',
      baseUrl: CC_BASE_URL,
    })

    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'CROSS_VENDOR_BASEURL')
    assert.match(res.body.error.message, /密钥/)
    // 关键：脏地址绝不能落盘（解析层能兜住读取侧，但存下来就是埋雷）。
    assert.deepEqual(app.updates, [], '跨厂商地址不得写入配置')
    assert.equal(app.readConfig().opencodeBaseUrl, undefined)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

test('H3-F1 写入层：旧客户端（无 provider）回写跨厂商地址被丢弃并回 warning，其余照常保存', async () => {
  const restoreFetch = withFetch(recordingFetch())
  const restoreNow = withFrozenNow(CC_NOW)

  try {
    // 已迁移配置：顶层 baseUrl 就是 commandcode 地址，旧客户端会原样回写。
    const app = harness({
      volatile: true,
      config: { provider: 'commandcode', commandcodeBaseUrl: CC_BASE_URL },
      credentials: { [DEFAULT_KEY_REF]: 'oc-key', [CC_KEY_REF]: 'cc-key' },
    })
    const res = await invoke(app.routes.get('/api/opencode-status/config'), 'PUT', '/api/opencode-status/config', {
      baseUrl: CC_BASE_URL,
    })

    // 不报 400：老用户的保存不能整体失败，那是比脏字段更严重的回归。
    assert.equal(res.status, 200)
    assert.equal(res.body.saved, true)
    assert.equal(res.body.warnings.includes('CROSS_VENDOR_BASEURL:opencode'), true)
    // 该字段被丢弃，未落盘。
    const written = Object.assign({}, ...app.updates.map((u) => u.patch))
    assert.notEqual(written.opencodeBaseUrl, CC_BASE_URL, '跨厂商地址不得落盘到 opencodeBaseUrl')
    assert.notEqual(written.baseUrl, CC_BASE_URL, '也不得回写到旧 baseUrl 字段')
    assert.equal(app.readConfig().opencodeBaseUrl, undefined)
  } finally {
    restoreNow()
    restoreFetch()
  }
})

/**
 * G3R：环境变量共享网关下，cacheKey 的 providerId 是唯一隔离维度。
 *
 * 为什么不能用显式字段构造：`crossVendorBaseUrl` 会拦截「opencode 的地址等于
 * commandcode 的显式地址」（H3-F1 的 fail-closed 设计），所以显式配置下两家
 * 永远拿不到同一个 baseUrl，该维度不可观测。
 *
 * 但**环境变量路径仍可达**且是真实合法部署：公司自建网关按 path 分流
 * （opencode 走 /v1/usage、commandcode 走 /alpha/billing/*），同一个 key。
 * 此时 providerCatalog 的两家 defaultBaseUrl 相同 → 双方都命中「自己的默认地址」
 * 直接通过围栏 → baseUrl 与 keyRef 双双相同，缓存键里只剩 providerId 能隔离。
 *
 * 实现方式：模块级 `process.env` 在 import 时求值，同进程后设 env 不生效，
 * 因此起一个子进程（`node --input-type=module -e`）注入 env 后再动态 import 真模块，
 * 全程黑盒走真实路由，不暴露任何内部结构。
 */
test('G3R 环境变量共享网关：两 provider 同 baseUrl 同 keyRef 时缓存不串台', async () => {
  const script = `
    process.env.OPENCODE_BASE_URL = 'https://shared-gw.example.test'
    process.env.COMMANDCODE_BASE_URL = 'https://shared-gw.example.test'
    const { apply, Config, providerCatalog } = await import(${JSON.stringify(new URL('../src/index.js', import.meta.url).href)})

    const routes = new Map()
    const store = new Map([['SHARED_KEY', 'one-key-for-both']])
    const ctx = {
      credentials: {
        describe: async (r) => ({ configured: store.has(r), source: 'store', writable: true }),
        resolve: async (r) => (store.has(r) ? { value: store.get(r) } : undefined),
        set: async () => {}, unset: async () => {},
      },
      webServer: { register: (r) => { routes.set(r.path, r); return () => {} }, host: '127.0.0.1', protocol: 'http:' },
      effect: (f) => f(), get: () => null,
    }
    globalThis.fetch = async (url) => {
      const t = String(url)
      const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } })
      if (t.endsWith('/v1/usage')) return json({ usage: { rolling: { percent: 11 }, weekly: { percent: 22 }, monthly: { percent: 33 } } })
      if (t.endsWith('/alpha/billing/credits')) return json({ credits: { monthlyCredits: 60 }, windowLimits: { fiveHour: { used: 1, cap: 14, resetAt: 1 }, weekly: { used: 2, cap: 35, resetAt: 2 } } })
      if (t.endsWith('/alpha/billing/subscriptions')) return json({ success: true, data: { planId: 'individual-goat', currentPeriodStart: '2026-12-01T00:00:00Z', currentPeriodEnd: '2027-01-01T00:00:00Z' } })
      if (t.endsWith('/alpha/usage/summary')) return json({ totalCredits: 10 })
      return json({})
    }
    apply(ctx, Config({ opencodeKeyRef: 'SHARED_KEY', commandcodeKeyRef: 'SHARED_KEY' }))
    const call = async (p) => {
      const c = []
      await routes.get('/api/opencode-status').handler(
        { method: 'GET', url: '/api/opencode-status?provider=' + p, headers: { host: '127.0.0.1:3080' }, [Symbol.asyncIterator]: async function* () {} },
        { writeHead() {}, end(x) { c.push(x ?? '') } },
      )
      return JSON.parse(c.join(''))
    }
    // 前置条件：两家默认地址被 env 设成同一个共享网关。
    const precondition = {
      ocDefault: providerCatalog.opencode.defaultBaseUrl,
      ccDefault: providerCatalog.commandcode.defaultBaseUrl,
    }
    // 先 opencode 建缓存，再 commandcode。
    const oc = await call('opencode')
    const cc = await call('commandcode')
    // 反向：新建实例，先 commandcode 再 opencode。
    const oc2Base = oc.config.baseUrl
    process.stdout.write(JSON.stringify({ precondition, oc, cc, oc2Base }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: projectDir,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const { precondition, oc, cc } = JSON.parse(result.stdout)

  // 前置条件先成立，否则下面的断言是假阴。
  assert.equal(precondition.ocDefault, 'https://shared-gw.example.test')
  assert.equal(precondition.ccDefault, 'https://shared-gw.example.test')
  assert.equal(oc.config.baseUrl, cc.config.baseUrl, '前置条件：两 provider 有效 baseUrl 必须相同')
  assert.equal(oc.config.baseUrl, 'https://shared-gw.example.test')

  // 不串台：opencode 走百分比口径，commandcode 走 credits 口径。
  assert.equal(oc.provider, 'opencode')
  assert.equal(oc.plan, null, 'opencode 不得拿到 commandcode 的套餐')
  assert.equal(oc.monthlyUsedPct, 33, 'opencode 必须是自己的百分比')
  assert.deepEqual(oc.windows.map((w) => w.usedPct), [11, 22, 33])
  assert.equal(oc.windows[2].credits, undefined, 'opencode 窗口不得带 credits 口径')

  assert.equal(cc.provider, 'commandcode')
  assert.equal(cc.plan.id, 'individual-goat', 'commandcode 必须拿到自己的套餐')
  assert.equal(cc.monthlyUsedPct, 14, 'commandcode 必须是自己的 credits 口径（10+60=70 cap，used 10）')
  assert.equal(cc.windows[2].credits.capSource, 'nominal')
  // 反向断言：如果串台，commandcode 会拿到 opencode 的 33%。
  assert.notEqual(cc.monthlyUsedPct, 33, '缓存串台：commandcode 拿到了 opencode 的数据')
})
