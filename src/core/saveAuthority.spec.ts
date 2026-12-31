/**
 * 数值权威化判据 —— 服务端说了算的那些线,在这里钉住。
 *
 * 用例分两类,缺一不可:
 *  - 作弊侧:改境界、改修为、改装备阶数、塞丹药,都必须被压回。
 *    (灵石已解除持有上限钳制,1.74.0 运营决定:模型外的成批进项屡屡误伤合法玩家。)
 *  - 正常侧:按玩法该有的增长一律放行 —— 防作弊最容易犯的错是把真人误伤成作弊,
 *    所以每条判据都要有一条「合法档原样通过」的对照。
 */
import { describe, expect, it } from 'vitest'
import { enforceSaveAuthority, expAccrualBudget } from '@/core/saveAuthority'
import { expRequirement } from '@/core/formulas'
import { INSTANT_EXP_LAYER_CAP } from '@/data/constants'
import { maxTierForMajor } from '@/data/regions'
import { MAX_MAJOR } from '@/data/realms'
import { TALENTS } from '@/data/talents'
import { toNum } from '@/utils/gnum'
import type { GNum } from '@/types'

/** 一份「刚开局不久」的合法档 */
function baseSave(): Record<string, unknown> {
  return {
    game: { started: true },
    player: { major: 0, sub: 0, exp: { m: 4, e: 1 } },
    resources: {
      spiritStone: { m: 1, e: 3 },
      herbByGrade: { 1: 10, 2: 2, 3: 0, 4: 0, 5: 0 },
      qi: 20,
      ore: 5,
      page: 1,
      dust: 3,
      wudao: 0
    },
    inventory: { items: [], pills: {} }
  }
}

const ONE_TICK_MS = 20_000
const DAY_MS = 24 * 3600_000

function run(
  next: Record<string, unknown>,
  opts: {
    prev?: Record<string, unknown> | null
    prevRealmIndex?: number
    elapsedMs?: number
    prevRebirths?: number
    realmAuthoritative?: boolean
    pendingSpend?: { m: number; e: number }
    seenBefore?: boolean
    creditDust?: number
    creditDao?: number
    creditStone?: { m: number; e: number }
  } = {}
) {
  const report = enforceSaveAuthority({
    prev: opts.prev ?? null,
    next,
    prevRealmIndex: opts.prevRealmIndex ?? 0,
    elapsedMs: opts.elapsedMs ?? ONE_TICK_MS,
    prevRebirths: opts.prevRebirths,
    realmAuthoritative: opts.realmAuthoritative,
    pendingSpend: opts.pendingSpend,
    seenBefore: opts.seenBefore,
    creditDust: opts.creditDust,
    creditDao: opts.creditDao,
    creditStone: opts.creditStone
  })
  if (report === null) throw new Error('裁决返回 null')
  return report
}

function num(g: unknown): number {
  return toNum(g as GNum)
}

describe('数值权威化 · 合法档不受影响', () => {
  it('刚开局的档原样通过,不产生任何修正', () => {
    const seed = baseSave()
    const report = run({ ...baseSave() }, { prev: seed, prevRealmIndex: 0 })
    expect(report.corrections).toEqual([])
    expect(report.notes).toEqual([])
  })

  it('离线一天后正常收益放行(时间窗放大额度)', () => {
    const prev = baseSave()
    const next = baseSave()
    ;(next.player as Record<string, unknown>).exp = { m: 2, e: 3 }
    ;(next.resources as Record<string, unknown>).spiritStone = { m: 5, e: 5 }
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: DAY_MS })
    expect(report.corrections).toEqual([])
  })

  it('未开局的空档不裁决', () => {
    const report = run({ game: { started: false }, player: { major: 28, sub: 9, exp: { m: 1, e: 500 } } })
    expect(report.corrections).toEqual([])
  })
})

