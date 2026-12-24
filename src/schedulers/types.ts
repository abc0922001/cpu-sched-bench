import type {
  BlindTaskView,
  ClusterObservation,
  CoreObservation,
  SchedulerObservation,
  SchedulerPlugin,
} from '../sim/types';

export function tierRank(tier: ClusterObservation['tier']): number {
  switch (tier) {
    case 'prime':
      return 3;
    case 'big':
      return 2;
    case 'mid':
      return 1;
    case 'little':
      return 0;
  }
}

export function pickOppAtOrAbove(oppsMhz: readonly number[], targetMhz: number, maxAllowedMhz: number): number {
  const minFreq = oppsMhz[0]!;
  let chosen = minFreq;
  for (const f of oppsMhz) {
    if (f > maxAllowedMhz + 1e-6) break;
    chosen = f;
    if (f >= targetMhz - 1e-6) break;
  }
  return chosen;
}

export function pickOppByRatio(oppsMhz: readonly number[], ratio: number, maxAllowedMhz: number): number {
  const allowed = oppsMhz.filter((f) => f <= maxAllowedMhz + 1e-6);
  if (allowed.length === 0) return oppsMhz[0]!;
  const clamped = Math.max(0, Math.min(1, ratio));
  const idx = Math.round(clamped * (allowed.length - 1));
  return allowed[idx]!;
}

export function sortCoresByTierDesc(cores: readonly CoreObservation[]): CoreObservation[] {
  return [...cores].sort((a, b) => {
    const diff = tierRank(b.tier) - tierRank(a.tier);
    return diff !== 0 ? diff : a.coreId - b.coreId;
  });
}

export function sortCoresByTierAsc(cores: readonly CoreObservation[]): CoreObservation[] {
  return [...cores].sort((a, b) => {
    const diff = tierRank(a.tier) - tierRank(b.tier);
    return diff !== 0 ? diff : a.coreId - b.coreId;
  });
}

export function sortTasksByPriority(tasks: readonly BlindTaskView[]): BlindTaskView[] {
  return [...tasks].sort((a, b) => {
    if (a.isFrameCritical !== b.isFrameCritical) {
      return a.isFrameCritical ? -1 : 1;
    }
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.arrivalMs !== b.arrivalMs) return a.arrivalMs - b.arrivalMs;
    return a.id - b.id;
  });
}

export function assignTasksPreservingAffinity(
  tasks: readonly BlindTaskView[],
  candidateCores: readonly CoreObservation[],
  assignments: Record<number, number | null>,
  assignedTaskIds: Set<number>,
): void {
  const freeCores = candidateCores.filter((c) => assignments[c.coreId] === null);
  if (freeCores.length === 0) return;

  // 嚴格遵守優先級：先依傳入順序選出能放進空閒核心數量的任務，防止低優先級任務靠舊親和性反搶高優先級任務
  const eligibleTasks: BlindTaskView[] = [];
  for (const t of tasks) {
    if (assignedTaskIds.has(t.id)) continue;
    eligibleTasks.push(t);
    if (eligibleTasks.length >= freeCores.length) break;
  }
  if (eligibleTasks.length === 0) return;

  const freeCoreSet = new Set<number>(freeCores.map((c) => c.coreId));
  const unassignedEligible: BlindTaskView[] = [];

  // 第一輪：替獲選任務保留仍在候選空閒核心集合內的親和性
  for (const t of eligibleTasks) {
    if (
      t.prevCoreId !== null &&
      freeCoreSet.has(t.prevCoreId) &&
      assignments[t.prevCoreId] === null
    ) {
      assignments[t.prevCoreId] = t.id;
      assignedTaskIds.add(t.id);
    } else {
      unassignedEligible.push(t);
    }
  }

  // 第二輪：其餘獲選任務依候選核心順序填補
  let coreIdx = 0;
  for (const t of unassignedEligible) {
    while (coreIdx < freeCores.length && assignments[freeCores[coreIdx]!.coreId] !== null) {
      coreIdx += 1;
    }
    if (coreIdx >= freeCores.length) break;
    const targetCore = freeCores[coreIdx]!;
    assignments[targetCore.coreId] = t.id;
    assignedTaskIds.add(t.id);
    coreIdx += 1;
  }
}

export function initEmptyAssignments(obs: SchedulerObservation): Record<number, number | null> {
  const map: Record<number, number | null> = {};
  for (const c of obs.cores) map[c.coreId] = null;
  return map;
}

export type SchedulerRegistryEntry = SchedulerPlugin;
