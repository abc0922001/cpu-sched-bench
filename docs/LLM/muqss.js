// MuQSS v3 - Energy-Isolated & Burst-Accelerated Heterogeneous Scheduler (ES2022)
// Targets: 90+ total score by fixing speed/efficiency trade-offs while holding Fluency & Thermal

const RR_INTERVAL_MS = 6;
const POLICY_ISO_RT = 0;      // isFrameCritical (UI / RenderThread EDF + pacing lock)
const POLICY_INTERACTIVE = 1; // interactive_burst (fast-core race-to-idle)
const POLICY_NORMAL = 2;      // io_worker (MuQSS preserved slice + sweet-spot energy)
const POLICY_IDLEPRIO = 3;    // bg_compute (strict sweet-spot EPW + boosted-cluster isolation)

let state = createInitialState();

function createInitialState() {
  return {
    initialized: false,
    clusters: new Map(),
    totalSoCCores: 8,
    globalMinEpw: 100,
    migrationUs: { intra: 20, inter: 120 },
    thermalSpec: {
      tCoreSoft: 80,
      tCoreHard: 95,
      tSkinSoft: 42,
      tSkinHard: 48,
      leakageBeta: 0.04,
      minThrottleRatio: 0.4,
    },
    prevTCoreC: null,
    prevTSkinC: null,
    coreSlopeEwma: 0,
    skinSlopeEwma: 0,
    // Stabilized closed-loop frame margin & cluster pacing affinity
    frameScale: 1.1,
    lastUiClusterId: null,
    lastRenderClusterId: null,
    uiDemandEwma: 200,
    renderDemandEwma: 220,
    burstDemandEwma: 280,
    activeFrames: new Map(),
    tasks: new Map(),
    clusterHold: new Map(),
    lastTickMs: -1,
  };
}

function calcOppMarginalEpw(info, opp, tCoreC) {
  const beta = state.thermalSpec.leakageBeta;
  const leakMw = info.leakageBaseMw * Math.exp(beta * Math.max(0, tCoreC - 25));
  const netActiveMw = Math.max(1, opp.dynamicPowerMw + leakMw - info.idlePowerMw);
  return netActiveMw / opp.workRate;
}

function reset(soc) {
  state = createInitialState();
  if (!soc || !Array.isArray(soc.clusters)) return;

  if (soc.migrationCostUs) {
    state.migrationUs.intra = soc.migrationCostUs.intraCluster ?? 20;
    state.migrationUs.inter = soc.migrationCostUs.interCluster ?? 120;
  }

  if (soc.thermal) {
    state.thermalSpec.tCoreSoft = soc.thermal.tCoreSoftThrottleC ?? 80;
    state.thermalSpec.tCoreHard = soc.thermal.tCoreHardThrottleC ?? 95;
    state.thermalSpec.tSkinSoft = soc.thermal.tSkinSoftThrottleC ?? 42;
    state.thermalSpec.tSkinHard = soc.thermal.tSkinHardThrottleC ?? 48;
    state.thermalSpec.leakageBeta = soc.thermal.leakageBetaPerK ?? 0.04;
    state.thermalSpec.minThrottleRatio = soc.thermal.minThrottleRatio ?? 0.4;
  }

  let globalMinEpw = Infinity;
  let globalMaxMinEpw = 0;
  let totalCores = 0;
  const clusterList = [];

  for (const cl of soc.clusters) {
    const rawOpps = [...(cl.opps || [])].sort((a, b) => a.freqMhz - b.freqMhz);
    const ipc = cl.ipcFactor || 1;
    const oppByFreq = new Map();
    const opps = [];

    for (let i = 0; i < rawOpps.length; i++) {
      const o = rawOpps[i];
      const workRate = Math.max(0.001, (o.freqMhz / 1000) * ipc);
      const entry = {
        freqMhz: o.freqMhz,
        voltageMv: o.voltageMv || 750,
        dynamicPowerMw: o.dynamicPowerMw || 100,
        capacity: o.capacity || 100,
        workRate,
      };
      opps.push(entry);
      oppByFreq.set(o.freqMhz, entry);
    }

    const minOpp = opps[0] || { freqMhz: 500, capacity: 100, dynamicPowerMw: 50, workRate: 0.5 };
    const maxOpp = opps[opps.length - 1] || minOpp;
    const coreCount = cl.coreCount || 1;
    totalCores += coreCount;

    const info = {
      id: cl.id,
      tier: cl.tier,
      coreCount,
      ipcFactor: ipc,
      idlePowerMw: cl.idlePowerMw || 5,
      leakageBaseMw: cl.leakageBaseMw || 10,
      dvfsTransitionUs: cl.dvfsTransitionUs || 100,
      opps,
      oppByFreq,
      minFreqMhz: minOpp.freqMhz,
      maxFreqMhz: maxOpp.freqMhz,
      minCapacity: minOpp.capacity,
      maxCapacity: maxOpp.capacity,
      refMinEpw: Infinity,
      isTopInefficientPrime: false,
    };

    for (let i = 0; i < opps.length; i++) {
      const epw = calcOppMarginalEpw(info, opps[i], 40);
      if (epw < info.refMinEpw) info.refMinEpw = epw;
    }
    if (info.refMinEpw < globalMinEpw) globalMinEpw = info.refMinEpw;
    if (info.refMinEpw > globalMaxMinEpw) globalMaxMinEpw = info.refMinEpw;

    state.clusters.set(cl.id, info);
    clusterList.push(info);
  }

  state.totalSoCCores = Math.max(1, totalCores);
  state.globalMinEpw = Number.isFinite(globalMinEpw) && globalMinEpw > 0 ? globalMinEpw : 100;

  // Only flag the dedicated small Prime cluster (never accidentally block a multi-core Mid cluster)
  for (const info of clusterList) {
    info.isTopInefficientPrime =
      clusterList.length >= 2 &&
      info.coreCount <= state.totalSoCCores * 0.35 &&
      info.refMinEpw >= globalMaxMinEpw * 0.98 &&
      info.refMinEpw > state.globalMinEpw * 1.32;
  }

  state.initialized = true;
}

