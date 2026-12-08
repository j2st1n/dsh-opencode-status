/**
 * dsh-opencode-status — 客户端半部分单元测试（provider 切换与默认跟随当前模型）。
 *
 * 全部用例在 vm 沙箱里加载 src/client.js 的 factory，注入最小 React 运行时，
 * 不依赖真实网络（fetch 桩）、不依赖 jsdom。
 *
 * 覆盖：
 *   1. 纯函数：provider 名映射、会话投影推断、回退规则（R1 文档片段 1）
 *   2. 状态机：手选钉住、切换清空串台数据、localStorage 记忆与降级
 *   3. 渲染：分段切换、footer 文案随 provider、rail 短标签、月窗口 credits 口径
 *   4. 设置视图：按 provider 分组、保存只提交当前 provider、密钥始终掩码
 *   5. 既有可访问性行为不回归：Esc / Tab 循环 / 焦点归还 / progressbar ARIA
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

/**
 * 迷你 React 运行时：真的执行组件函数体，支持 useState / useRef / useEffect /
 * useSyncExternalStore。渲染后按依赖变化重跑 effect，直到不再有状态写入。
 * （只在断言看到「组件算出来的值」时才有意义，避免退化成源码字符串匹配。）
 */
function createRuntime(options = {}) {
  const hooks = []
  let cursor = 0
  let dirty = false
  const fetches = []
  const timers = new Map()
  let timerSeq = 0

  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((child) => child != null),
    }),
    useState(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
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
      const changed = !prev || deps === undefined || deps === null
        || deps.length !== prev.deps.length
        || deps.some((dep, i) => dep !== prev.deps[i])
      hooks[index] = { kind: 'effect', fn: effect, deps: deps ?? null, pending: Boolean(prev?.pending) || changed, cleanup: prev?.cleanup ?? null }
    },
    // 第二个参数是模块自己的 getSnapshot（() => store.state），直接读它才能反映真实 store。
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  }

  let plugin = null
  const registered = []
  // 真实捕获 window/document 上注册的监听器：a11y 用例必须派发真事件，
  // 而不是 assert.match(源码字符串)——后者在把实现改坏时仍然全绿（RV2 的变异存活）。
  const windowListeners = new Map()
  const documentListeners = new Map()
  const addListener = (store) => (type, fn) => {
    if (!store.has(type)) store.set(type, new Set())
    store.get(type).add(fn)
  }
  const removeListener = (store) => (type, fn) => {
    store.get(type)?.delete(fn)
  }
  /** 派发一个事件给所有注册者；返回事件对象（可查 defaultPrevented / 调用记录）。 */
  const dispatch = (store, type, event = {}) => {
    const ev = {
      type,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        ev.defaultPrevented = true
      },
      stopPropagation() {
        ev.propagationStopped = true
      },
      ...event,
    }
    for (const fn of [...(store.get(type) ?? [])]) fn(ev)
    return ev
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
      confirm: () => true,
      innerWidth: 1280,
      innerHeight: 800,
      // 面板的 Esc/Tab 处理器与外部点击关闭都注册在 window 上；这里真捕获以便派发。
      addEventListener: addListener(windowListeners),
      removeEventListener: removeListener(windowListeners),
    },
    document: {
      createElement: () => ({ remove() {} }),
      head: { appendChild() {} },
      activeElement: null,
      addEventListener: addListener(documentListeners),
      removeEventListener: removeListener(documentListeners),
    },
    fetch: async (url, init) => {
      fetches.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ?? null })
      return options.fetch ? options.fetch(String(url), init) : { ok: true, json: async () => ({}) }
    },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: (fn, delay) => {
      timerSeq += 1
      timers.set(timerSeq, { fn, delay })
      return timerSeq
    },
    clearTimeout: (id) => timers.delete(id),
    ...(options.localStorage ? { localStorage: options.localStorage } : {}),
  }
  if (options.document) Object.assign(sandbox.document, options.document)
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })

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

  const internal = plugin.__internal

  /** 渲染到稳定态：函数体 → 跑依赖变化的 effect → 有状态写入就再来一轮。 */
  const render = (entry, props = {}) => {
    let tree = null
    for (let pass = 0; pass < 12; pass += 1) {
      cursor = 0
      dirty = false
      tree = expand({ type: entry, props, children: [] })
      for (const slot of hooks) {
        if (slot?.kind !== 'effect' || !slot.pending) continue
        slot.pending = false
        // 依赖变化时先跑上一次 effect 的 cleanup（React 的真实语义）：
        // 焦点归还、监听器注销都在 cleanup 里，不跑就等于没测到。
        if (typeof slot.cleanup === 'function') {
          const previousCleanup = slot.cleanup
          slot.cleanup = null
          previousCleanup()
        }
        const result = slot.fn()
        slot.cleanup = typeof result === 'function' ? result : null
      }
      if (!dirty) break
    }
    return tree
  }

  return {
    plugin,
    internal,
    fetches,
    timers,
    registered,
    render,
    footer: (props = {}) => render(registered[0].component, props),
    panel: (props = {}) => render(registered[1].component, props),
    // a11y 用例用：派发真事件给真实注册的监听器
    dispatchKey: (event) => dispatch(windowListeners, 'keydown', event),
    dispatchMouseDown: (event) => dispatch(windowListeners, 'mousedown', event),
    listenerCount: (type) => (windowListeners.get(type)?.size ?? 0),
    document: sandbox.document,
  }
}

/** 把整棵元素树展开成宿主节点（执行函数组件）。 */
function expand(node) {
  if (node == null || node === false || typeof node === 'string' || typeof node === 'number') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, children: node.children.map(expand) }
}

/** 收集节点树里的文本与可感知属性（aria/title 也是用户与读屏能拿到的信息）。 */
function collect(node, out = [], extraKeys = ['aria-label', 'aria-valuetext', 'title', 'aria-checked', 'role']) {
  if (node == null || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out, extraKeys)
    return out
  }
  for (const key of extraKeys) {
    const value = node.props?.[key]
    if (typeof value === 'string') out.push(value)
  }
  for (const child of node.children ?? []) collect(child, out, extraKeys)
  return out
}

/** 深度优先查找第一个满足谓词的节点。 */
function find(node, predicate) {
  if (node == null || node === false || typeof node === 'string' || typeof node === 'number') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate)
      if (hit) return hit
    }
    return null
  }
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const hit = find(child, predicate)
    if (hit) return hit
  }
  return null
}

