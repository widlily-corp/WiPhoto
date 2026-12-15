// ═══ Interactive Tone Curve Module ═══

const ToneCurve = (() => {
  const CHANNELS = ['rgb', 'r', 'g', 'b'];
  const CHANNEL_COLORS = {
    rgb: '#e2e8f0',
    r: '#ef4444',
    g: '#22c55e',
    b: '#3b82f6',
  };

  function defaultChannelPoints() {
    return [[0, 0], [255, 255]];
  }

  function createDefaultState() {
    return {
      rgb: defaultChannelPoints(),
      r: defaultChannelPoints(),
      g: defaultChannelPoints(),
      b: defaultChannelPoints(),
    };
  }

  function normalizePoints(points) {
    if (!Array.isArray(points) || points.length < 2) {
      return defaultChannelPoints();
    }
    const cleaned = [];
    for (const pt of points) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const x = Math.max(0, Math.min(255, Math.round(Number(pt[0]) || 0)));
      const y = Math.max(0, Math.min(255, Math.round(Number(pt[1]) || 0)));
      cleaned.push([x, y]);
    }
    if (cleaned.length < 2) return defaultChannelPoints();
    cleaned.sort((a, b) => a[0] - b[0]);

    // Deduplicate same-X points (keep latest/last)
    const deduped = [];
    for (const pt of cleaned) {
      if (deduped.length > 0 && deduped[deduped.length - 1][0] === pt[0]) {
        deduped[deduped.length - 1][1] = pt[1];
      } else {
        deduped.push(pt);
      }
    }

    // Ensure endpoints at x=0 and x=255
    if (deduped[0][0] !== 0) {
      deduped.unshift([0, deduped[0][1]]);
    }
    if (deduped[deduped.length - 1][0] !== 255) {
      deduped.push([255, deduped[deduped.length - 1][1]]);
    }
    return deduped;
  }

  function cloneState(state) {
    const out = {};
    for (const ch of CHANNELS) {
      out[ch] = normalizePoints(state?.[ch]).map(p => [p[0], p[1]]);
    }
    return out;
  }

  function isChannelIdentity(points) {
    const pts = normalizePoints(points);
    return pts.length === 2 && pts[0][0] === 0 && pts[0][1] === 0 && pts[1][0] === 255 && pts[1][1] === 255;
  }

  function isIdentity(state) {
    if (!state || typeof state !== 'object') return true;
    return CHANNELS.every(ch => isChannelIdentity(state[ch]));
  }

  // Fritsch-Carlson monotone cubic Hermite spline
  function buildSplineCoefficients(points) {
    const pts = normalizePoints(points);
    const n = pts.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      xs[i] = pts[i][0];
      ys[i] = pts[i][1];
    }

    const dx = new Float64Array(n - 1);
    const secant = new Float64Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
      dx[i] = Math.max(1e-6, xs[i + 1] - xs[i]);
      secant[i] = (ys[i + 1] - ys[i]) / dx[i];
    }

    const m = new Float64Array(n);
    m[0] = secant[0];
    m[n - 1] = secant[n - 2];

    for (let i = 1; i < n - 1; i++) {
      if (secant[i - 1] * secant[i] <= 0) {
        m[i] = 0;
      } else {
        const w1 = 2 * dx[i] + dx[i - 1];
        const w2 = dx[i] + 2 * dx[i - 1];
        m[i] = (w1 + w2) / (w1 / secant[i - 1] + w2 / secant[i]);
      }
    }

    for (let i = 0; i < n - 1; i++) {
      if (Math.abs(secant[i]) < 1e-6) {
        m[i] = 0;
        m[i + 1] = 0;
      } else {
        const a = m[i] / secant[i];
        const b = m[i + 1] / secant[i];
        const h = Math.hypot(a, b);
        if (h > 3) {
          const t = 3 / h;
          m[i] = t * a * secant[i];
          m[i + 1] = t * b * secant[i];
        }
      }
    }

    return { xs, ys, dx, m, n };
  }

  function evaluateSplineCoeffs(coeffs, x) {
    const { xs, ys, dx, m, n } = coeffs;
    if (x <= xs[0]) return Math.max(0, Math.min(255, ys[0]));
    if (x >= xs[n - 1]) return Math.max(0, Math.min(255, ys[n - 1]));

    let k = 0;
    for (let i = 0; i < n - 1; i++) {
      if (x >= xs[i] && x <= xs[i + 1]) {
        k = i;
        break;
      }
    }

    const h = dx[k];
    const t = (x - xs[k]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;

    const val = h00 * ys[k] + h10 * h * m[k] + h01 * ys[k + 1] + h11 * h * m[k + 1];
    return Math.max(0, Math.min(255, val));
  }

  function buildLut(points) {
    const lut = new Uint8Array(256);
    const coeffs = buildSplineCoefficients(points);
    for (let i = 0; i < 256; i++) {
      lut[i] = Math.round(evaluateSplineCoeffs(coeffs, i));
    }
    return lut;
  }

  function buildCombinedLuts(state) {
    const s = state || createDefaultState();
    return {
      rgb: buildLut(s.rgb),
      r: buildLut(s.r),
      g: buildLut(s.g),
      b: buildLut(s.b),
    };
  }

  // Interactive Canvas Controller
  function createWidget(options = {}) {
    const canvas = options.canvas || (typeof document !== 'undefined' ? document.getElementById('tone-curve-canvas') : null);
    const onInput = typeof options.onInput === 'function' ? options.onInput : () => {};
    const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
    const onChannelChange = typeof options.onChannelChange === 'function' ? options.onChannelChange : () => {};

    let state = createDefaultState();
    let activeChannel = 'rgb';
    let dragIndex = -1;
    let hoverIndex = -1;
    let isDragging = false;
    let didMutate = false;
    let histogramData = null; // optional { r, g, b, l } Uint32Arrays

    const PAD = 10;

    function getPlotSize() {
      if (!canvas) return { w: 220, h: 160 };
      const w = Math.max(40, (canvas.width || 240) - PAD * 2);
      const h = Math.max(40, (canvas.height || 180) - PAD * 2);
      return { w, h };
    }

    function toCanvasXY(pt) {
      const { w, h } = getPlotSize();
      return {
        cx: PAD + (pt[0] / 255) * w,
        cy: PAD + (1 - pt[1] / 255) * h,
      };
    }

    function fromClientXY(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / Math.max(1, rect.width);
      const scaleY = canvas.height / Math.max(1, rect.height);
      const cx = (clientX - rect.left) * scaleX;
      const cy = (clientY - rect.top) * scaleY;
      const { w, h } = getPlotSize();
      const x = Math.round(Math.max(0, Math.min(255, ((cx - PAD) / w) * 255)));
      const y = Math.round(Math.max(0, Math.min(255, (1 - (cy - PAD) / h) * 255)));
      return { x, y, cx, cy };
    }

    function findNearestPointIndex(cx, cy, threshold = 9) {
      const pts = state[activeChannel];
      let bestIdx = -1;
      let bestDist = threshold;
      for (let i = 0; i < pts.length; i++) {
        const p = toCanvasXY(pts[i]);
        const d = Math.hypot(cx - p.cx, cy - p.cy);
        if (d <= bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      return bestIdx;
    }

    function draw() {
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const W = canvas.width;
      const H = canvas.height;
      const { w, h } = getPlotSize();

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = '#0f1014';
      ctx.fillRect(0, 0, W, H);

      // Subtle background histogram if provided
      if (histogramData && histogramData.l) {
        const hist = activeChannel === 'rgb' ? histogramData.l : (histogramData[activeChannel] || histogramData.l);
        let maxV = 0;
        for (let i = 0; i < 256; i++) {
          if (hist[i] > maxV) maxV = hist[i];
        }
        if (maxV > 0) {
          ctx.fillStyle = activeChannel === 'rgb'
            ? 'rgba(148, 163, 184, 0.14)'
            : `${CHANNEL_COLORS[activeChannel]}26`;
          ctx.beginPath();
          ctx.moveTo(PAD, PAD + h);
          for (let i = 0; i < 256; i++) {
            const hx = PAD + (i / 255) * w;
            const hy = PAD + h - (hist[i] / maxV) * h * 0.85;
            ctx.lineTo(hx, hy);
          }
          ctx.lineTo(PAD + w, PAD + h);
          ctx.closePath();
          ctx.fill();
        }
      }

      // 4x4 grid
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i <= 4; i++) {
        const gx = PAD + (w * i) / 4;
        const gy = PAD + (h * i) / 4;
        ctx.moveTo(gx, PAD);
        ctx.lineTo(gx, PAD + h);
        ctx.moveTo(PAD, gy);
        ctx.lineTo(PAD + w, gy);
      }
      ctx.stroke();

      // Identity diagonal
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(PAD, PAD + h);
      ctx.lineTo(PAD + w, PAD);
      ctx.stroke();
      ctx.setLineDash([]);

      // Draw inactive channel curves faintly
      for (const ch of CHANNELS) {
        if (ch === activeChannel || isChannelIdentity(state[ch])) continue;
        const coeffs = buildSplineCoefficients(state[ch]);
        ctx.strokeStyle = `${CHANNEL_COLORS[ch]}66`;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        for (let i = 0; i <= 128; i++) {
          const xVal = (i / 128) * 255;
          const yVal = evaluateSplineCoeffs(coeffs, xVal);
          const { cx, cy } = toCanvasXY([xVal, yVal]);
          if (i === 0) ctx.moveTo(cx, cy);
          else ctx.lineTo(cx, cy);
        }
        ctx.stroke();
      }

      // Active channel curve
      const activePts = state[activeChannel];
      const coeffs = buildSplineCoefficients(activePts);
      ctx.strokeStyle = CHANNEL_COLORS[activeChannel];
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i <= 128; i++) {
        const xVal = (i / 128) * 255;
        const yVal = evaluateSplineCoeffs(coeffs, xVal);
        const { cx, cy } = toCanvasXY([xVal, yVal]);
        if (i === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      }
      ctx.stroke();

      // Control points
      for (let i = 0; i < activePts.length; i++) {
        const { cx, cy } = toCanvasXY(activePts[i]);
        const isActivePt = i === dragIndex || i === hoverIndex;
        ctx.beginPath();
        ctx.arc(cx, cy, isActivePt ? 5 : 4, 0, Math.PI * 2);
        ctx.fillStyle = isActivePt ? '#ffffff' : '#18191e';
        ctx.fill();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = CHANNEL_COLORS[activeChannel];
        ctx.stroke();
      }
    }

    function handleMouseDown(e) {
      if (e.button === 2) return;
      e.preventDefault();
      const { x, y, cx, cy } = fromClientXY(e.clientX, e.clientY);
      const pts = state[activeChannel];
      let idx = findNearestPointIndex(cx, cy);

      if (idx < 0) {
        // Insert new interior point
        const clampedX = Math.max(1, Math.min(254, x));
        // Avoid colliding with an existing X
        let insertX = clampedX;
        while (pts.some(p => p[0] === insertX) && insertX < 254) {
          insertX++;
        }
        if (pts.some(p => p[0] === insertX)) return;
        pts.push([insertX, y]);
        pts.sort((a, b) => a[0] - b[0]);
        idx = pts.findIndex(p => p[0] === insertX);
        didMutate = true;
        onInput(cloneState(state));
      } else {
        didMutate = false;
      }

      dragIndex = idx;
      isDragging = true;
      draw();
    }

    function handleMouseMove(e) {
      const { x, y, cx, cy } = fromClientXY(e.clientX, e.clientY);
      if (isDragging && dragIndex >= 0) {
        const pts = state[activeChannel];
        const isFirst = dragIndex === 0;
        const isLast = dragIndex === pts.length - 1;
        if (isFirst) {
          pts[dragIndex] = [0, y];
        } else if (isLast) {
          pts[dragIndex] = [255, y];
        } else {
          const minX = pts[dragIndex - 1][0] + 1;
          const maxX = pts[dragIndex + 1][0] - 1;
          const nx = Math.max(minX, Math.min(maxX, x));
          pts[dragIndex] = [nx, y];
        }
        didMutate = true;
        draw();
        onInput(cloneState(state));
      } else if (canvas) {
        const nextHover = findNearestPointIndex(cx, cy);
        if (nextHover !== hoverIndex) {
          hoverIndex = nextHover;
          canvas.style.cursor = hoverIndex >= 0 ? 'grab' : 'crosshair';
          draw();
        }
      }
    }

    function handleMouseUp() {
      if (!isDragging) return;
      isDragging = false;
      dragIndex = -1;
      draw();
      if (didMutate) {
        didMutate = false;
        onChange(cloneState(state));
      }
    }

    function removePointAt(cx, cy) {
      const idx = findNearestPointIndex(cx, cy);
      if (idx < 0) return false;
      const pts = state[activeChannel];
      if (idx === 0) {
        if (pts[0][1] === 0) return false;
        pts[0][1] = 0;
      } else if (idx === pts.length - 1) {
        if (pts[idx][1] === 255) return false;
        pts[idx][1] = 255;
      } else {
        pts.splice(idx, 1);
      }
      hoverIndex = -1;
      draw();
      const snapshot = cloneState(state);
      onInput(snapshot);
      onChange(snapshot);
      return true;
    }

    function handleDblClick(e) {
      const { cx, cy } = fromClientXY(e.clientX, e.clientY);
      removePointAt(cx, cy);
    }

    function handleContextMenu(e) {
      e.preventDefault();
      const { cx, cy } = fromClientXY(e.clientX, e.clientY);
      removePointAt(cx, cy);
    }

    if (canvas && typeof canvas.addEventListener === 'function') {
      canvas.addEventListener('mousedown', handleMouseDown);
      canvas.addEventListener('dblclick', handleDblClick);
      canvas.addEventListener('contextmenu', handleContextMenu);
      canvas.addEventListener('mousemove', handleMouseMove);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
    }

    draw();

    return {
      setChannel(ch) {
        if (CHANNELS.includes(ch)) {
          activeChannel = ch;
          hoverIndex = -1;
          dragIndex = -1;
          draw();
          onChannelChange(ch);
        }
      },
      getChannel() {
        return activeChannel;
      },
      setState(nextState) {
        state = cloneState(nextState);
        draw();
      },
      getState() {
        return cloneState(state);
      },
      resetChannel(ch = activeChannel) {
        if (!CHANNELS.includes(ch)) return;
        state[ch] = defaultChannelPoints();
        draw();
        const snapshot = cloneState(state);
        onInput(snapshot);
        onChange(snapshot);
      },
      resetAll() {
        state = createDefaultState();
        draw();
        const snapshot = cloneState(state);
        onInput(snapshot);
        onChange(snapshot);
      },
      setHistogram(hist) {
        histogramData = hist;
        draw();
      },
      redraw: draw,
      destroy() {
        if (canvas && typeof canvas.removeEventListener === 'function') {
          canvas.removeEventListener('mousedown', handleMouseDown);
          canvas.removeEventListener('dblclick', handleDblClick);
          canvas.removeEventListener('contextmenu', handleContextMenu);
          canvas.removeEventListener('mousemove', handleMouseMove);
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('mousemove', handleMouseMove);
          document.removeEventListener('mouseup', handleMouseUp);
        }
      },
    };
  }

  return {
    CHANNELS,
    createDefaultState,
    cloneState,
    normalizePoints,
    isIdentity,
    isChannelIdentity,
    buildSplineCoefficients,
    evaluateSplineCoeffs,
    buildLut,
    buildCombinedLuts,
    createWidget,
  };
})();

if (typeof window !== 'undefined') {
  window.ToneCurve = ToneCurve;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = ToneCurve;
}
