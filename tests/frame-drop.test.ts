import { describe, expect, it } from 'vitest';
import { computeJankDensity } from '../src/scoring/metrics';
import { classifyFrameDrops, SimulationEngine } from '../src/sim/engine';
import type { FrameRecord, SchedulerPlugin } from '../src/sim/types';
import { googleTensorG5 } from '../src/socs/tensor-g5';

describe('120fps frame drop boundaries and settlement', () => {
  it('classifies exact 8.3ms / 8.5ms / 17.0ms boundaries accurately', () => {
    expect(classifyFrameDrops(8.3)).toEqual({ droppedFrames: 0, status: 'ok' });
    expect(classifyFrameDrops(8.5)).toEqual({ droppedFrames: 1, status: 'drop1' });
    expect(classifyFrameDrops(17.0)).toEqual({ droppedFrames: 2, status: 'jank' });
    expect(classifyFrameDrops(1000 / 120)).toEqual({ droppedFrames: 0, status: 'ok' });
  });

  it('penalizes consecutive dropped frames strictly more than scattered drops', () => {
    const mk = (id: number, dropped: number, streak: number): FrameRecord => ({
      frameId: id,
      arrivalMs: id * 8.333,
      finishMs: id * 8.333 + (dropped > 0 ? 10 : 5),
      frameTimeMs: dropped > 0 ? 10 : 5,
      droppedFrames: dropped,
      streak,
      status: dropped === 0 ? 'ok' : dropped === 1 ? 'drop1' : 'jank',
    });

    const scattered = [mk(1, 1, 1), mk(2, 0, 0), mk(3, 1, 1), mk(4, 0, 0)];
    const consecutive = [mk(1, 1, 1), mk(2, 1, 2), mk(3, 0, 0), mk(4, 0, 0)];

    expect(computeJankDensity(consecutive).jankDensity).toBeGreaterThan(
      computeJankDensity(scattered).jankDensity,
    );
  });

  it('settles overdue incomplete frames at end and excludes in-flight frames within budget', () => {
    const idleSched: SchedulerPlugin = {
      id: 'idle',
      name: 'Idle',
      shortLabel: 'Idle',
      styleDisclaimer: 'test',
      decide(obs) {
        const coreAssignments: Record<number, number | null> = {};
        for (const c of obs.cores) coreAssignments[c.coreId] = null;
        return { coreAssignments, clusterFreqMhz: {} };
      },
    };

    const engine = new SimulationEngine({
      soc: googleTensorG5,
      scheduler: idleSched,
      workload: {
        tier: 'light',
        seed: 'settle',
        durationMs: 25,
        description: 'settlement test',
        tasks: [
          {
            kind: 'render_frame',
            priority: 1,
            arrivalMs: 5, // elapsed at end = 20ms > 8.333ms -> settled incomplete drop
            deadlineMs: 5 + 1000 / 120,
            workUnits: 50,
            isFrameCritical: true,
            frameId: 1,
            frameArrivalMs: 5,
          },
          {
            kind: 'render_frame',
            priority: 1,
            arrivalMs: 20, // elapsed at end = 5ms <= 8.333ms -> excluded
            deadlineMs: 20 + 1000 / 120,
            workUnits: 50,
            isFrameCritical: true,
            frameId: 2,
            frameArrivalMs: 20,
          },
        ],
      },
      observationMode: 'blind',
      coolingStrength: 50,
    });

    const metrics = engine.runToCompletion();
    expect(metrics.settledIncompleteFrames).toBe(1);
    expect(metrics.excludedInFlightFrames).toBe(1);
    expect(metrics.frames.length).toBe(1);
    expect(metrics.frames[0]?.settledIncomplete).toBe(true);
    expect(metrics.frames[0]?.droppedFrames).toBe(2);
  });
});
