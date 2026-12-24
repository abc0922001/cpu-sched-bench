import { describe, expect, it } from 'vitest';
import {
  SCORE_WEIGHTS,
  computeCrossScenarioAggregate,
  computeSoCBreferenceEnergyPerWorkMj,
  dampRatio,
  scoreSimulation,
} from '../src/scoring/formula';
import type { RawSimMetrics } from '../src/sim/types';
import { googleTensorG5 } from '../src/socs/tensor-g5';

function makeBaseMetrics(overrides: Partial<RawSimMetrics> = {}): RawSimMetrics {
  return {
    durationMs: 30000,
    frames: Array.from({ length: 100 }, (_, i) => ({
      frameId: i + 1,
      arrivalMs: i * 8.333,
      finishMs: i * 8.333 + 5.2,
      frameTimeMs: 5.2,
      droppedFrames: 0,
      streak: 0,
      status: 'ok' as const,
    })),
    settledIncompleteFrames: 0,
    excludedInFlightFrames: 0,
    totalWorkUnitsCompleted: 2000,
    totalEnergyMj: 9000,
    avgPowerMw: 300,
    peakTCoreC: 55,
    peakTSkinC: 34,
    avgTCoreC: 48,
    avgTSkinC: 31,
    thermalExcursionScoreRaw: 0,
    throttleDeficitAvg: 0,
    throttleTicksRatio: 0,
    idleHighFreqWasteRatio: 0,
    burstLatenciesMs: [8, 9, 10, 12],
    bgCompletedWorkUnits: 1000,
    bgTargetWorkUnits: 1000,
    migrationsTotal: 10,
    decisionViolations: 0,
    coolingStrengthInitial: 50,
    coolingStrengthFinal: 50,
    touchedExtremeCooling: false,
    coolingChangedDuringRun: false,
    isOfficialEligible: true,
    ...overrides,
  };
}

describe('100-point deduplicated scoring engine', () => {
  it('enforces exact weight sum of 100.0', () => {
    const dimSum =
      SCORE_WEIGHTS.fluency +
      SCORE_WEIGHTS.thermal +
      SCORE_WEIGHTS.efficiency +
      SCORE_WEIGHTS.speed;
    expect(dimSum).toBe(100);
    expect(SCORE_WEIGHTS.fluencyJank + SCORE_WEIGHTS.fluencyPacing).toBe(SCORE_WEIGHTS.fluency);
    expect(SCORE_WEIGHTS.thermalExcursion + SCORE_WEIGHTS.thermalThrottle).toBe(SCORE_WEIGHTS.thermal);
    expect(SCORE_WEIGHTS.efficiencyEnergyPerWork + SCORE_WEIGHTS.efficiencyIdleWaste).toBe(
      SCORE_WEIGHTS.efficiency,
    );
    expect(SCORE_WEIGHTS.speedBurstLatency + SCORE_WEIGHTS.speedBgThroughput).toBe(
      SCORE_WEIGHTS.speed,
    );
  });

  it('excludes 0%/100% cooling runs from official eligibility and keeps scores bounded & monotonic', () => {
    const good = scoreSimulation(makeBaseMetrics(), googleTensorG5, 'medium');
    const worse = scoreSimulation(
      makeBaseMetrics({
        frames: Array.from({ length: 100 }, (_, i) => ({
          frameId: i + 1,
          arrivalMs: i * 8.333,
          finishMs: i * 8.333 + (i % 5 === 0 ? 15.0 : 5.2),
          frameTimeMs: i % 5 === 0 ? 15.0 : 5.2,
          droppedFrames: i % 5 === 0 ? 1 : 0,
          streak: i % 5 === 0 ? 1 : 0,
          status: i % 5 === 0 ? ('drop1' as const) : ('ok' as const),
        })),
        thermalExcursionScoreRaw: 0.45,
        throttleDeficitAvg: 0.15,
        totalEnergyMj: 24000,
        isOfficialEligible: false,
        touchedExtremeCooling: true,
        coolingStrengthFinal: 0,
      }),
      googleTensorG5,
      'medium',
    );

    expect(good.total).toBeGreaterThan(worse.total);
    expect(good.fluency).toBeGreaterThan(worse.fluency);
    expect(good.thermal).toBeGreaterThan(worse.thermal);
    expect(good.efficiency).toBeGreaterThan(worse.efficiency);
    expect(worse.isOfficialEligible).toBe(false);
    expect(good.total).toBeLessThanOrEqual(100);
    expect(worse.total).toBeGreaterThanOrEqual(0);
  });

  it('redistributes weight when a sub-metric sample set is empty', () => {
    const noBursts = scoreSimulation(
      makeBaseMetrics({ burstLatenciesMs: [] }),
      googleTensorG5,
      'light',
    );
    expect(noBursts.sampleCounts.bursts).toBe(0);
    expect(noBursts.speed).toBe(15.0);
  });

  it('computes reference energy per work unit in mJ/workUnit scale', () => {
    const ref = computeSoCBreferenceEnergyPerWorkMj(googleTensorG5);
    expect(ref).toBeGreaterThanOrEqual(0.05);
    expect(ref).toBeLessThanOrEqual(2.0);
  });

  it('applies smooth damping only in cross-scenario aggregate and gives Speed no veto', () => {
    expect(dampRatio(0.6, 0.55, 0.4)).toBe(1);
    expect(dampRatio(0.3, 0.55, 0.4)).toBeLessThan(1);
    expect(dampRatio(0.4, 0.55, 0.4)).toBeGreaterThan(dampRatio(0.2, 0.55, 0.4));

    const highCoreLowSpeed = scoreSimulation(
      makeBaseMetrics({ burstLatenciesMs: [500], bgCompletedWorkUnits: 10 }),
      googleTensorG5,
      'medium',
    );
    const agg = computeCrossScenarioAggregate([
      highCoreLowSpeed,
      highCoreLowSpeed,
      highCoreLowSpeed,
      highCoreLowSpeed,
    ]);
    expect(agg.dampingMultiplier).toBe(1);
  });
});
