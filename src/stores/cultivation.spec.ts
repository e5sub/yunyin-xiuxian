/**
 * 状态(buff)时长叠加:同一状态重复施加时剩余时长相加(丹药增益封顶四个时辰,见 core/buffCap;非丹药状态不限)。
 * 边界:已过期实例以 now 为基准;不同状态各自计时;未注册 id 静默忽略。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useCultivationStore } from './cultivation'
import { useDongfuStore } from './dongfu'
import { usePlayerStore } from './player'
import { modOf } from '@/core/statsCalc'
import { buffDef } from '@/data/buffs'
import { gongfaDef, gongfaMaxLevel } from '@/data/gongfa'
import { CONSUMABLE_BUFF_CAP_SEC } from '@/core/buffCap'

const SEC = 1000
// 此处不加 `!`:写错 id 时 addBuff 静默 return,叠加断言只会以「buffs 为空」失败
const juling = buffDef('buff_juling')
const ningshen = buffDef('buff_ningshen')

describe('测试前置:本文件引用的 buff id 都真实注册', () => {
  it('buff_juling / buff_ningshen / injury 都有定义', () => {
    expect(juling, 'buff_juling 未注册(写错 id 会让叠加断言以「buffs 为空」这种误导性方式失败)').toBeDefined()
    expect(ningshen).toBeDefined()
    expect(buffDef('injury')).toBeDefined()
  })
})

describe('状态时长叠加(addBuff)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })


  it('首次施加:endsAt = now + 定义时长', () => {
    const cultivation = useCultivationStore()
    cultivation.addBuff('buff_juling', 1_000_000)
    expect(cultivation.buffs).toHaveLength(1)
    expect(cultivation.buffs[0]!.endsAt).toBe(1_000_000 + juling!.durationSec * SEC)
  })

  it('尚在生效时重复施加:剩余时长与新时长相加(不是刷新)', () => {
    const cultivation = useCultivationStore()
    const t0 = 1_000_000
    cultivation.addBuff('buff_juling', t0)
    // 过期前 600 秒再服一颗
    const t1 = t0 + (juling!.durationSec - 600) * SEC
    cultivation.addBuff('buff_juling', t1)

    expect(cultivation.buffs).toHaveLength(1)
    const remainSec = (cultivation.buffs[0]!.endsAt - t1) / SEC
    expect(remainSec).toBe(600 + juling!.durationSec)
  })

  it('连服 N 次 → 攒不过上限:丹药增益封顶在四个时辰,到顶即停', () => {
    const cultivation = useCultivationStore()
    const t0 = 5_000_000
    // 单颗 30 分 × 20 = 10 小时,超过四个时辰
    for (let i = 0; i < 20; i++) cultivation.addBuff('buff_juling', t0)

    expect(cultivation.buffs).toHaveLength(1)
    const remainSec = (cultivation.buffs[0]!.endsAt - t0) / SEC
    expect(remainSec).toBe(CONSUMABLE_BUFF_CAP_SEC)
  })

  it('同一实例随身携带 added(本命累积毫秒):首施=单份,连服 N 次=N 份', () => {
    const cultivation = useCultivationStore()
    const t0 = 5_000_000
    cultivation.addBuff('buff_juling', t0)
    expect(cultivation.buffs[0]!.added).toBe(juling!.durationSec * 1000)
    // 生效中再施加:added 累加,不随 now 归零
    cultivation.addBuff('buff_juling', t0 + 60_000)
    expect(cultivation.buffs[0]!.added).toBe(juling!.durationSec * 1000 * 2)
  })

  it('过期实例再施加:以 now 为基准,不吞历史负剩余', () => {
    const cultivation = useCultivationStore()
    const t0 = 1_000_000
    cultivation.addBuff('buff_juling', t0)
    // 已过期但 pruneBuffs 未跑的实例
    const stale = t0 + (juling!.durationSec + 9999) * SEC
    cultivation.addBuff('buff_juling', stale)

    expect(cultivation.buffs[0]!.endsAt).toBe(stale + juling!.durationSec * SEC)
  })

  it('不同状态各自计时,互不干扰', () => {
    const cultivation = useCultivationStore()
    const t0 = 2_000_000
    cultivation.addBuff('buff_juling', t0)
    cultivation.addBuff('buff_ningshen', t0 + 100 * SEC)
    cultivation.addBuff('buff_juling', t0 + 200 * SEC)

    expect(cultivation.buffs).toHaveLength(2)
    const byId = new Map(cultivation.buffs.map(b => [b.defId, b.endsAt]))
    expect(byId.get('buff_ningshen')).toBe(t0 + 100 * SEC + ningshen!.durationSec * SEC)
    expect(byId.get('buff_juling')).toBe(t0 + juling!.durationSec * SEC + juling!.durationSec * SEC)
  })

  it('未注册的 id 静默忽略(叠加改动不放宽这条防线)', () => {
    const cultivation = useCultivationStore()
    cultivation.addBuff('buff_not_registered', 1_000_000)
    expect(cultivation.buffs).toHaveLength(0)
  })

  it('坏墙钟不施加状态,也不把现有状态写成坏值', () => {
    const cultivation = useCultivationStore()
    const t0 = 1_000_000
    cultivation.addBuff('buff_juling', t0)
    const before = cultivation.buffs[0]!.endsAt
    for (const now of [NaN, Infinity, -1]) cultivation.addBuff('buff_juling', now)
    expect(cultivation.buffs[0]!.endsAt, '坏时钟不叠加也不重置').toBe(before)
    cultivation.addBuff('buff_ningshen', NaN)
    expect(cultivation.buffs).toHaveLength(1)
  })

  it('重伤同样叠加:重复受创不会把已有时长清零', () => {
    const cultivation = useCultivationStore()
    const injury = buffDef('injury')!
    const t0 = 3_000_000
    cultivation.addBuff('injury', t0)
    const t1 = t0 + 10 * SEC
    cultivation.addBuff('injury', t1)

    expect(cultivation.buffs).toHaveLength(1)
    expect((cultivation.buffs[0]!.endsAt - t1) / SEC).toBe(injury.durationSec * 2 - 10)
  })
})

/**
 * 不同状态共用 cultivationSpeed 键时按合并求和:聚灵 0.5 + 闭关 1.5 = 2.0(该键不在递减 / 软阈值集);
 * 一方到期只撤自己那份。
 */