describe('数值权威化 · 境界必须付得起', () => {
  it('炼气一期直接写成一境不到,被按修为预算压回', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).major = MAX_MAJOR
    ;(next.player as Record<string, unknown>).sub = 9
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0, elapsedMs: ONE_TICK_MS })
    const player = report.data.player as Record<string, unknown>
    // 早期境界的突破需求小,单窗口的修为预算够推进几层属正常(实测 2 境);
    // 判据的用意是「到不了界外」—— MAX_MAJOR 是 28,这里留足平衡调整的余量
    expect(Number(player.major)).toBeLessThanOrEqual(5)
    expect(Number(player.major)).toBeLessThan(MAX_MAJOR)
    expect(report.corrections.some(c => c.path === 'player.major')).toBe(true)
    expect(report.notes.join(' ')).toContain('境界超出修为支撑')
  })

  it('境界倒退被拒(除转世外境界单调)', () => {
    const prev = baseSave()
    ;(prev.player as Record<string, unknown>).major = 3
    ;(prev.player as Record<string, unknown>).sub = 2
    const next = baseSave()
    const report = run(next, { prev, prevRealmIndex: 302, elapsedMs: ONE_TICK_MS })
    const player = report.data.player as Record<string, unknown>
    expect(Number(player.major)).toBe(3)
    expect(Number(player.sub)).toBe(2)
    expect(report.notes.join(' ')).toContain('境界倒退被拒')
  })

  it('转世(世号 +1)允许境界重置,新世从零起算', () => {
    const prev = baseSave()
    ;(prev.player as Record<string, unknown>).major = 6
    ;(prev.player as Record<string, unknown>).sub = 0
    ;(prev.player as Record<string, unknown>).reincarnation = { count: 0 }
    const next = baseSave()
    ;(next.player as Record<string, unknown>).reincarnation = { count: 1 }
    const report = run(next, { prev, prevRealmIndex: 600, elapsedMs: ONE_TICK_MS })
    const player = report.data.player as Record<string, unknown>
    expect(Number(player.major)).toBe(0)
    expect(Number(player.sub)).toBe(0)
    expect(report.corrections.some(c => c.path === 'player.major')).toBe(false)
  })

  it('攒够修为后连续突破放行(存量修为够付)', () => {
    // 0-0 攒到远超需求,凭存量修为可推进数层
    const prev = baseSave()
    ;(prev.player as Record<string, unknown>).exp = { m: 5, e: 2 }
    const next = baseSave()
    ;(next.player as Record<string, unknown>).sub = 3
    ;(next.player as Record<string, unknown>).exp = { m: 1, e: 1 }
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS })
    const player = report.data.player as Record<string, unknown>
    expect(Number(player.sub)).toBe(3)
  })
})