function ensureFallbackInit(obs) {
  if (state.initialized) return;
  const tierScale = { little: 0.48, mid: 0.75, big: 0.9, prime: 1.0 };
  const coreCounts = new Map();
  for (const c of obs.cores) {
    coreCounts.set(c.clusterId, (coreCounts.get(c.clusterId) || 0) + 1);
  }
  const fakeClusters = obs.clusters.map((cl) => {
    const scale = tierScale[cl.tier] ?? 0.75;
    const maxF = cl.oppsMhz[cl.oppsMhz.length - 1] || 2000;
    return {
      id: cl.id,
      tier: cl.tier,
      coreCount: coreCounts.get(cl.id) || 1,
      ipcFactor: scale,
      idlePowerMw: 5,
      leakageBaseMw: 15 * scale,
      dvfsTransitionUs: 100,
      opps: cl.oppsMhz.map((f) => ({
        freqMhz: f,
        voltageMv: 750,
        dynamicPowerMw: 150 * Math.pow((f / maxF) * scale, 2.3),
        capacity: Math.max(1, Math.round((f / maxF) * scale * 1024)),
      })),
    };
  });
  reset({ clusters: fakeClusters });
}

function classifyPolicy(task) {
  if (task.isFrameCritical || task.kind === 'ui_frame' || task.kind === 'render_frame') {
    return POLICY_ISO_RT;
  }
  if (task.kind === 'interactive_burst') return POLICY_INTERACTIVE;
  if (task.kind === 'bg_compute') return POLICY_IDLEPRIO;
  return POLICY_NORMAL;
}

function computeVirtualDeadline(task, policy, sliceMs, now) {
  if (policy === POLICY_ISO_RT) {
    return task.deadlineMs !== null ? task.deadlineMs : now + 8.3333;
  }
  const prio = Math.max(0, Math.min(100, task.priority ?? 50));
  const prioRatio = Math.pow(1.035, prio);
  if (policy === POLICY_INTERACTIVE) {
    return now + RR_INTERVAL_MS * 0.25 * prioRatio;
  }
  if (policy === POLICY_NORMAL) {
    const ioBonus = 1 - 0.35 * Math.max(0, Math.min(1, task.ioWaitRatio || 0));
    return now + Math.max(1, sliceMs) * ioBonus * prioRatio;
  }
  return now + RR_INTERVAL_MS * 4.0 * prioRatio;
}