describe('修炼速度 buff 叠加与单方到期撤除(buffMods)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('聚灵 + 闭关同时:修速按合并求和 = 2.0(不是后者覆盖前者)', () => {
    const cul = useCultivationStore()
    const t0 = 1_000_000
    cul.addBuff('buff_juling', t0) // cultivationSpeed +0.5
    cul.addBuff('retreat', t0) // cultivationSpeed +1.5
    expect(cul.buffs).toHaveLength(2)
    expect(cul.buffMods.cultivationSpeed).toBe(2.0)
  })

  it('闭关先到期(pruneBuffs):只撤闭关那份,聚灵仍在 → 0.5', () => {
    const cul = useCultivationStore()
    const t0 = 1_000_000
    cul.addBuff('buff_juling', t0) // endsAt = t0 + 1800s
    cul.addBuff('retreat', t0) // endsAt = t0 + 300s
    const retreatEnd = t0 + buffDef('retreat')!.durationSec * SEC
    const afterRetreat = retreatEnd + 1
    expect(cul.buffMods.cultivationSpeed).toBe(2.0)
    expect(cul.pruneBuffs(afterRetreat)).toBe(true)
    expect(cul.buffs.map(b => b.defId)).toEqual(['buff_juling'])
    expect(cul.buffMods.cultivationSpeed).toBe(0.5)
  })

  it('各方全到期后:该键归零(键消失)', () => {
    const cul = useCultivationStore()
    const t0 = 2_000_000
    cul.addBuff('buff_juling', t0) // endsAt = t0 + 1800s
    cul.addBuff('retreat', t0) // endsAt = t0 + 300s
    const julingEnd = t0 + buffDef('buff_juling')!.durationSec * SEC
    cul.pruneBuffs(julingEnd + 1)
    expect(cul.buffs).toHaveLength(0)
    expect(cul.buffMods.cultivationSpeed).toBeUndefined()
  })

  it('坏时钟清理与暂停顺延不误删状态、不写坏到期时刻', () => {
    const cul = useCultivationStore()
    const t0 = 2_000_000
    cul.addBuff('buff_juling', t0)
    const before = cul.buffs[0]!.endsAt
    expect(cul.pruneBuffs(NaN), '坏时钟不清理').toBe(false)
    expect(cul.buffs[0]!.endsAt).toBe(before)
    for (const ms of [NaN, Infinity, -1]) cul.shiftBuffEnds(ms)
    expect(cul.buffs[0]!.endsAt).toBe(before)
    cul.shiftBuffEnds(500)
    expect(cul.buffs[0]!.endsAt).toBe(before + 500)
  })
})

