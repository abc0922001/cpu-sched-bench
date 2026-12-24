export type ConfidenceLevel = 'high' | 'medium' | 'low';
export type ObservationMode = 'blind' | 'omniscient';
export type WorkloadTier = 'light' | 'medium' | 'heavy' | 'extreme';
export type ClusterTier = 'prime' | 'big' | 'mid' | 'little';
export type TaskKind =
  | 'ui_frame'
  | 'render_frame'
  | 'interactive_burst'
  | 'io_worker'
  | 'bg_compute';

export interface FieldProvenance {
  field: string;
  source: string;
  sourceUrl?: string; // 僅有確切公開來源 URL 時才可標記 confidence: 'high'
  verifiedAt: string; // ISO 日期，如 "2026-12-24"
  confidence: ConfidenceLevel;
  approximationNote: string;
}

export interface OppStep {
  freqMhz: number;
  voltageMv: number;
  dynamicPowerMw: number; // 單核滿載動態功耗 (mW)
  capacity: number; // 正規化算力 (1..1024，近似 EAS capacity)
}

export interface ClusterSpec {
  id: string;
  name: string;
  tier: ClusterTier;
  coreCount: number;
  archName: string;
  ipcFactor: number; // 相對基準架構每週期有效算力係數
  opps: readonly OppStep[]; // 嚴格遞增
  idlePowerMw: number; // 單核淺休眠待命功耗 (mW)
  leakageBaseMw: number; // 25°C 標稱電壓下單核基準漏電功耗 (mW)
  dvfsTransitionUs: number; // 叢集調頻延遲 (us)，期間算力折損
}

export interface ThermalNetworkSpec {
  tEnvDefaultC: number; // 預設室溫 25°C
  cCoreJPerK: number; // 晶片裸晶熱容 C_core (J/K)
  cSkinJPerK: number; // 局部均熱板／中框等效熱容 C_skin (J/K)
  rCoreToSkinKPerW: number; // 裸晶→均熱板熱阻 R_cs (K/W)
  rSkinToEnvNomKPerW: number; // 50% 標稱散熱強度下均熱板→環境熱阻 R_sa (K/W)
  leakageBetaPerK: number; // 漏電溫度指數係數 β (1/K)
  tCoreSoftThrottleC: number;
  tCoreHardThrottleC: number;
  tSkinSoftThrottleC: number;
  tSkinHardThrottleC: number;
  minThrottleRatio: number; // 最深降頻保底比例 (例如 0.25)
}

export interface SoCProfile {
  id: string;
  name: string;
  vendor: 'Google' | 'Qualcomm' | 'Apple' | 'MediaTek';
  processNode: string;
  architectureSummary: string;
  defaultSchedulerId: string;
  clusters: readonly ClusterSpec[];
  migrationCostUs: {
    intraCluster: number;
    interCluster: number;
  };
  thermal: ThermalNetworkSpec;
  provenance: readonly FieldProvenance[];
}

export interface InternalTaskState {
  id: number;
  kind: TaskKind;
  priority: number; // 0 (最高，前台幀) .. 100 (最低，背景壓測)
  arrivalMs: number;
  deadlineMs: number | null;
  totalWorkUnits: number; // [機密]
  remainingWorkUnits: number; // [機密]
  executedWorkUnits: number;
  runtimeMs: number;
  observedIoBlockedMs: number; // 僅累計已發生之 I/O 阻塞時間，供盲測計算 ioWaitRatio
  runnableMs: number;
  ewmaUtil: number; // 0..1024
  recentWindowDemand: number; // 近 16ms 視窗需求估算 (0..1024)
  windowHistory: number[]; // 近 16 tick 的歷史需求樣本
  ioWaitRatio: number; // 僅由歷史 observedIoBlockedMs 與 runtimeMs 推算
  isFrameCritical: boolean;
  frameId: number | null;
  parentTaskId: number | null; // RenderThread 等待 UI Thread 完成
  linkedRenderTaskId: number | null;
  prevCoreId: number | null;
  assignedCoreId: number | null;
  state: 'waiting_parent' | 'runnable' | 'running' | 'blocked_io' | 'done';
  completedAtMs: number | null;
  /** 本次執行尚餘的 I/O 觸發清單（內部機密，絕不外洩至盲測） */
  ioEvents: { triggerExecutedWork: number; durationMs: number; triggered: boolean }[];
  ioResumeAtMs: number | null;
  /** 統計指標 */
  totalWaitMs: number;
  /** 若為 UI/Render 幀任務，紀錄該幀精確到達時間 */
  frameArrivalMs: number | null;
  /** 背景壓測任務允許無限續跑時為 true */
  isPersistent?: boolean;
}

