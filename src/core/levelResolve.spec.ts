/**
 * 服务端权威升级 —— 无头裁决链的判据(core/levelResolve 经 server 动态加载)。
 *
 * 功法进修与建筑升级收进服务端(1.59.0)后,要守住的是:
 *   · **形状门槛**:id 非法 / 未开局 / steps 越界一律拒绝结算,不猜;
 *   · **一级未动**:被拒时 slices 与 spend 都是空的,不许「拒了但扣了」;
 *   · **账目对得上**:spend = 实际扣掉的四样,供调用方记 progress_spend;
 *   · **只报变更键**:回传的 slices 只含真变了的分片与顶层键(客户端按它覆盖本地);
 *   · **门槛同源**:境界闸 / 洞府辖限 / 满级 / 缺料,与服务层展示同一套报价函数。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { toNum } from '@/utils/gnum'
import { buildingDef } from '@/data/buildings'
import { GONGFA, gongfaDef, gongfaMaxLevel } from '@/data/gongfa'
import { COMPREHEND_PAGE_COST, VEIN_RESET_STONE, VEIN_UNLOCK_MAJOR } from '@/data/constants'
import { ARTIFACTS, ARTIFACT_MAX_LEVEL } from '@/data/artifacts'
import { useInventoryStore } from '@/stores/inventory'
import { usePlayerStore } from '@/stores/player'
import { holdCapOf } from './saveAuthority'
import { useResourcesStore } from '@/stores/resources'
import { useCultivationStore } from '@/stores/cultivation'
import { useDongfuStore } from '@/stores/dongfu'
import {
  buildingBatchQuote,
  buildingUpgradeQuote,
  gongfaUpgradeQuote,
  parseLevelOp,
  resolveLevelFromSlices,
  resolveLevelOnStores
} from './levelResolve'
import { setVipResolver } from './spendRate'

const G = 'm_taixuan' // 凡品主修,满级 9

/** 一份「钱管够」的可结算档 */
function saveWith(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    game: { started: true },
    player: { major: 0, sub: 0 },
    resources: { spiritStone: { m: 1, e: 9 }, wudao: 100_000, page: 10_000, ore: 50_000, dust: 0, qi: 0 },
    cultivation: { learned: { [G]: 1 } },
    dongfu: { levels: { mansion: 0, field: 0, library: 0, forge: 0, alchemy: 0, array: 0, beast: 0 } },
    ...extra
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  // 新档口袋是空的:给一份管够的余额,缺料用例再单独抠到 0
  useResourcesStore().$patch({ wudao: 100_000, page: 10_000, ore: 50_000, spiritStone: { m: 1, e: 9 } })
})

describe('升级裁决 · 形状门槛', () => {
  it('id 缺失/超长、op 不认得:parseLevelOp 返回 null', () => {
    expect(parseLevelOp(null)).toBeNull()
    expect(parseLevelOp({ op: 'gongfaUpgrade' })).toBeNull()
    expect(parseLevelOp({ op: 'gongfaUpgrade', id: '' })).toBeNull()
    expect(parseLevelOp({ op: 'gongfaUpgrade', id: 'x'.repeat(65) })).toBeNull()
    expect(parseLevelOp({ op: 'nope', id: 'mansion' })).toBeNull()
  })

  it('步数一律收口:缺省 1,负数归 0(连升到底),越界钳满', () => {
    expect(parseLevelOp({ op: 'buildingUpgrade', id: 'mansion' })).toEqual({
      op: 'buildingUpgrade',
      id: 'mansion',
      steps: 1
    })
    expect(parseLevelOp({ op: 'buildingUpgrade', id: 'mansion', steps: -3 })?.op).toBe('buildingUpgrade')
    expect(parseLevelOp({ op: 'buildingUpgrade', id: 'mansion', steps: 1e9 })).toEqual({
      op: 'buildingUpgrade',
      id: 'mansion',
      steps: 64
    })
  })

  it('未开局的档拒绝结算,不猜', () => {
    expect(resolveLevelFromSlices(saveWith({ game: { started: false } }), { op: 'gongfaUpgrade', id: G })).toBeNull()
    expect(resolveLevelFromSlices({ game: { started: true } }, { op: 'gongfaUpgrade', id: G })).toBeNull()
    expect(resolveLevelFromSlices(saveWith(), 'junk')).toBeNull()
  })
})

