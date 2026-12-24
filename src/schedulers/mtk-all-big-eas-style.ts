import type {
  ClusterObservation,
  SchedulerDecision,
  SchedulerObservation,
  SchedulerPlugin,
  SoCProfile,
} from '../sim/types';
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
 * MediaTek 全大核 EAS 風格近似調度器（搭配 Dimensity 9400 / 9500 預設）：
 * 概念：在缺乏傳統小核（A520）的全大核結構下，依據「邊際能效成本」估算
 * ΔPower / ΔCapacity，將一般負載收斂至中低頻寬幅甜蜜點，僅於前景幀與
 * 高瞬態需求才提升至大核／Ultra 核並隨熱餘量平滑收斂。
 */
let cachedClusterEfficiencyOrder: string[] | null = null;

function orderClustersByMidBandEfficiency(
  clusters: readonly ClusterObservation[],
): ClusterObservation[] {
  if (cachedClusterEfficiencyOrder) {
    const rank = new Map(cachedClusterEfficiencyOrder.map((id, i) => [id, i]));
    return [...clusters].sort((a, b) => (rank.get(a.id) ?? 99) - (rank.get(b.id) ?? 99));
  }
  return [...clusters].sort((a, b) => tierRank(a.tier) - tierRank(b.tier));
}

export const mtkAllBigEasStyleScheduler: SchedulerPlugin = {
  id: 'mtk-all-big-eas-style',
  name: 'MediaTek 全大核 EAS 風格（能效邊際選核）',
  shortLabel: 'MTK-EAS*',
  styleDisclaimer:
    '風格近似（*）：模擬全大核拓撲下依能效邊際成本 (ΔP/Δcap) 選核與甜點頻縮放概念，非 MediaTek 原廠韌體實作。',
  reset(soc: SoCProfile): void {
    // 預先依各叢集 45% OPP 的動態單位能耗由低到高排序（純利用公開 SoC 規格）
    const scored = soc.clusters.map((cl) => {
      const idx = Math.min(cl.opps.length - 1, Math.floor(cl.opps.length * 0.45));
      const opp = cl.opps[idx]!;
      const rate = (opp.freqMhz / 1000) * cl.ipcFactor;
      const costPerWork = (opp.dynamicPowerMw + cl.leakageBaseMw) / Math.max(1e-6, rate);
      return { id: cl.id, costPerWork };
    });
    scored.sort((a, b) => a.costPerWork - b.costPerWork);
    cachedClusterEfficiencyOrder = scored.map((s) => s.id);
  },
  decide(obs: SchedulerObservation): SchedulerDecision {
    const coreAssignments = initEmptyAssignments(obs);
    const assigned = new Set<number>();
    const tasks = sortTasksByPriority(obs.tasks);
    const headroom = obs.thermal.thermalHeadroom;

    const frameTasks = tasks.filter((t) => t.isFrameCritical);
    const interactiveTasks = tasks.filter(
      (t) => !t.isFrameCritical && t.kind === 'interactive_burst',
    );
    const ioTasks = tasks.filter((t) => !t.isFrameCritical && t.kind === 'io_worker');
    const bgTasks = tasks.filter((t) => !t.isFrameCritical && t.kind === 'bg_compute');

    const coresDesc = sortCoresByTierDesc(obs.cores);
    const effClusters = orderClustersByMidBandEfficiency(obs.clusters);
    const effClusterRank = new Map(effClusters.map((c, i) => [c.id, i]));
    const coresByEasCost = [...obs.cores].sort((a, b) => {
      const diff = (effClusterRank.get(a.clusterId) ?? 99) - (effClusterRank.get(b.clusterId) ?? 99);
      return diff !== 0 ? diff : a.coreId - b.coreId;
    });

    // 前景幀：熱餘量充裕用 Prime/Big，高熱壓退回中高能效大核群避免過早觸發硬降頻
    const framePool =
      headroom >= 0.38
        ? coresDesc
        : coresByEasCost.concat(coresDesc).filter((c, i, arr) => arr.findIndex((x) => x.coreId === c.coreId) === i);
    assignTasksPreservingAffinity(frameTasks, framePool, coreAssignments, assigned);

    // 互動突發：優先派到中高能效群或 Prime（若仍空閒），保護低延遲
    assignTasksPreservingAffinity(
      interactiveTasks,
      coresDesc.slice(0, Math.max(2, Math.ceil(coresDesc.length * 0.6))).concat(coresByEasCost),
      coreAssignments,
      assigned,
    );

    // I/O 與背景嚴格優先填滿最低邊際成本叢集，全大核低頻並跑維持高 Perf/Watt
    assignTasksPreservingAffinity(ioTasks, coresByEasCost, coreAssignments, assigned);

    const bgLimit =
      headroom < 0.28
        ? Math.max(2, Math.floor(obs.cores.length * 0.5))
        : obs.cores.length;
    assignTasksPreservingAffinity(bgTasks, coresByEasCost.slice(0, bgLimit), coreAssignments, assigned);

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
      const peakDemand =
        Math.max(...assignedTasks.map((t) => Math.max(t.ewmaUtil, t.recentWindowDemand * 0.9))) /
        1024;
      const thermalScale = headroom < 0.22 ? 0.72 : headroom < 0.4 ? 0.85 : 1.0;

      // 全大核核心的甜點區間在中低頻：即使多執行緒也壓在低中 OPP 避免 V^2*f 陡升
      let ratio: number;
      if (hasFrame) {
        ratio = Math.max(0.5, Math.min(0.86, peakDemand * 1.08)) * (headroom < 0.22 ? 0.86 : 1.0);
      } else if (hasBurst) {
        ratio = Math.max(0.45, Math.min(0.78, peakDemand * 0.98)) * thermalScale;
      } else {
        ratio = Math.min(0.52, peakDemand * 0.65) * thermalScale;
      }

      clusterFreqMhz[cl.id] = pickOppByRatio(cl.oppsMhz, ratio, cl.maxAllowedFreqMhz);
    }

    return { coreAssignments, clusterFreqMhz };
  },
};

export const mtkAllBigCoreSortHelper = sortCoresByTierAsc;
