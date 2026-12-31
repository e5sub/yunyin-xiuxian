/**
 * 增强版禁 F12 调试 —— 判据(src/utils/antiDebug)。
 *
 * 假 DOM 直接派发捕获阶段监听,验四件事:
 *   · 常用打开快捷键全拦,放行普通按键与输入框内 Ctrl+U;
 *   · 右键菜单与拖拽拦截可配;
 *   · 停靠窗口尺寸差须连续两拍才报,debugger 断点耗时能报;
 *   · dispose 清干净监听与定时器,提示按 30s 节流。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { installAntiDebug } from './antiDebug'

const SRC = readFileSync(resolve(__dirname, './antiDebug.ts'), 'utf-8')

type Fn = (e: Record<string, unknown>) => void

function installFakeDom(dims: { outerWidth?: number; innerWidth?: number; outerHeight?: number; innerHeight?: number; search?: string } = {}) {
  const listeners = new Map<string, Set<Fn>>()
  const record = (target: string) => ({
    addEventListener: (type: string, fn: Fn) => {
      const key = `${target}:${type}`
      const set = listeners.get(key) ?? new Set<Fn>()
      set.add(fn)
      listeners.set(key, set)
    },
    removeEventListener: (type: string, fn: Fn) => {
      listeners.get(`${target}:${type}`)?.delete(fn)
    }
  })
  vi.stubGlobal('window', {
    ...record('window'),
    outerWidth: dims.outerWidth ?? 1200,
    innerWidth: dims.innerWidth ?? 1200,
    outerHeight: dims.outerHeight ?? 800,
    innerHeight: dims.innerHeight ?? 800
  })
  vi.stubGlobal('document', { ...record('document'), visibilityState: 'visible' })
  vi.stubGlobal('location', { protocol: 'https:', search: dims.search ?? '' })
  vi.stubGlobal('HTMLElement', class HTMLElement {})

  function fire(target: 'window' | 'document', type: string, event: Record<string, unknown> = {}) {
    let prevented = false
    let stopped = false
    const e = {
      ...event,
      preventDefault: () => { prevented = true },
      stopPropagation: () => { stopped = true }
    }
    for (const fn of listeners.get(`${target}:${type}`) ?? []) fn(e)
    return { prevented, stopped }
  }
  return { fire, listeners }
}

function keyEvent(key: string, extra: Record<string, unknown> = {}) {
  return { key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, target: null, ...extra }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('禁 F12 调试 · 快捷键', () => {
  it('生产环境默认开,dev 环境默认不开', () => {
    const dom = installFakeDom()
    const onDetect = vi.fn()
    const dev = installAntiDebug({ onDetect })
    expect(dom.listeners.get('window:keydown')?.size ?? 0, '非 PROD 不该挂监听').toBe(0)
    dev.dispose()

    const prod = installAntiDebug({ enabled: true, onDetect })
    expect(dom.listeners.get('window:keydown')?.size ?? 0).toBe(1)
    prod.dispose()
  })

  it('F12 与常用开发者工具组合键全部拦下,普通按键放行', () => {
    const dom = installFakeDom()
    const onDetect = vi.fn()
    const handle = installAntiDebug({ enabled: true, onDetect })
    const shortcuts = [
      keyEvent('F12'),
      keyEvent('i', { ctrlKey: true, shiftKey: true }),
      keyEvent('j', { ctrlKey: true, shiftKey: true }),
      keyEvent('c', { ctrlKey: true, shiftKey: true }),
      keyEvent('I', { metaKey: true, altKey: true }),
      keyEvent('u', { ctrlKey: true }),
      keyEvent('s', { metaKey: true })
    ]
    for (const ev of shortcuts) {
      const r = dom.fire('window', 'keydown', ev)
      expect(r.prevented, `${String(ev.key)} 组合键应被拦`).toBe(true)
      expect(r.stopped).toBe(true)
    }
    expect(onDetect).toHaveBeenCalledTimes(1)
    expect(handle.detected).toBe(true)

    const plain = dom.fire('window', 'keydown', keyEvent('a'))
    expect(plain.prevented).toBe(false)
    handle.dispose()
  })

  it('输入框内 Ctrl+U(下划线)不拦', () => {
    const dom = installFakeDom()
    const handle = installAntiDebug({ enabled: true })
    // 造一个真 HTMLElement 实例走 isEditable 分支
    const input = new (globalThis.HTMLElement as unknown as new () => object)()
    Object.defineProperty(input, 'tagName', { value: 'INPUT' })
    expect(dom.fire('window', 'keydown', keyEvent('u', { ctrlKey: true, target: input })).prevented).toBe(false)
    handle.dispose()
  })
})

describe('禁 F12 调试 · 菜单与探测', () => {
  it('右键与拖拽默认拦,blockContextMenu=false 时放行右键', () => {
    const dom = installFakeDom()
    const handle = installAntiDebug({ enabled: true })
    expect(dom.fire('document', 'contextmenu').prevented).toBe(true)
    expect(dom.fire('document', 'dragstart').prevented).toBe(true)
    handle.dispose()

    const loose = installAntiDebug({ enabled: true, blockContextMenu: false })
    expect(dom.fire('document', 'contextmenu').prevented).toBe(false)
    loose.dispose()
  })

  it('停靠尺寸差连着两拍才判检出,单次抖动不报', () => {
    vi.useFakeTimers()
    installFakeDom({ outerWidth: 1400, innerWidth: 1200 })
    const reasons: string[] = []
    const handle = installAntiDebug({ enabled: true, probeIntervalMs: 1000, onDetect: r => reasons.push(r), probeDebugger: false })
    vi.advanceTimersByTime(1000)
    expect(reasons, '单次尺寸抖动不报').toEqual([])
    vi.advanceTimersByTime(1000)
    expect(reasons).toEqual(['dock'])
    handle.dispose()
  })

  it('debugger 断点耗时超阈值能报出,且源码用字符串构造躲过 esbuild drop', () => {
    vi.useFakeTimers()
    installFakeDom()
    const reasons: string[] = []
    const handle = installAntiDebug({ enabled: true, probeIntervalMs: 1000, onDetect: r => reasons.push(r) })
    vi.stubGlobal('Function', function () {
      vi.advanceTimersByTime(200)
      return () => undefined
    })
    vi.advanceTimersByTime(1000)
    expect(reasons).toContain('debugger')
    expect(SRC, '字面 debugger 会被 vite 的 drop 删掉,必须走 new Function 字符串').toContain("new Function('debugger')()")
    handle.dispose()
  })

  it('dispose 后不再响应事件、定时器归零;提示按窗口节流', () => {
    vi.useFakeTimers()
    const dom = installFakeDom()
    const onDetect = vi.fn()
    const handle = installAntiDebug({ enabled: true, probeIntervalMs: 1000, onDetect })
    dom.fire('window', 'keydown', keyEvent('F12'))
    dom.fire('window', 'keydown', keyEvent('F12'))
    expect(onDetect).toHaveBeenCalledTimes(1)
    const before = dom.listeners.get('window:keydown')?.size ?? 0
    handle.dispose()
    expect(dom.listeners.get('window:keydown')?.size ?? 0).toBe(before - 1)
    expect(dom.fire('window', 'keydown', keyEvent('F12')).prevented).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})
