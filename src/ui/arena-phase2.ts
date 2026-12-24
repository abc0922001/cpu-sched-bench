import type { CrossSoCScoreComparison } from '../scoring/comparator';
import { computeCrossScenarioAggregate } from '../scoring/formula';
import type { BenchmarkRunSummary, LeaderboardEntry, SoCProfile } from '../sim/types';

import { isStrictOfficialLeaderboardEntry } from './leaderboard';

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export const DEFAULT_SANDBOX_SAMPLE_CODE = `// 範例：動態拓撲感知與熱餘量收斂調度器（純 ES2022 JS，可於沙盒直接執行）
let tierRank = { prime: 3, big: 2, mid: 1, little: 0 };

function reset(soc) {
  // 可依 soc.clusters 預先計算快取，請勿寫死核心數或 clusterId
}

function decide(obs) {
  const coreAssignments = {};
  for (const c of obs.cores) coreAssignments[c.coreId] = null;

  const coresDesc = [...obs.cores].sort((a, b) => (tierRank[b.tier] ?? 0) - (tierRank[a.tier] ?? 0));
  const coresAsc = [...coresDesc].reverse();
  const tasks = [...obs.tasks].sort((a, b) => a.priority - b.priority || a.arrivalMs - b.arrivalMs);
  const used = new Set();

  const assignList = (list, pool) => {
    for (const t of list) {
      let target = pool.find((c) => c.coreId === t.prevCoreId && !used.has(c.coreId));
      if (!target) target = pool.find((c) => !used.has(c.coreId));
      if (!target) break;
      used.add(target.coreId);
      coreAssignments[target.coreId] = t.id;
    }
  };

  const frames = tasks.filter((t) => t.isFrameCritical);
  const bursts = tasks.filter((t) => !t.isFrameCritical && t.kind === 'interactive_burst');
  const bg = tasks.filter((t) => !t.isFrameCritical && t.kind !== 'interactive_burst');

  assignList(frames, coresDesc);
  assignList(bursts, coresDesc);
  const bgPool = obs.thermal.thermalHeadroom < 0.35 ? coresAsc.slice(0, Math.max(2, Math.floor(coresAsc.length / 2))) : coresAsc;
  assignList(bg, bgPool);

  const clusterFreqMhz = {};
  for (const cl of obs.clusters) {
    const active = obs.cores
      .filter((c) => c.clusterId === cl.id && coreAssignments[c.coreId] !== null)
      .map((c) => obs.tasks.find((t) => t.id === coreAssignments[c.coreId]))
      .filter(Boolean);
    if (active.length === 0) {
      clusterFreqMhz[cl.id] = cl.oppsMhz[0];
      continue;
    }
    const hasFrame = active.some((t) => t.isFrameCritical);
    const hasBurst = active.some((t) => t.kind === 'interactive_burst');
    const ratio = hasFrame ? 0.72 : hasBurst ? 0.62 : obs.thermal.thermalHeadroom < 0.35 ? 0.25 : 0.42;
    const legal = cl.oppsMhz.filter((f) => f <= cl.maxAllowedFreqMhz + 1e-6);
    const maxLegal = legal.length > 0 ? legal[legal.length - 1] : cl.oppsMhz[0];
    const idx = Math.min(legal.length - 1, Math.max(0, Math.round(ratio * Math.max(0, legal.length - 1))));
    clusterFreqMhz[cl.id] = legal[idx] ?? maxLegal;
  }

  return { coreAssignments, clusterFreqMhz };
}`;