describe('升级裁决 · 功法进修', () => {
  it('正常进修:扣悟道点与残页,等级 +1,账目对得上', () => {
    const res = useResourcesStore()
    const cultivation = useCultivationStore()
    cultivation.learn(G)
    const wudaoBefore = res.wudao
    const pageBefore = res.page
    const cost = gongfaUpgradeQuote(G)!
    expect(cost).not.toBeNull()
    const out = resolveLevelOnStores({ op: 'gongfaUpgrade', id: G })
    expect(out.ok).toBe(true)
    expect(out.spend.wudao).toBe(cost.wudao)
    expect(out.spend.page).toBe(cost.page)
    expect(res.wudao).toBe(wudaoBefore - cost.wudao)
    expect(res.page).toBe(pageBefore - cost.page)
    expect(cultivation.learned[G]).toBe(2)
    expect(out.detail).toMatchObject({ kind: 'gongfa', id: G, from: 1, to: 2, levels: 1 })
    // 只报变更分片:resources 与 cultivation 都动了,dongfu 不出现
    expect(Object.keys(out.slices).sort()).toEqual(['cultivation', 'resources'])
    expect(out.slices.resources).toHaveProperty('wudao')
    expect(out.slices.cultivation).toHaveProperty('learned')
    expect(out.slices.dongfu).toBeUndefined()
  })

  it('缺悟道点/缺残页:拒,一级未动、一样未扣', () => {
    const res = useResourcesStore()
    const cultivation = useCultivationStore()
    cultivation.learn(G)
    res.wudao = 0
    const out1 = resolveLevelOnStores({ op: 'gongfaUpgrade', id: G })
    expect(out1.ok).toBe(false)
    expect(out1.reason).toBe('wudao')
    expect(out1.spend.wudao).toBe(0)
    expect(cultivation.learned[G]).toBe(1)
    res.wudao = 100_000
    res.page = 0
    const out2 = resolveLevelOnStores({ op: 'gongfaUpgrade', id: G })
    expect(out2.reason).toBe('page')
    expect(res.wudao).toBe(100_000)
    res.page = 10_000
    res.wudao = 0
    res.page = 0
    expect(resolveLevelOnStores({ op: 'gongfaUpgrade', id: G }).reason).toBe('both')
  })

  it('满级与认不出的功法:拒(cap / gone)', () => {
    const cultivation = useCultivationStore()
    cultivation.learned = { [G]: gongfaMaxLevel(gongfaDef(G)) }
    expect(resolveLevelOnStores({ op: 'gongfaUpgrade', id: G })).toMatchObject({ ok: false, reason: 'cap' })
    expect(resolveLevelOnStores({ op: 'gongfaUpgrade', id: 'no_such' })).toMatchObject({ ok: false, reason: 'gone' })
  })

  it('寒冥灵脉折扣生效:报价与 service 展示同一份', () => {
    const cultivation = useCultivationStore()
    const dongfu = useDongfuStore()
    cultivation.learn(G)
    const full = gongfaUpgradeQuote(G)!.wudao
    // 悟道脉每点折 0.4%,上限 50%(见 data/veins);灌满点数报价应明显低于原价
    dongfu.veinPoints = { gather: 0, craft: 0, alchemy: 0, insight: 70 }
    const discounted = gongfaUpgradeQuote(G)!.wudao
    expect(discounted).toBeLessThan(full)
    expect(discounted).toBeGreaterThanOrEqual(Math.ceil(full * 0.5))
  })
})

describe('升级裁决 · 参悟(1.67.0 收进服务端)', () => {
  it('成功:扣残页、学一部、detail 报出学的是哪门', () => {
    const res = useResourcesStore()
    res.page = 500
    const out = resolveLevelOnStores({ op: 'gongfaLearn' })
    expect(out.ok).toBe(true)
    // 与价签同源:COMPREHEND_PAGE_COST(非 VIP 全价)
    expect(out.spend.page).toBe(COMPREHEND_PAGE_COST)
    expect(res.page).toBe(500 - COMPREHEND_PAGE_COST)
    expect(out.detail.kind).toBe('gongfa')
    expect(useCultivationStore().learned[out.detail.id]).toBe(1)
  })

  it('残页不足:拒绝、一笔未扣', () => {
    const res = useResourcesStore()
    res.page = COMPREHEND_PAGE_COST - 1
    const out = resolveLevelOnStores({ op: 'gongfaLearn' })
    expect(out.ok).toBe(false)
    expect(out.reason).toBe('page')
    expect(out.spend.page).toBe(0)
    expect(res.page).toBe(COMPREHEND_PAGE_COST - 1)
  })

  it('参悟池已空(minRealm ≤ 当前+1 全学会):拒绝,不动残页', () => {
    const res = useResourcesStore()
    res.page = 500
    useCultivationStore().learned = Object.fromEntries(
      GONGFA.filter(g => g.minRealm <= 1).map(g => [g.id, 1])
    )
    const out = resolveLevelOnStores({ op: 'gongfaLearn' })
    expect(out.ok).toBe(false)
    expect(out.reason).toBe('learned')
    expect(res.page).toBe(500)
  })
})

