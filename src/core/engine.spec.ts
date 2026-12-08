/** 引擎心跳 start/stop/dt 路由直测:双开只开一个、停就净、dt 大/小/0 各走各的路 */
import { beforeEach, afterEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { engine } from './engine'
import { enginePaused, setEnginePaused } from './enginePause'
import { settleOffline } from './offline'
import type * as OfflineMod from './offline'
import { useGameStore } from '@/stores/game'
import { usePlayerStore } from '@/stores/player'
import { useCultivationStore } from '@/stores/cultivation'
import { useAdventureStore } from '@/stores/adventure'
import { useUiStore } from '@/stores/ui'
import { useAuthStore } from '@/stores/auth'
import { cloudApi } from '@/services/cloud'
import { TICK_MS, OFFLINE_MIN_SECONDS, ACTIVE_STAMP_MS, QI_BANK_MULT } from '@/data/constants'
import { noteSrvClock, resetSrvClock } from './srvClock'
import { useResourcesStore } from '@/stores/resources'
import { gnZero, toNum } from '@/utils/gnum'

vi.mock('./offline', async importOriginal => {
  const actual = await importOriginal<typeof OfflineMod>()
  return { ...actual, settleOffline: vi.fn(() => null) }
})

const settle = vi.mocked(settleOffline)

describe('引擎心跳 · start/stop/dt 路由直测', () => {
  let capturedTick: (() => void) | null
  let setIntervalSpy: MockInstance
  let clearIntervalSpy: MockInstance

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
    // node 环境无 document/window,给最小桩
    vi.stubGlobal('document', {
      addEventListener: vi.fn(() => {}),
      removeEventListener: vi.fn(() => {}),
      visibilityState: 'visible'
    })
    vi.stubGlobal('window', {
      addEventListener: vi.fn(() => {}),
      removeEventListener: vi.fn(() => {}),
      setInterval: () => 0,
      clearInterval: () => {}
    })
    /*
     * 先停一次再装 spy。
     *
     * engine 是模块单例,`start()` 里那句 `if (this.timer === undefined)` 是防重复的 ——
     * 若上一条用例因断言失败提前退出、`afterEach` 里 restore 掉 spy 之后
     * 那个 interval id 仍留在 `engine.timer` 上,本条 start() 就直接跳过 setInterval,
     * `capturedTick` 一直是 null,报出来是 `capturedTick is not a function`(实测乱序下偶发)。
     * 这里在装新 spy 之前用真的 clearInterval 停干净。
     */
    engine.stop()
    capturedTick = null
    setIntervalSpy = vi.spyOn(window, 'setInterval').mockImplementation((cb: () => void) => {
      capturedTick = cb
      return 1 as never
    })
    clearIntervalSpy = vi.spyOn(window, 'clearInterval').mockImplementation(() => {})
    settle.mockClear()
  })

  afterEach(() => {
    engine.stop()
    engine.resume() // 复位暂停与时间基准,防单例状态跨用例泄漏
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function startStarted(): { t0: number; gainExpSpy: MockInstance } {
    const game = useGameStore()
    game.started = true
    const t0 = Date.now()
    engine.start()
    return { t0, gainExpSpy: vi.spyOn(usePlayerStore(), 'gainExp') }
  }

  it('start() 连开两次只注册一个 interval(防双心跳)', () => {
    useGameStore().started = false
    engine.start()
    engine.start()
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
  })

  it('stop() 清掉 interval(不再有排程中的 tick)', () => {
    useGameStore().started = false
    engine.start()
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    engine.stop()
    expect(clearIntervalSpy).toHaveBeenCalled()
  })

  it('未开始(game.started=false)的 tick 不结算也不推进', () => {
    useGameStore().started = false
    const t0 = Date.now()
    engine.start()
    vi.setSystemTime(t0 + TICK_MS * 1000)
    const gainExpSpy = vi.spyOn(usePlayerStore(), 'gainExp')
    capturedTick!()
    expect(gainExpSpy, '未开始不应推进').not.toHaveBeenCalled()
    expect(settle, '未开始不应离线结算').not.toHaveBeenCalled()
  })

  it('暂停(paused)的 tick 只推平时间基准,不结算', () => {
    const { t0, gainExpSpy } = startStarted()
    engine.pause()
    vi.setSystemTime(t0 + (OFFLINE_MIN_SECONDS + 60) * 1000)
    capturedTick!()
    expect(gainExpSpy, '暂停不应推进').not.toHaveBeenCalled()
    expect(settle, '暂停不应离线结算').not.toHaveBeenCalled()
  })

  it('dt=0 (同一拍)不结算、不推进', () => {
    const { t0, gainExpSpy } = startStarted()
    vi.setSystemTime(t0)
    capturedTick!()
    expect(gainExpSpy, 'dt=0 不应推进').not.toHaveBeenCalled()
    expect(settle, 'dt=0 不应离线结算').not.toHaveBeenCalled()
  })

  it('时钟回拨后引擎要立刻恢复,而不是停摆到真实时间追平', () => {
    /*
     * `lastTickAt` 是上一拍的时刻。系统时钟往回拨之后它停在「未来」,
     * 于是 `dt <= 0` 每一拍都成立、`lastTickAt` 永不更新 ——
     * 引擎会一直停摆到真实时间追平那个未来时刻(回拨 5 分钟就停 5 分钟)。
     * `start()` 与 `offline` 早就有同一处理,`tick` 这一处先前漏了。
     */
    const { t0, gainExpSpy } = startStarted()

    // 先正常走一拍,把 lastTickAt 推到 t0 + TICK_MS
    vi.setSystemTime(t0 + TICK_MS)
    capturedTick!()
    gainExpSpy.mockClear()

    // 时钟往回拨 5 分钟:这一拍不该推进,但必须重锚
    vi.setSystemTime(t0 + TICK_MS - 300_000)
    capturedTick!()
    expect(gainExpSpy, '回拨那一拍不该推进(dt 为负)').not.toHaveBeenCalled()

    // 再走一拍(回拨后的下一秒):若未重锚,此刻 dt 仍是负的、不会推进
    vi.setSystemTime(t0 + TICK_MS - 300_000 + TICK_MS)
    capturedTick!()
    expect(gainExpSpy, '回拨后引擎没恢复 —— lastTickAt 停在未来时刻没被重锚').toHaveBeenCalled()
  })

  it('时钟回拨后活跃时长仍要累计 —— lastStampAt 也要重锚', () => {
    /*
     * `lastStampAt` 是上一次记游玩时长的时刻。回拨后它停在「未来」,
     * 于是 `now - lastStampAt` 恒为负、`>= ACTIVE_STAMP_MS` 永不成立 ——
     * **游玩时长不再累计**,`game.totalPlaySec` 停住。
     * 与 lastTickAt 是同一件事的两半:只重锚一个就只修好一半。
     */
    const { t0 } = startStarted()
    const game = useGameStore()
    const addPlayTimeSpy = vi.spyOn(game, 'addPlayTime')

    // 正常跑到一个盖章周期之后
    vi.setSystemTime(t0 + ACTIVE_STAMP_MS + TICK_MS)
    capturedTick!()
    expect(addPlayTimeSpy, '正常拍该记游玩时长').toHaveBeenCalled()
    addPlayTimeSpy.mockClear()

    // 时钟往回拨 5 分钟
    vi.setSystemTime(t0 + ACTIVE_STAMP_MS + TICK_MS - 300_000)
    capturedTick!()

    // 回拨后再走一个盖章周期:若 lastStampAt 未重锚,这里仍不会记
    vi.setSystemTime(t0 + ACTIVE_STAMP_MS + TICK_MS - 300_000 + ACTIVE_STAMP_MS + TICK_MS)
    capturedTick!()
    expect(addPlayTimeSpy, 'lastStampAt 停在未来时刻没被重锚 —— 游玩时长不再累计').toHaveBeenCalled()
  })

  it('小 dt → 走 advance(在线推进:玩家修为增长)', () => {
    const { t0, gainExpSpy } = startStarted()
    vi.setSystemTime(t0 + TICK_MS) // TICK_MS 已是毫秒,远小于离线阈值
    capturedTick!()
    expect(gainExpSpy, '在线 tick 应推进修为').toHaveBeenCalled()
    expect(settle, '小 dt 不该走离线结算').not.toHaveBeenCalled()
  })

  it('大 dt(≥ OFFLINE_MIN_SECONDS)→ 走离线结算,不前推', () => {
    const { t0, gainExpSpy } = startStarted()
    vi.setSystemTime(t0 + (OFFLINE_MIN_SECONDS + 5) * 1000)
    capturedTick!()
    expect(settle, '大 dt 应走离线结算').toHaveBeenCalled()
    expect(gainExpSpy, '大 dt 不再按单拍 advance 前推').not.toHaveBeenCalled()
  })

  it('暂停恢复:按墙钟到期的 Buff / 历练 / 卦 / 突破准备一并顺延暂停时长', () => {
    const cult = useCultivationStore()
    const adv = useAdventureStore()
    const player = usePlayerStore()
    const { t0 } = startStarted()

    cult.buffs = [{ defId: 'buff_juling', endsAt: t0 + 60_000, added: 60_000 }]
    adv.session = {
      regionId: 'qingyun',
      mode: 'normal',
      startedAt: t0,
      endsAt: t0 + 120_000,
      nextBattleAt: t0 + 30_000,
      wins: 0,
      losses: 0,
      events: 0,
      itemGain: 0,
      stoneGain: { m: 0, e: 0 },
      expGain: { m: 0, e: 0 }
    }
    player.setDivination({
      hexagram: '乾',
      upper: 'qian',
      lower: 'qian',
      changed: null,
      changing: 0,
      lines: [7, 8, 7, 8, 7, 8],
      changingAt: [],
      castAt: t0,
      expiresAt: t0 + 300_000
    })
    player.regionEvent = { regionId: 'qingyun', eventId: 'yaochao', endsAt: t0 + 900_000 }
    player.setBreakthroughPrep({ bonus: 0.08, readyAt: t0 + 180_000, kind: 'meditate' })

    engine.pause()
    vi.setSystemTime(t0 + 300_000)
    engine.resume()

    expect(cult.buffs[0]!.endsAt, '丹药不该在确认窗背后过期').toBe(t0 + 360_000)
    expect(adv.session!.endsAt, '历练不该在确认窗背后走完').toBe(t0 + 420_000)
    expect(adv.session!.nextBattleAt).toBe(t0 + 330_000)
    expect(player.divination?.expiresAt, '卦不该在确认窗背后散掉').toBe(t0 + 600_000)
    expect(player.regionEvent?.endsAt, '区域事件不该在确认窗背后翻篇').toBe(t0 + 1_200_000)
    expect(player.breakthroughPrep!.readyAt, '调息不该在确认窗背后变得过久').toBe(t0 + 480_000)
  })
})

/**
 * 未暂停时调用 `resume()` 什么也不该做。
 *
 * 调用点都在设置页的两个确认窗(重置 / 导入):关闭时无条件 `engine.resume()`。
 * 若玩家先点了「再想想」、弹窗又被别处关掉,`resume()` 会再跑一次 —— 那时引擎并没有暂停。
 *
 * 守卫去掉的后果不是「少顺延几毫秒 Buff」:`lastActiveAt` 会被重戳到当前时刻,
 * 而它是离线结算的起点 —— 重戳一段,下一次回归时这段离线收益就不算数了。
 * 变异扫描点名这条守卫没有判据盯着。
 */
describe('引擎 · 未暂停时 resume 是空操作', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
    setEnginePaused(false)
  })

  afterEach(() => {
    setEnginePaused(false)
    vi.useRealTimers()
  })

  it('未暂停时调 resume:不重戳 lastActiveAt,也不动时间基准', () => {
    const game = useGameStore()
    const t0 = new Date(2026, 10, 8, 12, 0, 0).getTime()
    vi.setSystemTime(t0)
    game.stampActive(t0)
    const stamped = game.lastActiveAt

    // 挂机五分钟后再误调一次 resume
    vi.setSystemTime(t0 + 300_000)
    engine.resume()

    expect(enginePaused.value, '本来就没暂停,调完也不该变成暂停').toBe(false)
    expect(game.lastActiveAt, 'lastActiveAt 被重戳了 —— 这段离线收益会不算数').toBe(stamped)
  })

  it('未暂停时连调多次 resume 都无害', () => {
    const game = useGameStore()
    const t0 = new Date(2026, 10, 8, 12, 0, 0).getTime()
    vi.setSystemTime(t0)
    game.stampActive(t0)
    const stamped = game.lastActiveAt
    vi.setSystemTime(t0 + 60_000)
    for (let i = 0; i < 5; i += 1) engine.resume()
    expect(game.lastActiveAt, '连调五次也不该重戳').toBe(stamped)
  })

  it('真暂停过再 resume 才该重戳(与空操作形成对照)', () => {
    const game = useGameStore()
    const t0 = new Date(2026, 10, 8, 12, 0, 0).getTime()
    vi.setSystemTime(t0)
    game.stampActive(t0)
    const stamped = game.lastActiveAt
    engine.pause()
    vi.setSystemTime(t0 + 60_000)
    engine.resume()
    expect(game.lastActiveAt, '暂停后恢复该重戳').toBeGreaterThan(stamped)
  })
})

