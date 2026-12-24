/**
 * cpu-sched-bench General Cross-SoC Scheduler (ES2022, Blind Mode)
 * Zero external dependencies, zero decision violations.
 */

const _TIER_IPC = {
  prime: 1.32,
  big: 1.12,
  mid: 0.94,
  little: 0.64,
};

const _TIER_EFF_RANK = {
  little: 0,
  mid: 1,
  big: 2,
  prime: 3,
};

const _TIER_SWEET_RATIO = {
  prime: 0.44,
  big: 0.50,
  mid: 0.56,
  little: 0.65,
};

let _state = _createInitialState();

function _createInitialState() {
  return {
    topoReady: false,
    socClusterHints: new Map(), // clusterId -> { ipc, sweetMhz }
    clusters: new Map(),        // clusterId -> ClusterProfile
    clustersByPerfDesc: [],     // ClusterProfile[]
    clustersByEffDesc: [],      // ClusterProfile[]
    coreToCluster: new Map(),   // coreId -> clusterId
    clusterCoreIds: new Map(),  // clusterId -> number[]
    steadyFrameClusterId: null,
    fastestClusterId: null,
    mostEffClusterId: null,

    // Frame pacing & empirical blind-mode estimators
    emaUiMs: 2.4,
    emaRenderMs: 2.2,
    emaFrameSlack: 2.2,
    frameFreqRatio: 0.64,
    jankPressure: 0.0,
    prevFrameTasks: new Map(),  // taskId -> snapshot
    frameHandoff: new Map(),    // frameId -> { coreId, clusterId, timeMs }
    lastUiDoneMs: -999,
    lastUiClusterId: null,
    lastFrameCoreId: null,

    // Thermal PD tracking & smooth background concurrency budget
    lastTimeMs: null,
    lastCoreT: null,
    lastSkinT: null,
    emaDCore: 0.0,
    emaDSkin: 0.0,
    bgBudgetFloat: 4.0,
    bgPresenceEma: 0.0,

    // DVFS hysteresis & task stickiness
    clusterLastUpMs: new Map(), // clusterId -> timeMs
    clusterLastClass: new Map(),// clusterId -> 'idle'|'frame'|'burst'|'io'|'bg'
    bgRunStartMs: new Map(),    // taskId -> timeMs
  };
}

function _clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function _sortUniqueNums(arr) {
  const sorted = Array.from(arr).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || sorted[i] !== sorted[i - 1]) out.push(sorted[i]);
  }
  return out;
}