describe('数值权威化 · 修为与资源上限', () => {
  it('修为写 e500 被压到本境界持有上限', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).exp = { m: 1, e: 500 }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0 })
    const exp = (report.data.player as Record<string, unknown>).exp as GNum
    expect(num(exp)).toBeLessThanOrEqual(num(expRequirement(0, 0)) * 100)
    expect(report.corrections.some(c => c.path === 'player.exp')).toBe(true)
  })

  it('灵石写 e100 被窗口钳压回:进项台账放行,无账进项拦回(1.77.0)', () => {
    // 故障注入:把 saveAuthority 资源段里对 spiritStone 的钳制删掉,本用例红
    const next = baseSave()
    ;(next.resources as Record<string, unknown>).spiritStone = { m: 1, e: 100 }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0 })
    const stone = (report.data.resources as Record<string, unknown>).spiritStone as GNum
    // 无进项账时压到本境界持有上限(模型满产速 720h),不再是天文数字
    expect(num(stone)).toBeLessThan(1e100)
    expect(report.corrections.some(c => c.path === 'resources.spiritStone')).toBe(true)
    expect(report.notes.join(' ')).toContain('灵石')
    /*
     * 有台账进项时按「基线 + 进项」放行:卖装攒下的合法余额不再被夹(1.77.0)。
     * 但台账只证明「这笔钱有复算过的出处」,不证明「这批货有出处」——
     * 改包把一万枚丹写进档再走卖出 op,每一笔复算都合法。所以进项另有窗口量级上界(1.78.0):
     * 合理量级照放,天文数字压回。见下一条同源判据。
     */
    const credited = run(next, {
      prev: baseSave(),
      prevRealmIndex: 0,
      creditStone: { m: 1, e: 7 }
    })
    const creditedStone = (credited.data.resources as Record<string, unknown>).spiritStone as GNum
    expect(num(creditedStone)).toBeGreaterThanOrEqual(1e7)
    // 天文数字的「台账进项」不再原样放行:这是洗钱链的最后一环
    const absurd = run(next, {
      prev: baseSave(),
      prevRealmIndex: 0,
      creditStone: { m: 1, e: 100 }
    })
    const absurdStone = (absurd.data.resources as Record<string, unknown>).spiritStone as GNum
    expect(num(absurdStone)).toBeLessThan(1e100)
    expect(absurd.notes.join(' ')).toContain('进项')
  })

  it('灵草与杂项资源同步收口', () => {
    const next = baseSave()
    const res = next.resources as Record<string, unknown>
    res.herbByGrade = { 1: 1e12, 2: 0, 3: 0, 4: 0, 5: 0 }
    res.ore = 1e12
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0 })
    const after = report.data.resources as Record<string, unknown>
    expect((after.herbByGrade as Record<string, number>)[1]).toBeLessThan(1e12)
    expect(Number(after.ore)).toBeLessThan(1e12)
  })

  it('灵石一次拉到 1e7:无账被压回本窗口可增长量,有账原样放行(1.77.0)', () => {
    const prev = baseSave()
    ;(prev.resources as Record<string, unknown>).spiritStone = { m: 1, e: 3 } // 1000
    const next = baseSave()
    ;(next.resources as Record<string, unknown>).spiritStone = { m: 1, e: 7 } // 1e7:远超一窗口的产出
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS })
    const stone = (report.data.resources as Record<string, unknown>).spiritStone as GNum
    expect(num(stone)).toBeLessThan(1e7)
    expect(report.corrections.some(c => c.path === 'resources.spiritStone')).toBe(true)
    // 台账进项把它抬回 1e7:卖装这类成批进项走 op 记账后不误伤
    const credited = run(next, {
      prev,
      prevRealmIndex: 0,
      elapsedMs: ONE_TICK_MS,
      creditStone: { m: 1, e: 7 }
    })
    const creditedStone = (credited.data.resources as Record<string, unknown>).spiritStone as GNum
    expect(num(creditedStone)).toBe(1e7)
  })

  it('坊市支出未在档里体现:灵石不再被压回(支出账只兜小资源,1.74.0)', () => {
    const prev = baseSave()
    ;(prev.resources as Record<string, unknown>).spiritStone = { m: 2, e: 6 } // 200 万
    const next = baseSave()
    ;(next.resources as Record<string, unknown>).spiritStone = { m: 2, e: 6 } // 一分钱没扣
    const report = run(next, {
      prev,
      prevRealmIndex: 0,
      elapsedMs: 60_000,
      pendingSpend: { m: 1, e: 6 } // 花了一百万:远超「成批进项」余量
    })
    const stone = (report.data.resources as Record<string, unknown>).spiritStone as GNum
    expect(num(stone)).toBe(2e6)
    expect(report.corrections.some(c => c.path === 'resources.spiritStone')).toBe(false)
  })

  it('坊市支出已兑现(灵石确实少了 8000):零修正通过', () => {
    const prev = baseSave()
    ;(prev.resources as Record<string, unknown>).spiritStone = { m: 2, e: 6 } // 200 万
    const next = baseSave()
    ;(next.resources as Record<string, unknown>).spiritStone = { m: 1, e: 6 } // 付掉一百万
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: 60_000, pendingSpend: { m: 1, e: 6 } })
    expect(report.corrections.some(c => c.path === 'resources.spiritStone')).toBe(false)
  })

  it('成批进项(卖装备/领奖励的价差)仍放行:几倍于上次值不算作弊', () => {
    const prev = baseSave()
    ;(prev.resources as Record<string, unknown>).spiritStone = { m: 1, e: 3 } // 1000
    const next = baseSave()
    ;(next.resources as Record<string, unknown>).spiritStone = { m: 5, e: 3 } // 5000
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS })
    expect(report.corrections.some(c => c.path === 'resources.spiritStone')).toBe(false)
  })

  it('分解返还的尘不按窗口压回:creditDust 全额放行(1.74.1)', () => {
    // 故障注入:把 saveAuthority 里 `+ credit` 去掉,本用例红 —— 拆一批强化过的件,
    // 返还量远超「满产 720h × 5%」的成批余量,没有这笔额度就会被当成改包抹掉
    const prev = baseSave()
    ;(prev.resources as Record<string, unknown>).dust = 0
    const next = baseSave()
    ;(next.resources as Record<string, unknown>).dust = 100_000
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS, creditDust: 100_000 })
    expect(Number((report.data.resources as Record<string, unknown>).dust)).toBe(100_000)
    expect(report.corrections.some(c => c.path === 'resources.dust')).toBe(false)
  })

  it('没有出处的尘照样按窗口压回(credit 只认服务端复算的那一份)', () => {
    const prev = baseSave()
    ;(prev.resources as Record<string, unknown>).dust = 0
    const next = baseSave()
    ;(next.resources as Record<string, unknown>).dust = 100_000
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS, creditDust: 1_000 })
    const dust = Number((report.data.resources as Record<string, unknown>).dust)
    expect(dust).toBeLessThan(100_000)
    expect(report.corrections.some(c => c.path === 'resources.dust')).toBe(true)
  })

  it('灵气超积余上限被压回', () => {    const next = baseSave()
    ;(next.resources as Record<string, unknown>).qi = 1e12
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0 })
    expect(Number((report.data.resources as Record<string, unknown>).qi)).toBeLessThan(1e12)
  })
})

describe('数值权威化 · 装备与丹药', () => {
  it('装备阶数不得超过境界解锁层级', () => {
    const next = baseSave()
    ;(next.inventory as Record<string, unknown>).items = [
      { uid: 'a', templateId: 't', quality: 'mortal', tier: 40, level: 0, affixes: [] },
      { uid: 'b', templateId: 't', quality: 'mortal', tier: 1, level: 0, affixes: [] }
    ]
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0 })
    const items = (report.data.inventory as Record<string, unknown>).items as Array<{ tier: number }>
    expect(items[0]!.tier).toBe(maxTierForMajor(0))
    // 合法阶数原样保留
    expect(items[1]!.tier).toBe(1)
    expect(report.corrections.some(c => c.path === 'inventory.items')).toBe(true)
  })

  it('丹药堆叠超上限被压回', () => {
    const next = baseSave()
    ;(next.inventory as Record<string, unknown>).pills = { some_pill: 999999 }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0 })
    const pills = (report.data.inventory as Record<string, unknown>).pills as Record<string, number>
    expect(pills.some_pill).toBe(9999)
  })
})

describe('数值权威化 · 不改动输入', () => {
  it('裁决不污染调用方传入的对象', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).major = MAX_MAJOR
    const snapshot = JSON.stringify(next)
    run(next, { prev: baseSave(), prevRealmIndex: 0 })
    expect(JSON.stringify(next)).toBe(snapshot)
  })
})