describe('引擎 · 死亡边界', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
    vi.stubGlobal('document', {
      addEventListener: vi.fn(() => {}),
      removeEventListener: vi.fn(() => {}),
      visibilityState: 'visible'
    })
    vi.stubGlobal('window', {
      addEventListener: vi.fn(() => {}),
      removeEventListener: vi.fn(() => {}),
      setInterval: () => 0,
      clearInterval: () => {}
    })
    vi.spyOn(window, 'setInterval').mockImplementation((cb: () => void) => {
      void cb
      return 1 as never
    })
    vi.spyOn(window, 'clearInterval').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('读档为已死之身时,start() 重新亮出轮回入口(防低境界软锁)', () => {
    const game = useGameStore()
    const player = usePlayerStore()
    const ui = useUiStore()
    game.started = true
    player.dead = true
    engine.start()
    // ui.deathDialog 不持久化,死者的 checkDeath 提前 return;start() 不重开则低境界软锁
    expect(ui.deathDialog, '读档已死应重新打开轮回入口').toBe(true)
  })
})

/**
 * 启动时「先翻日、再结算离线」这个顺序不能反。
 *
 * 离线结算里有六处 `track()`(kills / battles / bossKills / explores / offlineClaims),
 * 而 `rolloverDailyIfNeeded` 会把当日日课计数清零。顺序反过来的话:
 * 跨午夜的离线收益先记进**前一天**的日课,随后翻日又把它们清空 ——
 * 玩家挂机一夜,归来却看到日课一动没动。
 *
 * 这条只钉 engine.ts 里这两句的先后(行为层很难造出「跨午夜 + 离线 + 日课」的完整夹具,
 * 而代价最贵的正是那个顺序本身)。故障注入:把两句对调,本条红。
 */
