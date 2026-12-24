import type { WorkloadTier } from '../sim/types';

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
    description: '連續高負荷 120fps 幀準備 + 持續輔助計算，30 秒內引發顯著熱累積與軟降頻轉折。',
    defaultDurationMs: 30000,
  },
  {
    id: 'extreme',
    label: '極限負載（全核壓測競爭）',
    shortLabel: 'Extreme',
    description: '多條滿載計算執行緒與前台 120fps 死線激烈搶核，考驗嚴格優先級隔離與防餓死。',
    defaultDurationMs: 30000,
  },
];

export const PUBLIC_DEV_SEEDS: readonly PublicSeedOption[] = [
  { id: 'dev-01', label: 'dev-01（標準公開）' },
  { id: 'dev-02', label: 'dev-02（突發偏密）' },
  { id: 'dev-03', label: 'dev-03（長 I/O 交錯）' },
  { id: 'dev-04', label: 'dev-04（尖峰壓力）' },
];

export function getWorkloadTierMeta(tier: WorkloadTier): WorkloadTierMeta {
  return WORKLOAD_TIERS.find((t) => t.id === tier) ?? WORKLOAD_TIERS[0]!;
}
