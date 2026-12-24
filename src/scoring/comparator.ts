import type { SoCProfile } from '../sim/types';

export interface CrossSoCScoreComparison {
  socId: string;
  socName: string;
  absoluteTotal: number;
  baselineTotal: number; // 該 SoC 在 Balanced 基準下的跨四級總分
  deltaVsBaseline: number; // 相對調度品質分 = absoluteTotal - baselineTotal
  fluency: number;
  thermal: number;
  efficiency: number;
  speed: number;
  rSkinToEnvNomKPerW: number;
  oppDynamicEnergySpreadRatio: number; // 最高 / 最低單核動態 mJ/workUnit 落差倍率
}

export const CROSS_SOC_COMPARISON_NOTE =
  '跨 SoC 比較須同時檢視「晶片硬體能力絕對分」與「相對該晶片 Balanced 基準品質差 (Δ vs. Baseline)」。' +
  '不同晶片具備不同均熱板散熱等級（R_sa_nom）與單核動態能效落差倍率（effEnergyWork 參考值依各晶片最低 OPP 計算，' +
  '例如雙層 P/E 架構的落差倍率高於三叢集中階晶片），因此絕對省電分不可直接跨晶片解讀為硬體優劣。';

export function computeOppDynamicEnergySpreadRatio(soc: SoCProfile): number {
  let minMj = Infinity;
  let maxMj = 0;
  for (const cl of soc.clusters) {
    for (const opp of cl.opps) {
      const rate = (opp.freqMhz / 1000) * cl.ipcFactor;
      const mj = (opp.dynamicPowerMw / 1000) / Math.max(1e-6, rate);
      if (mj < minMj) minMj = mj;
      if (mj > maxMj) maxMj = mj;
    }
  }
  return minMj > 0 && Number.isFinite(minMj) ? maxMj / minMj : 1;
}

export function buildCrossSoCComparison(params: {
  soc: SoCProfile;
  absoluteTotal: number;
  baselineTotal: number;
  fluency: number;
  thermal: number;
  efficiency: number;
  speed: number;
}): CrossSoCScoreComparison {
  const round1 = (v: number): number => Math.round(v * 10) / 10;
  return {
    socId: params.soc.id,
    socName: params.soc.name,
    absoluteTotal: round1(params.absoluteTotal),
    baselineTotal: round1(params.baselineTotal),
    deltaVsBaseline: round1(params.absoluteTotal - params.baselineTotal),
    fluency: round1(params.fluency),
    thermal: round1(params.thermal),
    efficiency: round1(params.efficiency),
    speed: round1(params.speed),
    rSkinToEnvNomKPerW: params.soc.thermal.rSkinToEnvNomKPerW,
    oppDynamicEnergySpreadRatio: Math.round(computeOppDynamicEnergySpreadRatio(params.soc) * 10) / 10,
  };
}
