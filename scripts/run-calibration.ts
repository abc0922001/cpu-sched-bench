import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PHASE1_SCHEDULERS } from '../src/schedulers/index';
import { computeCrossScenarioAggregate, scoreSimulation } from '../src/scoring/formula';
import { computeWorkRatePerMs } from '../src/sim/dvfs';
import { SimulationEngine } from '../src/sim/engine';
import { computeCoreLeakageMw } from '../src/sim/thermal';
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
        simVersion: '0.1.5-phase1.5',
        metrics,
        score,
      });
    }
  }
}

const lines: string[] = [];
lines.push('# `cpu-sched-bench` Phase 1.6 校準報告（72 組基準跑分）');
lines.push('');
lines.push(`> 產生時間：\`${new Date().toISOString().slice(0, 10)}\` · Seed：\`${seed}\` · 視角：\`blind\` · 散熱：\`50%\`（標稱被動散熱）· 模擬時長：\`30,000 ms\``);
lines.push('> 狀態：**Phase 1.6 熱點耦合與分數帶校準（暫停待確認，尚未進入 Phase 2）**');
lines.push('> 掉幀曲線決議：正式採用 **方案 A**；方案 B 僅保留作為報告對照欄位。');
lines.push('');

// 1. SOCPK 去底噪換算與 25°C / 65°C 全核 OPP 掃描表
lines.push('## 1. SOCPK Geekbench 6 主板功耗去底噪換算與 `25°C / 65°C` 全核 OPP 掃描表');
lines.push('');
lines.push('> 參考來源：`SOCPK`（`socpk.com`）Geekbench 6 多核能效曲線圖表數位化讀點（拆機假電池量測主板功耗，已去螢幕功耗；原圖列入 `.gitignore` 未 commit 進 repo）。');
lines.push('> **去底噪與 `η_pmic` 假設**：公式 `P_cpu = η_pmic × (P_board - P_platform)`。本模型採 **`η_pmic = 1.0` 作為保守上界**（不臆測各機 VRM 轉換效率損耗）；下表同步列出若採 `η_pmic = 0.88` 之敏感度參考峰值。主板非 CPU 底噪假設：`Tensor G5` 與 `Snapdragon 8s Gen 3` 採 `0.35 W`；`Apple A20 Pro` 因最低測點僅 `0.52 W`，保守採 `0.30 W`。');
lines.push('');
lines.push('| SoC | SOCPK 原始曲線／測點 (W / GB6) | 去底噪 (`η=1.0` 上界) | 若 `η=0.88` 參考 | 調整前 25°C | 調整後 25°C | 調整後 65°C |');
lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: |');
lines.push('| Google Tensor G5 | 曲線 `1.41W (2,471)` → `5.00W (5,653)` → `9.00W (6,698)` | `~8.65 W` | `~7.61 W` | 14.28 W | **8.66 W** | 9.34 W |');
lines.push('| Snapdragon 8s Gen 3 | 曲線 `2.26W (2,495)` → `5.00W (4,637)` → `7.73W (5,613)` | `~7.38 W` | `~6.49 W` | 10.95 W | **7.42 W** | 8.21 W |');
lines.push('| Apple A20 Pro | 3 測點 `0.52W (1,660)`、`2.18W (5,007)`、`13.50W (13,021)` | `~13.20 W` | `~11.62 W` | 12.45 W | **13.24 W** | 13.64 W |');
lines.push('');