describe('升级裁决 · 法宝祭炼(1.67.0 收进服务端)', () => {
  const def = ARTIFACTS[0]!

  it('单炼一重:重数 +1,账目对得上,detail 报出前后重数', () => {
    const inv = useInventoryStore()
    inv.artifacts = [{ defId: def.id, level: 0 }]
    const out = resolveLevelOnStores({ op: 'artifactUpgrade', defId: def.id, steps: 1 })
    expect(out.ok).toBe(true)
    expect(inv.artifacts[0]!.level).toBe(1)
    expect(out.spend.wudao).toBeGreaterThan(0)
    expect(out.detail).toMatchObject({ kind: 'artifact', id: def.id, from: 0, to: 1, levels: 1 })
  })

  it('连炼到付不起:steps=0 一直炼到余额不足,不越满重', () => {
    const inv = useInventoryStore()
    inv.artifacts = [{ defId: def.id, level: 0 }]
    const out = resolveLevelOnStores({ op: 'artifactUpgrade', defId: def.id, steps: 0 })
    expect(out.ok).toBe(true)
    const lv = inv.artifacts[0]!.level
    expect(lv).toBeGreaterThan(1)
    expect(lv).toBeLessThanOrEqual(ARTIFACT_MAX_LEVEL)
    expect(out.detail.levels).toBe(lv)
  })

  it('满重再炼:拒绝(cap),不扣料', () => {
    const inv = useInventoryStore()
    inv.artifacts = [{ defId: def.id, level: ARTIFACT_MAX_LEVEL }]
    const out = resolveLevelOnStores({ op: 'artifactUpgrade', defId: def.id, steps: 1 })
    expect(out.ok).toBe(false)
    expect(out.reason).toBe('cap')
    expect(out.spend.wudao).toBe(0)
  })

  it('库里没有这件:拒绝(gone)', () => {
    useInventoryStore().artifacts = []
    const out = resolveLevelOnStores({ op: 'artifactUpgrade', defId: def.id, steps: 1 })
    expect(out.ok).toBe(false)
    expect(out.reason).toBe('gone')
  })
})

describe('升级裁决 · 灵脉投点(1.67.0 收进服务端)', () => {
  it('单投一点:扣一份灵石、点数 +1、首投立主脉', () => {
    usePlayerStore().major = VEIN_UNLOCK_MAJOR
    const res = useResourcesStore()
    const dongfu = useDongfuStore()
    dongfu.veinMain = null
    dongfu.veinPoints = { gather: 0, craft: 0, alchemy: 0, insight: 0 }
    const out = resolveLevelOnStores({ op: 'veinInvest', id: 'insight', points: 1 })
    expect(out.ok).toBe(true)
    expect(dongfu.veinPoints.insight).toBe(1)
    expect(dongfu.veinMain).toBe('insight')
    // 单价 = stoneByTier(层级, VEIN_POINT_STONE),非 VIP 全价;投一点即一份
    expect(toNum(out.spend.stone)).toBeGreaterThan(0)
    expect(res.spiritStone.e).toBeGreaterThan(0)
  })

  it('未到解锁境界:拒绝(realm),一点不投', () => {
    usePlayerStore().major = 0
    const dongfu = useDongfuStore()
    dongfu.veinPoints = { gather: 0, craft: 0, alchemy: 0, insight: 0 }
    const out = resolveLevelOnStores({ op: 'veinInvest', id: 'insight', points: 1 })
    expect(out.ok).toBe(false)
    expect(out.reason).toBe('realm')
    expect(dongfu.veinPoints.insight).toBe(0)
  })
})