export function buildFilledPromptText(
  rawMarkdown: string,
  template: 'general' | 'single',
  soc: SoCProfile,
): string {
  const sections = rawMarkdown.split('---');
  const headerAndContract = sections.slice(0, 2).join('---').trim();
  if (template === 'general') {
    const generalPart = rawMarkdown.slice(rawMarkdown.indexOf('## 模板一：'));
    const endIdx = generalPart.indexOf('## 模板二：');
    const cleanGeneral = endIdx >= 0 ? generalPart.slice(0, endIdx).trim() : generalPart.trim();
    return `${headerAndContract}\n\n---\n\n${cleanGeneral}`;
  }

  const singleStart = rawMarkdown.indexOf('## 模板二：');
  let singlePart = singleStart >= 0 ? rawMarkdown.slice(singleStart).trim() : rawMarkdown;
  const clustersSummary = soc.clusters
    .map((cl) => {
      const minF = cl.opps[0]!.freqMhz;
      const maxF = cl.opps[cl.opps.length - 1]!.freqMhz;
      return `${cl.id} (${cl.coreCount}×${cl.tier}, ${minF}–${maxF} MHz)`;
    })
    .join(' / ');

  singlePart = singlePart
    .replaceAll('{{SOC_NAME}}', soc.name)
    .replaceAll('{{SOC_ID}}', soc.id)
    .replaceAll('{{ARCH_SUMMARY}}', soc.architectureSummary)
    .replaceAll('{{CLUSTERS_SUMMARY}}', clustersSummary)
    .replaceAll('{{R_CS}}', String(soc.thermal.rCoreToSkinKPerW))
    .replaceAll('{{R_SA}}', String(soc.thermal.rSkinToEnvNomKPerW))
    .replaceAll('{{T_CORE_SOFT}}', String(soc.thermal.tCoreSoftThrottleC))
    .replaceAll('{{T_SKIN_SOFT}}', String(soc.thermal.tSkinSoftThrottleC));

  return `${headerAndContract}\n\n---\n\n${singlePart}`;
}

export function renderAbRaceTableBody(
  summariesA: readonly BenchmarkRunSummary[],
  summariesB: readonly BenchmarkRunSummary[],
): string {
  if (summariesA.length === 0 || summariesB.length === 0) {
    return '<tr><td colspan="8">尚未執行 A/B 同場競速。選擇兩組調度策略後點擊「啟動 A/B 四級競速」。</td></tr>';
  }
  const rows = summariesA
    .map((a, idx) => {
      const b = summariesB[idx];
      if (!b) return '';
      const diff = a.score.total - b.score.total;
      const sign = diff > 0 ? '+' : '';
      const tag =
        Math.abs(diff) < 0.05
          ? '● 平手'
          : diff > 0
            ? '● A 領先'
            : '▲ B 領先';
      const badgeCls = Math.abs(diff) < 0.05 ? 'badge' : diff > 0 ? 'badge badge-ok' : 'badge badge-drop';
      return `
        <tr>
          <th scope="row" style="white-space: nowrap;">${a.workloadTier.toUpperCase()}</th>
          <td class="num-cell" data-label="A 總分">${a.score.total.toFixed(1)}</td>
          <td class="num-cell" data-label="B 總分">${b.score.total.toFixed(1)}</td>
          <td class="num-cell" data-label="A−B 差值">${sign}${diff.toFixed(1)}</td>
          <td class="num-cell" data-label="流暢 A/B">${a.score.fluency.toFixed(1)} / ${b.score.fluency.toFixed(1)}</td>
          <td class="num-cell" data-label="溫控 A/B">${a.score.thermal.toFixed(1)} / ${b.score.thermal.toFixed(1)}</td>
          <td class="num-cell" data-label="掉幀率 A/B">${(a.score.dropRate * 100).toFixed(2)}% / ${(b.score.dropRate * 100).toFixed(2)}%</td>
          <td data-label="判定"><span class="${badgeCls}">${tag}</span></td>
        </tr>
      `;
    })
    .join('');

  const aggA = computeCrossScenarioAggregate(summariesA.map((s) => s.score));
  const aggB = computeCrossScenarioAggregate(summariesB.map((s) => s.score));
  const diffAgg = aggA.finalAggregate - aggB.finalAggregate;
  const signAgg = diffAgg > 0 ? '+' : '';
  const aggTag =
    Math.abs(diffAgg) < 0.05 ? '● 平手' : diffAgg > 0 ? '● A 總勝' : '▲ B 總勝';
  const aggCls = Math.abs(diffAgg) < 0.05 ? 'badge' : diffAgg > 0 ? 'badge badge-ok' : 'badge badge-drop';

  return `${rows}
    <tr class="summary-row">
      <th scope="row" style="white-space: nowrap;">跨四級彙總</th>
      <td class="num-cell" data-label="A 總分">${aggA.finalAggregate.toFixed(1)}</td>
      <td class="num-cell" data-label="B 總分">${aggB.finalAggregate.toFixed(1)}</td>
      <td class="num-cell" data-label="A−B 差值">${signAgg}${diffAgg.toFixed(1)}</td>
      <td class="num-cell" data-label="流暢 A/B">${aggA.avgFluency.toFixed(1)} / ${aggB.avgFluency.toFixed(1)}</td>
      <td class="num-cell" data-label="溫控 A/B">${aggA.avgThermal.toFixed(1)} / ${aggB.avgThermal.toFixed(1)}</td>
      <td class="num-cell" data-label="阻尼 A/B">×${aggA.dampingMultiplier.toFixed(2)} / ×${aggB.dampingMultiplier.toFixed(2)}</td>
      <td data-label="判定"><span class="${aggCls}">${aggTag}</span></td>
    </tr>
  `;
}