describe('sanitize:功法等级与悟道分支加固', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('超限功法等级钳到满级;不属于该功法/不存在的悟道分支被清', () => {
    const c = useCultivationStore()
    c.$patch({
      learned: { m_taixuan: 99 },
      gongfaBranch: { m_taixuan: 'b_not_real', x_other: 'b_some' }
    } as never)
    c.sanitize()
    // 99 钳到满级(9)
    expect(c.learned['m_taixuan']).toBe(gongfaMaxLevel(gongfaDef('m_taixuan')!))
    // 认不出 / 不属于该功法的分支一律清空
    expect(Object.keys(c.gongfaBranch)).toHaveLength(0)
  })

  it('转世落回 1 层,分支仍按契约保留(不因「未满级」被读档/离线抹掉)', () => {
    const c = useCultivationStore()
    c.$patch({
      learned: { m_taixuan: 1 },
      gongfaBranch: { m_taixuan: 'b_taixuan_sha' }
    } as never)
    c.sanitize()
    // 满级是择分支的闸,不是读档判据
    expect(c.gongfaBranch['m_taixuan']).toBe('b_taixuan_sha')
  })

  it('仍拦注入:未习得功法上的分支被清(不白送词条)', () => {
    const c = useCultivationStore()
    c.$patch({
      learned: {},
      gongfaBranch: { m_taixuan: 'b_taixuan_sha' }
    } as never)
    c.sanitize()
    expect(Object.keys(c.gongfaBranch), '未习得功法的分支仍应被清').toHaveLength(0)
  })

  it('坏档里的野功法与野状态 id 被清,真条目原样保留', () => {
    const c = useCultivationStore()
    const now = Date.now()
    c.$patch({
      learned: { m_taixuan: 2, s_tuna: 1, x_wild_gongfa: 5 },
      mainGongfa: 'x_wild_gongfa',
      subGongfa: ['x_wild_gongfa', 's_tuna'],
      buffs: [
        { defId: 'x_wild_buff', endsAt: now + 600_000 },
        { defId: 'buff_juling', endsAt: now + 600_000 }
      ]
    } as never)
    c.sanitize()
    expect(Object.keys(c.learned), '只留目录里认得的功法').toEqual(['m_taixuan', 's_tuna'])
    expect(c.mainGongfa, '野功法不能继续占主修位').toBeNull()
    expect(c.subGongfa, '野功法从辅修列表清掉,真辅修保留').toEqual(['s_tuna'])
    expect(c.buffs.map(b => b.defId), '只留认得的状态').toEqual(['buff_juling'])
  })

  it('sanitize:辅修同一门写两遍只占一格,后面的辅修不被挤掉', () => {
    const c = useCultivationStore()
    c.$patch({
      learned: { s_tuna: 1, s_lianti: 1 },
      subGongfa: ['s_tuna', 's_tuna', 's_lianti']
    } as never)
    c.sanitize()
    expect(c.subGongfa, '同门去重后按首次出现保序').toEqual(['s_tuna', 's_lianti'])
  })

  it('sanitize:主修席只收主修门类,辅修席不收主修', () => {
    const c = useCultivationStore()
    c.$patch({
      learned: { m_taixuan: 1, s_tuna: 1, s_lianti: 1 },
      mainGongfa: 's_tuna',
      subGongfa: ['m_taixuan', 's_tuna', 's_lianti']
    } as never)
    c.sanitize()
    expect(c.mainGongfa, '辅修不能占主修席').toBeNull()
    expect(c.subGongfa, '主修不能占辅修席,真辅修照旧保留').toEqual(['s_tuna', 's_lianti'])
  })

  it('sanitize:主修与辅修写同一门时,辅修席那一份被清掉', () => {
    const c = useCultivationStore()
    c.$patch({
      learned: { m_taixuan: 1, s_tuna: 1 },
      mainGongfa: 'm_taixuan',
      subGongfa: ['m_taixuan', 's_tuna']
    } as never)
    c.sanitize()
    expect(c.mainGongfa).toBe('m_taixuan')
    expect(c.subGongfa, '同一门不得主/辅各算一遍').toEqual(['s_tuna'])
  })

  it('sanitize:同一状态两条只留剩余最久的一条,词条不再翻倍', () => {
    const c = useCultivationStore()
    const now = Date.now()
    c.$patch({
      buffs: [
        { defId: 'buff_juling', endsAt: now + 600_000, added: 1_800_000 },
        { defId: 'buff_juling', endsAt: now + 900_000, added: 1_800_000 }
      ]
    } as never)
    c.sanitize()
    expect(c.buffs, '同一状态只留一条').toHaveLength(1)
    expect(c.buffs[0]!.endsAt, '留剩余最久的那一行').toBe(now + 900_000)
    expect(c.buffs[0]!.added, '本命时长与留下的那一行同源,不虚报两份').toBe(1_800_000)
    expect(c.buffMods.cultivationSpeed, '聚灵只算一次').toBe(0.5)
  })
})