/** 查找全部满足谓词的节点。 */
function findAll(node, predicate, out = []) {
  if (node == null || node === false || typeof node === 'string' || typeof node === 'number') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

/** 内存 localStorage 替身（记录写入，便于断言只记用户手选）。 */
function createStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
    entries: () => [...data.entries()],
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

/** 一组可直接喂给渲染的状态：Command Code 已连接，三个窗口都有数据。 */
function readyState(overrides = {}) {
  return {
    open: true,
    view: 'status',
    provider: 'commandcode',
    providerPinned: true,
    refreshing: false,
    error: null,
    config: null,
    status: {
      ok: true,
      mode: 'ready',
      fetchedAt: 1_700_000_000_000,
      provider: 'commandcode',
      label: 'Command Code',
      plan: { id: 'individual-goat', name: 'GOAT', cap: 70, status: 'active', periodStart: 1_699_900_000_000, periodEnd: 1_702_500_000_000 },
      config: { provider: 'commandcode', baseUrl: 'https://api.commandcode.ai', hasKey: true },
      monthlyUsedPct: 1,
      windows: [
        { id: 'rolling', label: '滚动窗口 (5h)', shortLabel: '5h', usedPct: 5, remainingPct: 95, status: 'ok', resetAt: null },
        { id: 'weekly', label: '周窗口', shortLabel: '周', usedPct: 20, remainingPct: 80, status: 'ok', resetAt: null },
        {
          id: 'monthly',
          label: '月窗口',
          shortLabel: '月',
          usedPct: 1,
          remainingPct: 99,
          status: 'ok',
          resetAt: 1_702_500_000_000,
          credits: { used: 0.495, remaining: 69.5, cap: 70, capSource: 'nominal', unit: 'credits' },
        },
      ],
      warnings: [],
      error: null,
    },
    ...overrides,
  }
}

/** 两套 provider 的脱敏配置视图（GET /config 的返回形状）。 */
function configState() {
  return {
    provider: 'commandcode',
    label: 'Command Code',
    baseUrl: 'https://api.commandcode.ai',
    keyRef: 'COMMANDCODE_GOAT_API_KEY',
    apiKey: { configured: true, source: 'store', writable: true, hint: '••••9876' },
    providers: {
      opencode: {
        provider: 'opencode',
        label: 'OpenCode GO',
        baseUrl: 'https://opencode.ai/zen/go',
        keyRef: 'OPENCODE_GO_API_KEY',
        apiKey: { configured: false, source: null, writable: true, hint: null },
      },
      commandcode: {
        provider: 'commandcode',
        label: 'Command Code',
        baseUrl: 'https://api.commandcode.ai',
        keyRef: 'COMMANDCODE_GOAT_API_KEY',
        apiKey: { configured: true, source: 'store', writable: true, hint: '••••9876' },
      },
    },
  }
}

/** OpenCode 侧状态：只有百分比，没有 credits / plan。 */
function opencodeState(overrides = {}) {
  return readyState({
    provider: 'opencode',
    status: {
      ok: true,
      mode: 'ready',
      fetchedAt: 1_700_000_000_000,
      provider: 'opencode',
      label: 'OpenCode GO',
      plan: null,
      config: { provider: 'opencode', baseUrl: 'https://opencode.ai/zen/go', hasKey: true },
      monthlyUsedPct: 10,
      windows: [
        { id: 'rolling', label: '滚动窗口 (5h)', shortLabel: '5h', usedPct: 10, remainingPct: 90, status: 'ok', resetAt: null },
        { id: 'weekly', label: '周窗口', shortLabel: '周', usedPct: 20, remainingPct: 80, status: 'ok', resetAt: null },
        { id: 'monthly', label: '月窗口', shortLabel: '月', usedPct: 10, remainingPct: 90, status: 'ok', resetAt: 1_702_500_000_000 },
      ],
      warnings: [],
      error: null,
    },
    ...overrides,
  })
}

// ---------------------------------------------------------------- 纯函数：provider 映射

test('provider 名映射：先精确匹配部署里的真实 id，再按名字放宽，其它一律 null', () => {
  const rt = createRuntime()
  const map = rt.internal.serviceOfModelProvider

  // 精确匹配（R1 文档 F1：本地 profile 的两个 provider id）
  assert.equal(map('opencode-go'), 'opencode')
  assert.equal(map('commandcode-goat'), 'commandcode')
  // 裸名也认（用户可能把 provider id 改成简写）
  assert.equal(map('opencode'), 'opencode')
  assert.equal(map('commandcode'), 'commandcode')
  // 放宽匹配：含关键字即可（验收要求「provider 名含 opencode / commandcode」）
  assert.equal(map('my-opencode-proxy'), 'opencode')
  assert.equal(map('opencode-zen'), 'opencode')
  assert.equal(map('corp-commandcode'), 'commandcode')
  assert.equal(map('CommandCode-Goat'), 'commandcode')
  assert.equal(map('command-code-pro'), 'commandcode')
  // 不命中：其它厂商 / 空值 / 非字符串都必须返回 null，由调用方回退
  for (const value of ['anthropic', 'deepseek', 'openai', '', null, undefined, 42, {}, []]) {
    assert.equal(map(value), null, `不应映射：${JSON.stringify(value)}`)
  }
  assert.equal(rt.internal.FALLBACK_PROVIDER, 'commandcode')
})

test('会话投影推断：主视图会话 + modelSelection 的 next/lastUsed，读不到就回退 Command Code', () => {
  const rt = createRuntime()
  const infer = rt.internal.serviceOfSessionList

  /** 构造一份 SessionListState：只有 retainedBy.mainView > 0 的行才算当前会话。 */
  const list = (rows, projections) => ({ ids: Object.keys(rows), byId: rows, phase: 'ready', projectionsBySession: projections })
  const selection = (provider) => ({ values: { modelSelection: { lastUsed: null, next: { provider, model: 'm', reasoningEffort: 'max' } } } })
  const main = { s1: { id: 's1', retainedBy: { mainView: 1 } } }

  // 命中：主视图会话的 next.provider 决定服务商
  assert.equal(infer(list(main, { s1: selection('opencode-go') })), 'opencode')
  assert.equal(infer(list(main, { s1: selection('commandcode-goat') })), 'commandcode')

  // next 为空时回落 lastUsed（用户刚切换还没发请求 / 投影只有历史）
  const lastUsedOnly = { s1: { values: { modelSelection: { lastUsed: { provider: 'opencode-go', model: 'm' }, next: null } } } }
  assert.equal(infer(list(main, lastUsedOnly)), 'opencode')

  // 回退：没有 mainView 行（只有子代理会话 / 侧栏未选中任何会话）
  assert.equal(infer(list({ s1: { id: 's1', retainedBy: { mainView: 0 } } }, { s1: selection('opencode-go') })), 'commandcode')
  assert.equal(infer(list({ s1: { id: 's1' } }, { s1: selection('opencode-go') })), 'commandcode')
  // 回退：投影缺失 / 形状变化 / 空白会话（next 与 lastUsed 都是 null）
  assert.equal(infer(list(main, {})), 'commandcode')
  assert.equal(infer(list(main, { s1: { values: {} } })), 'commandcode')
  const blank = { s1: { values: { modelSelection: { lastUsed: null, next: null } } } }
  assert.equal(infer(list(main, blank)), 'commandcode')
  // 回退：其它厂商
  assert.equal(infer(list(main, { s1: selection('anthropic') })), 'commandcode')

  // 回退：列表未就绪 / 空 / 形状非法 / 抛错，全程不抛
  for (const bad of [null, undefined, {}, { ids: [], byId: {}, phase: 'pending' }, { byId: null }, 'nope', 42]) {
    assert.equal(infer(bad), 'commandcode', `非可用列表必须回退：${JSON.stringify(bad)}`)
  }
  // 投影读取抛错时也必须静默回退（防宿主形状变化的硬崩溃）
  const hostile = {
    byId: main,
    projectionsBySession: {
      get s1() {
        throw new Error('boom')
      },
    },
  }
  assert.doesNotThrow(() => infer(hostile))
  assert.equal(infer(hostile), 'commandcode')
})

test('首屏默认 provider：手选记忆 > 会话推断 > Command Code 回退', () => {
  const list = {
    ids: ['s1'],
    byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } },
    phase: 'ready',
    projectionsBySession: { s1: { values: { modelSelection: { lastUsed: null, next: { provider: 'opencode-go' } } } } },
  }

  // 无 localStorage（隐私模式/沙箱）：走会话推断
  {
    const rt = createRuntime()
    assert.equal(rt.internal.resolveInitialProvider(list), 'opencode')
    assert.equal(rt.internal.resolveInitialProvider(null), 'commandcode')
  }
  // 有记忆：记忆优先于推断（用户手选过就不再被模型覆盖）
  {
    const rt = createRuntime({ localStorage: createStorage({ 'dsh-opencode-status.provider': 'commandcode' }) })
    assert.equal(rt.internal.resolveInitialProvider(list), 'commandcode')
  }
  // 记忆里是非法值：忽略它，回到推断结果（不把脏值带进状态）
  {
    const rt = createRuntime({ localStorage: createStorage({ 'dsh-opencode-status.provider': 'bogus' }) })
    assert.equal(rt.internal.resolveInitialProvider(list), 'opencode')
    assert.equal(rt.internal.readProviderName('bogus'), null)
  }
  // localStorage 自身抛错（Safari 隐私模式）：静默降级，不阻塞首屏
  {
    const hostile = {
      getItem() {
        throw new Error('denied')
      },
      setItem() {
        throw new Error('denied')
      },
    }
    const rt = createRuntime({ localStorage: hostile })
    assert.doesNotThrow(() => rt.internal.resolveInitialProvider(list))
    assert.equal(rt.internal.resolveInitialProvider(list), 'opencode')
  }
})

// ---------------------------------------------------------------- 状态机：切换与持久化

test('切换 provider：更新选中、钉住手选、清空旧数据并带上 provider 重新拉取', async () => {
  const storage = createStorage()
  const rt = createRuntime({ localStorage: storage })
  const internal = rt.internal

  internal.store.set({ provider: 'commandcode', status: readyState().status })
  // apply 时安装轮询会立即发一次 GET；先让它落地，否则并发去重会把后面的请求吞掉。
  await flush()
  rt.fetches.length = 0

  internal.selectProvider('opencode')
  assert.equal(internal.store.state.provider, 'opencode')
  // 手选后必须钉住：此后推断结果不再覆盖
  assert.equal(internal.store.state.providerPinned, true)
  // 旧 provider 的窗口数据不能留在面板上（否则切过去会短暂显示另一个服务商的数字）
  assert.equal(internal.store.state.status, null)

  await flush()
  // 只记用户手选，且值是合法 provider 名
  assert.deepEqual(storage.entries(), [['dsh-opencode-status.provider', 'opencode']])
  // 读接口显式带 ?provider=（不依赖宿主默认值）
  const statusCall = rt.fetches.find((call) => call.url.startsWith('/api/opencode-status?') || call.url.startsWith('/api/opencode-status&'))
  assert.ok(statusCall, `应发状态请求，实际：${JSON.stringify(rt.fetches)}`)
  assert.match(statusCall.url, /[?&]provider=opencode/)
  assert.equal(rt.fetches.some((call) => call.url.includes('/api/opencode-status/config')), true)
})

test('切换 provider：非法值与重复选择都是无操作（不发请求、不改状态）', () => {
  const rt = createRuntime()
  const internal = rt.internal
  internal.store.set({ provider: 'opencode' })
  rt.fetches.length = 0

  // 非法值：不发请求、不改状态
  internal.selectProvider('bogus')
  internal.selectProvider(null)
  internal.selectProvider(undefined)
  assert.equal(internal.store.state.provider, 'opencode')
  assert.equal(rt.fetches.length, 0)

  // 已选中的同一个 provider：重复点击不应重复探测上游
  internal.selectProvider('opencode')
  assert.equal(rt.fetches.length, 0)
})

