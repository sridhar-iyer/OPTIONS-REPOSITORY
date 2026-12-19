// Pure deterministic OHLCV measurement device math (Zero external API cost)
// Every function handles short arrays safely and returns null for warm-up bars (never NaN/Infinity).

export function computeSma(candles, period) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += candles[i].c;
    if (i >= period) sum -= candles[i - period].c;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function computeEma(values, period) {
  const n = values.length;
  const out = new Array(n).fill(null);
  const k = 2 / (period + 1);
  let start = -1;
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (v == null || !Number.isFinite(v)) continue;
    if (start < 0) {
      sum += v;
      cnt += 1;
      if (cnt === period) {
        out[i] = sum / period;
        start = i;
      }
    } else {
      out[i] = v * k + out[i - 1] * (1 - k);
    }
  }
  return out;
}

export function computeBollinger(candles, period = 20, mult = 2) {
  const n = candles.length;
  const mid = computeSma(candles, period);
  const upper = new Array(n).fill(null);
  const lower = new Array(n).fill(null);
  for (let i = period - 1; i < n; i += 1) {
    const m = mid[i];
    let vs = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const d = candles[j].c - m;
      vs += d * d;
    }
    const sd = Math.sqrt(vs / period);
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { mid, upper, lower };
}

export function computeAtr(candles, period = 14) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  const trs = new Array(n).fill(0);
  for (let i = 0; i < n; i += 1) {
    const c = candles[i];
    const prevC = i > 0 ? candles[i - 1].c : c.o;
    const tr = Math.max(c.h - c.l, Math.abs(c.h - prevC), Math.abs(c.l - prevC));
    trs[i] = tr;
    if (i === period - 1) {
      let s = 0;
      for (let j = 0; j < period; j += 1) s += trs[j];
      out[i] = s / period;
    } else if (i >= period && out[i - 1] != null) {
      out[i] = ((out[i - 1] * (period - 1)) + tr) / period;
    }
  }
  return out;
}

export function computeKeltner(candles, period = 20, mult = 2) {
  const n = candles.length;
  const closes = candles.map((c) => c.c);
  const mid = computeEma(closes, period);
  const atr = computeAtr(candles, period);
  const upper = new Array(n).fill(null);
  const lower = new Array(n).fill(null);
  for (let i = 0; i < n; i += 1) {
    if (mid[i] != null && atr[i] != null) {
      upper[i] = mid[i] + mult * atr[i];
      lower[i] = mid[i] - mult * atr[i];
    }
  }
  return { mid, upper, lower };
}

export function computeDonchian(candles, period = 20) {
  const n = candles.length;
  const upper = new Array(n).fill(null);
  const lower = new Array(n).fill(null);
  const mid = new Array(n).fill(null);
  for (let i = period - 1; i < n; i += 1) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - period + 1; j <= i; j += 1) {
      if (candles[j].h > hh) hh = candles[j].h;
      if (candles[j].l < ll) ll = candles[j].l;
    }
    upper[i] = hh;
    lower[i] = ll;
    mid[i] = (hh + ll) / 2;
  }
  return { upper, lower, mid };
}

export function computeVwapWithBands(candles, startIdx = 0) {
  const n = candles.length;
  const vwap = new Array(n).fill(null);
  const up1 = new Array(n).fill(null);
  const lo1 = new Array(n).fill(null);
  const up2 = new Array(n).fill(null);
  const lo2 = new Array(n).fill(null);
  let cumPv = 0;
  let cumV = 0;
  let cumP2v = 0;
  for (let i = Math.max(0, startIdx); i < n; i += 1) {
    const c = candles[i];
    const tp = (c.h + c.l + c.c) / 3;
    const v = Math.max(0, Number(c.v || 0));
    if (v > 0) {
      cumPv += tp * v;
      cumP2v += tp * tp * v;
      cumV += v;
    }
    if (cumV > 0) {
      const m = cumPv / cumV;
      const variance = Math.max(0, (cumP2v / cumV) - (m * m));
      const sd = Math.sqrt(variance);
      vwap[i] = m;
      up1[i] = m + sd;
      lo1[i] = m - sd;
      up2[i] = m + 2 * sd;
      lo2[i] = m - 2 * sd;
    }
  }
  return { vwap, up1, lo1, up2, lo2 };
}