export function renderCrossSoCTableBody(rows: readonly CrossSoCScoreComparison[]): string {
  if (rows.length === 0) {
    return '<tr><td colspan="9">尚未執行跨 SoC 比較。點擊「計算跨 8 顆 SoC 基準比較」以檢視硬體絕對分與 Δ vs. Balanced。</td></tr>';
  }
  return rows
    .map((r) => {
      const sign = r.deltaVsBaseline > 0 ? '+' : '';
      const cls = r.deltaVsBaseline > 0 ? 'badge badge-ok' : r.deltaVsBaseline < 0 ? 'badge badge-drop' : 'badge';
      return `
        <tr>
          <th scope="row">${escapeHtml(r.socName)}</th>
          <td class="num-cell" data-label="絕對總分">${r.absoluteTotal.toFixed(1)}</td>
          <td class="num-cell" data-label="Balanced 基準">${r.baselineTotal.toFixed(1)}</td>
          <td class="num-cell" data-label="Δ vs. Baseline"><span class="${cls}">${sign}${r.deltaVsBaseline.toFixed(1)}</span></td>
          <td class="num-cell" data-label="流暢">${r.fluency.toFixed(1)}</td>
          <td class="num-cell" data-label="溫控">${r.thermal.toFixed(1)}</td>
          <td class="num-cell" data-label="省電">${r.efficiency.toFixed(1)}</td>
          <td class="num-cell" data-label="R_sa_nom">${r.rSkinToEnvNomKPerW.toFixed(2)} K/W</td>
          <td class="num-cell" data-label="動態能耗倍率">${r.oppDynamicEnergySpreadRatio.toFixed(1)}×</td>
        </tr>
      `;
    })
    .join('');
}

export function renderLeaderboardTableBody(
  entries: readonly LeaderboardEntry[],
  emptyMessage = '目前篩選條件下尚無紀錄。官方榜僅收錄 30s official_hidden / Blind / 50% 成績。',
): string {
  if (entries.length === 0) {
    return `<tr><td colspan="9">${escapeHtml(emptyMessage)}</td></tr>`;
  }
  return entries
    .map((e) => {
      const deltaStr =
        e.deltaVsBaseline === null
          ? '—'
          : `${e.deltaVsBaseline >= 0 ? '+' : ''}${e.deltaVsBaseline.toFixed(1)}`;
      const strictOfficial = isStrictOfficialLeaderboardEntry(e);
      const elig = strictOfficial
        ? '<span class="badge badge-ok">● 正式 30s</span>'
        : `<span class="badge badge-drop">▲ ${escapeHtml(e.suiteType === 'dev' ? '開發預覽' : `${Math.round(e.durationMs / 1000)}s 預覽`)}</span>`;
      const durSec = `${Math.round(e.durationMs / 1000)}s`;
      return `
        <tr>
          <th scope="row">${escapeHtml(e.label)}</th>
          <td data-label="SoC">${escapeHtml(e.socName)}</td>
          <td class="num-cell" data-label="總分">${e.totalScore.toFixed(1)}</td>
          <td class="num-cell" data-label="Δ 基準">${deltaStr}</td>
          <td class="num-cell" data-label="四維">${e.avgFluency.toFixed(1)}/${e.avgThermal.toFixed(1)}/${e.avgEfficiency.toFixed(1)}/${e.avgSpeed.toFixed(1)}</td>
          <td data-label="設定"><code>${escapeHtml(e.suiteType)} / ${escapeHtml(e.observationMode)} / ${e.coolingStrength}% / ${durSec}</code></td>
          <td data-label="版本雜湊"><code>${escapeHtml(e.simVersion)} · p${escapeHtml(e.promptVersion)} · #${escapeHtml(e.codeHash.slice(0, 8))}</code></td>
          <td data-label="資格">${elig}</td>
          <td data-label="操作"><button type="button" class="btn btn-sm" data-delete-entry="${escapeHtml(e.id)}">刪除</button></td>
        </tr>
      `;
    })
    .join('');
}