test('T13-G2：点击当前已选中的 provider 也要钉住——之后投影变化不得推翻用户手选', async () => {
  // RV13 实测：把 selectProvider 里「点当前项也要钉住」整块改回 `if (name === store.state.provider) return`
  // 后既有用例仍全绿，但真实后果是——首屏推断出的值（providerPinned=false）被用户点了一下却没钉住，
  // 下一次会话投影变化就把它推翻了，用户刚点的选择等于白点。本用例专门钉住这条。
  const storage = createStorage()
  const rt = createRuntime({ localStorage: storage })
  const internal = rt.internal
  await settle()

  // 首屏：投影推断为 commandcode，未钉住（这是「推断」而不是用户选择）
  internal.store.set({ provider: 'commandcode', providerPinned: false, status: readyState().status, config: null })
  rt.fetches.length = 0

  // 用户点击当前已选中的「Command Code」：值没变，但语义上是「手选」，必须钉住 + 持久化
  internal.selectProvider('commandcode')

  assert.equal(internal.store.state.provider, 'commandcode', '点当前项不得改变 provider')
  assert.equal(internal.store.state.providerPinned, true, '点当前项也必须钉住（否则会被后续投影推翻）')
  assert.deepEqual(storage.entries(), [['dsh-opencode-status.provider', 'commandcode']], '点当前项也必须持久化手选记忆')
  assert.equal(rt.fetches.length, 0, '点当前项不得重复探测上游')

  // 随后会话投影变成 opencode：已钉住，不得跟随
  rt.footer({ useSessions: () => 'opencode' })
  await settle()
  assert.equal(internal.store.state.provider, 'commandcode', '手选后投影变化不得推翻用户选择')

  // 对照：未钉住时同样的投影变化会跟随（证明上面的断言不是恒真）
  {
    const rt2 = createRuntime({ localStorage: createStorage() })
    const internal2 = rt2.internal
    await settle()
    internal2.store.set({ provider: 'commandcode', providerPinned: false, status: readyState().status, config: null })
    rt2.footer({ useSessions: () => 'opencode' })
    await settle()
    assert.equal(internal2.store.state.provider, 'opencode', '未钉住时投影变化应跟随（对照组）')
  }
})

test('inject 仍是 slots，两个槽位都透传标准 props（面板也需要 useSessions 才能推断）', () => {
  const rt = createRuntime()
  assert.deepEqual([...rt.plugin.inject], ['slots'])
  assert.deepEqual(rt.registered.map((r) => r.meta.name), ['sidebar.footer.action', 'shell.overlay'])
  assert.deepEqual(rt.registered.map((r) => r.meta.id), ['opencode-status', 'opencode-status-panel'])

  // 注册的是 (props) => h(Component, props) 薄壳：宿主标准 props 必须原样透传给组件，
  // 否则 shell.overlay 里的面板拿不到 useSessions，首屏推断就只剩回退值。
  const element = rt.registered[1].component({ useSessions: () => 'commandcode' })
  assert.equal(typeof element.props.useSessions, 'function')
})

// ---------------------------------------------------------------- 渲染：provider 切换与文案

test('面板头部提供 provider 分段切换：两个 radio 真按钮、aria-checked 与未配置提示', () => {
  const rt = createRuntime()
  rt.internal.store.set({ ...readyState(), config: configState() })
  const tree = rt.panel()

  const radios = findAll(tree, (node) => node.type === 'button' && node.props.role === 'radio')
  assert.equal(radios.length, 2, '必须恰好两个 provider 分段按钮')
  assert.deepEqual(radios.map((node) => node.props['aria-checked']), ['false', 'true'], '当前 provider 是 commandcode')
  assert.deepEqual(radios.map((node) => collect(node, [], []).join('')), ['OpenCode GO', 'Command Code'])
  // 配置状态来自 GET config 的 providers：未配置的 provider 有可感知提示，不让用户切过去才发现没密钥
  assert.match(radios[0].props['aria-label'], /OpenCode GO（未配置）/)
  assert.match(radios[1].props['aria-label'], /Command Code（已配置）/)
  // 分组语义与键盘可达性：radiogroup + 真 button + 点击处理
  const group = find(tree, (node) => node.props?.role === 'radiogroup')
  assert.ok(group, '分段控件要有 radiogroup 语义')
  assert.equal(group.props['aria-label'], '用量数据源')
  for (const radio of radios) assert.equal(typeof radio.props.onClick, 'function')

  // 名称优先取宿主下发的 label（providerCatalog 是权威），本地表只是兜底：
  // 宿主把 Command Code 改名后，分段按钮必须跟着变。
  const renamed = configState()
  renamed.providers.commandcode = { ...renamed.providers.commandcode, label: 'Command Code 企业版' }
  rt.internal.store.set({ ...readyState(), config: renamed })
  const renamedRadios = findAll(rt.panel(), (node) => node.props?.role === 'radio')
  assert.match(renamedRadios[1].props['aria-label'], /Command Code 企业版（已配置）/)

  // T13-G3：可见文本必须与 aria-label 同源。RV13 实测——可节点改回 PROVIDER_LABELS[id] 后
  // 既有断言仍全绿（它们只看 aria-label），但真实症状是「看得见的名字」与「读屏读到的名字」不一致。
  assert.deepEqual(
    renamedRadios.map((node) => collect(node, [], []).join('')),
    ['OpenCode GO', 'Command Code 企业版'],
    '宿主改名后，分段按钮的可见文本也必须跟着变（不得只改 aria-label）',
  )

  // 没有 config（服务端不可达）时退回本地固定名，不出现 undefined
  rt.internal.store.set({ ...readyState(), config: null })
  const fallbackRadios = findAll(rt.panel(), (node) => node.props?.role === 'radio')
  assert.match(fallbackRadios[0].props['aria-label'], /^OpenCode GO/)
  assert.match(fallbackRadios[1].props['aria-label'], /^Command Code/)
})

test('面板标题、aria-label 与月窗口口径随 provider 变化', () => {
  const rt = createRuntime()

  // Command Code：月窗口按 credits 口径（套餐上限 70 + 实时剩余）
  rt.internal.store.set(readyState())
  const ccTree = rt.panel()
  const ccText = collect(ccTree).join('|')
  assert.match(ccText, /Command Code 用量/)
  assert.match(ccText, /套餐月额度 70 credits · 剩余 69\.5/)
  // 窗口行主百分比只写「剩余 N%」（侧栏摘要才是「月剩余 N%」）
  assert.match(ccText, /剩余 99%/)
  assert.equal(find(ccTree, (node) => node.props?.role === 'dialog').props['aria-label'], 'Command Code 用量')

  // OpenCode GO：同样位置显示 OpenCode 文案，且不得出现 credits 口径（不能编造额度）
  rt.internal.store.set(opencodeState())
  const ocTree = rt.panel()
  const ocText = collect(ocTree).join('|')
  assert.match(ocText, /OpenCode GO 用量/)
  assert.doesNotMatch(ocText, /credits/)
  assert.doesNotMatch(ocText, /套餐月额度/)
  assert.equal(find(ocTree, (node) => node.props?.role === 'dialog').props['aria-label'], 'OpenCode GO 用量')
})

test('侧栏按钮显示当前 provider 与月剩余，颜色沿用剩余阈值档位', () => {
  const rt = createRuntime()

  rt.internal.store.set(readyState())
  const ccText = collect(rt.footer({ wide: true })).join('|')
  assert.match(ccText, /Command Code/)
  assert.match(ccText, /月剩余 99%/)

  rt.internal.store.set(opencodeState())
  const ocTree = rt.footer({ wide: true })
  const ocText = collect(ocTree).join('|')
  assert.match(ocText, /OpenCode GO/)
  assert.match(ocText, /月剩余 90%/)

  // 阈值着色仍是 >50 正常、>20 警告、其余错误（既有行为不回归）
  const dotNode = find(ocTree, (node) => node.type === 'span' && node.props?.style?.borderRadius === '50%')
  assert.ok(dotNode)
  assert.equal(dotNode.props.style.background, 'var(--dsw-alias-state-success-primary)')

  // 低额度：警告色
  const warn = opencodeState()
  warn.status.windows[2] = { ...warn.status.windows[2], usedPct: 70, remainingPct: 30 }
  rt.internal.store.set(warn)
  const warnDot = find(rt.footer({ wide: true }), (node) => node.type === 'span' && node.props?.style?.borderRadius === '50%')
  assert.equal(warnDot.props.style.background, 'var(--dsw-alias-state-warn-primary)')

  // 逼近耗尽：错误色
  const err = opencodeState()
  err.status.windows[2] = { ...err.status.windows[2], usedPct: 95, remainingPct: 5 }
  rt.internal.store.set(err)
  const errDot = find(rt.footer({ wide: true }), (node) => node.type === 'span' && node.props?.style?.borderRadius === '50%')
  assert.equal(errDot.props.style.background, 'var(--dsw-alias-state-error-primary)')
})

test('rail 折叠态：仍是可点击真按钮，短标签区分两个 provider', () => {
  const rt = createRuntime()

  // 短标签必须能区分两个 provider（36px 放不下全名）
  assert.equal(rt.internal.railTagOf('opencode'), 'GO')
  assert.equal(rt.internal.railTagOf('commandcode'), 'CC')
  assert.notEqual(rt.internal.railTagOf('opencode'), rt.internal.railTagOf('commandcode'))

  // 折叠态渲染的是真 button（不是带 onClick 的 div），键盘可达
  rt.internal.store.set(readyState())
  const rail = rt.footer({ wide: false })
  const button = find(rail, (node) => node.type === 'button' && typeof node.props.onClick === 'function')
  assert.ok(button, 'rail 态必须渲染成真按钮')
  assert.equal(button.props.type, 'button')
  assert.match(button.props['aria-label'], /打开 Command Code 用量面板/)
  assert.deepEqual(collect(button, [], []).filter((text) => /\d+%/.test(text)), ['99%'])

  // 无月数据（加载中）时显示 provider 短标签，且不抛错
  rt.internal.store.set({ ...readyState(), status: null })
  const pendingRail = find(rt.footer({ wide: false }), (node) => node.type === 'button')
  assert.equal(collect(pendingRail, [], []).includes('CC'), true)
})