describe('升级裁决 · 灵脉重置(1.74.1)', () => {
  it('一口价 100 亿:四脉归零、主脉归还、spend 记整笔', () => {
    usePlayerStore().major = VEIN_UNLOCK_MAJOR
    const res = useResourcesStore()
    res.$patch({ spiritStone: { m: 2, e: 10 } })
    const dongfu = useDongfuStore()
    dongfu.veinMain = 'insight'
    dongfu.veinPoints = { gather: 10, craft: 5, alchemy: 3, insight: 12 }
    const out = resolveLevelOnStores({ op: 'veinReset' })
    expect(out.ok).toBe(true)
    expect(toNum(out.spend.stone)).toBe(VEIN_RESET_STONE)
    expect(toNum(res.spiritStone), '付的是一口价,不按层级走').toBe(2e10 - VEIN_RESET_STONE)
    expect(dongfu.veinTotal, '四脉全数归零').toBe(0)
    expect(dongfu.veinMain, '主脉归还,再投时首投成主').toBeNull()
    expect(out.detail).toMatchObject({ kind: 'veinReset', id: 'vein', from: 30, to: 0, levels: 0 })
  })

  it('VIP 九折照常:灵脉属修行开销,重置付九成', () => {
    usePlayerStore().major = VEIN_UNLOCK_MAJOR
    useResourcesStore().$patch({ spiritStone: { m: 2, e: 10 } })
    const dongfu = useDongfuStore()
    dongfu.veinPoints = { gather: 1, craft: 0, alchemy: 0, insight: 0 }
    setVipResolver(() => true)
    try {
      const out = resolveLevelOnStores({ op: 'veinReset' })
      expect(out.ok).toBe(true)
      expect(toNum(out.spend.stone)).toBe(VEIN_RESET_STONE * 0.9)
    } finally {
      setVipResolver(null)
    }
  })

  it('灵石不够:拒绝(stone),点数一点不动', () => {
    usePlayerStore().major = VEIN_UNLOCK_MAJOR
    useResourcesStore().$patch({ spiritStone: { m: 5, e: 7 } })
    const dongfu = useDongfuStore()
    dongfu.veinMain = 'gather'
    dongfu.veinPoints = { gather: 10, craft: 0, alchemy: 0, insight: 0 }
    const out = resolveLevelOnStores({ op: 'veinReset' })
    expect(out.ok).toBe(false)
    expect(out.reason).toBe('stone')
    expect(dongfu.veinTotal).toBe(10)
    expect(dongfu.veinMain).not.toBeNull()
  })

  it('一点未投:拒绝(empty),不收钱', () => {
    usePlayerStore().major = VEIN_UNLOCK_MAJOR
    const res = useResourcesStore()
    const dongfu = useDongfuStore()
    dongfu.veinMain = null
    dongfu.veinPoints = { gather: 0, craft: 0, alchemy: 0, insight: 0 }
    const out = resolveLevelOnStores({ op: 'veinReset' })
    expect(out.ok).toBe(false)
    expect(out.reason).toBe('empty')
    expect(toNum(res.spiritStone)).toBe(1e9)
  })

  it('未到解锁境界:拒绝(realm)', () => {
    usePlayerStore().major = 0
    const dongfu = useDongfuStore()
    dongfu.veinPoints = { gather: 10, craft: 0, alchemy: 0, insight: 0 }
    const out = resolveLevelOnStores({ op: 'veinReset' })
    expect(out.ok).toBe(false)
    expect(out.reason).toBe('realm')
    expect(dongfu.veinTotal).toBe(10)
  })
})

