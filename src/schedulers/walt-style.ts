import type { SchedulerDecision, SchedulerObservation, SchedulerPlugin } from '../sim/types';
import {
  assignTasksPreservingAffinity,
  initEmptyAssignments,
  pickOppByRatio,
  sortCoresByTierAsc,
  sortCoresByTierDesc,
  sortTasksByPriority,
} from './types';

/**
 * WALT 風格近似調度器（搭配 Snapdragon 8s Gen 3 預設）：
 * 概念：依據近視窗任務需求 (recentWindowDemand) 與跨群遷移門檻 (up/downmigrate)
 * 進行預測性升降頻與核心群組擺放。
 */
export const waltStyleScheduler: SchedulerPlugin = {
  id: 'walt-style',
  name: 'WALT 風格（視窗需求預測 + 遷移門檻）',
  shortLabel: 'WALT*',
  styleDisclaimer: '風格近似（*）：模擬 Window-Assisted Load Tracking 視窗需求預測概念，非 Qualcomm 原廠韌體實作。',
  decide(obs: SchedulerObservation): SchedulerDecision {
    const coreAssignments = initEmptyAssignments(obs);
    const assigned = new Set<number>();
    const tasks = sortTasksByPriority(obs.tasks);
    const headroom = obs.thermal.thermalHeadroom;

    const coresDesc = sortCoresByTierDesc(obs.cores);
    const littleCores = coresDesc.filter((c) => c.tier === 'little');
    const midCores = coresDesc.filter((c) => c.tier === 'mid' || c.tier === 'big');
    const primeCores = coresDesc.filter((c) => c.tier === 'prime');

    const UP_MIGRATE_PRIME = 620;
    const UP_MIGRATE_MID = 340;

    // 嚴格區分前台幀、互動突發與背景任務，避免長期滿載的 bg_compute 憑高 recentWindowDemand 餓死互動突發
    const frameTasks = tasks.filter((t) => t.isFrameCritical);
    const interactiveTasks = tasks.filter(
      (t) => !t.isFrameCritical && t.kind === 'interactive_burst',
    );
    const heavyBgTasks = tasks.filter(
      (t) =>
        !t.isFrameCritical &&
        t.kind !== 'interactive_burst' &&
        t.recentWindowDemand >= UP_MIGRATE_PRIME,
    );
    const mediumOtherTasks = tasks.filter(
      (t) =>
        !t.isFrameCritical &&
        t.kind !== 'interactive_burst' &&
        t.recentWindowDemand < UP_MIGRATE_PRIME &&
        t.recentWindowDemand >= UP_MIGRATE_MID,
    );
    const lightOtherTasks = tasks.filter(
      (t) =>
        !t.isFrameCritical &&
        t.kind !== 'interactive_burst' &&
        t.recentWindowDemand < UP_MIGRATE_MID,
    );

    const frameFirstPool = primeCores.concat(midCores, littleCores);
    assignTasksPreservingAffinity(frameTasks, frameFirstPool, coreAssignments, assigned);
    assignTasksPreservingAffinity(
      interactiveTasks,
      primeCores.concat(midCores, littleCores),
      coreAssignments,
      assigned,
    );
    // 高需求背景／IO 任務依熱餘量決定是否開放 Prime/Mid（避免無止境拉爆熱點）
    const heavyBgPool =
      headroom < 0.35
        ? midCores.concat(littleCores)
        : midCores.concat(primeCores, littleCores);
    assignTasksPreservingAffinity(heavyBgTasks, heavyBgPool, coreAssignments, assigned);
    assignTasksPreservingAffinity(
      mediumOtherTasks,
      midCores.concat(littleCores, primeCores),
      coreAssignments,
      assigned,
    );

    // 輕量背景在熱壓高時限制核心展開度
    const bgPool =
      headroom < 0.3
        ? littleCores.concat(midCores.slice(0, 1))
        : littleCores.concat(sortCoresByTierAsc(midCores));
    assignTasksPreservingAffinity(lightOtherTasks, bgPool, coreAssignments, assigned);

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

      const peakDemand =
        Math.max(...assignedTasks.map((t) => Math.max(t.recentWindowDemand, t.ewmaUtil))) / 1024;
      const hasFrame = assignedTasks.some((t) => t.isFrameCritical);
      const hasIo = assignedTasks.some((t) => t.ioWaitRatio > 0.25);

      let ratio = peakDemand * 1.05;
      if (hasFrame) {
        ratio = Math.max(0.58, Math.min(0.95, peakDemand * 1.18));
      } else if (hasIo) {
        // I/O 喚醒給適度短脈衝，不拉滿
        ratio = Math.max(0.42, Math.min(0.75, peakDemand * 0.95));
      } else {
        ratio = Math.min(0.72, peakDemand * 0.85);
      }

      if (headroom < 0.35 && !hasFrame) {
        ratio *= 0.72;
      } else if (headroom < 0.2 && hasFrame) {
        ratio = Math.min(ratio, 0.84);
      }

      clusterFreqMhz[cl.id] = pickOppByRatio(cl.oppsMhz, ratio, cl.maxAllowedFreqMhz);
    }

    return { coreAssignments, clusterFreqMhz };
  },
};
