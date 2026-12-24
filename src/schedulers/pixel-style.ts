import type { SchedulerDecision, SchedulerObservation, SchedulerPlugin } from '../sim/types';
import {
  assignTasksPreservingAffinity,
  initEmptyAssignments,
  pickOppByRatio,
  sortCoresByTierAsc,
  sortCoresByTierDesc,
  sortTasksByPriority,
  tierRank,
} from './types';

/**
 * Pixel 風格近似調度器（搭配 Tensor G5 預設）：
 * 概念：互動／前景短突發適度 Boost，並對 thermalHeadroom 較早採取保守預降頻，
 * 以避免高熱阻機身快速撞上硬體降頻牆引發連續卡頓。
 */
export const pixelStyleScheduler: SchedulerPlugin = {
  id: 'pixel-style',
  name: 'Pixel 風格（互動突發 + 保守熱預判）',
  shortLabel: 'Pixel*',
  styleDisclaimer: '風格近似（*）：模擬互動突發加速與保守熱餘量控制的概念，非 Google Pixel 原廠韌體實作。',
  decide(obs: SchedulerObservation): SchedulerDecision {
    const coreAssignments = initEmptyAssignments(obs);
    const assigned = new Set<number>();
    const tasks = sortTasksByPriority(obs.tasks);
    const headroom = obs.thermal.thermalHeadroom;

    const frameTasks = tasks.filter((t) => t.isFrameCritical);
    const interactiveTasks = tasks.filter((t) => !t.isFrameCritical && t.kind === 'interactive_burst');
    const ioTasks = tasks.filter((t) => !t.isFrameCritical && t.kind === 'io_worker');
    const bgTasks = tasks.filter((t) => !t.isFrameCritical && t.kind === 'bg_compute');

    const coresDesc = sortCoresByTierDesc(obs.cores);
    const midAndLittle = sortCoresByTierAsc(obs.cores).filter((c) => tierRank(c.tier) <= 2);

    // 前景幀在熱餘量充裕時用 Prime/Mid；熱壓升高時集中於高能效中核穩定輸出
    const frameCandidates =
      headroom >= 0.42
        ? coresDesc.filter((c) => c.tier !== 'little')
        : coresDesc.filter((c) => c.tier === 'mid').concat(coresDesc.filter((c) => c.tier === 'prime'));
    assignTasksPreservingAffinity(
      frameTasks,
      frameCandidates.length > 0 ? frameCandidates : coresDesc,
      coreAssignments,
      assigned,
    );

    // 互動短突發優先置於中／大核
    assignTasksPreservingAffinity(
      interactiveTasks,
      coresDesc.filter((c) => c.tier !== 'little').concat(coresDesc.filter((c) => c.tier === 'little')),
      coreAssignments,
      assigned,
    );

    // I/O 任務避免長期霸佔 Prime 核
    assignTasksPreservingAffinity(
      ioTasks,
      midAndLittle.length > 0 ? midAndLittle : sortCoresByTierAsc(obs.cores),
      coreAssignments,
      assigned,
    );

    // 背景任務優先壓在小核／中核，熱餘量偏低時限制最多同時使用核心數避免積熱
    const bgCoreLimit = headroom < 0.3 ? Math.max(2, Math.floor(obs.cores.length * 0.45)) : obs.cores.length;
    const bgCores = sortCoresByTierAsc(obs.cores).slice(0, bgCoreLimit);
    assignTasksPreservingAffinity(bgTasks, bgCores, coreAssignments, assigned);

    const clusterFreqMhz: Record<string, number> = {};
    for (const cl of obs.clusters) {
      const assignedTasks = obs.cores
        .filter((c) => c.clusterId === cl.id && coreAssignments[c.coreId] !== null)
        .map((c) => obs.tasks.find((t) => t.id === coreAssignments[c.coreId]))
        .filter((t): t is NonNullable<typeof t> => t !== undefined);

      if (assignedTasks.length === 0) {
        clusterFreqMhz[cl.id] = cl.oppsMhz[0]!;
        continue;
      }

      const hasFrame = assignedTasks.some((t) => t.isFrameCritical);
      const hasInteractive = assignedTasks.some((t) => t.kind === 'interactive_burst');
      const maxEwma = Math.max(...assignedTasks.map((t) => t.ewmaUtil)) / 1024;
      const thermalScale = headroom < 0.25 ? 0.72 : headroom < 0.45 ? 0.86 : 1.0;

      let ratio = maxEwma * 0.9;
      if (hasFrame) {
        ratio = Math.max(0.62, Math.min(0.92, maxEwma * 1.15)) * (headroom < 0.25 ? 0.88 : 1.0);
      } else if (hasInteractive) {
        ratio = Math.max(0.5, Math.min(0.85, maxEwma * 1.08)) * thermalScale;
      } else {
        ratio = Math.min(0.65, maxEwma * 0.75) * thermalScale;
      }

      clusterFreqMhz[cl.id] = pickOppByRatio(cl.oppsMhz, ratio, cl.maxAllowedFreqMhz);
    }

    return { coreAssignments, clusterFreqMhz };
  },
};