export function computeAnchoredVwapFromLow(candles) {
  const n = candles.length;
  if (!n) return { anchorIdx: 0, line: [] };
  let minIdx = 0;
  let minL = Infinity;
  for (let i = 0; i < n; i += 1) {
    if (candles[i].l < minL) {
      minL = candles[i].l;
      minIdx = i;
    }
  }
  const { vwap } = computeVwapWithBands(candles, minIdx);
  return { anchorIdx: minIdx, anchorDate: candles[minIdx].date, line: vwap };
}

export function computeVolumeProfile(candles, bins = 24) {
  if (!candles.length) return { bins: [], vpoc: null, vah: null, val: null, maxBinVol: 1 };
  let lo = Infinity;
  let hi = -Infinity;
  for (const c of candles) {
    if (c.l < lo) lo = c.l;
    if (c.h > hi) hi = c.h;
  }
  const span = Math.max(hi - lo, 0.01);
  const step = span / bins;
  const arr = Array.from({ length: bins }, (_, idx) => ({
    low: lo + idx * step,
    high: lo + (idx + 1) * step,
    mid: lo + (idx + 0.5) * step,
    vol: 0,
  }));
  let totalVol = 0;
  for (const c of candles) {
    const tp = (c.h + c.l + c.c) / 3;
    const idx = Math.max(0, Math.min(bins - 1, Math.floor((tp - lo) / step)));
    const v = Math.max(0, Number(c.v || 0));
    arr[idx].vol += v;
    totalVol += v;
  }
  let vpocIdx = 0;
  let maxBinVol = 0;
  for (let i = 0; i < bins; i += 1) {
    if (arr[i].vol > maxBinVol) {
      maxBinVol = arr[i].vol;
      vpocIdx = i;
    }
  }
  // Expand symmetrically from VPOC until 70% of total volume is captured (Value Area)
  let vaLowIdx = vpocIdx;
  let vaHighIdx = vpocIdx;
  let acc = arr[vpocIdx].vol;
  const target = totalVol * 0.7;
  while (acc < target && (vaLowIdx > 0 || vaHighIdx < bins - 1)) {
    const downVol = vaLowIdx > 0 ? arr[vaLowIdx - 1].vol : -1;
    const upVol = vaHighIdx < bins - 1 ? arr[vaHighIdx + 1].vol : -1;
    if (upVol >= downVol && vaHighIdx < bins - 1) {
      vaHighIdx += 1;
      acc += arr[vaHighIdx].vol;
    } else if (vaLowIdx > 0) {
      vaLowIdx -= 1;
      acc += arr[vaLowIdx].vol;
    } else {
      break;
    }
  }
  return {
    bins: arr,
    vpoc: arr[vpocIdx].mid,
    vah: arr[vaHighIdx].high,
    val: arr[vaLowIdx].low,
    maxBinVol: Math.max(maxBinVol, 1),
  };
}

export function computeSupertrend(candles, period = 10, mult = 3) {
  const n = candles.length;
  const atr = computeAtr(candles, period);
  const line = new Array(n).fill(null);
  const dir = new Array(n).fill(1); // 1 = bullish floor, -1 = bearish ceiling
  const finalUpper = new Array(n).fill(null);
  const finalLower = new Array(n).fill(null);

  for (let i = 0; i < n; i += 1) {
    if (atr[i] == null) continue;
    const hl2 = (candles[i].h + candles[i].l) / 2;
    const basicUpper = hl2 + mult * atr[i];
    const basicLower = hl2 - mult * atr[i];
    if (finalUpper[i - 1] == null) {
      finalUpper[i] = basicUpper;
      finalLower[i] = basicLower;
      dir[i] = candles[i].c >= hl2 ? 1 : -1;
    } else {
      finalUpper[i] = (basicUpper < finalUpper[i - 1] || candles[i - 1].c > finalUpper[i - 1]) ? basicUpper : finalUpper[i - 1];
      finalLower[i] = (basicLower > finalLower[i - 1] || candles[i - 1].c < finalLower[i - 1]) ? basicLower : finalLower[i - 1];
      if (dir[i - 1] === 1) {
        dir[i] = candles[i].c < finalLower[i] ? -1 : 1;
      } else {
        dir[i] = candles[i].c > finalUpper[i] ? 1 : -1;
      }
    }
    line[i] = dir[i] === 1 ? finalLower[i] : finalUpper[i];
  }
  return { line, dir };
}

