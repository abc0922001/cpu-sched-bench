import type {
  BlindTaskView,
  ClusterObservation,
  CoreObservation,
  InternalTaskState,
  ObservationMode,
  OmniscientTaskView,
  SchedulerObservation,
  ThermalObservation,
} from './types';

/**
 * 嚴格白名單觀測過濾器：
 * - blind 模式：逐欄重建純物件，絕不使用展開運算子或 delete，確保
 *   totalWorkUnits / remainingWorkUnits / ioEvents 等內部機密不存在於物件與原型鏈上。
 * - ioWaitRatio：僅由任務已發生的歷史統計 (observedIoBlockedMs / (observedIoBlockedMs + runtimeMs))
 *   推算，絕不讀取負載設定或未來阻塞資訊。
 */
export function computeHistoricalIoWaitRatio(task: InternalTaskState): number {
  const total = task.observedIoBlockedMs + task.runtimeMs;
  if (total <= 0) return 0;
  return task.observedIoBlockedMs / total;
}

function buildBlindTaskView(task: InternalTaskState): BlindTaskView {
  return {
    id: task.id,
    kind: task.kind,
    priority: task.priority,
    arrivalMs: task.arrivalMs,
    deadlineMs: task.deadlineMs,
    runtimeMs: task.runtimeMs,
    runnableMs: task.runnableMs,
    ewmaUtil: task.ewmaUtil,
    recentWindowDemand: task.recentWindowDemand,
    ioWaitRatio: computeHistoricalIoWaitRatio(task),
    isFrameCritical: task.isFrameCritical,
    frameId: task.frameId,
    prevCoreId: task.prevCoreId,
    state: task.state === 'running' ? 'running' : 'runnable',
  };
}

function buildOmniscientTaskView(task: InternalTaskState): OmniscientTaskView {
  return {
    ...buildBlindTaskView(task),
    totalWorkUnits: task.totalWorkUnits,
    remainingWorkUnits: task.remainingWorkUnits,
  };
}

export function buildSchedulerObservation(params: {
  timeMs: number;
  tickMs: number;
  mode: ObservationMode;
  clusters: readonly ClusterObservation[];
  cores: readonly CoreObservation[];
  thermal: ThermalObservation;
  internalTasks: readonly InternalTaskState[];
}): SchedulerObservation {
  const visibleTasks: (BlindTaskView | OmniscientTaskView)[] = [];

  for (let i = 0; i < params.internalTasks.length; i += 1) {
    const task = params.internalTasks[i]!;
    if (task.state !== 'runnable' && task.state !== 'running') {
      continue;
    }
    visibleTasks.push(
      params.mode === 'blind'
        ? buildBlindTaskView(task)
        : buildOmniscientTaskView(task),
    );
  }

  return {
    timeMs: params.timeMs,
    tickMs: params.tickMs,
    mode: params.mode,
    clusters: params.clusters.map((c) => ({
      id: c.id,
      tier: c.tier,
      currentFreqMhz: c.currentFreqMhz,
      maxAllowedFreqMhz: c.maxAllowedFreqMhz,
      oppsMhz: [...c.oppsMhz],
    })),
    cores: params.cores.map((c) => ({
      coreId: c.coreId,
      clusterId: c.clusterId,
      tier: c.tier,
      activeTaskId: c.activeTaskId,
      utilization: c.utilization,
    })),
    thermal: {
      tCoreC: params.thermal.tCoreC,
      tSkinC: params.thermal.tSkinC,
      thermalHeadroom: params.thermal.thermalHeadroom,
      thermalCapRatio: params.thermal.thermalCapRatio,
    },
    tasks: visibleTasks,
  };
}