describe('数值权威化 · 境界只认服务端(1.57.0+ 客户端)', () => {
  function runAuth(
    next: Record<string, unknown>,
    opts: { prev?: Record<string, unknown> | null; prevRealmIndex?: number; elapsedMs?: number } = {}
  ) {
    const report = enforceSaveAuthority({
      prev: opts.prev ?? null,
      next,
      prevRealmIndex: opts.prevRealmIndex ?? 0,
      elapsedMs: opts.elapsedMs ?? ONE_TICK_MS,
      realmAuthoritative: true
    })
    if (report === null) throw new Error('裁决返回 null')
    return report
  }

  it('上报抬境:即使修为预算付得起,也一律压回服务端基线', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).major = 5
    ;(next.player as Record<string, unknown>).sub = 0
    const report = runAuth(next, { prev: baseSave(), prevRealmIndex: 0 })
    expect((report.data.player as Record<string, unknown>).major).toBe(0)
    expect((report.data.player as Record<string, unknown>).sub).toBe(0)
    expect(report.corrections.some(c => c.path === 'player.major')).toBe(true)
  })

  it('上报压境(改包/旧档残影):同样压回基线', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).major = 0
    ;(next.player as Record<string, unknown>).sub = 0
    const report = runAuth(next, { prev: baseSave(), prevRealmIndex: 205 })
    expect((report.data.player as Record<string, unknown>).major).toBe(2)
    expect((report.data.player as Record<string, unknown>).sub).toBe(5)
  })

  it('境界与基线一致:零修正通过(突破 API 落账后的正常上传)', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).major = 1
    ;(next.player as Record<string, unknown>).sub = 4
    const report = runAuth(next, { prev: baseSave(), prevRealmIndex: 104 })
    expect(report.corrections).toEqual([])
    expect(report.notes).toEqual([])
  })

  it('转世(世号增加):新世从 0-0 起算,不受基线约束', () => {
    const prev = baseSave()
    ;(prev.player as Record<string, unknown>).reincarnation = { count: 3 }
    const next = baseSave()
    ;(next.player as Record<string, unknown>).major = 0
    ;(next.player as Record<string, unknown>).sub = 0
    ;(next.player as Record<string, unknown>).reincarnation = { count: 4 }
    const report = runAuth(next, { prev, prevRealmIndex: 608 })
    expect((report.data.player as Record<string, unknown>).major).toBe(0)
  })

  it('对照:同样上报抬境,不带标记的老客户端沿用预算判据(可能被放行)', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).major = 0
    ;(next.player as Record<string, unknown>).sub = 1
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0 })
    // 预算判据下,紧邻的一小层在 60 秒窗口内付得起 → 放行
    expect((report.data.player as Record<string, unknown>).sub).toBe(1)
  })
})

/**
 * 转世乘区与时间账(1.58.1)。
 * 这几条的共同点:值域「形状合法」,但**没有与之匹配的底数** ——
 * 道果/天赋由世号决定,年龄/游玩时长由真实经过时长决定。填多大都得先问底数答不答应。
 */
