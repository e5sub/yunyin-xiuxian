/**
 * 增强版开发者工具防护(1.79.24)。
 *
 * 浏览器端任何 JS 防护都挡不住真想调试的人 —— 真正的防线是服务端权威结算与六层反作弊。
 * 这里提高的是「顺手按一下 F12 改内存态 / 看存档明文」的门槛,四层叠加:
 *   1. 拦常用打开快捷键(F12 / Ctrl+Shift+I·J·C / Ctrl+Alt+I / Ctrl+U / Ctrl+S);
 *   2. 拦右键菜单与拖拽到地址栏(防「检查元素」与拖源码查看);
 *   3. 主动探测 DevTools 是否已打开(停靠窗口边框差 + debugger 断点耗时);
 *   4. 命中后经 onDetect 温和提示并节流,不卡死页面、不清档、不刷屏。
 *
 * 纪律:
 *   - 只在生产构建的网页端启用;dev / 原生壳(Electron file: / Capacitor) / ?devtools=1 放行,
 *     不坑开发调试与 QA 自动化;
 *   - 监听一律挂捕获阶段,页面隐藏时停探,dispose 清干净;
 *   - 不 import core / stores,纯 DOM 工具,保持 utils 层无依赖。
 */
export interface AntiDebugOptions {
  /** 命中回调(节流:首次与之后每 30s 最多一次) */
  onDetect?: (reason: string) => void
  /** 是否拦右键菜单,默认 true */
  blockContextMenu?: boolean
  /** 是否启用 debugger 耗时探测,默认 true */
  probeDebugger?: boolean
  /** 探测定时器间隔 ms,默认 4000 */
  probeIntervalMs?: number
  /** 显式启用/覆盖环境判定(仅测试与显式注入用;默认按生产网页条件自动判) */
  enabled?: boolean
}

export interface AntiDebugHandle {
  /** 卸载全部监听与定时器 */
  dispose: () => void
  /** 是否已检出开发者工具 */
  readonly detected: boolean
}

/** 排障放行参数:开发与 QA 可在地址后加 ?devtools=1 临时跳过 */
const DEVTOOLS_BYPASS_PARAM = 'devtools=1'

const NOTICE_GAP_MS = 30_000
/** 停靠式 DevTools 通常 ≥200px 边框差;160 留足误报余量 */
const DOCK_GAP_PX = 160
/** 断点暂停后 Date.now() 差值远超此值;未开调试器时整句 <1ms */
const DEBUGGER_PAUSE_MS = 120

function defaultEnabled(): boolean {
  if (!import.meta.env.PROD) return false
  if (typeof window === 'undefined' || typeof location === 'undefined') return false
  if (location.protocol === 'file:' || location.search.includes(DEVTOOLS_BYPASS_PARAM)) return false
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
  try {
    if (cap?.isNativePlatform?.() === true) return false
  } catch {
    // 无原生壳注入时按普通网页处理
  }
  return true
}

function isEditable(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

/** 打开开发者工具 / 查看源码 / 保存网页的常用组合键 */
function isDevtoolsShortcut(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'target'>): boolean {
  const key = e.key.toLowerCase()
  const ctrl = e.ctrlKey || e.metaKey
  if (key === 'f12') return true
  if (ctrl && e.shiftKey && (key === 'i' || key === 'j' || key === 'c')) return true
  if (ctrl && e.altKey && key === 'i') return true
  // Ctrl+U 在输入框里是下划线,不拦
  if (ctrl && !e.shiftKey && !e.altKey && key === 'u' && !isEditable(e.target)) return true
  if (ctrl && !e.shiftKey && !e.altKey && key === 's') return true
  return false
}

function dockGapDetected(w: Window): boolean {
  const { outerWidth, innerWidth, outerHeight, innerHeight } = w
  if (outerWidth <= 0 || innerWidth <= 0 || outerHeight <= 0 || innerHeight <= 0) return false
  return outerWidth - innerWidth > DOCK_GAP_PX || outerHeight - innerHeight > DOCK_GAP_PX
}

function debuggerPauseDetected(): boolean {
  const t0 = Date.now()
  try {
    // 必须走字符串构造:构建配置 drop:['debugger'] 会删掉源码里字面的 debugger 语句
    new Function('debugger')()
  } catch {
    // CSP 禁 unsafe-eval 时放弃这一路,停靠尺寸探测仍生效
    return false
  }
  return Date.now() - t0 > DEBUGGER_PAUSE_MS
}

export function installAntiDebug(options: AntiDebugOptions = {}): AntiDebugHandle {
  const noop: AntiDebugHandle = { dispose: () => undefined, detected: false }
  if ((options.enabled ?? defaultEnabled()) === false) return noop
  if (typeof window === 'undefined' || typeof document === 'undefined') return noop

  let detected = false
  let lastNoticeAt = 0
  let gapHits = 0

  function notify(reason: string): void {
    detected = true
    const now = Date.now()
    if (now - lastNoticeAt < NOTICE_GAP_MS) return
    lastNoticeAt = now
    try {
      options.onDetect?.(reason)
    } catch {
      // 提示自身失败不该影响玩法
    }
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (isDevtoolsShortcut(e)) {
      e.preventDefault()
      e.stopPropagation()
      notify('shortcut')
    }
  }

  function onContextMenu(e: MouseEvent): void {
    e.preventDefault()
    e.stopPropagation()
    notify('contextmenu')
  }

  function onDragStart(e: DragEvent): void {
    e.preventDefault()
    e.stopPropagation()
    notify('dragstart')
  }

  function probe(): void {
    if (document.visibilityState === 'hidden') return
    if (dockGapDetected(window)) {
      gapHits += 1
      // 单次尺寸抖动(全屏切换/浏览器ui)不算,连续两拍超阈值才判停靠式 DevTools
      if (gapHits >= 2) notify('dock')
    } else {
      gapHits = 0
    }
    if (options.probeDebugger !== false && debuggerPauseDetected()) notify('debugger')
  }

  window.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('dragstart', onDragStart, true)
  if (options.blockContextMenu !== false) document.addEventListener('contextmenu', onContextMenu, true)
  const timer = setInterval(probe, options.probeIntervalMs ?? 4000)

  return {
    dispose() {
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('dragstart', onDragStart, true)
      document.removeEventListener('contextmenu', onContextMenu, true)
      clearInterval(timer)
    },
    get detected() {
      return detected
    }
  }
}
