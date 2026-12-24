import { clampToLegalOpp, computeWorkRatePerMs, getMaxAllowedOpp } from './dvfs';
import { buildSchedulerObservation, computeHistoricalIoWaitRatio } from './observation-filter';
import {
  clamp,
  computeCoreLeakageMw,
  createInitialThermalState,
  stepThermalNetwork,
  type ThermalState,
} from './thermal';
import {
  VSYNC_EPSILON_MS,
  VSYNC_PERIOD_MS,
  type ClusterSpec,
  type CoreTickSnapshot,
  type FrameRecord,
  type FrameStatus,
  type InternalTaskState,
  type ObservationMode,
  type OppStep,
  type RawSimMetrics,
  type ScheduledTaskTemplate,
  type SchedulerDecision,
  type SchedulerObservation,
  type SchedulerPlugin,
  type SimConfig,
  type SimTickTelemetry,
  type SoCProfile,
  type WorkloadPlan,
} from './types';

export interface PreparedSimStep {
  obs: SchedulerObservation;
  tickStart: number;
  tickEnd: number;
  dtMs: number;
}

interface CoreRuntime {
  coreId: number;
  clusterIndex: number;
  clusterId: string;
  tier: ClusterSpec['tier'];
  activeTaskId: number | null;
  lastUtil: number;
  dvfsStallRemainingMs: number;
  migrationStallRemainingMs: number;
}

interface ClusterRuntime {
  spec: ClusterSpec;
  currentOpp: OppStep;
  maxAllowedOpp: OppStep;
  dvfsStallRemainingMs: number;
}

export function classifyFrameDrops(frameTimeMs: number): {
  droppedFrames: number;
  status: FrameStatus;
} {
  if (frameTimeMs <= VSYNC_PERIOD_MS + VSYNC_EPSILON_MS) {
    return { droppedFrames: 0, status: 'ok' };
  }
  const droppedFrames = Math.max(
    1,
    Math.ceil((frameTimeMs - VSYNC_EPSILON_MS) / VSYNC_PERIOD_MS) - 1,
  );
  return {
    droppedFrames,
    status: droppedFrames >= 2 ? 'jank' : 'drop1',
  };
}

export class SimulationEngine {
  readonly soc: SoCProfile;
  readonly scheduler: SchedulerPlugin;
  readonly workload: WorkloadPlan;
  readonly observationMode: ObservationMode;
  readonly tickMs: number;

  private timeMs = 0;
  private finished = false;
  private nextTaskIdx = 0;
  private nextTaskId = 1;
  private readonly sortedTemplates: ScheduledTaskTemplate[];
  private readonly pairTaskIdMap = new Map<string, number>();
  private readonly tasks = new Map<number, InternalTaskState>();
  private readonly liveTaskIds = new Set<number>();
  private readonly clusters: ClusterRuntime[] = [];
  private readonly cores: CoreRuntime[] = [];
  private readonly thermal: ThermalState;

  private readonly frames: FrameRecord[] = [];
  private currentDropStreak = 0;
  private totalWorkUnitsCompleted = 0;
  private totalEnergyMj = 0;
  private sumTCoreC = 0;
  private sumTSkinC = 0;
  private peakTCoreC: number;
  private peakTSkinC: number;
  private thermalExcursionRaw = 0;
  private throttleDeficitSum = 0;
  private throttleTicks = 0;
  private severeThrottleTicks = 0;
  private prevThermalCapRatio = 1;
  private prevWasThrottled = false;
  private throttleSlewSum = 0;
  private throttleToggleCount = 0;
  private idleHighFreqWasteSum = 0;
  private burstLatenciesMs: number[] = [];
  private bgCompletedWorkUnits = 0;
  private bgTargetWorkUnits = 0;
  private migrationsTotal = 0;
  private decisionViolations = 0;
  private tickCount = 0;

  private readonly coolingStrengthInitial: number;
  private coolingChangedDuringRun = false;
  private touchedExtremeCooling: boolean;
  private isOfficialEligible: boolean;
  private settledIncompleteFrames = 0;
  private excludedInFlightFrames = 0;

