/** 区域镇压:对某区域形成绝对优势后,该区域退出主动玩法,转为被动收益源。 */

import { usePlayerStore } from '@/stores/player'
import { useResourcesStore } from '@/stores/resources'
import { regionDef } from '@/data/regions'
import { herbGradeOfMajor, HERB_GRADE_SHORT } from '@/data/herbGrades'
import type { HerbGrade } from '@/data/herbGrades'
import { stoneByTier } from '@/core/formulas'
import { acquireEquipment } from '@/core/loot'
import { mintDrops } from '@/core/lootClaim'
import type { LootClaimCtx } from '@/core/lootGrant'
import { rng, type RandomService } from '@/utils/random'
import { gnZero, add, isZero, mulN, gn } from '@/utils/gnum'
import { formatGN } from '@/utils/format'
import type { GNum, QualityId, RegionRecall } from '@/types'
import { equipmentTemplate } from '@/data/equipment'
import { deriveProsperity, prosperityYieldMult, regionReviveClock, regionWinsOfThisLife, REVIVE_AFTER_HOURS } from './worldMemory'
import { settleRegionRevivals } from './regionRevival'
import { AGE_YEARS_PER_HOUR } from '@/data/constants'

/** 区域统计数据(指数移动平均) */
export interface RegionStats {
  /** 只记胜场:在线 `runBattle` 的 `updateRegionStats` 位于 `if (result.win)` 内。字段名沿用旧档 */
  totalFights: number
  avgRounds: number          // 指数移动平均回合数
  avgDamageTakenPct: number  // 指数移动平均受伤百分比
  /**
   * 连胜计数,**只写不读**。
   *
   * 写入点:`updateRegionStats`(胜 +1、败归零)、`applyRegionWinBatch`(批量加净胜数)、
   * `resetRegionStats`/`unsuppressRegion`(归零)。读取点:全仓为零 ——
   * 镇压判据只用 `totalFights` / `avgRounds` / `avgDamageTakenPct` 三条,
   * 兴衰用 `regionWins`(只记本世胜场),都不看这一栏。
   *
   * 留着的原因是它已经写进所有老存档,删字段要连带改 sanitize 与若干断言;
   * 而「留着」不产生任何行为差异。若将来要做「连胜加成」可直接取用,
   * 届时别忘了把这条注释一起删掉。
   */
  consecutiveWins: number
  lastUpdateAt: number
  /**
   * 战绩所属世号,与 `player.suppressLife` 同一把世号。
   * 战绩跨世保留,镇压判据只认本世战绩(否则新世打赢一场即按旧世战绩自动重新镇压);
   * 老档无此栏按当前世认(不追溯没收)。
   */
  life?: number
}

/** 镇压判定阈值;界面规则说明同源 */
export const SUPPRESS_THRESHOLDS = {
  minWins: 20,                // 最少胜场(败场不计)
  maxAvgRounds: 3,            // 平均回合数上限
  maxAvgDamageTaken: 0.10,    // 平均受伤百分比上限
}

/** 镇压收益(每小时基础倍率) */
const SUPPRESS_YIELD_PER_HOUR = {
  stoneMultiplier: 150,       // 灵石倍率
  equipmentChance: 0.4,       // 装备期望件数/时
}

/** 镇守道韵:每镇压一区,修为按挂机修速 +8%;封顶 +40%(5 区) */
export const SUPPRESS_EXP_PER_REGION = 0.08
export const SUPPRESS_EXP_MAX = 0.4

// 装备运气公式的真身收在 suppressLuck(零依赖单点):lootGrant 打 Node bundle 时只取纯公式,
// 不经由本模块拖进 loot → cloud 的浏览器链路。此处再导出保住旧引用面。
export { SUPPRESS_EQUIP_LUCK_CAP, SUPPRESS_EQUIP_LUCK_PER_DAY, suppressionEquipmentLuck } from './suppressLuck'

/** 镇守道韵倍率:乘在挂机曲线(cultPerSec × 时长)上,与境界无关 */
export function suppressionExpRate(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0
  return Math.min(count * SUPPRESS_EXP_PER_REGION, SUPPRESS_EXP_MAX)
}

/**
 * 地界物产:灵石之外的次级产出。
 * 按标签优先表顺序逐条匹配(与地界自身标签顺序无关);产量随层级线性放大,不走灵石的指数口径。
 */
