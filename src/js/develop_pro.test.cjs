const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadModuleCode(filename) {
  return fs.readFileSync(path.join(__dirname, filename), 'utf8');
}

function createFakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

function createMockDom() {
  const elementsById = new Map();
  const docListeners = new Map();

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach(c => set.add(c)),
      remove: (...cls) => cls.forEach(c => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains: (c) => set.has(c),
      _set: set,
    };
  }

  function makeElement(tagName = 'div', id = '') {
    const listeners = new Map();
    const attrs = new Map();
    const children = [];
    const el = {
      tagName: tagName.toUpperCase(),
      id,
      className: '',
      classList: makeClassList(),
      style: {},
      dataset: {},
      children,
      value: '0',
      min: '-100',
      max: '100',
      step: '1',
      clientWidth: 1000,
      clientHeight: 800,
      naturalWidth: 2000,
      naturalHeight: 1600,
      width: 244,
      height: 170,
      offsetLeft: 0,
      offsetTop: 0,
      offsetWidth: 64,
      scrollLeft: 0,
      src: '',
      parentElement: null,
      _textContent: '',
      get textContent() { return this._textContent; },
      set textContent(v) {
        this._textContent = String(v ?? '');
        if (v === '') children.length = 0;
      },
      get innerHTML() { return ''; },
      set innerHTML(v) {
        if (v === '') children.length = 0;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'src') el.src = String(v);
      },
      getAttribute(k) {
        if (k === 'src') return el.src || null;
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === 'src') el.src = '';
      },
      appendChild(child) {
        if (child && typeof child === 'object') {
          child.parentElement = el;
          children.push(child);
        }
        return child;
      },
      insertBefore(newNode, refNode) {
        const existingIdx = children.indexOf(newNode);
        if (existingIdx >= 0) children.splice(existingIdx, 1);
        newNode.parentElement = el;
        if (!refNode) {
          children.push(newNode);
        } else {
          const refIdx = children.indexOf(refNode);
          if (refIdx >= 0) children.splice(refIdx, 0, newNode);
          else children.push(newNode);
        }
        return newNode;
      },
      remove() {
        if (el.parentElement) {
          const idx = el.parentElement.children.indexOf(el);
          if (idx >= 0) el.parentElement.children.splice(idx, 1);
          el.parentElement = null;
        }
      },
      querySelector(sel) {
        if (sel.startsWith('.')) {
          const cls = sel.slice(1);
          for (const ch of children) {
            if (ch.className && ch.className.split(/\s+/).includes(cls)) return ch;
            if (typeof ch.querySelector === 'function') {
              const found = ch.querySelector(sel);
              if (found) return found;
            }
          }
        }
        return null;
      },
      querySelectorAll() { return []; },
      closest(sel) {
        if (sel.startsWith('.')) {
          const cls = sel.slice(1);
          let cur = el;
          while (cur) {
            if (cur.className && cur.className.split(/\s+/).includes(cls)) return cur;
            cur = cur.parentElement;
          }
        }
        return null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        const set = listeners.get(ev.type);
        if (set) {
          for (const fn of set) fn(ev);
        }
      },
      focus() {},
      select() {},
      pause() {},
      scrollTo() {},
      getBoundingClientRect() {
        return { left: 0, top: 0, width: el.clientWidth || 1000, height: el.clientHeight || 800 };
      },
      getContext() {
        return {
          clearRect: () => {},
          fillRect: () => {},
          beginPath: () => {},
          moveTo: () => {},
          lineTo: () => {},
          closePath: () => {},
          fill: () => {},
          stroke: () => {},
          arc: () => {},
          setLineDash: () => {},
          drawImage: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(16) }),
          putImageData: () => {},
        };
      },
    };
    if (id) elementsById.set(id, el);
    return el;
  }

  const document = {
    activeElement: null,
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    ensureId(id, tag = 'div') {
      return elementsById.get(id) || makeElement(tag, id);
    },
    createElement(tag) {
      return makeElement(tag);
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text) };
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    _docListeners: docListeners,
  };

  return { document, makeElement };
}

