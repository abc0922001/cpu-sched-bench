import { describe, expect, it } from 'vitest';
import { buildSchedulerObservation } from '../src/sim/observation-filter';
import type { InternalTaskState } from '../src/sim/types';

function collectAllKeysDeep(value: unknown, visited = new Set<object>()): string[] {
  if (value === null || typeof value !== 'object') return [];
  if (visited.has(value)) return [];
  visited.add(value);

  const keys: string[] = [];
  for (const k of Reflect.ownKeys(value)) {
    keys.push(String(k));
    const v = (value as Record<PropertyKey, unknown>)[k];
    keys.push(...collectAllKeysDeep(v, visited));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto && proto !== Object.prototype && proto !== Array.prototype) {
    keys.push(...collectAllKeysDeep(proto, visited));
  }
  return keys;
}

const sampleTask: InternalTaskState = {
  id: 42,
  kind: 'io_worker',
  priority: 40,
  arrivalMs: 10,
  deadlineMs: null,
  totalWorkUnits: 120,
  remainingWorkUnits: 73,
  executedWorkUnits: 47,
  runtimeMs: 15,
  observedIoBlockedMs: 5,
  runnableMs: 20,
  ewmaUtil: 512,
  recentWindowDemand: 480,
  windowHistory: [480],
  ioWaitRatio: 0.99, // 刻意塞入錯誤預設值，驗證過濾器由歷史統計重算
  isFrameCritical: false,
  frameId: null,
  parentTaskId: null,
  linkedRenderTaskId: null,
  prevCoreId: 2,
  assignedCoreId: 2,
  state: 'running',
  completedAtMs: null,
  ioEvents: [{ triggerExecutedWork: 90, durationMs: 12, triggered: false }],
  ioResumeAtMs: null,
  totalWaitMs: 0,
  frameArrivalMs: null,
};

describe('ObservationFilter blind isolation', () => {
  it('leaks zero secret fields in blind mode and derives ioWaitRatio strictly from history', () => {
    const obs = buildSchedulerObservation({
      timeMs: 30,
      tickMs: 1,
      mode: 'blind',
      clusters: [],
      cores: [],
      thermal: { tCoreC: 35, tSkinC: 30, thermalHeadroom: 0.8, thermalCapRatio: 1 },
      internalTasks: [sampleTask],
    });

    const allKeys = collectAllKeysDeep(obs);
    for (const forbidden of [
      'remainingWorkUnits',
      'totalWorkUnits',
      'executedWorkUnits',
      'ioEvents',
      'ioResumeAtMs',
      'observedIoBlockedMs',
      'parentTaskId',
      'linkedRenderTaskId',
    ]) {
      expect(allKeys).not.toContain(forbidden);
    }

    // 5 / (5 + 15) = 0.25，不採用 sampleTask.ioWaitRatio (0.99)
    expect(obs.tasks[0]?.ioWaitRatio).toBeCloseTo(0.25, 6);
  });

  it('includes remainingWorkUnits and totalWorkUnits only in omniscient mode', () => {
    const obs = buildSchedulerObservation({
      timeMs: 30,
      tickMs: 1,
      mode: 'omniscient',
      clusters: [],
      cores: [],
      thermal: { tCoreC: 35, tSkinC: 30, thermalHeadroom: 0.8, thermalCapRatio: 1 },
      internalTasks: [sampleTask],
    });

    const task = obs.tasks[0] as unknown as Record<string, unknown>;
    expect(task.totalWorkUnits).toBe(120);
    expect(task.remainingWorkUnits).toBe(73);
  });
});