type SuppressResource = 'herb' | 'ore' | 'page' | 'dust'

const YIELD_BY_TAG: { tag: string; resource: SuppressResource; perHour: number }[] = [
  { tag: 'forest', resource: 'herb', perHour: 6 },
  { tag: 'water', resource: 'herb', perHour: 5 },
  { tag: 'ice', resource: 'herb', perHour: 4 },
  { tag: 'fire', resource: 'ore', perHour: 4 },
  { tag: 'thunder', resource: 'ore', perHour: 3 },
  { tag: 'mountain', resource: 'ore', perHour: 3 },
  { tag: 'ruin', resource: 'page', perHour: 2 },
  { tag: 'sword', resource: 'page', perHour: 2 },
  { tag: 'dark', resource: 'dust', perHour: 2 },
  { tag: 'sky', resource: 'dust', perHour: 2 },
  { tag: 'immortal', resource: 'dust', perHour: 3 },
  { tag: 'god', resource: 'page', perHour: 3 },
  { tag: 'chaos', resource: 'dust', perHour: 4 }
]

const RESOURCE_NAMES: Record<SuppressResource, string> = {
  herb: '灵草',
  ore: '玄铁',
  page: '功法残页',
  dust: '器灵尘'
}

/** 某地界的物产(无匹配标签则无次级产出) */
export function suppressYield(regionId: string): { id: SuppressResource; name: string; perHour: number } | null {
  const region = regionDef(regionId)
  if (!region) return null
  const hit = YIELD_BY_TAG.find(y => region.eventTags.includes(y.tag))
  if (!hit) return null
  const perHour = Math.round(hit.perHour * (1 + region.tier * 0.15))
  // 灵草名带品阶:结算按 region.minRealm 的品入账;其余物产无品
  const name =
    hit.resource === 'herb'
      ? `${HERB_GRADE_SHORT[herbGradeOfMajor(region.minRealm)]}灵草`
      : RESOURCE_NAMES[hit.resource]
  return { id: hit.resource, name, perHour }
}

/** 判定玩家是否已镇压某区域:胜 ≥20 场、平均回合 ≤3、平均受伤 ≤10%(只数胜场) */
export function checkSuppression(player: ReturnType<typeof usePlayerStore>, regionId: string): boolean {
  if (player.suppressedRegions.includes(regionId)) return false

  const p = suppressionProgress(player.regionStats[regionId], currentLifeOf(player))
  return p.winsOk && p.roundsOk && p.damageOk
}

/** 此刻的世号:`suppressLife` 落笔镇压时才盖章,未镇压过时为哨兵 −1,不能当世号读 */
export function currentLifeOf(player: ReturnType<typeof usePlayerStore>): number {
  return player.suppressLife >= 0 ? player.suppressLife : player.reincarnation.count
}

/**
 * 镇压资格进度:三条判据各差多少,供界面指出未达标项。
 * `wins` 读 `RegionStats.totalFights`(只记胜场);离线败场写进地界账会给挂机开出镇压捷径。
 */
export interface SuppressionProgress {
  wins: number
  needWins: number
  /** 指数移动平均回合数;无战绩时为 Infinity */
  avgRounds: number
  maxAvgRounds: number
  /** 指数移动平均受伤百分比(0~1);无战绩时为 1 */
  avgDamagePct: number
  maxAvgDamagePct: number
  winsOk: boolean
  roundsOk: boolean
  damageOk: boolean
  /** 是否已有战绩 */
  hasStats: boolean
  /** 三条判据是否全部满足(不含「是否已镇压」) */
  qualified: boolean
}

export function suppressionProgress(
  stats: RegionStats | undefined,
  life?: number
): SuppressionProgress {
  // 只认本世战绩;无世号(老档、未传 life、哨兵 <0)按本世认,不追溯没收
  const knownLife = life !== undefined && life >= 0 ? life : undefined
  const fromThisLife = knownLife === undefined || stats?.life === undefined || stats.life < 0 || stats.life === knownLife
  const src = fromThisLife ? stats : undefined
  const wins = Math.max(0, src?.totalFights ?? 0)
  const hasStats = wins > 0
  const avgRounds = src ? src.avgRounds : Number.POSITIVE_INFINITY
  const avgDamagePct = src ? src.avgDamageTakenPct : 1
  const winsOk = wins >= SUPPRESS_THRESHOLDS.minWins
  const roundsOk = avgRounds <= SUPPRESS_THRESHOLDS.maxAvgRounds
  const damageOk = avgDamagePct <= SUPPRESS_THRESHOLDS.maxAvgDamageTaken
  return {
    wins,
    needWins: SUPPRESS_THRESHOLDS.minWins,
    avgRounds,
    maxAvgRounds: SUPPRESS_THRESHOLDS.maxAvgRounds,
    avgDamagePct,
    maxAvgDamagePct: SUPPRESS_THRESHOLDS.maxAvgDamageTaken,
    winsOk,
    roundsOk,
    damageOk,
    hasStats,
    qualified: winsOk && roundsOk && damageOk
  }
}

