import type { SchedulerDecision, SchedulerObservation, SchedulerPlugin } from '../sim/types';
import {
  assignTasksPreservingAffinity,
  initEmptyAssignments,
  pickOppByRatio,
  sortCoresByTierAsc,
  sortCoresByTierDesc,
  sortTasksByPriority,
} from './types';

export const balancedScheduler: SchedulerPlugin = {
  id: 'balanced',
  name: 'Balanced（基本均衡調度）',
  shortLabel: 'Bal',
  styleDisclaimer: '合成基準策略：依 EWMA 負載漸進調頻，前景優先、背景適度回落（非原廠策略）。',
  decide(obs: SchedulerObservation): SchedulerDecision {
    const coreAssignments = initEmptyAssignments(obs);
    const assigned = new Set<number>();
    const tasks = sortTasksByPriority(obs.tasks);

    const frameTasks = tasks.filter((t) => t.isFrameCritical);
    const burstTasks = tasks.filter((t) => !t.isFrameCritical && t.kind === 'interactive_burst');
    const bgTasks = tasks.filter((t) => !t.isFrameCritical && t.kind !== 'interactive_burst');

    const coresDesc = sortCoresByTierDesc(obs.cores);
    const coresAsc = sortCoresByTierAsc(obs.cores);

    // 前景幀放中高階核心，突發視負載，背景優先小中核
    const framePool = coresDesc.filter((c) => c.tier !== 'little');
    assignTasksPreservingAffinity(
      frameTasks,
      framePool.length > 0 ? framePool : coresDesc,
      coreAssignments,
      assigned,
    );
    assignTasksPreservingAffinity(burstTasks, coresDesc, coreAssignments, assigned);
    assignTasksPreservingAffinity(bgTasks, coresAsc, coreAssignments, assigned);

    const clusterFreqMhz: Record<string, number> = {};
    for (const cl of obs.clusters) {
      const clusterCores = obs.cores.filter((c) => c.clusterId === cl.id);
      let maxUtil = 0;
      let hasFrame = false;
      for (const c of clusterCores) {
        const tid = coreAssignments[c.coreId];
        if (tid === null || tid === undefined) continue;
        const task = obs.tasks.find((t) => t.id === tid);
        if (!task) continue;
        if (task.isFrameCritical) hasFrame = true;
        maxUtil = Math.max(maxUtil, task.ewmaUtil / 1024);
      }

      if (maxUtil <= 0) {
        clusterFreqMhz[cl.id] = cl.oppsMhz[0]!;
      } else {
        const targetRatio = hasFrame
          ? Math.max(0.55, Math.min(0.85, maxUtil * 1.1))
          : Math.max(0.25, Math.min(0.75, maxUtil * 0.95));
        const thermalTrim = obs.thermal.thermalHeadroom < 0.35 ? 0.85 : 1;
        clusterFreqMhz[cl.id] = pickOppByRatio(
          cl.oppsMhz,
          targetRatio * thermalTrim,
          cl.maxAllowedFreqMhz,
        );
      }
    }

    return { coreAssignments, clusterFreqMhz };
  },
};
