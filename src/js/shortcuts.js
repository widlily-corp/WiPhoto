// ═══ Global Keyboard Shortcuts Module ═══

const Shortcuts = (() => {
  let isInitialized = false;

  function init() {
    if (isInitialized) return;
    isInitialized = true;
    window.addEventListener('keydown', handleKeyDown);
  }

  async function handleKeyDown(e) {
    // Ignore shortcuts when user is typing in inputs or textareas
    const activeEl = document.activeElement;
    if (activeEl && (
      activeEl.tagName === 'INPUT' ||
      activeEl.tagName === 'TEXTAREA' ||
      activeEl.tagName === 'SELECT' ||
      activeEl.isContentEditable
    )) {
      // Allow Escape to close modals even if focused on input (unless CommandPalette handles it)
      if (e.key === 'Escape' && activeEl.id !== 'command-palette-input') {
        closeActiveOverlays();
      }
      return;
    }

    const noMod = !e.ctrlKey && !e.altKey && !e.metaKey;
    const selected = Gallery.getSelectedImages();
    const isEditorActive = document.getElementById('view-editor').classList.contains('active');
    const isViewerActive = !document.getElementById('fullscreen-viewer').classList.contains('hidden');
    const isSlideshowActive = !document.getElementById('slideshow-overlay').classList.contains('hidden');
    const isCompareActive = document.getElementById('compare-viewer') && !document.getElementById('compare-viewer').classList.contains('hidden');
    const hasOpenModal = !!document.querySelector('.modal:not(.hidden)');
    const isWelcomeActive = document.getElementById('welcome-screen')?.classList.contains('active');

    // ─── Universal Shortcuts ───
    if (e.key === 'Escape') {
      e.preventDefault();
      closeActiveOverlays();
      return;
    }

    if (hasOpenModal || isWelcomeActive) {
      return;
    }

    // ─── Editor Shortcuts ───
    if (isEditorActive) {
      if (e.ctrlKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        Editor.undo();
        return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        Editor.redo();
        return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        Editor.saveImage();
        return;
      }
      return; // Do not process gallery shortcuts when editor is active
    }

    // ─── Viewer / Slideshow Navigation Shortcuts ───
    if (isViewerActive || isSlideshowActive || isCompareActive) {
      return; // Handled by their respective modules
    }

    // ─── Survey Mode Shortcuts ───
    if (typeof SurveyMode !== 'undefined' && typeof SurveyMode.isOpen === 'function' && SurveyMode.isOpen()) {
      const lower = e.key.toLowerCase();
      if (noMod && lower === 'g') {
        e.preventDefault();
        SurveyMode.close();
        App.switchView('gallery');
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        SurveyMode.moveFocus(1);
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        SurveyMode.moveFocus(-1);
        return;
      }
      if (noMod && e.key >= '0' && e.key <= '5') {
        e.preventDefault();
        const r = parseInt(e.key, 10);
        SurveyMode.updateFocusedImage(img => { img.rating = r; });
        return;
      }
      if (noMod && lower === 'p') {
        e.preventDefault();
        SurveyMode.updateFocusedImage(img => { img.flag_status = 'picked'; });
        return;
      }
      if (noMod && lower === 'x') {
        e.preventDefault();
        SurveyMode.updateFocusedImage(img => { img.flag_status = 'rejected'; });
        return;
      }
      if (noMod && lower === 'u') {
        e.preventDefault();
        SurveyMode.updateFocusedImage(img => { img.flag_status = ''; });
        return;
      }
      const surveyColorMap = { '6': 'red', '7': 'yellow', '8': 'green', '9': 'blue' };
      if (noMod && e.key in surveyColorMap) {
        e.preventDefault();
        const c = surveyColorMap[e.key];
        SurveyMode.updateFocusedImage(img => { img.color_label = img.color_label === c ? '' : c; });
        return;
      }
      return;
    }

    // ─── Gallery / Main View Shortcuts ───

    // ─── Gallery Keyboard Navigation & Ergonomics ───
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      Gallery.navigateSelection('right', e.shiftKey);
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      Gallery.navigateSelection('left', e.shiftKey);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      Gallery.navigateSelection('down', e.shiftKey);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      Gallery.navigateSelection('up', e.shiftKey);
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      Gallery.navigateSelection('home', e.shiftKey);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      Gallery.navigateSelection('end', e.shiftKey);
      return;
    }
    if (e.key === 'PageUp') {
      e.preventDefault();
      Gallery.navigateSelection('pageup', e.shiftKey);
      return;
    }
    if (e.key === 'PageDown') {
      e.preventDefault();
      Gallery.navigateSelection('pagedown', e.shiftKey);
      return;
    }

    // Quick Search: Ctrl+F, /, or F3
    if ((e.ctrlKey && e.key.toLowerCase() === 'f') || e.key === '/' || e.key === 'F3') {
      const searchInput = document.getElementById('search-input');
      if (searchInput) {
        e.preventDefault();
        searchInput.focus();
        searchInput.select();
      }
      return;
    }

    // View Switching: G (Gallery), M (Map), T (Timeline)
    if (noMod) {
      if (e.key.toLowerCase() === 'g') {
        e.preventDefault();
        App.switchView('gallery');
        return;
      }
      if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        App.switchView('map');
        return;
      }
      if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        App.switchView('timeline');
        return;
      }
    }

    // C: Compare Mode when 2+ items selected
    if (noMod && e.key.toLowerCase() === 'c') {
      if (selected.length >= 2) {
        e.preventDefault();
        document.getElementById('btn-compare')?.click();
      }
      return;
    }

    // N: Survey Mode (2-6 selected photos side-by-side)
    if (noMod && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      if (typeof SurveyMode !== 'undefined') {
        SurveyMode.open(selected);
      }
      return;
    }

    // B: Quick Collection toggle
    if (noMod && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      if (typeof Gallery.toggleQuickCollection === 'function') {
        Gallery.toggleQuickCollection();
      }
      return;
    }

    // CapsLock: Auto-Advance toggle
    if (e.key === 'CapsLock') {
      if (typeof Gallery.toggleAutoAdvance === 'function') {
        Gallery.toggleAutoAdvance();
      }
      return;
    }

    // Tab / Shift+Tab: Toggle sidebars / Zen fullscreen chrome
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      if (e.shiftKey) {
        App.toggleZenMode?.();
      } else {
        App.toggleSidebars?.();
      }
      return;
    }

    // Ctrl+I: Toggle Right Sidebar Inspector
    if (e.ctrlKey && e.key.toLowerCase() === 'i') {
      e.preventDefault();
      const rightSidebar = document.getElementById('right-sidebar');
      if (rightSidebar) rightSidebar.classList.toggle('collapsed');
      return;
    }

    // Ctrl+[: Toggle Left Sidebar
    if (e.ctrlKey && e.key === '[') {
      e.preventDefault();
      document.getElementById('toggle-left')?.click();
      return;
    }

    // Ctrl+]: Toggle Right Sidebar
    if (e.ctrlKey && e.key === ']') {
      e.preventDefault();
      document.getElementById('toggle-right')?.click();
      return;
    }

    // Ctrl++ / Ctrl+-: Thumbnail Zoom Slider
    if ((e.key === '+' || e.key === '=') && e.ctrlKey) {
      e.preventDefault();
      const slider = document.getElementById('zoom-slider');
      if (slider) {
        slider.value = Math.min(320, parseInt(slider.value, 10) + 20);
        slider.dispatchEvent(new Event('input'));
      }
      return;
    }
    if (e.key === '-' && e.ctrlKey) {
      e.preventDefault();
      const slider = document.getElementById('zoom-slider');
      if (slider) {
        slider.value = Math.max(100, parseInt(slider.value, 10) - 20);
        slider.dispatchEvent(new Event('input'));
      }
      return;
    }

    
    // F8: Slideshow
    if (e.key === 'F8') {
      e.preventDefault();
      if (typeof Slideshow !== 'undefined') {
        Slideshow.start();
      }
      return;
    }

    // F2: Batch Rename
    if (e.key === 'F2') {
      e.preventDefault();
      if (typeof BatchOps !== 'undefined') {
        BatchOps.showRenameModal();
      }
      return;
    }

    // Ctrl+E: Batch Export
    if (e.ctrlKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      if (typeof BatchOps !== 'undefined') {
        BatchOps.showExportModal();
      }
      return;
    }

    // F1: About
    if (e.key === 'F1') {
      e.preventDefault();
      Settings.showAbout();
      return;
    }

    // Ctrl+,: Settings
    if (e.ctrlKey && e.key === ',') {
      e.preventDefault();
      Settings.open();
      return;
    }

    // Ctrl+D: Duplicate Search / Compare
    if (e.ctrlKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      Settings.showDuplicateFinder();
      return;
    }

    // Ctrl+A: Select All
    if (e.ctrlKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      Gallery.selectAll();
      return;
    }

    // E: Edit
    if (noMod && e.key.toLowerCase() === 'e') {
      if (selected.length === 1) {
        e.preventDefault();
        App.openEditor(selected[0]);
      }
      return;
    }

    // Space / F / Enter: Loupe Fullscreen Viewer
    if (noMod && (e.key === ' ' || e.key.toLowerCase() === 'f' || e.key === 'Enter')) {
      if (selected.length > 0) {
        e.preventDefault();
        Viewer.open(selected[0]);
      }
      return;
    }

    // Ctrl+Backspace: Delete all Rejected photos
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key === 'Backspace') {
      e.preventDefault();
      if (typeof Gallery.deleteRejected === 'function') {
        await Gallery.deleteRejected();
      }
      return;
    }

    // Ctrl+Shift+C / Ctrl+Shift+V: Copy / Paste Develop Settings
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      await Gallery.copyDevelopSettings?.();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      await Gallery.pasteDevelopSettings?.();
      return;
    }

    // Delete: Delete selected (delegates to App)
    if (noMod && e.key === 'Delete') {
      if (selected.length > 0) {
        e.preventDefault();
        await App.deleteSelected?.();
      }
      return;
    }

    // Ctrl+C: Copy selected (delegates to App)
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
      if (selected.length > 0) {
        e.preventDefault();
        await App.copySelected?.();
      }
      return;
    }

    // Ctrl+X: Move selected (delegates to App)
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'x') {
      if (selected.length > 0) {
        e.preventDefault();
        await App.moveSelected?.();
      }
      return;
    }

    // Ratings: 0-5
    if (noMod && e.key >= '0' && e.key <= '5') {
      if (selected.length > 0) {
        e.preventDefault();
        Gallery.setRating(parseInt(e.key, 10));
      }
      return;
    }

    // Flags: P (Pick), X (Reject), U (Unflag)
    if (noMod && e.key.toLowerCase() === 'p') {
      if (selected.length > 0) {
        e.preventDefault();
        Gallery.setFlagStatus('picked');
      }
      return;
    }
    if (noMod && e.key.toLowerCase() === 'x') {
      if (selected.length > 0) {
        e.preventDefault();
        Gallery.setFlagStatus('rejected');
      }
      return;
    }
    if (noMod && e.key.toLowerCase() === 'u') {
      if (selected.length > 0) {
        e.preventDefault();
        Gallery.setFlagStatus('');
      }
      return;
    }

    // Color Labels: 6-9
    // 6: Red, 7: Yellow, 8: Green, 9: Blue
    const colorMap = {
      '6': 'red',
      '7': 'yellow',
      '8': 'green',
      '9': 'blue'
    };
    if (noMod && e.key in colorMap) {
      if (selected.length > 0) {
        e.preventDefault();
        const color = colorMap[e.key];
        Gallery.setColorLabel(color);
      }
      return;
    }
  }

  function closeActiveOverlays() {
    // 0. If command palette is open, close it first
    const cp = document.getElementById('command-palette');
    if (cp && !cp.classList.contains('hidden')) {
      if (typeof CommandPalette !== 'undefined') CommandPalette.hide();
      return;
    }

    // 1. Close topmost open modal first (respecting OTA updater lock)
    const openModals = Array.from(document.querySelectorAll('.modal:not(.hidden)'));
    if (openModals.length > 0) {
      const topModal = openModals[openModals.length - 1];
      if (topModal.id === 'modal-updater') {
        const state = typeof getUpdaterState === 'function' ? getUpdaterState() : '';
        if (typeof UPDATER_STATES !== 'undefined' && (
          state === UPDATER_STATES.DOWNLOADING ||
          state === UPDATER_STATES.VERIFYING ||
          state === UPDATER_STATES.RESTARTING
        )) {
          return;
        }
        if (typeof hideUpdateModal === 'function') {
          hideUpdateModal();
        } else {
          topModal.classList.add('hidden');
        }
        return;
      }
      if (topModal.id === 'modal-duplicates' && typeof Settings !== 'undefined' && typeof Settings.cancelDuplicateSearch === 'function') {
        Settings.cancelDuplicateSearch();
      }
      topModal.classList.add('hidden');
      return;
    }

    // 2. If survey mode is active, close it
    if (typeof SurveyMode !== 'undefined' && typeof SurveyMode.isOpen === 'function' && SurveyMode.isOpen()) {
      SurveyMode.close();
      return;
    }

    // 3. If compare viewer is active, close it
    const compareViewer = document.getElementById('compare-viewer');
    if (compareViewer && !compareViewer.classList.contains('hidden')) {
      if (typeof CompareMode !== 'undefined') CompareMode.close();
      return;
    }

    // 3. If slideshow is active, close it
    const slideshow = document.getElementById('slideshow-overlay');
    if (slideshow && !slideshow.classList.contains('hidden')) {
      if (typeof Slideshow !== 'undefined') Slideshow.stop();
      return;
    }

    // 4. If fullscreen viewer is active, close it
    const viewer = document.getElementById('fullscreen-viewer');
    if (viewer && !viewer.classList.contains('hidden')) {
      if (typeof Viewer !== 'undefined') Viewer.close();
      return;
    }

    // 5. If editor is active, cancel crop first, else close editor
    const editor = document.getElementById('view-editor');
    if (editor && editor.classList.contains('active')) {
      if (typeof Editor !== 'undefined') {
        if (typeof Editor.isCropActive === 'function' && Editor.isCropActive()) {
          Editor.cancelCrop();
        } else {
          Editor.close();
        }
      }
      return;
    }
  }

  return { init };
})();

window.Shortcuts = Shortcuts;