describe('数值权威化 · 转世乘区与时间账', () => {
  it('世号超服务端基线:压回「基线 + 1」', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).reincarnation = { count: 999, daoFruit: 0, talents: [] }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0, prevRebirths: 2 })
    const reinc = (report.data.player as Record<string, unknown>).reincarnation as Record<string, unknown>
    expect(reinc.count).toBe(3)
    expect(report.corrections.some(c => c.path === 'player.reincarnation.count')).toBe(true)
  })

  it('道果超世号支撑:压回「世号 × 满境折算」', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).reincarnation = { count: 1, daoFruit: 1e9, talents: [] }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0, prevRebirths: 1 })
    const reinc = (report.data.player as Record<string, unknown>).reincarnation as Record<string, unknown>
    // 一世满境至多 daoFruitGain(MAX_MAJOR, 满层);1e9 必须被砍下好几个数量级
    expect(Number(reinc.daoFruit)).toBeLessThan(10_000)
    expect(report.notes.join(' ')).toContain('道果超世号所支撑')
  })

  it('零世号不得有道果(新档凭空写乘区)', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).reincarnation = { count: 0, daoFruit: 500, talents: [] }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0, prevRebirths: 0 })
    const reinc = (report.data.player as Record<string, unknown>).reincarnation as Record<string, unknown>
    expect(reinc.daoFruit).toBe(0)
  })

  it('天赋数超世号支撑:截断(保留最早的)', () => {
    const next = baseSave()
    // 用真实池 id:池外/重复 id 会被另一条判据先剥掉,这条用例只测「数量超世号」
    const talents = TALENTS.map(t => t.id)
    ;(next.player as Record<string, unknown>).reincarnation = { count: 1, daoFruit: 0, talents }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0, prevRebirths: 1 })
    const reinc = (report.data.player as Record<string, unknown>).reincarnation as Record<string, unknown>
    // 一世至多 1 + floor(MAX_MAJOR / TALENT_DRAW_DIV) 个
    expect((reinc.talents as unknown[]).length).toBeLessThan(TALENTS.length)
    expect((reinc.talents as unknown[])[0]).toBe(TALENTS[0]!.id)
    expect(report.notes.join(' ')).toContain('天赋数超世号所支撑')
  })

  it('天赋含池外 id 或重复项:剥掉(1.67.0)', () => {
    const next = baseSave()
    const talents = [TALENTS[0]!.id, TALENTS[1]!.id, TALENTS[0]!.id, 't_not_a_talent', 42]
    ;(next.player as Record<string, unknown>).reincarnation = { count: 3, daoFruit: 0, talents }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0, prevRebirths: 3 })
    const reinc = (report.data.player as Record<string, unknown>).reincarnation as Record<string, unknown>
    expect(reinc.talents).toEqual([TALENTS[0]!.id, TALENTS[1]!.id])
    expect(report.notes.join(' ')).toContain('池外 id 或重复项')
  })

  it('寿元加算写天文数字:压回绝对上限', () => {
    const next = baseSave()
    ;(next.player as Record<string, unknown>).lifespanBonusYears = 1e9
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0 })
    const player = report.data.player as Record<string, unknown>
    expect(Number(player.lifespanBonusYears)).toBe(1_000_000)
    expect(report.notes.join(' ')).toContain('寿元加算超上限')
  })

  it('年龄跳增超本窗口时长:压回可用岁数', () => {
    const prev = baseSave()
    ;(prev.player as Record<string, unknown>).age = 30
    const next = baseSave()
    ;(next.player as Record<string, unknown>).age = 5000
    // 20 秒窗口:至多长 0.0056 岁,给 1 岁弛豫
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS })
    const player = report.data.player as Record<string, unknown>
    expect(Number(player.age)).toBeLessThan(32)
    expect(report.notes.join(' ')).toContain('年龄增长超本窗口时长')
  })

  it('年龄被回拨:压回上次(除转世外年龄单调)', () => {
    const prev = baseSave()
    ;(prev.player as Record<string, unknown>).age = 80
    const next = baseSave()
    ;(next.player as Record<string, unknown>).age = 20
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS })
    expect((report.data.player as Record<string, unknown>).age).toBe(80)
    expect(report.notes.join(' ')).toContain('年龄被回拨')
  })

  it('游玩时长往前推一天:压回真实经过时长', () => {
    const prev = baseSave()
    ;(prev.game as Record<string, unknown>).totalPlaySec = 3600
    const next = baseSave()
    ;(next.game as Record<string, unknown>).totalPlaySec = 3600 + 86400
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS })
    const game = report.data.game as Record<string, unknown>
    expect(Number(game.totalPlaySec)).toBeLessThan(3600 + 120)
    expect(report.notes.join(' ')).toContain('游玩时长超真实经过时长')
  })

  it('合法档:正常年龄增长、时长推进、转世带道果天赋,一律零修正', () => {
    const prev = baseSave()
    Object.assign(prev.game as Record<string, unknown>, { totalPlaySec: 7200 })
    Object.assign(prev.player as Record<string, unknown>, { age: 40, reincarnation: { count: 2, daoFruit: 60, talents: ['t_jianxin'] } })
    const next = baseSave()
    // 一小时:年龄 +1(AGE_YEARS_PER_HOUR),时长 +3600
    Object.assign(next.game as Record<string, unknown>, { totalPlaySec: 7200 + 3600 })
    Object.assign(next.player as Record<string, unknown>, {
      age: 41,
      reincarnation: { count: 2, daoFruit: 80, talents: ['t_jianxin', 't_fuyuan'] }
    })
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: 3600_000, prevRebirths: 2 })
    expect(report.corrections).toEqual([])
  })
})