/** 某地界镇压每小时速率(灵石 + 物产);界面与结算同口径 */
export interface SuppressRate {
  stonePerHour: GNum
  resource: { id: SuppressResource; name: string; perHour: number } | null
}

/** 镇守道韵文案,与结算同走 `suppressionExpRate`;单位是修速倍率,不是绝对点数 */
export function suppressDaoText(count: number): string {
  const rate = suppressionExpRate(count)
  if (rate <= 0) return '—'
  return `修为 +${Math.round(rate * 100)}%/时`
}

/** 某地界基础镇压速率(未乘兴衰系数);速率只此一份实现 */
export function suppressRateFor(regionId: string): SuppressRate | null {
  const region = regionDef(regionId)
  if (!region) return null
  return {
    stonePerHour: stoneByTier(region.tier, SUPPRESS_YIELD_PER_HOUR.stoneMultiplier),
    resource: suppressYield(regionId)
  }
}

/** 镇压产出行文案(灵石/时 · 物产,乘兴衰系数);界面与「镇压达成」回执共用 */
export function suppressRateLine(regionId: string, prosperity: RegionRecall['prosperity']): string {
  const rate = suppressRateFor(regionId)
  if (!rate) return '—'
  const mult = prosperityYieldMult(prosperity)
  const stone = `${formatGN(mulN(rate.stonePerHour, mult))}灵石/时`
  if (!rate.resource) return stone
  const perHour = Math.max(1, Math.round(rate.resource.perHour * mult))
  return `${stone} · ${rate.resource.name}${perHour}/时`
}

/** 镇压被动收益累计;GameEngine 每 tick 结算,也供离线结算展示 */
export interface SuppressedYield {
  stone: GNum
  /** 镇守道韵折算的修为点数 */
  expGain: GNum
  equipment: { name: string; quality: QualityId; recycled?: boolean; uid?: string }[]
  /** 化尘所得器灵尘(自动回收/满包化尘/腾位旧件;acquireEquipment 记账) */
  recycledDust: number
  /** 物产累计;灵草按品分账,grade 标明品阶 */
  resources: { id: SuppressResource; name: string; amount: number; grade?: HerbGrade }[]
  /** 本段妖气复聚的地界(core/regionRevival);归来卷轴据此入账 */
  revived: string[]
  /** 本段被妖气复聚松开的镇压(资格仍在,收益停下);与 `revived`(首领复出)分开记 */
  loosened: string[]
}

/**
 * @param dt 本段时长(秒);收益按它结(离线受洞府离线上限约束,见 offline.ts)
 * @param service 可注入随机源
 * @param worldAt 本段结束时世界推进到的时刻(毫秒),默认此刻;妖气复聚按它判,不受离线上限截断
 * 在线路径两个时刻相同(`gameNow()`)
 */
export async function settleSuppressedRegions(
  dt: number,
  service: RandomService = rng,
  worldAt: number = Date.now(),
  /** 离线整段结算传 true:只发材料/修为,灵石收益不出账(与在线同源的产出公式仍在,仅不入囊) */
  noStone = false
): Promise<SuppressedYield | null> {
  const sec = Number.isFinite(dt) && dt > 0 ? dt : 0
  /*
   * 重入闸:engine 每 tick 都会调,签发在途时跳过本次。**跳过的时长要攒着**,不能只 return:
   * 签一次要等一次网络往返,慢的时候连挡好几 tick,每秒丢一秒;离线那次被挡更是整段归零。
   * 攒到下一次成功结算时并进去;上限取离线最长档(72h),防止签发长期卡死把 dt 堆成天文数。
   */
  if (settlingSuppress) {
    pendingSuppressSec = Math.min(MAX_PENDING_SUPPRESS_SEC, pendingSuppressSec + sec)
    return null
  }
  const total = Math.min(MAX_PENDING_SUPPRESS_SEC, pendingSuppressSec + sec)
  pendingSuppressSec = 0
  settlingSuppress = true
  try {
    return await settleSuppressedRegionsInner(total, service, worldAt, noStone)
  } catch (err) {
    // 结算抛错时这段时长还没兑现,退回去等下一次;engine 的 tickSafe 会兜住异常
    pendingSuppressSec = Math.min(MAX_PENDING_SUPPRESS_SEC, pendingSuppressSec + total)
    throw err
  } finally {
    settlingSuppress = false
  }
}