describe('升级裁决 · 建筑升级', () => {
  it('单升:扣灵石与玄铁,升一级,账目对得上', () => {
    const dongfu = useDongfuStore()
    const out = resolveLevelOnStores({ op: 'buildingUpgrade', id: 'mansion', steps: 1 })
    expect(out.ok).toBe(true)
    const def = buildingDef('mansion')!
    expect(out.spend.ore).toBe(def.costOre)
    expect(out.detail).toMatchObject({ kind: 'building', id: 'mansion', from: 0, to: 1, levels: 1 })
    expect(dongfu.levels.mansion).toBe(1)
    expect(out.slices.dongfu).toHaveProperty('levels')
    expect(out.slices.resources).toHaveProperty('spiritStone')
  })

  it('境界闸:major=0 升不了灵兽园(realm)', () => {
    const dongfu = useDongfuStore()
    const out = resolveLevelOnStores({ op: 'buildingUpgrade', id: 'beast', steps: 1 })
    expect(out).toMatchObject({ ok: false, reason: 'realm' })
    expect(dongfu.levels.beast ?? 0).toBe(0)
  })

  it('洞府辖限:洞府 0 级时灵田最多 5 级(gate)', () => {
    const dongfu = useDongfuStore()
    dongfu.levels = { ...dongfu.levels, field: 5 }
    const q = buildingUpgradeQuote('field')
    expect(q.block).toBe('gate')
    const out = resolveLevelOnStores({ op: 'buildingUpgrade', id: 'field', steps: 1 })
    expect(out).toMatchObject({ ok: false, reason: 'gate' })
    expect(dongfu.levels.field).toBe(5)
  })

  it('缺料:拒(stone / ore),一级未动', () => {
    const res = useResourcesStore()
    const dongfu = useDongfuStore()
    res.spiritStone = { m: 0, e: 0 }
    expect(resolveLevelOnStores({ op: 'buildingUpgrade', id: 'mansion', steps: 1 })).toMatchObject({
      ok: false,
      reason: 'stone'
    })
    res.spiritStone = { m: 1, e: 9 }
    res.ore = 0
    expect(resolveLevelOnStores({ op: 'buildingUpgrade', id: 'mansion', steps: 1 })).toMatchObject({
      ok: false,
      reason: 'ore'
    })
    expect(dongfu.levels.mansion ?? 0).toBe(0)
  })

  it('连升(steps=0):一路升到品类满级,逐级价目累加;再升是 max', () => {
    const dongfu = useDongfuStore()
    const out = resolveLevelOnStores({ op: 'buildingUpgrade', id: 'mansion', steps: 0 })
    const def = buildingDef('mansion')!
    expect(out.ok).toBe(true)
    expect(out.detail.levels).toBe(def.maxLevel)
    expect(out.detail.to).toBe(def.maxLevel)
    expect(out.detail.atMax).toBe(true)
    expect(dongfu.levels.mansion).toBe(def.maxLevel)
    // 逐级价目 = 总账:单升一步的价目循环累加
    const plan = buildingBatchQuote('mansion')
    expect(plan.levels).toBe(0)
    expect(plan.block).toBe('max')
  })

  it('连升(steps=n)受步数与辖限双重约束;展示计划与裁决同源', () => {
    const dongfu = useDongfuStore()
    const out = resolveLevelOnStores({ op: 'buildingUpgrade', id: 'mansion', steps: 2 })
    expect(out.detail.levels).toBe(2)
    expect(out.detail.to).toBe(2)
    expect(dongfu.levels.mansion).toBe(2)
    // 展示计划(不动手)与裁决逐字段同源:同样的余额,同样的累计
    dongfu.levels = { ...dongfu.levels, mansion: 0 }
    const plan = buildingBatchQuote('mansion')
    expect(plan.levels).toBe(buildingDef('mansion')!.maxLevel)
    expect(plan.ore).toBeGreaterThan(0)
  })
})