describe('数值权威化 · 成就与称号(1.59.1)', () => {
  it('直注佩戴称号(无对应成就):titleId 被清空', () => {
    const save = baseSave()
    ;(save.player as Record<string, unknown>).titleId = 'ti_daozu'
    const report = run(save, { prevRealmIndex: 0 })
    expect((report.data.player as Record<string, unknown>).titleId).toBeNull()
    expect(report.notes.some(n => n.includes('称号'))).toBe(true)
  })

  it('直注境界成就 + 称号:成就被剥,称号链跟着清空', () => {
    const save = baseSave()
    save.quests = {
      achieved: ['a_r8'],
      titlesOwned: ['ti_daozu', 'ti_churu']
    }
    ;(save.player as Record<string, unknown>).titleId = 'ti_daozu'
    const report = run(save, { prevRealmIndex: 0 })
    const quests = report.data.quests as Record<string, unknown>
    expect(quests.achieved).toEqual([])
    // ti_churu 来自 a_r0(major 0 ≤ 裁决境界 0):不在被剥之列,但它不在 kept 的成就奖励里?
    // a_r0 也是被剥对象之外的合法 id —— kept 里没有 a_r0,所以称号也不该留
    expect(quests.titlesOwned).toEqual([])
    expect((report.data.player as Record<string, unknown>).titleId).toBeNull()
  })

  it('上次存档已有的境界成就(转世后重传)保留不剥', () => {
    const prev = baseSave()
    prev.quests = { achieved: ['a_r2'], titlesOwned: ['ti_jindan'] }
    const save = baseSave()
    save.quests = { achieved: ['a_r2'], titlesOwned: ['ti_jindan'] }
    // 转世上传:新世境界归零,但成就是终身记号
    ;(save.player as Record<string, unknown>).reincarnation = { count: 1 }
    ;(prev.player as Record<string, unknown>).reincarnation = { count: 0 }
    const report = run(save, { prev, prevRealmIndex: 0 })
    const quests = report.data.quests as Record<string, unknown>
    expect(quests.achieved).toEqual(['a_r2'])
    expect(quests.titlesOwned).toEqual(['ti_jindan'])
    expect(report.corrections).toEqual([])
  })

  it('合法新达成(境界没超)的成就与称号原样通过', () => {
    const save = baseSave()
    save.quests = { achieved: ['a_r0'], titlesOwned: ['ti_churu'] }
    ;(save.player as Record<string, unknown>).titleId = 'ti_churu'
    const report = run(save, { prevRealmIndex: 0 })
    expect(report.corrections).toEqual([])
    expect((report.data.quests as Record<string, unknown>).titlesOwned).toEqual(['ti_churu'])
    expect((report.data.player as Record<string, unknown>).titleId).toBe('ti_churu')
  })

  it('计数型新成就(无服务端出处)不剥,但其伪造称号一样进不来', () => {
    const save = baseSave()
    save.quests = {
      achieved: ['a_k300'],
      titlesOwned: ['ti_slayer', 'ti_wanfa']
    }
    const report = run(save, { prevRealmIndex: 0 })
    const quests = report.data.quests as Record<string, unknown>
    // 计数成就保留(出处留给以后台账化)
    expect(quests.achieved).toEqual(['a_k300'])
    // ti_slayer 是 a_k300 的奖励 → 可兑现;ti_wanfa 没有对应成就 → 剥
    expect(quests.titlesOwned).toEqual(['ti_slayer'])
  })
})

/*
 * 缺片洗基线(1.67.0):云端已有上次的档、这次却少了 resources 分片,只可能是「删片重传」。
 * 若按「没基线 = 首传」放行,删一次片就能把资源顶到持有上限,花完再来一遍 —— 无限刷。
 * 判据必须能区分:真首传按上限收(存量档兼容),已上传过则从零起算。
 * (1.74.0 灵石解除钳制后,本组改用玄铁钉住同一机制 —— 它对小资源照旧生效。)
 */
describe('数值权威化 · 缺片不能洗基线', () => {
  function prevWithoutOre(): Record<string, unknown> {
    const prev = baseSave()
    delete (prev.resources as Record<string, unknown>).ore
    return prev
  }
  function nextAstronomic(): Record<string, unknown> {
    const next = baseSave()
    ;(next.resources as Record<string, unknown>).ore = 1e12
    return next
  }

  it('已上传过却缺玄铁栏:只给成批进项的余量,远低于持有上限', () => {
    const report = run(nextAstronomic(), { prev: prevWithoutOre(), prevRealmIndex: 0, seenBefore: true })
    const res = report.data.resources as Record<string, unknown>
    expect(Number(res.ore)).toBeLessThan(1e6)
    expect(report.notes.join(' ')).toContain('ore 超本窗口可增长量')
  })

  it('真首传(seenBefore 未置)仍按持有上限收 —— 存量档不打回', () => {
    const fresh = run(nextAstronomic(), { prev: prevWithoutOre(), prevRealmIndex: 0 })
    const seen = run(nextAstronomic(), { prev: prevWithoutOre(), prevRealmIndex: 0, seenBefore: true })
    const freshOre = Number((fresh.data.resources as Record<string, unknown>).ore)
    const seenOre = Number((seen.data.resources as Record<string, unknown>).ore)
    expect(freshOre).toBeGreaterThan(seenOre)
  })

  it('正常档(上次有玄铁)不受新判据影响', () => {
    const prev = baseSave()
    const next = baseSave()
    const report = run(next, { prev, prevRealmIndex: 0, seenBefore: true })
    expect(report.corrections).toEqual([])
  })
})

/*
 * 道源(1.67.0):界外货币,此前只有「>1e9 归零」这一道。它是秘境/挑战/器魂/试炼/远征的门票,
 * 界内没有熔炉模型时跳过(不拿 0 当上限),界外按同一把 holdCapOf 与 catchUp 裁决。
 */
