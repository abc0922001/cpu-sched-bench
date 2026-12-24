import type { SchedulerDecision, SchedulerObservation, SchedulerPlugin } from '../sim/types';
import {
  assignTasksPreservingAffinity,
  initEmptyAssignments,
  sortCoresByTierDesc,
  sortTasksByPriority,
} from './types';

export const performanceScheduler: SchedulerPlugin = {
  id: 'performance',
  name: 'Performance（全核滿頻）',
  shortLabel: 'Perf',
  styleDisclaimer: '合成基準策略：無條件拉滿合法頻率並優先指派大核（非原廠策略）。',
  decide(obs: SchedulerObservation): SchedulerDecision {
    const coreAssignments = initEmptyAssignments(obs);
    const assigned = new Set<number>();
    const tasks = sortTasksByPriority(obs.tasks);
    const coresDesc = sortCoresByTierDesc(obs.cores);

    assignTasksPreservingAffinity(tasks, coresDesc, coreAssignments, assigned);

    const clusterFreqMhz: Record<string, number> = {};
    for (const cl of obs.clusters) {
      clusterFreqMhz[cl.id] = cl.maxAllowedFreqMhz;
    }
    return { coreAssignments, clusterFreqMhz };
  },
};