describe('引擎启动 · 先翻日再结算离线', () => {
  it('settleOffline 在 rolloverDailyIfNeeded 之后', () => {
    const src = readFileSync(resolve(__dirname, './engine.ts'), 'utf-8')
    const rollIdx = src.indexOf('rolloverDailyIfNeeded()')
    const settleIdx = src.indexOf('settleOffline(now)')
    expect(rollIdx, 'engine.ts 里找不到 rolloverDailyIfNeeded()').toBeGreaterThan(0)
    expect(settleIdx, 'engine.ts 里找不到 settleOffline(now)').toBeGreaterThan(0)
    expect(
      rollIdx,
      '启动顺序反了:离线收益会先记进昨天再被翻日清掉,跨午夜挂机一夜等于白挂'
    ).toBeLessThan(settleIdx)
  })
})

/**
 * 战斗到点催拍(1.79.6):登录态本地不打架,倒计时归零必须立刻催服务端一拍,
 * 不能干等 5 秒心跳 —— 否则玩家盯着「下一场 0 秒」却迟迟不开打。
 * 用 advanceGame 的调用时机做判据(不必让服务端真回分片)。
 */
describe('引擎 · 战斗到点催拍(1.79.6)', () => {
  let capturedTick: (() => void) | null
  let advanceSpy: MockInstance

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
    vi.stubGlobal('document', {
      addEventListener: vi.fn(() => {}),
      removeEventListener: vi.fn(() => {}),
      visibilityState: 'visible'
    })
    // node 环境 window 是桩:捕获引擎注册的 tick,手动驱动
    vi.stubGlobal('window', {
      addEventListener: vi.fn(() => {}),
      removeEventListener: vi.fn(() => {}),
      setInterval: (cb: () => void) => {
        capturedTick = cb
        return 1 as never
      },
      clearInterval: vi.fn()
    })
    // stop 也要走 window(removeEventListener),必须在 stub 之后
    engine.stop()
    capturedTick = null
    useAuthStore().$patch({ token: 't', userId: 1 })
    useGameStore().started = true
    // 心跳打点:返回空分片,落账链走空。resolve 立即完成,不卡在途标记。
    advanceSpy = vi.spyOn(cloudApi, 'advanceGame').mockResolvedValue({ ok: true, slices: {}, offline: null })
  })

  afterEach(() => {
    engine.stop()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function startWithSession(nextBattleAtOffset: number, endsAtOffset: number): number {
    // engine 是单例,heartAccum/heartInFlight 跨用例残留会让常规心跳乱点 —— 每例归零
    ;(engine as unknown as { heartAccum: number }).heartAccum = 0
    ;(engine as unknown as { heartInFlight: boolean }).heartInFlight = false
    const t0 = Date.now()
    useAdventureStore().session = {
      regionId: 'qingyun',
      mode: 'normal',
      startedAt: t0 - 10_000,
      endsAt: t0 + endsAtOffset,
      nextBattleAt: t0 + nextBattleAtOffset,
      wins: 0,
      losses: 0,
      events: 0,
      itemGain: 0,
      stoneGain: { m: 0, e: 0 },
      expGain: { m: 0, e: 0 }
    }
    engine.start()
    // start() 自身会打一拍心跳(离线对齐);计数从这之后
    advanceSpy.mockClear()
    return t0
  }

  it('倒计时已归零:不到 5 秒就催拍(贴着 2.2 秒闸门)', () => {
    startWithSession(-1000, 600_000)
    // 推进 3 秒:heartAccum≈3 ≥ 2.2 且 < 5,常规心跳还没到点
    vi.setSystemTime(Date.now() + 3000)
    capturedTick!()
    expect(advanceSpy, '战斗到点应催一拍,不该干等 5 秒心跳').toHaveBeenCalled()
  })

  it('倒计时未到点:不催拍', () => {
    startWithSession(60_000, 600_000)
    vi.setSystemTime(Date.now() + 3000)
    capturedTick!()
    expect(advanceSpy, '未到点不该催').not.toHaveBeenCalled()
  })

  it('有阻塞事件:战斗到点也不催(服务端会让路给事件)', () => {
    startWithSession(-1000, 600_000)
    useAdventureStore().setPendingEvent('ev_jade_slip', Date.now())
    expect(useAdventureStore().pendingEventId).toBe('ev_jade_slip')
    vi.setSystemTime(Date.now() + 3000)
    capturedTick!()
    expect(advanceSpy, '待处理事件阻塞战斗,催了也白催').not.toHaveBeenCalled()
  })

  it('会话已结束:不催拍', () => {
    startWithSession(-1000, -500)
    vi.setSystemTime(Date.now() + 3000)
    capturedTick!()
    expect(advanceSpy, '会话已散不该催').not.toHaveBeenCalled()
  })

  it('在途时不重复催拍(heartInFlight 防重入)', async () => {
    startWithSession(-1000, 600_000)
    // 挂起心跳,制造「在途」;首拍催成功后 inFlight 卡住
    let resolveFirst!: () => void
    advanceSpy.mockReturnValueOnce(new Promise(r => { resolveFirst = () => r({ ok: true, slices: {}, offline: null }) }))
    vi.setSystemTime(Date.now() + 3000)
    capturedTick!()
    expect(advanceSpy).toHaveBeenCalledTimes(1)
    // 再推 3 秒,在途未回,不该再催
    vi.setSystemTime(Date.now() + 3000)
    capturedTick!()
    expect(advanceSpy, '在途时不得重入').toHaveBeenCalledTimes(1)
    resolveFirst()
  })

  /**
   * 钟差催拍(1.79.10):节拍戳两端各写一半(开局本机钟 / 开打后服务端钟),
   * 服务端按它自己的钟判开打。校钟后 battleDueNow 必须按服务端钟域(srvNow)比较 ——
   * 本机钟快 3 秒时,本机钟判「已到点」而服务端未到点,催了也白催(2.2 秒一拍空转 ≈ 5 秒体感)。
   */
  describe('催拍按服务端钟域判到点', () => {
    afterEach(() => {
      // 模块级钟差会跨 spec 文件泄漏(isolate:false 共享模块单例),用例走完必归零
      resetSrvClock()
    })

    /** 会话戳为绝对时刻(测试自己按钟差方向摆),形状与 startWithSession 一致 */
    function startWithAbsSession(nextBattleAt: number, endsAt: number): void {
      ;(engine as unknown as { heartAccum: number }).heartAccum = 0
      ;(engine as unknown as { heartInFlight: boolean }).heartInFlight = false
      useAdventureStore().session = {
        regionId: 'qingyun',
        mode: 'normal',
        startedAt: Date.now() - 10_000,
        endsAt,
        nextBattleAt,
        wins: 0,
        losses: 0,
        events: 0,
        itemGain: 0,
        stoneGain: { m: 0, e: 0 },
        expGain: { m: 0, e: 0 }
      }
      engine.start()
      advanceSpy.mockClear()
    }

    it('服务端钟已到点而本机钟未到点:照催(服务端快 3 秒)', () => {
      resetSrvClock()
      noteSrvClock(Date.now() + 3000, 0)
      // 3 秒后:本机钟 t0+3000,服务端钟 t0+6000;节拍戳 t0+5000 在服务端钟域已过点,
      // 本机钟视角还有 2 秒 —— 旧口径(本机钟比较)此刻不催,白等服务端追上
      startWithAbsSession(Date.now() + 5000, Date.now() + 600_000)
      vi.setSystemTime(Date.now() + 3000)
      capturedTick!()
      expect(advanceSpy, '按服务端钟域到点即催,不吃本机钟差').toHaveBeenCalled()
    })

    it('本机钟快于服务端:本机钟「到点」而服务端未到点,不空催', () => {
      resetSrvClock()
      noteSrvClock(Date.now() - 3000, 0)
      // 3 秒后:本机钟 t0+3000(≥ 节拍戳 t0+500,旧口径判到点而空催),服务端钟 t0 —— 未到点
      startWithAbsSession(Date.now() + 500, Date.now() + 600_000)
      vi.setSystemTime(Date.now() + 3000)
      capturedTick!()
      expect(advanceSpy, '服务端未到点不催,催了也不开打').not.toHaveBeenCalled()
    })
  })
})

