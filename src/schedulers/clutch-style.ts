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
 * Clutch 風格近似調度器（搭配 Apple A20 Pro 預設）：
 * 概念：類似分層優先級桶（Clutch buckets）— 前景幀與互動短突發快速上 P 核完成
 * 並儘快回到休眠（Race-to-Sleep），背景與常駐工作嚴格限制在 E 核運作。
 */
export const clutchStyleScheduler: SchedulerPlugin = {
  id: 'clutch-style',
  name: 'Clutch 風格（優先級桶 + P 核短突發 / E 核回落）',
  shortLabel: 'Clutch*',
  styleDisclaimer: '風格近似（*）：模擬分層優先級桶與 P/E 雙層 Race-to-Sleep 概念，非 Apple 原廠韌體實作。',
  decide(obs: SchedulerObservation): SchedulerDecision {
    const coreAssignments = initEmptyAssignments(obs);
    const assigned = new Set<number>();
    const tasks = sortTasksByPriority(obs.tasks);
    const headroom = obs.thermal.thermalHeadroom;

    const pCores = sortCoresByTierDesc(obs.cores).filter(
      (c) => c.tier === 'prime' || c.tier === 'big',
    );
    const eCores = sortCoresByTierAsc(obs.cores).filter(
      (c) => c.tier === 'little' || c.tier === 'mid',
    );

    const bucketInteractive = tasks.filter(
      (t) => t.isFrameCritical || t.kind === 'interactive_burst',
    );
    const bucketUtility = tasks.filter(
      (t) => !t.isFrameCritical && t.kind === 'io_worker',
    );
    const bucketBackground = tasks.filter(
      (t) => !t.isFrameCritical && t.kind === 'bg_compute',
    );

    // 前景桶優先佔用 P 核，溢位才下放到 E/M 核
    assignTasksPreservingAffinity(
      bucketInteractive,
      pCores.concat(eCores),
      coreAssignments,
      assigned,
    );

    // Utility 桶僅在有餘力且未擠壓前景時使用 E/M 核
    assignTasksPreservingAffinity(
      bucketUtility,
      eCores.concat(pCores.filter((c) => coreAssignments[c.coreId] === null)),
      coreAssignments,
      assigned,
    );

    // 背景桶嚴格優先鎖在 E 核，避免無謂拉高 P 核時脈功耗
    const ePool = headroom < 0.25 ? eCores.slice(0, Math.max(2, Math.floor(eCores.length * 0.6))) : eCores;
    assignTasksPreservingAffinity(bucketBackground, ePool, coreAssignments, assigned);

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
      const hasBurst = assignedTasks.some((t) => t.kind === 'interactive_burst');
      const hasBgOnly = assignedTasks.every((t) => t.kind === 'bg_compute');
      const util = Math.max(...assignedTasks.map((t) => t.ewmaUtil)) / 1024;

      let ratio: number;
      if (hasFrame) {
        // Race-to-Sleep：給予較積極頻率快速完成幀並休眠，同時隨熱餘量適度收斂
        ratio = headroom < 0.25 ? 0.72 : headroom < 0.45 ? 0.84 : 0.92;
      } else if (hasBurst) {
        ratio = Math.max(0.55, Math.min(0.86, util * 1.15)) * (headroom < 0.3 ? 0.78 : 1.0);
      } else if (hasBgOnly) {
        // 背景於 E 核採甜點低中頻，追求極致 Perf/Watt
        ratio = headroom < 0.35 ? 0.22 : 0.38;
      } else {
        ratio = Math.max(0.28, Math.min(0.65, util * 0.85));
      }

      clusterFreqMhz[cl.id] = pickOppByRatio(cl.oppsMhz, ratio, cl.maxAllowedFreqMhz);
    }

    return { coreAssignments, clusterFreqMhz };
  },
};