/** 盲測觀測契約：白名單重建純物件，結構上不存在 remainingWorkUnits / totalWorkUnits */
export interface BlindTaskView {
  readonly id: number;
  readonly kind: TaskKind;
  readonly priority: number;
  readonly arrivalMs: number;
  readonly deadlineMs: number | null;
  readonly runtimeMs: number;
  readonly runnableMs: number;
  readonly ewmaUtil: number;
  readonly recentWindowDemand: number;
  readonly ioWaitRatio: number;
  readonly isFrameCritical: boolean;
  readonly frameId: number | null;
  readonly prevCoreId: number | null;
  readonly state: 'runnable' | 'running';
}

export interface OmniscientTaskView extends BlindTaskView {
  readonly totalWorkUnits: number;
  readonly remainingWorkUnits: number;
}

export interface ClusterObservation {
  readonly id: string;
  readonly tier: ClusterTier;
  readonly currentFreqMhz: number;
  readonly maxAllowedFreqMhz: number;
  readonly oppsMhz: readonly number[];
}

export interface CoreObservation {
  readonly coreId: number;
  readonly clusterId: string;
  readonly tier: ClusterTier;
  readonly activeTaskId: number | null;
  readonly utilization: number;
}

export interface ThermalObservation {
  readonly tCoreC: number;
  readonly tSkinC: number;
  readonly thermalHeadroom: number; // 0..1
  readonly thermalCapRatio: number; // minThrottleRatio..1
}

export interface SchedulerObservation {
  readonly timeMs: number;
  readonly tickMs: number;
  readonly mode: ObservationMode;
  readonly clusters: readonly ClusterObservation[];
  readonly cores: readonly CoreObservation[];
  readonly thermal: ThermalObservation;
  readonly tasks: readonly (BlindTaskView | OmniscientTaskView)[];
}

export interface SchedulerDecision {
  readonly coreAssignments: Readonly<Record<number, number | null>>;
  readonly clusterFreqMhz: Readonly<Record<string, number>>;
}

export interface SchedulerPlugin {
  readonly id: string;
  readonly name: string;
  readonly shortLabel: string;
  readonly styleDisclaimer: string;
  reset?(soc: SoCProfile): void;
  decide(obs: SchedulerObservation): SchedulerDecision;
}

export interface ScheduledTaskTemplate {
  kind: TaskKind;
  priority: number;
  arrivalMs: number;
  deadlineMs: number | null;
  workUnits: number;
  isFrameCritical: boolean;
  frameId: number | null;
  frameArrivalMs: number | null;
  /** 若為 UI→RenderThread 串行對，此欄位為配對用的 key */
  pairKey?: string;
  dependsOnPairKey?: string;
  ioEvents?: { triggerRatio: number; durationMs: number }[];
}

export interface WorkloadPlan {
  tier: WorkloadTier;
  seed: string;
  durationMs: number;
  description: string;
  tasks: ScheduledTaskTemplate[];
  tEnvC?: number;
  suiteType?: SuiteType;
  perturbation?: WorkloadPerturbation;
}

export interface SimConfig {
  soc: SoCProfile;
  scheduler: SchedulerPlugin;
  workload: WorkloadPlan;
  observationMode: ObservationMode;
  coolingStrength: number; // 0..100
  tEnvC?: number;
  tickMs?: number; // 預設 1ms
}

export type FrameStatus = 'ok' | 'drop1' | 'jank';

export interface FrameRecord {
  frameId: number;
  arrivalMs: number;
  finishMs: number;
  frameTimeMs: number;
  droppedFrames: number;
  streak: number;
  status: FrameStatus;
  settledIncomplete?: boolean;
}

export interface CoreTickSnapshot {
  coreId: number;
  clusterId: string;
  tier: ClusterTier;
  freqMhz: number;
  maxAllowedFreqMhz: number;
  utilization: number;
  activeTaskKind: TaskKind | null;
  activeTaskId: number | null;
  migrated: boolean;
}

export interface SimTickTelemetry {
  timeMs: number;
  tCoreC: number;
  tSkinC: number;
  thermalCapRatio: number;
  thermalHeadroom: number;
  dynamicPowerMw: number;
  leakagePowerMw: number;
  idlePowerMw: number;
  totalPowerMw: number;
  totalEnergyMj: number;
  cores: CoreTickSnapshot[];
  newFrames: FrameRecord[];
  coolingStrength: number;
  isOfficialEligible: boolean;
  decisionViolations: number;
}

