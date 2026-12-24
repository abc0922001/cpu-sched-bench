import { readChartPalette, setupHiDpiCanvas } from './palette';

export interface ParetoPoint {
  id: string;
  label: string;
  fluency: number; // 0..35
  thermal: number; // 0..30
  efficiency: number; // 0..20
  total: number; // 0..100
  isCustom?: boolean;
}

export type ParetoYMetric = 'thermal' | 'efficiency';

const MARKER_SHAPES: readonly ('circle' | 'triangle' | 'diamond' | 'square' | 'plus' | 'cross' | 'pentagon' | 'star')[] = [
  'circle',
  'triangle',
  'diamond',
  'square',
  'plus',
  'cross',
  'pentagon',
  'star',
];

function drawMarker(
  ctx: CanvasRenderingContext2D,
  shape: (typeof MARKER_SHAPES)[number],
  cx: number,
  cy: number,
  r: number,
  fill: string,
  stroke: string,
): void {
  ctx.save();
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  if (shape === 'circle') {
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
  } else if (shape === 'triangle') {
    ctx.moveTo(cx, cy - r * 1.15);
    ctx.lineTo(cx + r * 1.05, cy + r * 0.85);
    ctx.lineTo(cx - r * 1.05, cy + r * 0.85);
    ctx.closePath();
  } else if (shape === 'diamond') {
    ctx.moveTo(cx, cy - r * 1.2);
    ctx.lineTo(cx + r * 1.05, cy);
    ctx.lineTo(cx, cy + r * 1.2);
    ctx.lineTo(cx - r * 1.05, cy);
    ctx.closePath();
  } else if (shape === 'square') {
    ctx.rect(cx - r * 0.85, cy - r * 0.85, r * 1.7, r * 1.7);
  } else if (shape === 'pentagon') {
    for (let i = 0; i < 5; i += 1) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / 5;
      const px = cx + Math.cos(a) * r * 1.05;
      const py = cy + Math.sin(a) * r * 1.05;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  } else if (shape === 'star') {
    for (let i = 0; i < 10; i += 1) {
      const rad = i % 2 === 0 ? r * 1.25 : r * 0.52;
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      const px = cx + Math.cos(a) * rad;
      const py = cy + Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  } else if (shape === 'plus') {
    ctx.lineWidth = 2.4;
    ctx.moveTo(cx - r, cy);
    ctx.lineTo(cx + r, cy);
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx, cy + r);
    ctx.stroke();
    ctx.restore();
    return;
  } else {
    ctx.lineWidth = 2.2;
    ctx.moveTo(cx - r * 0.8, cy - r * 0.8);
    ctx.lineTo(cx + r * 0.8, cy + r * 0.8);
    ctx.moveTo(cx + r * 0.8, cy - r * 0.8);
    ctx.lineTo(cx - r * 0.8, cy + r * 0.8);
    ctx.stroke();
    ctx.restore();
    return;
  }
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * 計算二維最大化問題的 Pareto Frontier（非支配解集合，依 x 由小到大排序）。
 */
export function computeParetoFrontier(
  points: readonly ParetoPoint[],
  yMetric: ParetoYMetric,
): ParetoPoint[] {
  const getY = (p: ParetoPoint): number => (yMetric === 'thermal' ? p.thermal : p.efficiency);
  const nonDominated = points.filter((p) => {
    const py = getY(p);
    return !points.some(
      (q) =>
        q !== p &&
        q.fluency >= p.fluency &&
        getY(q) >= py &&
        (q.fluency > p.fluency || getY(q) > py),
    );
  });
  return nonDominated.sort((a, b) => a.fluency - b.fluency || getY(b) - getY(a));
}

export function drawParetoChart(
  canvas: HTMLCanvasElement,
  points: readonly ParetoPoint[],
  yMetric: ParetoYMetric,
): { frontierIds: string[] } {
  const setup = setupHiDpiCanvas(canvas, 290);
  if (!setup) return { frontierIds: [] };
  const { ctx, width, height } = setup;
  const pal = readChartPalette();

  ctx.fillStyle = pal.bgElevated;
  ctx.fillRect(0, 0, width, height);

  const padL = 52;
  const padR = 24;
  const padT = 28;
  const padB = 42;
  const plotW = Math.max(120, width - padL - padR);
  const plotH = Math.max(100, height - padT - padB);

  const yMax = yMetric === 'thermal' ? 30 : 20;
  const yLabel = yMetric === 'thermal' ? '溫控分 Thermal (/30)' : '省電分 Efficiency (/20)';

  const toX = (fluency: number): number => padL + (Math.max(0, Math.min(35, fluency)) / 35) * plotW;
  const toY = (val: number): number => padT + plotH - (Math.max(0, Math.min(yMax, val)) / yMax) * plotH;

  // 格線
  ctx.strokeStyle = pal.hairlineDeco;
  ctx.lineWidth = 1;
  ctx.font = '11px "Intel One Mono", monospace';
  ctx.fillStyle = pal.textSecondary;

  for (let gx = 0; gx <= 35; gx += 5) {
    const x = toX(gx);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(String(gx), x, padT + plotH + 6);
  }

  const yStep = yMetric === 'thermal' ? 5 : 4;
  for (let gy = 0; gy <= yMax; gy += yStep) {
    const y = toY(gy);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(gy), padL - 8, y);
  }

  // 外框座標軸
  ctx.strokeStyle = pal.hairlineUi;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(padL, padT);
  ctx.lineTo(padL, padT + plotH);
  ctx.lineTo(padL + plotW, padT + plotH);
  ctx.stroke();

  // 軸標題
  ctx.fillStyle = pal.textPrimary;
  ctx.font = '11px "Intel One Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText('流暢分 Fluency (/35) →', padL + plotW / 2, height - 4);

  ctx.save();
  ctx.translate(14, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(yLabel, 0, 0);
  ctx.restore();

  if (points.length === 0) {
    ctx.fillStyle = pal.textSecondary;
    ctx.font = '12px "Intel One Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('尚未計算帕累托矩陣，請點擊「計算全部調度器帕累托前緣」', padL + plotW / 2, padT + plotH / 2);
    return { frontierIds: [] };
  }

  // 前緣折線
  const frontier = computeParetoFrontier(points, yMetric);
  const frontierSet = new Set(frontier.map((p) => p.id));
  if (frontier.length >= 2) {
    ctx.save();
    ctx.strokeStyle = pal.stateOk;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    frontier.forEach((p, idx) => {
      const x = toX(p.fluency);
      const y = toY(yMetric === 'thermal' ? p.thermal : p.efficiency);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  }

  // 畫點與防重疊標籤（先畫標記點，再做無重疊搜尋與引線）
  const placedLabels: { x: number; y: number; w: number; h: number }[] = [];
  const labelRequests: { p: ParetoPoint; x: number; y: number; onFrontier: boolean }[] = [];

  points.forEach((p, idx) => {
    const x = toX(p.fluency);
    const y = toY(yMetric === 'thermal' ? p.thermal : p.efficiency);
    const onFrontier = frontierSet.has(p.id);
    const shape = p.isCustom ? 'star' : MARKER_SHAPES[idx % (MARKER_SHAPES.length - 1)]!;
    const fill = p.isCustom
      ? pal.accentFill
      : onFrontier
        ? pal.stateOk
        : pal.stateDrop;
    const stroke = pal.textPrimary;
    drawMarker(ctx, shape, x, y, onFrontier || p.isCustom ? 7 : 5.5, fill, stroke);
    labelRequests.push({ p, x, y, onFrontier });
  });

  // 密集區依 X 由右至左、Y 由上至下排序配置標籤，優先留出下方空白空間
  labelRequests.sort((a, b) => b.x - a.x || a.y - b.y);
  ctx.font = '10.5px "Intel One Mono", monospace';
  const th = 16;

  const overlapsAny = (lx: number, ly: number, tw: number): boolean =>
    placedLabels.some(
      (b) => lx < b.x + b.w + 4 && lx + tw + 4 > b.x && ly < b.y + b.h + 4 && ly + th + 4 > b.y,
    );

  // 保護散點本體，避免標籤蓋住其他資料點
  const overlapsPoint = (lx: number, ly: number, tw: number, selfP: ParetoPoint): boolean =>
    labelRequests.some((r) => {
      if (r.p === selfP) return false;
      return r.x > lx - 8 && r.x < lx + tw + 8 && r.y > ly - 8 && r.y < ly + th + 8;
    });

  for (const { p, x, y, onFrontier } of labelRequests) {
    const text = `${p.label} (${p.total.toFixed(1)})`;
    const tw = ctx.measureText(text).width + 8;

    const candidates: { lx: number; ly: number }[] = [];
    for (const dy of [10, -th - 10, 32, 54, 76, 98, 120, 142, 164]) {
      candidates.push({ lx: x - tw - 10, ly: y + dy - th / 2 });
      candidates.push({ lx: x + 10, ly: y + dy - th / 2 });
      candidates.push({ lx: x - tw / 2, ly: y + dy - th / 2 });
    }
    candidates.unshift(
      { lx: x + 10, ly: y - th / 2 },
      { lx: x - tw - 10, ly: y - th / 2 },
    );

    let chosen = {
      lx: Math.max(padL + 4, Math.min(padL + plotW - tw - 4, x - tw - 10)),
      ly: Math.max(padT + 4, Math.min(padT + plotH - th - 4, y + 10)),
    };
    let foundClean = false;
    for (const c of candidates) {
      const clampedX = Math.max(padL + 4, Math.min(padL + plotW - tw - 4, c.lx));
      const clampedY = Math.max(padT + 4, Math.min(padT + plotH - th - 4, c.ly));
      if (!overlapsAny(clampedX, clampedY, tw) && !overlapsPoint(clampedX, clampedY, tw, p)) {
        chosen = { lx: clampedX, ly: clampedY };
        foundClean = true;
        break;
      }
    }
    if (!foundClean) {
      for (let scanY = padT + 22; scanY <= padT + plotH - th - 4; scanY += th + 5) {
        const rightX = Math.max(padL + 4, padL + plotW - tw - 6);
        if (!overlapsAny(rightX, scanY, tw)) {
          chosen = { lx: rightX, ly: scanY };
          break;
        }
      }
    }
    placedLabels.push({ x: chosen.lx, y: chosen.ly, w: tw, h: th });

    // 若標籤被移開原點超過 14px，繪製細引線回指原點
    const cx = chosen.lx + tw / 2;
    const cy = chosen.ly + th / 2;
    if (Math.hypot(cx - x, cy - y) > tw / 2 + 12) {
      const anchorX = Math.max(chosen.lx, Math.min(chosen.lx + tw, x));
      const anchorY = Math.max(chosen.ly, Math.min(chosen.ly + th, y));
      ctx.save();
      ctx.strokeStyle = onFrontier ? pal.stateOk : pal.hairlineUi;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(anchorX, anchorY);
      ctx.stroke();
      ctx.restore();
    }

    ctx.fillStyle = pal.bgElevated;
    ctx.strokeStyle = onFrontier ? pal.stateOk : pal.hairlineDeco;
    ctx.lineWidth = 1;
    ctx.fillRect(chosen.lx, chosen.ly, tw, th);
    ctx.strokeRect(chosen.lx, chosen.ly, tw, th);

    ctx.fillStyle = pal.textPrimary;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, chosen.lx + 4, chosen.ly + th / 2 + 0.5);
  }

  return { frontierIds: frontier.map((p) => p.id) };
}
