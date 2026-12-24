import type { SoCProfile } from '../sim/types';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeExternalUrl(url: string | undefined): string | null {
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

function confidenceBadge(level: 'high' | 'medium' | 'low'): string {
  if (level === 'high') {
    return '<span class="badge badge-ok">● HIGH</span>';
  }
  if (level === 'medium') {
    return '<span class="badge badge-drop">▲ MEDIUM</span>';
  }
  return '<span class="badge badge-jank">◆ LOW（近似）</span>';
}

export function renderSoCDetailContent(soc: SoCProfile): string {
  const clusterRows = soc.clusters
    .map((cl) => {
      const minOpp = cl.opps[0]!;
      const maxOpp = cl.opps[cl.opps.length - 1]!;
      return `
        <tr>
          <th scope="row">${escapeHtml(cl.name)}</th>
          <td class="num-cell" data-label="核心數">${cl.coreCount}</td>
          <td class="num-cell" data-label="頻率範圍">${minOpp.freqMhz}–${maxOpp.freqMhz} MHz</td>
          <td class="num-cell" data-label="IPC 係數">${cl.ipcFactor.toFixed(2)}</td>
          <td class="num-cell" data-label="滿載動態功耗">${maxOpp.dynamicPowerMw} mW</td>
          <td class="num-cell" data-label="基準漏電">${cl.leakageBaseMw} mW</td>
        </tr>
      `;
    })
    .join('');

  const provRows = soc.provenance
    .map(
      (p) => `
        <tr>
          <th scope="row"><code>${escapeHtml(p.field)}</code></th>
          <td data-label="信心等級">${confidenceBadge(p.confidence)}</td>
          <td data-label="來源">${
            safeExternalUrl(p.sourceUrl)
              ? `<a href="${escapeHtml(p.sourceUrl!)}" target="_blank" rel="noopener noreferrer">${escapeHtml(p.source)}</a>`
              : escapeHtml(p.source)
          }</td>
          <td class="num-cell" data-label="查證日期">${escapeHtml(p.verifiedAt)}</td>
          <td data-label="近似說明">${escapeHtml(p.approximationNote)}</td>
        </tr>
      `,
    )
    .join('');

  return `
    <p>${escapeHtml(soc.architectureSummary)} — 製程：<code>${escapeHtml(soc.processNode)}</code></p>
    <div class="disclaimer-bar">
      二階 RC 熱網路參數：<code>C_core = ${soc.thermal.cCoreJPerK} J/K</code>、
      <code>C_skin = ${soc.thermal.cSkinJPerK} J/K</code>（局部均熱板／中框等效熱容）、
      <code>R_cs = ${soc.thermal.rCoreToSkinKPerW} K/W</code>、
      <code>R_sa_nom = ${soc.thermal.rSkinToEnvNomKPerW} K/W</code>、
      軟／硬降頻 <code>Core ${soc.thermal.tCoreSoftThrottleC}/${soc.thermal.tCoreHardThrottleC}°C</code>、
      <code>Skin ${soc.thermal.tSkinSoftThrottleC}/${soc.thermal.tSkinHardThrottleC}°C</code>。
    </div>
    <div class="table-wrapper" tabindex="0" role="region" aria-label="${escapeHtml(soc.name)} 叢集規格">
      <table class="data-table">
        <caption>叢集拓撲與工程近似 OPP 範圍</caption>
        <thead>
          <tr>
            <th scope="col">叢集</th>
            <th scope="col" class="num-cell">核心數</th>
            <th scope="col" class="num-cell">頻率階梯</th>
            <th scope="col" class="num-cell">IPC</th>
            <th scope="col" class="num-cell">滿載功耗</th>
            <th scope="col" class="num-cell">基準漏電</th>
          </tr>
        </thead>
        <tbody>${clusterRows}</tbody>
      </table>
    </div>
    <div class="table-wrapper" tabindex="0" role="region" aria-label="${escapeHtml(soc.name)} 參數來源與信心度">
      <table class="data-table">
        <caption>參數來源、查證日期與信心等級</caption>
        <thead>
          <tr>
            <th scope="col">欄位</th>
            <th scope="col">信心</th>
            <th scope="col">來源</th>
            <th scope="col" class="num-cell">查證日期</th>
            <th scope="col">近似說明</th>
          </tr>
        </thead>
        <tbody>${provRows}</tbody>
      </table>
    </div>
  `;
}
