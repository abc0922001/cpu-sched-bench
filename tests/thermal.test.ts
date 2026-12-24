import { describe, expect, it } from 'vitest';
import { performanceScheduler } from '../src/schedulers/performance';
import { SimulationEngine } from '../src/sim/engine';
import {
  computeCoreLeakageMw,
  computeStoredThermalEnergyJ,
  createInitialThermalState,
  stepThermalNetwork,
} from '../src/sim/thermal';
import { googleTensorG5 } from '../src/socs/tensor-g5';
import { generateWorkload } from '../src/workloads/generator';

describe('thermal network physics', () => {
  it('coolingStrength = 0% (adiabatic): total stored energy is non-decreasing and never cools down after load stops', () => {
    const spec = googleTensorG5.thermal;
    const state = createInitialThermalState(spec, 0, 25);
    let prevQ = computeStoredThermalEnergyJ(state, spec);

    // 加熱 3 秒
    for (let i = 0; i < 3000; i += 1) {
      stepThermalNetwork(state, spec, 4500, 1);
      const q = computeStoredThermalEnergyJ(state, spec);
      expect(q).toBeGreaterThanOrEqual(prevQ - 1e-9);
      prevQ = q;
    }
    const qAfterLoad = prevQ;
    expect(state.tCoreC).toBeGreaterThan(25.5);

    // 停載 5 秒：絕熱條件下兩節點趨向熱平衡 T_eq > T_env，絕不向外散熱
    for (let i = 0; i < 5000; i += 1) {
      stepThermalNetwork(state, spec, 0, 1);
      const q = computeStoredThermalEnergyJ(state, spec);
      expect(Math.abs(q - qAfterLoad)).toBeLessThan(1e-6);
    }
    expect(state.tCoreC).toBeGreaterThan(25.5);
    expect(state.tSkinC).toBeGreaterThan(25.5);
    expect(Math.abs(state.tCoreC - state.tSkinC)).toBeLessThan(15);
  });

  it('coolingStrength = 100% (isothermal): locks T_core = T_skin = T_env and zero throttling', () => {
    const workload = generateWorkload({
      tier: 'extreme',
      seed: 'dev-01',
      durationMs: 4000,
    });
    const engine = new SimulationEngine({
      soc: googleTensorG5,
      scheduler: performanceScheduler,
      workload,
      observationMode: 'blind',
      coolingStrength: 100,
    });
    const metrics = engine.runToCompletion();
    expect(metrics.peakTCoreC).toBe(googleTensorG5.thermal.tEnvDefaultC);
    expect(metrics.peakTSkinC).toBe(googleTensorG5.thermal.tEnvDefaultC);
    expect(metrics.throttleTicksRatio).toBe(0);
    expect(metrics.throttleDeficitAvg).toBe(0);
    expect(metrics.isOfficialEligible).toBe(false);
  });

  it('high cooling (99%) stays numerically stable without NaN or oscillation', () => {
    const spec = googleTensorG5.thermal;
    const state = createInitialThermalState(spec, 99, 25);
    for (let i = 0; i < 5000; i += 1) {
      stepThermalNetwork(state, spec, 6000, 1);
      expect(Number.isFinite(state.tCoreC)).toBe(true);
      expect(Number.isFinite(state.tSkinC)).toBe(true);
      expect(state.tCoreC).toBeGreaterThanOrEqual(25);
      expect(state.tSkinC).toBeGreaterThanOrEqual(25);
    }
  });

  it('leakage power increases strictly with previous-tick T_core', () => {
    const p25 = computeCoreLeakageMw(40, 900, 900, 25, 0.032);
    const p55 = computeCoreLeakageMw(40, 900, 900, 55, 0.032);
    const p85 = computeCoreLeakageMw(40, 900, 900, 85, 0.032);
    expect(p55).toBeGreaterThan(p25);
    expect(p85).toBeGreaterThan(p55);
  });

  it('runtime setCoolingStrength does not reset simulation and permanently clears official eligibility when touching 0%/100%', () => {
    const workload = generateWorkload({
      tier: 'medium',
      seed: 'dev-01',
      durationMs: 2000,
    });
    const engine = new SimulationEngine({
      soc: googleTensorG5,
      scheduler: performanceScheduler,
      workload,
      observationMode: 'blind',
      coolingStrength: 50,
    });

    for (let i = 0; i < 500; i += 1) engine.step();
    const timeBefore = engine.currentTimeMs;
    expect(engine.officialEligible).toBe(true);

    engine.setCoolingStrength(0);
    expect(engine.currentTimeMs).toBe(timeBefore);
    expect(engine.officialEligible).toBe(false);

    // 即使調回 50%，仍永久鎖定非正式資格
    engine.setCoolingStrength(50);
    expect(engine.currentTimeMs).toBe(timeBefore);
    expect(engine.officialEligible).toBe(false);
    const metrics = engine.runToCompletion();
    expect(metrics.touchedExtremeCooling).toBe(true);
    expect(metrics.coolingChangedDuringRun).toBe(true);
    expect(metrics.isOfficialEligible).toBe(false);
  });
});