function _pickLegalOpp(opps, targetMhz, maxAllowedMhz, mode) {
  const n = opps.length;
  if (n === 0) return maxAllowedMhz;
  let maxIdx = 0;
  for (let i = 0; i < n; i++) {
    if (opps[i] <= maxAllowedMhz + 1e-6) {
      maxIdx = i;
    } else {
      break;
    }
  }
  const minVal = opps[0];
  const maxVal = opps[maxIdx];
  const t = _clamp(targetMhz, minVal, maxVal);

  if (mode === 'floor') {
    let best = 0;
    for (let i = 0; i <= maxIdx; i++) {
      if (opps[i] <= t + 1e-6) best = i;
      else break;
    }
    return opps[best];
  }

  if (mode === 'ceil') {
    for (let i = 0; i <= maxIdx; i++) {
      if (opps[i] >= t - 1e-6) return opps[i];
    }
    return maxVal;
  }

  // 'nearest'
  let bestIdx = 0;
  let bestDist = Math.abs(opps[0] - t);
  for (let i = 1; i <= maxIdx; i++) {
    const d = Math.abs(opps[i] - t);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return opps[bestIdx];
}

function _extractClusterHint(c) {
  if (!c || typeof c !== 'object') return null;
  const tier = c.tier || 'big';
  const rawIpc =
    typeof c.ipc === 'number' && c.ipc > 0 ? c.ipc :
    typeof c.perfPerMhz === 'number' && c.perfPerMhz > 0 ? c.perfPerMhz :
    typeof c.dmipsPerMhz === 'number' && c.dmipsPerMhz > 0 ? c.dmipsPerMhz :
    (_TIER_IPC[tier] ?? 1.0);

  let sweetMhz = null;
  // If SoC metadata exposes OPP power/voltage curves, derive analytical energy sweet-spot
  if (Array.isArray(c.opps) && c.opps.length > 0 && typeof c.opps[0] === 'object') {
    let bestEpw = Infinity;
    for (let i = 0; i < c.opps.length; i++) {
      const o = c.opps[i];
      const f = o.freqMhz ?? o.mhz ?? o.freq;
      const p = o.powerMw ?? o.powerW ?? (o.voltageV ? o.voltageV * o.voltageV * f : null);
      if (Number.isFinite(f) && f > 0 && Number.isFinite(p) && p > 0) {
        const epw = p / (f * rawIpc);
        if (epw < bestEpw) {
          bestEpw = epw;
          sweetMhz = f;
        }
      }
    }
  } else if (Array.isArray(c.oppsMhz) && c.oppsMhz.length > 0) {
    const opps = _sortUniqueNums(c.oppsMhz);
    const minF = opps[0];
    const maxF = opps[opps.length - 1];
    const ratio = _TIER_SWEET_RATIO[tier] ?? 0.52;
    sweetMhz = _pickLegalOpp(opps, minF + (maxF - minF) * ratio, maxF, 'nearest');
  }

  return { ipc: rawIpc, sweetMhz };
}

function reset(soc) {
  _state = _createInitialState();
  if (soc && Array.isArray(soc.clusters)) {
    for (let i = 0; i < soc.clusters.length; i++) {
      const c = soc.clusters[i];
      if (c && c.id != null) {
        const hint = _extractClusterHint(c);
        if (hint) _state.socClusterHints.set(c.id, hint);
      }
    }
  }
}

function _initTopologyFromObs(obs) {
  _state.clusters.clear();
  _state.coreToCluster.clear();
  _state.clusterCoreIds.clear();

  for (let i = 0; i < obs.cores.length; i++) {
    const core = obs.cores[i];
    _state.coreToCluster.set(core.coreId, core.clusterId);
    let list = _state.clusterCoreIds.get(core.clusterId);
    if (!list) {
      list = [];
      _state.clusterCoreIds.set(core.clusterId, list);
    }
    list.push(core.coreId);
  }
  for (const list of _state.clusterCoreIds.values()) {
    list.sort((a, b) => a - b);
  }

  const profiles = [];
  for (let i = 0; i < obs.clusters.length; i++) {
    const cl = obs.clusters[i];
    const opps = _sortUniqueNums(cl.oppsMhz);
    const minFreq = opps[0];
    const maxFreq = opps[opps.length - 1];
    const hint = _state.socClusterHints.get(cl.id);
    const ipc = hint ? hint.ipc : (_TIER_IPC[cl.tier] ?? 1.0);
    const ratio = _TIER_SWEET_RATIO[cl.tier] ?? 0.52;
    const rawSweet = hint && hint.sweetMhz != null
      ? hint.sweetMhz
      : (minFreq + (maxFreq - minFreq) * ratio);
    const sweetFreq = _pickLegalOpp(opps, rawSweet, maxFreq, 'nearest');
    const pacingFreq = _pickLegalOpp(opps, minFreq + (maxFreq - minFreq) * 0.68, maxFreq, 'nearest');
    const burstFreq = _pickLegalOpp(opps, minFreq + (maxFreq - minFreq) * 0.84, maxFreq, 'nearest');
    const peakPerf = maxFreq * ipc;
    const coreIds = _state.clusterCoreIds.get(cl.id) || [];

    const profile = {
      id: cl.id,
      tier: cl.tier,
      opps,
      minFreq,
      maxFreq,
      ipc,
      peakPerf,
      sweetFreq,
      pacingFreq,
      burstFreq,
      effRank: _TIER_EFF_RANK[cl.tier] ?? 2,
      coreCount: coreIds.length,
    };
    _state.clusters.set(cl.id, profile);
    profiles.push(profile);
  }

  // Rank fastest -> slowest by peak single-thread performance
  _state.clustersByPerfDesc = profiles.slice().sort((a, b) => {
    if (b.peakPerf !== a.peakPerf) return b.peakPerf - a.peakPerf;
    return b.effRank - a.effRank;
  });

  // Rank most energy-efficient -> least energy-efficient for background workloads
  _state.clustersByEffDesc = profiles.slice().sort((a, b) => {
    if (a.effRank !== b.effRank) return a.effRank - b.effRank;
    return a.peakPerf - b.peakPerf;
  });

  const fastest = _state.clustersByPerfDesc[0];
  _state.fastestClusterId = fastest ? fastest.id : null;
  _state.mostEffClusterId = _state.clustersByEffDesc[0] ? _state.clustersByEffDesc[0].id : null;

  // Choose default steady-state frame cluster:
  // Pick the most efficient cluster achieving >= 68% of peak single-thread performance
  // (e.g., big/mid on 3-cluster or all-big SoCs; P-cluster on 2-tier P/E SoCs).
  let steady = fastest;
  if (fastest) {
    for (let i = 0; i < _state.clustersByEffDesc.length; i++) {
      const cand = _state.clustersByEffDesc[i];
      if (cand.peakPerf >= fastest.peakPerf * 0.68) {
        steady = cand;
        break;
      }
    }
  }
  _state.steadyFrameClusterId = steady ? steady.id : null;
  _state.bgBudgetFloat = Math.max(1, obs.cores.length);
  _state.topoReady = true;
}

function _updateThermalAndFrameEstimators(obs, currTaskIds, bgCount) {
  const now = obs.timeMs;

  // 1. Update thermal derivatives (C per 100ms)
  if (_state.lastTimeMs !== null && now > _state.lastTimeMs) {
    const dt = now - _state.lastTimeMs;
    const dCore = ((obs.thermal.tCoreC - _state.lastCoreT) / dt) * 100.0;
    const dSkin = ((obs.thermal.tSkinC - _state.lastSkinT) / dt) * 100.0;
    _state.emaDCore = _state.emaDCore * 0.90 + dCore * 0.10;
    _state.emaDSkin = _state.emaDSkin * 0.96 + dSkin * 0.04;
  }
  _state.lastTimeMs = now;
  _state.lastCoreT = obs.thermal.tCoreC;
  _state.lastSkinT = obs.thermal.tSkinC;

  // Smooth background presence indicator (prevents frame cluster bouncing)
  const hasBg = bgCount > 0 ? 1.0 : 0.0;
  _state.bgPresenceEma = _state.bgPresenceEma * 0.94 + hasBg * 0.06;

  // 2. Detect completed frame tasks from previous tick
  for (const [tid, info] of _state.prevFrameTasks.entries()) {
    if (!currTaskIds.has(tid)) {
      if (info.kind === 'ui_frame') {
        const dur = Math.max(0.5, info.runtimeMs);
        _state.emaUiMs = _state.emaUiMs * 0.78 + dur * 0.22;
        _state.lastUiDoneMs = now;
        _state.lastUiClusterId = info.clusterId;
        if (info.frameId != null) {
          _state.frameHandoff.set(info.frameId, {
            coreId: info.coreId,
            clusterId: info.clusterId,
            timeMs: now,
          });
        }
      } else if (info.kind === 'render_frame') {
        const dur = Math.max(0.5, info.runtimeMs);
        _state.emaRenderMs = _state.emaRenderMs * 0.78 + dur * 0.22;
        const dl = info.deadlineMs != null ? info.deadlineMs : (info.arrivalMs + 8.3333);
        const slack = dl - now;
        _state.emaFrameSlack = _state.emaFrameSlack * 0.78 + slack * 0.22;

        // Asymmetric deadband pacing controller to maximize S_jank + S_pacing
        if (slack < 0) {
          const boost = Math.min(0.20, 0.08 + (-slack) * 0.035);
          _state.frameFreqRatio = Math.min(1.0, _state.frameFreqRatio + boost);
          _state.jankPressure = Math.min(1.0, _state.jankPressure + 0.45);
        } else if (slack < 1.35) {
          _state.frameFreqRatio = Math.min(1.0, _state.frameFreqRatio + (1.35 - slack) * 0.045);
          _state.jankPressure = Math.max(0.0, _state.jankPressure - 0.04);
        } else if (slack > 2.85) {
          const drop = Math.min(0.022, (slack - 2.85) * 0.007);
          _state.frameFreqRatio = Math.max(0.45, _state.frameFreqRatio - drop);
          _state.jankPressure = Math.max(0.0, _state.jankPressure - 0.12);
        } else {
          // Deadband [1.35ms, 2.85ms]: hold steady for minimal frame-time MAD
          _state.jankPressure = Math.max(0.0, _state.jankPressure - 0.10);
        }
      }
    }
  }

  // Periodic cleanup of stale handoff / bg runtime maps
  if ((now & 63) === 0) {
    for (const [fid, h] of _state.frameHandoff.entries()) {
      if (now - h.timeMs > 40) _state.frameHandoff.delete(fid);
    }
    for (const tid of _state.bgRunStartMs.keys()) {
      if (!currTaskIds.has(tid)) _state.bgRunStartMs.delete(tid);
    }
  }
}

function _computeEffectiveHeadroom(obs) {
  const th = obs.thermal;
  const coreRisePenalty = Math.max(0.0, _state.emaDCore) * 0.045;
  const skinRisePenalty = Math.max(0.0, _state.emaDSkin) * 0.14;
  const capPenalty = Math.max(0.0, 1.0 - th.thermalCapRatio) * 0.85;
  return _clamp(th.thermalHeadroom - coreRisePenalty - skinRisePenalty - capPenalty, 0.0, 1.0);
}

function _computeBgConcurrencyLimit(obs, effHeadroom) {
  const totalCores = obs.cores.length;
  const numClusters = _state.clustersByPerfDesc.length;
  const fastest = _state.clustersByPerfDesc[0];
  const nonFastestCores = numClusters > 1 && fastest
    ? Math.max(0, totalCores - fastest.coreCount)
    : totalCores;

  let targetCores;
  if (effHeadroom >= 0.82 && _state.emaDCore < 0.35) {
    // Cool chip: allow non-fastest + overflow onto fastest if needed
    targetCores = totalCores;
  } else if (effHeadroom >= 0.68) {
    // Healthy: full non-fastest cores (protect fastest cluster & energy efficiency)
    targetCores = Math.max(1, nonFastestCores);
  } else if (effHeadroom >= 0.42) {
    // Moderate pressure: linearly taper non-fastest concurrency
    const frac = (effHeadroom - 0.42) / 0.26;
    targetCores = Math.max(1, nonFastestCores * (0.35 + 0.65 * frac));
  } else if (effHeadroom >= 0.20) {
    // High pressure: restrict to 0.3..1.5 efficient cores
    const frac = (effHeadroom - 0.20) / 0.22;
    targetCores = 0.25 + frac * Math.min(1.25, Math.max(0.75, nonFastestCores * 0.35));
  } else {
    // Critical thermal wall: pause background to prevent excursion & throttling oscillation
    targetCores = 0.0;
  }

  // Asymmetric smoothing: shed load fast when heating, restore gradually when cooling
  if (targetCores < _state.bgBudgetFloat) {
    _state.bgBudgetFloat = _state.bgBudgetFloat * 0.65 + targetCores * 0.35;
  } else {
    _state.bgBudgetFloat = _state.bgBudgetFloat * 0.94 + targetCores * 0.06;
  }

  // Hard override if hardware throttling is already active
  if (obs.thermal.thermalCapRatio < 0.84 || obs.thermal.thermalHeadroom < 0.14) {
    _state.bgBudgetFloat = Math.min(_state.bgBudgetFloat, 0.0);
    return { maxBgCores: 0, allowFastestForBg: false, dutyLowFreqOnly: true };
  }

  const allowFastestForBg = numClusters <= 1 || (effHeadroom >= 0.80 && _state.emaDCore < 0.3);

  if (_state.bgBudgetFloat < 0.18) {
    return { maxBgCores: 0, allowFastestForBg: false, dutyLowFreqOnly: true };
  }
  if (_state.bgBudgetFloat < 0.92) {
    // Smooth 10ms duty cycle on 1 efficient core at minOpp to eliminate thermal oscillation
    const onTicks = Math.max(1, Math.round(_state.bgBudgetFloat * 10));
    const active = (obs.timeMs % 10) < onTicks;
    return { maxBgCores: active ? 1 : 0, allowFastestForBg: false, dutyLowFreqOnly: true };
  }

  return {
    maxBgCores: Math.min(totalCores, Math.round(_state.bgBudgetFloat)),
    allowFastestForBg,
    dutyLowFreqOnly: false,
  };
}

function decide(obs) {
  if (!_state.topoReady || _state.clusters.size !== obs.clusters.length) {
    _initTopologyFromObs(obs);
  }

  const now = obs.timeMs;
  const coreAssignments = {};
  const clusterFreqMhz = {};
  const freeCores = [];
  const coreMap = new Map();

  for (let i = 0; i < obs.cores.length; i++) {
    const c = obs.cores[i];
    coreAssignments[c.coreId] = null;
    freeCores.push(c);
    coreMap.set(c.coreId, c);
  }

  const obsClusterMap = new Map();
  for (let i = 0; i < obs.clusters.length; i++) {
    obsClusterMap.set(obs.clusters[i].id, obs.clusters[i]);
  }

  // Partition tasks by workload class
  const frameTasks = [];
  const burstTasks = [];
  const ioTasks = [];
  const bgTasks = [];
  const currTaskIds = new Set();

  for (let i = 0; i < obs.tasks.length; i++) {
    const t = obs.tasks[i];
    if (t.state !== 'runnable' && t.state !== 'running') continue;
    currTaskIds.add(t.id);
    if (t.isFrameCritical || t.kind === 'ui_frame' || t.kind === 'render_frame') {
      frameTasks.push(t);
    } else if (t.kind === 'interactive_burst') {
      burstTasks.push(t);
    } else if (t.kind === 'io_worker') {
      ioTasks.push(t);
    } else {
      bgTasks.push(t);
    }
  }

  _updateThermalAndFrameEstimators(obs, currTaskIds, bgTasks.length);
  const effHeadroom = _computeEffectiveHeadroom(obs);
  const bgPolicy = _computeBgConcurrencyLimit(obs, effHeadroom);

  // Track cluster assignments for DVFS and co-location isolation
  const assignedTaskIds = new Set();
  const clusterAssignedTasks = new Map(); // clusterId -> Task[]
  for (let i = 0; i < obs.clusters.length; i++) {
    clusterAssignedTasks.set(obs.clusters[i].id, []);
  }

  const assignTaskToCore = (task, core) => {
    if (!core || !task) return false;
    if (assignedTaskIds.has(task.id) || coreAssignments[core.coreId] !== null) return false;
    coreAssignments[core.coreId] = task.id;
    assignedTaskIds.add(task.id);
    const list = clusterAssignedTasks.get(core.clusterId);
    if (list) list.push(task);
    return true;
  };

  // Helper: compute effective deadline slack for a frame task
  const getFrameEffSlack = (t) => {
    const dl = t.deadlineMs != null ? t.deadlineMs : (t.arrivalMs + 8.3333);
    if (t.kind === 'ui_frame') {
      const renderReserve = _clamp(_state.emaRenderMs, 1.5, 4.2);
      return (dl - renderReserve - 0.5) - now;
    }
    return (dl - 0.4) - now;
  };

  // ---------------------------------------------------------------------------
  // 1. Assign Frame-Critical Tasks (35 pts: S_jank + S_pacing)
  // ---------------------------------------------------------------------------
  frameTasks.sort((a, b) => {
    const dlA = a.deadlineMs != null ? a.deadlineMs : (a.arrivalMs + 8.3333);
    const dlB = b.deadlineMs != null ? b.deadlineMs : (b.arrivalMs + 8.3333);
    if (dlA !== dlB) return dlA - dlB;
    // Finish render_frame of current frame before starting next ui_frame
    if (a.kind !== b.kind) return a.kind === 'render_frame' ? -1 : 1;
    return a.id - b.id;
  });

  // Determine preferred frame cluster:
  // Use fastest cluster if steady cluster is saturated with sustained bg work (isolation!)
  // or if jank pressure is elevated; otherwise use steadyFrameCluster for best efficiency/pacing.
  const numClusters = _state.clustersByPerfDesc.length;
  const preferIsolatedFastest =
    numClusters >= 2 &&
    _state.steadyFrameClusterId !== _state.fastestClusterId &&
    (_state.bgPresenceEma > 0.35 || _state.jankPressure > 0.25 || _state.emaFrameSlack < 1.1);

  const nextPrevFrameTasks = new Map();

  for (let i = 0; i < frameTasks.length; i++) {
    const t = frameTasks[i];
    const effSlack = getFrameEffSlack(t);
    const urgent = effSlack <= 2.2 || _state.jankPressure > 0.45;
    const targetClusterId = urgent || preferIsolatedFastest
      ? _state.fastestClusterId
      : _state.steadyFrameClusterId;

    const handoff = t.frameId != null ? _state.frameHandoff.get(t.frameId) : null;
    const prevClusterId = t.prevCoreId != null ? _state.coreToCluster.get(t.prevCoreId) : null;

    let bestCore = null;
    let bestScore = -Infinity;

    for (let j = 0; j < freeCores.length; j++) {
      const c = freeCores[j];
      if (coreAssignments[c.coreId] !== null) continue;
      const prof = _state.clusters.get(c.clusterId);
      const obsCl = obsClusterMap.get(c.clusterId);
      const availPerf = (obsCl ? obsCl.maxAllowedFreqMhz : prof.maxFreq) * prof.ipc;

      let score = availPerf * 0.03;

      // Prefer chosen frame cluster tier
      if (c.clusterId === targetClusterId) score += 45;
      else if (urgent && c.clusterId === _state.fastestClusterId) score += 60;
      else if (prof.effRank === 0 && numClusters > 1) score -= 90; // Avoid little core for 120fps frames

      // Strong affinity to prevCoreId (avoids intra/inter-cluster migration)
      if (t.prevCoreId === c.coreId) {
        score += urgent && c.clusterId !== _state.fastestClusterId ? 15 : 55;
      } else if (prevClusterId && prevClusterId === c.clusterId) {
        score += 24;
      }

      // Producer-consumer UI -> RenderThread handoff affinity
      if (t.prevCoreId === null && handoff) {
        if (handoff.coreId === c.coreId) score += 35;
        else if (handoff.clusterId === c.clusterId) score += 18;
      }

      // Consistent "frame lane" core affinity for S_pacing
      if (_state.lastFrameCoreId === c.coreId && c.clusterId === targetClusterId) {
        score += 14;
      }

      if (score > bestScore) {
        bestScore = score;
        bestCore = c;
      }
    }

    if (bestCore && assignTaskToCore(t, bestCore)) {
      _state.lastFrameCoreId = bestCore.coreId;
      nextPrevFrameTasks.set(t.id, {
        kind: t.kind,
        frameId: t.frameId,
        deadlineMs: t.deadlineMs,
        arrivalMs: t.arrivalMs,
        runtimeMs: t.runtimeMs + obs.tickMs,
        coreId: bestCore.coreId,
        clusterId: bestCore.clusterId,
      });
    }
  }
  _state.prevFrameTasks = nextPrevFrameTasks;

  // ---------------------------------------------------------------------------
  // 2. Assign Interactive Burst Tasks (9 pts: S_burst_lat, never starved by bg)
  // ---------------------------------------------------------------------------
  burstTasks.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.arrivalMs !== b.arrivalMs) return a.arrivalMs - b.arrivalMs; // FIFO protects p90 tail
    return a.id - b.id;
  });

  for (let i = 0; i < burstTasks.length; i++) {
    const t = burstTasks[i];
    const prevClusterId = t.prevCoreId != null ? _state.coreToCluster.get(t.prevCoreId) : null;
    const waitAge = now - t.arrivalMs;

    let bestCore = null;
    let bestScore = -Infinity;

    for (let j = 0; j < freeCores.length; j++) {
      const c = freeCores[j];
      if (coreAssignments[c.coreId] !== null) continue;
      const prof = _state.clusters.get(c.clusterId);
      const obsCl = obsClusterMap.get(c.clusterId);
      const availPerf = (obsCl ? obsCl.maxAllowedFreqMhz : prof.maxFreq) * prof.ipc;

      let score = availPerf * 0.035;

      // Avoid little cores when faster cores are free
      if (prof.effRank === 0 && numClusters > 1) score -= 75;

      // When thermal headroom is tight and burst is fresh, prefer big/mid over prime
      if (effHeadroom < 0.40 && waitAge < 6 && c.clusterId === _state.fastestClusterId && numClusters >= 3) {
        score -= 22;
      }

      // Preserve affinity to minimize migration overhead
      if (t.prevCoreId === c.coreId) score += 42;
      else if (prevClusterId && prevClusterId === c.clusterId) score += 18;

      if (score > bestScore) {
        bestScore = score;
        bestCore = c;
      }
    }

    if (bestCore) assignTaskToCore(t, bestCore);
  }

  // ---------------------------------------------------------------------------
  // 3. Assign IO Workers (low CPU footprint, keep pipeline responsive & efficient)
  // ---------------------------------------------------------------------------
  ioTasks.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.arrivalMs - b.arrivalMs;
  });

  for (let i = 0; i < ioTasks.length; i++) {
    const t = ioTasks[i];
    const prevClusterId = t.prevCoreId != null ? _state.coreToCluster.get(t.prevCoreId) : null;
    const heavyIo = t.ewmaUtil > 480 && t.ioWaitRatio < 0.35;

    let bestCore = null;
    let bestScore = -Infinity;

    for (let j = 0; j < freeCores.length; j++) {
      const c = freeCores[j];
      if (coreAssignments[c.coreId] !== null) continue;
      const prof = _state.clusters.get(c.clusterId);
      const clTasks = clusterAssignedTasks.get(c.clusterId);
      const hasHighFreqTask = clTasks.some(
        (x) => x.isFrameCritical || x.kind === 'ui_frame' || x.kind === 'render_frame' || x.kind === 'interactive_burst'
      );

      // Prefer efficient clusters; avoid waking prime just for lightweight I/O
      let score = (4 - prof.effRank) * 28;
      if (heavyIo && prof.effRank === 0 && numClusters > 1) score -= 20;
      if (c.clusterId === _state.fastestClusterId && numClusters > 1) score -= 45;
      if (hasHighFreqTask && numClusters > 1) score -= 30; // Keep frame/burst cluster isolated

      if (t.prevCoreId === c.coreId) score += 36;
      else if (prevClusterId && prevClusterId === c.clusterId) score += 16;

      if (score > bestScore) {
        bestScore = score;
        bestCore = c;
      }
    }

    if (bestCore) assignTaskToCore(t, bestCore);
  }

  // ---------------------------------------------------------------------------
  // 4. Assign Background Compute Tasks (Thermal-gated & Efficiency-packed)
  // ---------------------------------------------------------------------------
  if (bgTasks.length > 0 && bgPolicy.maxBgCores > 0) {
    // Prioritize already-running bg tasks within a 20ms quantum to avoid thrashing,
    // while maintaining priority & waiting fairness.
    bgTasks.sort((a, b) => {
      const aRun = a.state === 'running' ? 1 : 0;
      const bRun = b.state === 'running' ? 1 : 0;
      const aStart = _state.bgRunStartMs.get(a.id) ?? now;
      const bStart = _state.bgRunStartMs.get(b.id) ?? now;
      const aSticky = aRun && (now - aStart) < 20 ? 1 : 0;
      const bSticky = bRun && (now - bStart) < 20 ? 1 : 0;
      if (aSticky !== bSticky) return bSticky - aSticky;
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (b.runnableMs !== a.runnableMs) return b.runnableMs - a.runnableMs;
      return a.id - b.id;
    });

    let bgAssigned = 0;
    for (let i = 0; i < bgTasks.length && bgAssigned < bgPolicy.maxBgCores; i++) {
      const t = bgTasks[i];
      const prevClusterId = t.prevCoreId != null ? _state.coreToCluster.get(t.prevCoreId) : null;

      let bestCore = null;
      let bestScore = -Infinity;

      for (let j = 0; j < freeCores.length; j++) {
        const c = freeCores[j];
        if (coreAssignments[c.coreId] !== null) continue;
        if (!bgPolicy.allowFastestForBg && numClusters > 1 && c.clusterId === _state.fastestClusterId) {
          continue;
        }
        if (bgPolicy.dutyLowFreqOnly && numClusters > 1 && c.clusterId !== _state.mostEffClusterId) {
          continue;
        }

        const prof = _state.clusters.get(c.clusterId);
        const clTasks = clusterAssignedTasks.get(c.clusterId);
        let hasLatencySensitive = false;
        let hasBgAlready = false;
        for (let k = 0; k < clTasks.length; k++) {
          const x = clTasks[k];
          if (x.isFrameCritical || x.kind === 'ui_frame' || x.kind === 'render_frame' || x.kind === 'interactive_burst') {
            hasLatencySensitive = true;
          } else if (x.kind === 'bg_compute') {
            hasBgAlready = true;
          }
        }

        // Strongly prefer efficient clusters & pack bg tasks onto shared sweet-spot clusters
        let score = (4 - prof.effRank) * 40 - prof.peakPerf * 0.005;
        if (hasBgAlready) score += 16; // Cluster packing reduces number of active clusters
        if (hasLatencySensitive && numClusters > 1) {
          // Avoid forcing bg_compute to run at high DVFS voltage of a frame/burst cluster
          score -= 85;
        }

        // Core & cluster affinity
        if (t.prevCoreId === c.coreId) score += 38;
        else if (prevClusterId && prevClusterId === c.clusterId) score += 18;

        if (score > bestScore) {
          bestScore = score;
          bestCore = c;
        }
      }

      // Skip co-locating bg onto a latency-sensitive cluster when thermal pressure is non-trivial
      if (bestCore && bestScore > -40) {
        if (assignTaskToCore(t, bestCore)) {
          bgAssigned++;
          if (!_state.bgRunStartMs.has(t.id)) {
            _state.bgRunStartMs.set(t.id, now);
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Per-Cluster DVFS Selection (Zero Idle Waste + Sweet-Spot + Anti-Chatter)
  // ---------------------------------------------------------------------------
  for (let i = 0; i < obs.clusters.length; i++) {
    const cl = obs.clusters[i];
    const prof = _state.clusters.get(cl.id);
    const tasksOnCl = clusterAssignedTasks.get(cl.id);
    const maxAllowed = cl.maxAllowedFreqMhz;
    const minFreq = prof.minFreq;
    const maxFreq = prof.maxFreq;
    const span = Math.max(1, maxFreq - minFreq);

    let targetFreq = minFreq;
    let pickMode = 'nearest';
    let clClass = 'idle';

    if (tasksOnCl.length === 0) {
      // Idle cluster: brief 1ms warm hold only for immediate UI -> RenderThread handoff
      if (cl.id === _state.lastUiClusterId && (now - _state.lastUiDoneMs) <= 1) {
        targetFreq = Math.min(cl.currentFreqMhz, maxAllowed);
        pickMode = 'floor';
        clClass = 'frame';
      } else {
        targetFreq = minFreq;
        pickMode = 'floor';
        clClass = 'idle';
      }
    } else {
      let hasFrame = false;
      let hasBurst = false;
      let hasIo = false;
      let minEffSlack = Infinity;
      let maxBurstAge = 0;
      let maxDemand = 0;
      let maxUtil = 0;

      for (let k = 0; k < tasksOnCl.length; k++) {
        const t = tasksOnCl[k];
        if (t.recentWindowDemand > maxDemand) maxDemand = t.recentWindowDemand;
        if (t.ewmaUtil > maxUtil) maxUtil = t.ewmaUtil;

        if (t.isFrameCritical || t.kind === 'ui_frame' || t.kind === 'render_frame') {
          hasFrame = true;
          const es = getFrameEffSlack(t);
          if (es < minEffSlack) minEffSlack = es;
        } else if (t.kind === 'interactive_burst') {
          hasBurst = true;
          const age = now - t.arrivalMs;
          if (age > maxBurstAge) maxBurstAge = age;
        } else if (t.kind === 'io_worker') {
          hasIo = true;
        }
      }

      if (hasFrame) {
        clClass = 'frame';
        pickMode = 'ceil';
        // Steady pacing base adjusted by empirical frame slack
        let ratio = _state.frameFreqRatio;

        // Real-time deadline rescue guard
        if (minEffSlack <= 0.6) {
          ratio = 1.0;
        } else if (minEffSlack <= 1.8) {
          ratio = Math.max(ratio, 0.88);
        } else if (minEffSlack <= 2.8) {
          ratio = Math.max(ratio, 0.76);
        } else if (maxDemand < 260 && maxUtil < 260 && _state.jankPressure < 0.1) {
          // Very light UI frame: allow modest energy saving without risking pacing
          ratio = Math.min(ratio, 0.66);
        }

        // Mild thermal soft cap only when deadline still has comfortable margin
        if (effHeadroom < 0.28 && minEffSlack > 2.2) {
          ratio = Math.min(ratio, 0.80);
        }

        targetFreq = minFreq + span * _clamp(ratio, 0.35, 1.0);
      } else if (hasBurst) {
        clClass = 'burst';
        pickMode = 'ceil';
        // Fast response for p90 burst latency, modulated smoothly by thermal headroom
        let ratio = effHeadroom >= 0.55
          ? 0.82
          : (0.56 + _clamp((effHeadroom - 0.15) / 0.40, 0.0, 1.0) * 0.26);

        if (maxBurstAge >= 6) ratio = Math.min(1.0, ratio + 0.10);
        if (maxBurstAge >= 12) ratio = Math.min(1.0, ratio + 0.10);
        if (maxDemand < 240 && maxUtil < 240 && maxBurstAge < 4) {
          ratio = Math.min(ratio, 0.68);
        }

        targetFreq = minFreq + span * _clamp(ratio, 0.40, 1.0);
      } else if (hasIo) {
        clClass = 'io';
        pickMode = 'nearest';
        const thermalScale = effHeadroom >= 0.55 ? 1.0 : (0.76 + (effHeadroom / 0.55) * 0.24);
        const utilScale = maxUtil < 280 ? 0.85 : 1.02;
        targetFreq = prof.sweetFreq * thermalScale * utilScale;
      } else {
        // Pure bg_compute: anchor to analytical energy sweet-spot and scale down under thermal pressure
        clClass = 'bg';
        pickMode = 'nearest';
        if (bgPolicy.dutyLowFreqOnly) {
          targetFreq = minFreq;
          pickMode = 'floor';
        } else if (effHeadroom >= 0.65) {
          targetFreq = prof.sweetFreq;
        } else if (effHeadroom >= 0.35) {
          const frac = (effHeadroom - 0.35) / 0.30;
          targetFreq = prof.sweetFreq * (0.76 + 0.24 * frac);
        } else {
          targetFreq = Math.max(minFreq, prof.sweetFreq * 0.65);
          pickMode = 'floor';
        }
      }
    }

    let chosenOpp = _pickLegalOpp(prof.opps, targetFreq, maxAllowed, pickMode);

    // Asymmetric DVFS anti-chatter hysteresis:
    // - Never block ramp-up or idle drop (protects S_jank & S_idle_waste)
    // - Never block immediate drop when shifting from frame/burst to pure bg_compute
    // - Hold briefly on active-to-active down-steps within the same class to reduce switch overhead
    const prevClass = _state.clusterLastClass.get(cl.id) || 'idle';
    const lastUp = _state.clusterLastUpMs.get(cl.id) ?? -999;

    if (chosenOpp > cl.currentFreqMhz) {
      _state.clusterLastUpMs.set(cl.id, now);
    } else if (
      clClass !== 'idle' &&
      clClass === prevClass &&
      chosenOpp < cl.currentFreqMhz &&
      cl.currentFreqMhz <= maxAllowed + 1e-6
    ) {
      const holdMs = clClass === 'frame' ? 3 : clClass === 'burst' ? 4 : 8;
      if (now - lastUp < holdMs) {
        chosenOpp = _pickLegalOpp(prof.opps, cl.currentFreqMhz, maxAllowed, 'floor');
      }
    }

    _state.clusterLastClass.set(cl.id, clClass);
    clusterFreqMhz[cl.id] = chosenOpp;
  }

  return { coreAssignments, clusterFreqMhz };
}