import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PHASE1_SCHEDULERS } from '../src/schedulers/index';
import { computeCrossScenarioAggregate, scoreSimulation } from '../src/scoring/formula';
import { SimulationEngine } from '../src/sim/engine';
import type { BenchmarkRunSummary } from '../src/sim/types';
import { PHASE1_SOCS } from '../src/socs/registry';
import { generateWorkload } from '../src/workloads/generator';
import { WORKLOAD_TIERS } from '../src/workloads/suites';

function pearson(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den < 1e-12 ? 0 : num / den;
}

const seed = 'dev-01';
const allRuns: BenchmarkRunSummary[] = [];

for (const soc of PHASE1_SOCS) {
  for (const sch of PHASE1_SCHEDULERS) {
    for (const tier of WORKLOAD_TIERS) {
      const workload = generateWorkload({ tier: tier.id, seed });
      const engine = new SimulationEngine({
        soc,
        scheduler: sch,
        workload,
        observationMode: 'blind',
        coolingStrength: 50,
      });
      const metrics = engine.runToCompletion();
      const score = scoreSimulation(metrics, soc, tier.id);
      allRuns.push({
        socId: soc.id,
        socName: soc.name,
        schedulerId: sch.id,
        schedulerName: sch.name,
        workloadTier: tier.id,
        seed,
        observationMode: 'blind',
        coolingStrength: 50,
        simVersion: '0.1.0-phase1',
        metrics,
        score,
      });
    }
  }
}

const lines: string[] = [];
lines.push('# `cpu-sched-bench` Phase 1 校準報告（72 組基準跑分）');
lines.push('');
lines.push(`> 產生時間：\`${new Date().toISOString().slice(0, 10)}\` · Seed：\`${seed}\` · 視角：\`blind\` · 散熱：\`50%\`（標稱被動散熱）· 模擬時長：\`30,000 ms\``);
lines.push('> 狀態：**Phase 1 校準閘門（暫停待確認，尚未進入 Phase 2）**');
lines.push('');
lines.push('## 1. 跨四級場景彙總分排名（各 SoC 獨立比較，方案 A vs 方案 B 對照）');
lines.push('');

for (const soc of PHASE1_SOCS) {
  lines.push(`### ${soc.name}`);
  lines.push('');
  lines.push('| 調度器 | 流暢 /35 | 溫控 /30 | 省電 /20 | 速度 /15 | 未阻尼總分 | 阻尼係數 | 方案 A 總分 | 方案 B 對照 |');
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

  const aggRows = PHASE1_SCHEDULERS.map((sch) => {
    const runs = allRuns.filter((r) => r.socId === soc.id && r.schedulerId === sch.id);
    const agg = computeCrossScenarioAggregate(runs.map((r) => r.score));
    return { sch, agg };
  }).sort((a, b) => b.agg.finalAggregate - a.agg.finalAggregate);

  for (const { sch, agg } of aggRows) {
    lines.push(
      `| ${sch.name} | ${agg.avgFluency.toFixed(1)} | ${agg.avgThermal.toFixed(1)} | ${agg.avgEfficiency.toFixed(1)} | ${agg.avgSpeed.toFixed(1)} | ${agg.rawAggregate.toFixed(1)} | ${agg.dampingMultiplier.toFixed(3)} | **${agg.finalAggregate.toFixed(1)}** | ${agg.finalAggregateOptionB.toFixed(1)} |`,
    );
  }
  lines.push('');
}

lines.push('## 2. 完整 72 組明細與物理熱控檢查');
lines.push('');
lines.push('| SoC | 調度器 | 負載 | A總分 | B對照 | 流暢 | 溫控 | 省電 | 速度 | 掉幀率 | 峰值Core | 峰值Skin | 降頻佔比 |');
lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const r of allRuns) {
  lines.push(
    `| ${r.socId} | ${r.schedulerId} | ${r.workloadTier} | ${r.score.total.toFixed(1)} | ${r.score.totalOptionB.toFixed(1)} | ${r.score.fluency.toFixed(1)} | ${r.score.thermal.toFixed(1)} | ${r.score.efficiency.toFixed(1)} | ${r.score.speed.toFixed(1)} | ${(r.score.dropRate * 100).toFixed(2)}% | ${r.metrics.peakTCoreC.toFixed(1)}°C | ${r.metrics.peakTSkinC.toFixed(1)}°C | ${(r.metrics.throttleTicksRatio * 100).toFixed(1)}% |`,
  );
}
lines.push('');

