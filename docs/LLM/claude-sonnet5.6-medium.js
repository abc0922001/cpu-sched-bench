// cpu-sched-bench / general-cross-soc / blind mode
const IPC = { prime: 1.0, big: 0.85, mid: 0.7, little: 0.42 };   // 啟發值:相對 IPC
const COST = { prime: 2.2, big: 1.6, mid: 1.0, little: 0.55 };   // 啟發值:相對單位功耗
const RANK = { ui_frame: 0, render_frame: 0, interactive_burst: 1, io_worker: 2, bg_compute: 3 };

let spec, live, stats, temp, slope, lastFrameMs;

function reset(soc) {
  spec = new Map(((soc && soc.clusters) || []).map(c => [c.id, c]));
  live = new Map();       // key -> { kind, done, coreId }
  stats = {};             // kind -> { mean, dev }
  temp = null; slope = 0; lastFrameMs = -1e9;
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const keyOf = t => `${t.id}@${t.arrivalMs}`;
const volt = r => 0.55 + 0.45 * r;

// 不超過 cap 的最低合法頻率中,第一個 >= want 者;沒有則取上限
function pickOpp(cl, want) {
  let best = cl.opps[0];
  for (const f of cl.opps) {
    if (f > cl.cap) break;
    best = f;
    if (f >= want) break;
  }
  return best;
}

// 盲測工作量學習:依上一 tick 的指派與實際頻率累積 cycles
function learn(obs, clusterById, coreById) {
  const alive = new Set(obs.tasks.map(keyOf));
  for (const [key, rec] of live) {
    if (rec.coreId !== null) {
      const cl = clusterById.get(coreById.get(rec.coreId).clusterId);
      rec.done += cl.ipc * cl.now * obs.tickMs;
      rec.coreId = null;
    }
    if (alive.has(key)) continue;
    if (rec.done > 0 && rec.kind !== 'bg_compute') {
      const s = stats[rec.kind] || (stats[rec.kind] = { mean: rec.done, dev: rec.done * 0.25 });
      s.dev += 0.1 * (Math.abs(rec.done - s.mean) - s.dev);
      s.mean += 0.1 * (rec.done - s.mean);
    }
    live.delete(key);
  }
}

const estimate = (kind, fallback) =>
  stats[kind] ? stats[kind].mean + 2 * stats[kind].dev : fallback;

function decide(obs) {
  if (!live) reset();

  const clusterById = new Map(obs.clusters.map(c => {
    const opps = [...c.oppsMhz].sort((a, b) => a - b);
    const s = spec.get(c.id) || {};
    return [c.id, {
      id: c.id, opps,
      fmax: opps[opps.length - 1],
      cap: c.maxAllowedFreqMhz,
      now: c.currentFreqMhz,
      ipc: Number.isFinite(s.ipc) ? s.ipc : IPC[c.tier],   // s.ipc 為假設欄位名
      cost: COST[c.tier],
      set: null, n: 0
    }];
  }));
  const coreById = new Map(obs.cores.map(c => [c.coreId, c]));
  learn(obs, clusterById, coreById);

  // 熱壓:現值 headroom 扣掉升溫趨勢 (外推 500 ms)
  const tc = obs.thermal.tCoreC;
  if (temp !== null) slope += 0.02 * ((tc - temp) / obs.tickMs - slope);
  temp = tc;
  const h = clamp(obs.thermal.thermalHeadroom - Math.max(0, slope) * 500 / 40, 0, 1);

  const clusters = [...clusterById.values()];
  const peak = Math.max(...clusters.map(c => c.ipc * c.fmax));
  const fastest = clusters.reduce((a, b) => (b.ipc * b.fmax > a.ipc * a.fmax ? b : a));
  const reserved = Math.min(...obs.cores.filter(c => c.clusterId === fastest.id).map(c => c.coreId));

  if (obs.tasks.some(t => t.isFrameCritical)) lastFrameMs = obs.timeMs;
  const framesActive = obs.timeMs - lastFrameMs < 20;

  const rank = t => (t.isFrameCritical ? 0 : RANK[t.kind]);
  const due = t => (t.deadlineMs === null ? Infinity : t.deadlineMs);
  const queue = [...obs.tasks].sort((a, b) =>
    rank(a) - rank(b) ||
    (due(a) === due(b) ? 0 : due(a) - due(b)) ||
    a.priority - b.priority ||
    (b.state === 'running') - (a.state === 'running') ||
    b.runnableMs - a.runnableMs);

  const bgLimit = Math.max(1, Math.round(obs.cores.length * clamp((h - 0.15) / 0.6, 0, 1)));
  let bgUsed = 0;
  const free = new Set(obs.cores.map(c => c.coreId));
  const coreAssignments = {};
  for (const c of obs.cores) coreAssignments[c.coreId] = null;

  for (const t of queue) {
    if (!free.size) break;
    const r = rank(t);
    if (r === 3 && bgUsed >= bgLimit) continue;

    const key = keyOf(t);
    let rec = live.get(key);
    if (!rec) live.set(key, (rec = { kind: t.kind, done: 0, coreId: null }));

    // need: 所需速度 (ipc*MHz);floor/ceil: 該類任務的頻率比例界線
    let need = 0, floor = 0, ceil = 1;
    if (r === 0) {
      const est = estimate(t.kind, peak * 2.5);
      const left = Math.max(est - rec.done, est * 0.15);
      let slack = t.deadlineMs === null ? 6 : t.deadlineMs - obs.timeMs;
      if (t.kind === 'ui_frame') {      // UI 之後還有 RenderThread,只分配部分時間
        const u = estimate('ui_frame', 1), v = estimate('render_frame', 1);
        slack *= u / (u + v);
      }
      need = left / Math.max(slack - 0.7, 0.5);
      floor = 0.35;
    } else if (r === 1) {
      need = peak * (0.6 + 0.25 * h);
      floor = 0.55;
    } else if (r === 2) {
      need = estimate(t.kind, peak) / 4;
      ceil = 0.55 + 0.3 * h;
    } else {
      floor = 0.35 + 0.2 * h;           // 背景任務停在能效甜點附近
      ceil = floor;
    }

    let best = null;
    for (const id of free) {
      if (r >= 2 && framesActive && id === reserved && obs.cores.length > 1) continue;
      const cl = clusterById.get(coreById.get(id).clusterId);
      const want = clamp(need / cl.ipc, floor * cl.fmax, ceil * cl.fmax);
      const f = Math.max(pickOpp(cl, want), cl.set || 0);
      const speed = cl.ipc * f;
      const e = (x) => cl.cost / cl.ipc * volt(x / cl.fmax) ** 2;
      // 能耗/工作量 + 同叢集共享時脈被抬高的代價
      let score = e(f) + (cl.set ? cl.n * (e(f) - e(cl.set)) : 0);
      const prev = t.prevCoreId === null ? null : coreById.get(t.prevCoreId);
      if (prev && prev.coreId !== id) score += prev.clusterId === cl.id ? 0.05 : 0.3;
      // 不能達標者一律排在後面,彼此比速度
      if (speed < need && r < 2) score = 1000 - speed / peak;
      if (!best || score < best.score) best = { id, cl, f, score };
    }
    if (!best) continue;

    free.delete(best.id);
    coreAssignments[best.id] = t.id;
    rec.coreId = best.id;
    best.cl.set = best.f;
    best.cl.n++;
    if (r === 3) bgUsed++;
  }

  const clusterFreqMhz = {};
  for (const cl of clusters) clusterFreqMhz[cl.id] = pickOpp(cl, cl.set || cl.opps[0]);
  return { coreAssignments, clusterFreqMhz };
}