export function computeIchimoku(candles) {
  const n = candles.length;
  const midHL = (idx, p) => {
    if (idx < p - 1) return null;
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = idx - p + 1; j <= idx; j += 1) {
      if (candles[j].h > hh) hh = candles[j].h;
      if (candles[j].l < ll) ll = candles[j].l;
    }
    return (hh + ll) / 2;
  };
  const tenkan = new Array(n).fill(null);
  const kijun = new Array(n).fill(null);
  const spanA = new Array(n).fill(null);
  const spanB = new Array(n).fill(null);
  for (let i = 0; i < n; i += 1) {
    tenkan[i] = midHL(i, 9);
    kijun[i] = midHL(i, 26);
    if (tenkan[i] != null && kijun[i] != null) spanA[i] = (tenkan[i] + kijun[i]) / 2;
    spanB[i] = midHL(i, 52);
  }
  return { tenkan, kijun, spanA, spanB };
}

export function computeParabolicSar(candles, step = 0.02, maxStep = 0.2) {
  const n = candles.length;
  const sar = new Array(n).fill(null);
  const dir = new Array(n).fill(1);
  if (n < 3) return { sar, dir };

  let isLong = candles[1].c >= candles[0].c;
  let af = step;
  let ep = isLong ? Math.max(candles[0].h, candles[1].h) : Math.min(candles[0].l, candles[1].l);
  let curSar = isLong ? Math.min(candles[0].l, candles[1].l) : Math.max(candles[0].h, candles[1].h);
  sar[1] = curSar;
  dir[1] = isLong ? 1 : -1;

  for (let i = 2; i < n; i += 1) {
    let nextSar = curSar + af * (ep - curSar);
    if (isLong) {
      nextSar = Math.min(nextSar, candles[i - 1].l, candles[i - 2].l);
      if (candles[i].l < nextSar) {
        isLong = false;
        nextSar = ep;
        ep = candles[i].l;
        af = step;
      } else if (candles[i].h > ep) {
        ep = candles[i].h;
        af = Math.min(maxStep, af + step);
      }
    } else {
      nextSar = Math.max(nextSar, candles[i - 1].h, candles[i - 2].h);
      if (candles[i].h > nextSar) {
        isLong = true;
        nextSar = ep;
        ep = candles[i].h;
        af = step;
      } else if (candles[i].l < ep) {
        ep = candles[i].l;
        af = Math.min(maxStep, af + step);
      }
    }
    curSar = nextSar;
    sar[i] = curSar;
    dir[i] = isLong ? 1 : -1;
  }
  return { sar, dir };
}

export function computeFibLevels(candles) {
  if (!candles.length) return [];
  let hi = -Infinity;
  let lo = Infinity;
  for (const c of candles) {
    if (c.h > hi) hi = c.h;
    if (c.l < lo) lo = c.l;
  }
  const span = hi - lo;
  if (!(span > 0)) return [];
  return [
    { label: 'Fib 0.0%', price: hi },
    { label: 'Fib 23.6%', price: hi - span * 0.236 },
    { label: 'Fib 38.2%', price: hi - span * 0.382 },
    { label: 'Fib 50.0%', price: hi - span * 0.5 },
    { label: 'Fib 61.8%', price: hi - span * 0.618 },
    { label: 'Fib 100%', price: lo },
  ];
}

export function computePivotPoints(candles) {
  if (candles.length < 2) return [];
  const pBar = candles[candles.length - 2];
  const pp = (pBar.h + pBar.l + pBar.c) / 3;
  const r1 = 2 * pp - pBar.l;
  const s1 = 2 * pp - pBar.h;
  const r2 = pp + (pBar.h - pBar.l);
  const s2 = pp - (pBar.h - pBar.l);
  return [
    { label: 'R2', price: r2, color: '#f87171' },
    { label: 'R1', price: r1, color: '#fca5a5' },
    { label: 'PP', price: pp, color: '#e2e8f0' },
    { label: 'S1', price: s1, color: '#86efac' },
    { label: 'S2', price: s2, color: '#4ade80' },
  ];
}

