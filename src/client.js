/**
 * dsh-opencode-status — Client half (0.5.0).
 *
 * 槽位：
 *   sidebar.footer.action  常驻紧凑按钮（状态灯 + 当前服务商 + 月剩余摘要；点击打开用量面板）
 *   shell.overlay          用量面板（状态视图：服务商切换 + 三个窗口 + 固定操作条；设置视图：按服务商配置连接）
 *
 * 两个用量服务商（provider）：
 *   opencode     上游 /v1/usage 只给 rolling/weekly/monthly 百分比，没有 USD 余额接口
 *                （anomalyco/opencode#10448 仍 open），界面只表述「剩余额度 / 可用百分比」。
 *   commandcode  上游 /alpha/billing/credits 给实时 credits 与 5h/周窗口的 used/cap，
 *                月窗口按套餐名义上限（plan cap）出百分比，界面表述「套餐月额度（credits）」。
 *
 * 首屏默认跟随「当前会话当前模型所属服务商」（docs/research/current-model-provider.md）：
 * 槽位标准 props 的 useSessions 读主视图会话的 modelSelection 投影；读不到就回退 Command Code，
 * 全程 try/catch 静默降级，绝不阻塞渲染。用户手选后不再被推断覆盖，直到下个会话首屏。
 */
window.__ModuleLoader__.load({
  id: 'dsh-opencode-status',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useRef } = React

    const CSS = `
      div[class*="footerActions"] { display: flex !important; flex-direction: column !important; gap: 4px !important; width: 100% !important; }
      @keyframes ocFadeSlideUp { from { opacity: 0; transform: translateY(8px) scale(.98) } to { opacity: 1; transform: translateY(0) scale(1) } }
      @keyframes ocFadeSlideDown { from { opacity: 1; transform: translateY(0) scale(1) } to { opacity: 0; transform: translateY(8px) scale(.98) } }
      @keyframes ocSpin { to { transform: rotate(360deg) } }
      @keyframes ocPulse { 0% { box-shadow: 0 0 0 0 rgba(34,197,94,.45) } 70% { box-shadow: 0 0 0 5px rgba(34,197,94,0) } 100% { box-shadow: 0 0 0 0 rgba(34,197,94,0) } }
      .oc-panel-enter { animation: ocFadeSlideUp .2s cubic-bezier(.2,.9,.3,1.2) both }
      .oc-panel-exit { animation: ocFadeSlideDown .15s ease-in both; pointer-events: none !important }
      .oc-btn { min-width: 0; transition: background .15s ease, border-color .15s ease, color .15s ease, transform .1s ease, opacity .15s ease }
      .oc-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1)); border-color: var(--dsw-alias-border-l2) }
      .oc-btn:active:not(:disabled) { transform: scale(.98) }
      .oc-btn:disabled { opacity: .55; cursor: default }
      .oc-spin { display: inline-block; animation: ocSpin .8s linear infinite }
      /* 状态灯呼吸只播一次：数据/状态变化时由 React key 换新节点重播，不再无限循环抢注意力 */
      .oc-dot-live { animation: ocPulse 1.2s ease-out 1 both }
      /* 悬浮微卡只读：不接收任何指针事件，避免遮挡 footer 按钮的点击 */
      .oc-hover-card { pointer-events: none !important }
      @media (prefers-reduced-motion: reduce) {
        .oc-panel-enter, .oc-panel-exit, .oc-spin, .oc-dot-live { animation: none !important }
        .oc-btn { transition: none !important }
      }
    `

    const T = {
      bg: 'var(--dsw-alias-bg-layer-2)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      label: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      err: 'var(--dsw-alias-state-error-primary)',
    }

    // ---------- 服务商（provider）----------
    /**
     * 面板支持的两个用量服务商。名称固定使用产品名，不从响应里猜；
     * 响应里的 label 仍是权威来源（宿主 providerCatalog 决定），这里只作服务端不可达时的兜底。
     * 地址与凭据名一律由宿主返回（GET /config 的 providers），客户端不硬编码。
     */
    const PROVIDER_IDS = ['opencode', 'commandcode']
    const PROVIDER_LABELS = { opencode: 'OpenCode GO', commandcode: 'Command Code' }
    /** 无法判定当前会话模型所属服务商时的回退值（产品约定，见 R1 文档「回退规则」）。 */
    const FALLBACK_PROVIDER = 'commandcode'
    /** 手选记忆的 localStorage 键：只记用户显式选择，不记推断结果。 */
    const PROVIDER_STORAGE_KEY = 'dsh-opencode-status.provider'

    /** 归一化 provider 名：只接受两个已知值，其它一律 null（非法值不污染状态）。 */
    function readProviderName(value) {
      return value === 'opencode' || value === 'commandcode' ? value : null
    }

    /**
     * 会话投影 provider → 用量服务商。先精确匹配（部署里的真实 id），
     * 再按「名字含 opencode / commandcode」放宽（用户可在 cordis 配置里改名）。
     * 都不命中就返回 null，由调用方回退。
     */
    function serviceOfModelProvider(name) {
      if (typeof name !== 'string' || name === '') return null
      if (name === 'opencode-go' || name === 'opencode') return 'opencode'
      if (name === 'commandcode-goat' || name === 'commandcode') return 'commandcode'
      const lower = name.toLowerCase()
      if (lower.includes('commandcode') || lower.includes('command-code')) return 'commandcode'
      if (lower.includes('opencode') || lower.includes('open-code')) return 'opencode'
      return null
    }

    /** 当前主视图会话（与 ui-session 的 publishMain 同规则：retainedBy.mainView > 0）。永不抛错。 */
    function currentSessionRow(list) {
      const byId = list && list.byId ? list.byId : null
      if (!byId || typeof byId !== 'object') return undefined
      for (const row of Object.values(byId)) {
        const count = row && row.retainedBy ? row.retainedBy.mainView : 0
        if (typeof count === 'number' && count > 0) return row
      }
      return undefined
    }

    /**
     * 从 SessionListState 判定默认服务商。
     * 读不到（无会话 / 列表未就绪 / 投影缺失 / 形状变化 / 抛错）一律返回 FALLBACK_PROVIDER。
     */
    function serviceOfSessionList(list) {
      return detectProviderOrNull(list) ?? FALLBACK_PROVIDER
    }

    /**
     * 同 serviceOfSessionList，但读不到时返回 null（而不是回退值）。
     * 这是订阅端用的版本：只有它能区分「判定为 Command Code」与「暂时读不到」，
     * 从而在重连窗口（投影被 clear）里保住上一次判定、不把 UI 闪回 Command Code。
     */
    function detectProviderOrNull(list) {
      try {
        const row = currentSessionRow(list)
        if (!row) return null
        const snapshots = list && list.projectionsBySession ? list.projectionsBySession : null
        const snapshot = snapshots ? snapshots[row.id] : undefined
        const values = snapshot && snapshot.values ? snapshot.values : null
        const projection = values ? values.modelSelection : undefined
        if (!projection || typeof projection !== 'object') return null
        const selection = projection.next || projection.lastUsed
        if (!selection || typeof selection !== 'object') return null
        return serviceOfModelProvider(selection.provider)
      } catch {
        return null
      }
    }

    /** 读取手选记忆；宿主沙箱/隐私模式下 localStorage 可能不可用，读写都必须静默降级。 */
    function readStoredProvider() {
      try {
        if (typeof localStorage === 'undefined' || !localStorage) return null
        return readProviderName(localStorage.getItem(PROVIDER_STORAGE_KEY))
      } catch {
        return null
      }
    }

    function writeStoredProvider(provider) {
      try {
        if (typeof localStorage === 'undefined' || !localStorage) return
        localStorage.setItem(PROVIDER_STORAGE_KEY, provider)
      } catch {}
    }

    /** 折叠 rail 只有 36px：无月数据时显示 provider 短标签，两个 provider 必须能区分。 */
    function railTagOf(provider) {
      return provider === 'opencode' ? 'GO' : 'CC'
    }

    /**
     * 首屏 provider 决策：**手选记忆 > 会话投影推断 > Command Code 回退**。
     * 运行时（useDetectedProvider）与测试共用这唯一一条优先级规则，避免两处各写一套而漂移。
     *
     * @param detected 会话投影推断出的服务商（可能为 null = 暂时读不到）
     * @returns {{ provider: string, pinned: boolean }} pinned 表示值来自用户手选（持久化记忆），
     *          此后会话推断不得覆盖它。
     */
    function decideInitialProvider(detected) {
      const remembered = readStoredProvider()
      if (remembered !== null) return { provider: remembered, pinned: true }
      // 读不到（null）时回退：判定不出就用 Command Code，这是产品约定。
      return { provider: readProviderName(detected) ?? FALLBACK_PROVIDER, pinned: false }
    }

    /**
     * 纯函数形态的首屏决策（入参是 SessionListState）。
     * 只是 decideInitialProvider 的便捷包装，规则本身只有一份。
     */
    function resolveInitialProvider(list) {
      return decideInitialProvider(serviceOfSessionList(list)).provider
    }

    /** 面板文案里的 provider 名称：响应 label 优先（宿主权威），否则用当前选中 provider 的本地兜底名。 */
    function providerNameOf(status) {
      return status?.label ?? PROVIDER_LABELS[activeProvider()]
    }

    /** 状态是否处于「有数据可展示」的可用态：兼容宿主 mode 的两种写法（ready / ok）。 */
    function statusReady(status) {
      return status?.mode === 'ready' || status?.mode === 'ok'
    }

    /**
     * 月窗口的口径说明：Command Code 是套餐月额度（实时 credits + 名义上限），
     * OpenCode 只有百分比，不能编造金额或 credits。
     */
    function monthlyCaption(provider, monthlyWindow) {
      if (provider !== 'commandcode') return null
      const credits = monthlyWindow?.credits
      const cap = credits?.cap
      const remaining = credits?.remaining
      // 数字格式化保留一位小数：credits 是小数（如 69.88），整数不值得多显示 .0。
      const fmt = (n) => (typeof n === 'number' && Number.isFinite(n) ? (Number.isInteger(n) ? String(n) : n.toFixed(1)) : null)
      const capText = fmt(cap)
      const remainText = fmt(remaining)
      if (capText !== null && remainText !== null) return `套餐月额度 ${capText} credits · 剩余 ${remainText}`
      if (capText !== null) return `套餐月额度 ${capText} credits`
      return '套餐月额度（credits）'
    }

    const dotStyle = (color) => ({
      display: 'inline-block',
      width: 7,
      height: 7,
      borderRadius: '50%',
      background: color,
      flexShrink: 0,
      verticalAlign: 'middle',
    })

    const btnBase = {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      padding: '4px 8px',
      border: `1px solid ${T.border}`,
      borderRadius: 6,
      background: 'transparent',
      color: T.label,
      fontSize: 12,
      lineHeight: '18px',
      height: 28,
      boxSizing: 'border-box',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    }

    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 8px',
      border: `1px solid ${T.border}`,
      borderRadius: 6,
      background: T.layer1,
      color: T.label,
      fontSize: 12,
      outline: 'none',
    }

    const labelStyle = { display: 'block', fontSize: 12, color: T.secondary, marginBottom: 4 }

    // 面板内的可聚焦元素：仅用于 Tab 首尾循环，不是完整的焦点陷阱。
    const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

    function timeUntil(ts) {
      if (!ts) return ''
      const diff = ts - Date.now()
      if (diff <= 0) return '即将重置'
      const mins = Math.floor(diff / 60000)
      if (mins < 60) return `${mins}m`
      const hours = Math.floor(mins / 60)
      if (hours < 24) return `${hours}h${mins % 60 ? `${mins % 60}m` : ''}`
      return `${Math.floor(hours / 24)}d${hours % 24 ? `${hours % 24}h` : ''}`
    }

    /** 同步时间显示为 HH:MM:SS（本地时区，取 status.fetchedAt）。 */
    function fmtClock(ts) {
      if (!ts) return ''
      const d = new Date(ts)
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    }

    /** 剩余额度阈值着色：>50 正常、>20 警告、其余错误（与 cpa 的 QuotaBar 语义一致）。 */
    function remainingColor(remaining) {
      if (remaining === null || remaining === undefined) return T.secondary
      if (remaining > 50) return T.ok
      if (remaining > 20) return T.warn
      return T.err
    }

    /** 额度档位文字：颜色之外再给一个非颜色信号（色盲用户与读屏都不能只靠颜色），阈值与 remainingColor 对齐。 */
    function remainingBand(remaining) {
      if (remaining === null || remaining === undefined) return null
      if (remaining <= 20) return '即将耗尽'
      if (remaining <= 50) return '偏低'
      return null
    }

    /** 相对时间：面板显示「12s 前」「3 分钟前」，绝对时间放 title，避免每次轮询都盯着一串时分秒。 */
    function fmtRelative(ts, now = Date.now()) {
      if (!ts) return ''
      const diff = Math.max(0, now - ts)
      if (diff < 10_000) return '刚刚'
      const secs = Math.floor(diff / 1000)
      if (secs < 60) return `${secs}s 前`
      const mins = Math.floor(secs / 60)
      if (mins < 60) return `${mins} 分钟前`
      const hours = Math.floor(mins / 60)
      if (hours < 24) return `${hours} 小时前`
      return `${Math.floor(hours / 24)} 天前`
    }

    /** 同步数据超过 2 分钟未更新：给弱过期提示，避免把旧额度当成实时值。 */
    const STALE_AFTER_MS = 2 * 60_000

    function clampPct(value) {
      return Math.max(0, Math.min(100, value))
    }

    /** 百分比显示值：取整并钳制到 0–100（宿主已规整，这里再兜一层，旧数据也不会出现小数或越界值）。 */
    function pctText(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return `${Math.round(clampPct(value))}%`
    }

    /** 月窗口剩余百分比；上游只给百分比，不存在金额余额。 */
    function monthlyRemainingOf(status) {
      if (!status) return null
      const windows = Array.isArray(status.windows) ? status.windows : []
      const monthly = windows.find((w) => w?.id === 'monthly')
      if (monthly && typeof monthly.remainingPct === 'number') return monthly.remainingPct
      if (typeof status.monthlyUsedPct === 'number') return Math.max(0, 100 - status.monthlyUsedPct)
      return null
    }

    function hostOf(url) {
      try {
        return new URL(url).host
      } catch {
        return url
      }
    }

    // ---------- Store ----------
    const store = {
      state: {
        open: false,
        view: 'status', // 'status' 用量视图 | 'settings' 连接设置视图
        // 当前选中的服务商。初始 null：首屏由 footer/面板从 useSessions 推断一次后落库。
        provider: null,
        // 用户是否已手选过：手选之后推断不再覆盖（直到下一次会话首屏）。
        providerPinned: false,
        status: null,
        config: null,
        refreshing: false,
        error: null,
      },
      listeners: new Set(),
      set(patch) {
        store.state = { ...store.state, ...patch }
        for (const fn of store.listeners) fn()
      },
      subscribe(fn) {
        store.listeners.add(fn)
        return () => store.listeners.delete(fn)
      },
    }

    function useStore() {
      return React.useSyncExternalStore(store.subscribe, () => store.state)
    }

    /** 当前选中的 provider（未初始化时按回退值展示，避免首帧出现 null）。 */
    function activeProvider() {
      return store.state.provider ?? FALLBACK_PROVIDER
    }

    /** 用户手选 provider：落库 + 持久化，此后不再被推断覆盖。 */
    function selectProvider(provider) {
      const name = readProviderName(provider)
      if (name === null) return
      // 点的就是当前值：仍算一次「手选」，必须钉住并持久化。
      // 否则首屏推断出的值（providerPinned=false）会在下一次会话投影变化时被推翻，
      // 用户刚点的选择等于白点。
      if (name === store.state.provider) {
        if (!store.state.providerPinned) {
          store.set({ providerPinned: true })
          writeStoredProvider(name)
        }
        return
      }
      store.set({
        provider: name,
        providerPinned: true,
        // 切换后旧 provider 的窗口数据不再代表当前 provider，先清空避免串台。
        status: null,
        error: null,
      })
      writeStoredProvider(name)
      refreshStatus()
      refreshConfig()
    }

    /** 带 provider 的接口路径：所有读接口都显式声明数据源，避免依赖宿主默认值。 */
    function providerPath(path, provider = activeProvider()) {
      return `${path}${path.includes('?') ? '&' : '?'}provider=${encodeURIComponent(provider)}`
    }

    // ---------- 本机 API ----------
    async function api(path, options) {
      const res = await fetch(path, options)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${res.status}`), { data })
      return data
    }

    // 请求序号：手动刷新会推进 epoch，使所有更早发出的 GET 响应（成功或失败）失效，
    // 避免极端时序下旧数据覆盖手动刷新的新结果。
    let statusEpoch = 0

    /** GET 状态：走宿主 30 秒缓存，打开面板/切换视图都不会额外探测上游。 */
    let statusInFlight = null
    /** 在途请求对应的 provider：用于判断去重能否复用，避免 switched provider 一直等不到数据。 */
    let statusInFlightProvider = null
    async function refreshStatus() {
      // 并发去重：挂载、打开面板与 30s 轮询同时触发时只发一个 GET，避免首个请求未写入缓存前重复探测。
      if (store.state.refreshing) return
      // 只有「同一个 provider」的在途请求才能复用：切到别的 provider 后必须另发一次，
      // 否则旧请求的响应会因 provider 校验被丢弃，新 provider 只能干等到下一个 30s 周期。
      const target = activeProvider()
      if (statusInFlight && statusInFlightProvider === target) return statusInFlight
      const epoch = statusEpoch
      // 发出时锁定 provider：响应只对该 provider 生效，切走后返回的旧响应不能落到新 provider 上。
      const requested = target
      statusInFlightProvider = requested
      statusInFlight = (async () => {
        try {
          const status = await api(providerPath('/api/opencode-status', requested))
          // 只接受最新 epoch 的响应：手动刷新之后返回的在途 GET 一律丢弃。
          if (epoch === statusEpoch && requested === activeProvider()) {
            store.set({ status, error: null })
          }
        } catch (err) {
          if (epoch === statusEpoch && requested === activeProvider()) store.set({ error: String(err?.message ?? err) })
        } finally {
          statusInFlight = null
          statusInFlightProvider = null
          // 在途期间 provider 变过（旧响应已被丢弃）：立刻补一次新 provider 的拉取，
          // 否则要等到下一个 30s 周期，用户切过去会看到空面板。
          if (requested !== activeProvider()) refreshStatus()
        }
      })()
      return statusInFlight
    }

    async function refreshConfig() {
      try {
        // 一次拿到两套 provider 的脱敏配置：设置视图分组渲染不必发两次请求。
        const config = await api(providerPath('/api/opencode-status/config'))
        store.set({ config })
      } catch {}
    }

    // 30 秒状态轮询是模块级单例：采样服务于面板，不能依赖 footer 组件是否挂载。
    let statusPollingStarted = false
    let statusPollTimer = null
    let visibilityListenerBound = false

    /**
     * 页面恢复可见时立即补拉一次；隐藏期间保留 ticker（浏览器会自行节流后台定时器）。
     * 旧实现 hidden 时 clearInterval，恢复只靠这一次 visibilitychange——事件一旦丢失，
     * 轮询就永久停摆，面板会一直显示冻结的旧额度。
     */
    function onVisibilityChange() {
      if (typeof document !== 'undefined' && document.hidden) return
      refreshStatus()
    }

    /**
     * 幂等释放轮询与可见性监听：插件 dispose / HMR 重载时由 apply 的 ctx.effect 调用。
     * 不释放的话旧 ticker 会随模块退役继续存活，新旧 ticker 并存时每 30 秒发两次请求。
     */
    function disposeStatusPolling() {
      if (statusPollTimer !== null) {
        clearInterval(statusPollTimer)
        statusPollTimer = null
      }
      statusPollingStarted = false
      if (visibilityListenerBound) {
        visibilityListenerBound = false
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }
    }

    /**
     * 安装 30 秒 GET 轮询（幂等），返回同一个幂等 disposer。旧实现在 FooterEntry 的挂载 effect 里建 ticker：
     * footer 卸载（侧栏收起、布局切换）或 hidden 清理后事件丢失，轮询永久停止，面板显示冻结的旧额度。
     * 轮询属于模块级资源，组件卸载不拆除，但插件 dispose 时必须释放（见 disposeStatusPolling）。
     */
    function ensureStatusPolling() {
      if (!statusPollingStarted) {
        statusPollingStarted = true
        statusPollTimer = setInterval(() => refreshStatus(), 30_000)
        // 首次安装立即拉一次，面板不用等第一个 30 秒。
        refreshStatus()
      }
      if (!visibilityListenerBound) {
        // 测试与 SSR 沙箱里 document 可能没有事件接口，先探测再注册。
        const canListen = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
        if (canListen) {
          document.addEventListener('visibilitychange', onVisibilityChange)
          visibilityListenerBound = true
        }
      }
      // 多次 ensure 返回同一个函数引用：FooterEntry 的幂等调用不会造出第二个 disposer。
      return disposeStatusPolling
    }

    /** 手动刷新唯一入口：绕过 30 秒缓存，强制重新拉取当前 provider 的剩余额度。 */
    async function manualRefresh() {
      if (store.state.refreshing) return
      // 先推进序号：手动刷新发起后，任何更早发出的在途 GET 响应都不再落库。
      statusEpoch += 1
      store.set({ refreshing: true, error: null })
      // 发起时锁定 provider：成功与失败两条路径都只能用这个判定，
      // 否则切换后返回的结果会写到新 provider 名下（跨 provider 串台）。
      const requested = activeProvider()
      try {
        const status = await api(providerPath('/api/opencode-status/sync', requested), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          // 宿主也接受 body.provider；query 优先级更高，两处都给同一个值保持一致。
          body: JSON.stringify({ provider: requested }),
        })
        // 手动刷新自身的响应始终落库（刷新期间已阻止新的 GET）；但若期间切了 provider，就丢弃。
        if (requested === activeProvider()) store.set({ status, error: null })
      } catch (err) {
        // 与成功分支同一道校验：切走后旧 provider 的失败不得显示在新 provider 名下。
        if (requested === activeProvider()) store.set({ error: String(err?.message ?? err) })
      } finally {
        store.set({ refreshing: false })
        // 刷新在途期间用户切了 provider：本次结果已按 provider 校验丢弃，
        // 但 refreshStatus 刚才因 refreshing=true 被整体拦下，新 provider 一个请求都没发。
        // 这里补一次，避免面板停在「加载 … 用量…」直到下一个 30s 轮询。
        if (requested !== activeProvider()) refreshStatus()
      }
    }

    function openOverlay() {
      store.set({ open: true, view: 'status' })
      // 面板默认落用量视图；GET 命中 30 秒缓存，不触发额外上游探测。
      refreshStatus()
      refreshConfig()
    }

    function closeOverlay() {
      store.set({ open: false })
    }

    function toggleOverlay() {
      if (store.state.open) closeOverlay()
      else openOverlay()
    }

    function openSettings() {
      refreshConfig()
      store.set({ view: 'settings' })
    }

    // ---------- 常驻入口（状态灯 + 月剩余摘要 + 220ms 悬浮微卡） ----------
    /** 折叠 rail 下 fixed 卡片的目标宽度：放得下标题与三条窗口行，又不至于占满视口。 */
    const HOVER_PREVIEW_WIDTH = 236

    function FooterEntry(props) {
      const state = useStore()
      useDetectedProvider(props)
      // 侧栏折叠成 rail 时宿主传 wide === false；此时侧栏列 .sidebarCol 有 overflow: hidden，
      // 会把 absolute 卡片挤成 36px 再裁掉。
      const isFolded = props?.wide === false
      const [hovering, setHovering] = useState(false)
      // 折叠态 fixed 卡片坐标：进入悬停时按触发器量测，未量到（ref 未挂载）时为 null 走兜底坐标。
      const [hoverPos, setHoverPos] = useState(null)
      const hoverTimerRef = useRef(null)
      const triggerRef = useRef(null)

      useEffect(() => {
        // 只幂等确保 ticker 存在，不接管清理：ticker 的生命周期归 apply 的 ctx.effect 管理。
        // footer 卸载（侧栏收起、布局切换）不得停采，这里也不能创建第二个 disposer 去重复清理。
        ensureStatusPolling()
      }, [])

      // 卸载时清掉待触发的悬停定时器，避免 220ms 后对已卸载组件 setState。
      useEffect(() => () => clearTimeout(hoverTimerRef.current), [])

      /** 折叠 rail：量触发器位置，把 fixed 卡片放到图标上方的可读区域并夹在视口内。
       *  ref 未挂载（拿不到 rect）时直接返回，卡片回落到兜底坐标，不抛错。 */
      const measureHoverPos = () => {
        const rect = triggerRef.current?.getBoundingClientRect?.()
        if (!rect) return
        const viewportWidth = window.innerWidth || 0
        let left = Math.max(8, Math.round(rect.left))
        if (viewportWidth > 0 && left + HOVER_PREVIEW_WIDTH > viewportWidth - 8) {
          left = Math.max(8, viewportWidth - HOVER_PREVIEW_WIDTH - 8)
        }
        setHoverPos({
          left,
          bottom: Math.max(8, Math.round((window.innerHeight || 0) - rect.top + 6)),
        })
      }

      // 折叠 / 展开切换会同时改变定位方式与可用宽度：悬停中切换模式时重算 fixed 坐标，
      // 否则会沿用折叠态量到的旧坐标（或 null 兜底）。
      useEffect(() => {
        if (!hovering || !isFolded) return
        measureHoverPos()
      }, [isFolded, hovering])

      const onMouseEnter = () => {
        clearTimeout(hoverTimerRef.current)
        // 折叠态先量位置：220ms 后卡片出现时坐标已就绪，不会先闪一帧兜底坐标。
        if (isFolded) measureHoverPos()
        hoverTimerRef.current = setTimeout(() => setHovering(true), 220)
      }
      const onMouseLeave = () => {
        clearTimeout(hoverTimerRef.current)
        setHovering(false)
      }

      const st = state.status
      const monthlyRemaining = monthlyRemainingOf(st)
      // provider 名称一律从响应 label 取（宿主 providerCatalog 是权威），服务端不可达时才用本地兜底名。
      const providerName = st?.label ?? PROVIDER_LABELS[activeProvider()]
      let color = T.warn
      let label = providerName
      let value = null

      if (state.error) {
        color = T.err
      } else if (st?.mode === 'needs_config') {
        color = T.warn
        value = '未配置'
      } else if (statusReady(st)) {
        if (st.ok) {
          color = monthlyRemaining === null ? T.warn : remainingColor(monthlyRemaining)
          value = monthlyRemaining !== null ? `月剩余 ${monthlyRemaining}%` : '在线'
        } else {
          color = T.err
          value = '异常'
        }
      }

      const title = state.error
        ? `本机状态接口异常：${state.error}`
        : st?.mode === 'needs_config'
          ? `尚未配置 ${providerName} API Key，点击设置`
          : statusReady(st) && !st.ok
            ? `用量拉取异常：${st.error?.message ?? '未知错误'}`
            : monthlyRemaining !== null
              ? `${providerName} · 月剩余 ${monthlyRemaining}% · 点击查看详情`
              : `${providerName}，点击查看详情`

      // rail 模式：真正的 button（键盘可达、可点击），同样打开用量视图
      if (props?.wide === false) {
        const railNode = h(
          'button',
          {
            className: 'oc-btn oc-footer-btn',
            type: 'button',
            title,
            'aria-label': `打开 ${providerName} 用量面板`,
            // 悬停微卡要靠它量坐标：折叠 rail 只有 36px 宽，卡片必须脱离侧栏列定位。
            ref: triggerRef,
            onMouseEnter,
            onMouseLeave,
            style: {
              width: 36,
              height: 36,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 8,
              border: `1px solid ${color === T.err ? T.err : T.border}`,
              background: 'transparent',
              color,
              fontSize: 10,
              fontWeight: 700,
              cursor: 'pointer',
              margin: '2px auto',
              padding: 0,
              fontVariantNumeric: 'tabular-nums',
            },
            onClick: toggleOverlay,
          },
          monthlyRemaining !== null ? `${monthlyRemaining}%` : railTagOf(activeProvider()),
        )

        // 显示前置条件与宽态逐字一致：面板关闭、悬停 220ms、ready + ok 才出现悬浮微卡。
        if (!hovering || state.open || !statusReady(st) || !st.ok) return railNode

        return h(
          'div',
          {
            style: { position: 'relative', width: '100%' },
            onMouseEnter,
            onMouseLeave,
          },
          railNode,
          h(HoverCard, { status: st, folded: true, pos: hoverPos }),
        )
      }

      const segments = [
        { text: label, color: T.label },
        value ? { text: value, color } : null,
      ].filter(Boolean)
      const labelEl = h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', lineHeight: '18px', whiteSpace: 'nowrap', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } },
        segments.flatMap((s, i) =>
          i === 0
            ? [h('span', { key: `s${i}`, style: { color: s.color, fontWeight: 500, flexShrink: 0 } }, s.text)]
            : [
                h('span', { key: `sep${i}`, style: { color: T.secondary, margin: '0 5px', opacity: 0.7, flexShrink: 0 } }, '·'),
                h('span', { key: `s${i}`, style: { color: s.color, fontWeight: 500, fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis' } }, s.text),
              ],
        ),
      )

      const node = h(
        'button',
        {
          className: 'oc-btn oc-footer-btn',
          type: 'button',
          title,
          onMouseEnter,
          onMouseLeave,
          style: {
            ...btnBase,
            display: 'flex',
            width: '100%',
            boxSizing: 'border-box',
            justifyContent: 'flex-start',
            margin: '2px 0',
            minWidth: 0,
            flexShrink: 0,
            borderColor: state.open ? T.brand : T.border,
            background: state.open ? 'var(--dsw-alias-interactive-bg-hover, rgba(59,130,246,.12))' : 'transparent',
          },
          onClick: toggleOverlay,
        },
        h('span', {
          // 呼吸动画只播一次：key 绑定 fetchedAt，新数据到达时换新节点重播一次，而不是无限循环。
          key: color === T.ok ? `live-${st?.fetchedAt ?? 0}` : 'live',
          className: color === T.ok ? 'oc-dot-live' : undefined,
          style: dotStyle(color),
        }),
        labelEl,
      )

      // 悬浮微卡：面板关闭、悬停 220ms、且 ready + ok 时才出现
      if (!hovering || state.open || !statusReady(st) || !st.ok) return node

      return h(
        'div',
        {
          style: { position: 'relative', width: '100%' },
          onMouseEnter,
          onMouseLeave,
        },
        node,
        h(HoverCard, { status: st }),
      )
    }

    // ---------- 220ms 悬浮微卡（只读概览，无假按钮） ----------
    function HoverCard(props) {
      const st = props.status
      const windows = Array.isArray(st?.windows) ? st.windows : []
      // 宽侧栏：卡片贴在触发器上方，宽度随侧栏（absolute）。
      // 折叠 rail：侧栏列 .sidebarCol 有 overflow: hidden，absolute 卡片会被 36px 的列宽挤扁再裁掉，
      // 所以改 fixed + 量测坐标（见 measureHoverPos），ref 缺失时落在视口左下的兜底坐标。
      const pos = props.pos
      const box = props.folded
        ? {
            position: 'fixed',
            left: pos ? pos.left : 8,
            bottom: pos ? pos.bottom : 8,
            width: HOVER_PREVIEW_WIDTH,
            maxWidth: 'calc(100vw - 16px)',
          }
        : {
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 'calc(100% + 6px)',
          }
      return h(
        'div',
        {
          className: 'oc-panel-enter oc-hover-card',
          // 只读微卡是面板的视觉重复，对读屏隐藏，避免同一份数据播报两遍。
          'aria-hidden': true,
          style: {
            ...box,
            pointerEvents: 'none',
            background: T.bg,
            border: `1px solid ${T.border2}`,
            borderRadius: 10,
            boxShadow: '0 8px 24px rgba(0,0,0,.18)',
            padding: '10px 12px 8px',
            fontSize: 11,
            color: T.label,
            // 窗口数量或文案增长时卡片向上撑高；限高后内部滚动，避免顶出视口。
            // 注意：卡片是纯预览、pointerEvents:'none'，滚轮事件到不了它，故 maxHeight 是
            // 兜底而非可交互滚动。当前内容上界固定（3 个窗口约 205px），仅在极端矮视口下才会触发裁剪。
            maxHeight: 'min(320px, 60vh)',
            overflowY: 'auto',
            zIndex: 100,
            fontFamily: 'system-ui, -apple-system, sans-serif',
          },
        },
        [
          h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 } }, [
            h('span', { key: 't', style: { fontWeight: 600, fontSize: 12, color: T.label } }, `${providerNameOf(st)} 用量`),
            h(
              'span',
              {
                key: 'at',
                // 相对时间更易读；绝对时刻保留在 title 里，需要精确对时再悬停查看。
                title: st?.fetchedAt ? `上次同步 ${fmtClock(st.fetchedAt)}` : '尚未同步',
                style: { marginLeft: 'auto', fontSize: 10, color: T.secondary, fontVariantNumeric: 'tabular-nums', flexShrink: 0 },
              },
              st?.fetchedAt ? `上次同步 ${fmtRelative(st.fetchedAt)}` : '尚未同步',
            ),
          ]),
          h(
            'div',
            { key: 'rows', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            windows.length > 0
              ? windows.map((w, i) => h(MiniQuotaRow, { key: w.id ?? i, window: w }))
              : h('div', { key: 'empty', style: { fontSize: 10, color: T.secondary } }, '暂无窗口数据'),
          ),
          h(
            'div',
            { key: 'hint', style: { marginTop: 8, paddingTop: 6, borderTop: `1px dashed ${T.border}`, fontSize: 10, color: T.secondary, textAlign: 'center' } },
            '点击查看详情',
          ),
        ],
      )
    }

    /** 悬浮卡紧凑行：名称 / 剩余 % / ⏱ 重置倒计时 / 细进度条（紧凑视图不展示估算）。 */
    function MiniQuotaRow(props) {
      const w = props.window
      const remaining = w?.remainingPct ?? null
      const color = remainingColor(remaining)
      // 右侧两列必须是**固定宽度**：若按内容自适应，「⏱ 18d15h」比「⏱ 3h26m」宽，
      // 会把该行的进度条挤短，三条进度条的满格基准就各不相同，百分比再准也无法横向比较。
      // 标签列同样固定，短标签最长 2 个字符（5h / 周 / 月）。
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } }, [
        h('span', { key: 'n', style: { width: 28, flexShrink: 0, fontSize: 10, color: T.secondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, w?.shortLabel ?? w?.label ?? '—'),
        h(
          'div',
          { key: 'bar', style: { flex: 1, minWidth: 0, height: 3, borderRadius: 2, background: `color-mix(in srgb, ${color} 28%, transparent)`, overflow: 'hidden' } },
          remaining === null
            ? null
            : h('div', { style: { height: '100%', width: `${clampPct(remaining)}%`, background: color, borderRadius: 2 } }),
        ),
        h('span', { key: 'v', style: { width: 32, flexShrink: 0, textAlign: 'right', fontSize: 10, fontWeight: 600, color, fontVariantNumeric: 'tabular-nums' } }, remaining === null ? '—' : pctText(remaining)),
        // 倒计时用 ⏱ 区分刷新动作的 ↻，避免两个图标同义混淆。
        h('span', { key: 'r', style: { width: 50, flexShrink: 0, textAlign: 'right', fontSize: 10, color: T.secondary, fontVariantNumeric: 'tabular-nums' } }, w?.resetAt ? `⏱ ${timeUntil(w.resetAt)}` : ''),
      ])
    }

    // ---------- provider 分段切换 ----------
    /**
     * 面板头部的 provider 分段控件：两个真按钮（radiogroup 语义），键盘可达。
     * 名称用产品固定名（OpenCode GO / Command Code）；已配置状态取自 GET config 的 providers，
     * 切换 provider 不清掉另一个 provider 的配置状态（两边各自读自己的 apiKey.configured）。
     */
    function ProviderSwitch() {
      const state = useStore()
      const current = state.provider ?? FALLBACK_PROVIDER
      const configs = state.config?.providers ?? null
      // 名称优先取宿主 providerCatalog 下发的 label（GET /config 的 providers），本地表只是兜底。
      const labelOf = (id) => configs?.[id]?.label ?? PROVIDER_LABELS[id]
      return h(
        'div',
        {
          role: 'radiogroup',
          'aria-label': '用量数据源',
          style: { display: 'flex', gap: 4, marginBottom: 12 },
        },
        PROVIDER_IDS.map((id) => {
          const selected = id === current
          const name = labelOf(id)
          const configured = configs?.[id]?.apiKey?.configured ?? null
          return h(
            'button',
            {
              key: id,
              type: 'button',
              role: 'radio',
              'aria-checked': selected ? 'true' : 'false',
              'aria-label': `${name}${configured === true ? '（已配置）' : configured === false ? '（未配置）' : ''}`,
              className: 'oc-btn',
              disabled: state.refreshing && selected,
              onClick: () => selectProvider(id),
              title: configured === false ? `切换到 ${name}（尚未配置密钥）` : `切换到 ${name}`,
              style: {
                ...btnBase,
                flex: 1,
                justifyContent: 'center',
                height: 26,
                fontSize: 11,
                borderColor: selected ? T.brand : T.border,
                // 选中态不只靠颜色：底色 + 字重 + aria-checked 三重信号。
                background: selected ? 'var(--dsw-alias-interactive-bg-hover, rgba(59,130,246,.12))' : 'transparent',
                color: selected ? T.brand : T.secondary,
                fontWeight: selected ? 600 : 400,
              },
            },
            // 未配置的 provider 用小圆点提示，避免用户切过去才发现没密钥。
            configured === false
              ? h('span', { key: 'dot', style: dotStyle(T.warn) })
              : null,
            // 可见文本与 aria-label / title / 面板标题同源（都走宿主下发的 name）：
            // 否则宿主改名后，看得见的名字和读屏读到的名字会不一致。
            name,
          )
        }),
      )
    }

    // ---------- 用量视图 ----------
    function StatusView() {
      const state = useStore()
      const st = state.status
      const provider = state.provider ?? FALLBACK_PROVIDER
      const providerName = providerNameOf(st)

      if (!st) {
        return h('div', null, [
          h(ProviderSwitch, { key: 'switch' }),
          h(
            'div',
            { key: 'loading', style: { fontSize: 12, color: T.secondary } },
            state.error ? `读取状态失败：${state.error}` : `加载 ${providerName} 用量…`,
          ),
        ])
      }

      const windows = Array.isArray(st.windows) ? st.windows : []
      // 部分失败：窗口仍可用（ok）但上游某端点失败（error 非空）。此时不能整体判异常，
      // 只在告警区块单列原因；整面板错误仍由上面的 !st.ok 分支负责。
      const okWithPartialError = statusReady(st) && st.ok === true && st.error != null

      return h('div', null, [
        h(ProviderSwitch, { key: 'switch' }),
        h('div', { key: 'sum', style: { display: 'flex', alignItems: 'center', gap: 6 } }, [
          h('span', { key: 'd', style: dotStyle(st.ok ? T.ok : T.err) }),
          // 窄视口下让标题让位给右侧摘要：摘要 flexShrink:0，标题可省略。
          h('span', { key: 't', style: { fontSize: 12, fontWeight: 600, color: T.label, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 1 } }, st.ok ? '已连接' : '异常'),
        ].filter(Boolean)),
        state.error
          ? h('div', { key: 'ce', style: { fontSize: 11, color: T.err, marginTop: 8 } }, `刷新失败：${state.error}`)
          : null,
        !st.ok
          ? h('div', { key: 'se', style: { fontSize: 12, color: T.err, marginTop: 10 } }, st.error?.message ?? '网关返回异常，稍后重试')
          : null,
        st.ok && windows.length
          ? h('div', { key: 'w', style: { marginTop: 14 } }, windows.map((w, i) => h(QuotaRow, { key: w.id ?? i, window: w, provider })))
          : null,
        st.ok && !windows.length
          ? h('div', { key: 'empty', style: { fontSize: 11, color: T.secondary, marginTop: 10 } }, '暂无用量窗口数据')
          : null,
        // 上游告警区块。顺序固定：先部分失败（error），再 warnings code。
        // 宿主 0.5.0 的 ok 语义已放宽为「至少一个窗口有可用百分比」，
        // 因此存在 ok=true 且 error!=null 的组合（部分端点失败但窗口仍可用）。
        // 这种组合下窗口照常渲染、面板仍判「已连接」，但失败原因必须单列出来，
        // 否则用户只看到几个 WINDOW_UNAVAILABLE code，不知道是哪个上游挂了。
        okWithPartialError
          ? h(
              'div',
              { key: 'partial', style: { fontSize: 10, color: T.warn, marginTop: 10, lineHeight: '15px' } },
              `数据提示：${st.error?.message ?? '部分上游端点不可用，仅展示可用窗口'}`,
            )
          : null,
        Array.isArray(st.warnings) && st.warnings.length
          ? h('div', { key: 'warn', style: { fontSize: 10, color: T.warn, marginTop: okWithPartialError ? 2 : 10, lineHeight: '15px' } }, `数据提示：${st.warnings.join(' · ')}`)
          : null,
      ].filter(Boolean))
    }

    /**
     * 面板窗口行：主百分比只显示剩余额度（进度条填充同源），「已用」降级到 aria-valuetext 与 title。
     * 语义约定：条长 = 剩余额度占比，条色 = 剩余额度档位；不再同一行并列「已用 X% / 剩余 Y%」重复表达。
     */
    function QuotaRow(props) {
      const w = props.window
      const used = w?.usedPct ?? null
      const remaining = w?.remainingPct ?? null
      const color = remainingColor(remaining)
      const band = remainingBand(remaining)
      const statusText = w?.status && w.status !== 'ok' ? w.status : null
      const detail = remaining === null ? '数据不可用' : `已用 ${pctText(used)} · 剩余 ${pctText(remaining)}`
      // 月窗口的 provider 专属说明（Command Code = 套餐月额度 credits）；其它窗口没有。
      const monthlyCaptionText = w?.id === 'monthly' ? monthlyCaption(props.provider, w) : null
      return h('div', { style: { marginBottom: 12 } }, [
        h('div', { key: 'meta', style: { display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 11, marginBottom: 4, fontVariantNumeric: 'tabular-nums' } }, [
          h('span', { key: 'l', style: { color: T.label, fontWeight: 500, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, w?.label ?? '—'),
          h('span', { key: 'r', title: detail, style: { marginLeft: 'auto', color, fontWeight: 600, flexShrink: 0 } }, remaining === null ? '剩余 —' : `剩余 ${pctText(remaining)}`),
          // 低额度除颜色外再给文字标记：色觉障碍与灰度截图里也能看出档位。
          band
            ? h(
                'span',
                { key: 'band', style: { color, flexShrink: 0, fontSize: 10, lineHeight: '14px', padding: '0 4px', borderRadius: 4, border: `1px solid ${color}` } },
                `⚠ ${band}`,
              )
            : null,
          // 倒计时用 ⏱ 区分刷新动作的 ↻，避免两个图标同义混淆。
          w?.resetAt ? h('span', { key: 't', style: { color: T.secondary, flexShrink: 0 } }, `⏱ ${timeUntil(w.resetAt)}`) : null,
        ].filter(Boolean)),
        h(
          'div',
          {
            key: 'track',
            // 进度条语义：aria-valuenow 取剩余额度，与条长、右侧主百分比同源。
            role: 'progressbar',
            'aria-label': `${w?.label ?? '用量窗口'}剩余额度`,
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            ...(remaining === null ? {} : { 'aria-valuenow': Math.round(clampPct(remaining)) }),
            'aria-valuetext': remaining === null ? '数据不可用' : `剩余 ${pctText(remaining)}，已用 ${pctText(used)}${band ? `，${band}` : ''}`,
            title: detail,
            style: {
              height: 6,
              borderRadius: 3,
              background: `color-mix(in srgb, ${color} 14%, transparent)`,
              boxShadow: `inset 0 0 0 1px ${T.border}`,
              overflow: 'hidden',
            },
          },
          remaining === null
            ? null
            : h('div', {
                style: {
                  height: '100%',
                  width: `${clampPct(remaining)}%`,
                  background: color,
                  borderRadius: 3,
                  transition: 'width 0.4s ease',
                },
              }),
        ),
        statusText
          ? h('div', { key: 'st', style: { fontSize: 10, color: T.warn, marginTop: 3 } }, `窗口状态异常：${statusText}`)
          : null,
        // Command Code 的月窗口按 credits 口径补充说明（含套餐名义上限）；OpenCode 只有百分比，不追加。
        monthlyCaptionText
          ? h('div', { key: 'credits', style: { fontSize: 10, color: T.secondary, marginTop: 3 } }, monthlyCaptionText)
          : null,
      ].filter(Boolean))
    }

    // ---------- 连接设置视图 ----------
    /**
     * 单个 provider 的配置视图：新响应带 providers 分组（一次请求拿到两套）；
     * 只有顶层字段的旧响应也能渲染（退化为只显示当前 provider 那一组）。
     */
    function configViewOf(cfg, providerId) {
      const group = cfg?.providers?.[providerId]
      if (group) return group
      if (cfg && readProviderName(cfg.provider) === providerId) return cfg
      return null
    }

    /** 一个 provider 的编辑分组：Base URL + API Key，保存只提交这一组。 */
    function ProviderConfigGroup(props) {
      const view = props.view
      const providerId = props.providerId
      const providerName = view?.label ?? PROVIDER_LABELS[providerId]
      const keyState = view?.apiKey ?? { configured: false, writable: true, hint: null }
      const [baseUrl, setBaseUrl] = useState('')
      const [apiKey, setApiKey] = useState('')
      const [saving, setSaving] = useState(false)
      const [error, setError] = useState(null)
      // 默认地址由宿主 providerCatalog 决定（view.baseUrl），这里只做占位提示，不硬编码成唯一真值。
      const placeholder = view?.baseUrl ?? ''

      useEffect(() => {
        if (view) setBaseUrl(view.baseUrl ?? '')
      }, [view])

      /** PUT 只带本组的 provider：宿主按 provider 落盘，绝不顺手改另一个服务商的配置。 */
      async function put(body) {
        setSaving(true)
        setError(null)
        try {
          const result = await api('/api/opencode-status/config', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider: providerId, ...body }),
          })
          // 保存成功后回到用量视图；status 已是该 provider 的最新状态，直接落库不必再等轮询。
          store.set({ provider: providerId, providerPinned: true, status: result.status, config: result.config, view: 'status', error: null })
          setApiKey('')
          return true
        } catch (e) {
          setError(e?.message ?? '保存失败')
          return false
        } finally {
          setSaving(false)
        }
      }

      function save() {
        return put({ baseUrl, ...(apiKey ? { apiKey } : {}) })
      }

      async function clearKey() {
        if (!window.confirm(`确定清除已保存的 ${providerName} API Key？`)) return
        await put({ baseUrl, clearApiKey: true })
      }

      return h('div', { style: { borderTop: `1px solid ${T.border}`, paddingTop: props.first ? 0 : 12, marginTop: props.first ? 0 : 2, borderTopStyle: props.first ? 'none' : 'solid' } }, [
        h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 } }, [
          h('span', { key: 'n', style: { fontSize: 12, fontWeight: 600, color: T.label } }, providerName),
          props.active
            ? h('span', { key: 'a', style: { fontSize: 10, color: T.brand, border: `1px solid ${T.brand}`, borderRadius: 4, padding: '0 4px', lineHeight: '14px' } }, '当前')
            : null,
          keyState.configured
            ? h('span', { key: 'c', style: { marginLeft: 'auto', fontSize: 10, color: T.ok } }, `已配置 ${keyState.hint ?? ''}`)
            : h('span', { key: 'c', style: { marginLeft: 'auto', fontSize: 10, color: T.warn } }, '未配置'),
        ].filter(Boolean)),
        h('div', { key: 'u', style: { marginBottom: 8 } }, [
          h('label', { style: labelStyle }, 'Base URL'),
          h('input', {
            style: inputStyle,
            value: baseUrl,
            placeholder,
            'aria-label': `${providerName} Base URL`,
            onChange: (e) => setBaseUrl(e.target.value),
          }),
        ]),
        h('div', { key: 'k', style: { marginBottom: 8 } }, [
          h('label', { style: labelStyle }, `API Key *${keyState.configured ? `（已保存 ${keyState.hint}）` : ''}`),
          h('input', {
            style: { ...inputStyle, opacity: keyState.writable ? 1 : 0.6 },
            type: 'password',
            value: apiKey,
            disabled: !keyState.writable,
            placeholder: keyState.configured ? '留空表示不修改' : `粘贴 ${providerName} API Key`,
            'aria-label': `${providerName} API Key`,
            onChange: (e) => setApiKey(e.target.value),
          }),
        ]),
        error ? h('div', { key: 'err', style: { fontSize: 11, color: T.err, marginBottom: 8 } }, error) : null,
        h('div', { key: 'btns', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
          h(
            'button',
            {
              className: 'oc-btn',
              style: { ...btnBase, background: T.brand, borderColor: T.brand, color: '#fff' },
              disabled: saving,
              onClick: save,
              'aria-label': `保存 ${providerName} 连接`,
            },
            saving ? '保存中…' : '保存并连接',
          ),
          keyState.configured && keyState.writable
            ? h('button', { className: 'oc-btn', style: { ...btnBase, color: T.err, marginLeft: 'auto' }, disabled: saving, onClick: clearKey }, '清除')
            : null,
        ].filter(Boolean)),
      ])
    }

    function ConfigCard() {
      const state = useStore()
      const cfg = state.config
      const current = state.provider ?? FALLBACK_PROVIDER

      /** 放弃未保存的编辑并关闭面板：重新打开时表单会从已保存的配置重新渲染。 */
      function cancel() {
        store.set({ open: false, view: 'status' })
      }

      return h('div', null, [
        h(
          'div',
          { key: 'hint', style: { fontSize: 10, color: T.secondary, marginBottom: 10, lineHeight: '15px' } },
          '两个服务商各自保存一份地址与密钥，互不影响；保存后按该服务商重新拉取用量。',
        ),
        ...PROVIDER_IDS.map((id, index) =>
          h(ProviderConfigGroup, {
            key: id,
            providerId: id,
            view: configViewOf(cfg, id),
            active: id === current,
            first: index === 0,
          }),
        ),
        h('div', { key: 'btns', style: { display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' } }, [
          h('button', { className: 'oc-btn', style: btnBase, onClick: cancel }, '取消'),
        ]),
        // 数据口径说明放设置视图：用量视图保持只读结论，正文不再常驻免责声明。
        h(
          'div',
          { key: 'note', style: { fontSize: 10, color: T.secondary, marginTop: 14, lineHeight: '15px' } },
          '上游 /v1/usage 仅提供百分比额度，界面不展示金额余额。',
        ),
        h(
          'div',
          { key: 'note-cc', style: { fontSize: 10, color: T.secondary, marginTop: 4, lineHeight: '15px' } },
          'Command Code 的月窗口按套餐月额度（credits）表述；三个 alpha 端点位于 API 根上，Base URL 填 https://api.commandcode.ai 即可（误填 /provider/v1 或 /alpha 后缀会被忽略）。',
        ),
      ])
    }

    // ---------- 固定底部操作条 ----------
    function OpsBar(props) {
      const state = useStore()
      const st = state.status
      // 相对时间更好读；绝对时刻保留在 title，同步超过 2 分钟再给弱过期提示。
      const lastSync = st?.fetchedAt ? fmtRelative(st.fetchedAt) : null
      const lastSyncTitle = st?.fetchedAt ? `上次同步 ${fmtClock(st.fetchedAt)}` : '尚未同步'
      const lastSyncStale = Boolean(st?.fetchedAt) && Date.now() - st.fetchedAt > STALE_AFTER_MS
      const syncText = lastSync ? `上次同步 ${lastSync}${lastSyncStale ? ' · 可能已过期' : ''}` : '尚未同步'
      const syncSpan = (key, extraStyle) =>
        h(
          'span',
          { key, title: lastSyncTitle, style: { ...extraStyle, fontVariantNumeric: 'tabular-nums' } },
          syncText,
        )

      if (props?.settings) {
        return h('div', { style: barStyle }, [
          // 只有未配置（needs_config）时没有可返回的用量视图；status 尚未加载时也要保留返回入口。
          st?.mode !== 'needs_config'
            ? h(
                'button',
                {
                  className: 'oc-btn',
                  style: btnBase,
                  onClick: () => {
                    store.set({ view: 'status' })
                    refreshStatus()
                  },
                },
                '← 返回用量',
              )
            : null,
          syncSpan('at', { marginLeft: 'auto', fontSize: 10, color: T.secondary }),
        ].filter(Boolean))
      }

      return h(
        'div',
        { style: barStyle },
        [
          h(
            'button',
            {
              key: 'refresh',
              className: 'oc-btn',
              style: btnBase,
              disabled: state.refreshing,
              onClick: manualRefresh,
              title: '绕过 30 秒缓存，强制重新拉取当前剩余额度',
            },
            h('span', { key: 'i', className: state.refreshing ? 'oc-spin' : undefined }, '↻'),
            state.refreshing ? '刷新中…' : '刷新',
          ),
          h('button', { key: 'set', className: 'oc-btn', style: btnBase, onClick: openSettings, title: '配置 Base URL 与 API Key' }, '⚙ 设置'),
          syncSpan('at', { marginLeft: 'auto', fontSize: 10, color: lastSyncStale ? T.warn : T.secondary }),
        ],
      )
    }

    const barStyle = {
      flexShrink: 0,
      borderTop: `1px solid ${T.border}`,
      padding: '10px 16px 12px',
      display: 'flex',
      alignItems: 'center',
      gap: 8,
    }

    /**
     * 首屏 provider 确定的唯一入口（footer 与面板共用）。
     *
     * `sidebar.footer.action` 与 `shell.overlay` 都是 scope:'root'，标准 props 里都有 useSessions
     * （见 docs/research/current-model-provider.md 的 E9/E12）。选择器返回字符串，
     * 列表快照每次变化时 React 只在字符串真的变了才重渲染——天然就是「订阅而非轮询」。
     *
     * 优先级与 resolveInitialProvider 一致：**手选记忆 > 会话投影推断 > Command Code 回退**。
     * 记忆必须在首屏先于投影生效——否则用户手选（并写入 localStorage）后刷新页面会被投影覆盖，
     * 「手选后不再被推断覆盖」的承诺就是空的。
     *
     * 任何一步不可用（宿主没装 ui-session、列表未就绪、形状变化）都不会抛错：
     * 选择器内部 try/catch，读不到时返回 null 并**保留上一次判定**
     * （重连时 manager 会 clear 所有投影，此刻立刻回退会让面板闪一下）。
     */
    function useDetectedProvider(props) {
      const useSessions = typeof props?.useSessions === 'function' ? props.useSessions : null
      // 读不到时是 null（不是回退值）：据此区分「判定为 Command Code」与「暂时读不到」。
      const detected = useSessions ? useSessions(detectProviderOrNull) : null
      useEffect(() => {
        // 首屏（还没定过 provider、也没手动选过）：按「记忆 > 推断 > 回退」定调一次。
        if (store.state.provider === null && !store.state.providerPinned) {
          const decision = decideInitialProvider(detected)
          // 与已装载数据所用的 provider 相同就不必重复探测（apply 时轮询已经拉过一次）。
          const changed = decision.provider !== activeProvider()
          // 记忆存在即视为用户手选：钉住它，此后推断不得覆盖。
          // 推断结果则不钉住——换会话（投影变化）时仍应跟随新模型。
          //
          // 注意这里没有「只推断一次」的状态位：首屏条件由 provider === null && !providerPinned 表达。
          // 列表未就绪时 detectProviderOrNull 返回 null，decideInitialProvider 会落到回退值并置 provider，
          // 因此「连接未就绪」不会被误当成「判定为回退值」而永久锁死——那是 kept-null 分支（下面 detected === null）
          // 负责保留上一次判定，而不是这里。
          store.set({ provider: decision.provider, providerPinned: decision.pinned })
          // 决策结果与已拉取的数据源不同时才补一次，避免首屏发两个重复请求。
          if (changed) refreshStatus()
          return
        }
        if (!useSessions) return
        // 已手选过（含从记忆恢复的）：不再被推断覆盖（直到下一次会话首屏，即插件重载）。
        if (store.state.providerPinned) return
        // 读不到（重连/未就绪/无会话）：保留当前值，不把「暂时不知道」当成「判定为回退值」。
        if (detected === null) return
        if (detected === store.state.provider) return
        store.set({ provider: detected })
        // 推断结果落库后立刻按新 provider 拉数据（换会话时）。
        refreshStatus()
      }, [detected, useSessions])
    }

    // ---------- Overlay 面板（状态视图 / 设置视图） ----------
    function OverlayPanel(props) {
      const state = useStore()
      const panelRef = useRef(null)
      useDetectedProvider(props)
      // 相位机：closed → open → closing（播完退场动画）→ closed。
      // 拆成两个 effect：否则 phase 变化会清掉「170ms 后置 closed」的定时器，面板卡在不可见仍拦截点击的状态。
      const [phase, setPhase] = useState('closed')
      useEffect(() => {
        if (state.open) setPhase('open')
        else setPhase((p) => (p === 'open' ? 'closing' : p))
      }, [state.open])
      useEffect(() => {
        if (phase !== 'closing') return
        const timer = setTimeout(() => setPhase('closed'), 170)
        return () => clearTimeout(timer)
      }, [phase])

      // 点击外部关闭；footer 常驻按钮自身不在面板内，放行它的点击。
      useEffect(() => {
        if (!state.open) return
        const handleClickOutside = (e) => {
          if (panelRef.current && !panelRef.current.contains(e.target)) {
            const isBtn = e.target.closest && e.target.closest('.oc-footer-btn')
            if (!isBtn) store.set({ open: false })
          }
        }
        window.addEventListener('mousedown', handleClickOutside)
        return () => window.removeEventListener('mousedown', handleClickOutside)
      }, [state.open])

      // Esc 关闭：与面板同开同卸载；Tab 焦点保持在面板内，避免键盘用户掉到背后的不可见区域。
      useEffect(() => {
        if (!state.open) return
        const handleKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            closeOverlay()
            return
          }
          if (e.key !== 'Tab' || !panelRef.current || typeof panelRef.current.querySelectorAll !== 'function') return
          const focusables = [...panelRef.current.querySelectorAll(FOCUSABLE)]
          if (!focusables.length) {
            e.preventDefault()
            panelRef.current.focus()
            return
          }
          const first = focusables[0]
          const last = focusables[focusables.length - 1]
          if (e.shiftKey && (e.target === first || e.target === panelRef.current)) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && e.target === last) {
            e.preventDefault()
            first.focus()
          }
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
      }, [state.open])

      // 焦点管理：面板挂载（phase 进入 open）后把焦点移入面板（容器 tabIndex=-1），关闭时归还打开前的触发元素（footer 按钮）。
      // 依赖必须带上 phase：面板 DOM 要等 phase effect 把 phase 推到 'open' 才挂载，只依赖 state.open 时
      // 首次执行 panelRef.current 还是 null，panel.focus() 会静默失效（运行时复现为一次性临时脚本手工验证，未入库；CI 无 jsdom 依赖）。
      useEffect(() => {
        if (!state.open || phase !== 'open') return
        if (typeof document === 'undefined') return
        const previous = document.activeElement
        const panel = panelRef.current
        if (panel && typeof panel.focus === 'function') panel.focus()
        return () => {
          if (!previous || typeof previous.focus !== 'function') return
          // 只把焦点从面板（或已失焦的 body）收回触发按钮：点击外部关闭时不要抢走用户刚点中的控件焦点。
          // cleanup 里不能用打开时捕获的 panel（闭包可能拿到 null），改用当前 ref。
          const current = panelRef.current
          const active = document.activeElement
          if (active && active !== document.body && typeof current?.contains === 'function' && !current.contains(active)) return
          previous.focus()
        }
      }, [state.open, phase])

      if (phase === 'closed') return null

      const st = state.status
      // 未配置时必须直接落在设置视图；其余情况由 store.view 决定。
      const settingsView = state.view === 'settings' || st?.mode === 'needs_config'
      // 面板标题与 aria-label 随 provider 变化：名称取自响应 label（宿主权威），兜底用本地表。
      const providerName = providerNameOf(st)

      return h(
        'div',
        {
          ref: panelRef,
          className: phase === 'closing' ? 'oc-panel-exit' : 'oc-panel-enter',
          // 非模态对话框：允许点击外部关闭，因此不声明 aria-modal（WAI-ARIA 要求 aria-modal=true 时外部内容不可交互）。
          role: 'dialog',
          'aria-label': settingsView ? `${providerName} 连接配置` : `${providerName} 用量`,
          tabIndex: -1,
          style: {
            position: 'fixed',
            left: 12,
            bottom: 52,
            // 窄视口（<384px）不再右侧溢出：宽度随视口收缩，border-box 让 1px 边框不额外撑宽。
            width: 'min(360px, calc(100vw - 24px))',
            maxWidth: 'calc(100vw - 24px)',
            boxSizing: 'border-box',
            maxHeight: 'calc(100vh - 80px)',
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            background: T.bg,
            border: `1px solid ${T.border}`,
            borderRadius: 16,
            boxShadow: 'var(--dsw-shadow-lv3, 0 10px 32px rgba(0,0,0,0.4))',
            zIndex: 60,
            pointerEvents: phase === 'closing' ? 'none' : 'auto',
          },
        },
        [
          // 固定头部：标题 + 关闭
          h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', padding: '14px 16px 10px', borderBottom: `1px solid ${T.border}`, flexShrink: 0 } }, [
            h('span', { key: 't', style: { fontSize: 13, fontWeight: 600, color: T.label } }, settingsView ? `⚙ ${providerName} 连接配置` : `${providerName} 用量`),
            !settingsView && st?.config?.baseUrl
              ? h('span', { key: 'h', style: { fontSize: 10, color: T.secondary, marginLeft: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, hostOf(st.config.baseUrl))
              : null,
            h(
              'button',
              {
                key: 'x',
                className: 'oc-btn',
                style: { ...btnBase, marginLeft: 'auto', border: 'none', padding: '2px 6px' },
                onClick: closeOverlay,
                title: '关闭',
                'aria-label': '关闭面板',
              },
              '✕',
            ),
          ].filter(Boolean)),
          // 滚动内容区
          h('div', { key: 'body', style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 16px' } }, settingsView ? h(ConfigCard) : h(StatusView)),
          // 固定底部操作条：刷新 / 设置 / 上次同步
          h(OpsBar, { key: 'ops', settings: settingsView }),
        ],
      )
    }

    // ---------- 注册 ----------
    function apply(ctx) {
      // 0.4.6 起不再使用采样持久化，清掉旧版本留下的键（仅清理，不含任何用户数据）。
      try {
        if (typeof localStorage !== 'undefined' && localStorage) localStorage.removeItem('dsh-opencode-status.eta-samples')
      } catch {}
      // 轮询与 visibilitychange 监听随插件生命周期释放：不依赖 footer 是否挂载（侧栏收起/布局切换仍持续采样），
      // 但 dispose/HMR 时必须清掉，否则旧 ticker 会和新 ticker 并存、每 30 秒发两次请求。
      ctx.effect(() => ensureStatusPolling())
      ctx.effect(() => {
        const el = document.createElement('style')
        el.id = 'dsh-opencode-status-styles'
        el.textContent = CSS
        document.head.appendChild(el)
        return () => el.remove()
      })
      ctx.effect(() =>
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register({ name: 'sidebar.footer.action', id: 'opencode-status', order: 0 }, (props) => h(FooterEntry, props)),
        ),
      )
      ctx.effect(() =>
        ctx.slots.inject('shell.overlay', () =>
          // 透传槽位标准 props：面板与 footer 一样需要 useSessions 来推断默认 provider。
          ctx.slots.register({ name: 'shell.overlay', id: 'opencode-status-panel', order: 5 }, (props) => h(OverlayPanel, props)),
        ),
      )
    }

    exports.apply = apply
    exports.inject = ['slots']
    // 仅供测试与诊断：纯函数 + 模块内状态，导出以便做真实单元测试（宿主侧不消费）。
    // 含 provider 推断链（serviceOfSessionList / serviceOfModelProvider）与状态机（store/selectProvider），
    // 这些是「默认跟随当前模型」的核心逻辑，必须能直接断言而不是只靠源码字符串匹配。
    exports.__internal = {
      ensureStatusPolling,
      store,
      serviceOfModelProvider,
      serviceOfSessionList,
      detectProviderOrNull,
      resolveInitialProvider,
      decideInitialProvider,
      readProviderName,
      monthlyCaption,
      statusReady,
      railTagOf,
      providerNameOf,
      activeProvider,
      selectProvider,
      // 竞态时序用例需要能直接驱动这两个入口（组件点击路径之外），否则无法构造「在途时切换」。
      refreshStatus,
      manualRefresh,
      PROVIDER_IDS,
      PROVIDER_LABELS,
      FALLBACK_PROVIDER,
      PROVIDER_STORAGE_KEY,
    }
    return module.exports
  },
})