  constructor(config: SimConfig) {
    this.soc = config.soc;
    this.scheduler = config.scheduler;
    this.workload = config.workload;
    this.observationMode = config.observationMode;
    this.tickMs = config.tickMs ?? 1;

    const initialCooling = clamp(config.coolingStrength, 0, 100);
    this.coolingStrengthInitial = initialCooling;
    this.touchedExtremeCooling = initialCooling === 0 || initialCooling === 100;
    this.isOfficialEligible =
      this.observationMode === 'blind' &&
      !this.touchedExtremeCooling &&
      initialCooling === 50;

    this.thermal = createInitialThermalState(
      this.soc.thermal,
      initialCooling,
      config.tEnvC ?? this.soc.thermal.tEnvDefaultC,
    );
    this.peakTCoreC = this.thermal.tCoreC;
    this.peakTSkinC = this.thermal.tSkinC;

    let coreIdCounter = 0;
    for (let ci = 0; ci < this.soc.clusters.length; ci += 1) {
      const spec = this.soc.clusters[ci]!;
      const minOpp = spec.opps[0]!;
      const maxOpp = getMaxAllowedOpp(spec, this.thermal.thermalCapRatio);
      this.clusters.push({
        spec,
        currentOpp: minOpp,
        maxAllowedOpp: maxOpp,
        dvfsStallRemainingMs: 0,
      });
      for (let k = 0; k < spec.coreCount; k += 1) {
        this.cores.push({
          coreId: coreIdCounter,
          clusterIndex: ci,
          clusterId: spec.id,
          tier: spec.tier,
          activeTaskId: null,
          lastUtil: 0,
          dvfsStallRemainingMs: 0,
          migrationStallRemainingMs: 0,
        });
        coreIdCounter += 1;
      }
    }

    this.sortedTemplates = [...this.workload.tasks].sort(
      (a, b) => a.arrivalMs - b.arrivalMs,
    );
    for (const tpl of this.sortedTemplates) {
      if (tpl.kind === 'bg_compute') {
        this.bgTargetWorkUnits += tpl.workUnits;
      }
    }

    if (this.scheduler.reset) {
      this.scheduler.reset(this.soc);
    }
  }