describe('升级裁决 · 无头水合', () => {
  it('从云档分片结算:结果与本地链逐字段一致,变更分片只含改动的键', () => {
    useCultivationStore().learn(G) // 与云档的 cultivation 分片同态,再比两边的账
    const local = resolveLevelOnStores({ op: 'gongfaUpgrade', id: G })
    const remote = resolveLevelFromSlices(saveWith(), { op: 'gongfaUpgrade', id: G })
    expect(remote).not.toBeNull()
    expect(remote!.ok).toBe(true)
    expect(remote!.spend).toEqual(local.spend)
    expect(remote!.slices.cultivation).toHaveProperty('learned')
    expect(remote!.slices.resources).toHaveProperty('wudao')
    // 没动过的分片不出现:档里没有 dongfu 就更不该冒出来
    expect(remote!.slices.dongfu).toBeUndefined()
  })

  it('余额以上报值为准(1.73.0):上报偏低照采,服务端不拿云档垫付;多报采信', () => {
    // 云档 wudao 5 万,上报 0(少报):本地真实持有 0,一分不扣、缺料被拒 ——
    // 旧口径取 max(云档, 上报),云档 20 秒一推,本地花过钱后云档偏高,
    // 服务端按旧高余额收全额,本地被钳到 0 ——「升级清空资源」就是它
    const a = resolveLevelFromSlices(saveWith(), { op: 'gongfaUpgrade', id: G }, { wudao: 0 })
    expect(a!.ok).toBe(false)
    expect(a!.reason).toBe('wudao')
    // 云档 wudao 0,上报 10 万(多报):采信上报,也付得起 —— 花多少由服务端算
    const b = resolveLevelFromSlices(
      saveWith({ resources: { spiritStone: { m: 1, e: 9 }, wudao: 0, page: 10_000, ore: 0, dust: 0, qi: 0 } }),
      { op: 'gongfaUpgrade', id: G },
      { wudao: 100_000 }
    )
    expect(b!.ok).toBe(true)
    // 不上报且云档为 0:缺料被拒
    const c = resolveLevelFromSlices(
      saveWith({ resources: { spiritStone: { m: 1, e: 9 }, wudao: 0, page: 10_000, ore: 0, dust: 0, qi: 0 } }),
      { op: 'gongfaUpgrade', id: G }
    )
    expect(c!.ok).toBe(false)
    expect(c!.reason).toBe('wudao')
  })

  it('建筑连升走无头链:洞府一路到满级,改回档的 levels 进 slices', () => {
    const out = resolveLevelFromSlices(saveWith(), { op: 'buildingUpgrade', id: 'mansion', steps: 0 })
    expect(out!.ok).toBe(true)
    expect(out!.detail.to).toBe(buildingDef('mansion')!.maxLevel)
    expect(out!.slices.dongfu).toHaveProperty('levels')
    const levels = out!.slices.dongfu!.levels as Record<string, number>
    expect(levels.mansion).toBe(buildingDef('mansion')!.maxLevel)
  })

  it('小资源仍有天花板:填天数字当铁花,最多只能预支本境界的持有上限(1.66.1;灵石已解除,1.74.0)', () => {
    // 云档口袋全空,余额全靠上报;洞府满级(辖限 25)让聚灵阵能连到 20 级,
    // 连满要 7.9e8 灵石 —— 灵石已解除上限(1.74.0)拦不住,但玄铁仍被钳住,照旧升不满
    const empty = {
      resources: { spiritStone: { m: 0, e: 0 }, wudao: 0, page: 0, ore: 0, dust: 0, qi: 0 },
      dongfu: { levels: { mansion: 4, array: 0, field: 0, library: 0, forge: 0, alchemy: 0, beast: 0 } }
    }
    const out = resolveLevelFromSlices(saveWith(empty), { op: 'buildingUpgrade', id: 'array', steps: 0 }, {
      stone: { m: 1, e: 30 },
      ore: 1e12,
      wudao: 1e12,
      page: 1e12
    })!
    expect(out.ok).toBe(true)
    // 玄铁不可能超过本境界上限;灵石已解除上限(1.74.0),按真实结算价扣,
    // 不会照上报的 1e30 全额记账(本例铁先见底,灵石可能一分没花到)
    expect(out.spend.ore).toBeLessThanOrEqual(Math.floor(holdCapOf(0, 'ore')))
    expect(toNum(out.spend.stone)).toBeGreaterThanOrEqual(0)
    expect(toNum(out.spend.stone)).toBeLessThan(1e30)
    // 灵石解除后连升不再被钱钳住:石铁够就一路升满 —— 预支行为随运营决定放开(1.74.0)
    expect(out.detail.kind === 'building' && out.detail.levels).toBeLessThanOrEqual(buildingDef('array')!.maxLevel)
  })

  it('云档余额本身就高于上限时,不因采信上限被回压(压不压是上传裁决的活)', () => {
    const rich = {
      resources: { spiritStone: { m: 1, e: 30 }, wudao: 0, page: 0, ore: 1e9, dust: 0, qi: 0 },
      dongfu: { levels: { mansion: 4, array: 0, field: 0, library: 0, forge: 0, alchemy: 0, beast: 0 } }
    }
    const out = resolveLevelFromSlices(saveWith(rich), { op: 'buildingUpgrade', id: 'array', steps: 0 })!
    expect(out.ok, '云档有钱就该能连升到底').toBe(true)
    expect(out.detail.kind === 'building' && out.detail.to).toBe(buildingDef('array')!.maxLevel)
  })
})

// === 变异扫描补网:坏值守卫 ===
import * as MUT_levelResolve from '@/core/levelResolve'
describe('变异扫描补网 · 坏值守卫', () => {
  it('漏网点 levelResolve.ts:207 的坏值守卫', () => { setActivePinia(createPinia()); expect(MUT_levelResolve.buildingUpgradeQuote('bogus' as never).can).toBe(false) })
  it('漏网点 levelResolve.ts:572 的坏值守卫', () => { expect(MUT_levelResolve.resolveLevelFromSlices(null, { op: 'veinInvest', id: 'x' })).toBeNull() })
  it('漏网点 levelResolve.ts:647 的坏值守卫', () => { expect(() => MUT_levelResolve.applyLevelSlices(undefined)).not.toThrow() })
})
