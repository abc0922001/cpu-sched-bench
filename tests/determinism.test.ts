import { describe, expect, it } from 'vitest';
import { pixelStyleScheduler } from '../src/schedulers/pixel-style';
import { scoreSimulation } from '../src/scoring/formula';
import { SimulationEngine } from '../src/sim/engine';
import type { SchedulerPlugin, SoCProfile } from '../src/sim/types';
import { googleTensorG5 } from '../src/socs/tensor-g5';
import { generateWorkload } from '../src/workloads/generator';

describe('determinism and sub-millisecond interpolation', () => {
  it('replays bit-identical metrics and scores with the same seed', () => {
    const run = () => {
      const workload = generateWorkload({
        tier: 'heavy',
        seed: 'dev-02',
        durationMs: 4000,
      });
      const engine = new SimulationEngine({
        soc: googleTensorG5,
        scheduler: pixelStyleScheduler,
        workload,
        observationMode: 'blind',
        coolingStrength: 50,
      });
      const metrics = engine.runToCompletion();
      const score = scoreSimulation(metrics, googleTensorG5, 'heavy');
      return { metrics, score };
    };

    const a = run();
    const b = run();
    expect(a.metrics).toEqual(b.metrics);
    expect(a.score).toEqual(b.score);
  });

  it('distinguishes 8.3ms vs 8.5ms frame completion via intra-tick UI->RenderThread chaining', () => {
    const singleCoreSoc: SoCProfile = {
      ...googleTensorG5,
      id: 'test-1core',
      clusters: [
        {
          id: 'single',
          name: 'Single',
          tier: 'prime',
          coreCount: 1,
          archName: 'Ref',
          ipcFactor: 1.0,
          idlePowerMw: 5,
          leakageBaseMw: 5,
          dvfsTransitionUs: 0,
          opps: [
            { freqMhz: 1000, voltageMv: 700, dynamicPowerMw: 100, capacity: 512 },
            { freqMhz: 2000, voltageMv: 900, dynamicPowerMw: 200, capacity: 1024 },
          ],
        },
      ],
      migrationCostUs: { intraCluster: 0, interCluster: 0 },
    };

    const fixedSched: SchedulerPlugin = {
      id: 'fixed',
      name: 'Fixed',
      shortLabel: 'Fix',
      styleDisclaimer: 'test',
      decide(obs) {
        const firstTask = obs.tasks[0];
        return {
          coreAssignments: { 0: firstTask ? firstTask.id : null },
          clusterFreqMhz: { single: 1000 },
        };
      },
    };

    const runWithTotalWork = (totalWork: number) => {
      const engine = new SimulationEngine({
        soc: singleCoreSoc,
        scheduler: fixedSched,
        workload: {
          tier: 'light',
          seed: 'subms',
          durationMs: 20,
          description: 'sub-ms test',
          tasks: [
            {
              kind: 'ui_frame',
              priority: 1,
              arrivalMs: 0,
              deadlineMs: 1000 / 120,
              workUnits: totalWork * 0.5,
              isFrameCritical: true,
              frameId: 1,
              frameArrivalMs: 0,
              pairKey: 'p1',
            },
            {
              kind: 'render_frame',
              priority: 1,
              arrivalMs: 0,
              deadlineMs: 1000 / 120,
              workUnits: totalWork * 0.5,
              isFrameCritical: true,
              frameId: 1,
              frameArrivalMs: 0,
              dependsOnPairKey: 'p1',
            },
          ],
        },
        observationMode: 'blind',
        coolingStrength: 100,
      });
      return engine.runToCompletion();
    };

    const m83 = runWithTotalWork(8.3);
    const m85 = runWithTotalWork(8.5);
    expect(m83.frames[0]?.frameTimeMs).toBeCloseTo(8.3, 4);
    expect(m83.frames[0]?.droppedFrames).toBe(0);
    expect(m83.frames[0]?.status).toBe('ok');

    expect(m85.frames[0]?.frameTimeMs).toBeCloseTo(8.5, 4);
    expect(m85.frames[0]?.droppedFrames).toBe(1);
    expect(m85.frames[0]?.status).toBe('drop1');
  });
});