// Lower-Pane Diagnostics (12 live renderers)
export function computeRsi(candles, period = 14) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  if (n <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i += 1) {
    const ch = candles[i].c - candles[i - 1].c;
    if (ch > 0) avgGain += ch;
    else avgLoss += Math.abs(ch);
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - (100 / (1 + (avgGain / avgLoss)));
  for (let i = period + 1; i < n; i += 1) {
    const ch = candles[i].c - candles[i - 1].c;
    avgGain = ((avgGain * (period - 1)) + (ch > 0 ? ch : 0)) / period;
    avgLoss = ((avgLoss * (period - 1)) + (ch < 0 ? Math.abs(ch) : 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - (100 / (1 + (avgGain / avgLoss)));
  }
  return out;
}

export function computeMacd(candles, fast = 12, slow = 26, sig = 9) {
  const closes = candles.map((c) => c.c);
  const ef = computeEma(closes, fast);
  const es = computeEma(closes, slow);
  const macd = closes.map((_, i) => (ef[i] != null && es[i] != null ? ef[i] - es[i] : null));
  const signal = computeEma(macd, sig);
  const hist = macd.map((v, i) => (v != null && signal[i] != null ? v - signal[i] : null));
  return { macd, signal, hist };
}

export function computeAdxDmi(candles, period = 14) {
  const n = candles.length;
  const adx = new Array(n).fill(null);
  const plusDi = new Array(n).fill(null);
  const minusDi = new Array(n).fill(null);
  if (n <= period * 2) return { adx, plusDi, minusDi };

  const tr = new Array(n).fill(0);
  const pDm = new Array(n).fill(0);
  const mDm = new Array(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    const up = candles[i].h - candles[i - 1].h;
    const dn = candles[i - 1].l - candles[i].l;
    pDm[i] = (up > dn && up > 0) ? up : 0;
    mDm[i] = (dn > up && dn > 0) ? dn : 0;
    tr[i] = Math.max(
      candles[i].h - candles[i].l,
      Math.abs(candles[i].h - candles[i - 1].c),
      Math.abs(candles[i].l - candles[i - 1].c),
    );
  }
  let smTr = 0;
  let smP = 0;
  let smM = 0;
  for (let i = 1; i <= period; i += 1) {
    smTr += tr[i];
    smP += pDm[i];
    smM += mDm[i];
  }
  const dx = new Array(n).fill(null);
  for (let i = period; i < n; i += 1) {
    if (i > period) {
      smTr = smTr - (smTr / period) + tr[i];
      smP = smP - (smP / period) + pDm[i];
      smM = smM - (smM / period) + mDm[i];
    }
    const pdi = smTr > 0 ? (100 * smP) / smTr : 0;
    const mdi = smTr > 0 ? (100 * smM) / smTr : 0;
    plusDi[i] = pdi;
    minusDi[i] = mdi;
    const denom = pdi + mdi;
    dx[i] = denom > 0 ? (100 * Math.abs(pdi - mdi)) / denom : 0;
  }
  let adxSum = 0;
  for (let i = period; i < period * 2; i += 1) adxSum += (dx[i] || 0);
  adx[period * 2 - 1] = adxSum / period;
  for (let i = period * 2; i < n; i += 1) {
    adx[i] = ((adx[i - 1] * (period - 1)) + (dx[i] || 0)) / period;
  }
  return { adx, plusDi, minusDi };
}

export function computeObv(candles) {
  const n = candles.length;
  const out = new Array(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    if (candles[i].c > candles[i - 1].c) out[i] = out[i - 1] + (candles[i].v || 0);
    else if (candles[i].c < candles[i - 1].c) out[i] = out[i - 1] - (candles[i].v || 0);
    else out[i] = out[i - 1];
  }
  return out;
}

export function computeRvol(candles, period = 20) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  let sumV = 0;
  for (let i = 0; i < n; i += 1) {
    const v = Number(candles[i].v || 0);
    sumV += v;
    if (i >= period) sumV -= Number(candles[i - period].v || 0);
    const win = Math.min(i + 1, period);
    const avg = sumV / win;
    out[i] = avg > 0 ? v / avg : 1;
  }
  return out;
}

export function computeMfi(candles, period = 14) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  if (n <= period) return out;
  const tp = candles.map((c) => (c.h + c.l + c.c) / 3);
  const mf = candles.map((c, i) => tp[i] * Math.max(0, Number(c.v || 0)));
  for (let i = period; i < n; i += 1) {
    let pos = 0;
    let neg = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      if (tp[j] > tp[j - 1]) pos += mf[j];
      else if (tp[j] < tp[j - 1]) neg += mf[j];
    }
    out[i] = neg === 0 ? 100 : 100 - (100 / (1 + (pos / neg)));
  }
  return out;
}