describe('功法公共写入:只认目录内、满级前、门类匹配', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('learn:目录外的 id 不进已习表,也不占主修席', () => {
    const c = useCultivationStore()
    expect(c.learn('x_not_a_gongfa')).toBe(false)
    expect(c.learned).toEqual({})
    expect(c.mainGongfa).toBeNull()
  })

  it('upgrade:未习得与满级都不再加层,满级功法永不过顶', () => {
    const c = useCultivationStore()
    c.learn('m_taixuan')
    expect(c.learned.m_taixuan).toBe(1)
    c.upgrade('x_not_a_gongfa')
    expect(c.learned).toEqual({ m_taixuan: 1 })
    const max = gongfaMaxLevel(gongfaDef('m_taixuan')!)
    for (let i = 0; i < max + 3; i += 1) c.upgrade('m_taixuan')
    expect(c.learned.m_taixuan, '超过满级的直接写入必须被挡').toBe(max)
  })

  it('equipMain:只收已习得的主修;辅修/秘术/野 id 都不能占主修席', () => {
    const c = useCultivationStore()
    c.learn('s_tuna')
    c.learn('m_taixuan')
    c.equipMain('m_taixuan')
    expect(c.mainGongfa).toBe('m_taixuan')
    c.equipMain('s_tuna')
    c.equipMain('x_not_a_gongfa')
    expect(c.mainGongfa, '拒绝后主修席保持原值').toBe('m_taixuan')
  })

  it('toggleSub:主修/未习得/野 id 不能占辅修席,满槽与坏槽数也不放行', () => {
    const c = useCultivationStore()
    c.learn('m_taixuan')
    c.learn('s_tuna')
    c.learn('s_lianti')
    expect(c.toggleSub('m_taixuan', 2), '主修不得同时占辅修席').toBe(false)
    expect(c.toggleSub('x_not_a_gongfa', 2)).toBe(false)
    expect(c.toggleSub('s_tuna', 0), '没有辅修槽时不能装').toBe(false)
    expect(c.toggleSub('s_tuna', Number.NaN), '坏槽数不能当成无上限').toBe(false)
    expect(c.toggleSub('s_tuna', 1)).toBe(true)
    expect(c.toggleSub('s_lianti', 1), '槽满不得再塞').toBe(false)
    expect(c.subGongfa).toEqual(['s_tuna'])
  })
})