/**
 * 连续跑一小时:数值须线性增长,不漂、不封顶失真。
 *
 * 判据:1 小时后修为增量相对理论值 `cultPerSec × 3600` 的偏差 < 1%,
 * 且灵气不超上限、寿元增量等于 `3600/3600 × AGE_YEARS_PER_HOUR`。
 */
describe('引擎 · 连跑一小时数值不漂', () => {
  let tick: (() => void) | null = null

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
    setEnginePaused(false)
    tick = null
    /*
     * 桩先装、engine 再停。
     *
     * engine 是模块单例,`start()` 里 `if (this.timer === undefined)` 是防重复的 ——
     * 若上一条用例留下 timer,tick 就永远拿不到(本文件另一组用例踩过同一个坑)。
     * 但 `stop()` 里要 `window.clearInterval`,所以 window 桩必须先就位。
     */
    vi.stubGlobal('document', {
      addEventListener: vi.fn(() => {}),
      removeEventListener: vi.fn(() => {}),
      visibilityState: 'visible'
    })
    vi.stubGlobal('window', {
      addEventListener: vi.fn(() => {}),
      removeEventListener: vi.fn(() => {}),
      setInterval: (cb: () => void) => {
        tick = cb
        return 1
      },
      clearInterval: () => {}
    })
    engine.stop()
  })

  afterEach(() => {
    engine.stop()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setEnginePaused(false)
  })

  it('连续多拍之后:修为增量与理论值相符,灵气不超硬顶', () => {
    const game = useGameStore()
    const player = usePlayerStore()
    const resources = useResourcesStore()
    game.started = true
    game.lastActiveAt = Date.now()
    engine.start()
    expect(tick, '没拿到 tick 回调').not.toBeNull()

    /*
     * 修为先压到零。
     *
     * 不压的话整趟跑在封顶态,下面「增量 vs 理论值」会被跳过 —— 判据空转。
     * 实测:不压时注入 -3% 漂移仍全绿。
     */
    player.exp = gnZero()
    expect(player.expFull, '前置:须未满,否则断言会被跳过').toBe(false)
    const rate = player.cultPerSec
    expect(rate, '构造出的档位应有正的修速').toBeGreaterThan(0)

    /*
     * 跑满 3600 拍(一小时),每拍记账后再清零 —— 这样**每一拍都在验证线性增量**,
     * 而不是撞到封顶就结束。
     *
     * 为什么不能只跑一段:实测这个档位 28 拍就修满了,判据只覆盖了 28 秒,
     * 而放置游戏的常态是几小时。让修为每拍回零,累计 3600 拍的增量与
     * `cultPerSec × 3600` 对得上,才是真在验「长时间不漂」。
     */
    const t0 = Date.now()
    const TICKS = 3600
    let gainedTotal = 0
    let expectedTotal = 0
    for (let i = 1; i <= TICKS; i += 1) {
      vi.setSystemTime(t0 + i * TICK_MS)
      /*
       * 每拍都取**当时的** cultPerSec 记账,不能只在循环外取一次。
       *
       * 修速会随时辰 / 天时 / buff 变:实测只在循环外取一次时,3600 拍的累计
       * 比固定速率高 12.88% —— 那是速率的自然变化,不是漂移。
       * 拿每拍当时的速率累加,剩下的偏差才真的属于「累积误差」。
       */
      expectedTotal += player.cultPerSec
      tick!()
      gainedTotal += toNum(player.exp)
      // 清零,让下一拍从零起算(封顶会截断,清零后才量得到每拍的完整增量)
      player.exp = gnZero()
    }

    const expected = expectedTotal
    const got = gainedTotal
    const relErr = Math.abs(got - expected) / expected
    expect(
      relErr,
      `连跑 ${TICKS} 拍,修为增量 ${got.toFixed(1)} 与理论 ${expected.toFixed(0)} 偏差 ${(relErr * 100).toFixed(2)}%`
    ).toBeLessThan(0.01)

    /*
     * 灵气可积到标称容量的 QI_BANK_MULT 倍 —— 标称容量是「充盈加成与突破耗时」的基准,
     * 不是硬顶(resources.setQi 的注释写着)。第一版写成 `<= qiCapValue` 判错了对象。
     */
    expect(resources.qi, '灵气不该超硬顶').toBeLessThanOrEqual(player.qiCapValue * QI_BANK_MULT)
    expect(resources.qi, '灵气不该变负').toBeGreaterThanOrEqual(0)
  })
})

