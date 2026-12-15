// ═══ Editor (Develop Module) ═══

const Editor = (() => {
  let isInitialized = false;
  let currentImage = null;
  let operations = [];
  let historyStack = [];
  let historyIndex = -1;
  const MAX_HISTORY = 50;

  let updateTimer = null;
  let previewSeq = 0;

  // Before/After & Split-Wipe
  let beforeAfterMode = 'none'; // 'none' | 'before' | 'wipe'
  let wipePercent = 50;
  let beforeImageUrl = '';

  // WebGPU + Bitmap Cache
  let gpuSourceBitmap = null;
  let gpuInitAttempted = false;
  let gpuRafId = null;
  let histThrottleTimer = null;

  // Clipping Warning
  let showShadowClip = false;
  let showHighlightClip = false;

  // Editor Zoom & Pan
  let editorZoom = 1;
  let editorZoomMode = 'fit'; // 'fit' | '100' | 'custom'
  let editorPanX = 0;
  let editorPanY = 0;
  let isEditorPanning = false;
  let editorPanStartX = 0;
  let editorPanStartY = 0;

  // Crop & Straighten State
  let activeCropRect = null;
  let _isCropActive = false;
  let cropRatio = 'free';
  let cropBox = { left: 0, top: 0, width: 0, height: 0 };
  let cropRafId = null;
  let activeDragCleanup = null;

  // Tone Curve, HSL, Color Grading State
  let toneCurveWidget = null;
  let activeHslIndex = 0;
  const HSL_NAMES = ['Красный', 'Оранжевый', 'Жёлтый', 'Зелёный', 'Аква', 'Синий', 'Фиолетовый', 'Пурпурный'];
  let activeCgZone = 'shadows'; // 'shadows' | 'midtones' | 'highlights'
  const CG_ZONE_NAMES = { shadows: 'Тени', midtones: 'Полутона', highlights: 'Света' };

  // Clipboard & Previous Edits
  let clipboardSettings = null;
  let previousPhotoSettings = null;

  // Offscreen Histogram Buffers
  let sampleCanvas = null;
  let sampleCtx = null;
  const rHist = new Uint32Array(256);
  const gHist = new Uint32Array(256);
  const bHist = new Uint32Array(256);
  const lHist = new Uint32Array(256);

  const GPU_LIVE_TOOLS = new Set([
    'exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks',
    'temperature', 'tint', 'vibrance', 'saturation', 'clarity', 'dehaze',
    'vignette', 'tone_curve', 'hsl', 'color_grade',
  ]);
  const GEOMETRY_TOOLS = ['rotate', 'flip_h', 'flip_v', 'straighten'];

  // ─── Pure Crop Resize Helper (Testable) ───
  function computeResizedCropBox(type, startBox, dx, dy, boundsW, boundsH, ratioStr) {
    const MIN_SIZE = 20;
    const maxW = Math.max(MIN_SIZE, boundsW);
    const maxH = Math.max(MIN_SIZE, boundsH);

    const startLeft = startBox.left;
    const startTop = startBox.top;
    const startWidth = startBox.width;
    const startHeight = startBox.height;
    const rightEdge = startLeft + startWidth;
    const bottomEdge = startTop + startHeight;

    let newLeft = startLeft;
    let newTop = startTop;
    let newWidth = startWidth;
    let newHeight = startHeight;

    if (type.includes('n')) {
      const potentialTop = Math.max(0, Math.min(startTop + dy, bottomEdge - MIN_SIZE));
      newTop = potentialTop;
      newHeight = bottomEdge - potentialTop;
    }
    if (type.includes('s')) {
      newHeight = Math.max(MIN_SIZE, Math.min(startHeight + dy, maxH - startTop));
    }
    if (type.includes('w')) {
      const potentialLeft = Math.max(0, Math.min(startLeft + dx, rightEdge - MIN_SIZE));
      newLeft = potentialLeft;
      newWidth = rightEdge - potentialLeft;
    }
    if (type.includes('e')) {
      newWidth = Math.max(MIN_SIZE, Math.min(startWidth + dx, maxW - startLeft));
    }

    const ratio = ratioStr && ratioStr !== 'free' ? parseFloat(ratioStr) : 0;
    if (ratio && isFinite(ratio) && ratio > 0) {
      const isVerticalEdge = type === 'n' || type === 's';
      if (isVerticalEdge) {
        newWidth = newHeight * ratio;
        if (newLeft + newWidth > maxW) {
          newWidth = maxW - newLeft;
          newHeight = newWidth / ratio;
          if (type === 'n') {
            newTop = bottomEdge - newHeight;
          }
        }
      } else {
        newHeight = newWidth / ratio;

        if (type.includes('n')) {
          newTop = bottomEdge - newHeight;
          if (newTop < 0) {
            newTop = 0;
            newHeight = bottomEdge;
            newWidth = newHeight * ratio;
          }
        } else {
          if (newTop + newHeight > maxH) {
            newHeight = maxH - newTop;
            newWidth = newHeight * ratio;
          }
        }

        if (type.includes('w')) {
          newLeft = rightEdge - newWidth;
          if (newLeft < 0) {
            newLeft = 0;
            newWidth = rightEdge;
            newHeight = newWidth / ratio;
            if (type.includes('n')) {
              newTop = bottomEdge - newHeight;
            }
          }
        } else if (newLeft + newWidth > maxW) {
          newWidth = maxW - newLeft;
          newHeight = newWidth / ratio;
          if (type.includes('n')) {
            newTop = bottomEdge - newHeight;
          }
        }
      }

      if (newWidth < MIN_SIZE) {
        newWidth = MIN_SIZE;
        newHeight = newWidth / ratio;
        if (type.includes('w')) newLeft = rightEdge - newWidth;
        if (type.includes('n')) newTop = bottomEdge - newHeight;
      }
      if (newHeight < MIN_SIZE) {
        newHeight = MIN_SIZE;
        newWidth = newHeight * ratio;
        if (type.includes('w')) newLeft = rightEdge - newWidth;
        if (type.includes('n')) newTop = bottomEdge - newHeight;
      }
    }

    newLeft = Math.max(0, Math.min(newLeft, maxW - MIN_SIZE));
    newTop = Math.max(0, Math.min(newTop, maxH - MIN_SIZE));
    newWidth = Math.max(MIN_SIZE, Math.min(newWidth, maxW - newLeft));
    newHeight = Math.max(MIN_SIZE, Math.min(newHeight, maxH - newTop));

    return { left: newLeft, top: newTop, width: newWidth, height: newHeight };
  }

  // ─── Init & Event Wiring ───
  function init() {
    if (isInitialized) return;
    isInitialized = true;

    // Standard slider controls
    document.querySelectorAll('#view-editor .slider-control[data-tool]').forEach(ctrl => {
      const input = ctrl.querySelector('input[type="range"]');
      const valueSpan = ctrl.querySelector('.slider-value');
      const label = ctrl.querySelector('label');
      const tool = ctrl.dataset.tool;
      if (!input || !valueSpan || !tool) return;

      input.addEventListener('input', () => {
        const val = parseFloat(input.value);
        valueSpan.textContent = String(val);
        previewSliderValue(tool, val);
      });

      input.addEventListener('change', () => {
        const val = parseFloat(input.value);
        valueSpan.textContent = String(val);
        setToolValue(tool, val);
      });

      const resetSlider = () => {
        input.value = 0;
        valueSpan.textContent = '0';
        setToolValue(tool, 0);
      };
      label?.addEventListener('dblclick', resetSlider);
      input.addEventListener('dblclick', resetSlider);

      attachInlineNumericEdit(valueSpan, input, (val) => {
        setToolValue(tool, val);
      });
    });

    // Straighten slider in crop bar
    const straightenInput = document.getElementById('crop-straighten-input');
    const straightenVal = document.getElementById('crop-straighten-value');
    if (straightenInput && straightenVal) {
      straightenInput.addEventListener('input', () => {
        const deg = parseFloat(straightenInput.value) || 0;
        straightenVal.textContent = `${deg}°`;
        applyLiveStraightenPreview(deg);
      });
      straightenInput.addEventListener('change', () => {
        const deg = parseFloat(straightenInput.value) || 0;
        straightenVal.textContent = `${deg}°`;
        setToolValue('straighten', deg);
      });
      const resetStraighten = () => {
        straightenInput.value = 0;
        straightenVal.textContent = '0°';
        applyLiveStraightenPreview(0);
        setToolValue('straighten', 0);
      };
      straightenInput.addEventListener('dblclick', resetStraighten);
      document.querySelector('label[for="crop-straighten-input"]')?.addEventListener('dblclick', resetStraighten);
    }

    // Tone Curve initialization
    initToneCurveControls();

    // HSL Mixer initialization
    initHslControls();

    // Color Grading initialization
    initColorGradingControls();

    // Toolbar buttons
    document.getElementById('btn-editor-back')?.addEventListener('click', close);
    document.getElementById('btn-undo')?.addEventListener('click', undo);
    document.getElementById('btn-redo')?.addEventListener('click', redo);
    document.getElementById('btn-before-after')?.addEventListener('click', () => toggleBeforeAfter('before'));
    document.getElementById('btn-split-wipe')?.addEventListener('click', () => toggleBeforeAfter('wipe'));
    document.getElementById('btn-zoom-fit')?.addEventListener('click', zoomFit);
    document.getElementById('btn-zoom-100')?.addEventListener('click', zoom100);
    document.getElementById('btn-copy-edits')?.addEventListener('click', copyEdits);
    document.getElementById('btn-paste-edits')?.addEventListener('click', pasteEdits);
    document.getElementById('btn-previous-edits')?.addEventListener('click', applyPreviousEdits);
    document.getElementById('btn-reset-all')?.addEventListener('click', resetAll);
    document.getElementById('btn-rotate-ccw')?.addEventListener('click', () => addOperation('rotate', -90));
    document.getElementById('btn-rotate-cw')?.addEventListener('click', () => addOperation('rotate', 90));
    document.getElementById('btn-flip-h')?.addEventListener('click', () => addOperation('flip_h', 1));
    document.getElementById('btn-flip-v')?.addEventListener('click', () => addOperation('flip_v', 1));
    document.getElementById('btn-save-edit')?.addEventListener('click', saveImage);

    // Clipping warning triangles
    document.getElementById('btn-clipping-shadow')?.addEventListener('click', () => {
      showShadowClip = !showShadowClip;
      updateClippingUI();
    });
    document.getElementById('btn-clipping-highlight')?.addEventListener('click', () => {
      showHighlightClip = !showHighlightClip;
      updateClippingUI();
    });

    // Crop triggers
    document.getElementById('btn-crop-tool')?.addEventListener('click', toggleCropMode);
    document.getElementById('btn-crop-apply')?.addEventListener('click', confirmCrop);
    document.getElementById('btn-crop-cancel')?.addEventListener('click', cancelCrop);
    document.getElementById('btn-crop-swap-orientation')?.addEventListener('click', swapCropOrientation);

    document.querySelectorAll('.crop-ratio-toolbar button[data-ratio]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.crop-ratio-toolbar button[data-ratio]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        cropRatio = btn.dataset.ratio;
        updateCropBoxRatio();
      });
    });

    // Built-in presets
    document.querySelectorAll('#view-editor .preset-btn[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
    });

    // Inline Custom Preset UI (no window.prompt!)
    initCustomPresetForm();

    // Before/After split-wipe dragging
    initWipeDragging();

    // Editor Canvas Zoom & Pan
    initCanvasZoomAndPan();

    // Crop box dragging
    initCropBoxDragging();

    // Editor keyboard shortcuts
    window.addEventListener('keydown', handleEditorKeyDown);
  }

  function attachInlineNumericEdit(valueSpan, rangeInput, onCommit) {
    valueSpan.addEventListener('click', (e) => {
      e.stopPropagation();
      if (valueSpan.querySelector('input')) return;
      const prevText = valueSpan.textContent;
      const numInput = document.createElement('input');
      numInput.type = 'number';
      numInput.className = 'slider-value-input';
      numInput.min = rangeInput.min;
      numInput.max = rangeInput.max;
      numInput.step = rangeInput.step || '1';
      numInput.value = rangeInput.value;

      let finished = false;
      const commit = () => {
        if (finished) return;
        finished = true;
        const parsed = parseFloat(numInput.value);
        const min = parseFloat(rangeInput.min);
        const max = parseFloat(rangeInput.max);
        const val = isNaN(parsed) ? parseFloat(rangeInput.value) : Math.max(min, Math.min(max, parsed));
        rangeInput.value = val;
        valueSpan.textContent = String(val);
        onCommit(val);
      };
      const cancel = () => {
        if (finished) return;
        finished = true;
        valueSpan.textContent = prevText;
      };

      numInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          commit();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          cancel();
        }
      });
      numInput.addEventListener('blur', commit);

      valueSpan.textContent = '';
      valueSpan.appendChild(numInput);
      numInput.focus();
      numInput.select();
    });
  }

  function initToneCurveControls() {
    const canvas = document.getElementById('tone-curve-canvas');
    if (canvas && typeof ToneCurve !== 'undefined') {
      toneCurveWidget = ToneCurve.createWidget({
        canvas,
        onInput: (curveState) => {
          updateTransientOp('tone_curve', ToneCurve.isIdentity(curveState) ? null : curveState);
          scheduleGpuRender();
        },
        onChange: (curveState) => {
          if (ToneCurve.isIdentity(curveState)) {
            removeTool('tone_curve');
          } else {
            setObjectOp('tone_curve', curveState);
          }
        },
      });
    }

    document.querySelectorAll('.curve-channel-btn[data-channel]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.curve-channel-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        toneCurveWidget?.setChannel(btn.dataset.channel);
      });
    });

    document.getElementById('btn-curve-reset')?.addEventListener('click', () => {
      toneCurveWidget?.resetAll();
    });
  }

  function getOrCreateHslValue() {
    const op = operations.find(o => o.tool === 'hsl');
    if (op && op.value && typeof op.value === 'object') {
      return {
        h: Array.isArray(op.value.h) ? op.value.h.slice(0, 8) : [0, 0, 0, 0, 0, 0, 0, 0],
        s: Array.isArray(op.value.s) ? op.value.s.slice(0, 8) : [0, 0, 0, 0, 0, 0, 0, 0],
        l: Array.isArray(op.value.l) ? op.value.l.slice(0, 8) : [0, 0, 0, 0, 0, 0, 0, 0],
      };
    }
    return typeof DevelopPresets !== 'undefined'
      ? DevelopPresets.defaultHsl()
      : { h: [0, 0, 0, 0, 0, 0, 0, 0], s: [0, 0, 0, 0, 0, 0, 0, 0], l: [0, 0, 0, 0, 0, 0, 0, 0] };
  }

  function syncHslSliders() {
    const hsl = getOrCreateHslValue();
    const labelEl = document.getElementById('hsl-active-label');
    if (labelEl) labelEl.textContent = HSL_NAMES[activeHslIndex] || '';
    document.querySelectorAll('.hsl-color-chip').forEach(chip => {
      chip.classList.toggle('active', parseInt(chip.dataset.hslIndex, 10) === activeHslIndex);
    });
    document.querySelectorAll('.hsl-slider-control').forEach(ctrl => {
      const axis = ctrl.dataset.hslAxis;
      const input = ctrl.querySelector('input[type="range"]');
      const valueSpan = ctrl.querySelector('.slider-value');
      const v = Number(hsl[axis]?.[activeHslIndex]) || 0;
      if (input) input.value = v;
      if (valueSpan) valueSpan.textContent = String(v);
    });
  }

  function initHslControls() {
    document.querySelectorAll('.hsl-color-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        activeHslIndex = parseInt(chip.dataset.hslIndex, 10) || 0;
        syncHslSliders();
      });
    });

    document.querySelectorAll('.hsl-slider-control').forEach(ctrl => {
      const axis = ctrl.dataset.hslAxis;
      const input = ctrl.querySelector('input[type="range"]');
      const valueSpan = ctrl.querySelector('.slider-value');
      const label = ctrl.querySelector('label');
      if (!axis || !input || !valueSpan) return;

      const applyAxisValue = (val, commit) => {
        const hsl = getOrCreateHslValue();
        hsl[axis][activeHslIndex] = val;
        const isZero = typeof DevelopPresets !== 'undefined' ? DevelopPresets.isDefaultHsl(hsl) : false;
        if (commit) {
          if (isZero) removeTool('hsl');
          else setObjectOp('hsl', hsl);
        } else {
          updateTransientOp('hsl', isZero ? null : hsl);
          scheduleGpuRender();
        }
      };

      input.addEventListener('input', () => {
        const val = parseFloat(input.value) || 0;
        valueSpan.textContent = String(val);
        applyAxisValue(val, false);
      });
      input.addEventListener('change', () => {
        const val = parseFloat(input.value) || 0;
        valueSpan.textContent = String(val);
        applyAxisValue(val, true);
      });
      const resetAxis = () => {
        input.value = 0;
        valueSpan.textContent = '0';
        applyAxisValue(0, true);
      };
      label?.addEventListener('dblclick', resetAxis);
      input.addEventListener('dblclick', resetAxis);
      attachInlineNumericEdit(valueSpan, input, (val) => applyAxisValue(val, true));
    });

    document.getElementById('btn-hsl-reset')?.addEventListener('click', () => {
      removeTool('hsl');
      syncHslSliders();
    });
  }

  function getOrCreateColorGradeValue() {
    const op = operations.find(o => o.tool === 'color_grade');
    const base = typeof DevelopPresets !== 'undefined'
      ? DevelopPresets.defaultColorGrade()
      : { shadows_h: 0, shadows_s: 0, midtones_h: 0, midtones_s: 0, highlights_h: 0, highlights_s: 0, balance: 0 };
    if (op && op.value && typeof op.value === 'object') {
      return { ...base, ...op.value };
    }
    return base;
  }

  function syncColorGradingSliders() {
    const cg = getOrCreateColorGradeValue();
    document.querySelectorAll('.cg-zone-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.cgZone === activeCgZone);
    });
    const labelEl = document.getElementById('cg-zone-label');
    if (labelEl) labelEl.textContent = CG_ZONE_NAMES[activeCgZone] || '';

    const hue = Number(cg[`${activeCgZone}_h`]) || 0;
    const sat = Number(cg[`${activeCgZone}_s`]) || 0;
    const swatchEl = document.getElementById('cg-zone-swatch');
    if (swatchEl) {
      swatchEl.style.background = sat > 0 ? `hsl(${hue}, ${Math.min(100, sat)}%, 55%)` : 'transparent';
    }

    document.querySelectorAll('.cg-slider-control').forEach(ctrl => {
      const prop = ctrl.dataset.cgProp;
      const input = ctrl.querySelector('input[type="range"]');
      const valueSpan = ctrl.querySelector('.slider-value');
      const v = prop === 'balance' ? (Number(cg.balance) || 0) : (Number(cg[`${activeCgZone}_${prop}`]) || 0);
      if (input) input.value = v;
      if (valueSpan) valueSpan.textContent = String(v);
    });
  }

  function initColorGradingControls() {
    document.querySelectorAll('.cg-zone-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        activeCgZone = btn.dataset.cgZone || 'shadows';
        syncColorGradingSliders();
      });
    });

    document.querySelectorAll('.cg-slider-control').forEach(ctrl => {
      const prop = ctrl.dataset.cgProp;
      const input = ctrl.querySelector('input[type="range"]');
      const valueSpan = ctrl.querySelector('.slider-value');
      const label = ctrl.querySelector('label');
      if (!prop || !input || !valueSpan) return;

      const applyCg = (val, commit) => {
        const cg = getOrCreateColorGradeValue();
        if (prop === 'balance') cg.balance = val;
        else cg[`${activeCgZone}_${prop}`] = val;

        const swatchEl = document.getElementById('cg-zone-swatch');
        if (swatchEl) {
          const h = Number(cg[`${activeCgZone}_h`]) || 0;
          const s = Number(cg[`${activeCgZone}_s`]) || 0;
          swatchEl.style.background = s > 0 ? `hsl(${h}, ${Math.min(100, s)}%, 55%)` : 'transparent';
        }

        const isDefault = typeof DevelopPresets !== 'undefined' ? DevelopPresets.isDefaultColorGrade(cg) : false;
        if (commit) {
          if (isDefault) removeTool('color_grade');
          else setObjectOp('color_grade', cg);
        } else {
          updateTransientOp('color_grade', isDefault ? null : cg);
          scheduleGpuRender();
        }
      };

      input.addEventListener('input', () => {
        const val = parseFloat(input.value) || 0;
        valueSpan.textContent = String(val);
        applyCg(val, false);
      });
      input.addEventListener('change', () => {
        const val = parseFloat(input.value) || 0;
        valueSpan.textContent = String(val);
        applyCg(val, true);
      });
      const resetProp = () => {
        input.value = 0;
        valueSpan.textContent = '0';
        applyCg(0, true);
      };
      label?.addEventListener('dblclick', resetProp);
      input.addEventListener('dblclick', resetProp);
      attachInlineNumericEdit(valueSpan, input, (val) => applyCg(val, true));
    });

    document.getElementById('btn-cg-reset')?.addEventListener('click', () => {
      removeTool('color_grade');
      syncColorGradingSliders();
    });
  }

  function initCustomPresetForm() {
    const openBtn = document.getElementById('btn-save-preset');
    const form = document.getElementById('custom-preset-form');
    const input = document.getElementById('custom-preset-name-input');
    const confirmBtn = document.getElementById('btn-save-preset-confirm');
    const cancelBtn = document.getElementById('btn-save-preset-cancel');
    if (!openBtn || !form || !input) return;

    const closeForm = () => {
      form.classList.add('hidden');
      input.value = '';
    };

    openBtn.addEventListener('click', () => {
      form.classList.remove('hidden');
      input.value = '';
      input.focus();
    });

    cancelBtn?.addEventListener('click', closeForm);

    const submit = () => {
      const name = input.value.trim();
      if (!name) {
        Utils.toast('Введите название пресета', 'warning');
        return;
      }
      if (typeof DevelopPresets !== 'undefined') {
        const res = DevelopPresets.saveUserPreset(name, operations);
        if (!res.ok) {
          Utils.toast(res.error || 'Недопустимое имя пресета', 'warning');
          return;
        }
      }
      closeForm();
      renderCustomPresetsList();
      Utils.toast(`Пресет "${name}" сохранён`, 'success');
    };

    confirmBtn?.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeForm();
      }
    });
  }

  // ─── Open / Close / Photo Stepping ───
  async function open(imageInfo) {
    if (!imageInfo) return;
    previewSeq++;
    clearTimeout(updateTimer);
    updateTimer = null;
    cleanupActiveDrag();
    releaseGpuBitmap();

    currentImage = imageInfo;
    operations = [];
    historyStack = [[]];
    historyIndex = 0;
    beforeAfterMode = 'none';
    wipePercent = 50;
    activeCropRect = null;
    _isCropActive = false;
    editorZoom = 1;
    editorZoomMode = 'fit';
    editorPanX = 0;
    editorPanY = 0;
    showShadowClip = false;
    showHighlightClip = false;

    updateBeforeAfterUI();
    updateClippingUI();
    updateZoomButtonsUI();
    updatePhotoCounter();

    document.getElementById('crop-ratio-toolbar')?.classList.add('hidden');
    document.getElementById('crop-box')?.classList.add('hidden');
    document.getElementById('btn-crop-tool')?.classList.remove('active');
    document.getElementById('custom-preset-form')?.classList.add('hidden');

    // Hydrate persisted develop_settings
    const loadedOps = await loadPersistedDevelopSettings(imageInfo);
    if (loadedOps && loadedOps.length > 0) {
      operations = loadedOps;
      historyStack = [cloneOps(operations)];
      historyIndex = 0;
    }

    syncCropFromOperations();
    syncAllControls();
    renderHistory();
    renderCustomPresetsList();

    // Switch view before loading preview so container dimensions are non-zero
    App.switchView('editor');

    await initializeEditorMedia(imageInfo);
  }

  async function loadPersistedDevelopSettings(imageInfo) {
    if (!imageInfo?.path || typeof DevelopPresets === 'undefined') return [];
    let raw = '';
    if (typeof API !== 'undefined' && typeof API.getDevelopSettings === 'function') {
      try {
        raw = (await API.getDevelopSettings(imageInfo.path)) || '';
      } catch (_err) {
        raw = '';
      }
    }
    if (!raw && imageInfo.develop_settings) {
      raw = imageInfo.develop_settings;
    }
    if (!raw) {
      raw = DevelopPresets.loadCachedDevelopSettings(imageInfo.path);
    }
    const parsed = DevelopPresets.deserializeSettings(raw);
    return parsed.operations || [];
  }

  function persistCurrentDevelopSettings() {
    if (!currentImage?.path || typeof DevelopPresets === 'undefined') return;
    const serialized = operations.length > 0
      ? JSON.stringify(DevelopPresets.serializeOperations(operations, true))
      : '';
    currentImage.develop_settings = serialized;
    DevelopPresets.saveCachedDevelopSettings(currentImage.path, serialized);

    if (typeof Gallery !== 'undefined' && typeof Gallery.getAllImages === 'function') {
      const target = Gallery.getAllImages().find(i => i.path === currentImage.path);
      if (target) target.develop_settings = serialized;
    }

    if (operations.length > 0) {
      previousPhotoSettings = DevelopPresets.serializeOperations(operations, false);
    }

    if (typeof API !== 'undefined' && typeof API.saveDevelopSettings === 'function') {
      API.saveDevelopSettings(currentImage.path, serialized).catch(() => {});
    }
  }

  function close() {
    persistCurrentDevelopSettings();
    previewSeq++;
    clearTimeout(updateTimer);
    updateTimer = null;
    clearTimeout(histThrottleTimer);
    histThrottleTimer = null;
    cleanupActiveDrag();
    if (cropRafId !== null) {
      cancelAnimationFrame(cropRafId);
      cropRafId = null;
    }
    if (gpuRafId !== null) {
      cancelAnimationFrame(gpuRafId);
      gpuRafId = null;
    }
    releaseGpuBitmap();

    _isCropActive = false;
    activeCropRect = null;
    beforeAfterMode = 'none';
    beforeImageUrl = '';
    currentImage = null;

    const imgEl = document.getElementById('editor-image');
    if (imgEl) {
      imgEl.onload = null;
      imgEl.removeAttribute('src');
      imgEl.style.transform = '';
      imgEl.style.filter = '';
    }
    const beforeEl = document.getElementById('editor-before-image');
    if (beforeEl) {
      beforeEl.removeAttribute('src');
      beforeEl.classList.add('hidden');
    }
    document.getElementById('editor-gpu-canvas')?.classList.add('hidden');
    document.getElementById('editor-clipping-canvas')?.classList.add('hidden');
    document.getElementById('before-after-wipe')?.classList.add('hidden');
    document.getElementById('crop-ratio-toolbar')?.classList.add('hidden');
    document.getElementById('crop-box')?.classList.add('hidden');

    App.switchView('gallery');
  }

  function updatePhotoCounter() {
    const counterEl = document.getElementById('editor-photo-counter');
    if (!counterEl) return;
    if (!currentImage || typeof Gallery === 'undefined' || typeof Gallery.getFilteredImages !== 'function') {
      counterEl.textContent = '';
      return;
    }
    const list = Gallery.getFilteredImages().filter(i => !i.is_video);
    const idx = list.findIndex(i => i.path === currentImage.path);
    counterEl.textContent = idx >= 0 ? `${idx + 1} / ${list.length}` : '';
  }

  function stepPhoto(delta) {
    if (!currentImage || typeof Gallery === 'undefined' || typeof Gallery.getFilteredImages !== 'function') return;
    const list = Gallery.getFilteredImages().filter(i => !i.is_video);
    const idx = list.findIndex(i => i.path === currentImage.path);
    if (idx < 0) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    persistCurrentDevelopSettings();
    open(list[nextIdx]);
  }

  // ─── Media & WebGPU Loading ───
  function releaseGpuBitmap() {
    if (gpuSourceBitmap && typeof gpuSourceBitmap.close === 'function') {
      try {
        gpuSourceBitmap.close();
      } catch (_err) {
        // Ignore
      }
    }
    gpuSourceBitmap = null;
  }

  async function ensureGpuInitialized() {
    if (typeof GPURenderer === 'undefined' || !GPURenderer.isAvailable()) return false;
    if (GPURenderer.isInitialized?.()) return true;
    if (gpuInitAttempted) return false;
    gpuInitAttempted = true;
    const canvas = document.getElementById('editor-gpu-canvas');
    if (!canvas) return false;
    return GPURenderer.init(canvas);
  }

  async function loadBitmapFromUrl(url) {
    const createBmp = typeof window !== 'undefined' ? window.createImageBitmap : null;
    if (!url || typeof createBmp !== 'function') return null;
    return new Promise((resolve) => {
      const tmp = new Image();
      tmp.crossOrigin = 'anonymous';
      tmp.onload = async () => {
        try {
          const bmp = await createBmp(tmp);
          resolve(bmp);
        } catch (_err) {
          resolve(null);
        }
      };
      tmp.onerror = () => resolve(null);
      tmp.src = url;
    });
  }

  async function initializeEditorMedia(imageInfo) {
    const seq = ++previewSeq;
    const targetPath = imageInfo.path;
    try {
      const fullPath = await API.loadFullImage(targetPath, 2000);
      if (seq !== previewSeq || !currentImage || currentImage.path !== targetPath) return;
      beforeImageUrl = Utils.assetUrl(fullPath);

      const beforeEl = document.getElementById('editor-before-image');
      if (beforeEl) beforeEl.src = beforeImageUrl;

      const gpuReady = await ensureGpuInitialized();
      if (seq !== previewSeq || !currentImage || currentImage.path !== targetPath) return;

      if (gpuReady) {
        const hasGeom = operations.some(op => GEOMETRY_TOOLS.includes(op.tool));
        let gpuSrcUrl = beforeImageUrl;
        if (hasGeom) {
          const geomOps = operations.filter(op => GEOMETRY_TOOLS.includes(op.tool));
          const geomPath = await API.applyEdit(targetPath, geomOps, 2000);
          if (seq !== previewSeq || !currentImage || currentImage.path !== targetPath) return;
          gpuSrcUrl = Utils.assetUrl(geomPath);
        }
        const bmp = await loadBitmapFromUrl(gpuSrcUrl);
        if (seq !== previewSeq || !currentImage || currentImage.path !== targetPath) {
          bmp?.close?.();
          return;
        }
        releaseGpuBitmap();
        gpuSourceBitmap = bmp;
      }

      await loadPreview(seq);
    } catch (e) {
      if (seq !== previewSeq) return;
      Utils.toast(`Ошибка загрузки: ${e}`, 'error');
    }
  }

  function hasHeavyCpuOps() {
    return operations.some(op => op.tool === 'sharpness' || op.tool === 'denoise');
  }

  function canUseLiveGpu() {
    return Boolean(
      gpuSourceBitmap
      && typeof GPURenderer !== 'undefined'
      && GPURenderer.isInitialized?.()
      && !hasHeavyCpuOps()
    );
  }

  function scheduleGpuRender() {
    if (canUseLiveGpu()) {
      if (gpuRafId !== null) return;
      gpuRafId = requestAnimationFrame(async () => {
        gpuRafId = null;
        if (!currentImage || !gpuSourceBitmap) return;
        const gpuCanvas = document.getElementById('editor-gpu-canvas');
        const imgEl = document.getElementById('editor-image');
        try {
          const adj = buildGpuAdjustments();
          await GPURenderer.render(gpuSourceBitmap, adj);
          if (gpuCanvas) gpuCanvas.classList.remove('hidden');
          if (imgEl && !imgEl.getAttribute('src')) {
            imgEl.src = beforeImageUrl;
          }
          applyCanvasTransform();
          scheduleLiveHistogramFromCanvas(gpuCanvas);
        } catch (err) {
          Logger.warn('Editor', 'WebGPU render fallback', err);
          if (gpuCanvas) gpuCanvas.classList.add('hidden');
        }
      });
    } else {
      applyCssPreviewFallback();
    }
  }

  function buildGpuAdjustments() {
    const obj = GPURenderer.normalizeAdjustmentsInput(operations);
    obj.showShadowClip = showShadowClip;
    obj.showHighlightClip = showHighlightClip;
    return obj;
  }

  function applyCssPreviewFallback() {
    const imgEl = document.getElementById('editor-image');
    if (!imgEl) return;
    const getVal = (t) => Number(operations.find(o => o.tool === t)?.value) || 0;
    const exp = Math.pow(2, getVal('exposure') / 100);
    const con = 1 + getVal('contrast') / 100;
    const sat = Math.max(0, 1 + getVal('saturation') / 100);
    imgEl.style.filter = `brightness(${exp.toFixed(3)}) contrast(${con.toFixed(3)}) saturate(${sat.toFixed(3)})`;
  }

  function applyLiveStraightenPreview(deg) {
    const wrapper = document.getElementById('editor-canvas-wrapper');
    if (!wrapper) return;
    const rad = Math.abs(deg) * (Math.PI / 180);
    const autoScale = rad > 0 ? (Math.cos(rad) + Math.sin(rad)) : 1;
    const imgEl = document.getElementById('editor-image');
    const gpuCanvas = document.getElementById('editor-gpu-canvas');
    const t = deg !== 0 ? `rotate(${deg}deg) scale(${autoScale.toFixed(4)})` : '';
    if (imgEl && editorZoom === 1) imgEl.style.transform = t;
    if (gpuCanvas && editorZoom === 1) gpuCanvas.style.transform = t;
  }

  // ─── Operations & History (capped at 50) ───
  function cloneOps(ops) {
    if (typeof DevelopPresets !== 'undefined') {
      return DevelopPresets.cloneOperations(ops);
    }
    return ops.map(op => ({ ...op }));
  }

  function updateTransientOp(tool, value) {
    const idx = operations.findIndex(op => op.tool === tool);
    if (value === null || value === undefined || value === 0) {
      if (idx >= 0) operations.splice(idx, 1);
    } else if (idx >= 0) {
      operations[idx].value = value;
    } else {
      operations.push({ tool, value });
    }
  }

  function previewSliderValue(tool, value) {
    updateTransientOp(tool, value);
    if (GPU_LIVE_TOOLS.has(tool)) {
      scheduleGpuRender();
    }
  }

  function setToolValue(tool, value) {
    updateTransientOp(tool, value);
    pushHistory();
    onOperationsCommitted(GEOMETRY_TOOLS.includes(tool));
  }

  function setObjectOp(tool, value) {
    updateTransientOp(tool, value);
    pushHistory();
    onOperationsCommitted(false);
  }

  function removeTool(tool) {
    const idx = operations.findIndex(op => op.tool === tool);
    if (idx < 0) return;
    operations.splice(idx, 1);
    pushHistory();
    onOperationsCommitted(GEOMETRY_TOOLS.includes(tool));
  }

  function addOperation(tool, value) {
    operations.push({ tool, value });
    pushHistory();
    onOperationsCommitted(GEOMETRY_TOOLS.includes(tool));
  }

  function onOperationsCommitted(geometryChanged) {
    persistCurrentDevelopSettings();
    if (geometryChanged) {
      refreshGpuBitmapForGeometry().then(() => scheduleUpdate(0));
    } else if (canUseLiveGpu()) {
      scheduleGpuRender();
      scheduleUpdate(250);
    } else {
      scheduleUpdate(180);
    }
  }

  async function refreshGpuBitmapForGeometry() {
    if (!currentImage || !GPURenderer?.isInitialized?.()) return;
    const targetPath = currentImage.path;
    const geomOps = operations.filter(op => GEOMETRY_TOOLS.includes(op.tool));
    let url = beforeImageUrl;
    if (geomOps.length > 0) {
      try {
        const geomPath = await API.applyEdit(targetPath, geomOps, 2000);
        if (!currentImage || currentImage.path !== targetPath) return;
        url = Utils.assetUrl(geomPath);
      } catch (_err) {
        return;
      }
    }
    const bmp = await loadBitmapFromUrl(url);
    if (!currentImage || currentImage.path !== targetPath) {
      bmp?.close?.();
      return;
    }
    releaseGpuBitmap();
    gpuSourceBitmap = bmp;
  }

  function pushHistory() {
    historyStack = historyStack.slice(0, historyIndex + 1);
    historyStack.push(cloneOps(operations));
    if (historyStack.length > MAX_HISTORY) {
      const overflow = historyStack.length - MAX_HISTORY;
      historyStack.splice(0, overflow);
    }
    historyIndex = historyStack.length - 1;
    renderHistory();
  }

  function undo() {
    if (historyIndex > 0) {
      historyIndex--;
      operations = cloneOps(historyStack[historyIndex]);
      syncCropFromOperations();
      syncAllControls();
      onOperationsCommitted(true);
      renderHistory();
    }
  }

  function redo() {
    if (historyIndex < historyStack.length - 1) {
      historyIndex++;
      operations = cloneOps(historyStack[historyIndex]);
      syncCropFromOperations();
      syncAllControls();
      onOperationsCommitted(true);
      renderHistory();
    }
  }

  function syncCropFromOperations() {
    const cropOp = operations.find(op => op.tool === 'crop');
    activeCropRect = cropOp ? { ...cropOp.value } : null;
  }

  function syncAllControls() {
    document.querySelectorAll('#view-editor .slider-control[data-tool]').forEach(ctrl => {
      const tool = ctrl.dataset.tool;
      const input = ctrl.querySelector('input[type="range"]');
      const valueSpan = ctrl.querySelector('.slider-value');
      const op = operations.find(o => o.tool === tool);
      const v = op ? op.value : 0;
      if (input) input.value = v;
      if (valueSpan) valueSpan.textContent = String(v);
    });

    const straightOp = operations.find(o => o.tool === 'straighten');
    const straightDeg = straightOp ? Number(straightOp.value) || 0 : 0;
    const straightIn = document.getElementById('crop-straighten-input');
    const straightSpan = document.getElementById('crop-straighten-value');
    if (straightIn) straightIn.value = straightDeg;
    if (straightSpan) straightSpan.textContent = `${straightDeg}°`;

    if (toneCurveWidget && typeof ToneCurve !== 'undefined') {
      const tcOp = operations.find(o => o.tool === 'tone_curve');
      toneCurveWidget.setState(tcOp ? tcOp.value : ToneCurve.createDefaultState());
    }

    syncHslSliders();
    syncColorGradingSliders();
  }

  function scheduleUpdate(delay = 220) {
    clearTimeout(updateTimer);
    updateTimer = setTimeout(() => loadPreview(), delay);
  }

  async function loadPreview(existingSeq = null) {
    if (!currentImage) return;
    const seq = existingSeq ?? ++previewSeq;
    const targetPath = currentImage.path;

    const imgEl = document.getElementById('editor-image');
    const gpuCanvas = document.getElementById('editor-gpu-canvas');
    if (!imgEl) return;

    // If WebGPU can render this state directly at 60fps, prefer GPU canvas for display
    if (canUseLiveGpu()) {
      try {
        await GPURenderer.render(gpuSourceBitmap, buildGpuAdjustments());
        if (seq !== previewSeq || !currentImage || currentImage.path !== targetPath) return;
        gpuCanvas?.classList.remove('hidden');
        imgEl.style.filter = '';
        if (beforeImageUrl && imgEl.src !== beforeImageUrl) {
          imgEl.src = beforeImageUrl;
        }
        applyVisualCropPreview();
        applyCanvasTransform();
        updateHistogramFromElement(gpuCanvas);
        return;
      } catch (_err) {
        gpuCanvas?.classList.add('hidden');
      }
    }

    try {
      gpuCanvas?.classList.add('hidden');
      imgEl.style.filter = '';
      const nonCropOps = operations.filter(op => op.tool !== 'crop');
      let nextUrl;
      if (nonCropOps.length === 0) {
        if (beforeImageUrl) {
          nextUrl = beforeImageUrl;
        } else {
          const fullPath = await API.loadFullImage(targetPath, 2000);
          if (seq !== previewSeq || !currentImage || currentImage.path !== targetPath) return;
          nextUrl = Utils.assetUrl(fullPath);
        }
      } else {
        const editedPath = await API.applyEdit(targetPath, nonCropOps, 2000);
        if (seq !== previewSeq || !currentImage || currentImage.path !== targetPath) return;
        nextUrl = Utils.assetUrl(editedPath);
      }

      if (imgEl.src === nextUrl) {
        applyVisualCropPreview();
        applyCanvasTransform();
        updateHistogramFromElement(imgEl);
        drawFallbackClippingOverlay(imgEl);
      } else {
        imgEl.onload = () => {
          imgEl.onload = null;
          if (seq !== previewSeq || !currentImage || currentImage.path !== targetPath) return;
          applyVisualCropPreview();
          applyCanvasTransform();
          updateHistogramFromElement(imgEl);
          drawFallbackClippingOverlay(imgEl);
        };
        imgEl.src = nextUrl;
      }
    } catch (e) {
      if (seq !== previewSeq) return;
      Utils.toast(`Ошибка: ${e}`, 'error');
    }
  }

  // ─── Live Histogram & Clipping Warnings ───
  function scheduleLiveHistogramFromCanvas(canvas) {
    if (!canvas || histThrottleTimer) return;
    histThrottleTimer = setTimeout(() => {
      histThrottleTimer = null;
      updateHistogramFromElement(canvas);
    }, 80);
  }

  function updateHistogramFromElement(sourceEl) {
    const canvas = document.getElementById('editor-histogram');
    if (!canvas || !sourceEl) return;
    const isImg = sourceEl.tagName === 'IMG';
    const srcW = isImg ? sourceEl.naturalWidth : sourceEl.width;
    const srcH = isImg ? sourceEl.naturalHeight : sourceEl.height;
    if (!srcW || !srcH) return;

    if (!sampleCanvas) {
      sampleCanvas = document.createElement('canvas');
      sampleCanvas.width = 120;
      sampleCanvas.height = 80;
      sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!sampleCtx) return;

    try {
      sampleCtx.clearRect(0, 0, sampleCanvas.width, sampleCanvas.height);
      sampleCtx.drawImage(sourceEl, 0, 0, sampleCanvas.width, sampleCanvas.height);
      const data = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height).data;

      rHist.fill(0);
      gHist.fill(0);
      bHist.fill(0);
      lHist.fill(0);
      let shadowClip = 0;
      let highlightClip = 0;
      const total = data.length / 4;

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const l = Math.round(r * 0.299 + g * 0.587 + b * 0.114);
        rHist[r]++;
        gHist[g]++;
        bHist[b]++;
        lHist[l]++;
        if (r === 0 && g === 0 && b === 0) shadowClip++;
        if (r === 255 && g === 255 && b === 255) highlightClip++;
      }

      let maxVal = 0;
      for (let i = 0; i < 256; i++) {
        if (rHist[i] > maxVal) maxVal = rHist[i];
        if (gHist[i] > maxVal) maxVal = gHist[i];
        if (bHist[i] > maxVal) maxVal = bHist[i];
        if (lHist[i] > maxVal) maxVal = lHist[i];
      }
      if (maxVal === 0) return;

      const ctx = canvas.getContext('2d');
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      const drawChannel = (hist, stroke, fill) => {
        ctx.beginPath();
        ctx.moveTo(0, h);
        for (let i = 0; i < 256; i++) {
          const x = (i / 255) * w;
          const y = h - (hist[i] / maxVal) * h * 0.9;
          ctx.lineTo(x, y);
        }
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 1.1;
        ctx.stroke();
      };

      ctx.globalCompositeOperation = 'screen';
      drawChannel(rHist, 'rgba(239,68,68,0.75)', 'rgba(239,68,68,0.18)');
      drawChannel(gHist, 'rgba(34,197,94,0.75)', 'rgba(34,197,94,0.18)');
      drawChannel(bHist, 'rgba(59,130,246,0.75)', 'rgba(59,130,246,0.18)');
      ctx.globalCompositeOperation = 'source-over';
      drawChannel(lHist, 'rgba(226,232,240,0.85)', 'rgba(226,232,240,0.08)');

      // Update clipping triangles indicator state
      const shTri = document.getElementById('btn-clipping-shadow');
      const hiTri = document.getElementById('btn-clipping-highlight');
      if (shTri) {
        const shPct = (shadowClip / total) * 100;
        shTri.classList.toggle('has-clipping', shPct > 0.2);
        shTri.title = `Отсечение теней (J): ${shPct.toFixed(1)}%`;
      }
      if (hiTri) {
        const hiPct = (highlightClip / total) * 100;
        hiTri.classList.toggle('has-clipping', hiPct > 0.2);
        hiTri.title = `Отсечение светов (J): ${hiPct.toFixed(1)}%`;
      }

      toneCurveWidget?.setHistogram({ r: rHist, g: gHist, b: bHist, l: lHist });
    } catch (_err) {
      // Ignore cross-origin or transient canvas read errors
    }
  }

  function toggleClippingWarnings() {
    const next = !(showShadowClip && showHighlightClip);
    showShadowClip = next;
    showHighlightClip = next;
    updateClippingUI();
  }

  function updateClippingUI() {
    document.getElementById('btn-clipping-shadow')?.classList.toggle('active', showShadowClip);
    document.getElementById('btn-clipping-highlight')?.classList.toggle('active', showHighlightClip);

    if (canUseLiveGpu()) {
      document.getElementById('editor-clipping-canvas')?.classList.add('hidden');
      scheduleGpuRender();
    } else {
      const imgEl = document.getElementById('editor-image');
      if (imgEl) drawFallbackClippingOverlay(imgEl);
    }
  }

  function drawFallbackClippingOverlay(imgEl) {
    const clipCanvas = document.getElementById('editor-clipping-canvas');
    if (!clipCanvas) return;
    if ((!showShadowClip && !showHighlightClip) || !imgEl || !imgEl.naturalWidth || !imgEl.naturalHeight) {
      clipCanvas.classList.add('hidden');
      return;
    }

    const w = Math.min(400, imgEl.naturalWidth);
    const h = Math.max(1, Math.round(w * (imgEl.naturalHeight / imgEl.naturalWidth)));
    clipCanvas.width = w;
    clipCanvas.height = h;
    const ctx = clipCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    try {
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(imgEl, 0, 0, w, h);
      const imgData = ctx.getImageData(0, 0, w, h);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        if (showShadowClip && r <= 1 && g <= 1 && b <= 1) {
          d[i] = 40;
          d[i + 1] = 115;
          d[i + 2] = 255;
          d[i + 3] = 215;
        } else if (showHighlightClip && r >= 254 && g >= 254 && b >= 254) {
          d[i] = 255;
          d[i + 1] = 40;
          d[i + 2] = 40;
          d[i + 3] = 215;
        } else {
          d[i + 3] = 0;
        }
      }
      ctx.putImageData(imgData, 0, 0);
      clipCanvas.classList.remove('hidden');
    } catch (_err) {
      clipCanvas.classList.add('hidden');
    }
  }

  // ─── Before/After & Split-Wipe ───
  function toggleBeforeAfter(requestedMode = 'before') {
    if (!currentImage) return;
    beforeAfterMode = beforeAfterMode === requestedMode ? 'none' : requestedMode;
    updateBeforeAfterUI();
  }

  function updateBeforeAfterUI() {
    const btnBefore = document.getElementById('btn-before-after');
    const btnWipe = document.getElementById('btn-split-wipe');
    const beforeEl = document.getElementById('editor-before-image');
    const wipeEl = document.getElementById('before-after-wipe');

    btnBefore?.classList.toggle('active', beforeAfterMode === 'before');
    btnWipe?.classList.toggle('active', beforeAfterMode === 'wipe');

    if (beforeAfterMode === 'none') {
      beforeEl?.classList.add('hidden');
      wipeEl?.classList.add('hidden');
      if (beforeEl) beforeEl.style.clipPath = '';
    } else if (beforeAfterMode === 'before') {
      if (beforeEl) {
        if (beforeImageUrl && beforeEl.src !== beforeImageUrl) beforeEl.src = beforeImageUrl;
        beforeEl.style.clipPath = '';
        beforeEl.classList.remove('hidden');
      }
      wipeEl?.classList.add('hidden');
    } else if (beforeAfterMode === 'wipe') {
      if (beforeEl) {
        if (beforeImageUrl && beforeEl.src !== beforeImageUrl) beforeEl.src = beforeImageUrl;
        beforeEl.style.clipPath = `inset(0 ${100 - wipePercent}% 0 0)`;
        beforeEl.classList.remove('hidden');
      }
      if (wipeEl) {
        wipeEl.classList.remove('hidden');
        const line = wipeEl.querySelector('.wipe-line');
        const handle = wipeEl.querySelector('.wipe-handle');
        if (line) line.style.left = `${wipePercent}%`;
        if (handle) handle.style.left = `${wipePercent}%`;
      }
    }
  }

  function initWipeDragging() {
    const wipeEl = document.getElementById('before-after-wipe');
    const handle = wipeEl?.querySelector('.wipe-handle');
    if (!wipeEl || !handle) return;

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const wrapper = document.getElementById('editor-canvas-wrapper');
      if (!wrapper) return;

      const onMove = (ev) => {
        const rect = wrapper.getBoundingClientRect();
        if (rect.width <= 0) return;
        const pct = Math.max(0, Math.min(100, ((ev.clientX - rect.left) / rect.width) * 100));
        wipePercent = pct;
        updateBeforeAfterUI();
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (activeDragCleanup === cleanup) activeDragCleanup = null;
      };
      const cleanup = onUp;
      activeDragCleanup = cleanup;
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  // ─── Editor Zoom & Pan ───
  function updateZoomButtonsUI() {
    document.getElementById('btn-zoom-fit')?.classList.toggle('active', editorZoomMode === 'fit');
    document.getElementById('btn-zoom-100')?.classList.toggle('active', editorZoomMode === '100');
  }

  function zoomFit() {
    editorZoom = 1;
    editorZoomMode = 'fit';
    editorPanX = 0;
    editorPanY = 0;
    updateZoomButtonsUI();
    applyCanvasTransform();
  }

  function zoom100() {
    const imgEl = document.getElementById('editor-image');
    const container = document.getElementById('editor-canvas');
    if (!imgEl || !container || !imgEl.naturalWidth || !imgEl.clientWidth) {
      editorZoom = 2;
    } else {
      editorZoom = Math.max(1, Math.min(8, imgEl.naturalWidth / imgEl.clientWidth));
    }
    editorZoomMode = '100';
    editorPanX = 0;
    editorPanY = 0;
    updateZoomButtonsUI();
    applyCanvasTransform();
  }

  function clampEditorPan() {
    const wrapper = document.getElementById('editor-canvas-wrapper');
    const container = document.getElementById('editor-canvas');
    if (!wrapper || !container) return;
    const maxX = Math.max(0, (wrapper.clientWidth * editorZoom - container.clientWidth) / 2 + 40);
    const maxY = Math.max(0, (wrapper.clientHeight * editorZoom - container.clientHeight) / 2 + 40);
    editorPanX = Math.max(-maxX, Math.min(maxX, editorPanX));
    editorPanY = Math.max(-maxY, Math.min(maxY, editorPanY));
  }

  function applyCanvasTransform() {
    const wrapper = document.getElementById('editor-canvas-wrapper');
    if (!wrapper) return;
    if (editorZoom <= 1.001) {
      editorZoom = 1;
      editorPanX = 0;
      editorPanY = 0;
      wrapper.style.transform = '';
      wrapper.style.cursor = _isCropActive ? 'default' : 'default';
    } else {
      clampEditorPan();
      wrapper.style.transform = `translate(${editorPanX}px, ${editorPanY}px) scale(${editorZoom})`;
      wrapper.style.cursor = isEditorPanning ? 'grabbing' : (_isCropActive ? 'default' : 'grab');
    }
  }

  function initCanvasZoomAndPan() {
    const canvasArea = document.getElementById('editor-canvas');
    if (!canvasArea) return;

    canvasArea.addEventListener('wheel', (e) => {
      if (_isCropActive) return;
      e.preventDefault();
      const wrapper = document.getElementById('editor-canvas-wrapper');
      if (!wrapper) return;

      const oldScale = editorZoom;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const nextScale = Math.max(1, Math.min(8, oldScale * factor));

      if (nextScale <= 1.01) {
        zoomFit();
        return;
      }

      const rect = wrapper.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const dx = e.clientX - centerX;
      const dy = e.clientY - centerY;
      const ratio = nextScale / oldScale;

      editorPanX = dx - (dx - editorPanX) * ratio;
      editorPanY = dy - (dy - editorPanY) * ratio;
      editorZoom = nextScale;
      editorZoomMode = 'custom';
      updateZoomButtonsUI();
      applyCanvasTransform();
    }, { passive: false });

    canvasArea.addEventListener('mousedown', (e) => {
      if (_isCropActive || editorZoom <= 1) return;
      if (e.target.closest('.wipe-handle') || e.target.closest('.crop-box')) return;
      e.preventDefault();
      isEditorPanning = true;
      editorPanStartX = e.clientX - editorPanX;
      editorPanStartY = e.clientY - editorPanY;

      const onMove = (ev) => {
        if (!isEditorPanning) return;
        editorPanX = ev.clientX - editorPanStartX;
        editorPanY = ev.clientY - editorPanStartY;
        applyCanvasTransform();
      };
      const onUp = () => {
        isEditorPanning = false;
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (activeDragCleanup === cleanup) activeDragCleanup = null;
        applyCanvasTransform();
      };
      const cleanup = onUp;
      activeDragCleanup = cleanup;
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      applyCanvasTransform();
    });
  }

  // ─── Copy / Paste / Previous / Reset All ───
  function copyEdits() {
    if (typeof DevelopPresets === 'undefined') return;
    clipboardSettings = DevelopPresets.serializeOperations(operations, false);
    const json = JSON.stringify(clipboardSettings);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('wiphoto_develop_clipboard', json);
      }
    } catch (_err) {
      // Ignore storage errors
    }
    if (typeof Gallery !== 'undefined' && typeof Gallery.setDevelopClipboard === 'function') {
      Gallery.setDevelopClipboard(json);
    }
    Utils.toast('Настройки проявки скопированы', 'info');
  }

  function pasteEdits() {
    if (!clipboardSettings || typeof DevelopPresets === 'undefined') {
      Utils.toast('Буфер настроек пуст', 'warning');
      return;
    }
    applySettingsObject(clipboardSettings);
    Utils.toast('Настройки проявки применены', 'success');
  }

  function applyPreviousEdits() {
    if (!previousPhotoSettings || typeof DevelopPresets === 'undefined') {
      Utils.toast('Нет настроек предыдущего фото', 'warning');
      return;
    }
    applySettingsObject(previousPhotoSettings);
    Utils.toast('Применены настройки предыдущего фото', 'success');
  }

  function applySettingsObject(settingsObj) {
    const parsed = DevelopPresets.deserializeSettings(settingsObj);
    const nonSlider = operations.filter(op => ['rotate', 'flip_h', 'flip_v', 'crop'].includes(op.tool));
    const incoming = parsed.operations.filter(op => !['rotate', 'flip_h', 'flip_v', 'crop'].includes(op.tool));
    operations = [...nonSlider, ...incoming];
    syncAllControls();
    pushHistory();
    onOperationsCommitted(incoming.some(op => op.tool === 'straighten'));
  }

  function resetAll() {
    if (operations.length === 0) return;
    operations = [];
    activeCropRect = null;
    if (_isCropActive) cancelCrop();
    syncAllControls();
    pushHistory();
    onOperationsCommitted(true);
    Utils.toast('Все настройки сброшены', 'info');
  }

  function getClipboardSettings() {
    if (!clipboardSettings) return null;
    return JSON.stringify(clipboardSettings);
  }

  // ─── Save Image ───
  async function saveImage() {
    if (!currentImage || (operations.length === 0 && !activeCropRect)) {
      Utils.toast('Нечего сохранять', 'warning');
      return;
    }

    try {
      const outputPath = await API.openSaveDialog(currentImage.path);
      if (outputPath) {
        Utils.toast('Выполняется сохранение...', 'info', 3000);
        let cropPayload = activeCropRect;
        if (cropPayload && (!cropPayload.ref_width || !cropPayload.ref_height)) {
          const dims = getEffectiveImageDimensions(document.getElementById('editor-image'));
          if (dims.width > 0 && dims.height > 0) {
            cropPayload = { ...cropPayload, ref_width: dims.width, ref_height: dims.height };
          }
        }
        await API.saveCroppedEditedImage(currentImage.path, cropPayload, operations, outputPath, 95);
        persistCurrentDevelopSettings();
        Utils.toast('Изображение сохранено', 'success');
      }
    } catch (e) {
      Utils.toast(`Ошибка сохранения: ${e}`, 'error');
    }
  }

  // ─── History UI ───
  function renderHistory() {
    const list = document.getElementById('history-list');
    if (!list) return;
    list.innerHTML = '';

    const toolNames = {
      exposure: 'Экспозиция', contrast: 'Контраст', highlights: 'Светлые',
      shadows: 'Тени', whites: 'Белые', blacks: 'Чёрные',
      temperature: 'Температура', tint: 'Оттенок', vibrance: 'Сочность',
      saturation: 'Насыщенность', clarity: 'Чёткость', dehaze: 'Дымка',
      sharpness: 'Резкость', denoise: 'Шумоподавл.', vignette: 'Виньетка',
      rotate: 'Поворот', flip_h: 'Отразить ↔', flip_v: 'Отразить ↕',
      straighten: 'Горизонт', crop: 'Обрезка',
      tone_curve: 'Тоновая кривая', hsl: 'HSL', color_grade: 'Цветокоррекция',
    };

    const origItem = Utils.el('div', {
      className: `history-item${historyIndex === 0 ? ' active' : ''}`,
      onClick: () => goToHistoryIndex(0),
    }, [
      Utils.el('div', { className: 'history-dot' }),
      document.createTextNode('Оригинал'),
    ]);
    list.appendChild(origItem);

    historyStack.forEach((ops, idx) => {
      if (idx === 0) return;
      const lastOp = ops[ops.length - 1];
      const name = lastOp ? (toolNames[lastOp.tool] || lastOp.tool) : 'Изменение';
      let valueStr = '';
      if (lastOp && typeof lastOp.value === 'number') {
        valueStr = ` (${lastOp.value > 0 ? '+' : ''}${lastOp.value})`;
      }

      const item = Utils.el('div', {
        className: `history-item${idx === historyIndex ? ' active' : ''}${idx > historyIndex ? ' future' : ''}`,
        onClick: () => goToHistoryIndex(idx),
      }, [
        Utils.el('div', { className: 'history-dot' }),
        document.createTextNode(`${name}${valueStr}`),
      ]);
      list.appendChild(item);
    });
  }

  function goToHistoryIndex(idx) {
    if (idx < 0 || idx >= historyStack.length) return;
    historyIndex = idx;
    operations = cloneOps(historyStack[idx]);
    syncCropFromOperations();
    syncAllControls();
    onOperationsCommitted(true);
    renderHistory();
  }

  // ─── Presets ───
  function applyPreset(id) {
    if (typeof DevelopPresets === 'undefined') return;
    const preset = DevelopPresets.findBuiltinPreset(id);
    if (!preset) return;

    const nonSliderTools = ['rotate', 'flip_h', 'flip_v', 'crop'];
    const preserved = operations.filter(op => nonSliderTools.includes(op.tool));
    operations = [...preserved, ...preset.operations];

    syncAllControls();
    pushHistory();
    onOperationsCommitted(false);
    Utils.toast(`Применён пресет: ${preset.name}`, 'success');
  }

  function renderCustomPresetsList() {
    const container = document.getElementById('custom-presets-list');
    if (!container || typeof DevelopPresets === 'undefined') return;
    container.innerHTML = '';

    const presetsMap = DevelopPresets.loadUserPresets();
    Object.keys(presetsMap).forEach(key => {
      const item = Utils.el('div', {
        className: 'custom-preset-item',
        style: 'display: flex; align-items: center; justify-content: space-between; padding: 4px var(--space-xs); border-radius: var(--radius-sm); cursor: pointer;',
      }, [
        Utils.el('span', {
          className: 'preset-apply-link',
          textContent: key,
          style: 'flex: 1; font-size: 11px; color: var(--text-secondary);',
          onClick: () => applyCustomPreset(key, presetsMap[key]),
        }),
        Utils.el('button', {
          className: 'preset-delete-btn',
          textContent: '✕',
          style: 'background: transparent; border: none; color: var(--text-muted); cursor: pointer; font-size: 10px;',
          onClick: (e) => {
            e.stopPropagation();
            deleteCustomPreset(key);
          },
        }),
      ]);
      container.appendChild(item);
    });
  }

  function applyCustomPreset(name, presetData) {
    if (!presetData || typeof DevelopPresets === 'undefined') return;
    applySettingsObject(presetData);
    Utils.toast(`Применён пресет: ${name}`, 'success');
  }

  function deleteCustomPreset(name) {
    if (typeof DevelopPresets === 'undefined') return;
    if (!DevelopPresets.deleteUserPreset(name)) return;
    renderCustomPresetsList();
    Utils.toast(`Пресет "${name}" удалён`, 'success');
  }

  // ─── Crop & Straighten Visual Control ───
  function getEffectiveImageDimensions(imgEl) {
    const gpuCanvas = document.getElementById('editor-gpu-canvas');
    if (gpuCanvas && !gpuCanvas.classList.contains('hidden') && gpuCanvas.width > 0 && gpuCanvas.height > 0) {
      return { width: gpuCanvas.width, height: gpuCanvas.height };
    }
    const w = (imgEl && imgEl.naturalWidth > 0) ? imgEl.naturalWidth : (currentImage?.width || 0);
    const h = (imgEl && imgEl.naturalHeight > 0) ? imgEl.naturalHeight : (currentImage?.height || 0);
    return { width: w, height: h };
  }

  function toggleCropMode() {
    if (_isCropActive) {
      cancelCrop();
    } else {
      startCrop();
    }
  }

  function startCrop() {
    const imgEl = document.getElementById('editor-image');
    const wrapper = document.getElementById('editor-canvas-wrapper');
    if (!imgEl || !wrapper) return;

    zoomFit();
    _isCropActive = true;
    document.getElementById('btn-crop-tool')?.classList.add('active');
    document.getElementById('crop-ratio-toolbar')?.classList.remove('hidden');

    const cropBoxEl = document.getElementById('crop-box');
    cropBoxEl?.classList.remove('hidden');

    wrapper.style.width = '';
    wrapper.style.height = '';
    imgEl.style.position = '';
    imgEl.style.width = '';
    imgEl.style.height = '';
    imgEl.style.left = '';
    imgEl.style.top = '';
    imgEl.style.maxWidth = '100%';
    imgEl.style.maxHeight = '100%';

    document.querySelectorAll('.crop-ratio-toolbar button[data-ratio]').forEach(b => {
      b.classList.toggle('active', b.dataset.ratio === 'free');
    });
    cropRatio = 'free';

    const refEl = getVisiblePreviewElement();
    const cw = refEl?.clientWidth || imgEl.clientWidth;
    const ch = refEl?.clientHeight || imgEl.clientHeight;
    if (!cw || !ch) {
      cropBox = { left: 0, top: 0, width: 0, height: 0 };
      applyCropBoxStyles();
      return;
    }

    const w = cw * 0.8;
    const h = ch * 0.8;
    cropBox = { left: (cw - w) / 2, top: (ch - h) / 2, width: w, height: h };
    applyCropBoxStyles();
  }

  function getVisiblePreviewElement() {
    const gpuCanvas = document.getElementById('editor-gpu-canvas');
    if (gpuCanvas && !gpuCanvas.classList.contains('hidden') && gpuCanvas.clientWidth > 0) {
      return gpuCanvas;
    }
    return document.getElementById('editor-image');
  }

  function confirmCrop() {
    const imgEl = document.getElementById('editor-image');
    const refEl = getVisiblePreviewElement();
    if (!imgEl || !refEl || !currentImage) return;
    if (!refEl.clientWidth || !refEl.clientHeight) {
      Utils.toast('Изображение ещё загружается', 'warning');
      return;
    }

    const dims = getEffectiveImageDimensions(imgEl);
    if (!dims.width || !dims.height) return;

    const scaleX = dims.width / refEl.clientWidth;
    const scaleY = dims.height / refEl.clientHeight;

    activeCropRect = {
      x: Math.round(cropBox.left * scaleX),
      y: Math.round(cropBox.top * scaleY),
      width: Math.round(cropBox.width * scaleX),
      height: Math.round(cropBox.height * scaleY),
      ref_width: dims.width,
      ref_height: dims.height,
    };

    activeCropRect.x = Math.max(0, Math.min(activeCropRect.x, dims.width - 20));
    activeCropRect.y = Math.max(0, Math.min(activeCropRect.y, dims.height - 20));
    activeCropRect.width = Math.max(20, Math.min(activeCropRect.width, dims.width - activeCropRect.x));
    activeCropRect.height = Math.max(20, Math.min(activeCropRect.height, dims.height - activeCropRect.y));

    const existingIdx = operations.findIndex(op => op.tool === 'crop');
    if (existingIdx >= 0) {
      operations[existingIdx].value = activeCropRect;
    } else {
      operations.push({ tool: 'crop', value: activeCropRect });
    }

    pushHistory();
    persistCurrentDevelopSettings();
    cancelCrop();
    applyVisualCropPreview();
  }

  function cleanupActiveDrag() {
    if (typeof activeDragCleanup === 'function') {
      const fn = activeDragCleanup;
      activeDragCleanup = null;
      fn();
    }
  }

  function cancelCrop() {
    cleanupActiveDrag();
    _isCropActive = false;
    if (cropRafId !== null) {
      cancelAnimationFrame(cropRafId);
      cropRafId = null;
    }
    document.getElementById('btn-crop-tool')?.classList.remove('active');
    document.getElementById('crop-ratio-toolbar')?.classList.add('hidden');
    document.getElementById('crop-box')?.classList.add('hidden');
    applyVisualCropPreview();
  }

  function applyCropBoxStyles() {
    const el = document.getElementById('crop-box');
    if (!el) return;
    el.style.left = `${cropBox.left}px`;
    el.style.top = `${cropBox.top}px`;
    el.style.width = `${cropBox.width}px`;
    el.style.height = `${cropBox.height}px`;
  }

  function scheduleCropBoxRender() {
    if (cropRafId === null) {
      cropRafId = requestAnimationFrame(() => {
        cropRafId = null;
        applyCropBoxStyles();
      });
    }
  }

  function applyVisualCropPreview() {
    const wrapper = document.getElementById('editor-canvas-wrapper');
    const imgEl = document.getElementById('editor-image');
    const gpuCanvas = document.getElementById('editor-gpu-canvas');
    const beforeEl = document.getElementById('editor-before-image');
    const clipCanvas = document.getElementById('editor-clipping-canvas');
    if (!wrapper || !imgEl || !currentImage) return;

    const cropOp = operations.find(op => op.tool === 'crop');
    const crop = cropOp ? cropOp.value : null;

    if (crop && !_isCropActive) {
      const container = document.getElementById('editor-canvas');
      if (!container) return;
      const containerW = Math.max(1, container.clientWidth - 32);
      const containerH = Math.max(1, container.clientHeight - 32);

      const dims = getEffectiveImageDimensions(imgEl);
      if (!dims.width || !dims.height) return;

      const imgRatio = dims.width / dims.height;
      const containerRatio = containerW / containerH;

      let displayW, displayH;
      if (imgRatio > containerRatio) {
        displayW = containerW;
        displayH = containerW / imgRatio;
      } else {
        displayH = containerH;
        displayW = containerH * imgRatio;
      }

      const scaleX = displayW / dims.width;
      const scaleY = displayH / dims.height;

      const w = crop.width * scaleX;
      const h = crop.height * scaleY;
      const left = crop.x * scaleX;
      const top = crop.y * scaleY;

      wrapper.style.width = `${w}px`;
      wrapper.style.height = `${h}px`;
      [imgEl, gpuCanvas, beforeEl, clipCanvas].forEach(el => {
        if (!el) return;
        el.style.position = 'absolute';
        el.style.width = `${displayW}px`;
        el.style.height = `${displayH}px`;
        el.style.left = `-${left}px`;
        el.style.top = `-${top}px`;
        el.style.maxWidth = 'none';
        el.style.maxHeight = 'none';
      });
    } else {
      wrapper.style.width = '';
      wrapper.style.height = '';
      [imgEl, gpuCanvas, beforeEl, clipCanvas].forEach(el => {
        if (!el) return;
        el.style.position = '';
        el.style.width = '';
        el.style.height = '';
        el.style.left = '';
        el.style.top = '';
        el.style.maxWidth = '100%';
        el.style.maxHeight = '100%';
      });
    }
    applyCanvasTransform();
  }

  function swapCropOrientation() {
    if (cropRatio === 'free') {
      const refEl = getVisiblePreviewElement();
      const maxW = refEl?.clientWidth || 0;
      const maxH = refEl?.clientHeight || 0;
      if (!maxW || !maxH) return;
      const newW = Math.min(maxW, cropBox.height);
      const newH = Math.min(maxH, cropBox.width);
      cropBox.width = newW;
      cropBox.height = newH;
      if (cropBox.left + newW > maxW) cropBox.left = Math.max(0, maxW - newW);
      if (cropBox.top + newH > maxH) cropBox.top = Math.max(0, maxH - newH);
      applyCropBoxStyles();
      return;
    }
    const r = parseFloat(cropRatio);
    if (!r || !isFinite(r) || r <= 0) return;
    cropRatio = String(1 / r);
    updateCropBoxRatio();
  }

  function updateCropBoxRatio() {
    if (cropRatio === 'free') return;
    const ratio = parseFloat(cropRatio);
    if (!ratio || !isFinite(ratio)) return;

    const refEl = getVisiblePreviewElement();
    if (!refEl) return;
    const maxW = refEl.clientWidth;
    const maxH = refEl.clientHeight;
    if (!maxW || !maxH) return;

    let w = cropBox.width;
    let h = w / ratio;
    if (h > maxH) {
      h = maxH * 0.8;
      w = h * ratio;
    }
    if (w > maxW) {
      w = maxW * 0.8;
      h = w / ratio;
    }

    cropBox.width = w;
    cropBox.height = h;
    if (cropBox.left + w > maxW) cropBox.left = Math.max(0, maxW - w);
    if (cropBox.top + h > maxH) cropBox.top = Math.max(0, maxH - h);
    applyCropBoxStyles();
  }

  function initCropBoxDragging() {
    const box = document.getElementById('crop-box');
    if (!box) return;

    box.addEventListener('mousedown', (e) => {
      if (e.target.classList.contains('crop-handle')) return;
      e.preventDefault();

      const startX = e.clientX;
      const startY = e.clientY;
      const startLeft = cropBox.left;
      const startTop = cropBox.top;

      const refEl = getVisiblePreviewElement();
      if (!refEl) return;
      const maxW = refEl.clientWidth;
      const maxH = refEl.clientHeight;
      if (!maxW || !maxH) return;

      const onMouseMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        let newLeft = Math.max(0, startLeft + dx);
        let newTop = Math.max(0, startTop + dy);
        if (newLeft + cropBox.width > maxW) newLeft = Math.max(0, maxW - cropBox.width);
        if (newTop + cropBox.height > maxH) newTop = Math.max(0, maxH - cropBox.height);
        cropBox.left = newLeft;
        cropBox.top = newTop;
        scheduleCropBoxRender();
      };

      const onMouseUp = () => {
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        if (activeDragCleanup === onMouseUp) activeDragCleanup = null;
        if (cropRafId !== null) {
          cancelAnimationFrame(cropRafId);
          cropRafId = null;
        }
        applyCropBoxStyles();
      };

      activeDragCleanup = onMouseUp;
      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    document.querySelectorAll('.crop-handle').forEach(handle => {
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const type = handle.className.split(' ')[1];
        const startX = e.clientX;
        const startY = e.clientY;
        const startBox = { ...cropBox };

        const refEl = getVisiblePreviewElement();
        if (!refEl) return;
        const maxW = refEl.clientWidth;
        const maxH = refEl.clientHeight;
        if (!maxW || !maxH) return;

        const onMouseMove = (ev) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          cropBox = computeResizedCropBox(type, startBox, dx, dy, maxW, maxH, cropRatio);
          scheduleCropBoxRender();
        };

        const onMouseUp = () => {
          document.removeEventListener('mousemove', onMouseMove);
          document.removeEventListener('mouseup', onMouseUp);
          if (activeDragCleanup === onMouseUp) activeDragCleanup = null;
          if (cropRafId !== null) {
            cancelAnimationFrame(cropRafId);
            cropRafId = null;
          }
          applyCropBoxStyles();
        };

        activeDragCleanup = onMouseUp;
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
      });
    });
  }

  // ─── Editor Keyboard Shortcuts ───
  function handleEditorKeyDown(e) {
    const viewEl = document.getElementById('view-editor');
    if (!viewEl || !viewEl.classList.contains('active')) return;
    if (document.querySelector('.modal:not(.hidden)')) return;
    const cp = document.getElementById('command-palette');
    if (cp && !cp.classList.contains('hidden')) return;

    const activeEl = document.activeElement;
    if (activeEl && (
      (activeEl.tagName === 'INPUT' && activeEl.type !== 'range')
      || activeEl.tagName === 'TEXTAREA'
      || activeEl.tagName === 'SELECT'
      || activeEl.isContentEditable
    )) {
      return;
    }

    const noMod = !e.ctrlKey && !e.altKey && !e.metaKey;

    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      copyEdits();
      return;
    }
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      pasteEdits();
      return;
    }
    if (e.key === 'Enter' && _isCropActive) {
      e.preventDefault();
      confirmCrop();
      return;
    }
    if (noMod && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      toggleCropMode();
      return;
    }
    if (noMod && e.key === '\\') {
      e.preventDefault();
      toggleBeforeAfter('before');
      return;
    }
    if (noMod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      toggleBeforeAfter('wipe');
      return;
    }
    if (noMod && e.key.toLowerCase() === 'j') {
      e.preventDefault();
      toggleClippingWarnings();
      return;
    }
    if (noMod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (editorZoomMode === 'fit') zoom100();
      else zoomFit();
      return;
    }
    if (noMod && e.key === 'ArrowLeft') {
      e.preventDefault();
      stepPhoto(-1);
      return;
    }
    if (noMod && e.key === 'ArrowRight') {
      e.preventDefault();
      stepPhoto(1);
    }
  }

  return {
    init,
    open,
    close,
    undo,
    redo,
    saveImage,
    isCropActive: () => _isCropActive,
    cancelCrop,
    confirmCrop,
    copyEdits,
    pasteEdits,
    applyPreviousEdits,
    resetAll,
    getClipboardSettings,
    toggleBeforeAfter,
    toggleClippingWarnings,
    computeResizedCropBox,
    stepPhoto,
  };
})();

if (typeof window !== 'undefined') {
  window.Editor = Editor;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Editor;
}
