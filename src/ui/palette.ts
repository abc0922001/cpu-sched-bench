export interface ChartPalette {
  bgElevated: string;
  bgInset: string;
  textPrimary: string;
  textSecondary: string;
  hairlineDeco: string;
  hairlineUi: string;
  accentFill: string;
  stateOk: string;
  stateDrop: string;
  stateJank: string;
}

/**
 * 自訂屬性（含 light-dark()）以原始字串回傳，Canvas 無法解析；
 * 以探針元素讓瀏覽器解析 var() / light-dark() 後，讀取計算後的 rgb 顏色。
 */
export function readChartPalette(): ChartPalette {
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;';
  document.body.appendChild(probe);
  const pick = (name: string, fallback: string): string => {
    probe.style.color = '';
    probe.style.color = `var(${name}, ${fallback})`;
    return getComputedStyle(probe).color || fallback;
  };
  try {
    return buildPalette(pick);
  } finally {
    probe.remove();
  }
}

function buildPalette(pick: (name: string, fallback: string) => string): ChartPalette {

  return {
    bgElevated: pick('--bg-elevated', '#faf8f2'),
    bgInset: pick('--bg-inset', '#e6dfc9'),
    textPrimary: pick('--text-primary', '#232323'),
    textSecondary: pick('--text-secondary', '#665d41'),
    hairlineDeco: pick('--hairline-deco', '#d8d0b8'),
    hairlineUi: pick('--hairline-ui', '#7a7055'),
    accentFill: pick('--accent-fill', '#cdbb83'),
    stateOk: pick('--state-ok', '#1d5c75'),
    stateDrop: pick('--state-drop', '#8c5100'),
    stateJank: pick('--state-jank', '#9e3018'),
  };
}

export function setupHiDpiCanvas(
  canvas: HTMLCanvasElement,
  logicalHeight: number,
): { ctx: CanvasRenderingContext2D; width: number; height: number } | null {
  const parent = canvas.parentElement;
  const width = Math.max(240, Math.floor((parent?.clientWidth ?? 640) - 10));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.floor(width * dpr);
  const targetH = Math.floor(logicalHeight * dpr);

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  // 以 CSS 100% 寬度避免固定像素撐大 grid 父容器造成水平溢出
  canvas.style.width = '100%';
  canvas.style.height = `${logicalHeight}px`;

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height: logicalHeight };
}

export function createHatchPattern(
  ctx: CanvasRenderingContext2D,
  color: string,
  bg: string,
  cross: boolean,
): CanvasPattern | null {
  const tile = document.createElement('canvas');
  tile.width = 8;
  tile.height = 8;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;
  tctx.fillStyle = bg;
  tctx.fillRect(0, 0, 8, 8);
  tctx.strokeStyle = color;
  tctx.lineWidth = 1.4;
  tctx.beginPath();
  tctx.moveTo(0, 8);
  tctx.lineTo(8, 0);
  tctx.moveTo(-2, 2);
  tctx.lineTo(2, -2);
  tctx.moveTo(6, 10);
  tctx.lineTo(10, 6);
  if (cross) {
    tctx.moveTo(0, 0);
    tctx.lineTo(8, 8);
    tctx.moveTo(-2, 6);
    tctx.lineTo(2, 10);
    tctx.moveTo(6, -2);
    tctx.lineTo(10, 2);
  }
  tctx.stroke();
  return ctx.createPattern(tile, 'repeat');
}