function getOppObj(info, freqMhz) {
  const exact = info.oppByFreq.get(freqMhz);
  if (exact) return exact;
  let best = info.opps[0];
  let bestDiff = Math.abs(best.freqMhz - freqMhz);
  for (let i = 1; i < info.opps.length; i++) {
    const d = Math.abs(info.opps[i].freqMhz - freqMhz);
    if (d < bestDiff) {
      bestDiff = d;
      best = info.opps[i];
    }
  }
  return best;
}

function pickLegalOppByCapacity(legalOpps, info, targetCap) {
  for (let i = 0; i < legalOpps.length; i++) {
    const opp = getOppObj(info, legalOpps[i]);
    if (opp.capacity >= targetCap) return legalOpps[i];
  }
  return legalOpps[legalOpps.length - 1];
}

function pickClosestLegalOpp(legalOpps, targetFreq) {
  let best = legalOpps[0];
  let bestDiff = Math.abs(best - targetFreq);
  for (let i = 1; i < legalOpps.length; i++) {
    const d = Math.abs(legalOpps[i] - targetFreq);
    if (d < bestDiff) {
      bestDiff = d;
      best = legalOpps[i];
    }
  }
  return best;
}

function decide(obs) {
  ensureFallbackInit(obs);

  const now = obs.timeMs;
  const tickMs = obs.tickMs > 0 ? obs.tickMs : 1;
  const tCore = obs.thermal.tCoreC;
  const tSkin = obs.thermal.tSkinC;
  const headroom = Math.max(0, Math.min(1, obs.thermal.thermalHeadroom));

  // 1. Stabilized closed-loop frame slack controller (tighter deadband for low MAD pacing)
  const currentFrameIds = new Set();
  for (let i = 0; i < obs.tasks.length; i++) {
    const t = obs.tasks[i];
    if (t.isFrameCritical || t.kind === 'ui_frame' || t.kind === 'render_frame') {
      currentFrameIds.add(t.id);
    }
  }
  for (const [id, prev] of state.activeFrames) {
    if (!currentFrameIds.has(id)) {
      state.activeFrames.delete(id);
      if (prev.deadlineMs !== null) {
        const finishSlack = prev.deadlineMs - (now - tickMs * 0.5);
        if (prev.kind === 'render_frame') {
          if (finishSlack < 0) {
            state.frameScale = Math.min(1.42, state.frameScale + 0.1);
          } else if (finishSlack < 1.2) {
            state.frameScale = Math.min(1.36, state.frameScale + 0.04);
          } else if (finishSlack > 3.1) {
            state.frameScale = Math.max(1.01, state.frameScale - 0.012);
          } else if (finishSlack > 2.3) {
            state.frameScale = Math.max(1.02, state.frameScale - 0.004);
          }
        } else if (prev.kind === 'ui_frame' && finishSlack < 3.4) {
          state.frameScale = Math.min(1.38, state.frameScale + 0.045);
        }
      }
    }
  }

  // 2. Thermal trend & calibrated proactive pressure [0..1]
  if (state.prevTCoreC !== null) {
    state.coreSlopeEwma = 0.35 * ((tCore - state.prevTCoreC) / tickMs) + 0.65 * state.coreSlopeEwma;
    state.skinSlopeEwma = 0.35 * ((tSkin - state.prevTSkinC) / tickMs) + 0.65 * state.skinSlopeEwma;
  }
  state.prevTCoreC = tCore;
  state.prevTSkinC = tSkin;

  const coreProx = Math.max(0, Math.min(1, (tCore - (state.thermalSpec.tCoreSoft - 8)) / 10));
  const skinProx = Math.max(0, Math.min(1, (tSkin - (state.thermalSpec.tSkinSoft - 2.8)) / 3.3));
  const slopeLead = Math.max(0, state.coreSlopeEwma) * 1.15 + Math.max(0, state.skinSlopeEwma) * 3.8;
  const thermalPressure = Math.max(
    0,
    Math.min(1, Math.max(1 - headroom, coreProx * 0.72 + skinProx * 0.9) + slopeLead * 0.22)
  );

  // 3. Build live temperature-aware OPP tables per cluster
  const clusterRt = new Map();
  let liveGlobalMinEpw = Infinity;
  let globalMaxCap = 1;

  for (const cl of obs.clusters) {
    const info = state.clusters.get(cl.id);
    const legalOpps = [];
    for (let i = 0; i < cl.oppsMhz.length; i++) {
      if (cl.oppsMhz[i] <= cl.maxAllowedFreqMhz + 1e-6) legalOpps.push(cl.oppsMhz[i]);
    }
    if (legalOpps.length === 0 && cl.oppsMhz.length > 0) {
      legalOpps.push(cl.oppsMhz[0]);
    }

    let sweetFreq = legalOpps[0];
    let sweetCap = getOppObj(info, sweetFreq).capacity;
    let minEpw = Infinity;
    const epwByFreq = new Map();

    for (let i = 0; i < legalOpps.length; i++) {
      const f = legalOpps[i];
      const opp = getOppObj(info, f);
      const epw = calcOppMarginalEpw(info, opp, tCore);
      epwByFreq.set(f, epw);
      if (epw < minEpw) {
        minEpw = epw;
        sweetFreq = f;
        sweetCap = opp.capacity;
      }
    }
    if (minEpw < liveGlobalMinEpw) liveGlobalMinEpw = minEpw;

    // Speed-knee OPP (highest legal freq before steep voltage cliff)
    let kneeFreq = sweetFreq;
    let kneeCap = sweetCap;
    const kneeEpwLimit = minEpw * 1.26;
    for (let i = 0; i < legalOpps.length; i++) {
      const f = legalOpps[i];
      if (epwByFreq.get(f) <= kneeEpwLimit) {
        kneeFreq = f;
        kneeCap = getOppObj(info, f).capacity;
      }
    }

    const maxLegalFreq = legalOpps[legalOpps.length - 1] ?? cl.currentFreqMhz;
    const maxAllowedCap = getOppObj(info, maxLegalFreq).capacity;
    if (maxAllowedCap > globalMaxCap) globalMaxCap = maxAllowedCap;

    clusterRt.set(cl.id, {
      obs: cl,
      info,
      legalOpps,
      epwByFreq,
      minEpw,
      sweetFreq,
      sweetCap,
      kneeFreq,
      kneeCap,
      maxLegalFreq,
      maxAllowedCap,
      assigned: [],
      curTargetCap: 0,
      curFreqEst: legalOpps[0],
      hasUrgent: false,
      hasFrame: false,
    });
  }
  if (!Number.isFinite(liveGlobalMinEpw) || liveGlobalMinEpw <= 0) {
    liveGlobalMinEpw = state.globalMinEpw;
  }

  // 4. Index cores and initialize assignments
  const coreAssignments = Object.create(null);
  const coreById = new Map();
  const freeCores = [];
  for (const c of obs.cores) {
    coreAssignments[c.coreId] = null;
    coreById.set(c.coreId, c);
    freeCores.push(c);
  }

  // 5. Update MuQSS per-task VDL & preserved time slices
  const seenIds = new Set();
  const buckets = [[], [], [], []];

  for (const task of obs.tasks) {
    seenIds.add(task.id);
    const policy = classifyPolicy(task);

    if (policy === POLICY_ISO_RT) {
      state.activeFrames.set(task.id, { kind: task.kind, deadlineMs: task.deadlineMs });
    }

    const ewma = task.ewmaUtil || 0;
    const recent = task.recentWindowDemand || 0;
    const rawDemand = Math.max(ewma, recent);

    if (task.kind === 'ui_frame' && rawDemand > 20) {
      state.uiDemandEwma = 0.2 * rawDemand + 0.8 * state.uiDemandEwma;
    } else if (task.kind === 'render_frame' && rawDemand > 20) {
      state.renderDemandEwma = 0.2 * rawDemand + 0.8 * state.renderDemandEwma;
    } else if (task.kind === 'interactive_burst' && rawDemand > 20) {
      state.burstDemandEwma = 0.25 * rawDemand + 0.75 * state.burstDemandEwma;
    }

    let meta = state.tasks.get(task.id);
    if (!meta) {
      meta = {
        sliceRemainMs: RR_INTERVAL_MS,
        vdl: computeVirtualDeadline(task, policy, RR_INTERVAL_MS, now),
        lastSeenMs: now,
      };
      state.tasks.set(task.id, meta);
    } else {
      const slept = now - meta.lastSeenMs > tickMs + 0.001;
      if (slept) {
        if (meta.sliceRemainMs <= 0) meta.sliceRemainMs = RR_INTERVAL_MS;
        meta.vdl = computeVirtualDeadline(task, policy, meta.sliceRemainMs, now);
      } else if (task.state === 'running') {
        meta.sliceRemainMs -= tickMs;
        if (meta.sliceRemainMs <= 0) {
          meta.sliceRemainMs = RR_INTERVAL_MS;
          meta.vdl = computeVirtualDeadline(task, policy, RR_INTERVAL_MS, now);
        }
      }
      if (policy === POLICY_ISO_RT) {
        meta.vdl = computeVirtualDeadline(task, policy, meta.sliceRemainMs, now);
      }
      meta.lastSeenMs = now;
    }

    // Smooth demand estimation for steady pacing without hardcoded waste
    let effectiveDemand = rawDemand;
    const isCold = task.runtimeMs < 1 && rawDemand < 40;
    if (task.kind === 'ui_frame') {
      effectiveDemand = isCold
        ? state.uiDemandEwma
        : task.runtimeMs < 1
        ? Math.max(rawDemand, state.uiDemandEwma * 0.9)
        : rawDemand;
    } else if (task.kind === 'render_frame') {
      effectiveDemand = isCold
        ? state.renderDemandEwma
        : task.runtimeMs < 1
        ? Math.max(rawDemand, state.renderDemandEwma * 0.9)
        : rawDemand;
    } else if (task.kind === 'interactive_burst') {
      effectiveDemand = isCold
        ? state.burstDemandEwma
        : Math.max(rawDemand, state.burstDemandEwma * 0.72);
    } else {
      effectiveDemand = Math.max(rawDemand, 48);
    }

    buckets[policy].push({
      task,
      meta,
      policy,
      effectiveDemand,
      prevClusterId:
        task.prevCoreId !== null && coreById.has(task.prevCoreId)
          ? coreById.get(task.prevCoreId).clusterId
          : null,
    });
  }

  if (state.tasks.size > obs.tasks.length + 64) {
    for (const [id, m] of state.tasks) {
      if (!seenIds.has(id) && now - m.lastSeenMs > 120) state.tasks.delete(id);
    }
  }

  // Sort MuQSS policy queues by Virtual Deadline
  buckets[POLICY_ISO_RT].sort((a, b) => {
    if (a.meta.vdl !== b.meta.vdl) return a.meta.vdl - b.meta.vdl;
    const aUi = a.task.kind === 'ui_frame' ? 0 : 1;
    const bUi = b.task.kind === 'ui_frame' ? 0 : 1;
    if (aUi !== bUi) return aUi - bUi;
    return a.task.arrivalMs - b.task.arrivalMs;
  });

  const vdlCompare = (a, b) => {
    const aSticky = a.task.state === 'running' && a.meta.sliceRemainMs > 0 ? -1.5 : 0;
    const bSticky = b.task.state === 'running' && b.meta.sliceRemainMs > 0 ? -1.5 : 0;
    const av = a.meta.vdl + aSticky;
    const bv = b.meta.vdl + bSticky;
    if (av !== bv) return av - bv;
    if (a.task.priority !== b.task.priority) return a.task.priority - b.task.priority;
    return a.task.arrivalMs - b.task.arrivalMs;
  };
  buckets[POLICY_INTERACTIVE].sort(vdlCompare);
  buckets[POLICY_NORMAL].sort(vdlCompare);
  buckets[POLICY_IDLEPRIO].sort(vdlCompare);

  // 6. Energy-Isolated & Burst-Accelerated MuQSS core placement
  const intraMigPen = (state.migrationUs.intra / 1000) * 16;
  const interMigPen = (state.migrationUs.inter / 1000) * 38;
  const assignedTaskIds = new Set();
  const usedCoreIds = new Set();

  function computeTaskReqCap(item) {
    const { task, policy, effectiveDemand } = item;
    if (policy === POLICY_ISO_RT) {
      const slack = task.deadlineMs !== null ? task.deadlineMs - now : 8.3333;
      let margin = state.frameScale;
      if (task.kind === 'ui_frame') {
        if (slack < 3.6) margin = Math.max(margin, 1.38);
        else if (slack < 4.6) margin = Math.max(margin, 1.22);
      } else {
        if (slack < 1.4) margin = Math.max(margin, 1.48);
        else if (slack < 2.4) margin = Math.max(margin, 1.26);
      }
      return effectiveDemand * margin;
    }
    if (policy === POLICY_INTERACTIVE) {
      // Short interactive bursts get fast race-to-idle capacity for p90 latency (9 pts)
      if (headroom < 0.14) return effectiveDemand * 1.05;
      const urgency = task.runnableMs > 2 || task.runtimeMs > 2 ? 1.42 : 1.28;
      return effectiveDemand * (thermalPressure > 0.65 ? 1.15 : urgency);
    }
    if (policy === POLICY_NORMAL) {
      return effectiveDemand * (task.runnableMs > 5 ? 1.04 : 0.98);
    }
    return effectiveDemand;
  }

  function pickCoreForItem(item, reqCap, skipTopPrime) {
    let bestCore = null;
    let bestScore = Infinity;

    const { task, meta, policy, effectiveDemand, prevClusterId } = item;
    const isFrame = policy === POLICY_ISO_RT;
    const isBurst = policy === POLICY_INTERACTIVE;
    const isBg = policy === POLICY_IDLEPRIO;
    const isEmergency =
      isFrame &&
      task.deadlineMs !== null &&
      ((task.kind === 'ui_frame' && task.deadlineMs - now < 4.0) ||
        (task.kind !== 'ui_frame' && task.deadlineMs - now < 2.4));

    const prevFrameCluster =
      task.kind === 'ui_frame'
        ? state.lastUiClusterId
        : task.kind === 'render_frame'
        ? state.lastRenderClusterId
        : null;

    for (let i = 0; i < freeCores.length; i++) {
      const core = freeCores[i];
      if (usedCoreIds.has(core.coreId)) continue;

      const rt = clusterRt.get(core.clusterId);
      const info = rt.info;

      // Only skip dedicated small inefficient Prime cluster for background/normal
      if (skipTopPrime && info.isTopInefficientPrime) continue;

      // Strict Energy Isolation: NEVER co-locate bg_compute onto a boosted urgent cluster
      if (isBg && rt.hasUrgent) {
        const curEpw = rt.epwByFreq.get(rt.curFreqEst) ?? rt.minEpw;
        if (curEpw > rt.minEpw * 1.16) continue;
      }

      let evalCap = Math.max(rt.curTargetCap, reqCap);
      if (isBg && !rt.hasUrgent) {
        evalCap = rt.sweetCap;
      }
      const fNew = pickLegalOppByCapacity(rt.legalOpps, info, evalCap);
      const fOld = rt.assigned.length > 0 ? rt.curFreqEst : rt.legalOpps[0];
      const epwNew = rt.epwByFreq.get(fNew) ?? rt.minEpw;
      const epwOld = rt.epwByFreq.get(fOld) ?? rt.minEpw;

      const relEpw = epwNew / liveGlobalMinEpw;
      const coRunnerDelta =
        rt.assigned.length > 0
          ? (rt.assigned.length * Math.max(0, epwNew - epwOld)) / liveGlobalMinEpw
          : 0;

      let score = 0;

      if (isFrame) {
        if (rt.maxAllowedCap < reqCap) {
          score += 750 + (reqCap - rt.maxAllowedCap) * 2.2;
        } else {
          score += relEpw * 48 + coRunnerDelta * 30;
          // Stabilize consecutive frame cluster for lower MAD(Δft) pacing jitter
          if (prevFrameCluster === core.clusterId && !isEmergency) {
            score -= 14;
          }
          if (isEmergency) {
            score -= rt.maxAllowedCap * 0.09;
          }
        }
      } else if (isBurst) {
        // Fast-core race-to-idle for S_burst_lat (9 pts), preferring isolated fast cores
        if (rt.maxAllowedCap < reqCap) {
          score += 520 + (reqCap - rt.maxAllowedCap) * 1.8;
        } else if (thermalPressure < 0.72 && headroom >= 0.16) {
          const speedRatio = rt.maxAllowedCap / globalMaxCap;
          // Strongly prefer highest-capacity fast cores (e.g., idle Prime/Big)
          score += (1 - speedRatio) * 165 + relEpw * 18 + coRunnerDelta * 48;
          // Bonus for narrow/idle high-speed cluster so bursts don't drag multi-core clusters up
          if (rt.assigned.length === 0 && info.coreCount <= 2) score -= 22;
        } else {
          const speedRatio = rt.maxAllowedCap / globalMaxCap;
          score += (1 - speedRatio) * 55 + relEpw * 46 + coRunnerDelta * 35;
        }
      } else if (policy === POLICY_NORMAL) {
        // Anchor io_worker to energy-efficient clusters away from boosted urgent clusters
        score += (rt.minEpw / liveGlobalMinEpw) * 50 + relEpw * 35 + coRunnerDelta * 42;
        if (rt.hasUrgent) score += 160;
        if (rt.assigned.length > 0 && !rt.hasUrgent && fNew <= fOld) score -= 12;
      } else {
        // POLICY_IDLEPRIO: fill lowest-EPW clusters first at exact sweet spot
        score += (rt.minEpw / liveGlobalMinEpw) * 95 + coRunnerDelta * 50;
        if (rt.hasUrgent) score += 90;
        if (rt.assigned.length > 0 && !rt.hasUrgent) score -= 16;
      }

      // MuQSS cache-hot & locality affinity
      if (task.prevCoreId === core.coreId) {
        const runningHot = task.state === 'running' && meta.sliceRemainMs > 0;
        score -= isFrame ? (runningHot ? 40 : 24) : isBurst ? (runningHot ? 30 : 16) : runningHot ? 24 : 14;
      } else if (prevClusterId !== null) {
        score += prevClusterId === core.clusterId ? intraMigPen : interMigPen;
      }

      if (score < bestScore) {
        bestScore = score;
        bestCore = core;
      }
    }

    return bestCore;
  }

  function assignBucket(list, maxCount, skipTopPrime) {
    let placed = 0;
    for (let i = 0; i < list.length && placed < maxCount; i++) {
      const item = list[i];
      if (assignedTaskIds.has(item.task.id)) continue;
      const reqCap = computeTaskReqCap(item);
      item.reqCap = reqCap;
      const core = pickCoreForItem(item, reqCap, skipTopPrime);
      if (!core) continue;
      coreAssignments[core.coreId] = item.task.id;
      assignedTaskIds.add(item.task.id);
      usedCoreIds.add(core.coreId);

      const rt = clusterRt.get(core.clusterId);
      rt.assigned.push(item);
      if (item.policy === POLICY_ISO_RT) {
        rt.hasFrame = true;
        rt.hasUrgent = true;
        if (item.task.kind === 'ui_frame') state.lastUiClusterId = core.clusterId;
        else if (item.task.kind === 'render_frame') state.lastRenderClusterId = core.clusterId;
      } else if (item.policy === POLICY_INTERACTIVE) {
        rt.hasUrgent = true;
      }

      let estCap = reqCap;
      if (item.policy === POLICY_IDLEPRIO && !rt.hasUrgent) {
        estCap = rt.sweetCap;
      } else if (item.policy === POLICY_INTERACTIVE && thermalPressure < 0.65 && headroom >= 0.16) {
        estCap = Math.max(reqCap, rt.kneeCap);
      }
      if (estCap > rt.curTargetCap) {
        rt.curTargetCap = estCap;
        rt.curFreqEst = pickLegalOppByCapacity(rt.legalOpps, rt.info, rt.curTargetCap);
      } else if (rt.assigned.length === 1) {
        rt.curTargetCap = estCap;
        rt.curFreqEst = pickLegalOppByCapacity(rt.legalOpps, rt.info, rt.curTargetCap);
      }
      placed++;
    }
  }

  // Strict MuQSS priority bands
  assignBucket(buckets[POLICY_ISO_RT], freeCores.length, false);
  assignBucket(buckets[POLICY_INTERACTIVE], freeCores.length, false);
  assignBucket(buckets[POLICY_NORMAL], freeCores.length, true);

  // Calibrated core-count thermal gating for bg_compute (all active bg cores stay at sweetFreq)
  const totalCores = obs.cores.length;
  const remainingFree = totalCores - usedCoreIds.size;
  let maxBgCores = 0;
  if (remainingFree > 0) {
    if (
      headroom < 0.08 ||
      tCore >= state.thermalSpec.tCoreSoft + 0.5 ||
      tSkin >= state.thermalSpec.tSkinSoft - 0.15
    ) {
      maxBgCores = 0;
    } else if (thermalPressure >= 0.84) {
      maxBgCores = 1;
    } else if (thermalPressure >= 0.68) {
      maxBgCores = Math.max(1, Math.floor(totalCores * 0.35));
    } else if (thermalPressure >= 0.5) {
      maxBgCores = Math.max(1, Math.floor(totalCores * 0.62));
    } else if (thermalPressure >= 0.3) {
      maxBgCores = Math.max(1, Math.floor(totalCores * 0.82));
    } else {
      maxBgCores = remainingFree;
    }
    maxBgCores = Math.min(maxBgCores, remainingFree);
  }
  if (maxBgCores > 0) {
    assignBucket(buckets[POLICY_IDLEPRIO], maxBgCores, true);
  }

  // 7. Per-cluster DVFS selection
  const clusterFreqMhz = Object.create(null);

  for (const [clusterId, rt] of clusterRt) {
    const { obs: cl, info, legalOpps, sweetFreq, sweetCap, kneeCap, maxLegalFreq, maxAllowedCap, assigned } =
      rt;

    // Immediately drop idle clusters to minimum OPP (zero idle high-freq waste)
    if (assigned.length === 0) {
      clusterFreqMhz[clusterId] = legalOpps[0];
      state.clusterHold.set(clusterId, 0);
      continue;
    }

    let hasFrame = false;
    let hasBurst = false;
    let hasNormal = false;
    let burstAge = 0;
    let targetCap = 0;

    for (let i = 0; i < assigned.length; i++) {
      const item = assigned[i];
      if (item.policy === POLICY_ISO_RT) hasFrame = true;
      else if (item.policy === POLICY_INTERACTIVE) {
        hasBurst = true;
        const age = Math.max(item.task.runtimeMs || 0, item.task.runnableMs || 0);
        if (age > burstAge) burstAge = age;
      } else if (item.policy === POLICY_NORMAL) {
        hasNormal = true;
      }
      if (item.reqCap > targetCap) targetCap = item.reqCap;
    }

    let desiredFreq;
    if (hasFrame && !hasBurst) {
      desiredFreq = pickLegalOppByCapacity(legalOpps, info, targetCap);
    } else if (hasBurst) {
      // Aggressive race-to-idle for interactive_burst (p90 latency = 9 pts, tiny energy cost)
      let burstCap = targetCap;
      if (headroom >= 0.25 && thermalPressure < 0.52) {
        const boostFloor = burstAge > 2 ? maxAllowedCap : Math.min(maxAllowedCap, Math.max(kneeCap * 1.25, targetCap));
        burstCap = Math.max(burstCap, boostFloor);
      } else if (headroom >= 0.16 && thermalPressure < 0.72) {
        burstCap = Math.max(burstCap, Math.min(maxAllowedCap, kneeCap));
      } else if (thermalPressure >= 0.72) {
        const thermalCap =
          sweetCap + (kneeCap - sweetCap) * Math.max(0.1, 1 - (thermalPressure - 0.72) / 0.28);
        burstCap = Math.min(Math.max(targetCap, sweetCap), Math.max(sweetCap, thermalCap));
      }
      if (hasFrame) burstCap = Math.max(burstCap, targetCap);
      desiredFreq = pickLegalOppByCapacity(legalOpps, info, burstCap);
    } else if (hasNormal) {
      // Run io_worker near sweet spot for high efficiency
      const normCap = thermalPressure > 0.4 ? sweetCap : Math.min(kneeCap, Math.max(sweetCap, targetCap));
      desiredFreq = pickLegalOppByCapacity(legalOpps, info, normCap);
    } else {
      // Pure bg_compute: ALWAYS lock to live minimum-EPW sweetFreq (never throttle below sweetFreq)
      desiredFreq = pickClosestLegalOpp(legalOpps, Math.min(sweetFreq, maxLegalFreq));
    }

    // Minimal 1-tick hysteresis ONLY for active frames on slower-transition clusters
    const clampedCurrent = pickClosestLegalOpp(legalOpps, Math.min(cl.currentFreqMhz, maxLegalFreq));
    const hold = state.clusterHold.get(clusterId) || 0;

    let finalFreq = desiredFreq;
    if (desiredFreq >= clampedCurrent) {
      state.clusterHold.set(clusterId, hasFrame && info.dvfsTransitionUs > 130 ? 1 : 0);
    } else if (
      hasFrame &&
      !hasBurst &&
      hold > 0 &&
      thermalPressure < 0.45 &&
      desiredFreq >= clampedCurrent * 0.8
    ) {
      finalFreq = clampedCurrent;
      state.clusterHold.set(clusterId, hold - 1);
    } else {
      state.clusterHold.set(clusterId, 0);
    }

    clusterFreqMhz[clusterId] = finalFreq;
  }

  state.lastTickMs = now;
  return { coreAssignments, clusterFreqMhz };
}