  get currentTimeMs(): number {
    return this.timeMs;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  get coolingStrength(): number {
    return this.thermal.coolingStrength;
  }

  get officialEligible(): boolean {
    return this.isOfficialEligible;
  }

  /**
   * 運行中無縫調整散熱強度（絕不重置模擬時間、任務或溫度狀態）。
   * 一旦觸及 0% / 100% 或偏離標稱 50%，永久鎖定 isOfficialEligible = false。
   */
  setCoolingStrength(value: number): void {
    const next = clamp(value, 0, 100);
    if (next !== this.thermal.coolingStrength) {
      this.coolingChangedDuringRun = true;
    }
    this.thermal.coolingStrength = next;
    if (next === 0 || next === 100) {
      this.touchedExtremeCooling = true;
      this.isOfficialEligible = false;
    } else if (next !== 50 || this.coolingChangedDuringRun) {
      this.isOfficialEligible = false;
    }
    if (next === 100) {
      this.thermal.tCoreC = this.thermal.tEnvC;
      this.thermal.tSkinC = this.thermal.tEnvC;
      this.thermal.thermalCapRatio = 1;
      this.thermal.thermalHeadroom = 1;
      for (const cl of this.clusters) {
        cl.maxAllowedOpp = getMaxAllowedOpp(cl.spec, 1);
      }
    }
  }

  prepareStep(): PreparedSimStep | null {
    if (this.finished) {
      return null;
    }

    const tickStart = this.timeMs;
    const tickEnd = Math.min(this.workload.durationMs, tickStart + this.tickMs);
    const dtMs = tickEnd - tickStart;

    // 1. 喚醒已到期的 I/O 阻塞任務（僅走訪活躍任務，避免 O(N^2) 掃描已完成幀）
    for (const id of this.liveTaskIds) {
      const task = this.tasks.get(id)!;
      if (
        task.state === 'blocked_io' &&
        task.ioResumeAtMs !== null &&
        task.ioResumeAtMs <= tickStart + VSYNC_EPSILON_MS
      ) {
        task.state = 'runnable';
        task.ioResumeAtMs = null;
      }
    }

    // 2. 注入本 tick 區間 [tickStart, tickEnd) 到達的新任務（保留精確亞毫秒到達時間）
    this.spawnArrivedTasks(tickEnd);

    // 3. 產生嚴格過濾後的觀測物件
    const liveTasksList: InternalTaskState[] = [];
    for (const id of this.liveTaskIds) {
      liveTasksList.push(this.tasks.get(id)!);
    }
    const obs = buildSchedulerObservation({
      timeMs: tickStart,
      tickMs: dtMs,
      mode: this.observationMode,
      clusters: this.clusters.map((cl) => ({
        id: cl.spec.id,
        tier: cl.spec.tier,
        currentFreqMhz: cl.currentOpp.freqMhz,
        maxAllowedFreqMhz: cl.maxAllowedOpp.freqMhz,
        oppsMhz: cl.spec.opps.map((o) => o.freqMhz),
      })),
      cores: this.cores.map((c) => ({
        coreId: c.coreId,
        clusterId: c.clusterId,
        tier: c.tier,
        activeTaskId: c.activeTaskId,
        utilization: c.lastUtil,
      })),
      thermal: {
        tCoreC: this.thermal.tCoreC,
        tSkinC: this.thermal.tSkinC,
        thermalHeadroom: this.thermal.thermalHeadroom,
        thermalCapRatio: this.thermal.thermalCapRatio,
      },
      internalTasks: liveTasksList,
    });

    return { obs, tickStart, tickEnd, dtMs };
  }

  step(): SimTickTelemetry {
    const prep = this.prepareStep();
    if (!prep) {
      return this.buildTelemetrySnapshot(0, 0, 0, [], []);
    }
    const decision = this.scheduler.decide(prep.obs);
    return this.commitStep(decision, prep.tickStart, prep.tickEnd, prep.dtMs);
  }

  commitStep(
    decision: SchedulerDecision,
    tickStart: number,
    tickEnd: number,
    dtMs: number,
    extraViolations = 0,
  ): SimTickTelemetry {
    if (extraViolations > 0) {
      this.decisionViolations += extraViolations;
    }

    // 4a. 叢集頻率切換（漏填維持現行頻率，並受硬體 thermalCapRatio 鉗制）
    for (const cl of this.clusters) {
      const requestedFreq = decision.clusterFreqMhz[cl.spec.id];
      const nextOpp =
        requestedFreq !== undefined
          ? clampToLegalOpp(cl.spec, requestedFreq, this.thermal.thermalCapRatio)
          : clampToLegalOpp(cl.spec, cl.currentOpp.freqMhz, this.thermal.thermalCapRatio);

      if (nextOpp.freqMhz !== cl.currentOpp.freqMhz) {
        cl.currentOpp = nextOpp;
        cl.dvfsStallRemainingMs = Math.max(
          cl.dvfsStallRemainingMs,
          cl.spec.dvfsTransitionUs / 1000,
        );
      }
      cl.maxAllowedOpp = getMaxAllowedOpp(cl.spec, this.thermal.thermalCapRatio);
    }

    // 4b. 核心指派（同一 taskId 多核指派時最小 coreId 勝出；漏填 coreId 視為閒置）
    const prevAssignments = new Map<number, number | null>();
    for (const core of this.cores) {
      prevAssignments.set(core.coreId, core.activeTaskId);
      core.activeTaskId = null;
    }
    for (const id of this.liveTaskIds) {
      const task = this.tasks.get(id)!;
      if (task.state === 'running') {
        task.state = 'runnable';
      }
      task.assignedCoreId = null;
    }

    const claimedTaskIds = new Set<number>();
    const migratedCores = new Set<number>();

    for (let ci = 0; ci < this.cores.length; ci += 1) {
      const core = this.cores[ci]!;
      const rawTaskId = decision.coreAssignments[core.coreId];
      if (rawTaskId === undefined || rawTaskId === null) {
        continue;
      }
      if (!Number.isInteger(rawTaskId) || claimedTaskIds.has(rawTaskId)) {
        this.decisionViolations += 1;
        continue;
      }
      const task = this.tasks.get(rawTaskId);
      if (!task || (task.state !== 'runnable' && task.state !== 'running')) {
        this.decisionViolations += 1;
        continue;
      }

      claimedTaskIds.add(rawTaskId);
      core.activeTaskId = rawTaskId;
      task.assignedCoreId = core.coreId;
      task.state = 'running';

      if (task.prevCoreId !== null && task.prevCoreId !== core.coreId) {
        const prevCore = this.cores[task.prevCoreId];
        const sameCluster = prevCore !== undefined && prevCore.clusterId === core.clusterId;
        const costUs = sameCluster
          ? this.soc.migrationCostUs.intraCluster
          : this.soc.migrationCostUs.interCluster;
        core.migrationStallRemainingMs += costUs / 1000;
        this.migrationsTotal += 1;
        migratedCores.add(core.coreId);
      }
      task.prevCoreId = core.coreId;
    }

    // 5. 步內連續時間插值執行（含同 tick UI → RenderThread 串接）
    const prevTCoreC = this.thermal.tCoreC;
    const newFrames: FrameRecord[] = [];
    let dynamicPowerMw = 0;
    let leakagePowerMw = 0;
    let idlePowerMw = 0;
    let totalActiveUtil = 0;
    let highFreqCoreCount = 0;
    let coreSnapshots: CoreTickSnapshot[] = [];

    // 叢集本 tick 的 DVFS stall 時間
    const clusterStallThisTick = this.clusters.map((cl) => {
      const used = Math.min(dtMs, cl.dvfsStallRemainingMs);
      cl.dvfsStallRemainingMs = Math.max(0, cl.dvfsStallRemainingMs - used);
      return used;
    });

    for (const core of this.cores) {
      const cl = this.clusters[core.clusterIndex]!;
      const maxOpp = cl.spec.opps[cl.spec.opps.length - 1]!;
      const nomOpp = cl.spec.opps[Math.floor(cl.spec.opps.length * 0.65)] ?? maxOpp;

      if (cl.currentOpp.freqMhz > maxOpp.freqMhz * 0.72) {
        highFreqCoreCount += 1;
      }

      const dvfsStall = clusterStallThisTick[core.clusterIndex]!;
      const migStall = Math.min(dtMs - dvfsStall, core.migrationStallRemainingMs);
      core.migrationStallRemainingMs = Math.max(0, core.migrationStallRemainingMs - migStall);

      const coreLeakMw = computeCoreLeakageMw(
        cl.spec.leakageBaseMw,
        cl.currentOpp.voltageMv,
        nomOpp.voltageMv,
        prevTCoreC,
        this.soc.thermal.leakageBetaPerK,
      );
      leakagePowerMw += coreLeakMw;

      let cursorMs = tickStart + dvfsStall + migStall;
      let activeTimeMs = 0;
      let currentTaskKind = core.activeTaskId !== null
        ? (this.tasks.get(core.activeTaskId)?.kind ?? null)
        : null;
      let currentTaskId = core.activeTaskId;

      if (currentTaskId !== null && cursorMs < tickEnd) {
        const ratePerMs = computeWorkRatePerMs(cl.spec, cl.currentOpp);
        let chainGuard = 0;
        let taskToRun: InternalTaskState | undefined = this.tasks.get(currentTaskId);

        while (taskToRun && cursorMs < tickEnd - VSYNC_EPSILON_MS && chainGuard < 4) {
          chainGuard += 1;
          // 任務若在 tick 中間才到達，執行起點對齊精確到達時間
          if (taskToRun.arrivalMs > cursorMs) {
            cursorMs = taskToRun.arrivalMs;
          }
          if (cursorMs >= tickEnd - VSYNC_EPSILON_MS) {
            break;
          }

          currentTaskId = taskToRun.id;
          currentTaskKind = taskToRun.kind;
          const availMs = tickEnd - cursorMs;
          const workToIoLimit = this.getWorkUntilNextIoEvent(taskToRun);
          const workCapable = ratePerMs * availMs;

          const effectiveTargetWork =
            workToIoLimit !== null
              ? Math.min(taskToRun.remainingWorkUnits, workToIoLimit)
              : taskToRun.remainingWorkUnits;

          if (workCapable + 1e-12 >= effectiveTargetWork) {
            const spentMs = effectiveTargetWork / ratePerMs;
            cursorMs += spentMs;
            activeTimeMs += spentMs;
            taskToRun.executedWorkUnits += effectiveTargetWork;
            taskToRun.remainingWorkUnits = Math.max(
              0,
              taskToRun.remainingWorkUnits - effectiveTargetWork,
            );
            taskToRun.runtimeMs += spentMs;
            this.totalWorkUnitsCompleted += effectiveTargetWork;
            if (taskToRun.kind === 'bg_compute') {
              this.bgCompletedWorkUnits += effectiveTargetWork;
            }

            // 檢查是否觸發 I/O 阻塞
            const triggeredIo = this.checkAndTriggerIo(taskToRun, cursorMs);
            if (triggeredIo) {
              core.activeTaskId = null;
              taskToRun.assignedCoreId = null;
              taskToRun = undefined;
              break;
            }

            // 任務完成
            if (taskToRun.remainingWorkUnits <= 1e-9) {
              taskToRun.remainingWorkUnits = 0;
              taskToRun.state = 'done';
              taskToRun.completedAtMs = cursorMs;
              taskToRun.assignedCoreId = null;
              this.liveTaskIds.delete(taskToRun.id);

              if (taskToRun.kind === 'interactive_burst') {
                this.burstLatenciesMs.push(cursorMs - taskToRun.arrivalMs);
              }

              // 若為 render_frame，記錄精確亞毫秒完成幀時間
              if (
                taskToRun.kind === 'render_frame' &&
                taskToRun.frameId !== null &&
                taskToRun.frameArrivalMs !== null
              ) {
                const frameTimeMs = cursorMs - taskToRun.frameArrivalMs;
                const { droppedFrames, status } = classifyFrameDrops(frameTimeMs);
                this.currentDropStreak = droppedFrames > 0 ? this.currentDropStreak + 1 : 0;
                const rec: FrameRecord = {
                  frameId: taskToRun.frameId,
                  arrivalMs: taskToRun.frameArrivalMs,
                  finishMs: cursorMs,
                  frameTimeMs,
                  droppedFrames,
                  streak: this.currentDropStreak,
                  status,
                };
                this.frames.push(rec);
                newFrames.push(rec);
              }

              // 同 tick UI → RenderThread 立即串接
              if (taskToRun.linkedRenderTaskId !== null) {
                const renderTask = this.tasks.get(taskToRun.linkedRenderTaskId);
                if (renderTask && renderTask.state === 'waiting_parent') {
                  renderTask.state = 'runnable';
                  renderTask.arrivalMs = cursorMs;
                  renderTask.prevCoreId = core.coreId;
                  renderTask.assignedCoreId = core.coreId;
                  renderTask.state = 'running';
                  core.activeTaskId = renderTask.id;
                  taskToRun = renderTask;
                  continue;
                }
              }

              core.activeTaskId = null;
              taskToRun = undefined;
              break;
            }
          } else {
            cursorMs = tickEnd;
            activeTimeMs += availMs;
            taskToRun.executedWorkUnits += workCapable;
            taskToRun.remainingWorkUnits = Math.max(
              0,
              taskToRun.remainingWorkUnits - workCapable,
            );
            taskToRun.runtimeMs += availMs;
            this.totalWorkUnitsCompleted += workCapable;
            if (taskToRun.kind === 'bg_compute') {
              this.bgCompletedWorkUnits += workCapable;
            }
            break;
          }
        }
      }

      const util = clamp(activeTimeMs / Math.max(1e-9, dtMs), 0, 1);
      core.lastUtil = util;
      totalActiveUtil += util;

      dynamicPowerMw += cl.currentOpp.dynamicPowerMw * util;
      idlePowerMw += cl.spec.idlePowerMw * (1 - util);

      coreSnapshots.push({
        coreId: core.coreId,
        clusterId: core.clusterId,
        tier: core.tier,
        freqMhz: cl.currentOpp.freqMhz,
        maxAllowedFreqMhz: cl.maxAllowedOpp.freqMhz,
        utilization: util,
        activeTaskKind: currentTaskKind,
        activeTaskId: currentTaskId,
        migrated: migratedCores.has(core.coreId),
      });
    }

    // 6. 更新所有活躍任務的等待時間、I/O 歷史與 EWMA / 視窗負載估算
    for (const id of this.liveTaskIds) {
      const task = this.tasks.get(id)!;
      if (task.state === 'done' || task.state === 'waiting_parent') {
        continue;
      }
      if (task.state === 'blocked_io') {
        task.observedIoBlockedMs += dtMs;
        task.ioWaitRatio = computeHistoricalIoWaitRatio(task);
        this.pushDemandSample(task, 0);
        continue;
      }
      task.runnableMs += dtMs;
      if (task.state === 'runnable') {
        task.totalWaitMs += dtMs;
        this.pushDemandSample(task, 320);
      } else {
        this.pushDemandSample(task, 980);
      }
      task.ioWaitRatio = computeHistoricalIoWaitRatio(task);
    }

    // 7. 推進二階 RC 熱網路（Backward Euler，半隱式漏電已在步驟 5 用 prevTCoreC 計算）
    const totalPowerMw = dynamicPowerMw + leakagePowerMw + idlePowerMw;
    this.totalEnergyMj += (totalPowerMw * dtMs) / 1000;

    const thermalObs = stepThermalNetwork(this.thermal, this.soc.thermal, totalPowerMw, dtMs);
    for (const cl of this.clusters) {
      cl.maxAllowedOpp = getMaxAllowedOpp(cl.spec, thermalObs.thermalCapRatio);
    }

    // 8. 累計統計指標
    this.tickCount += 1;
    this.sumTCoreC += thermalObs.tCoreC;
    this.sumTSkinC += thermalObs.tSkinC;
    if (thermalObs.tCoreC > this.peakTCoreC) this.peakTCoreC = thermalObs.tCoreC;
    if (thermalObs.tSkinC > this.peakTSkinC) this.peakTSkinC = thermalObs.tSkinC;

    const skinOver = Math.max(0, thermalObs.tSkinC - 33) / 12; // 33°C 溫感起算，45°C = 1.0
    const coreOver = Math.max(0, thermalObs.tCoreC - 55) / 35; // 55°C 熱壓起算，90°C = 1.0
    this.thermalExcursionRaw += Math.max(skinOver, coreOver) * dtMs;

    const deficit = 1 - thermalObs.thermalCapRatio;
    this.throttleDeficitSum += deficit * dtMs;
    const isThrottled = thermalObs.thermalCapRatio < 0.995;
    if (thermalObs.thermalCapRatio < 0.999) {
      this.throttleTicks += 1;
    }
    if (thermalObs.thermalCapRatio < 0.72) {
      this.severeThrottleTicks += 1;
    }
    this.throttleSlewSum += Math.abs(thermalObs.thermalCapRatio - this.prevThermalCapRatio);
    if (isThrottled !== this.prevWasThrottled) {
      this.throttleToggleCount += 1;
      this.prevWasThrottled = isThrottled;
    }
    this.prevThermalCapRatio = thermalObs.thermalCapRatio;

    const avgUtil = totalActiveUtil / Math.max(1, this.cores.length);
    const highFreqRatio = highFreqCoreCount / Math.max(1, this.cores.length);
    if (avgUtil < 0.25 && highFreqRatio > 0.35) {
      this.idleHighFreqWasteSum += (highFreqRatio - avgUtil) * dtMs;
    }

    this.timeMs = tickEnd;
    if (this.timeMs >= this.workload.durationMs - VSYNC_EPSILON_MS) {
      this.finished = true;
      this.settleIncompleteFramesAtEnd(newFrames);
    }

    return this.buildTelemetrySnapshot(
      dynamicPowerMw,
      leakagePowerMw,
      idlePowerMw,
      coreSnapshots,
      newFrames,
    );
  }

  runToCompletion(): RawSimMetrics {
    while (!this.finished) {
      this.step();
    }
    return this.getMetrics();
  }

  getMetrics(): RawSimMetrics {
    const dur = Math.max(1, this.timeMs);
    const ticks = Math.max(1, this.tickCount);
    return {
      durationMs: this.timeMs,
      frames: [...this.frames],
      settledIncompleteFrames: this.settledIncompleteFrames,
      excludedInFlightFrames: this.excludedInFlightFrames,
      totalWorkUnitsCompleted: this.totalWorkUnitsCompleted,
      totalEnergyMj: this.totalEnergyMj,
      avgPowerMw: (this.totalEnergyMj * 1000) / dur,
      peakTCoreC: this.peakTCoreC,
      peakTSkinC: this.peakTSkinC,
      avgTCoreC: this.sumTCoreC / ticks,
      avgTSkinC: this.sumTSkinC / ticks,
      thermalExcursionScoreRaw: this.thermalExcursionRaw / dur,
      throttleDeficitAvg: this.throttleDeficitSum / dur,
      throttleTicksRatio: this.throttleTicks / ticks,
      severeThrottleTicksRatio: this.severeThrottleTicks / ticks,
      throttleSlewPerSec: this.throttleSlewSum / Math.max(0.001, dur / 1000),
      throttleToggleCount: this.throttleToggleCount,
      idleHighFreqWasteRatio: this.idleHighFreqWasteSum / dur,
      burstLatenciesMs: [...this.burstLatenciesMs],
      bgCompletedWorkUnits: this.bgCompletedWorkUnits,
      bgTargetWorkUnits: this.bgTargetWorkUnits,
      migrationsTotal: this.migrationsTotal,
      decisionViolations: this.decisionViolations,
      coolingStrengthInitial: this.coolingStrengthInitial,
      coolingStrengthFinal: this.thermal.coolingStrength,
      touchedExtremeCooling: this.touchedExtremeCooling,
      coolingChangedDuringRun: this.coolingChangedDuringRun,
      isOfficialEligible: this.isOfficialEligible,
    };
  }

  private spawnArrivedTasks(tickEnd: number): void {
    while (this.nextTaskIdx < this.sortedTemplates.length) {
      const tpl = this.sortedTemplates[this.nextTaskIdx]!;
      if (tpl.arrivalMs >= tickEnd - VSYNC_EPSILON_MS) {
        break;
      }
      this.nextTaskIdx += 1;

      const id = this.nextTaskId;
      this.nextTaskId += 1;

      const parentId =
        tpl.dependsOnPairKey !== undefined
          ? (this.pairTaskIdMap.get(tpl.dependsOnPairKey) ?? null)
          : null;

      const ioEvents = (tpl.ioEvents ?? []).map((ev) => ({
        triggerExecutedWork: ev.triggerRatio * tpl.workUnits,
        durationMs: ev.durationMs,
        triggered: false,
      }));

      const state: InternalTaskState = {
        id,
        kind: tpl.kind,
        priority: tpl.priority,
        arrivalMs: tpl.arrivalMs,
        deadlineMs: tpl.deadlineMs,
        totalWorkUnits: tpl.workUnits,
        remainingWorkUnits: tpl.workUnits,
        executedWorkUnits: 0,
        runtimeMs: 0,
        observedIoBlockedMs: 0,
        runnableMs: 0,
        ewmaUtil: tpl.isFrameCritical ? 650 : 280,
        recentWindowDemand: tpl.isFrameCritical ? 680 : 280,
        windowHistory: [],
        ioWaitRatio: 0,
        isFrameCritical: tpl.isFrameCritical,
        frameId: tpl.frameId,
        parentTaskId: parentId,
        linkedRenderTaskId: null,
        prevCoreId: null,
        assignedCoreId: null,
        state: parentId !== null ? 'waiting_parent' : 'runnable',
        completedAtMs: null,
        ioEvents,
        ioResumeAtMs: null,
        totalWaitMs: 0,
        frameArrivalMs: tpl.frameArrivalMs,
      };

      this.tasks.set(id, state);
      this.liveTaskIds.add(id);

      if (tpl.pairKey !== undefined) {
        this.pairTaskIdMap.set(tpl.pairKey, id);
      }
      if (parentId !== null) {
        const parentTask = this.tasks.get(parentId);
        if (parentTask) {
          parentTask.linkedRenderTaskId = id;
        }
      }
    }
  }

  private getWorkUntilNextIoEvent(task: InternalTaskState): number | null {
    for (const ev of task.ioEvents) {
      if (!ev.triggered) {
        const dist = ev.triggerExecutedWork - task.executedWorkUnits;
        return Math.max(0, dist);
      }
    }
    return null;
  }

  private checkAndTriggerIo(task: InternalTaskState, cursorMs: number): boolean {
    for (const ev of task.ioEvents) {
      if (!ev.triggered && task.executedWorkUnits + 1e-9 >= ev.triggerExecutedWork) {
        ev.triggered = true;
        task.state = 'blocked_io';
        task.ioResumeAtMs = cursorMs + ev.durationMs;
        return true;
      }
    }
    return false;
  }

  private pushDemandSample(task: InternalTaskState, sample: number): void {
    task.ewmaUtil = task.ewmaUtil * 0.85 + sample * 0.15;
    task.windowHistory.push(sample);
    if (task.windowHistory.length > 16) {
      task.windowHistory.shift();
    }
    let sum = 0;
    for (let i = 0; i < task.windowHistory.length; i += 1) {
      sum += task.windowHistory[i]!;
    }
    task.recentWindowDemand =
      task.windowHistory.length > 0 ? sum / task.windowHistory.length : sample;
  }

  /**
   * 模擬結束時尚未完成幀的確定性結算規則：
   * - durationMs - frameArrivalMs > VSYNC_PERIOD_MS + EPS：以該耗時結算並計入掉幀。
   * - <= VSYNC_PERIOD_MS + EPS：屬末尾剛抵達尚未到期之在途幀，排除於分母。
   */
  private settleIncompleteFramesAtEnd(newFrames: FrameRecord[]): void {
    const endMs = this.workload.durationMs;
    const unfinishedRenderTasks: InternalTaskState[] = [];
    for (const id of this.liveTaskIds) {
      const task = this.tasks.get(id)!;
      if (
        task.kind === 'render_frame' &&
        task.state !== 'done' &&
        task.frameId !== null &&
        task.frameArrivalMs !== null
      ) {
        unfinishedRenderTasks.push(task);
      }
    }
    unfinishedRenderTasks.sort((a, b) => (a.frameId ?? 0) - (b.frameId ?? 0));

    for (const task of unfinishedRenderTasks) {
      const arrival = task.frameArrivalMs!;
      const elapsed = endMs - arrival;
      if (elapsed > VSYNC_PERIOD_MS + VSYNC_EPSILON_MS) {
        const { droppedFrames, status } = classifyFrameDrops(elapsed);
        this.currentDropStreak = droppedFrames > 0 ? this.currentDropStreak + 1 : 0;
        const rec: FrameRecord = {
          frameId: task.frameId!,
          arrivalMs: arrival,
          finishMs: endMs,
          frameTimeMs: elapsed,
          droppedFrames,
          streak: this.currentDropStreak,
          status,
          settledIncomplete: true,
        };
        this.frames.push(rec);
        newFrames.push(rec);
        this.settledIncompleteFrames += 1;
      } else {
        this.excludedInFlightFrames += 1;
      }
    }
  }

  private buildTelemetrySnapshot(
    dynamicPowerMw: number,
    leakagePowerMw: number,
    idlePowerMw: number,
    cores: CoreTickSnapshot[],
    newFrames: FrameRecord[],
  ): SimTickTelemetry {
    const totalPowerMw = dynamicPowerMw + leakagePowerMw + idlePowerMw;
    return {
      timeMs: this.timeMs,
      tCoreC: this.thermal.tCoreC,
      tSkinC: this.thermal.tSkinC,
      thermalCapRatio: this.thermal.thermalCapRatio,
      thermalHeadroom: this.thermal.thermalHeadroom,
      dynamicPowerMw,
      leakagePowerMw,
      idlePowerMw,
      totalPowerMw,
      totalEnergyMj: this.totalEnergyMj,
      cores,
      newFrames,
      coolingStrength: this.thermal.coolingStrength,
      isOfficialEligible: this.isOfficialEligible,
      decisionViolations: this.decisionViolations,
    };
  }
}
