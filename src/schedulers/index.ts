import type { SchedulerPlugin } from '../sim/types';
import { balancedScheduler } from './balanced';
import { clutchStyleScheduler } from './clutch-style';
import { mtkAllBigEasStyleScheduler } from './mtk-all-big-eas-style';
import { performanceScheduler } from './performance';
import { pixelStyleScheduler } from './pixel-style';
import { powerSaveScheduler } from './powersave';
import { waltStyleScheduler } from './walt-style';

export const PHASE1_SCHEDULERS: readonly SchedulerPlugin[] = [
  performanceScheduler,
  powerSaveScheduler,
  balancedScheduler,
  pixelStyleScheduler,
  waltStyleScheduler,
  clutchStyleScheduler,
];

export const ALL_SCHEDULERS: readonly SchedulerPlugin[] = [
  performanceScheduler,
  powerSaveScheduler,
  balancedScheduler,
  pixelStyleScheduler,
  waltStyleScheduler,
  mtkAllBigEasStyleScheduler,
  clutchStyleScheduler,
];

export function getSchedulerById(id: string): SchedulerPlugin {
  const found = ALL_SCHEDULERS.find((s) => s.id === id);
  return found ?? balancedScheduler;
}