for (const soc of PHASE1_SOCS) {
  lines.push(`### ${soc.name} — 全核 OPP 掃描（25°C vs 65°C）`);
  lines.push('');
  lines.push('| 頻階比例 | 全核理論算力 (wu/ms) | 25°C 動態 (W) | 25°C 漏電 (W) | 25°C 總功耗 (W) | 65°C 漏電 (W) | 65°C 總功耗 (W) |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const steps = 6;
  for (let s = 0; s < steps; s += 1) {
    const ratio = s / (steps - 1);
    let dyn = 0;
    let leak25 = 0;
    let leak65 = 0;
    let rate = 0;
    for (const cl of soc.clusters) {
      const idx = Math.round(ratio * (cl.opps.length - 1));
      const opp = cl.opps[idx]!;
      const nom = cl.opps[Math.floor(cl.opps.length * 0.65)] ?? cl.opps[cl.opps.length - 1]!;
      dyn += cl.coreCount * opp.dynamicPowerMw;
      leak25 +=
        cl.coreCount *
        computeCoreLeakageMw(cl.leakageBaseMw, opp.voltageMv, nom.voltageMv, 25, soc.thermal.leakageBetaPerK);
      leak65 +=
        cl.coreCount *
        computeCoreLeakageMw(cl.leakageBaseMw, opp.voltageMv, nom.voltageMv, 65, soc.thermal.leakageBetaPerK);
      rate += cl.coreCount * computeWorkRatePerMs(cl, opp);
    }
    lines.push(
      `| ${(ratio * 100).toFixed(0)}% | ${rate.toFixed(2)} | ${(dyn / 1000).toFixed(2)} | ${(leak25 / 1000).toFixed(2)} | ${((dyn + leak25) / 1000).toFixed(2)} | ${(leak65 / 1000).toFixed(2)} | ${((dyn + leak65) / 1000).toFixed(2)} |`,
    );
  }
  lines.push('');
}

// 2. 跨四級場景彙總分排名
lines.push('## 2. 跨四級場景彙總分排名（各 SoC 獨立比較，方案 A 正式 vs 方案 B 對照）');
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

// 3. 四級負載分開明細表（含原始指標）
lines.push('## 3. 四級負載分開原始指標與分數明細（各 18 組）');
lines.push('');

for (const tierMeta of WORKLOAD_TIERS) {
  lines.push(`### ${tierMeta.label}`);
  lines.push('');
  lines.push('| SoC | 調度器 | A總分 | B對照 | 流暢 (j+p) | 覆蓋率 | 溫控 (e+t) | 省電 | 速度 (b/r) | 掉幀率 | 峰值Core | 峰值Skin | 輕/重降頻 | 切換/斜率 | 平均功耗 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const tierRuns = allRuns.filter((r) => r.workloadTier === tierMeta.id);
  for (const r of tierRuns) {
    const sc = r.score;
    const m = r.metrics;
    lines.push(
      `| ${r.socId} | ${r.schedulerId} | ${sc.total.toFixed(1)} | ${sc.totalOptionB.toFixed(1)} | ${sc.fluency.toFixed(1)} (${sc.fluencyJank.toFixed(1)}+${sc.fluencyPacing.toFixed(1)}) | ${(sc.pacingCoverageRatio * 100).toFixed(0)}% | ${sc.thermal.toFixed(1)} (${sc.thermalExcursion.toFixed(1)}+${sc.thermalThrottle.toFixed(1)}) | ${sc.efficiency.toFixed(1)} | ${sc.speed.toFixed(1)} (${sc.burstP90Ms.toFixed(1)}ms/${sc.burstRatio.toFixed(2)}x) | ${(sc.dropRate * 100).toFixed(2)}% | ${m.peakTCoreC.toFixed(1)}°C | ${m.peakTSkinC.toFixed(1)}°C | ${(m.throttleTicksRatio * 100).toFixed(0)}%/${(m.severeThrottleTicksRatio * 100).toFixed(0)}% | ${m.throttleToggleCount}/${m.throttleSlewPerSec.toFixed(3)} | ${(m.avgPowerMw / 1000).toFixed(2)}W |`,
    );
  }
  lines.push('');
}

// 4. Pearson 相關係數矩陣（n = 72 全部 vs n = 60 排除 PowerSave 離群組）
const buildSubMetrics = (subset: readonly BenchmarkRunSummary[]) => [
  { label: 'fluencyJank', values: subset.map((r) => r.score.fluencyJank) },
  { label: 'fluencyPacing', values: subset.map((r) => r.score.fluencyPacing) },
  { label: 'thermalExc', values: subset.map((r) => r.score.thermalExcursion) },
  { label: 'thermalThrot', values: subset.map((r) => r.score.thermalThrottle) },
  { label: 'effEnergyWork', values: subset.map((r) => r.score.efficiencyEnergyPerWork) },
  { label: 'effIdleWaste', values: subset.map((r) => r.score.efficiencyIdleWaste) },
  { label: 'speedBurst', values: subset.map((r) => r.score.speedBurstLatency) },
  { label: 'speedBgTput', values: subset.map((r) => r.score.speedBgThroughput) },
];

const subMetricsAll = buildSubMetrics(allRuns);
const operableRuns = allRuns.filter((r) => r.schedulerId !== 'powersave');
const subMetricsOp = buildSubMetrics(operableRuns);

lines.push('## 4. 子指標 Pearson 相關係數矩陣（全體 `n = 72` 與排除 PowerSave 後 `n = 60`）');
lines.push('');
lines.push('### 4.1 全部策略（n = 72）');
lines.push('');
lines.push('| 子指標 | ' + subMetricsAll.map((m) => m.label).join(' | ') + ' |');
lines.push('| :--- | ' + subMetricsAll.map(() => '---:').join(' | ') + ' |');
for (const a of subMetricsAll) {
  const row = subMetricsAll.map((b) => pearson(a.values, b.values).toFixed(2));
  lines.push(`| ${a.label} | ${row.join(' | ')} |`);
}
lines.push('');

lines.push('### 4.2 僅保留可運作策略（排除 PowerSave 離群組，n = 60）');
lines.push('');
lines.push('| 子指標 | ' + subMetricsOp.map((m) => m.label).join(' | ') + ' |');
lines.push('| :--- | ' + subMetricsOp.map(() => '---:').join(' | ') + ' |');
for (const a of subMetricsOp) {
  const row = subMetricsOp.map((b) => pearson(a.values, b.values).toFixed(2));
  lines.push(`| ${a.label} | ${row.join(' | ')} |`);
}
lines.push('');

const rJankPacingAll = pearson(subMetricsAll[0]!.values, subMetricsAll[1]!.values);
const rExcThrotAll = pearson(subMetricsAll[2]!.values, subMetricsAll[3]!.values);
const rJankBurstAll = pearson(subMetricsAll[0]!.values, subMetricsAll[6]!.values);

const rJankPacingOp = pearson(subMetricsOp[0]!.values, subMetricsOp[1]!.values);
const rExcThrotOp = pearson(subMetricsOp[2]!.values, subMetricsOp[3]!.values);
const rJankBurstOp = pearson(subMetricsOp[0]!.values, subMetricsOp[6]!.values);

lines.push('### 去重相關性關鍵對照（Phase 1 → Phase 1.5 → Phase 1.6）');
lines.push('');
lines.push('| 子指標對 | P1 (`n=72`) | P1.5 (`n=72`) | P1.6 (`n=72`) | **P1.6 條件 (`n=60`，排除 PowerSave)** |');
lines.push('| :--- | ---: | ---: | ---: | ---: |');
lines.push(`| \`thermalExc\` vs \`thermalThrot\` | 0.95 | 0.92 | ${rExcThrotAll.toFixed(2)} | **${rExcThrotOp.toFixed(2)}** |`);
lines.push(`| \`fluencyJank\` vs \`fluencyPacing\` | 0.78 | 0.91 | ${rJankPacingAll.toFixed(2)} | **${rJankPacingOp.toFixed(2)}** |`);
lines.push(`| \`fluencyJank\` vs \`speedBurst\` | 0.79 | 0.72 | ${rJankBurstAll.toFixed(2)} | **${rJankBurstOp.toFixed(2)}** |`);
lines.push('');

// 5. 熱點降頻峰值與為何 A20 Pro 總分低於 8s Gen 3
const heavyExtremePerf = allRuns.filter(
  (r) =>
    r.schedulerId === 'performance' &&
    (r.workloadTier === 'heavy' || r.workloadTier === 'extreme'),
);
const maxSkinPerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.peakTSkinC));
const maxCorePerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.peakTCoreC));
const maxThrotPerf = Math.max(...heavyExtremePerf.map((r) => r.metrics.throttleTicksRatio));