test('部分失败：ok=true 且 error!=null 时窗口照常渲染、告警单列 error.message、不判整面板异常', () => {
  const rt = createRuntime()

  // 宿主 0.5.0 的 ok 语义已放宽为「至少一个窗口有可用百分比」，
  // 因此存在 ok=true 且 error!=null 的组合（部分上游端点挂了但窗口仍可用）。
  const partial = readyState()
  partial.status = {
    ...partial.status,
    ok: true,
    // 窗口仍然可用（这是 ok=true 的前提）
    windows: [
      { id: 'rolling', label: '滚动窗口 (5h)', shortLabel: '5h', usedPct: 9, remainingPct: 91, status: 'ok', resetAt: null },
      { id: 'weekly', label: '周窗口', shortLabel: '周', usedPct: 3, remainingPct: 97, status: 'ok', resetAt: null },
      // 月窗口不可用：对应 ENDPOINT_FAILED:usage 的降级
      { id: 'monthly', label: '月窗口', shortLabel: '月', usedPct: null, remainingPct: null, status: 'unavailable', resetAt: null, credits: { used: null, cap: null, remaining: null, unit: 'credits' } },
    ],
    warnings: ['ENDPOINT_FAILED:usage', 'WINDOW_UNAVAILABLE:monthly'],
    error: { code: 'GATEWAY_ERROR', message: '上游返回 HTTP 502', endpoint: 'usage' },
  }
  rt.internal.store.set(partial)

  const tree = rt.panel({ useSessions: () => 'commandcode' })
  const text = collect(tree).join('|')

  // 1) 三个窗口照常渲染（不被当成整面板异常）
  const bars = findAll(tree, (node) => node.props?.role === 'progressbar')
  assert.equal(bars.length, 3, '部分失败时三个窗口必须照常渲染')
  assert.match(text, /剩余 91%/)
  assert.match(text, /剩余 97%/)
  // 面板仍判「已连接」，不是「异常」
  assert.match(text, /已连接/)
  assert.doesNotMatch(text, /^异常$/)

  // 2) 存在 warn 色告警行，且文本包含 error.message
  const warnBlocks = findAll(tree, (node) => node.type === 'div' && /数据提示：/.test(collect(node, [], []).join('')))
  assert.ok(warnBlocks.length >= 1, '必须存在「数据提示」告警行')
  assert.match(text, /数据提示：上游返回 HTTP 502/, '告警行必须包含 error.message，而不是只有 warning code')
  assert.match(text, /ENDPOINT_FAILED:usage/, 'warnings code 仍需保留')

  // 3) 不得出现 !st.ok 那条 err 色整面板错误行
  const errBlocks = findAll(tree, (node) => node.type === 'div' && /网关返回异常|Command Code 鉴权失败/.test(collect(node, [], []).join('')))
  assert.equal(errBlocks.length, 0, 'ok=true 时不得渲染 !st.ok 的整面板错误行')
})

test('上游 warnings 只与数据并存时提示，拉取失败时仍显示错误文案而不白屏', () => {
  const rt = createRuntime()

  // warnings 存在：面板内给出「数据提示」，但不把整个视图判成失败
  const warned = readyState()
  warned.status.warnings = ['MONTH_CAP_LIVE', 'ENDPOINT_FAILED:usage']
  rt.internal.store.set(warned)
  const warnedText = collect(rt.panel()).join('|')
  assert.match(warnedText, /数据提示/)
  assert.match(warnedText, /MONTH_CAP_LIVE/)
  assert.match(warnedText, /ENDPOINT_FAILED:usage/)

  // 无 warnings：不出现空提示
  rt.internal.store.set(readyState())
  assert.doesNotMatch(collect(rt.panel()).join('|'), /数据提示/)

  // 拉取失败：显示错误消息 + 面板仍在（不抛错、不白屏）
  const failed = readyState()
  failed.status = { ...failed.status, ok: false, windows: [], error: { code: 'AUTH_FAILED', message: 'Command Code 鉴权失败', status: 401 } }
  rt.internal.store.set(failed)
  assert.doesNotThrow(() => rt.panel())
  assert.match(collect(rt.panel()).join('|'), /Command Code 鉴权失败/)

  // 非法 ?provider=（宿主 400）在客户端表现为「保持当前 provider + 显示错误」，不清空面板
  rt.internal.store.set(readyState({ error: 'HTTP 400' }))
  const badText = collect(rt.panel()).join('|')
  assert.match(badText, /刷新失败：HTTP 400/)
  assert.match(badText, /Command Code/)
})

// ---------------------------------------------------------------- 设置视图：按 provider 分组

test('设置视图按 provider 分组：两组独立输入，密钥始终掩码且只回显后四位', () => {
  const rt = createRuntime()
  rt.internal.store.set({ ...readyState(), config: configState(), view: 'settings' })
  const tree = rt.panel()

  const inputs = findAll(tree, (node) => node.type === 'input')
  assert.deepEqual(inputs.map((node) => node.props['aria-label']), [
    'OpenCode GO Base URL',
    'OpenCode GO API Key',
    'Command Code Base URL',
    'Command Code API Key',
  ])
  // API Key 输入必须是 password 类型（不回显明文）
  assert.deepEqual(inputs.filter((node) => node.props.type === 'password').length, 2)

  // 已保存的密钥只显示掩码后四位，绝不出现明文。
  // 断言方式：任何出现 9876 的地方都必须是 ••••9876 掩码（前缀必须是掩码点）。
  const text = collect(tree).join('|')
  assert.match(text, /已保存 ••••9876/)
  for (const segment of text.split('|')) {
    if (!segment.includes('9876')) continue
    assert.match(segment, /••••9876/, `密钥只能以掩码形式出现，实际片段：${segment}`)
  }

  // 地址来自宿主 providerCatalog（不硬编码成唯一真值）
  const baseUrlInputs = inputs.filter((node) => String(node.props['aria-label']).endsWith('Base URL'))
  assert.equal(baseUrlInputs[0].props.value, 'https://opencode.ai/zen/go')
  assert.equal(baseUrlInputs[1].props.value, 'https://api.commandcode.ai')

  // 当前 provider 有「当前」标记，未配置的显示「未配置」
  assert.match(text, /当前/)
  assert.match(text, /未配置/)
})

test('设置视图保存：请求显式带 provider，成功后回到用量视图并用响应直接落库', async () => {
  const savedStatus = opencodeState().status
  const rt = createRuntime({
    fetch: async (url, init) => {
      if (init?.method === 'PUT') {
        return { ok: true, json: async () => ({ saved: true, provider: 'opencode', config: configState(), status: savedStatus }) }
      }
      // GET 也要返回该 provider 的真实状态：切换 provider 后客户端会补拉一次（旧响应已被丢弃），
      // 桩返回空对象会把刚落库的 status 覆盖掉，测的就不是保存路径了。
      return { ok: true, json: async () => savedStatus }
    },
  })
  const internal = rt.internal
  internal.store.set({ ...opencodeState(), config: configState(), view: 'settings' })
  rt.fetches.length = 0

  const tree = rt.panel()
  const saveButton = find(tree, (node) => node.type === 'button' && /保存/.test(collect(node, [], []).join('')))
  assert.ok(saveButton, '要有保存按钮')
  await saveButton.props.onClick()
  await flush()

  const put = rt.fetches.find((call) => call.method === 'PUT')
  assert.ok(put, '保存必须走 PUT /config')
  assert.equal(put.url, '/api/opencode-status/config')
  // body 里必须显式带 provider：宿主对不带 provider 的旧请求只作用于 opencode
  const body = JSON.parse(put.body)
  assert.equal(body.provider, 'opencode')
  assert.equal(body.baseUrl, 'https://opencode.ai/zen/go')
  // 保存成功后回到用量视图，并钉住刚保存的 provider（用户的显式选择）
  assert.equal(internal.store.state.view, 'status')
  assert.equal(internal.store.state.provider, 'opencode')
  assert.equal(internal.store.state.providerPinned, true)
  assert.equal(internal.store.state.status.label, 'OpenCode GO')
})

test('设置视图：未配置当前 provider 时打开面板直接进入设置视图', () => {
  const rt = createRuntime()
  const unconfigured = readyState({
    view: 'status',
    config: configState(),
    status: {
      ok: false,
      mode: 'needs_config',
      fetchedAt: 1,
      provider: 'commandcode',
      label: 'Command Code',
      plan: null,
      config: { provider: 'commandcode', baseUrl: 'https://api.commandcode.ai', hasKey: false },
      monthlyUsedPct: null,
      windows: [],
      warnings: [],
      error: { code: 'NOT_CONFIGURED', message: '需要配置 Command Code API Key' },
    },
  })
  rt.internal.store.set(unconfigured)
  const text = collect(rt.panel()).join('|')

  // view 仍是 status，但 needs_config 强制落到设置视图
  assert.match(text, /Command Code 连接配置/)
  assert.match(text, /Command Code Base URL/)
  // 没有可返回的用量视图时不显示返回入口
  assert.doesNotMatch(text, /← 返回用量/)
})

// ---------------------------------------------------------------- 默认推断：端到端（含 hook）