describe('Develop Pro Modules Test Suite', () => {
  describe('ToneCurve Spline & LUT Generation', () => {
    const ctx = { window: {}, module: { exports: {} } };
    vm.runInNewContext(loadModuleCode('tone-curve.js'), ctx);
    const ToneCurve = ctx.window.ToneCurve;

    it('should produce identity 256-entry LUT for default curve', () => {
      const state = ToneCurve.createDefaultState();
      assert.strictEqual(ToneCurve.isIdentity(state), true);
      const lut = ToneCurve.buildLut(state.rgb);
      assert.strictEqual(lut.length, 256);
      assert.strictEqual(lut[0], 0);
      assert.strictEqual(lut[128], 128);
      assert.strictEqual(lut[255], 255);
    });

    it('should preserve monotonicity and exact control points for S-curve', () => {
      const pts = [[0, 0], [64, 44], [192, 212], [255, 255]];
      const lut = ToneCurve.buildLut(pts);
      assert.strictEqual(lut[0], 0);
      assert.strictEqual(lut[64], 44);
      assert.strictEqual(lut[192], 212);
      assert.strictEqual(lut[255], 255);
      for (let i = 1; i < 256; i++) {
        assert.ok(lut[i] >= lut[i - 1], `LUT must be monotone at ${i}: ${lut[i - 1]} -> ${lut[i]}`);
      }
    });

    it('should clamp and sort malformed points cleanly', () => {
      const normalized = ToneCurve.normalizePoints([[200, 300], [50, -20]]);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(normalized)), [[0, 0], [50, 0], [200, 255], [255, 255]]);
    });
  });

  describe('DevelopPresets & Serialization', () => {
    it('should include all 6 Pro presets and guard against prototype pollution', () => {
      const storage = createFakeStorage();
      const ctx = { window: {}, localStorage: storage, module: { exports: {} } };
      vm.runInNewContext(loadModuleCode('develop-presets.js'), ctx);
      const DevelopPresets = ctx.window.DevelopPresets;

      const builtins = DevelopPresets.getBuiltinPresets();
      const names = builtins.map(p => p.name);
      assert.ok(names.includes('Portra Warm'));
      assert.ok(names.includes('Cinema Teal & Orange'));
      assert.ok(names.includes('Matte Moody'));
      assert.ok(names.includes('Crisp B&W'));
      assert.ok(names.includes('High-Key'));
      assert.ok(names.includes('Landscape Punch'));

      const bad = DevelopPresets.saveUserPreset('__proto__', [{ tool: 'exposure', value: 50 }]);
      assert.strictEqual(bad.ok, false);

      const good = DevelopPresets.saveUserPreset('Warm Look', [
        { tool: 'exposure', value: 25 },
        { tool: 'crop', value: { x: 0, y: 0, width: 100, height: 100 } },
      ]);
      assert.strictEqual(good.ok, true);
      const loaded = DevelopPresets.loadUserPresets();
      assert.strictEqual(loaded['Warm Look'].operations.length, 1);
      assert.strictEqual(loaded['Warm Look'].operations[0].tool, 'exposure');
    });
  });

  describe('GPURenderer Full-Screen Render Pass & Uniform Packing', () => {
    it('should normalize uniforms /100 and render via render pass without copyTextureToTexture', async () => {
      const toneCurveCode = loadModuleCode('tone-curve.js');
      const gpuCode = loadModuleCode('gpu-renderer.js');

      const submittedBuffers = [];
      let renderPassCalls = 0;
      let drawVertexCount = 0;
      let copyTextureCalls = 0;
      let configuredAlphaMode = '';
      let configuredFormat = '';

      const fakeContext = {
        canvas: { width: 0, height: 0 },
        configure: (cfg) => {
          configuredAlphaMode = cfg.alphaMode;
          configuredFormat = cfg.format;
        },
        getCurrentTexture: () => ({
          createView: () => ({}),
        }),
      };

      const fakeDevice = {
        lost: new Promise(() => {}),
        createShaderModule: () => ({}),
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        createRenderPipeline: () => ({}),
        createSampler: () => ({}),
        createTexture: () => ({ createView: () => ({}), destroy: () => {} }),
        createBuffer: () => ({ destroy: () => {} }),
        createBindGroup: () => ({}),
        queue: {
          writeTexture: () => {},
          writeBuffer: (_buf, _offset, data) => submittedBuffers.push(new Float32Array(data)),
          copyExternalImageToTexture: () => {},
          submit: () => {},
        },
        createCommandEncoder: () => ({
          beginRenderPass: () => ({
            setPipeline: () => {},
            setBindGroup: () => {},
            draw: (n) => { renderPassCalls++; drawVertexCount = n; },
            end: () => {},
          }),
          copyTextureToTexture: () => { copyTextureCalls++; },
          finish: () => ({}),
        }),
      };

      const ctx = {
        window: {},
        navigator: {
          gpu: {
            getPreferredCanvasFormat: () => 'bgra8unorm',
            requestAdapter: async () => ({ requestDevice: async () => fakeDevice }),
          },
        },
        GPUShaderStage: { FRAGMENT: 2 },
        GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8 },
        GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 },
        module: { exports: {} },
      };

      vm.runInNewContext(toneCurveCode, ctx);
      ctx.ToneCurve = ctx.window.ToneCurve;
      vm.runInNewContext(gpuCode, ctx);

      const gpu = ctx.window.GPURenderer;
      const fakeCanvas = {
        width: 0,
        height: 0,
        getContext: (kind) => (kind === 'webgpu' ? fakeContext : null),
      };
      fakeContext.canvas = fakeCanvas;

      const ok = await gpu.init(fakeCanvas);
      assert.strictEqual(ok, true);
      assert.strictEqual(configuredFormat, 'bgra8unorm');
      assert.strictEqual(configuredAlphaMode, 'opaque');

      await gpu.render({ width: 800, height: 600 }, {
        exposure: 100,
        saturation: -50,
        vignette: -50,
        showShadowClip: true,
        hsl: { h: [50, 0, 0, 0, 0, 0, 0, 0], s: [20, 0, 0, 0, 0, 0, 0, 0], l: [0, 0, 0, 0, 0, 0, 0, 0] },
      });

      assert.strictEqual(renderPassCalls, 1);
      assert.strictEqual(drawVertexCount, 3);
      assert.strictEqual(copyTextureCalls, 0);

      const u = submittedBuffers[submittedBuffers.length - 1];
      assert.strictEqual(u[0], 2); // 2^(100/100) = 2.0
      assert.strictEqual(u[9], 0.5); // 1 + (-50/100) = 0.5
      assert.strictEqual(u[12], -0.5); // vignette -50/100 = -0.5
      assert.strictEqual(u[24], 1); // showShadowClip = 1
      assert.ok(Math.abs(u[28] - 0.5) < 1e-6); // hsl.h[0] = 50/100
    });
  });

  describe('Editor Crop Aspect-Lock & Esc Drag Cleanup', () => {
    it('should keep opposite edges anchored on nw, sw, n, s resize with locked aspect ratio', () => {
      const ctx = {
        window: {},
        document: {
          querySelectorAll: () => [],
          getElementById: () => null,
        },
        module: { exports: {} },
      };
      vm.runInNewContext(loadModuleCode('editor.js'), ctx);
      const { computeResizedCropBox } = ctx.window.Editor;

      const startBox = { left: 100, top: 100, width: 300, height: 200 }; // ratio 1.5
      const rightAnchor = startBox.left + startBox.width;
      const bottomAnchor = startBox.top + startBox.height;

      const nw = computeResizedCropBox('nw', startBox, 30, 20, 1000, 800, '1.5');
      assert.ok(Math.abs((nw.left + nw.width) - rightAnchor) < 1e-6, 'nw must anchor right edge');
      assert.ok(Math.abs((nw.top + nw.height) - bottomAnchor) < 1e-6, 'nw must anchor bottom edge');
      assert.ok(Math.abs(nw.width / nw.height - 1.5) < 1e-6, 'nw must preserve 1.5 aspect');

      const sw = computeResizedCropBox('sw', startBox, 45, -10, 1000, 800, '1.5');
      assert.ok(Math.abs((sw.left + sw.width) - rightAnchor) < 1e-6, 'sw must anchor right edge');
      assert.ok(Math.abs(sw.top - startBox.top) < 1e-6, 'sw must anchor top edge');

      const n = computeResizedCropBox('n', startBox, 0, 20, 1000, 800, '1.5');
      assert.ok(Math.abs((n.top + n.height) - bottomAnchor) < 1e-6, 'n must anchor bottom edge');
      assert.ok(Math.abs(n.left - startBox.left) < 1e-6, 'n must anchor left edge');
    });

    it('should clean up document drag listeners when cancelCrop is called mid-drag', () => {
      const { document } = createMockDom();
      const box = document.ensureId('crop-box');
      const img = document.ensureId('editor-image', 'img');
      img.clientWidth = 800;
      img.clientHeight = 600;
      document.ensureId('editor-canvas-wrapper');
      document.ensureId('crop-ratio-toolbar');
      document.ensureId('btn-crop-tool');

      const ctx = {
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        document,
        requestAnimationFrame: (fn) => { fn(); return 1; },
        cancelAnimationFrame: () => {},
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        Utils: { toast: () => {}, el: () => document.createElement('div'), assetUrl: (p) => p },
        API: { loadFullImage: async (p) => p, applyEdit: async (p) => p },
        App: { switchView: () => {} },
        Gallery: { getFilteredImages: () => [], getAllImages: () => [] },
        DevelopPresets: (() => {
          const pCtx = { window: {}, localStorage: createFakeStorage(), module: { exports: {} } };
          vm.runInNewContext(loadModuleCode('develop-presets.js'), pCtx);
          return pCtx.window.DevelopPresets;
        })(),
        ToneCurve: (() => {
          const tCtx = { window: {}, module: { exports: {} } };
          vm.runInNewContext(loadModuleCode('tone-curve.js'), tCtx);
          return tCtx.window.ToneCurve;
        })(),
        GPURenderer: { isAvailable: () => false },
        module: { exports: {} },
      };

      vm.runInNewContext(loadModuleCode('editor.js'), ctx);
      const Editor = ctx.window.Editor;
      Editor.init();

      // Simulate mousedown on crop box -> attaches mousemove & mouseup on document
      box.dispatchEvent({
        type: 'mousedown',
        target: box,
        clientX: 200,
        clientY: 200,
        preventDefault: () => {},
      });

      assert.strictEqual(document._docListeners.get('mousemove')?.size || 0, 1);
      assert.strictEqual(document._docListeners.get('mouseup')?.size || 0, 1);

      // Press Esc -> cancelCrop() must detach both listeners immediately
      Editor.cancelCrop();
      assert.strictEqual(document._docListeners.get('mousemove')?.size || 0, 0);
      assert.strictEqual(document._docListeners.get('mouseup')?.size || 0, 0);
    });
  });

  describe('Viewer 1:1 Zoom, Cursor Pan, Clamping & Fallback Resolution', () => {
    const vCtx = { window: {}, module: { exports: {} } };
    vm.runInNewContext(loadModuleCode('viewer.js'), vCtx);
    const Viewer = vCtx.window.Viewer;

    it('should compute accurate 1:1 scale for small and large images', () => {
      // Small 800x600 image inside 1920x1080 viewport -> already 1:1 at scale 1
      const smallScale = Viewer.computeViewerZoomScale('100', 1920, 1080, 800, 600, 800, 600);
      assert.strictEqual(smallScale, 1);

      // Large 3000x2000 image fitted to 1200x800 -> 100% is 3000/1200 = 2.5
      const largeScale = Viewer.computeViewerZoomScale('100', 1920, 1080, 3000, 2000, 1200, 800);
      assert.strictEqual(largeScale, 2.5);
    });

    it('should center zoom on cursor and clamp pan on zoom-out', () => {
      const pan = Viewer.computeCursorZoomPan(700, 500, 500, 400, 1, 2, 0, 0);
      assert.strictEqual(pan.panX, -200);
      assert.strictEqual(pan.panY, -100);

      const clamped = Viewer.clampViewerPan(-900, 900, 1000, 800, 1.2, 1000, 800);
      assert.strictEqual(clamped.panX, -100);
      assert.strictEqual(clamped.panY, 80);
    });

    it('should resolve images absent from filteredList using allList or single-item fallback', () => {
      const target = { path: '/map/photo.jpg' };
      const filtered = [{ path: '/other/1.jpg' }, { path: '/other/2.jpg' }];
      const all = [{ path: '/other/1.jpg' }, target];

      const fromAll = Viewer.resolveViewerListAndIndex(target, filtered, all);
      assert.strictEqual(fromAll.index, 1);
      assert.strictEqual(fromAll.list[1].path, '/map/photo.jpg');

      const isolated = Viewer.resolveViewerListAndIndex(target, filtered, []);
      assert.strictEqual(isolated.index, 0);
      assert.strictEqual(isolated.list[0].path, '/map/photo.jpg');
    });
  });

  describe('Filmstrip Pooling & In-Place Updates', () => {
    it('should reuse DOM nodes across step updates and call Viewer.goTo on click', () => {
      const { document } = createMockDom();
      const container = document.ensureId('filmstrip-container');
      const viewerEl = document.ensureId('fullscreen-viewer');
      const goToCalls = [];
      const openCalls = [];

      const ctx = {
        window: {},
        document,
        setTimeout: () => 1,
        clearTimeout: () => {},
        Utils: { assetUrl: (p) => `asset://localhost/${p}` },
        API: { getThumbnail: async (p) => p },
        Viewer: {
          goTo: (idx) => goToCalls.push(idx),
          open: (img) => openCalls.push(img),
        },
        module: { exports: {} },
      };

      vm.runInNewContext(loadModuleCode('filmstrip.js'), ctx);
      const Filmstrip = ctx.window.Filmstrip;
      Filmstrip.init();

      const imgs = [
        { path: '/a.jpg', filename: 'a.jpg', thumbnail: '/t/a.jpg', rating: 3, flag_status: 'picked', color_label: 'red' },
        { path: '/b.jpg', filename: 'b.jpg', thumbnail: '/t/b.jpg', rating: 0, flag_status: '', color_label: '' },
        { path: '/c.jpg', filename: 'c.jpg', thumbnail: '/t/c.jpg', rating: 5, flag_status: 'rejected', color_label: 'blue' },
      ];

      Filmstrip.update(imgs, 0);
      assert.strictEqual(container.children.length, 3);
      const firstNodeRef = container.children[0];
      const secondNodeRef = container.children[1];
      assert.ok(firstNodeRef.classList.contains('active'));

      // Step to index 1 -> nodes must be reused (exact same object references!)
      Filmstrip.update(imgs, 1);
      assert.strictEqual(container.children[0], firstNodeRef);
      assert.strictEqual(container.children[1], secondNodeRef);
      assert.strictEqual(firstNodeRef.classList.contains('active'), false);
      assert.strictEqual(secondNodeRef.classList.contains('active'), true);

      // Click third node -> must call Viewer.goTo(2), not Viewer.open
      container.dispatchEvent({
        type: 'click',
        target: container.children[2],
      });
      assert.deepStrictEqual(goToCalls, [2]);
      assert.strictEqual(openCalls.length, 0);
      assert.ok(viewerEl);
    });
  });

  describe('CompareMode Drag Threshold & Selective Pane Reload', () => {
    it('should detect drag threshold and only reload the changed pane on step', async () => {
      const { document } = createMockDom();
      const winListeners = new Map();
      const viewer = document.ensureId('compare-viewer');
      const leftPane = document.ensureId('compare-left-pane');
      const rightPane = document.ensureId('compare-right-pane');
      const leftImg = document.ensureId('compare-left-img', 'img');
      const rightImg = document.ensureId('compare-right-img', 'img');
      document.ensureId('compare-left-info');
      document.ensureId('compare-right-info');
      leftPane.appendChild(leftImg);
      rightPane.appendChild(rightImg);

      const loadCalls = [];
      const ctx = {
        window: {
          addEventListener: (t, fn) => {
            if (!winListeners.has(t)) winListeners.set(t, new Set());
            winListeners.get(t).add(fn);
          },
        },
        document,
        requestAnimationFrame: (fn) => { fn(); return 1; },
        cancelAnimationFrame: () => {},
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        Utils: { assetUrl: (p) => `asset://localhost/${p}`, toast: () => {} },
        API: {
          loadFullImage: async (p) => {
            loadCalls.push(p);
            return p;
          },
        },
        module: { exports: {} },
      };

      vm.runInNewContext(loadModuleCode('compare.js'), ctx);
      const CompareMode = ctx.window.CompareMode;
      assert.strictEqual(CompareMode.isDragGesture(10, 10, 11, 11), false);
      assert.strictEqual(CompareMode.isDragGesture(10, 10, 20, 10), true);

      CompareMode.init();
      const list = [
        { path: '/1.jpg', filename: '1.jpg', rating: 0 },
        { path: '/2.jpg', filename: '2.jpg', rating: 0 },
        { path: '/3.jpg', filename: '3.jpg', rating: 0 },
      ];
      CompareMode.open(list, '/1.jpg', '/2.jpg');
      await new Promise(r => setTimeout(r, 10));
      assert.deepStrictEqual(loadCalls, ['/1.jpg', '/2.jpg']);
      loadCalls.length = 0;

      // Press ArrowRight -> activePane is 'right', so ONLY right pane (/3.jpg) reloads!
      for (const fn of winListeners.get('keydown') || []) {
        fn({ key: 'ArrowRight', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, preventDefault: () => {} });
      }
      await new Promise(r => setTimeout(r, 10));
      assert.deepStrictEqual(loadCalls, ['/3.jpg']);
      assert.ok(!viewer.classList.contains('hidden'));
    });
  });

  describe('Slideshow Timer Sequencing on Slow RAW Decode', () => {
    it('should schedule next slide timeout only after tempImg.onload fires', async () => {
      const { document } = createMockDom();
      const overlay = document.ensureId('slideshow-overlay');
      document.ensureId('slideshow-image', 'img');
      document.ensureId('slideshow-pause', 'button');

      const timeouts = [];
      let resolveDecode;
      const decodePromise = new Promise(res => { resolveDecode = res; });
      const createdTempImgs = [];

      function FakeImage() {
        const img = { onload: null, onerror: null, _src: '' };
        Object.defineProperty(img, 'src', {
          set(v) { img._src = v; },
          get() { return img._src; },
        });
        createdTempImgs.push(img);
        return img;
      }

      const ctx = {
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        document,
        Image: FakeImage,
        setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
        clearTimeout: () => {},
        Utils: { assetUrl: (p) => `asset://localhost/${p}`, toast: () => {} },
        API: { loadFullImage: () => decodePromise },
        Gallery: {
          getFilteredImages: () => [{ path: '/raw1.cr2', is_video: false }, { path: '/raw2.cr2', is_video: false }],
          getSelectedImages: () => [],
        },
        Logger: { error: () => {} },
        module: { exports: {} },
      };

      vm.runInNewContext(loadModuleCode('slideshow.js'), ctx);
      const Slideshow = ctx.window.Slideshow;
      Slideshow.init();
      Slideshow.start();

      // While RAW decode is still pending, NO timer should be scheduled!
      assert.strictEqual(timeouts.length, 0);
      assert.strictEqual(overlay.classList.contains('hidden'), false);

      resolveDecode('/cache/raw1.jpg');
      await new Promise(r => setImmediate(r));
      assert.strictEqual(createdTempImgs.length, 1);
      // Still waiting for Image decode (onload) -> NO timer yet!
      assert.strictEqual(timeouts.length, 0);

      createdTempImgs[0].onload();
      assert.strictEqual(timeouts.length, 1);
      assert.strictEqual(timeouts[0].ms, 4000);
    });
  });

  describe('Integration Fixes Verification', () => {
    it('should use Lightroom negative vignette polarity in presets and matching shader order', () => {
      const storage = createFakeStorage();
      const ctx = { window: {}, localStorage: storage, module: { exports: {} } };
      vm.runInNewContext(loadModuleCode('develop-presets.js'), ctx);
      const DevelopPresets = ctx.window.DevelopPresets;

      const cinema = DevelopPresets.findBuiltinPreset('cinema_teal_orange');
      const matte = DevelopPresets.findBuiltinPreset('matte_moody');
      assert.strictEqual(cinema.operations.find(o => o.tool === 'vignette')?.value, -22);
      assert.strictEqual(matte.operations.find(o => o.tool === 'vignette')?.value, -30);

      const gpuCode = loadModuleCode('gpu-renderer.js');
      assert.ok(gpuCode.includes('if (vig < 0.0)'), 'GPU vignette must branch on negative vig');
      const masterIdx = gpuCode.indexOf(').a;');
      const redIdx = gpuCode.indexOf(').r;');
      assert.ok(masterIdx > 0 && redIdx > masterIdx, 'GPU tone curve must sample master RGB (.a) before R/G/B');
    });

    it('should include preview ref_width/ref_height in cropRect and sync copyEdits to Gallery/localStorage', async () => {
      const { document } = createMockDom();
      const storage = createFakeStorage();
      const img = document.ensureId('editor-image', 'img');
      img.clientWidth = 1000;
      img.clientHeight = 800;
      img.naturalWidth = 2000;
      img.naturalHeight = 1600;
      document.ensureId('editor-canvas-wrapper');
      document.ensureId('crop-ratio-toolbar');
      document.ensureId('btn-crop-tool');
      document.ensureId('crop-box');

      const savedCalls = [];
      const galleryClipCalls = [];
      const ctx = {
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        document,
        localStorage: storage,
        requestAnimationFrame: (fn) => { fn(); return 1; },
        cancelAnimationFrame: () => {},
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        Utils: { toast: () => {}, el: () => document.createElement('div'), assetUrl: (p) => p },
        API: {
          loadFullImage: async (p) => p,
          applyEdit: async (p) => p,
          openSaveDialog: async () => '/out/cropped.jpg',
          saveCroppedEditedImage: async (pathArg, cropRect, ops, out, q) => {
            savedCalls.push({ pathArg, cropRect, ops, out, q });
            return out;
          },
          saveDevelopSettings: async () => {},
        },
        App: { switchView: () => {} },
        Gallery: {
          getFilteredImages: () => [],
          getAllImages: () => [],
          setDevelopClipboard: (json) => galleryClipCalls.push(json),
        },
        DevelopPresets: (() => {
          const pCtx = { window: {}, localStorage: storage, module: { exports: {} } };
          vm.runInNewContext(loadModuleCode('develop-presets.js'), pCtx);
          return pCtx.window.DevelopPresets;
        })(),
        ToneCurve: (() => {
          const tCtx = { window: {}, module: { exports: {} } };
          vm.runInNewContext(loadModuleCode('tone-curve.js'), tCtx);
          return tCtx.window.ToneCurve;
        })(),
        GPURenderer: { isAvailable: () => false },
        module: { exports: {} },
      };

      vm.runInNewContext(loadModuleCode('editor.js'), ctx);
      const Editor = ctx.window.Editor;
      Editor.init();
      await Editor.open({ path: '/photos/raw.jpg', filename: 'raw.jpg', develop_settings: '' });

      document.getElementById('btn-crop-tool').dispatchEvent({ type: 'click' });
      Editor.confirmCrop();
      await Editor.saveImage();

      assert.strictEqual(savedCalls.length, 1);
      assert.strictEqual(savedCalls[0].cropRect.ref_width, 2000);
      assert.strictEqual(savedCalls[0].cropRect.ref_height, 1600);
      assert.ok(savedCalls[0].cropRect.width > 0 && savedCalls[0].cropRect.height > 0);

      Editor.copyEdits();
      const storedClip = storage.getItem('wiphoto_develop_clipboard');
      assert.ok(storedClip, 'copyEdits must persist wiphoto_develop_clipboard in localStorage');
      assert.strictEqual(galleryClipCalls.length, 1);
      assert.strictEqual(galleryClipCalls[0], storedClip);
    });

    it('should forward optional stripExif in API.exportFiles', async () => {
      const invokeCalls = [];
      const ctx = {
        window: {
          __TAURI__: {
            core: { invoke: async (cmd, args) => { invokeCalls.push({ cmd, args }); return 1; } },
            event: { listen: async () => () => {} },
            dialog: { open: async () => null, save: async () => null, message: async () => {}, ask: async () => false },
          },
        },
        module: { exports: {} },
      };
      vm.runInNewContext(loadModuleCode('api.js'), ctx);
      const API = ctx.window.API;

      await API.exportFiles(['/a.jpg'], '/out', 'jpeg', 90, 1920, 1080, 'wm', true);
      await API.exportFiles(['/a.jpg'], '/out', 'jpeg', 90);
      assert.strictEqual(invokeCalls[0].cmd, 'export_files');
      assert.strictEqual(invokeCalls[0].args.stripExif, true);
      assert.strictEqual(invokeCalls[1].args.stripExif, null);
    });
  });
});