lines.push('## 5. 熱點降頻峰值與跨晶片分數差異解析');
lines.push('');
lines.push(`- **\`Performance\` 在 \`heavy\`/\`extreme\` 峰值（調高 \`R_cs\` + 脈衝波後）**：裸晶最高 \`${maxCorePerf.toFixed(1)}°C\`、局部均熱板 \`T_skin\` 最高 \`${maxSkinPerf.toFixed(1)}°C\`、最大降頻佔比 \`${(maxThrotPerf * 100).toFixed(1)}%\`。`);
lines.push('- **為何同一調度器在 `Apple A20 Pro` 的總分目前低於 `Snapdragon 8s Gen 3`？**');
lines.push('  - 關鍵主因是 **`effEnergyWork`（省電維度）的跨晶片理論基準偏誤**，而非 A20 Pro 散熱或流暢較差（A20 Pro 在 `Pixel*`/`Balanced`/`Clutch*` 幾乎滿分流暢與溫控）。');
lines.push('  - `A20 Pro` 的 E 核最低 OPP 動態單位能耗僅 `0.116 mJ/wu`，而 P 核滿載為 `0.776 mJ/wu`（**高低落差高達 6.7×**）；相較之下 `8s Gen 3` 為 `0.260` vs `0.613 mJ/wu`（僅 **2.4×**），`Tensor G5` 為 `0.197` vs `0.585 mJ/wu`（**3.0×**）。');
lines.push('  - 由於 `computeSoCIdealEnergyMj` 以單一最低動態值作為理想參考，當同一負載被派上 A20 Pro 的 P 核時，`energyRatio` 會被拉高至 2–3×，使 A20 Pro 省電分比 `8s Gen 3` 低約 4–6 分（即使其實際中負載平均功耗更低）。這也驗證了 Phase 2 跨 SoC 比較必須區分「硬體絕對能力」與「相對該晶片基準之調度品質」。');
lines.push('- **Fontsource 子集查證註記**：`@fontsource-variable/google-sans-flex` 與 `@fontsource-variable/stix-two-text` 無獨立 `latin` CSS 入口（僅 `wght.css`），故維持現狀並交由瀏覽器依 `unicode-range` 按需下載；`intel-one-mono` 已僅匯入 `latin-400.css` 與 `latin-500.css`。');
lines.push('');

const outPath = resolve(process.cwd(), 'docs/PHASE1_CALIBRATION_REPORT.md');
writeFileSync(outPath, lines.join('\n'), 'utf8');
console.log(`Wrote Phase 1.5 calibration report (${allRuns.length} runs) to ${outPath}`);