describe('数值权威化 · 道源', () => {
  const WORLD_INDEX = MAX_MAJOR * 100

  function endgameSave(daoSource: number): Record<string, unknown> {
    const save = baseSave()
    ;(save.player as Record<string, unknown>).major = MAX_MAJOR
    ;(save.player as Record<string, unknown>).sub = 0
    ;(save.player as Record<string, unknown>).exp = { m: 1, e: 0 }
    save.endgame = { daoSource }
    return save
  }

  it('界外境界写天文道源:压回本窗口可增长量', () => {
    const report = run(endgameSave(1e6), { prev: endgameSave(0), prevRealmIndex: WORLD_INDEX, seenBefore: true })
    const eg = report.data.endgame as Record<string, unknown>
    expect(Number(eg.daoSource)).toBeLessThan(1e6)
    expect(report.notes.join(' ')).toContain('道源超本窗口可增长量')
  })

  it('界外境界:不动道源的档原样通过', () => {
    const report = run(endgameSave(500), { prev: endgameSave(500), prevRealmIndex: WORLD_INDEX, seenBefore: true })
    expect(report.corrections).toEqual([])
  })

  it('界内(无熔炉模型)不裁道源 —— 宁可宽,不拿 0 当上限', () => {
    const next = baseSave()
    next.endgame = { daoSource: 999 }
    const report = run(next, { prev: baseSave(), prevRealmIndex: 0, seenBefore: true })
    expect((report.data.endgame as Record<string, unknown>).daoSource).toBe(999)
    expect(report.corrections).toEqual([])
  })

  /*
   * 通关额度(1.74.1):破界是纯客户端结算,一次几百道源必然越过「满产 720 小时 × 5%」那条线。
   * 服务端按新增的通关道痕复算额度(见 server/src/daoCredit),这份额度加在上限之上、不受夹。
   */
  it('有通关出处的道源越过窗口上限也放行', () => {
    const report = run(endgameSave(3000), {
      prev: endgameSave(0),
      prevRealmIndex: WORLD_INDEX,
      seenBefore: true,
      creditDao: 3000
    })
    const eg = report.data.endgame as Record<string, unknown>
    expect(Number(eg.daoSource)).toBe(3000)
    expect(report.corrections).toEqual([])
  })

  it('没有通关出处的道源照旧被窗口压回', () => {
    const withCredit = run(endgameSave(1e6), {
      prev: endgameSave(0),
      prevRealmIndex: WORLD_INDEX,
      seenBefore: true,
      creditDao: 400
    })
    const withoutCredit = run(endgameSave(1e6), { prev: endgameSave(0), prevRealmIndex: WORLD_INDEX, seenBefore: true })
    expect(Number((withCredit.data.endgame as Record<string, unknown>).daoSource)).toBeLessThan(1e6)
    // 额度只把上限抬高该额度那么多,不是「有没有额度」的二值开关
    expect(Number((withCredit.data.endgame as Record<string, unknown>).daoSource)).toBeGreaterThan(
      Number((withoutCredit.data.endgame as Record<string, unknown>).daoSource)
    )
  })
})

describe('数值权威化 · 修为增量收口(1.74.6)', () => {
  /*
   * 此前修为只验「≤ 持有上限(突破需求 ×100)」不问来源:改包把 exp 写进上界内就能落库,
   * 而突破端的收口基线正是云档存量 —— 存量即假值,每层突破都免攒。现按资源侧
   * catchUpCeil 同一把尺收口:上次值 + max(本窗口可信产出, 突破需求 × INSTANT_EXP_LAYER_CAP)。
   */

  it('续传把修为写到上界内但超本窗口可信增量:压回「上次值 + 余量」,不再整段采信', () => {
    /*
     * 高境界(12-0)夹具:低境界修炼速率快到「时窗可信产出 ≥ 持有上限」,新旧口径
     * 恰好等价,抓不住差异;高境界 ceil(×100 需求)远大于预算,两口径才分得开
     * (实测 1-0~5-0 ceil ≤ accrual,8-0 起 ceil > accrual)。
     */
    const MJ = 12
    const realmIndex = MJ * 100 // realmOf: major = floor(index/100), sub = 余数
    const req = num(expRequirement(MJ, 0))
    const burst = Math.max(num(expAccrualBudget(MJ, 0, ONE_TICK_MS)), req * INSTANT_EXP_LAYER_CAP)
    const prev = baseSave()
    ;(prev.player as Record<string, unknown>).major = MJ
    ;(prev.player as Record<string, unknown>).exp = { m: Math.round(burst), e: 0 }
    const next = baseSave()
    ;(next.player as Record<string, unknown>).major = MJ
    // 与实现同一把尺构造 claim:超过「上次值 + max(时窗产出, 需求×0.9)」数倍,仍在 ×100 上界之内
    ;(next.player as Record<string, unknown>).exp = { m: Math.round(burst + burst * 3), e: 0 }
    const report = run(next, { prev, prevRealmIndex: realmIndex, elapsedMs: ONE_TICK_MS, realmAuthoritative: true, seenBefore: true })
    const exp = (report.data.player as Record<string, unknown>).exp as GNum
    expect(report.corrections.some(c => c.path === 'player.exp'), '必须产生修为修正').toBe(true)
    expect(report.notes.some(n => n.includes('可信增量')), '拒因必须点明增量口径').toBe(true)
    expect(num(exp), '压回后恰为上次值 + 余量').toBeLessThanOrEqual(burst + burst + 1)
    expect(num(exp), '不再整段采信改包值').toBeLessThan(burst + burst * 3)
  })

  it('真首传(云端无旧档)按持有上限收:存量档的合法修为不被打回', () => {
    const req = num(expRequirement(0, 0))
    const next = baseSave()
    ;(next.player as Record<string, unknown>).exp = { m: Math.round(req * 90), e: 0 }
    const report = run(next, { prev: null, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS, realmAuthoritative: true })
    expect(report.corrections.some(c => c.path === 'player.exp'), '首传不按增量收').toBe(false)
  })

  it('窗口内的正常增长放行:挂机攒修为的档不产生修正', () => {
    const prev = baseSave()
    const next = baseSave()
    // 上次 40,本窗口攒一小截(远小于时窗预算):放行
    ;(next.player as Record<string, unknown>).exp = { m: 41, e: 1 }
    const report = run(next, { prev, prevRealmIndex: 0, elapsedMs: ONE_TICK_MS, realmAuthoritative: true, seenBefore: true })
    expect(report.corrections.some(c => c.path === 'player.exp')).toBe(false)
  })
})