describe('辅修槽位约束:超出预算的伴生功法不白给(gongfaMods 与装配页同口径)', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('藏书楼缩水、槽位变少后,超槽辅修词条不再生效(选中列表保留,槽位恢复自动回来)', () => {
    const player = usePlayerStore()
    const cul = useCultivationStore()
    const dongfu = useDongfuStore()

    // 藏书楼 3 级 → 辅修槽位 2(1 + floor(3/3))
    dongfu.setLevel('library', 3)
    expect(dongfu.subGongfaSlots).toBe(2)

    cul.learn('s_tuna') // cultivationSpeed
    cul.learn('s_lianti') // maxHpPct
    expect(cul.toggleSub('s_tuna', 2)).toBe(true)
    const hpBeforeLianti = modOf(player.finalStats.mods, 'maxHpPct') // s_lianti 加入前的基准
    expect(cul.toggleSub('s_lianti', 2)).toBe(true)
    expect(cul.subGongfa).toEqual(['s_tuna', 's_lianti'])

    const speedFull = modOf(player.finalStats.mods, 'cultivationSpeed')
    const hpFull = modOf(player.finalStats.mods, 'maxHpPct')
    expect(speedFull, '满槽时两门都该生效').toBeGreaterThan(0)
    expect(hpFull, '满槽时两门都该生效').toBeGreaterThan(hpBeforeLianti)

    // 藏书楼 0 级 → 槽位 1
    dongfu.setLevel('library', 0)
    expect(dongfu.subGongfaSlots).toBe(1)
    expect(cul.subGongfa, '槽位缩水不抹掉玩家的选择').toHaveLength(2)

    expect(modOf(player.finalStats.mods, 'cultivationSpeed'), '槽内首门仍生效').toBeGreaterThan(0)
    expect(modOf(player.finalStats.mods, 'maxHpPct'), '超槽辅修不得再白给词条').toBeCloseTo(hpBeforeLianti, 6)
  })
})

describe('悟道分支:选择随转世保留,加成只随满级且装配生效', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('转世落回一层:分支选择还在,但满级专属词条不再白给', () => {
    const c = useCultivationStore()
    c.learn('m_taixuan')
    const max = gongfaMaxLevel(gongfaDef('m_taixuan')!)
    while ((c.learned.m_taixuan ?? 0) < max) c.upgrade('m_taixuan')
    expect(c.chooseBranch('m_taixuan', 'b_taixuan_sha')).toBe(true)
    expect(c.gongfaMods.attackPct, '满级装配时应吃到分支').toBeCloseTo(0.1, 6)

    c.learned = { m_taixuan: 1 }
    expect(c.gongfaBranch.m_taixuan, '分支选择是永久记忆').toBe('b_taixuan_sha')
    expect(c.gongfaMods.attackPct, '未重新修满前不兑现满级分支').toBeUndefined()
  })

  it('满级但被换下主修席:分支词条随装配失效,换回后恢复', () => {
    const c = useCultivationStore()
    c.learn('m_taixuan')
    c.learn('m_qingmu')
    const max = gongfaMaxLevel(gongfaDef('m_taixuan')!)
    while ((c.learned.m_taixuan ?? 0) < max) c.upgrade('m_taixuan')
    c.chooseBranch('m_taixuan', 'b_taixuan_sha')
    c.equipMain('m_qingmu')
    expect(c.gongfaMods.attackPct, '未装配的功法分支不该进属性').toBeUndefined()
    c.equipMain('m_taixuan')
    expect(c.gongfaMods.attackPct, '重新装配后分支恢复').toBeCloseTo(0.1, 6)
  })

  it('辅修超出藏书楼槽位预算:分支词条与功法本体一起失效', () => {
    const c = useCultivationStore()
    const dongfu = useDongfuStore()
    dongfu.setLevel('library', 3) // 2 个辅修槽
    c.learn('s_tuna')
    c.learn('s_lianti')
    const max = gongfaMaxLevel(gongfaDef('s_tuna')!)
    while ((c.learned.s_tuna ?? 0) < max) c.upgrade('s_tuna')
    c.chooseBranch('s_tuna', 'b_tuna_mian')
    c.toggleSub('s_tuna', 2)
    c.toggleSub('s_lianti', 2)
    expect(c.gongfaMods.qiRegen, '槽内满级辅修应吃分支').toBeCloseTo(0.06, 6)

    dongfu.setLevel('library', 0) // 1 个辅修槽,s_tuna 超席
    // 不带 qiRegen 的辅修占住唯一席位,分支残留才可判
    c.toggleSub('s_lianti', 1)
    c.subGongfa = ['s_lianti', 's_tuna']
    expect(c.gongfaMods.qiRegen, '超席后分支词条不得残留').toBeUndefined()
  })
})