test('首屏推断：useSessions 返回的 provider 落库并触发对应请求；读不到时静默用 Command Code', async () => {
  // 推断出 opencode：状态被设为 opencode 并按它发请求
  {
    const rt = createRuntime()
    // apply 时的首轮轮询会立即发 GET：先让它落地，否则并发去重会吞掉推断后的请求。
    await flush()
    rt.internal.store.set({ ...readyState(), provider: null, providerPinned: false, status: null, config: null })
    rt.fetches.length = 0
    rt.footer({ useSessions: () => 'opencode' })
    await flush()
    assert.equal(rt.internal.store.state.provider, 'opencode')
    assert.equal(rt.fetches.some((call) => /provider=opencode/.test(call.url)), true)
  }

  // 没有 useSessions（宿主没装 ui-session）：不抛错，provider 保持回退值
  {
    const rt = createRuntime()
    rt.internal.store.set({ ...readyState(), provider: null, providerPinned: false })
    assert.doesNotThrow(() => rt.footer({ wide: true }))
    assert.equal(rt.internal.activeProvider(), 'commandcode')
  }

  // 手选过（providerPinned）：推断结果不再覆盖
  {
    const rt = createRuntime()
    rt.internal.store.set({ ...readyState(), provider: 'commandcode', providerPinned: true })
    rt.footer({ useSessions: () => 'opencode' })
    assert.equal(rt.internal.store.state.provider, 'commandcode')
  }
})

test('重连窗口（投影被清空）保留上一次判定，不闪回 Command Code', () => {
  const rt = createRuntime()
  const detect = rt.internal.detectProviderOrNull

  // 已判定 opencode 的列表
  const opencodeList = {
    ids: ['s1', 's2'],
    byId: {
      s1: { id: 's1', retainedBy: { mainView: 1 } },
      s2: { id: 's2', retainedBy: { mainView: 0 } },
    },
    phase: 'ready',
    projectionsBySession: { s1: { values: { modelSelection: { lastUsed: null, next: { provider: 'opencode-go' } } } } },
  }
  assert.equal(detect(opencodeList), 'opencode')

  // 重连：handleConnected() 把所有投影 store clear 了 → 会话还在，但投影暂时为 undefined。
  // 这时 detectProviderOrNull 必须返回 null（「暂时读不到」），而不是 'commandcode'（「判定为 CC」）。
  const reconnecting = { ...opencodeList, projectionsBySession: {} }
  assert.equal(detect(reconnecting), null)
  assert.equal(detect(reconnecting), null, '重连窗口内多次快照都应是 null')

  // 对照：真的没有主视图会话（用户没打开任何会话）也是 null——两者都不该被判成 commandcode。
  assert.equal(detect({ byId: { s9: { id: 's9', retainedBy: {} } }, phase: 'ready' }), null)

  // 而面向「必须给出一个值」的调用方（serviceOfSessionList）仍然回退到 Command Code。
  assert.equal(rt.internal.serviceOfSessionList(reconnecting), 'commandcode')
  assert.equal(rt.internal.serviceOfSessionList(null), 'commandcode')

  // 首屏：store 里还没有任何 provider，读不到时由 effect 落到回退值（而不是留 null 让 UI 出空白）
  rt.internal.store.set({ provider: null, providerPinned: false })
  rt.footer({ useSessions: () => null })
  assert.equal(rt.internal.activeProvider(), 'commandcode')
})

test('网络不可达时：错误落库、provider 保持、面板不白屏也不泄漏密钥', async () => {
  // fetch 整体 reject（离线 / 宿主未启动）：走 catch 分支，绝不能抛到渲染外
  const rt = createRuntime({
    fetch: async () => {
      throw new TypeError('Failed to fetch')
    },
  })
  const internal = rt.internal
  internal.store.set({ ...readyState(), status: null, config: null })
  await flush()

  assert.equal(typeof internal.store.state.error, 'string')
  assert.match(internal.store.state.error, /Failed to fetch/)
  // provider 不被清掉（界面继续显示用户选中的那个）
  assert.equal(internal.store.state.provider, 'commandcode')
  assert.equal(internal.activeProvider(), 'commandcode')

  // 状态为空 + 有错误：面板仍渲染出切换控件与错误文案，不是白屏
  const text = collect(rt.panel()).join('|')
  assert.match(text, /读取状态失败：Failed to fetch/)
  assert.match(text, /Command Code/)
  // 错误文本里不能出现任何密钥形态（•••• 掩码以外的 token）
  assert.doesNotMatch(text, /sk-[A-Za-z0-9]{8,}/)
  assert.doesNotMatch(text, /user_[A-Za-z0-9]{8,}/)
})

test('provider 名称一律取自响应 label，本地表只是服务端不可达时的兜底', () => {
  const rt = createRuntime()
  const internal = rt.internal

  // 响应 label 是权威：即使本地表叫 Command Code，也显示宿主给的名字
  assert.equal(internal.providerNameOf({ label: 'Command Code Pro' }), 'Command Code Pro')
  // 服务端不可达（没有 status）：用本地兜底表，且两个名字固定
  internal.store.set({ provider: 'opencode' })
  assert.equal(internal.providerNameOf(null), 'OpenCode GO')
  internal.store.set({ provider: 'commandcode' })
  assert.equal(internal.providerNameOf(null), 'Command Code')
  // 兜底表每个 provider 都有名字（不出现 undefined）
  for (const id of internal.PROVIDER_IDS) assert.equal(typeof internal.PROVIDER_LABELS[id], 'string')
})

test('statusReady 兼容宿主 mode 的 ready/ok 两种写法，月窗口 credits 文案只在有数值时给数字', () => {
  const rt = createRuntime()
  const internal = rt.internal

  // 两种写法都算可用态，其它一律不算（needs_config 必须落到设置视图）
  assert.equal(internal.statusReady({ mode: 'ready' }), true)
  assert.equal(internal.statusReady({ mode: 'ok' }), true)
  for (const bad of [{ mode: 'needs_config' }, { mode: 'loading' }, {}, null, undefined]) {
    assert.equal(internal.statusReady(bad), false)
  }

  // credits 文案：有 cap + remaining 时同时给两者；只有 cap 时只给上限；都没有时给口径说明
  assert.equal(internal.monthlyCaption('commandcode', { credits: { cap: 70, remaining: 69.5 } }), '套餐月额度 70 credits · 剩余 69.5')
  assert.equal(internal.monthlyCaption('commandcode', { credits: { cap: 70, remaining: null } }), '套餐月额度 70 credits')
  assert.equal(internal.monthlyCaption('commandcode', { credits: null }), '套餐月额度（credits）')
  assert.equal(internal.monthlyCaption('commandcode', { credits: { cap: null, remaining: 5 } }), '套餐月额度（credits）')
  // 整数不带 .0，小数保留一位（credits 是小数，不该显示成 69.87654）
  assert.equal(internal.monthlyCaption('commandcode', { credits: { cap: 70, remaining: 70 } }), '套餐月额度 70 credits · 剩余 70')
  assert.equal(internal.monthlyCaption('commandcode', { credits: { cap: 70, remaining: 69.87654 } }), '套餐月额度 70 credits · 剩余 69.9')
  // OpenCode 侧永远没有 credits 口径（不能编造额度）
  assert.equal(internal.monthlyCaption('opencode', { credits: { cap: 70, remaining: 69.5 } }), null)
})

// ---------------------------------------------------------------- 可访问性不回归

/**
 * 造一个够用的面板 DOM 替身：panelRef.current 需要 focus() / contains() / querySelectorAll()。
 * 有了它，Esc / Tab / 焦点归还三条才能用「派发真事件 + 断言副作用」验证，
 * 而不是 assert.match 源码——后者在把实现改坏时仍然全绿（RV2 的变异存活）。
 */
function mountPanelDom(rt, { focusables = ['first', 'mid', 'last'] } = {}) {
  const focused = []
  // 打开面板前用户聚焦的触发器（footer 按钮）：关闭时必须把焦点还给它。
  const previousTrigger = {
    label: 'trigger',
    focusedTimes: 0,
    focus() {
      previousTrigger.focusedTimes += 1
      focused.push('trigger')
    },
  }
  const nodes = focusables.map((label) => ({
    label,
    focus() {
      focused.push(label)
      rt.document.activeElement = this
    },
  }))
  const panel = {
    label: 'panel',
    focus() {
      focused.push('panel')
      rt.document.activeElement = panel
    },
    contains(node) {
      return node === panel || nodes.includes(node) || node === previousTrigger
    },
    querySelectorAll() {
      return nodes
    },
  }
  return { panel, nodes, previousTrigger, focused }
}

/** 渲染面板并把它的 ref 指向我们的 DOM 替身（虚构树没有真正的 ref 挂载）。 */
function renderPanelWithDom(rt, dom) {
  const tree = rt.panel({ useSessions: () => 'commandcode' })
  const container = find(tree, (node) => node.props?.role === 'dialog')
  if (container && typeof container.props.ref === 'object' && container.props.ref !== null) {
    container.props.ref.current = dom.panel
  }
  return container
}

test('a11y 行为断言：Esc 真关闭面板并阻止冒泡（不是源码字符串匹配）', () => {
  const rt = createRuntime()
  const dom = mountPanelDom(rt)
  rt.document.activeElement = dom.previousTrigger
  rt.internal.store.set({ ...readyState(), open: true, config: configState() })

  // 渲染面板：window 上必须真的注册了 keydown（而不是源码里出现 addEventListener 字样）
  renderPanelWithDom(rt, dom)
  assert.equal(rt.listenerCount('keydown'), 1, '面板打开时应注册一个 keydown 监听')

  // 派发 Escape：断言 store.state.open 真的变成 false，且阻止冒泡
  const ev = rt.dispatchKey({ key: 'Escape', target: dom.panel })
  assert.equal(rt.internal.store.state.open, false, 'Escape 必须真的关闭面板')
  assert.equal(ev.propagationStopped, true, 'Escape 必须 stopPropagation，避免宿主快捷键同时响应')

  // 非 Escape 键不应关闭
  rt.internal.store.set({ open: true })
  renderPanelWithDom(rt, dom)
  rt.dispatchKey({ key: 'a', target: dom.panel })
  assert.equal(rt.internal.store.state.open, true, '其它按键不得关闭面板')
})