// === 变异扫描补网:坏值守卫 ===
import * as MUT_saveAuthority from '@/core/saveAuthority'
describe('变异扫描补网 · 坏值守卫', () => {
  it('漏网点 saveAuthority.ts:305 的坏值守卫', () => { const base = baseSave(); const r = run({ ...baseSave() }, { prev: base, prevRealmIndex: -3 }); expect(r.corrections).toEqual([]) })
  it('漏网点 saveAuthority.ts:461 的坏值守卫', () => { const prev = baseSave(); const next = baseSave(); expect(run(next, { prev, elapsedMs: -1000 }).corrections).toEqual([]) })
  it('漏网点 saveAuthority.ts:556 的坏值守卫', () => { const next = { ...baseSave(), resources: { ...(baseSave().resources as object), dust: 1e9 } }; expect(run(next, { creditDust: -5 }).corrections).toEqual(run(next, { creditDust: 0 }).corrections) })
  it('漏网点 saveAuthority.ts:558 的坏值守卫', () => { const next = { ...baseSave(), resources: { ...(baseSave().resources as object), ore: 999 } }; const res = MUT_saveAuthority.enforceSaveAuthority({ prev: baseSave(), next, prevRealmIndex: 0, elapsedMs: DAY_MS, pendingSpend: { ore: 1e9 } } as never); expect(res!.corrections.find(c => c.path === 'resources.ore')!.after).toBeGreaterThanOrEqual(0) })
  it('漏网点 saveAuthority.ts:576 的坏值守卫', () => { const mk = (donated: number) => { const next = baseSave(); (next.resources as Record<string, unknown>).herbByGrade = { 1: 1e9, 2: 0, 3: 0, 4: 0, 5: 0 }; return MUT_saveAuthority.enforceSaveAuthority({ prev: baseSave(), next, prevRealmIndex: 0, elapsedMs: DAY_MS, pendingSpend: { herb: { 1: donated } } } as never)!.corrections }; expect(mk(-100)).toEqual(mk(0)) })
  it('漏网点 saveAuthority.ts:577 的坏值守卫', () => { const next = baseSave(); (next.resources as Record<string, unknown>).herbByGrade = { 1: 1e9, 2: 0, 3: 0, 4: 0, 5: 0 }; const res = MUT_saveAuthority.enforceSaveAuthority({ prev: baseSave(), next, prevRealmIndex: 0, elapsedMs: DAY_MS, pendingSpend: { herb: { 1: 1e9 } } } as never); expect((res!.corrections.find(c => c.path === 'resources.herbByGrade')!.after as number[])[1]).toBe(0) })
  it('漏网点 saveAuthority.ts:616 的坏值守卫', () => { const seed = () => ({ ...baseSave(), player: { major: 9, sub: 0, exp: { m: 4, e: 1 } }, endgame: { daoSource: 1e9 } }); expect(run(seed(), { prev: seed(), prevRealmIndex: 900, elapsedMs: DAY_MS, creditDao: -5 }).corrections).toEqual(run(seed(), { prev: seed(), prevRealmIndex: 900, elapsedMs: DAY_MS, creditDao: 0 }).corrections) })
  it('漏网点 saveAuthority.ts:677 的坏值守卫', () => { const next = { ...baseSave(), player: { major: 0, sub: 0, exp: { m: 4, e: 1 }, reincarnation: { count: 0 } } }; const r = run(next, { prevRebirths: -3 }); expect(r.corrections).toEqual([]) })
  it('漏网点 saveAuthority.ts:679 的坏值守卫', () => { const prev = { ...baseSave(), player: { major: 0, sub: 0, exp: { m: 4, e: 1 }, reincarnation: { count: -3 } } }; const next = { ...baseSave(), player: { major: 0, sub: 0, exp: { m: 4, e: 1 }, reincarnation: { count: 1 } } }; const r = run(next, { prev }); expect(r.corrections).toEqual([]) })
  it('漏网点 saveAuthority.ts:681 的坏值守卫', () => { const next = { ...baseSave(), player: { major: 0, sub: 0, exp: { m: 4, e: 1 }, reincarnation: { count: -3 } } }; const r = run(next, { prev: baseSave() }); expect(r.corrections).toEqual([]) })
})
