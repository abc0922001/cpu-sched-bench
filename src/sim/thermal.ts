import type { ThermalNetworkSpec, ThermalObservation } from './types';

export interface ThermalState {
  tCoreC: number;
  tSkinC: number;
  tEnvC: number;
  coolingStrength: number; // 0..100
  thermalCapRatio: number; // minThrottleRatio..1
  thermalHeadroom: number; // 0..1
}

export function clamp(val: number, min: number, max: number): number {
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

export function createInitialThermalState(
  spec: ThermalNetworkSpec,
  coolingStrength: number,
  tEnvC = spec.tEnvDefaultC,
): ThermalState {
  const clampedCooling = clamp(coolingStrength, 0, 100);
  const state: ThermalState = {
    tCoreC: tEnvC,
    tSkinC: tEnvC,
    tEnvC,
    coolingStrength: clampedCooling,
    thermalCapRatio: 1,
    thermalHeadroom: 1,
  };
  updateThermalLimits(state, spec);
  return state;
}

/**
 * 半隱式溫度相依漏電功耗（採用前一 tick 的 T_core^(n-1)，避免步內非線性迭代）。
 */
export function computeCoreLeakageMw(
  leakageBaseMw: number,
  voltageMv: number,
  nominalVoltageMv: number,
  prevTCoreC: number,
  leakageBetaPerK: number,
): number {
  const safeNom = Math.max(1, nominalVoltageMv);
  const vRatio = Math.max(0.5, voltageMv / safeNom);
  const deltaT = Math.min(prevTCoreC - 25, 95);
  return leakageBaseMw * Math.pow(vRatio, 1.5) * Math.exp(leakageBetaPerK * deltaT);
}

/**
 * 系統總儲熱能 Q(t) = C_core * (T_core - T_env) + C_skin * (T_skin - T_env) (J)。
 */
export function computeStoredThermalEnergyJ(
  state: ThermalState,
  spec: ThermalNetworkSpec,
): number {
  return (
    spec.cCoreJPerK * (state.tCoreC - state.tEnvC) +
    spec.cSkinJPerK * (state.tSkinC - state.tEnvC)
  );
}

/**
 * 雙門檻硬體保護降頻與熱餘量更新。
 */
export function updateThermalLimits(
  state: ThermalState,
  spec: ThermalNetworkSpec,
): void {
  if (state.coolingStrength === 100) {
    state.tCoreC = state.tEnvC;
    state.tSkinC = state.tEnvC;
    state.thermalCapRatio = 1;
    state.thermalHeadroom = 1;
    return;
  }

  const coreSpan = Math.max(0.1, spec.tCoreHardThrottleC - spec.tCoreSoftThrottleC);
  const skinSpan = Math.max(0.1, spec.tSkinHardThrottleC - spec.tSkinSoftThrottleC);

  const coreNormOver = (state.tCoreC - spec.tCoreSoftThrottleC) / coreSpan;
  const skinNormOver = (state.tSkinC - spec.tSkinSoftThrottleC) / skinSpan;

  const coreCap = clamp(
    1 - Math.max(0, coreNormOver) * (1 - spec.minThrottleRatio),
    spec.minThrottleRatio,
    1,
  );
  const skinCap = clamp(
    1 - Math.max(0, skinNormOver) * (1 - spec.minThrottleRatio),
    spec.minThrottleRatio,
    1,
  );

  state.thermalCapRatio = Math.min(coreCap, skinCap);

  // 熱餘量：從環境溫度 (1.0) 平滑降至硬上限 (0.0)
  const coreHeadroom = clamp(
    (spec.tCoreHardThrottleC - state.tCoreC) /
      Math.max(0.1, spec.tCoreHardThrottleC - state.tEnvC),
    0,
    1,
  );
  const skinHeadroom = clamp(
    (spec.tSkinHardThrottleC - state.tSkinC) /
      Math.max(0.1, spec.tSkinHardThrottleC - state.tEnvC),
    0,
    1,
  );
  state.thermalHeadroom = Math.min(coreHeadroom, skinHeadroom);
}

/**
 * 二階 RC 集總熱網路推進（2×2 隱式 Backward Euler 解析解，無條件 A-stable）。
 * - coolingStrength === 100：直接走恆溫解析分支（鎖定 T_env，零降頻）。
 * - coolingStrength === 0：強制 G_sa_eff = 0（絕熱不向環境散熱，Q(t) 單調不減）。
 * - 0 < coolingStrength < 100：G_sa_eff = G_sa_nom * (s / (1 - s))，s = 0.50 時精確為 1.0x。
 */
export function stepThermalNetwork(
  state: ThermalState,
  spec: ThermalNetworkSpec,
  totalPowerMw: number,
  dtMs: number,
): ThermalObservation {
  const cooling = clamp(state.coolingStrength, 0, 100);
  state.coolingStrength = cooling;

  if (cooling === 100) {
    state.tCoreC = state.tEnvC;
    state.tSkinC = state.tEnvC;
    state.thermalCapRatio = 1;
    state.thermalHeadroom = 1;
    return {
      tCoreC: state.tCoreC,
      tSkinC: state.tSkinC,
      thermalHeadroom: 1,
      thermalCapRatio: 1,
    };
  }

  const dtSec = Math.max(0, dtMs) / 1000;
  const pWatts = Math.max(0, totalPowerMw) / 1000;

  const gCs = 1 / spec.rCoreToSkinKPerW;
  const gSaNom = 1 / spec.rSkinToEnvNomKPerW;
  const gSaEff =
    cooling === 0 ? 0 : gSaNom * ((cooling / 100) / (1 - cooling / 100));

  const cCore = spec.cCoreJPerK;
  const cSkin = spec.cSkinJPerK;

  // Backward Euler 線性方程組：
  // (cCore/dt + gCs) * Tcore' - gCs * Tskin' = (cCore/dt) * Tcore + P
  // -gCs * Tcore' + (cSkin/dt + gCs + gSaEff) * Tskin' = (cSkin/dt) * Tskin + gSaEff * Tenv
  const invDtCore = cCore / dtSec;
  const invDtSkin = cSkin / dtSec;

  const a11 = invDtCore + gCs;
  const a12 = -gCs;
  const a21 = -gCs;
  const a22 = invDtSkin + gCs + gSaEff;

  const b1 = invDtCore * state.tCoreC + pWatts;
  const b2 = invDtSkin * state.tSkinC + gSaEff * state.tEnvC;

  const det = a11 * a22 - a12 * a21;
  state.tCoreC = (b1 * a22 - a12 * b2) / det;
  state.tSkinC = (a11 * b2 - b1 * a21) / det;

  updateThermalLimits(state, spec);

  return {
    tCoreC: state.tCoreC,
    tSkinC: state.tSkinC,
    thermalHeadroom: state.thermalHeadroom,
    thermalCapRatio: state.thermalCapRatio,
  };
}