test('a11y 行为断言：Tab 在末元素 preventDefault 并回到首个，Shift+Tab 反向且中间元素不拦截', () => {
  const rt = createRuntime()
  const dom = mountPanelDom(rt, { focusables: ['first', 'mid', 'last'] })
  rt.internal.store.set({ ...readyState(), open: true, config: configState() })

  const container = renderPanelWithDom(rt, dom)
  assert.ok(container, '面板根节点应带 role=dialog')
  assert.equal(container.props.tabIndex, -1, '面板容器应可编程聚焦（tabIndex=-1）')
  assert.equal(container.props['aria-modal'], undefined, '非模态对话框不得声明 aria-modal')

  const lastEv = rt.dispatchKey({ key: 'Tab', shiftKey: false, target: dom.nodes[2] })
  assert.equal(lastEv.defaultPrevented, true, '末元素上 Tab 必须 preventDefault')
  assert.equal(dom.focused.at(-1), 'first', 'Tab 应把焦点送到首个可聚焦元素')

  const firstEv = rt.dispatchKey({ key: 'Tab', shiftKey: true, target: dom.nodes[0] })
  assert.equal(firstEv.defaultPrevented, true, '首个元素上 Shift+Tab 必须 preventDefault')
  assert.equal(dom.focused.at(-1), 'last', 'Shift+Tab 应把焦点送到末个可聚焦元素')

  // 中间元素上 Tab 不拦截（交给浏览器默认行为）
  const midEv = rt.dispatchKey({ key: 'Tab', shiftKey: false, target: dom.nodes[1] })
  assert.equal(midEv.defaultPrevented, false, '中间元素上不得拦截 Tab')
})

test('a11y 行为断言：外部点击关闭，但放行 footer 常驻按钮', () => {
  const rt = createRuntime()
  const dom = mountPanelDom(rt)
  rt.internal.store.set({ ...readyState(), open: true, config: configState() })
  renderPanelWithDom(rt, dom)
  assert.equal(rt.listenerCount('mousedown'), 1, '面板打开时应注册一个 mousedown 监听')

  // 点面板内部：不关闭
  rt.dispatchMouseDown({ target: dom.nodes[0] })
  assert.equal(rt.internal.store.state.open, true, '点击面板内部不得关闭')

  // 点面板外部的普通元素：关闭
  rt.dispatchMouseDown({ target: { closest: () => null } })
  assert.equal(rt.internal.store.state.open, false, '点击面板外部应关闭面板')

  // 点 footer 常驻按钮：放行（由按钮自己的 toggleOverlay 处理，不能双触发）
  rt.internal.store.set({ open: true })
  renderPanelWithDom(rt, dom)
  rt.dispatchMouseDown({ target: { closest: (sel) => (sel === '.oc-footer-btn' ? { nodeType: 1 } : null) } })
  assert.equal(rt.internal.store.state.open, true, 'footer 按钮的点击不得被外部点击逻辑关闭')
})

test('a11y 行为断言：关闭面板后焦点归还到打开前的触发元素', () => {
  const rt = createRuntime()
  const dom = mountPanelDom(rt)
  rt.document.activeElement = dom.previousTrigger
  rt.internal.store.set({ ...readyState(), open: true, config: configState() })
  renderPanelWithDom(rt, dom)
  assert.equal(dom.previousTrigger.focusedTimes, 0, '面板打开期间不得提前归还焦点')

  // 关闭（走 store，等价于 Esc / 点击外部 / 关闭按钮的最终效果）：清理函数必须把焦点还给触发器
  rt.internal.store.set({ open: false })
  // 相位机先进入 closing，170ms 后才卸载；卸载时 effect cleanup 执行焦点归还。
  renderPanelWithDom(rt, dom)
  const closingTimer = [...rt.timers.entries()].find(([, timer]) => timer.delay === 170)
  assert.ok(closingTimer, '关闭时应注册 170ms 的退场定时器')
  closingTimer[1].fn()
  renderPanelWithDom(rt, dom)

  assert.equal(dom.previousTrigger.focusedTimes, 1, '关闭后必须把焦点归还给打开前的触发元素')

  // 回归：若焦点已被用户移到面板外的其它控件上，不得抢走它
  rt.internal.store.set({ open: true })
  renderPanelWithDom(rt, dom)
  rt.document.activeElement = { nodeType: 1, focus() {} }
  rt.internal.store.set({ open: false })
  const closingTimer2 = [...rt.timers.entries()].find(([, timer]) => timer.delay === 170)
  if (closingTimer2) closingTimer2[1].fn()
  renderPanelWithDom(rt, dom)
  assert.equal(dom.previousTrigger.focusedTimes, 1, '用户已把焦点移到别处时不得抢回焦点')
})

test('可访问性不回归：progressbar ARIA 与 dialog 语义、分段控件 radiogroup', () => {
  const rt = createRuntime()
  rt.internal.store.set({ ...readyState(), config: configState() })
  const tree = rt.panel({ useSessions: () => 'commandcode' })

  const dialog = find(tree, (node) => node.props?.role === 'dialog')
  assert.ok(dialog, '面板根节点必须有 dialog 语义')
  assert.equal(dialog.props['aria-modal'], undefined, '非模态对话框不声明 aria-modal')
  assert.equal(dialog.props.tabIndex, -1)

  // 进度条 ARIA：值与条长、主百分比同源（渲染结果断言，不是源码匹配）
  const bars = findAll(tree, (node) => node.props?.role === 'progressbar')
  assert.equal(bars.length, 3)
  for (const bar of bars) {
    assert.equal(bar.props['aria-valuemin'], 0)
    assert.equal(bar.props['aria-valuemax'], 100)
    assert.equal(typeof bar.props['aria-valuenow'], 'number')
    assert.match(bar.props['aria-valuetext'], /^剩余 \d+%，已用 \d+%/)
  }

  // 分段控件无障碍：radiogroup + aria-checked + 真 button
  const radios = findAll(tree, (node) => node.props?.role === 'radio')
  assert.equal(radios.length, 2)
  assert.equal(radios.every((node) => node.type === 'button'), true)
  assert.equal(radios.every((node) => typeof node.props['aria-checked'] === 'string'), true)
})

test('低额度文字徽标与倒计时既有行为不回归，resetAt 为 null 时不出现 NaN', () => {
  const rt = createRuntime()
  const low = opencodeState()
  low.status.windows[2] = { ...low.status.windows[2], usedPct: 90, remainingPct: 10, resetAt: Date.now() + 3_600_000 }
  rt.internal.store.set(low)
  const tree = rt.panel()
  const text = collect(tree).join('|')

  // 低额度除颜色外给文字档位（≤20 即将耗尽）
  assert.match(text, /即将耗尽/)
  // 倒计时用 ⏱ 区分刷新动作的 ↻
  assert.match(text, /⏱/)
  // resetAt 为 null 的窗口不渲染假倒计时，也不出现 NaN
  assert.doesNotMatch(text, /NaN/)
  assert.doesNotMatch(text, /⏱ 0\b/)

  const progressbars = findAll(tree, (node) => node.props?.role === 'progressbar')
  assert.equal(progressbars.length, 3)
  // 主百分比只显示剩余，「已用」降级到 aria-valuetext
  for (const bar of progressbars) assert.match(bar.props['aria-valuetext'], /^剩余 .*已用 /)
})

test('窗口行标签来自响应（随 provider 变化），悬浮微卡标题同步 provider', () => {
  const rt = createRuntime()

  // Command Code 的窗口标签由宿主给出（5h/周/月 + 中文全名），客户端不自行编造
  rt.internal.store.set(readyState())
  const ccTree = rt.panel()
  const ccLabels = findAll(ccTree, (node) => node.props?.role === 'progressbar').map((node) => node.props['aria-label'])
  assert.deepEqual(ccLabels, ['滚动窗口 (5h)剩余额度', '周窗口剩余额度', '月窗口剩余额度'])

  // 换 provider 后标签跟着宿主的新响应变（这里模拟上游把 5h 窗口换了名字）
  const renamed = opencodeState()
  renamed.status.windows[0] = { ...renamed.status.windows[0], label: '滚动窗口 (4h)', shortLabel: '4h' }
  rt.internal.store.set(renamed)
  const ocTree = rt.panel()
  const ocLabels = findAll(ocTree, (node) => node.props?.role === 'progressbar').map((node) => node.props['aria-label'])
  assert.deepEqual(ocLabels, ['滚动窗口 (4h)剩余额度', '周窗口剩余额度', '月窗口剩余额度'])
  assert.match(collect(ocTree).join('|'), /OpenCode GO 用量/)
})

test('面板关闭路径齐全：Esc、外部点击关闭钩子、关闭按钮都在，且关闭后不再渲染内容', () => {
  const text = source
  // 三条关闭路径都必须存在（既有行为，改 provider 不得破坏）
  assert.match(text, /window\.addEventListener\('mousedown', handleClickOutside\)/)
  assert.match(text, /e\.key === 'Escape'/)
  assert.match(text, /onClick: closeOverlay/)
  // 关闭按钮有无障碍名称
  assert.match(text, /'aria-label': '关闭面板'/)
  // 相位机：关闭时播完退场动画再卸载，期间不拦截点击
  assert.match(text, /pointerEvents: phase === 'closing' \? 'none' : 'auto'/)

  // 渲染层：面板关闭时 OverlayPanel 直接返回 null（不残留 DOM）
  const rt = createRuntime()
  rt.internal.store.set({ ...readyState(), open: false })
  assert.equal(rt.panel(), null)
})

