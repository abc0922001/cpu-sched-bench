import { SeededPrng } from '../sim/prng';
import type { SuiteType, WorkloadPerturbation, WorkloadTier } from '../sim/types';

export interface WorkloadTierMeta {
  id: WorkloadTier;
  label: string;
  shortLabel: string;
  description: string;
  defaultDurationMs: number;
}

export interface PublicSeedOption {
  id: string;
  label: string;
}

export const WORKLOAD_TIERS: readonly WorkloadTierMeta[] = [
  {
    id: 'light',
    label: '輕負載（待機與短突發）',
    shortLabel: 'Light',
    description: '低頻觸控滑動幀 + 極輕量背景同步，檢驗小核駐留與待機漏電控制。',
    defaultDurationMs: 30000,
  },
  {
    id: 'medium',
    label: '中負載（多工與 I/O）',
    shortLabel: 'Medium',
    description: '持續 120fps 列表捲動（UI → RenderThread）+ I/O 阻塞交錯執行緒。',
    defaultDurationMs: 30000,
  },
  {
    id: 'heavy',
    label: '重負載（持續幀渲染積熱）',
    shortLabel: 'Heavy',
    description: '連續高負荷 120fps 幀準備 + 週期性脈衝尖峰，檢驗熱餘量預判與降頻穩定度。',
    defaultDurationMs: 30000,
  },
  {
    id: 'extreme',
    label: '極限負載（全核壓測競爭）',
    shortLabel: 'Extreme',
    description: '多條滿載脈衝壓測執行緒與前台 120fps 死線激烈搶核，考驗嚴格優先級隔離與防餓死。',
    defaultDurationMs: 30000,
  },
];

export const PUBLIC_DEV_SEEDS: readonly PublicSeedOption[] = [
  { id: 'dev-01', label: 'dev-01（標準公開）' },
  { id: 'dev-02', label: 'dev-02（突發偏密）' },
  { id: 'dev-03', label: 'dev-03（長 I/O 交錯）' },
  { id: 'dev-04', label: 'dev-04（尖峰壓力）' },
];

/**
 * 正式隱藏評測 Seed 集合（僅於前端正式評測模式下使用，與公開開發 Seed 分離）。
 * 注意：純前端應用無後端秘鑰，此機制旨在防止開發/LLM 針對固定 dev Seed 過擬合。
 */
export const OFFICIAL_HIDDEN_SEEDS: readonly string[] = [
  'eval-h1-9f3a',
  'eval-h2-4c7d',
  'eval-h3-b81e',
  'eval-h4-2a5f',
];

export function deriveOfficialPerturbation(seed: string): WorkloadPerturbation {
  const prng = new SeededPrng(`perturb:${seed}`);
  return {
    arrivalJitterPct: 0.1, // ±10% 突發到達間隔微擾
    workJitterPct: 0.08, // ±8% 任務運算量變異
    bgLaneDelta: prng.nextInt(-1, 1), // 背景執行緒數 ±1
    tEnvC: Math.round(prng.nextRange(23, 27) * 10) / 10, // 初始環境溫度 23..27°C
  };
}

export function getSeedPoolForSuite(suiteType: SuiteType): readonly string[] {
  return suiteType === 'official_hidden'
    ? OFFICIAL_HIDDEN_SEEDS
    : PUBLIC_DEV_SEEDS.map((s) => s.id);
}

export function getWorkloadTierMeta(tier: WorkloadTier): WorkloadTierMeta {
  return WORKLOAD_TIERS.find((t) => t.id === tier) ?? WORKLOAD_TIERS[0]!;
}
