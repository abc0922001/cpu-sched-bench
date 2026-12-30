// MuQSS-Style Heterogeneous Mobile CPU Scheduler (ES2022)
// Adapted for cpu-sched-bench (blind mode, cross-SoC)

const RR_INTERVAL_MS = 6;
const POLICY_ISO_RT = 0;      // isFrameCritical (UI / RenderThread EDF)
const POLICY_INTERACTIVE = 1; // interactive_burst (tight VDL)
const POLICY_NORMAL = 2;      // io_worker (MuQSS preserved slice + I/O bonus)
const POLICY_IDLEPRIO = 3;    // bg_compute (SCHED_IDLEPRIO + thermal gating)

let state = createInitialState();

function createInitialState() {
  return {
    initialized: false,
    clusters: new Map(),      // clusterId -> topology & energy-efficiency model
    efficiencyOrder: [],      // clusterIds sorted from most efficient to least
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
    uiDemandEwma: 320,
    renderDemandEwma: 360,
    burstDemandEwma: 420,
    tasks: new Map(),         // taskId -> MuQSS VDL & time-slice state
    clusterHold: new Map(),   // clusterId -> DVFS down-step hysteresis ticks
    lastTickMs: -1,
  };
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

  const leakRefTempDelta = 45 - 25;
  const leakScale = Math.exp(state.thermalSpec.leakageBeta * leakRefTempDelta);

  const clusterEntries = [];
  for (const cl of soc.clusters) {
    const opps = [...(cl.opps || [])].sort((a, b) => a.freqMhz - b.freqMhz);
    const oppByFreq = new Map();
    const ipc = cl.ipcFactor || 1;
    const leakRefMw = (cl.leakageBaseMw || 10) * leakScale;
    const idleMw = cl.idlePowerMw || 5;

    let sweetIdx = 0;
    let bestEpw = Infinity;

    for (let i = 0; i < opps.length; i++) {
      const o = opps[i];
      const workRate = Math.max(0.001, (o.freqMhz / 1000) * ipc);
      const activeMw = Math.max(1, (o.dynamicPowerMw || 100) + leakRefMw - idleMw * 0.5);
      const epw = activeMw / workRate;
      const entry = {
        freqMhz: o.freqMhz,
        capacity: o.capacity || 100,
        dynamicPowerMw: o.dynamicPowerMw || 100,
        workRate,
        epw,
      };
      oppByFreq.set(o.freqMhz, entry);
      if (epw < bestEpw) {
        bestEpw = epw;
        sweetIdx = i;
      }
    }

    const minOpp = opps[0] || { freqMhz: 500, capacity: 100 };
    const maxOpp = opps[opps.length - 1] || minOpp;
    const sweetOpp = opps[sweetIdx] || minOpp;

    const info = {
      id: cl.id,
      tier: cl.tier,
      ipcFactor: ipc,
      dvfsTransitionUs: cl.dvfsTransitionUs || 100,
      opps,
      oppByFreq,
      minFreqMhz: minOpp.freqMhz,
      maxFreqMhz: maxOpp.freqMhz,
      minCapacity: minOpp.capacity || 100,
      maxCapacity: maxOpp.capacity || 1024,
      sweetFreqMhz: sweetOpp.freqMhz,
      sweetCapacity: sweetOpp.capacity || 300,
      minEpw: bestEpw,
      efficiencyRank: 0,
      isHighestPerf: false,
    };
    state.clusters.set(cl.id, info);
    clusterEntries.push(info);
  }

  // Rank clusters dynamically by energy-per-work (0 = most efficient)
  clusterEntries.sort((a, b) => a.minEpw - b.minEpw || a.maxCapacity - b.maxCapacity);
  let maxCapGlobal = 0;
  for (let i = 0; i < clusterEntries.length; i++) {
    clusterEntries[i].efficiencyRank = i;
    if (clusterEntries[i].maxCapacity > maxCapGlobal) {
      maxCapGlobal = clusterEntries[i].maxCapacity;
    }
  }
  for (const info of clusterEntries) {
    info.isHighestPerf =
      clusterEntries.length > 1 && info.maxCapacity >= maxCapGlobal * 0.92 && info.efficiencyRank > 0;
  }
  state.efficiencyOrder = clusterEntries.map((c) => c.id);
  state.initialized = true;
}