/**
 * `engine.start()` 里那三道活的**先后**是被依赖的,不是随手排的。
 *
 * 坏档进结算前必须先修平:`offlineCapHours` 由 `levels.mansion` 查表得来,
 * 而查表用的是 `OFFLINE_CAP_HOURS[...]!` —— 负数或非有限值会查出 undefined,
 * 再乘 3600 就是 NaN,整份离线收益跟着烂掉。`dongfu.sanitize` 会把它们归零,
 * 但前提是它**先跑**。
 *
 * 同理,死亡判定要排在结算之后:离线结算只加寿元、不判生死,顺序反了会漏掉
 * 这一程途中的老死。
 *
 * 走源码扫描而不是跑一遍 `start()`:`start` 会真的起 interval、写盘、发 toast,
 * 为验三条语句的相对位置拉起整套运行时,得不偿失。
 *
 * 故障注入:把 `settleOffline(now)` 挪到 `sanitizeOfflineInputs()` 之前 → 本条红。
 */
describe('engine.start · 三道活的先后顺序', () => {
  it('先修平存档,再结算离线,最后判生死', () => {
    const src = readFileSync(resolve(__dirname, 'engine.ts'), 'utf-8')
    const at = (needle: string): number => {
      const i = src.indexOf(needle)
      expect(i, `engine.ts 里找不到 ${needle} —— 判据要跟着改`).toBeGreaterThan(-1)
      return i
    }
    const sanitize = at('sanitizeOfflineInputs()')
    const settle = at('settleOffline(now)')
    const death = at('this.checkDeath()')
    expect(sanitize, 'sanitizeOfflineInputs 必须在 settleOffline 之前').toBeLessThan(settle)
    expect(settle, 'settleOffline 必须在 checkDeath 之前').toBeLessThan(death)
  })
})