describe('副席:辅修与秘术各算各的账(秘术自成一席,不挤占辅修席)', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('藏经阁 0 级(一席辅修)时,秘术仍挂得上且词条生效', () => {
    const cul = useCultivationStore()
    const dongfu = useDongfuStore()
    expect(dongfu.subGongfaSlots, '这条判据以「只有一席辅修」为前提').toBe(1)

    cul.learn('s_tuna')
    cul.learn('x_tianyan')
    expect(cul.toggleSub('s_tuna', dongfu.subGongfaSlots)).toBe(true)
    expect(cul.toggleSub('x_tianyan', dongfu.subGongfaSlots), '旧账法在这里返回 false').toBe(true)
    expect(cul.subGongfa).toEqual(['s_tuna', 'x_tianyan'])
    expect(modOf(cul.gongfaMods, 'cultivationSpeed'), '辅修词条在').toBeGreaterThan(0)
    expect(modOf(cul.gongfaMods, 'luck'), '秘术词条也在').toBeGreaterThan(0)

    // 同门类再加一本仍被挡在门外
    cul.learn('s_lianti')
    expect(cul.toggleSub('s_lianti', dongfu.subGongfaSlots)).toBe(false)
    expect(cul.subGongfa).not.toContain('s_lianti')
  })

  it('卸下秘术只动秘术,辅修仍在席', () => {
    const cul = useCultivationStore()
    cul.learn('s_tuna')
    cul.learn('x_tianyan')
    cul.toggleSub('s_tuna', 1)
    cul.toggleSub('x_tianyan', 1)
    expect(cul.toggleSub('x_tianyan', 1)).toBe(true)
    expect(cul.subGongfa).toEqual(['s_tuna'])
    expect(modOf(cul.gongfaMods, 'luck')).toBe(0)
    expect(modOf(cul.gongfaMods, 'cultivationSpeed')).toBeGreaterThan(0)
  })

  it('秘术那席不随藏经阁缩水:转世/拆楼后仍在席', () => {
    const cul = useCultivationStore()
    const dongfu = useDongfuStore()
    dongfu.setLevel('library', 3)
    cul.learn('s_tuna')
    cul.learn('s_lianti')
    cul.learn('x_tianyan')
    cul.toggleSub('s_tuna', dongfu.subGongfaSlots)
    cul.toggleSub('s_lianti', dongfu.subGongfaSlots)
    cul.toggleSub('x_tianyan', dongfu.subGongfaSlots)
    expect(modOf(cul.gongfaMods, 'maxHpPct')).toBeGreaterThan(0)

    dongfu.setLevel('library', 0)
    expect(cul.subGongfa, '选择不抹掉').toHaveLength(3)
    expect(modOf(cul.gongfaMods, 'maxHpPct'), '第二本辅修下席').toBe(0)
    expect(modOf(cul.gongfaMods, 'luck'), '秘术不受影响').toBeGreaterThan(0)
  })
})

// === 变异扫描补网:坏值守卫 ===
import * as MUT_cultivation from '@/stores/cultivation'
describe('变异扫描补网 · 坏值守卫', () => {
  it('漏网点 cultivation.ts:18 的坏值守卫', () => { setActivePinia(createPinia()); expect(MUT_cultivation.gongfaModsAt('nonexistent_gongfa', 1)).toEqual({}) })
})