test('运行时首屏：持久化手选记忆优先于会话投影，刷新后不被覆盖', async () => {
  // 用户上次手选 OpenCode 并已写入 localStorage；本次刷新时当前会话模型属于 Command Code。
  const storage = createStorage({ 'dsh-opencode-status.provider': 'opencode' })
  const rt = createRuntime({ localStorage: storage })
  const internal = rt.internal
  await flush() // 让 apply 的首轮轮询先落地
  internal.store.set({ ...readyState(), provider: null, providerPinned: false, status: null, config: null })
  rt.fetches.length = 0

  // 会话投影指向 commandcode，但记忆里是 opencode：运行时必须选记忆里的那个
  rt.footer({ useSessions: () => 'commandcode' })
  await flush()
  assert.equal(internal.store.state.provider, 'opencode', '手选记忆必须优先于会话投影')
  // 记忆来源被标记为手选：后续会话投影变化不得覆盖它
  assert.equal(internal.store.state.providerPinned, true)
  // 并按记忆中的 provider 拉首屏数据（不是投影的那个）
  assert.equal(rt.fetches.some((call) => /provider=opencode/.test(call.url)), true)
  assert.equal(rt.fetches.some((call) => /provider=commandcode/.test(call.url)), false)

  // 换会话（投影变成 opencode / 再变成其它）都不再改动已钉住的 provider
  rt.footer({ useSessions: () => 'opencode' })
  assert.equal(internal.store.state.provider, 'opencode')
  rt.footer({ useSessions: () => null })
  assert.equal(internal.store.state.provider, 'opencode')
})

test('运行时首屏：记忆非法值被忽略，回到会话投影推断', async () => {
  const storage = createStorage({ 'dsh-opencode-status.provider': 'bogus-value' })
  const rt = createRuntime({ localStorage: storage })
  const internal = rt.internal
  await flush()
  internal.store.set({ ...readyState(), provider: null, providerPinned: false, status: null, config: null })
  rt.fetches.length = 0

  rt.footer({ useSessions: () => 'opencode' })
  await flush()
  // 脏值不入状态：按投影推断，且不因脏值把 provider 钉死
  assert.equal(internal.store.state.provider, 'opencode')
  assert.equal(internal.store.state.providerPinned, false)
  assert.equal(rt.fetches.some((call) => /provider=opencode/.test(call.url)), true)
})

test('运行时首屏：无记忆时按会话投影推断；无会话时回退 Command Code', async () => {
  // 无记忆 + 投影 → 跟随投影（且不钉住，换会话仍跟随）
  {
    const rt = createRuntime({ localStorage: createStorage() })
    const internal = rt.internal
    await flush()
    internal.store.set({ ...readyState(), provider: null, providerPinned: false, status: null, config: null })
    rt.fetches.length = 0
    rt.footer({ useSessions: () => 'opencode' })
    await flush()
    assert.equal(internal.store.state.provider, 'opencode')
    assert.equal(internal.store.state.providerPinned, false, '投影推断不得钉住，否则换会话就不再跟随')
    // 换会话：投影变化仍然生效
    rt.footer({ useSessions: () => 'commandcode' })
    await flush()
    assert.equal(internal.store.state.provider, 'commandcode')
  }

  // 无记忆 + 读不到投影 → 回退 Command Code
  {
    const rt = createRuntime({ localStorage: createStorage() })
    const internal = rt.internal
    await flush()
    internal.store.set({ ...readyState(), provider: null, providerPinned: false, status: null, config: null })
    rt.footer({ useSessions: () => null })
    await flush()
    assert.equal(internal.store.state.provider, 'commandcode')
    assert.equal(internal.store.state.providerPinned, false)
  }
})

test('竞态⑤：首屏判定后再换会话，投影变化必须按新 provider 补一次状态 GET', async () => {
  // 这条对应 RV2 C1-F6 的「③投影变化后按新 provider 发一次状态 GET」：
  // 只断言 provider 字段变了不够——真实症状是字段变了但新 provider 一份数据都没有（面板停在「加载…」）。
  const rt = createRuntime({ localStorage: createStorage() })
  const internal = rt.internal
  await settle()
  // 首屏：已经稳定判定为 commandcode，且数据已到位
  internal.store.set({
    ...readyState(),
    provider: 'commandcode',
    providerPinned: false,
    status: readyState().status,
    config: null,
  })
  rt.fetches.length = 0

  // 换到模型属于 opencode 的会话（投影变化，未被钉住 → 应当跟随）
  rt.footer({ useSessions: () => 'opencode' })
  await settle()

  assert.equal(internal.store.state.provider, 'opencode', '投影变化后 provider 必须跟随')
  assert.ok(
    rt.fetches.some((call) => /\/api\/opencode-status\?.*provider=opencode/.test(call.url)),
    `投影变化后必须为新 provider 发一次状态 GET，实际出站：${rt.fetches.map((c) => c.url).join(', ') || '（无）'}`,
  )
})

test('decideInitialProvider 是运行时与测试共用的唯一优先级规则', () => {
  // 注意：返回值来自 vm 沙箱，原型与宿主不同，因此按字段断言而不是 deepEqual。
  const decisionOf = (internal, detected) => {
    const d = internal.decideInitialProvider(detected)
    return { provider: d.provider, pinned: d.pinned }
  }

  // 有记忆：记忆优先并钉住（无论投影推断出什么）
  {
    const rt = createRuntime({ localStorage: createStorage({ 'dsh-opencode-status.provider': 'commandcode' }) })
    assert.deepEqual(decisionOf(rt.internal, 'opencode'), { provider: 'commandcode', pinned: true })
    assert.deepEqual(decisionOf(rt.internal, null), { provider: 'commandcode', pinned: true })
  }
  // 无记忆：跟随投影推断，不钉住
  {
    const rt = createRuntime()
    assert.deepEqual(decisionOf(rt.internal, 'opencode'), { provider: 'opencode', pinned: false })
  }
  // 无记忆 + 推断不出：回退 Command Code
  {
    const rt = createRuntime()
    assert.deepEqual(decisionOf(rt.internal, null), { provider: 'commandcode', pinned: false })
    // 非法推断值同样回退（不把脏值当服务商）
    assert.deepEqual(decisionOf(rt.internal, 'anthropic'), { provider: 'commandcode', pinned: false })
  }
  // resolveInitialProvider 必须与同一条规则一致（不得各写一套）
  {
    const rt = createRuntime({ localStorage: createStorage({ 'dsh-opencode-status.provider': 'opencode' }) })
    const list = {
      byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } },
      phase: 'ready',
      projectionsBySession: { s1: { values: { modelSelection: { lastUsed: null, next: { provider: 'commandcode-goat' } } } } },
    }
    assert.equal(rt.internal.resolveInitialProvider(list), 'opencode')
    // 与 decideInitialProvider 的判断一致：二者不得漂移
    assert.equal(rt.internal.resolveInitialProvider(list), decisionOf(rt.internal, 'commandcode').provider)
  }
})


// ---------------------------------------------------------------- 竞态时序（C1-F6）

/**
 * 可手动结算的 fetch 桩：每次调用都返回一个由测试控制何时 resolve/reject 的 promise。
 * 竞态用例必须精确控制「在途」窗口，所以不能用自动 resolve 的桩。
 */
function createControlledFetch() {
  const calls = []
  const impl = (url, init) => {
    let resolve
    let reject
    const promise = new Promise((ok, fail) => {
      resolve = ok
      reject = fail
    })
    // settled 标记让 drain() 能区分「还有效的在途调用」与「已结算的」，避免重复 resolve。
    const call = {
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ?? null,
      settled: false,
      resolve: (body, status = 200) => {
        call.settled = true
        resolve({ ok: status < 400, status, json: async () => body })
      },
      reject: (err) => {
        call.settled = true
        reject(err)
      },
    }
    calls.push(call)
    return promise
  }
  impl.calls = calls
  /** 出站 URL 序列（断言补偿拉取用）。 */
  impl.urls = () => calls.map((call) => call.url)
  /**
   * 结算所有仍在途的调用（含 apply() 启动轮询那一次）。
   *
   * 必须在构造新的「在途窗口」之前调用：refreshStatus 对同一个 provider 有复用分支
   * （statusInFlight && statusInFlightProvider === target 时直接返回旧 promise），
   * 启动轮询没结算时 statusInFlight 会一直挂着，后续调用一律复用它、不会发出新请求。
   */
  impl.drain = () => {
    for (const call of calls) if (!call.settled) call.resolve({})
  }
  return impl
}

