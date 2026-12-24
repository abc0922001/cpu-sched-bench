import type {
  RawSimMetrics,
  ScoreBreakdown,
  SoCProfile,
  WorkloadTier,
} from '../sim/types';
import { computeFramePacingMadMs, computeJankDensity, quantile } from './metrics';

export const SCORE_WEIGHTS = {
  fluency: 35.0,
  fluencyJank: 25.0,
  fluencyPacing: 10.0,
  thermal: 30.0,
  thermalExcursion: 18.0,
  thermalThrottle: 12.0,
  efficiency: 20.0,
  efficiencyEnergyPerWork: 14.0,
  efficiencyIdleWaste: 6.0,
  speed: 15.0,
  speedBurstLatency: 9.0,
  speedBgThroughput: 6.0,
} as const;

export const JANK_KNEE_OPTION_A: Readonly<Record<WorkloadTier, number>> = {
  light: 0.008,
  medium: 0.015,
  heavy: 0.035,
  extreme: 0.06,
};

export const CROSS_SCENARIO_DAMPING_DEFAULTS = {
  tauFluency: 0.55,
  alphaFluency: 0.42,
  tauThermal: 0.55,
  alphaThermal: 0.38,
} as const;

function clamp(v: number, min: number, max: number): number {
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/**
 * 方案 A（Phase 1 預設）：依四級負載膝點 J_0(tier) 的連續指數平滑衰減。
 */
export function computeJankScoreOptionA(jankDensity: number, tier: WorkloadTier): number {
  const j0 = JANK_KNEE_OPTION_A[tier];
  const j = Math.max(0, jankDensity);
  return SCORE_WEIGHTS.fluencyJank * Math.exp(-Math.pow(j / j0, 1.15));
}

/**
 * 方案 B（校準對照組）：全負載共用 J_0 = 0.020，J > 0.05 後轉為對數長尾平滑衰減。
 */
export function computeJankScoreOptionB(jankDensity: number): number {
  const j = Math.max(0, jankDensity);
  const knee = 0.02;
  const pivot = 0.05;
  if (j <= pivot) {
    return SCORE_WEIGHTS.fluencyJank * Math.exp(-Math.pow(j / knee, 1.1));
  }
  const valueAtPivot = Math.exp(-Math.pow(pivot / knee, 1.1));
  const tailDecay = 1 / (1 + 1.4 * Math.log1p((j - pivot) / 0.05));
  return SCORE_WEIGHTS.fluencyJank * valueAtPivot * tailDecay;
}

/**
 * 估算該 SoC 理論甜蜜點動態單位能耗 (mJ / workUnit)，單位與 totalEnergyMj 一致。
 */
export function computeSoCBreferenceEnergyPerWorkMj(soc: SoCProfile): number {
  let best = Infinity;
  for (const cl of soc.clusters) {
    for (const opp of cl.opps) {
      const workRatePerMs = (opp.freqMhz / 1000) * cl.ipcFactor;
      const dynMjPerMs = opp.dynamicPowerMw / 1000;
      const mjPerWork = dynMjPerMs / Math.max(1e-6, workRatePerMs);
      if (mjPerWork < best) best = mjPerWork;
    }
  }
  return Number.isFinite(best) ? best : 0.25;
}

/**
 * 計算整顆 SoC 在給定時長與完成工作量下的理想理論能耗下界 (mJ)：
 * 25°C 最低 OPP 電壓之不可避免靜態/待機底耗 + 最佳動態單位能耗 × 完成總量。
 */
export function computeSoCIdealEnergyMj(
  soc: SoCProfile,
  durationMs: number,
  totalWorkUnitsCompleted: number,
): number {
  let baseStaticPowerMw = 0;
  for (const cl of soc.clusters) {
    const minOpp = cl.opps[0]!;
    const nomOpp = cl.opps[Math.floor(cl.opps.length * 0.65)] ?? cl.opps[cl.opps.length - 1]!;
    const vRatio = Math.max(0.5, minOpp.voltageMv / Math.max(1, nomOpp.voltageMv));
    const minLeakMw = cl.leakageBaseMw * Math.pow(vRatio, 1.5);
    baseStaticPowerMw += cl.coreCount * (cl.idlePowerMw + minLeakMw);
  }
  const floorEnergyMj = (baseStaticPowerMw * Math.max(0, durationMs)) / 1000;
  const dynRefMjPerWork = computeSoCBreferenceEnergyPerWorkMj(soc);
  return floorEnergyMj + Math.max(0, totalWorkUnitsCompleted) * dynRefMjPerWork;
}

function combineWeightedSubScores(
  dimensionMax: number,
  parts: readonly { score01: number; weight: number; hasSample: boolean }[],
): number {
  let activeWeightSum = 0;
  let weightedVal = 0;
  for (const p of parts) {
    if (p.hasSample) {
      activeWeightSum += p.weight;
      weightedVal += clamp(p.score01, 0, 1) * p.weight;
    }
  }
  if (activeWeightSum <= 0) {
    // 整維度無樣本時給予中性滿分
    return dimensionMax;
  }
  return dimensionMax * (weightedVal / activeWeightSum);
}

/** 各負載等級典型非幀互動突發工作量（供 S_burst_lat 相對 SoC 基準完成時間正規化） */
export const TYPICAL_BURST_WORK_UNITS: Readonly<Record<WorkloadTier, number>> = {
  light: 10,
  medium: 17,
  heavy: 22,
  extreme: 28,
};

/**
 * 計算該 SoC 單一最高效能核心在最高 OPP 下完成典型互動突發的理論基準時間 (ms)。
 */
export function computeSoCRefBurstMs(soc: SoCProfile, tier: WorkloadTier): number {
  let maxRatePerMs = 0;
  for (const cl of soc.clusters) {
    const maxOpp = cl.opps[cl.opps.length - 1]!;
    const rate = (maxOpp.freqMhz / 1000) * cl.ipcFactor;
    if (rate > maxRatePerMs) maxRatePerMs = rate;
  }
  const work = TYPICAL_BURST_WORK_UNITS[tier];
  return work / Math.max(0.5, maxRatePerMs);
}

/**
 * 單場景 100 分制去重評分（不套用跨場景阻尼，保留單一極限場景區分度）。
 * 正式採用方案 A；方案 B 保留作為對照欄位。
 */
export function scoreSimulation(
  metrics: RawSimMetrics,
  soc: SoCProfile,
  tier: WorkloadTier,
): ScoreBreakdown {
  const sortedFrames = metrics.frames.map((f) => f.frameTimeMs).sort((a, b) => a - b);
  const { jankDensity, dropRate, maxStreak } = computeJankDensity(metrics.frames);
  const { pacingMadMs, pairCount, coverageRatio } = computeFramePacingMadMs(metrics.frames);

  // 1. 流暢 Fluency (35.0 = 25.0 + 10.0)
  const jankScoreA01 = computeJankScoreOptionA(jankDensity, tier) / SCORE_WEIGHTS.fluencyJank;
  const jankScoreB01 = computeJankScoreOptionB(jankDensity) / SCORE_WEIGHTS.fluencyJank;
  // 僅於未掉幀幀對計算 MAD(Δft)，並乘上有效幀對覆蓋率防刷分
  const rawPacing01 = Math.exp(-Math.pow(Math.max(0, pacingMadMs - 0.15) / 2.1, 1.25));
  const pacingScore01 = rawPacing01 * coverageRatio;

  const fluency = combineWeightedSubScores(SCORE_WEIGHTS.fluency, [
    { score01: jankScoreA01, weight: SCORE_WEIGHTS.fluencyJank, hasSample: metrics.frames.length > 0 },
    // hasSample 使用 total pairCount（而非 okPairCount），確保 100% 掉幀時得 0 分而非重分配拿滿分
    { score01: pacingScore01, weight: SCORE_WEIGHTS.fluencyPacing, hasSample: pairCount > 0 },
  ]);
  const fluencyOptionB = combineWeightedSubScores(SCORE_WEIGHTS.fluency, [
    { score01: jankScoreB01, weight: SCORE_WEIGHTS.fluencyJank, hasSample: metrics.frames.length > 0 },
    { score01: pacingScore01, weight: SCORE_WEIGHTS.fluencyPacing, hasSample: pairCount > 0 },
  ]);

  // 2. 溫控 Thermal (30.0 = 18.0 + 12.0)
  // S_excursion：持續高溫越界積分；S_throttle：重度降頻佔比 (<0.72) 與降頻震盪／斜率（與前者去重）
  const excursion01 = Math.exp(-Math.pow(Math.max(0, metrics.thermalExcursionScoreRaw) / 0.55, 1.25));
  const slewNorm = Math.min(2, Math.max(0, metrics.throttleSlewPerSec) / 0.12);
  const toggleNorm = Math.min(2, Math.max(0, metrics.throttleToggleCount) / 8);
  const throttleInstability =
    Math.max(0, metrics.severeThrottleTicksRatio) * 1.4 +
    slewNorm * 0.35 +
    toggleNorm * 0.25;
  const throttle01 = Math.exp(-Math.pow(throttleInstability / 0.35, 1.15));
  const thermal = combineWeightedSubScores(SCORE_WEIGHTS.thermal, [
    { score01: excursion01, weight: SCORE_WEIGHTS.thermalExcursion, hasSample: true },
    { score01: throttle01, weight: SCORE_WEIGHTS.thermalThrottle, hasSample: true },
  ]);

  // 3. 省電 Efficiency (20.0 = 14.0 + 6.0)
  const idealEnergyMj = computeSoCIdealEnergyMj(
    soc,
    metrics.durationMs,
    metrics.totalWorkUnitsCompleted,
  );
  const actualEnergyPerWork =
    metrics.totalWorkUnitsCompleted > 1e-6
      ? metrics.totalEnergyMj / metrics.totalWorkUnitsCompleted
      : 0;
  const energyRatio = metrics.totalEnergyMj / Math.max(1e-6, idealEnergyMj);
  // ratio ≈ 1.0 接近滿分；超過 1.05 後隨高頻動態與高溫漏電浪費平滑衰減
  const energyScore01 = clamp(Math.exp(-Math.max(0, energyRatio - 1.05) * 0.55), 0, 1);
  const idleWasteScore01 = Math.exp(-Math.pow(Math.max(0, metrics.idleHighFreqWasteRatio) / 0.18, 1.2));

  const efficiency = combineWeightedSubScores(SCORE_WEIGHTS.efficiency, [
    {
      score01: energyScore01,
      weight: SCORE_WEIGHTS.efficiencyEnergyPerWork,
      hasSample: metrics.totalWorkUnitsCompleted > 0,
    },
    { score01: idleWasteScore01, weight: SCORE_WEIGHTS.efficiencyIdleWaste, hasSample: true },
  ]);

  // 4. 速度 Speed (15.0 = 9.0 + 6.0) — 相對該 SoC 理論單核基準完成時間正規化，且不含前台幀時間
  const sortedBursts = [...metrics.burstLatenciesMs].sort((a, b) => a - b);
  const burstP90Ms = quantile(sortedBursts, 0.9);
  const refBurstMs = computeSoCRefBurstMs(soc, tier);
  const burstRatio = sortedBursts.length > 0 ? burstP90Ms / Math.max(0.5, refBurstMs) : 0;
  const burstScore01 = Math.exp(-Math.pow(Math.max(0, burstRatio - 1.15) / 2.2, 1.15));

  const bgThroughputRatio =
    metrics.bgTargetWorkUnits > 0
      ? clamp(metrics.bgCompletedWorkUnits / metrics.bgTargetWorkUnits, 0, 1)
      : 1;
  const bgScore01 =
    tier === 'extreme'
      ? Math.pow(Math.min(1, bgThroughputRatio / 0.55), 0.85)
      : Math.pow(bgThroughputRatio, 0.9);

  const speed = combineWeightedSubScores(SCORE_WEIGHTS.speed, [
    {
      score01: burstScore01,
      weight: SCORE_WEIGHTS.speedBurstLatency,
      hasSample: sortedBursts.length > 0,
    },
    {
      score01: bgScore01,
      weight: SCORE_WEIGHTS.speedBgThroughput,
      hasSample: metrics.bgTargetWorkUnits > 0,
    },
  ]);

  const rawTotal = fluency + thermal + efficiency + speed;
  const rawTotalB = fluencyOptionB + thermal + efficiency + speed;

  return {
    fluency: round1(fluency),
    fluencyJank: round1(jankScoreA01 * SCORE_WEIGHTS.fluencyJank),
    fluencyPacing: round1(pacingScore01 * SCORE_WEIGHTS.fluencyPacing),
    fluencyJankOptionB: round1(jankScoreB01 * SCORE_WEIGHTS.fluencyJank),
    thermal: round1(thermal),
    thermalExcursion: round1(excursion01 * SCORE_WEIGHTS.thermalExcursion),
    thermalThrottle: round1(throttle01 * SCORE_WEIGHTS.thermalThrottle),
    efficiency: round1(efficiency),
    efficiencyEnergyPerWork: round1(energyScore01 * SCORE_WEIGHTS.efficiencyEnergyPerWork),
    efficiencyIdleWaste: round1(idleWasteScore01 * SCORE_WEIGHTS.efficiencyIdleWaste),
    speed: round1(speed),
    speedBurstLatency: round1(burstScore01 * SCORE_WEIGHTS.speedBurstLatency),
    speedBgThroughput: round1(bgScore01 * SCORE_WEIGHTS.speedBgThroughput),
    total: round1(rawTotal),
    totalOptionB: round1(rawTotalB),
    dropRate,
    jankDensity,
    pacingMadMs,
    pacingCoverageRatio: coverageRatio,
    p95FrameMs: quantile(sortedFrames, 0.95),
    p99FrameMs: quantile(sortedFrames, 0.99),
    maxFrameMs: sortedFrames.length > 0 ? sortedFrames[sortedFrames.length - 1]! : 0,
    maxStreak,
    energyPerWorkMj: actualEnergyPerWork,
    burstP90Ms,
    burstRatio,
    bgThroughputRatio,
    isOfficialEligible: metrics.isOfficialEligible,
    sampleCounts: {
      frames: metrics.frames.length,
      pacingPairs: pairCount,
      bursts: sortedBursts.length,
      bgWork: Math.round(metrics.bgCompletedWorkUnits),
    },
  };
}

/**
 * 跨四級場景平滑阻尼函數（僅供彙總分使用，絕不套用於單一極限場景；速度 15 分無否決權）。
 */
export function dampRatio(ratio: number, tau: number, alpha: number): number {
  const r = clamp(ratio, 0, 1);
  if (r >= tau) return 1;
  return 1 - alpha * Math.pow((tau - r) / Math.max(1e-6, tau), 1.6);
}

export function computeCrossScenarioAggregate(
  scores: readonly ScoreBreakdown[],
  damping = CROSS_SCENARIO_DAMPING_DEFAULTS,
): {
  avgFluency: number;
  avgThermal: number;
  avgEfficiency: number;
  avgSpeed: number;
  rawAggregate: number;
  dampingMultiplier: number;
  finalAggregate: number;
  finalAggregateOptionB: number;
} {
  if (scores.length === 0) {
    return {
      avgFluency: 0,
      avgThermal: 0,
      avgEfficiency: 0,
      avgSpeed: 0,
      rawAggregate: 0,
      dampingMultiplier: 1,
      finalAggregate: 0,
      finalAggregateOptionB: 0,
    };
  }
  const n = scores.length;
  const avgFluency = scores.reduce((s, x) => s + x.fluency, 0) / n;
  const avgThermal = scores.reduce((s, x) => s + x.thermal, 0) / n;
  const avgEfficiency = scores.reduce((s, x) => s + x.efficiency, 0) / n;
  const avgSpeed = scores.reduce((s, x) => s + x.speed, 0) / n;
  const rawAggregate = avgFluency + avgThermal + avgEfficiency + avgSpeed;
  const rawAggregateB = scores.reduce((s, x) => s + x.totalOptionB, 0) / n;

  const rF = avgFluency / SCORE_WEIGHTS.fluency;
  const rT = avgThermal / SCORE_WEIGHTS.thermal;
  const dampingMultiplier =
    dampRatio(rF, damping.tauFluency, damping.alphaFluency) *
    dampRatio(rT, damping.tauThermal, damping.alphaThermal);

  return {
    avgFluency: round1(avgFluency),
    avgThermal: round1(avgThermal),
    avgEfficiency: round1(avgEfficiency),
    avgSpeed: round1(avgSpeed),
    rawAggregate: round1(rawAggregate),
    dampingMultiplier,
    finalAggregate: round1(rawAggregate * dampingMultiplier),
    finalAggregateOptionB: round1(rawAggregateB * dampingMultiplier),
  };
}