export function computeCmf(candles, period = 20) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  for (let i = period - 1; i < n; i += 1) {
    let mfvSum = 0;
    let vSum = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const c = candles[j];
      const rng = c.h - c.l;
      const mult = rng > 0 ? ((c.c - c.l) - (c.h - c.c)) / rng : 0;
      const v = Math.max(0, Number(c.v || 0));
      mfvSum += mult * v;
      vSum += v;
    }
    out[i] = vSum > 0 ? mfvSum / vSum : 0;
  }
  return out;
}

export function computeRoc(candles, period = 14) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  for (let i = period; i < n; i += 1) {
    const prev = candles[i - period].c;
    out[i] = prev > 0 ? ((candles[i].c - prev) / prev) * 100 : 0;
  }
  return out;
}

export function computeZScore(candles, period = 20) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  for (let i = period - 1; i < n; i += 1) {
    let m = 0;
    for (let j = i - period + 1; j <= i; j += 1) m += candles[j].c;
    m /= period;
    let vs = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const d = candles[j].c - m;
      vs += d * d;
    }
    const sd = Math.sqrt(vs / period);
    out[i] = sd > 0 ? (candles[i].c - m) / sd : 0;
  }
  return out;
}

export function computeStochastic(candles, kPeriod = 14, dPeriod = 3) {
  const n = candles.length;
  const k = new Array(n).fill(null);
  for (let i = kPeriod - 1; i < n; i += 1) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - kPeriod + 1; j <= i; j += 1) {
      if (candles[j].h > hh) hh = candles[j].h;
      if (candles[j].l < ll) ll = candles[j].l;
    }
    const rng = hh - ll;
    k[i] = rng > 0 ? ((candles[i].c - ll) / rng) * 100 : 50;
  }
  const d = new Array(n).fill(null);
  for (let i = kPeriod - 1 + dPeriod - 1; i < n; i += 1) {
    let s = 0;
    for (let j = i - dPeriod + 1; j <= i; j += 1) s += (k[j] ?? 50);
    d[i] = s / dPeriod;
  }
  return { k, d };
}

export function computeWilliamsR(candles, period = 14) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  for (let i = period - 1; i < n; i += 1) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - period + 1; j <= i; j += 1) {
      if (candles[j].h > hh) hh = candles[j].h;
      if (candles[j].l < ll) ll = candles[j].l;
    }
    const rng = hh - ll;
    out[i] = rng > 0 ? ((hh - candles[i].c) / rng) * -100 : -50;
  }
  return out;
}

export function computeCci(candles, period = 20) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  const tp = candles.map((c) => (c.h + c.l + c.c) / 3);
  for (let i = period - 1; i < n; i += 1) {
    let m = 0;
    for (let j = i - period + 1; j <= i; j += 1) m += tp[j];
    m /= period;
    let md = 0;
    for (let j = i - period + 1; j <= i; j += 1) md += Math.abs(tp[j] - m);
    md /= period;
    out[i] = md > 0 ? (tp[i] - m) / (0.015 * md) : 0;
  }
  return out;
}

export function computeAllChartIndicators(candles) {
  const closes = candles.map((c) => c.c);
  return {
    sma20: computeSma(candles, 20),
    sma50: computeSma(candles, 50),
    sma200: computeSma(candles, 200),
    ema9: computeEma(closes, 9),
    ema21: computeEma(closes, 21),
    bb: computeBollinger(candles, 20, 2),
    keltner: computeKeltner(candles, 20, 2),
    donchian: computeDonchian(candles, 20),
    vwap: computeVwapWithBands(candles, 0),
    avwap: computeAnchoredVwapFromLow(candles),
    volProfile: computeVolumeProfile(candles, 24),
    supertrend: computeSupertrend(candles, 10, 3),
    ichimoku: computeIchimoku(candles),
    psar: computeParabolicSar(candles),
    fib: computeFibLevels(candles),
    pivots: computePivotPoints(candles),
    atr14: computeAtr(candles, 14),
    rsi14: computeRsi(candles, 14),
    macd: computeMacd(candles, 12, 26, 9),
    adx: computeAdxDmi(candles, 14),
    obv: computeObv(candles),
    rvol: computeRvol(candles, 20),
    mfi14: computeMfi(candles, 14),
    cmf20: computeCmf(candles, 20),
    roc14: computeRoc(candles, 14),
    zscore20: computeZScore(candles, 20),
    stoch: computeStochastic(candles, 14, 3),
    willr14: computeWilliamsR(candles, 14),
    cci20: computeCci(candles, 20),
  };
}
