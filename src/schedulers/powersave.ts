import type { SchedulerDecision, SchedulerObservation, SchedulerPlugin } from '../sim/types';
import {
  assignTasksPreservingAffinity,
  initEmptyAssignments,
  pickOppByRatio,
  sortCoresByTierAsc,
  sortTasksByPriority,
} from './types';

export const powerSaveScheduler: SchedulerPlugin = {
  id: 'powersave',
  name: 'PowerSave（鎖低頻／小核優先）',
  shortLabel: 'Save',
  styleDisclaimer: '合成基準策略：優先塞入小核並鎖定最低頻階（非原廠策略）。',
  decide(obs: SchedulerObservation): SchedulerDecision {
    const coreAssignments = initEmptyAssignments(obs);
    const assigned = new Set<number>();
    const tasks = sortTasksByPriority(obs.tasks);
    const coresAsc = sortCoresByTierAsc(obs.cores);

    assignTasksPreservingAffinity(tasks, coresAsc, coreAssignments, assigned);

    const clusterFreqMhz: Record<string, number> = {};
    for (const cl of obs.clusters) {
      const hasTask = obs.cores.some(
        (c) => c.clusterId === cl.id && coreAssignments[c.coreId] !== null,
      );
      clusterFreqMhz[cl.id] = hasTask
        ? pickOppByRatio(cl.oppsMhz, cl.tier === 'little' ? 0.25 : 0.0, cl.maxAllowedFreqMhz)
        : cl.oppsMhz[0]!;
    }
    return { coreAssignments, clusterFreqMhz };
  },
};