let settlingSuppress = false
/** 重入闸挡下的累计秒数(见上) */
let pendingSuppressSec = 0
const MAX_PENDING_SUPPRESS_SEC = 72 * 3600

async function settleSuppressedRegionsInner(
  dt: number,
  service: RandomService = rng,
  worldAt: number = Date.now(),
  noStone = false
): Promise<SuppressedYield | null> {
  const player = usePlayerStore()
  const resources = useResourcesStore()

  const total: SuppressedYield = {
    stone: gnZero(),
    expGain: gnZero(),
    equipment: [],
    recycledDust: 0,
    resources: [],
    revived: [],
    loosened: []
  }
  /** 各镇压区的装备签发上下文,尾部并账一次要齐 */
  const suppressEquipCtxs: LootClaimCtx[] = []
  /*
   * `now` 认参数 `worldAt`,**不另读 `Date.now()`**。
   *
   * 这个函数已经有两个时刻在跑:收益段起点由 `worldAt - dt` 倒推、复聚按 `worldAt` 判。
   * 再单独取一次真实时钟,会让 `deriveProsperity` 的 `heldHours` / `idleHours`
   * 按另一个时刻算 —— 离线结算传进来的是 `nowMs`(可能是过去时刻),两个时钟一错开,
   * 繁荣度就判错档,收益倍率随之偏。
   *
   * 实测:镇压起于 10 小时前,`worldAt` 取那一刻 → 繁荣度 stable;
   * 同一份状态换成真实时钟(晚 100 小时)算 → flourish。倍率 1.05 → 1.1。
   */
  const now = worldAt

  // 本段起点(由终点倒推),复聚边界用
  const from = worldAt - dt * 1000
  const active = [...new Set(player.suppressedRegions)]
  // 无镇压仍要跑复聚:已靖平未镇压的地界也会到钟;两样都没有才返回 null
  if (active.length === 0) {
    const revival = settleRegionRevivals(worldAt)
    total.revived = revival.returned
    total.loosened = revival.loosened
    return total.revived.length + total.loosened.length > 0 ? total : null
  }

  /** 某片本段内镇压仍生效的秒数:收益只结到复聚那一刻,越界部分不计 */
  const heldSecOf = (regionId: string): number => {
    const clock = regionReviveClock(regionId)
    if (!(clock > 0)) return dt
    const remain = (clock + REVIVE_AFTER_HOURS * 3600_000 - from) / 1000
    return Math.max(0, Math.min(dt, remain))
  }

  /*
   * ---- 镇守道韵:按「总速率封顶」摊到各区 ----
   * 单位是「挂机产出的百分比」:界面报「修为 +8%/时」,指这一小时按挂机所得的 8% 另结。
   * 故取 cultPerSec × 秒数 × 倍率 —— 除以 3600 会把「一小时」算成「一秒」的量(少 3600 倍)。
   * 逐区各发 8% 时第 6 区起越过封顶(7 区实得 56%);摊成「总速率 ÷ 区数」后:
   * 5 区以内与旧口径逐字相同,6 区起总量停在 40%;某区提前复聚只少自己的那份。
   */
  const perRegionRate = active.length > 0 ? suppressionExpRate(active.length) / active.length : 0
  for (const regionId of active) {
    const heldSec = heldSecOf(regionId)
    if (heldSec <= 0) continue
    const expGain = mulN(gn(player.cultPerSec), perRegionRate * heldSec)
    if (isZero(expGain)) continue
    player.gainExp(expGain)
    total.expGain = add(total.expGain, expGain)
  }

  for (const regionId of active) {
    const region = regionDef(regionId)
    if (!region) continue
    const heldSec = heldSecOf(regionId)
    if (heldSec <= 0) continue
    const hours = heldSec / 3600

    const recall = deriveProsperity({
      // 与界面(`regionRecallFor`)同一把尺:只认本世胜场,不读 `totalFights`
      totalWins: regionWinsOfThisLife(player, regionId),
      hasSuppressed: true,
      suppressedAt: player.suppressedSince[regionId],
      lastActivityAt: player.regionStats[regionId]?.lastUpdateAt ?? now,
      now
    })
    const yieldMult = prosperityYieldMult(recall.prosperity)

    const stoneYield = stoneByTier(region.tier, SUPPRESS_YIELD_PER_HOUR.stoneMultiplier * hours * yieldMult)
    if (!noStone) {
      resources.addStone(stoneYield)
      total.stone = add(total.stone, stoneYield)
    }

    const yieldDef = suppressYield(regionId)
    if (yieldDef) {
      // 零头按区域攒进 suppressFrac,够一件才入账;逐 tick floor 会让在线产出恒为 0
      const amount = player.takeSuppressResource(regionId, yieldDef.perHour * hours * yieldMult)
      if (amount > 0) {
        if (yieldDef.id === 'herb') {
          // 灵草按品分账:同品聚一行
          const grade = herbGradeOfMajor(region.minRealm)
          resources.addHerb(grade, amount)
          const row = total.resources.find(r => r.id === 'herb' && r.grade === grade)
          if (row) row.amount += amount
          else total.resources.push({ id: 'herb', name: `${HERB_GRADE_SHORT[grade]}灵草`, amount, grade })
        } else {
          resources.addSmall(yieldDef.id, amount)
          const row = total.resources.find(r => r.id === yieldDef.id)
          if (row) row.amount += amount
          else total.resources.push({ id: yieldDef.id, name: yieldDef.name, amount })
        }
      }
    }

    // 装备按期望件数结算(整数件 + 零头概率);单次概率判定在 hours>2.5 时恒真,长时离线会少掉。
    // 数量账本留在客户端(可注入随机源,spec 钉确定性);签发侧按 SUPPRESS_COUNT_CAP 钳再生成
    const equipChance = SUPPRESS_YIELD_PER_HOUR.equipmentChance * hours
    // 零头走同一可注入随机源,不裸调 Math.random:rng 构造时已抓走原函数,测试 mock 不到
    const equipCount = Math.floor(equipChance) + (service.chance(equipChance - Math.floor(equipChance)) ? 1 : 0)
    if (equipCount > 0) {
      suppressEquipCtxs.push({
        src: 'suppress',
        tier: region.tier,
        count: equipCount,
        since: player.suppressedSince[regionId] ?? 0
      })
    }
  }

  // 装备签发:上下文并账一次要齐;逐件入包(免刷屏),入包与否都列,腾位化尘也要记
  const granted = await mintDrops(suppressEquipCtxs)
  for (const equip of granted) {
    const res = acquireEquipment(equip, { quiet: true })
    total.equipment.push({
      name: equipmentTemplate(equip.templateId)?.name ?? '未知',
      quality: equip.quality,
      recycled: !res.bagged,
      uid: res.bagged ? equip.uid : undefined
    })
    total.recycledDust += res.dust
  }

  // 复聚须在收益结清之后:先跑会在开头松开镇压,整段收益归零
  const revival = settleRegionRevivals(worldAt)
  total.revived = revival.returned
  total.loosened = revival.loosened

  return total
}

// ============ 区域凭吊叙事 ============

/** 凭吊触发概率 */
export const MEMORIAL_CHANCE = 0.04

/** 进入已镇压区域时低概率触发的凭吊叙事;纯文案,无奖励无属性 */
export function memorialLine(
  regionId: string,
  player: ReturnType<typeof usePlayerStore>,
  now: number = Date.now()
): string | null {
  const since = player.suppressedSince[regionId]
  if (since === undefined) return null
  const region = regionDef(regionId)
  if (!region) return null
  // 与寿元同一把尺:现实 1 小时 = AGE_YEARS_PER_HOUR 岁
  const years = Math.max(1, Math.floor(((now - since) / 3_600_000) * AGE_YEARS_PER_HOUR))
  return [
    `行至${region.name},山道两侧立着两块石碑,一块刻着你的道号,另一块是空的。`,
    `你镇压此地已逾${years}载,妖邪至今不敢再聚。`,
    `守道的山民见你,愣了愣,拱手道:「是你。」`
  ].join('')
}