function ensureFallbackInit(obs) {
  if (state.initialized) return;
  const tierScale = { little: 0.45, mid: 0.72, big: 0.9, prime: 1.0 };
  const fakeClusters = obs.clusters.map((cl) => {
    const scale = tierScale[cl.tier] ?? 0.75;
    const maxF = cl.oppsMhz[cl.oppsMhz.length - 1] || 2000;
    return {
      id: cl.id,
      tier: cl.tier,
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
  // MuQSS-style exponential priority ratio
  const prioRatio = Math.pow(1.035, prio);
  if (policy === POLICY_INTERACTIVE) {
    return now + RR_INTERVAL_MS * 0.3 * prioRatio;
  }
  if (policy === POLICY_NORMAL) {
    // Preserve remaining slice & reward high ioWaitRatio for snappy I/O wakeups
    const ioBonus = 1 - 0.35 * Math.max(0, Math.min(1, task.ioWaitRatio || 0));
    return now + Math.max(1, sliceMs) * ioBonus * prioRatio;
  }
  // POLICY_IDLEPRIO (bg_compute)
  return now + RR_INTERVAL_MS * 4.0 * prioRatio;
}

function pickLegalOppByCapacity(legalOpps, clusterInfo, targetCap) {
  for (let i = 0; i < legalOpps.length; i++) {
    const f = legalOpps[i];
    const opp = clusterInfo.oppByFreq.get(f);
    const cap = opp ? opp.capacity : (f / clusterInfo.maxFreqMhz) * clusterInfo.maxCapacity;
    if (cap >= targetCap) return f;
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

  // 1. Update thermal trend & proactive thermal pressure [0..1]
  const tCore = obs.thermal.tCoreC;
  const tSkin = obs.thermal.tSkinC;
  const headroom = Math.max(0, Math.min(1, obs.thermal.thermalHeadroom));
  if (state.prevTCoreC !== null) {
    state.coreSlopeEwma = 0.35 * ((tCore - state.prevTCoreC) / tickMs) + 0.65 * state.coreSlopeEwma;
    state.skinSlopeEwma = 0.35 * ((tSkin - state.prevTSkinC) / tickMs) + 0.65 * state.skinSlopeEwma;
  }
  state.prevTCoreC = tCore;
  state.prevTSkinC = tSkin;

  const coreProx = Math.max(0, (tCore - (state.thermalSpec.tCoreSoft - 14)) / 16);
  const skinProx = Math.max(0, (tSkin - (state.thermalSpec.tSkinSoft - 5)) / 6);
  const slopeLead = Math.max(0, state.coreSlopeEwma) * 1.4 + Math.max(0, state.skinSlopeEwma) * 4.5;
  const thermalPressure = Math.max(
    0,
    Math.min(1, Math.max(1 - headroom, coreProx * 0.7 + skinProx * 0.85) + slopeLead * 0.25)
  );

  // 2. Build legal OPP & max-allowed capacity table per cluster
  const clusterRt = new Map();
  for (const cl of obs.clusters) {
    const info = state.clusters.get(cl.id);
    const legalOpps = [];
    for (let i = 0; i < cl.oppsMhz.length; i++) {
      if (cl.oppsMhz[i] <= cl.maxAllowedFreqMhz) legalOpps.push(cl.oppsMhz[i]);
    }
    if (legalOpps.length === 0 && cl.oppsMhz.length > 0) {
      legalOpps.push(cl.oppsMhz[0]);
    }
    const maxLegalFreq = legalOpps[legalOpps.length - 1] ?? cl.currentFreqMhz;
    const maxOpp = info?.oppByFreq.get(maxLegalFreq);
    const maxAllowedCap = maxOpp
      ? maxOpp.capacity
      : info
      ? (maxLegalFreq / info.maxFreqMhz) * info.maxCapacity
      : 512;
    clusterRt.set(cl.id, {
      obs: cl,
      info,
      legalOpps,
      maxLegalFreq,
      maxAllowedCap,
      assigned: [],
    });
  }

  // 3. Index cores and initialize output assignments
  const coreAssignments = Object.create(null);
  const coreById = new Map();
  const freeCores = [];
  for (const c of obs.cores) {
    coreAssignments[c.coreId] = null;
    coreById.set(c.coreId, c);
    freeCores.push(c);
  }

  // 4. Update MuQSS per-task VDL & time-slice metadata
  const seenIds = new Set();
  const buckets = [[], [], [], []]; // Indexed by POLICY_*

  for (const task of obs.tasks) {
    seenIds.add(task.id);
    const policy = classifyPolicy(task);
    const rawDemand = Math.max(task.ewmaUtil || 0, task.recentWindowDemand || 0);

    // Track rolling demand floor for cold-start protection
    if (task.kind === 'ui_frame' && rawDemand > 40) {
      state.uiDemandEwma = 0.25 * rawDemand + 0.75 * state.uiDemandEwma;
    } else if (task.kind === 'render_frame' && rawDemand > 40) {
      state.renderDemandEwma = 0.25 * rawDemand + 0.75 * state.renderDemandEwma;
    } else if (task.kind === 'interactive_burst' && rawDemand > 40) {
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
        // MuQSS wakeup: retain unused time slice for interactivity, replenish if exhausted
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

    let effectiveDemand = rawDemand;
    if (task.kind === 'ui_frame') {
      effectiveDemand = Math.max(rawDemand, state.uiDemandEwma * 0.9, 260);
    } else if (task.kind === 'render_frame') {
      effectiveDemand = Math.max(rawDemand, state.renderDemandEwma * 0.9, 280);
    } else if (task.kind === 'interactive_burst') {
      effectiveDemand = Math.max(rawDemand, state.burstDemandEwma * 0.85, 360);
    } else {
      effectiveDemand = Math.max(rawDemand, 64);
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

  // Prune stale task entries periodically
  if (state.tasks.size > obs.tasks.length + 64) {
    for (const [id, m] of state.tasks) {
      if (!seenIds.has(id) && now - m.lastSeenMs > 120) state.tasks.delete(id);
    }
  }

  // Sort each MuQSS policy queue by Virtual Deadline (sticky tie-break for running slices)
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

  // 5. Locality-penalized core selection (MuQSS per-CPU cache affinity + energy fit)
  const intraMigPen = (state.migrationUs.intra / 1000) * 18;
  const interMigPen = (state.migrationUs.inter / 1000) * 45;
  const assignedTaskIds = new Set();
  const usedCoreIds = new Set();

  function pickCoreForItem(item, avoidPrime, avoidFrameClusters) {
    let bestCore = null;
    let bestScore = Infinity;

    const { task, meta, policy, effectiveDemand, prevClusterId } = item;
    const isUrgent = policy === POLICY_ISO_RT || policy === POLICY_INTERACTIVE;
    const slack =
      policy === POLICY_ISO_RT && task.deadlineMs !== null ? task.deadlineMs - now : 8.3333;
    const reqCap =
      policy === POLICY_ISO_RT
        ? effectiveDemand * (slack < 3.5 ? 1.32 : 1.15)
        : policy === POLICY_INTERACTIVE
        ? effectiveDemand * 1.15
        : effectiveDemand;

    for (let i = 0; i < freeCores.length; i++) {
      const core = freeCores[i];
      if (usedCoreIds.has(core.coreId)) continue;

      const rt = clusterRt.get(core.clusterId);
      const info = rt.info;
      let score = 0;

      // Capability & energy-efficiency fit
      if (isUrgent) {
        if (rt.maxAllowedCap < reqCap) {
          // Heavily penalize under-provisioned clusters for frame / burst tasks
          score += 500 + (reqCap - rt.maxAllowedCap) * 1.8;
        } else {
          // Among capable clusters, prefer lower energy-per-work and moderate headroom
          score += info.efficiencyRank * 22;
          if (policy === POLICY_ISO_RT && slack < 3.0) {
            score -= rt.maxAllowedCap * 0.08; // Emergency deadline rescue
          }
        }
      } else {
        // Normal & IDLEPRIO prefer energy-efficient clusters
        score += info.efficiencyRank * 55;
        if (avoidPrime && info.isHighestPerf) score += 260;
        if (rt.maxAllowedCap < effectiveDemand * 0.85) {
          score += (effectiveDemand - rt.maxAllowedCap) * 0.25;
        }
      }

      // Avoid co-locating background work on clusters running frame/burst tasks
      if (avoidFrameClusters) {
        for (let k = 0; k < rt.assigned.length; k++) {
          if (rt.assigned[k].policy <= POLICY_INTERACTIVE) {
            score += 180;
            break;
          }
        }
      }

      // MuQSS cache-hot & locality penalty
      if (task.prevCoreId === core.coreId) {
        const runningBonus = task.state === 'running' && meta.sliceRemainMs > 0 ? 48 : 28;
        score -= runningBonus;
      } else if (prevClusterId !== null) {
        score += prevClusterId === core.clusterId ? intraMigPen : interMigPen;
      }

      // Slight preference to pack onto an already-active cluster of equal rank for bg/normal
      if (!isUrgent && rt.assigned.length > 0 && !avoidFrameClusters) {
        score -= 8;
      }

      if (score < bestScore) {
        bestScore = score;
        bestCore = core;
      }
    }
    return bestCore;
  }

  function assignBucket(list, maxCount, avoidPrime, avoidFrameClusters) {
    let placed = 0;
    for (let i = 0; i < list.length && placed < maxCount; i++) {
      const item = list[i];
      if (assignedTaskIds.has(item.task.id)) continue;
      const core = pickCoreForItem(item, avoidPrime, avoidFrameClusters);
      if (!core) break;
      coreAssignments[core.coreId] = item.task.id;
      assignedTaskIds.add(item.task.id);
      usedCoreIds.add(core.coreId);
      clusterRt.get(core.clusterId).assigned.push(item);
      placed++;
    }
  }

  // Assign strict priority bands: ISO/RT -> Interactive -> IO/Normal -> Thermally-Gated BG
  assignBucket(buckets[POLICY_ISO_RT], freeCores.length, false, false);
  assignBucket(buckets[POLICY_INTERACTIVE], freeCores.length, false, false);
  assignBucket(buckets[POLICY_NORMAL], freeCores.length, thermalPressure > 0.35, true);

  // Dynamic background concurrency limit based on thermal headroom & slope
  const totalCores = obs.cores.length;
  const remainingFree = totalCores - usedCoreIds.size;
  let maxBgCores = 0;
  if (remainingFree > 0) {
    if (headroom < 0.12 || thermalPressure >= 0.85) {
      maxBgCores = 0;
    } else if (thermalPressure >= 0.65) {
      maxBgCores = 1;
    } else if (thermalPressure >= 0.45) {
      maxBgCores = Math.max(1, Math.floor(totalCores * 0.35));
    } else if (thermalPressure >= 0.25) {
      maxBgCores = Math.max(1, Math.floor(totalCores * 0.55));
    } else {
      maxBgCores = Math.max(1, Math.ceil(totalCores * 0.75));
    }
    maxBgCores = Math.min(maxBgCores, remainingFree);
  }
  if (maxBgCores > 0) {
    assignBucket(buckets[POLICY_IDLEPRIO], maxBgCores, true, true);
  }

  // 6. Per-cluster DVFS selection (zero idle waste + pacing + thermal convergence)
  const clusterFreqMhz = Object.create(null);

  for (const [clusterId, rt] of clusterRt) {
    const { obs: cl, info, legalOpps, maxLegalFreq, maxAllowedCap, assigned } = rt;

    // Immediately drop idle clusters to minimum OPP to eliminate idle high-freq waste
    if (assigned.length === 0) {
      clusterFreqMhz[clusterId] = legalOpps[0];
      state.clusterHold.set(clusterId, 0);
      continue;
    }

    let hasFrame = false;
    let hasBurst = false;
    let hasNormal = false;
    let targetCap = 0;

    for (let i = 0; i < assigned.length; i++) {
      const item = assigned[i];
      if (item.policy === POLICY_ISO_RT) {
        hasFrame = true;
        const slack = item.task.deadlineMs !== null ? item.task.deadlineMs - now : 8.3333;
        let margin = 1.12; // Smooth pacing default
        if (slack <= 2.2) margin = 1.48;
        else if (slack <= 4.0) margin = 1.28;
        else if (slack <= 5.8) margin = 1.18;
        const need = item.effectiveDemand * margin;
        if (need > targetCap) targetCap = need;
      } else if (item.policy === POLICY_INTERACTIVE) {
        hasBurst = true;
        const need = item.effectiveDemand * 1.18;
        if (need > targetCap) targetCap = need;
      } else if (item.policy === POLICY_NORMAL) {
        hasNormal = true;
        const need = item.effectiveDemand * 1.05;
        if (need > targetCap) targetCap = need;
      } else {
        if (item.effectiveDemand > targetCap) targetCap = item.effectiveDemand;
      }
    }

    let desiredFreq;
    if (hasFrame) {
      // Strictly protect 120fps deadline & frame pacing
      desiredFreq = pickLegalOppByCapacity(legalOpps, info, targetCap);
    } else if (hasBurst) {
      // Responsive burst, softly bounded under high thermal pressure
      let cappedTarget = targetCap;
      if (thermalPressure > 0.55) {
        const thermalCap =
          info.sweetCapacity + (maxAllowedCap - info.sweetCapacity) * Math.max(0.15, 1 - thermalPressure);
        cappedTarget = Math.min(cappedTarget, Math.max(info.sweetCapacity, thermalCap));
      }
      desiredFreq = pickLegalOppByCapacity(legalOpps, info, cappedTarget);
    } else if (hasNormal) {
      const capLimit =
        thermalPressure > 0.45
          ? info.sweetCapacity * (1.1 - thermalPressure * 0.35)
          : Math.max(info.sweetCapacity * 1.2, targetCap);
      desiredFreq = pickLegalOppByCapacity(legalOpps, info, Math.min(targetCap, capLimit));
    } else {
      // Pure bg_compute: anchor to per-cluster energy sweet-spot OPP
      let bgTargetFreq = info.sweetFreqMhz;
      if (thermalPressure < 0.25 && targetCap > info.sweetCapacity * 1.15) {
        // Cool & high bg demand: allow 1 step above sweet spot for throughput
        const sweetIdx = legalOpps.findIndex((f) => f >= info.sweetFreqMhz);
        const boostedIdx = sweetIdx >= 0 ? Math.min(legalOpps.length - 1, sweetIdx + 1) : legalOpps.length - 1;
        bgTargetFreq = legalOpps[boostedIdx];
      } else if (thermalPressure > 0.45) {
        const ratio = Math.max(0, 1 - (thermalPressure - 0.45) / 0.45);
        bgTargetFreq = legalOpps[0] + (info.sweetFreqMhz - legalOpps[0]) * ratio;
      }
      desiredFreq = pickClosestLegalOpp(legalOpps, Math.min(bgTargetFreq, maxLegalFreq));
    }

    // DVFS Hysteresis: fast ramp-up, smooth step-down to curb transition overhead & throttle chatter
    const clampedCurrent = pickClosestLegalOpp(legalOpps, Math.min(cl.currentFreqMhz, maxLegalFreq));
    const hold = state.clusterHold.get(clusterId) || 0;
    const onlyBg = !hasFrame && !hasBurst && !hasNormal;

    let finalFreq = desiredFreq;
    if (desiredFreq >= clampedCurrent) {
      const holdTicks = hasFrame ? (info.dvfsTransitionUs > 150 ? 3 : 2) : hasBurst ? 2 : 1;
      state.clusterHold.set(clusterId, holdTicks);
    } else {
      if (onlyBg || thermalPressure > 0.5 || hold <= 0) {
        state.clusterHold.set(clusterId, 0);
      } else {
        // Hold current frequency briefly to stabilize frame pacing
        finalFreq = clampedCurrent;
        state.clusterHold.set(clusterId, hold - 1);
      }
    }

    clusterFreqMhz[clusterId] = finalFreq;
  }

  state.lastTickMs = now;
  return { coreAssignments, clusterFreqMhz };
}