/** 用一份 status 负载构造给定 provider 的响应体。 */
function statusPayloadOf(provider) {
  return provider === 'opencode' ? opencodeState().status : readyState().status
}

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('竞态①：状态 GET 在途时切 provider → 旧响应被丢弃，且为新 provider 补偿拉取', async () => {
  const fetchImpl = createControlledFetch()
  const rt = createRuntime({ fetch: fetchImpl })
  const internal = rt.internal
  // 先结算 apply() 启动轮询发出的那次 GET，并等 finally 清掉 statusInFlight。
  // 否则 refreshStatus 会命中「同 provider 复用」分支，直接返回那个旧 promise，新请求根本发不出去。
  await settle()
  fetchImpl.drain()
  await settle()
  fetchImpl.calls.length = 0
  internal.store.set({ ...readyState(), provider: 'commandcode', providerPinned: true, status: null, refreshing: false })

  // 发出 commandcode 的状态 GET，保持 pending（真实网络里这就是「在途」窗口）
  const inFlight = internal.refreshStatus()
  assert.equal(fetchImpl.calls.length, 1)
  assert.match(fetchImpl.calls[0].url, /provider=commandcode/)

  // 在途期间切到 opencode。selectProvider 自己也会尝试拉一次（可能被在途去重挡下），
  // 这里把它的出站请求从账本里扣掉，只保留「旧请求结算后是否发生补偿拉取」这一件事。
  internal.selectProvider('opencode')
  assert.equal(internal.store.state.provider, 'opencode')
  const callsAfterSwitch = fetchImpl.calls.length

  // 旧请求现在返回 commandcode 的数据：绝不能落到 store 上（那会把 CC 的窗口显示在 OpenCode 名下）
  fetchImpl.calls[0].resolve(statusPayloadOf('commandcode'))
  await settle()
  await inFlight
  await settle()

  const status = internal.store.state.status
  if (status !== null) {
    // 若已有数据，必须是新 provider 的（补偿拉取产生），不能是旧 provider 的那份
    assert.equal(status.provider, 'opencode', '在途旧响应不得覆盖新 provider 的状态')
  }
  // 关键断言：旧请求结算后必须**新增**一次针对新 provider 的补偿请求
  // （只看切换之后新增的调用，避免 selectProvider 自己的请求把这条断言蒙混过关）。
  const compensationCalls = fetchImpl.calls.slice(callsAfterSwitch)
  assert.ok(
    compensationCalls.some((call) => /provider=opencode/.test(call.url)),
    `旧请求结算后必须为新 provider 补发一次请求（否则面板停在「加载…」），切换后新增调用：${compensationCalls.map((c) => c.url).join(', ') || '（无）'}`,
  )
  assert.equal(rt.internal.store.state.provider, 'opencode', 'provider 不得被旧响应的副作用改回')
})

test('竞态②：旧 provider 的在途失败不得写进新 provider 名下（错误不串台）', async () => {
  const fetchImpl = createControlledFetch()
  const rt = createRuntime({ fetch: fetchImpl })
  const internal = rt.internal
  // 同竞态①：先结算启动轮询，否则复用分支会吞掉本次请求。
  await settle()
  fetchImpl.drain()
  await settle()
  fetchImpl.calls.length = 0
  internal.store.set({ ...readyState(), provider: 'commandcode', providerPinned: true, status: null, refreshing: false, error: null })

  const inFlight = internal.refreshStatus()
  assert.equal(fetchImpl.calls.length, 1)
  internal.selectProvider('opencode')

  // 旧 commandcode 请求失败：这个错误属于 commandcode，不能显示在 OpenCode 面板里
  fetchImpl.calls[0].reject(new TypeError('Failed to fetch'))
  await settle()
  await inFlight
  await settle()

  assert.equal(internal.store.state.error, null, '旧 provider 的失败不得写进新 provider 的 error')
  assert.equal(internal.store.state.provider, 'opencode')
})

test('竞态③：manualRefresh 在途时切 provider → 旧响应与旧错误都不覆盖新 provider', async () => {
  const fetchImpl = createControlledFetch()
  const rt = createRuntime({ fetch: fetchImpl })
  const internal = rt.internal
  // 同竞态①：先结算启动轮询，避免它在后续断言里混进出站请求序列。
  await settle()
  fetchImpl.drain()
  await settle()
  fetchImpl.calls.length = 0
  internal.store.set({ ...readyState(), provider: 'commandcode', providerPinned: true, status: null, refreshing: false, error: null })

  const refreshing = internal.manualRefresh()
  const post = fetchImpl.calls.find((call) => call.method === 'POST')
  assert.ok(post, 'manualRefresh 必须发 POST /sync')
  assert.match(post.url, /provider=commandcode/)
  assert.equal(JSON.parse(post.body).provider, 'commandcode')

  // 在途期间切走
  internal.selectProvider('opencode')
  assert.equal(internal.store.state.provider, 'opencode')

  // 旧同步成功返回：不得把 commandcode 的数据写进 opencode 名下
  post.resolve(statusPayloadOf('commandcode'))
  await settle()
  await refreshing
  await settle()
  const status = internal.store.state.status
  if (status !== null) assert.equal(status.provider, 'opencode', '旧 sync 的成功响应不得覆盖新 provider')

  // 再来一轮：旧同步失败时同样不得把错误写到新 provider 名下
  internal.store.set({ provider: 'commandcode', status: null, refreshing: false, error: null })
  fetchImpl.calls.length = 0
  const refreshing2 = internal.manualRefresh()
  const post2 = fetchImpl.calls.find((call) => call.method === 'POST')
  internal.selectProvider('opencode')
  post2.reject(new TypeError('Failed to fetch'))
  await settle()
  await refreshing2
  await settle()
  assert.equal(internal.store.state.error, null, '旧 provider 的同步失败不得写进新 provider 的 error')
  assert.equal(internal.store.state.provider, 'opencode')
})

test('竞态④：投影短暂为 null（重连）时不闪回，仍保留上一次判定', async () => {
  const rt = createRuntime()
  const internal = rt.internal
  await settle()
  // 已判定为 opencode 的稳定态
  internal.store.set({ ...readyState(), provider: 'opencode', providerPinned: false, status: null, config: null })
  fetchImplReset(rt)

  // 列表重连：投影被 clear，选择器返回 null
  rt.footer({ useSessions: () => null })
  await settle()
  assert.equal(internal.store.state.provider, 'opencode', '重连窗口内不得闪回 Command Code')

  // 恢复后投影仍指向 opencode：保持不动
  rt.footer({ useSessions: () => 'opencode' })
  await settle()
  assert.equal(internal.store.state.provider, 'opencode')

  // 换成新会话且模型属于 commandcode：这时才跟随
  rt.footer({ useSessions: () => 'commandcode' })
  await settle()
  assert.equal(internal.store.state.provider, 'commandcode', '投影真的变化时应跟随新 provider')
})

test('竞态⑥（T13-G1）：manualRefresh 在途时切 provider，结算后必须为新 provider 补发一次状态 GET', async () => {
  // RV13 实测：删掉 manualRefresh 的 finally 补偿拉取（if (requested !== activeProvider()) refreshStatus()）
  // 后既有 111 条仍全绿，但真实后果是——刷新在途时切 provider，新 provider 一个状态请求都不发，
  // 面板停在「加载 … 用量…」直到下一个 30s 轮询。本用例专门钉住这条补偿。
  const fetchImpl = createControlledFetch()
  const rt = createRuntime({ fetch: fetchImpl })
  const internal = rt.internal
  await settle()
  fetchImpl.drain()
  await settle()
  fetchImpl.calls.length = 0
  internal.store.set({ ...readyState(), provider: 'commandcode', providerPinned: true, status: null, refreshing: false, error: null })

  const refreshing = internal.manualRefresh()
  const post = fetchImpl.calls.find((call) => call.method === 'POST')
  assert.ok(post, 'manualRefresh 必须发 POST /sync')

  // 在途期间切走：此时 refreshStatus 会因 store.state.refreshing === true 被整体拦下，
  // 所以「新 provider 最终能不能拿到数据」完全取决于 finally 的补偿拉取。
  internal.selectProvider('opencode')
  assert.equal(internal.store.state.provider, 'opencode')
  const callsAfterSwitch = fetchImpl.calls.length

  // 旧 sync 结算（成功）：旧结果按 provider 校验丢弃，之后必须补一次 opencode 的状态 GET
  post.resolve(statusPayloadOf('commandcode'))
  await settle()
  await refreshing
  await settle()

  const compensation = fetchImpl.calls.slice(callsAfterSwitch)
  assert.ok(
    compensation.some((call) => call.method === 'GET' && /\/api\/opencode-status(\?|$)/.test(call.url) && /provider=opencode/.test(call.url)),
    `manualRefresh 结算后必须为新 provider 补发状态 GET（否则面板停在「加载…」），切换后新增调用：${compensation.map((c) => `${c.method} ${c.url}`).join(', ') || '（无）'}`,
  )

  // 再验失败路径：旧 sync 失败同样要补偿，而不是只把 error 丢掉就完事。
  // 先把上一轮的补偿 GET 结算掉：refreshStatus 对同 provider 的在途请求有复用分支，
  // 不结算的话第二轮会命中复用、压根不发新请求（那是脚手架问题，不是被测行为）。
  fetchImpl.drain()
  await settle()
  internal.store.set({ provider: 'commandcode', status: null, refreshing: false, error: null })
  fetchImpl.calls.length = 0
  const refreshing2 = internal.manualRefresh()
  const post2 = fetchImpl.calls.find((call) => call.method === 'POST')
  internal.selectProvider('opencode')
  const callsAfterSwitch2 = fetchImpl.calls.length
  post2.reject(new TypeError('Failed to fetch'))
  await settle()
  await refreshing2
  await settle()

  const compensation2 = fetchImpl.calls.slice(callsAfterSwitch2)
  assert.ok(
    compensation2.some((call) => call.method === 'GET' && /provider=opencode/.test(call.url)),
    `旧 sync 失败结算后同样必须为新 provider 补发状态 GET，实际：${compensation2.map((c) => `${c.method} ${c.url}`).join(', ') || '（无）'}`,
  )
  assert.equal(internal.store.state.error, null, '旧 provider 的失败不得写进新 provider 的 error')
})

/** 清空已记录的请求（不影响在途 promise）。 */
function fetchImplReset(rt) {
  if (Array.isArray(rt.fetches)) rt.fetches.length = 0
}
