import type { ClusterSpec, OppStep } from './types';

/**
 * 依據硬體熱降頻上限 thermalCapRatio，計算叢集目前允許的最高合法 OPP。
 */
export function getMaxAllowedOpp(
  cluster: ClusterSpec,
  thermalCapRatio: number,
): OppStep {
  const opps = cluster.opps;
  const minOpp = opps[0]!;
  const maxOpp = opps[opps.length - 1]!;
  const capFreq = maxOpp.freqMhz * Math.max(0.01, Math.min(1, thermalCapRatio));

  let allowed = minOpp;
  for (let i = 0; i < opps.length; i += 1) {
    const opp = opps[i]!;
    if (opp.freqMhz <= capFreq + 1e-6) {
      allowed = opp;
    } else {
      break;
    }
  }
  return allowed;
}

/**
 * 將目標頻率對齊到叢集最近（不高於且受硬體上限鉗制）的合法 OPP。
 */
export function clampToLegalOpp(
  cluster: ClusterSpec,
  targetFreqMhz: number,
  thermalCapRatio: number,
): OppStep {
  const opps = cluster.opps;
  const maxAllowed = getMaxAllowedOpp(cluster, thermalCapRatio);
  const safeTarget = Number.isFinite(targetFreqMhz) ? targetFreqMhz : opps[0]!.freqMhz;
  const cappedFreq = Math.min(safeTarget, maxAllowed.freqMhz);

  let chosen = opps[0]!;
  for (let i = 0; i < opps.length; i += 1) {
    const opp = opps[i]!;
    if (opp.freqMhz <= cappedFreq + 1e-6) {
      chosen = opp;
    } else {
      break;
    }
  }
  return chosen;
}

/**
 * 依叢集最高 OPP 算力與 IPC，換算單核每毫秒可完成的運算單位 (workUnits / ms)。
 * 基準約定：1.0 workUnit ≈ 1.0 GHz × IPC 1.0 執行 1 ms 的運算量。
 */
export function computeWorkRatePerMs(cluster: ClusterSpec, opp: OppStep): number {
  return (opp.freqMhz / 1000) * cluster.ipcFactor;
}