export interface RawSimMetrics {
  durationMs: number;
  frames: FrameRecord[];
  settledIncompleteFrames: number;
  excludedInFlightFrames: number;
  totalWorkUnitsCompleted: number;
  totalEnergyMj: number;
  avgPowerMw: number;
  peakTCoreC: number;
  peakTSkinC: number;
  avgTCoreC: number;
  avgTSkinC: number;
  thermalExcursionScoreRaw: number; // 溫升越界積分正規化量
  throttleDeficitAvg: number; // mean(1 - thermalCapRatio)
  throttleTicksRatio: number; // thermalCapRatio < 0.999 的比例
  severeThrottleTicksRatio: number; // 逼近硬上限重度降頻佔比 (thermalCapRatio < 0.72)
  throttleSlewPerSec: number; // 降頻比例變化斜率總和 / 秒 (|Δcap|/s)
  throttleToggleCount: number; // 進入/脫離降頻門檻的切換次數
  idleHighFreqWasteRatio: number; // 低負載仍維持高頻的時間占比
  burstLatenciesMs: number[]; // 非幀互動突發完成延遲
  bgCompletedWorkUnits: number;
  bgTargetWorkUnits: number;
  migrationsTotal: number;
  decisionViolations: number;
  coolingStrengthInitial: number;
  coolingStrengthFinal: number;
  touchedExtremeCooling: boolean;
  coolingChangedDuringRun: boolean;
  isOfficialEligible: boolean;
}

export interface ScoreBreakdown {
  fluency: number; // 0..35.0
  fluencyJank: number; // 0..25.0
  fluencyPacing: number; // 0..10.0
  fluencyJankOptionB: number; // 0..25.0（校準對照用）
  thermal: number; // 0..30.0
  thermalExcursion: number; // 0..18.0
  thermalThrottle: number; // 0..12.0
  efficiency: number; // 0..20.0
  efficiencyEnergyPerWork: number; // 0..14.0
  efficiencyIdleWaste: number; // 0..6.0
  speed: number; // 0..15.0
  speedBurstLatency: number; // 0..9.0
  speedBgThroughput: number; // 0..6.0
  total: number; // 0..100.0 (保留一位小數)
  totalOptionB: number; // 0..100.0（校準對照用）
  dropRate: number; // 掉幀比例 0..1
  jankDensity: number; // 加權掉幀密度 J
  pacingMadMs: number; // 未掉幀相鄰幀對之 MAD(Δft) (ms)
  pacingCoverageRatio: number; // 未掉幀相鄰幀對覆蓋率 (okPairs / totalPairs)
  p95FrameMs: number;
  p99FrameMs: number;
  maxFrameMs: number;
  maxStreak: number;
  energyPerWorkMj: number;
  burstP90Ms: number;
  burstRatio: number; // 相對該 SoC 理論單核基準完成時間倍率
  bgThroughputRatio: number;
  isOfficialEligible: boolean;
  sampleCounts: {
    frames: number;
    pacingPairs: number;
    bursts: number;
    bgWork: number;
  };
}

export interface BenchmarkRunSummary {
  socId: string;
  socName: string;
  schedulerId: string;
  schedulerName: string;
  workloadTier: WorkloadTier;
  seed: string;
  observationMode: ObservationMode;
  coolingStrength: number;
  simVersion: string;
  metrics: RawSimMetrics;
  score: ScoreBreakdown;
}

export type SuiteType = 'dev' | 'official_hidden';

export interface WorkloadPerturbation {
  readonly arrivalJitterPct: number; // 例如 0.10 代表 ±10%
  readonly workJitterPct: number; // 例如 0.08 代表 ±8%
  readonly bgLaneDelta: number; // -1, 0, +1
  readonly tEnvC: number; // 23..27°C
}

export interface LeaderboardEntry {
  readonly id: string;
  readonly label: string;
  readonly socId: string;
  readonly socName: string;
  readonly schedulerId: string;
  readonly schedulerName: string;
  readonly suiteType: SuiteType;
  readonly seedSet: string;
  readonly observationMode: ObservationMode;
  readonly coolingStrength: number;
  readonly durationMs: number;
  readonly simVersion: string;
  readonly promptVersion: string;
  readonly codeHash: string;
  readonly avgFluency: number;
  readonly avgThermal: number;
  readonly avgEfficiency: number;
  readonly avgSpeed: number;
  readonly dampingMultiplier: number;
  readonly totalScore: number;
  readonly deltaVsBaseline: number | null;
  readonly isOfficialEligible: boolean;
  readonly timestamp: string;
}

export const SIM_VERSION = '0.2.0-phase2';
export const PROMPT_VERSION = '1.0.0';
export const VSYNC_PERIOD_MS = 1000 / 120; // 8.333333333333334 ms
export const VSYNC_EPSILON_MS = 1e-6;