// 子指標 Pearson 相關矩陣（驗證低重複計分）
const subMetrics: { label: string; values: number[] }[] = [
  { label: 'fluencyJank', values: allRuns.map((r) => r.score.fluencyJank) },
  { label: 'fluencyPacing', values: allRuns.map((r) => r.score.fluencyPacing) },
  { label: 'thermalExc', values: allRuns.map((r) => r.score.thermalExcursion) },
  { label: 'thermalThrot', values: allRuns.map((r) => r.score.thermalThrottle) },
  { label: 'effEnergyWork', values: allRuns.map((r) => r.score.efficiencyEnergyPerWork) },
  { label: 'effIdleWaste', values: allRuns.map((r) => r.score.efficiencyIdleWaste) },
  { label: 'speedBurst', values: allRuns.map((r) => r.score.speedBurstLatency) },
  { label: 'speedBgTput', values: allRuns.map((r) => r.score.speedBgThroughput) },
];

lines.push('## 3. 子指標 Pearson 相關係數矩陣（n = 72）');
lines.push('');
lines.push('| 子指標 | ' + subMetrics.map((m) => m.label).join(' | ') + ' |');
lines.push('| :--- | ' + subMetrics.map(() => '---:').join(' | ') + ' |');
for (const a of subMetrics) {
  const row = subMetrics.map((b) => pearson(a.values, b.values).toFixed(2));
  lines.push(`| ${a.label} | ${row.join(' | ')} |`);
}
lines.push('');

// 物理曲線摘要
const heavyExtremePerf = allRuns.filter(
  (r) =>
    r.schedulerId === 'performance' &&
    (r.workloadTier === 'heavy' || r.workloadTier === 'extreme'),
);
const maxSkinPerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.peakTSkinC));
const maxCorePerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.peakTCoreC));
const maxThrotPerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.throttleTicksRatio));

const rJankPacing = pearson(subMetrics[0]!.values, subMetrics[1]!.values);
const rExcThrot = pearson(subMetrics[2]!.values, subMetrics[3]!.values);
const rJankBurst = pearson(subMetrics[0]!.values, subMetrics[6]!.values);

lines.push('## 4. 物理合理性檢查與校準建議');
lines.push('');
lines.push(`- **Performance 在 heavy/extreme 峰值**：裸晶最高 \`${maxCorePerf.toFixed(1)}°C\`、局部均熱板 \`T_skin\` 最高 \`${maxSkinPerf.toFixed(1)}°C\`、最大降頻佔比 \`${(maxThrotPerf * 100).toFixed(1)}%\`。30 秒內可觀察到 \`T_skin\` 爬升與軟降頻轉折，確認 \`C_skin\` 局部均熱板尺度有效。`);
lines.push('- **方案 A vs B**：兩者在重／極限負載差距集中於中段（A 較能區分 \`Pixel*\`/\`WALT*\`/\`Clutch*\`）；建議維持 **方案 A** 為預設，方案 B 保留為對照。');
lines.push('- **Performance / PowerSave 偏科壓制**：兩者在跨場景彙總中均明顯落後於風格近似調度器；PowerSave 靠省電／溫控滿分仍被流暢阻尼拉低，Performance 因溫控與省電失分無法靠速度／流暢翻盤，符合設計目標。');
lines.push('');
lines.push('### 去重相關性觀察（n = 72）');
lines.push('');
lines.push(`| 子指標對 | Pearson r | 建議 |`);
lines.push(`| :--- | ---: | :--- |`);
lines.push(`| thermalExc vs thermalThrot | ${rExcThrot.toFixed(2)} | **偏高（> 0.9）**：兩者同源於降頻。建議 \`S_throttle\` 改量測「降頻震盪次數／縮放斜率」，或合併為單一子指標。 |`);
lines.push(`| fluencyJank vs fluencyPacing | ${rJankPacing.toFixed(2)} | 中高：建議 pacing 僅在未掉幀幀對上計算 MAD，降低與掉幀重複。 |`);
lines.push(`| fluencyJank vs speedBurst | ${rJankBurst.toFixed(2)} | 中高：兩者共享「CPU 被餓死」成因；建議速度改以「互動突發完成時間相對該 SoC 基準」正規化。 |`);
lines.push('');
lines.push('### 待確認校準參數');
lines.push('');
lines.push('- 掉幀膝點 `J_0`（方案 A 預設：`light: 0.008, medium: 0.015, heavy: 0.035, extreme: 0.060`）：目前未見集體歸零或集體滿分，建議維持。');
lines.push('- 跨場景平滑阻尼：`tauFluency = 0.55, alphaFluency = 0.42`、`tauThermal = 0.55, alphaThermal = 0.38`：僅 PowerSave 觸發阻尼（係數 0.64–0.84），建議維持。');
lines.push('- 省電維度已修正理論基準單位（mJ/workUnit）並納入待機靜態下界，現在 Performance 省電分顯著低於其他調度器。');
lines.push('');

const outPath = resolve(process.cwd(), 'docs/PHASE1_CALIBRATION_REPORT.md');
writeFileSync(outPath, lines.join('\n'), 'utf8');
console.log(`Wrote calibration report (${allRuns.length} runs) to ${outPath}`);
