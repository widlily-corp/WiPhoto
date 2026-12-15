// ═══ Real-Time WebGPU Develop Renderer ═══

const GPURenderer = (() => {
  let device = null;
  let pipeline = null;
  let canvasContext = null;
  let adjustmentsBuffer = null;
  let bindGroupLayout = null;
  let linearSampler = null;
  let lutSampler = null;
  let curveLutTexture = null;

  // Cached GPU resources across frames
  let cachedInputTexture = null;
  let cachedBindGroup = null;
  let cachedWidth = 0;
  let cachedHeight = 0;
  let lastImageBitmap = null;
  let lastCurveSignature = '';

  // 13 vec4<f32> = 52 floats = 208 bytes
  const UNIFORM_FLOAT_COUNT = 52;
  const uniformData = new Float32Array(UNIFORM_FLOAT_COUNT);
  const lutUploadBuffer = new Uint8Array(256 * 4);

  const SHADER_CODE = `
    struct Params {
      v0: vec4<f32>,  // exposureFactor, contrastFactor, highlightsAdj, shadowsAdj
      v1: vec4<f32>,  // whitesAdj, blacksAdj, tempNorm, tintNorm
      v2: vec4<f32>,  // vibranceNorm, saturationNorm, clarityNorm, dehazeNorm
      v3: vec4<f32>,  // vignetteNorm, texelW, texelH, aspect
      v4: vec4<f32>,  // cgShadowsH, cgShadowsS, cgMidtonesH, cgMidtonesS
      v5: vec4<f32>,  // cgHighlightsH, cgHighlightsS, cgBalance, unused
      v6: vec4<f32>,  // showShadowClip, showHighlightClip, hasCurve, hasHsl
      v7: vec4<f32>,  // hsl_h 0..3 (Red, Orange, Yellow, Green)
      v8: vec4<f32>,  // hsl_h 4..7 (Aqua, Blue, Purple, Magenta)
      v9: vec4<f32>,  // hsl_s 0..3
      v10: vec4<f32>, // hsl_s 4..7
      v11: vec4<f32>, // hsl_l 0..3
      v12: vec4<f32>, // hsl_l 4..7
    };

    struct VertexOut {
      @builtin(position) pos: vec4<f32>,
      @location(0) uv: vec2<f32>,
    };

    @group(0) @binding(0) var input_tex: texture_2d<f32>;
    @group(0) @binding(1) var input_sampler: sampler;
    @group(0) @binding(2) var curve_lut_tex: texture_2d<f32>;
    @group(0) @binding(3) var lut_sampler: sampler;
    @group(0) @binding(4) var<uniform> params: Params;

    @vertex
    fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOut {
      var positions = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>( 3.0, -1.0),
        vec2<f32>(-1.0,  3.0)
      );
      var uvs = array<vec2<f32>, 3>(
        vec2<f32>(0.0, 1.0),
        vec2<f32>(2.0, 1.0),
        vec2<f32>(0.0, -1.0)
      );
      var out: VertexOut;
      out.pos = vec4<f32>(positions[idx], 0.0, 1.0);
      out.uv = uvs[idx];
      return out;
    }

    fn luma(c: vec3<f32>) -> f32 {
      return dot(c, vec3<f32>(0.299, 0.587, 0.114));
    }

    fn rgb_to_hsl(c: vec3<f32>) -> vec3<f32> {
      let max_c = max(c.r, max(c.g, c.b));
      let min_c = min(c.r, min(c.g, c.b));
      let l = (max_c + min_c) * 0.5;
      let d = max_c - min_c;
      if (d < 0.00001) {
        return vec3<f32>(0.0, 0.0, l);
      }
      let s = select(d / (2.0 - max_c - min_c), d / (max_c + min_c), l < 0.5);
      var h = 0.0;
      if (max_c == c.r) {
        h = (c.g - c.b) / d + select(0.0, 6.0, c.g < c.b);
      } else if (max_c == c.g) {
        h = (c.b - c.r) / d + 2.0;
      } else {
        h = (c.r - c.g) / d + 4.0;
      }
      h = h / 6.0;
      return vec3<f32>(h, s, l);
    }

    fn hue_to_rgb(p: f32, q: f32, t_in: f32) -> f32 {
      var t = fract(t_in);
      if (t < 1.0 / 6.0) { return p + (q - p) * 6.0 * t; }
      if (t < 0.5) { return q; }
      if (t < 2.0 / 3.0) { return p + (q - p) * (2.0 / 3.0 - t) * 6.0; }
      return p;
    }

    fn hsl_to_rgb(hsl: vec3<f32>) -> vec3<f32> {
      let h = fract(hsl.x);
      let s = clamp(hsl.y, 0.0, 1.0);
      let l = clamp(hsl.z, 0.0, 1.0);
      if (s < 0.00001) {
        return vec3<f32>(l, l, l);
      }
      let q = select(l + s - l * s, l * (1.0 + s), l < 0.5);
      let p = 2.0 * l - q;
      return vec3<f32>(
        hue_to_rgb(p, q, h + 1.0 / 3.0),
        hue_to_rgb(p, q, h),
        hue_to_rgb(p, q, h - 1.0 / 3.0)
      );
    }

    fn hue_weight(hue_deg: f32, center_deg: f32, half_width: f32) -> f32 {
      var d = abs(hue_deg - center_deg);
      if (d > 180.0) { d = 360.0 - d; }
      return max(0.0, 1.0 - d / half_width);
    }

    fn apply_hsl_mixer(rgb: vec3<f32>) -> vec3<f32> {
      let hsl = rgb_to_hsl(rgb);
      if (hsl.y < 0.01) { return rgb; }
      let deg = hsl.x * 360.0;

      // 8 Lightroom color bands: Red(0), Orange(30), Yellow(60), Green(120), Aqua(180), Blue(240), Purple(275), Magenta(315)
      let w0 = hue_weight(deg, 0.0, 35.0);
      let w1 = hue_weight(deg, 30.0, 30.0);
      let w2 = hue_weight(deg, 60.0, 35.0);
      let w3 = hue_weight(deg, 120.0, 50.0);
      let w4 = hue_weight(deg, 180.0, 50.0);
      let w5 = hue_weight(deg, 240.0, 40.0);
      let w6 = hue_weight(deg, 275.0, 38.0);
      let w7 = hue_weight(deg, 315.0, 42.0);
      let total_w = max(w0 + w1 + w2 + w3 + w4 + w5 + w6 + w7, 1.0);

      let dh = (
        w0 * params.v7.x + w1 * params.v7.y + w2 * params.v7.z + w3 * params.v7.w +
        w4 * params.v8.x + w5 * params.v8.y + w6 * params.v8.z + w7 * params.v8.w
      ) / total_w;
      let ds = (
        w0 * params.v9.x + w1 * params.v9.y + w2 * params.v9.z + w3 * params.v9.w +
        w4 * params.v10.x + w5 * params.v10.y + w6 * params.v10.z + w7 * params.v10.w
      ) / total_w;
      let dl = (
        w0 * params.v11.x + w1 * params.v11.y + w2 * params.v11.z + w3 * params.v11.w +
        w4 * params.v12.x + w5 * params.v12.y + w6 * params.v12.z + w7 * params.v12.w
      ) / total_w;

      let out_h = fract(hsl.x + dh * (30.0 / 360.0));
      let out_s = clamp(hsl.y * (1.0 + ds), 0.0, 1.0);
      let out_l = clamp(hsl.z + dl * 0.25 * hsl.y, 0.0, 1.0);
      return hsl_to_rgb(vec3<f32>(out_h, out_s, out_l));
    }

    fn apply_color_grading(rgb: vec3<f32>) -> vec3<f32> {
      let sh_s = params.v4.y;
      let mid_s = params.v4.w;
      let hi_s = params.v5.y;
      if (sh_s <= 0.001 && mid_s <= 0.001 && hi_s <= 0.001) {
        return rgb;
      }

      let lum = luma(rgb);
      let bal = params.v5.z * 0.25;
      let pivot = clamp(0.5 + bal, 0.15, 0.85);

      let w_sh = 1.0 - smoothstep(0.0, pivot + 0.15, lum);
      let w_hi = smoothstep(pivot - 0.15, 1.0, lum);
      let w_mid = max(0.0, 1.0 - abs(lum - pivot) * 2.2);

      let sh_tint = hsl_to_rgb(vec3<f32>(params.v4.x, 1.0, 0.5)) - vec3<f32>(0.5);
      let mid_tint = hsl_to_rgb(vec3<f32>(params.v4.z, 1.0, 0.5)) - vec3<f32>(0.5);
      let hi_tint = hsl_to_rgb(vec3<f32>(params.v5.x, 1.0, 0.5)) - vec3<f32>(0.5);

      let delta = sh_tint * (w_sh * sh_s * 0.35) + mid_tint * (w_mid * mid_s * 0.30) + hi_tint * (w_hi * hi_s * 0.35);
      return clamp(rgb + delta, vec3<f32>(0.0), vec3<f32>(1.0));
    }

    @fragment
    fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
      var color = textureSample(input_tex, input_sampler, in.uv).rgb;

      // 1. Exposure (2^(exposure/100))
      color = clamp(color * params.v0.x, vec3<f32>(0.0), vec3<f32>(1.0));

      // 2. Contrast (matches Rust 259-formula)
      color = clamp(params.v0.y * (color - 0.5) + 0.5, vec3<f32>(0.0), vec3<f32>(1.0));

      // 3. Highlights / Shadows / Whites / Blacks
      let lum_tone = luma(color);
      let hi_mask = lum_tone * lum_tone;
      let sh_mask = (1.0 - lum_tone) * (1.0 - lum_tone);
      let wh_mask = hi_mask * hi_mask;
      let bl_mask = sh_mask * sh_mask;
      let tone_adj = hi_mask * params.v0.z + sh_mask * params.v0.w + wh_mask * params.v1.x + bl_mask * params.v1.y;
      color = clamp(color + vec3<f32>(tone_adj), vec3<f32>(0.0), vec3<f32>(1.0));

      // 4. Temperature & Tint (matches Rust channel weights)
      let temp = params.v1.z;
      let tint = params.v1.w;
      color.r = clamp(color.r + temp * (30.0 / 255.0) + tint * (15.0 / 255.0), 0.0, 1.0);
      color.g = clamp(color.g + temp * (10.0 / 255.0) - tint * (25.0 / 255.0), 0.0, 1.0);
      color.b = clamp(color.b - temp * (30.0 / 255.0) + tint * (15.0 / 255.0), 0.0, 1.0);

      // 5. Dehaze (atmospheric contrast & black-point recovery)
      let dehaze = params.v2.w;
      if (abs(dehaze) > 0.001) {
        if (dehaze > 0.0) {
          let shift = dehaze * 0.14;
          color = clamp((color - shift) / max(1.0 - shift, 0.25), vec3<f32>(0.0), vec3<f32>(1.0));
          let g_dh = luma(color);
          color = clamp(vec3<f32>(g_dh) + (color - vec3<f32>(g_dh)) * (1.0 + dehaze * 0.2), vec3<f32>(0.0), vec3<f32>(1.0));
        } else {
          color = mix(color, vec3<f32>(0.76), clamp(-dehaze * 0.35, 0.0, 0.5));
        }
      }

      // 6. Vibrance & Saturation
      let vib = params.v2.x;
      if (abs(vib) > 0.001) {
        let max_c = max(color.r, max(color.g, color.b));
        let min_c = min(color.r, min(color.g, color.b));
        let sat_est = select(0.0, (max_c - min_c) / max_c, max_c > 0.0001);
        let vib_factor = 1.0 + vib * (1.0 - sat_est);
        let gray_v = luma(color);
        color = clamp(vec3<f32>(gray_v) + (color - vec3<f32>(gray_v)) * vib_factor, vec3<f32>(0.0), vec3<f32>(1.0));
      }

      let sat_factor = params.v2.y;
      if (abs(sat_factor - 1.0) > 0.001) {
        let gray_s = luma(color);
        color = clamp(vec3<f32>(gray_s) + (color - vec3<f32>(gray_s)) * sat_factor, vec3<f32>(0.0), vec3<f32>(1.0));
      }

      // 7. Clarity (local midtone contrast via 4-tap neighborhood)
      let clarity = params.v2.z;
      if (abs(clarity) > 0.001) {
        let off = vec2<f32>(params.v3.y * 3.0, params.v3.z * 3.0);
        let n0 = textureSample(input_tex, input_sampler, in.uv + vec2<f32>( off.x,  off.y)).rgb;
        let n1 = textureSample(input_tex, input_sampler, in.uv + vec2<f32>(-off.x,  off.y)).rgb;
        let n2 = textureSample(input_tex, input_sampler, in.uv + vec2<f32>( off.x, -off.y)).rgb;
        let n3 = textureSample(input_tex, input_sampler, in.uv + vec2<f32>(-off.x, -off.y)).rgb;
        let src_center = textureSample(input_tex, input_sampler, in.uv).rgb;
        let local_diff = src_center - (n0 + n1 + n2 + n3) * 0.25;
        let mid_w = 1.0 - abs(luma(color) * 2.0 - 1.0) * 0.45;
        color = clamp(color + local_diff * clarity * 0.9 * mid_w, vec3<f32>(0.0), vec3<f32>(1.0));
      }

      // 8. 8-Band HSL Mixer
      if (params.v6.w > 0.5) {
        color = apply_hsl_mixer(color);
      }

      // 9. Color Grading (Shadows / Midtones / Highlights)
      color = apply_color_grading(color);

      // 10. Tone Curve 256-entry LUT (RGB master then R/G/B channels)
      if (params.v6.z > 0.5) {
        let mr = textureSample(curve_lut_tex, lut_sampler, vec2<f32>((color.r * 255.0 + 0.5) / 256.0, 0.5)).a;
        let mg = textureSample(curve_lut_tex, lut_sampler, vec2<f32>((color.g * 255.0 + 0.5) / 256.0, 0.5)).a;
        let mb = textureSample(curve_lut_tex, lut_sampler, vec2<f32>((color.b * 255.0 + 0.5) / 256.0, 0.5)).a;
        let cr = textureSample(curve_lut_tex, lut_sampler, vec2<f32>((mr * 255.0 + 0.5) / 256.0, 0.5)).r;
        let cg = textureSample(curve_lut_tex, lut_sampler, vec2<f32>((mg * 255.0 + 0.5) / 256.0, 0.5)).g;
        let cb = textureSample(curve_lut_tex, lut_sampler, vec2<f32>((mb * 255.0 + 0.5) / 256.0, 0.5)).b;
        color = clamp(vec3<f32>(cr, cg, cb), vec3<f32>(0.0), vec3<f32>(1.0));
      }

      // 11. Vignette (-100..100: negative darkens edges, positive lightens)
      let vig = clamp(params.v3.x, -1.0, 1.0);
      if (abs(vig) > 0.001) {
        let d_vec = (in.uv - vec2<f32>(0.5, 0.5)) * vec2<f32>(params.v3.w, 1.0);
        let max_d = length(vec2<f32>(params.v3.w * 0.5, 0.5));
        let dist = clamp(length(d_vec) / max(max_d, 0.0001), 0.0, 1.0);
        let falloff = 0.5 * (1.0 - cos(3.14159265 * dist));
        if (vig < 0.0) {
          let darken = max(0.0, 1.0 + vig * falloff);
          color = clamp(color * darken, vec3<f32>(0.0), vec3<f32>(1.0));
        } else {
          let lighten = clamp(vig * falloff, 0.0, 1.0);
          color = clamp(mix(color, vec3<f32>(1.0), lighten), vec3<f32>(0.0), vec3<f32>(1.0));
        }
      }

      // 12. Clipping Warnings Overlay (J)
      if (params.v6.x > 0.5 && color.r <= 0.004 && color.g <= 0.004 && color.b <= 0.004) {
        color = vec3<f32>(0.15, 0.45, 1.0);
      } else if (params.v6.y > 0.5 && color.r >= 0.996 && color.g >= 0.996 && color.b >= 0.996) {
        color = vec3<f32>(1.0, 0.15, 0.15);
      }

      return vec4<f32>(color, 1.0);
    }
  `;

  function isAvailable() {
    return typeof navigator !== 'undefined' && !!navigator.gpu;
  }

  function normalizeAdjustmentsInput(adjOrOps) {
    const out = {
      exposure: 0,
      contrast: 0,
      highlights: 0,
      shadows: 0,
      whites: 0,
      blacks: 0,
      temperature: 0,
      tint: 0,
      vibrance: 0,
      saturation: 0,
      clarity: 0,
      dehaze: 0,
      vignette: 0,
      hsl: null,
      color_grade: null,
      tone_curve: null,
      showShadowClip: false,
      showHighlightClip: false,
    };

    if (Array.isArray(adjOrOps)) {
      for (const op of adjOrOps) {
        if (!op || !op.tool) continue;
        if (op.tool in out) {
          out[op.tool] = op.value;
        }
      }
    } else if (adjOrOps && typeof adjOrOps === 'object') {
      for (const key of Object.keys(out)) {
        if (key in adjOrOps && adjOrOps[key] !== undefined) {
          out[key] = adjOrOps[key];
        }
      }
    }
    return out;
  }

  function packUniforms(adjOrOps, width = 1, height = 1, targetArray = new Float32Array(UNIFORM_FLOAT_COUNT)) {
    const adj = normalizeAdjustmentsInput(adjOrOps);
    const expNorm = (Number(adj.exposure) || 0) / 100.0;
    const contrastVal = Math.max(-255, Math.min(255, Number(adj.contrast) || 0));
    const contrastFactor = (259.0 * (contrastVal + 255.0)) / (255.0 * (259.0 - contrastVal));

    targetArray[0] = Math.pow(2.0, expNorm);
    targetArray[1] = contrastFactor;
    targetArray[2] = ((Number(adj.highlights) || 0) / 100.0) * (60.0 / 255.0);
    targetArray[3] = ((Number(adj.shadows) || 0) / 100.0) * (60.0 / 255.0);

    targetArray[4] = ((Number(adj.whites) || 0) / 100.0) * (80.0 / 255.0);
    targetArray[5] = ((Number(adj.blacks) || 0) / 100.0) * (80.0 / 255.0);
    targetArray[6] = (Number(adj.temperature) || 0) / 100.0;
    targetArray[7] = (Number(adj.tint) || 0) / 100.0;

    targetArray[8] = (Number(adj.vibrance) || 0) / 100.0;
    targetArray[9] = 1.0 + (Number(adj.saturation) || 0) / 100.0;
    targetArray[10] = (Number(adj.clarity) || 0) / 100.0;
    targetArray[11] = (Number(adj.dehaze) || 0) / 100.0;

    targetArray[12] = (Number(adj.vignette) || 0) / 100.0;
    targetArray[13] = 1.0 / Math.max(1, width);
    targetArray[14] = 1.0 / Math.max(1, height);
    targetArray[15] = Math.max(1, width) / Math.max(1, height);

    const cg = adj.color_grade || {};
    targetArray[16] = (((Number(cg.shadows_h) || 0) % 360) + 360) % 360 / 360.0;
    targetArray[17] = Math.max(0, Math.min(1, (Number(cg.shadows_s) || 0) / 100.0));
    targetArray[18] = (((Number(cg.midtones_h) || 0) % 360) + 360) % 360 / 360.0;
    targetArray[19] = Math.max(0, Math.min(1, (Number(cg.midtones_s) || 0) / 100.0));
    targetArray[20] = (((Number(cg.highlights_h) || 0) % 360) + 360) % 360 / 360.0;
    targetArray[21] = Math.max(0, Math.min(1, (Number(cg.highlights_s) || 0) / 100.0));
    targetArray[22] = Math.max(-1, Math.min(1, (Number(cg.balance) || 0) / 100.0));
    targetArray[23] = 0;

    const tc = adj.tone_curve;
    const hasCurve = tc && typeof ToneCurve !== 'undefined' ? !ToneCurve.isIdentity(tc) : Boolean(tc);
    const hsl = adj.hsl;
    let hasHsl = false;
    if (hsl && typeof hsl === 'object') {
      for (let i = 0; i < 8; i++) {
        const hv = (Number(hsl.h?.[i]) || 0) / 100.0;
        const sv = (Number(hsl.s?.[i]) || 0) / 100.0;
        const lv = (Number(hsl.l?.[i]) || 0) / 100.0;
        if (hv !== 0 || sv !== 0 || lv !== 0) hasHsl = true;
        targetArray[28 + i] = hv;
        targetArray[36 + i] = sv;
        targetArray[44 + i] = lv;
      }
    } else {
      targetArray.fill(0, 28, 52);
    }

    targetArray[24] = adj.showShadowClip ? 1.0 : 0.0;
    targetArray[25] = adj.showHighlightClip ? 1.0 : 0.0;
    targetArray[26] = hasCurve ? 1.0 : 0.0;
    targetArray[27] = hasHsl ? 1.0 : 0.0;

    return targetArray;
  }

  function packCurveLut(toneCurveState, targetBytes = lutUploadBuffer) {
    if (toneCurveState && typeof ToneCurve !== 'undefined' && typeof ToneCurve.buildCombinedLuts === 'function') {
      const luts = ToneCurve.buildCombinedLuts(toneCurveState);
      for (let i = 0; i < 256; i++) {
        const o = i * 4;
        targetBytes[o] = luts.r[i];
        targetBytes[o + 1] = luts.g[i];
        targetBytes[o + 2] = luts.b[i];
        targetBytes[o + 3] = luts.rgb[i];
      }
      return targetBytes;
    }
    for (let i = 0; i < 256; i++) {
      const o = i * 4;
      targetBytes[o] = i;
      targetBytes[o + 1] = i;
      targetBytes[o + 2] = i;
      targetBytes[o + 3] = i;
    }
    return targetBytes;
  }

  function releaseTextures() {
    if (cachedInputTexture) {
      cachedInputTexture.destroy();
      cachedInputTexture = null;
    }
    cachedBindGroup = null;
    cachedWidth = 0;
    cachedHeight = 0;
    lastImageBitmap = null;
  }

  function dispose() {
    releaseTextures();
    if (curveLutTexture) {
      curveLutTexture.destroy();
      curveLutTexture = null;
    }
    if (adjustmentsBuffer) {
      adjustmentsBuffer.destroy();
      adjustmentsBuffer = null;
    }
    linearSampler = null;
    lutSampler = null;
    pipeline = null;
    bindGroupLayout = null;
    canvasContext = null;
    device = null;
    lastCurveSignature = '';
  }

  async function init(canvas) {
    if (!isAvailable() || !canvas) return false;
    if (device && pipeline && canvasContext && canvasContext.canvas === canvas) {
      return true;
    }

    dispose();

    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return false;

      device = await adapter.requestDevice();
      if (device.lost && typeof device.lost.then === 'function') {
        device.lost.then(() => {
          dispose();
        });
      }

      canvasContext = canvas.getContext('webgpu');
      if (!canvasContext) {
        dispose();
        return false;
      }

      const canvasFormat = navigator.gpu.getPreferredCanvasFormat();
      canvasContext.configure({
        device,
        format: canvasFormat,
        alphaMode: 'opaque',
      });

      const shaderModule = device.createShaderModule({
        code: SHADER_CODE,
      });

      bindGroupLayout = device.createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            sampler: { type: 'filtering' },
          },
          {
            binding: 2,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
          },
          {
            binding: 3,
            visibility: GPUShaderStage.FRAGMENT,
            sampler: { type: 'filtering' },
          },
          {
            binding: 4,
            visibility: GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform' },
          },
        ],
      });

      pipeline = device.createRenderPipeline({
        layout: device.createPipelineLayout({
          bindGroupLayouts: [bindGroupLayout],
        }),
        vertex: {
          module: shaderModule,
          entryPoint: 'vs_main',
        },
        fragment: {
          module: shaderModule,
          entryPoint: 'fs_main',
          targets: [{ format: canvasFormat }],
        },
        primitive: {
          topology: 'triangle-list',
        },
      });

      linearSampler = device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      });

      lutSampler = device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      });

      curveLutTexture = device.createTexture({
        size: [256, 1, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      packCurveLut(null, lutUploadBuffer);
      device.queue.writeTexture(
        { texture: curveLutTexture },
        lutUploadBuffer,
        { bytesPerRow: 256 * 4, rowsPerImage: 1 },
        [256, 1, 1]
      );
      lastCurveSignature = 'identity';

      adjustmentsBuffer = device.createBuffer({
        size: UNIFORM_FLOAT_COUNT * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });

      return true;
    } catch (e) {
      console.error('Failed to initialize WebGPU renderer', e);
      dispose();
      return false;
    }
  }

  async function render(imageBitmap, adjustments = {}) {
    if (!device || !pipeline || !canvasContext) {
      throw new Error('GPURenderer not initialized');
    }
    if (!imageBitmap || imageBitmap.width <= 0 || imageBitmap.height <= 0) {
      return;
    }

    const { width, height } = imageBitmap;
    if (canvasContext.canvas.width !== width || canvasContext.canvas.height !== height) {
      canvasContext.canvas.width = width;
      canvasContext.canvas.height = height;
    }

    const sizeChanged = width !== cachedWidth || height !== cachedHeight || !cachedInputTexture || !cachedBindGroup;
    if (sizeChanged) {
      releaseTextures();
      cachedWidth = width;
      cachedHeight = height;

      cachedInputTexture = device.createTexture({
        size: [width, height, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });

      cachedBindGroup = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [
          { binding: 0, resource: cachedInputTexture.createView() },
          { binding: 1, resource: linearSampler },
          { binding: 2, resource: curveLutTexture.createView() },
          { binding: 3, resource: lutSampler },
          { binding: 4, resource: { buffer: adjustmentsBuffer } },
        ],
      });
    }

    if (sizeChanged || imageBitmap !== lastImageBitmap) {
      device.queue.copyExternalImageToTexture(
        { source: imageBitmap },
        { texture: cachedInputTexture },
        [width, height]
      );
      lastImageBitmap = imageBitmap;
    }

    const normalized = normalizeAdjustmentsInput(adjustments);
    const curveSig = normalized.tone_curve ? JSON.stringify(normalized.tone_curve) : 'identity';
    if (curveSig !== lastCurveSignature) {
      packCurveLut(normalized.tone_curve, lutUploadBuffer);
      device.queue.writeTexture(
        { texture: curveLutTexture },
        lutUploadBuffer,
        { bytesPerRow: 256 * 4, rowsPerImage: 1 },
        [256, 1, 1]
      );
      lastCurveSignature = curveSig;
    }

    packUniforms(normalized, width, height, uniformData);
    device.queue.writeBuffer(adjustmentsBuffer, 0, uniformData);

    const commandEncoder = device.createCommandEncoder();
    const renderPass = commandEncoder.beginRenderPass({
      colorAttachments: [
        {
          view: canvasContext.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    });
    renderPass.setPipeline(pipeline);
    renderPass.setBindGroup(0, cachedBindGroup);
    renderPass.draw(3);
    renderPass.end();

    device.queue.submit([commandEncoder.finish()]);
  }

  return {
    isAvailable,
    init,
    render,
    dispose,
    isInitialized: () => Boolean(device && pipeline && canvasContext),
    packUniforms,
    packCurveLut,
    normalizeAdjustmentsInput,
  };
})();

if (typeof window !== 'undefined') {
  window.GPURenderer = GPURenderer;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = GPURenderer;
}
