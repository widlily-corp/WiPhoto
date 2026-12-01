// ═══ Welcome Screen Module ═══

const Welcome = (() => {
  let activeScanToken = 0;
  let activeCleanup = null;

  function init() {
    document.getElementById('btn-select-folder')?.addEventListener('click', () => selectFolder());

    // Listen to external OS drag-drop on welcome screen
    if (typeof API.onFileDrop === 'function') {
      Promise.resolve(API.onFileDrop((payload) => {
        const isWelcomeActive = document.getElementById('welcome-screen')?.classList.contains('active');
        if (isWelcomeActive && payload?.paths && payload.paths.length > 0) {
          selectFolder(payload.paths[0]);
        }
      })).catch(() => {});
    }

    // Set version from API dynamically
    if (typeof API.getAppVersion === 'function') {
      API.getAppVersion().then(ver => {
        const welVer = document.querySelector('.welcome-version');
        if (welVer) {
          welVer.textContent = `v${ver} · Widlily Corporation`;
        }
      }).catch(err => {
        console.error("Failed to load app version:", err);
      });
    }
  }

  async function selectFolder(folderPath = null) {
    let unlistenProgress = null;
    let unlistenScanned = null;
    let unlistenBatch = null;
    let batchInterval = null;
    let scanToken = 0;

    const cleanup = () => {
      if (batchInterval) {
        clearInterval(batchInterval);
        batchInterval = null;
      }
      if (typeof unlistenProgress === 'function') {
        unlistenProgress();
        unlistenProgress = null;
      }
      if (typeof unlistenScanned === 'function') {
        unlistenScanned();
        unlistenScanned = null;
      }
      if (typeof unlistenBatch === 'function') {
        unlistenBatch();
        unlistenBatch = null;
      }
    };

    try {
      const folder = folderPath || await API.openFolderDialog();
      if (!folder) return;

      if (typeof activeCleanup === 'function') {
        activeCleanup();
      }
      scanToken = ++activeScanToken;
      activeCleanup = cleanup;

      Logger.debug('Welcome', "selectFolder initiated for folder: " + folder);

      const recursive = document.getElementById('checkbox-recursive')?.checked ?? true;

      // Show progress container on welcome (just in case they see it before switch)
      const progressEl = document.getElementById('scan-progress');
      const progressFill = document.getElementById('progress-fill');
      const progressText = document.getElementById('progress-text');
      if (progressEl) {
        progressEl.classList.remove('hidden');
        if (progressText) progressText.textContent = 'Подготовка к сканированию...';
        if (progressFill) progressFill.style.width = '0%';
      }

      // Reset gallery and transition to main app instantly
      Gallery.setImages([]);
      Sidebar.loadFolderTree(folder);
      document.getElementById('welcome-screen')?.classList.remove('active');
      document.getElementById('main-app')?.classList.add('active');
      App.currentFolder = folder;

      const galleryProgressEl = document.getElementById('gallery-scan-progress');
      const galleryProgressBar = document.getElementById('gallery-progress-bar');
      const scanningHudEl = document.getElementById('gallery-scanning-hud');
      const scanningHudFile = document.getElementById('scanning-hud-file');
      const scanningHudFill = document.getElementById('scanning-hud-fill');
      const scanningHudCount = document.getElementById('scanning-hud-count');
      const scanningHudPercent = document.getElementById('scanning-hud-percent');

      if (galleryProgressEl) {
        galleryProgressEl.classList.remove('hidden');
        if (galleryProgressBar) galleryProgressBar.style.width = '0%';
      }
      if (scanningHudEl) {
        scanningHudEl.classList.remove('hidden');
        if (scanningHudFill) scanningHudFill.style.width = '0%';
        if (scanningHudFile) scanningHudFile.textContent = 'Поиск и анализ файлов...';
        if (scanningHudCount) scanningHudCount.textContent = '0 / 0 файлов';
        if (scanningHudPercent) scanningHudPercent.textContent = '0%';
      }

      let scanBuffer = [];
      batchInterval = setInterval(() => {
        if (scanToken !== activeScanToken) return;
        if (scanBuffer.length > 0) {
          Gallery.addImageBatch(scanBuffer);
          scanBuffer = [];
        }
      }, 150);

      // Listen for progress events
      if (typeof API.onScanProgress === 'function') {
        unlistenProgress = await API.onScanProgress((data) => {
          if (scanToken !== activeScanToken || !data) return;
          const pct = data.total > 0 ? Math.round((data.current / data.total) * 100) : 0;
          if (progressEl) {
            if (progressFill) progressFill.style.width = `${pct}%`;
            if (progressText) progressText.textContent = `Сканирование: ${data.current} / ${data.total}`;
          }
          if (galleryProgressBar) {
            galleryProgressBar.style.width = `${pct}%`;
          }
          const fn = data.current_file ? Utils.getFilename(data.current_file) : '';
          if (scanningHudFill) scanningHudFill.style.width = `${pct}%`;
          if (scanningHudCount) scanningHudCount.textContent = `${data.current} / ${data.total} файлов`;
          if (scanningHudPercent) scanningHudPercent.textContent = `${pct}%`;
          if (scanningHudFile && fn) scanningHudFile.textContent = fn;

          const statusEl = document.getElementById('status-text');
          if (statusEl) statusEl.textContent = `Сканирование: ${data.current} / ${data.total} │ ${fn}`;
        });
        if (scanToken !== activeScanToken) { cleanup(); return; }
      }

      // Listen for progressive image scans
      if (typeof API.onImageScannedBatch === 'function') {
        unlistenBatch = await API.onImageScannedBatch((batch) => {
          if (scanToken !== activeScanToken) return;
          if (Array.isArray(batch)) {
            scanBuffer.push(...batch);
          } else if (batch) {
            scanBuffer.push(batch);
          }
        });
        if (scanToken !== activeScanToken) { cleanup(); return; }
      }
      if (typeof API.onImageScanned === 'function') {
        unlistenScanned = await API.onImageScanned((info) => {
          if (scanToken !== activeScanToken || !info) return;
          scanBuffer.push(info);
        });
        if (scanToken !== activeScanToken) { cleanup(); return; }
      }

      Logger.debug('Welcome', "Starting API.scanFolder IPC call");
      // Start scan
      const images = await API.scanFolder(folder, recursive);
      if (scanToken !== activeScanToken) return;

      const resultImages = Array.isArray(images) ? images : [];
      Logger.debug('Welcome', "API.scanFolder resolved with " + resultImages.length + " images");

      if (galleryProgressBar) {
        galleryProgressBar.style.width = '100%';
      }
      if (scanningHudFill) {
        scanningHudFill.style.width = '100%';
      }
      if (scanningHudPercent) {
        scanningHudPercent.textContent = '100%';
      }

      setTimeout(() => {
        if (scanToken !== activeScanToken) return;
        if (galleryProgressEl) {
          galleryProgressEl.classList.add('hidden');
        }
        if (scanningHudEl) {
          scanningHudEl.classList.add('hidden');
        }
      }, 500);

      // Final batch render
      if (scanBuffer.length > 0) {
        Gallery.addImageBatch(scanBuffer);
        scanBuffer = [];
      }

      if (resultImages.length === 0) {
        App.currentFolder = '';
        Utils.toast('Нет файлов для отображения', 'warning');
        document.getElementById('welcome-screen')?.classList.add('active');
        document.getElementById('main-app')?.classList.remove('active');
        if (progressEl) progressEl.classList.add('hidden');
        return;
      }

      // Final synchronization & sorting
      Gallery.setImages(resultImages);
      Utils.toast(`Загружено файлов: ${resultImages.length}`, 'success');

      // Layout report guarded with isDebug
      if (Logger.isDebug()) {
        setTimeout(() => {
          if (scanToken !== activeScanToken) return;
          const mainApp = document.getElementById('main-app');
          const mainContent = document.querySelector('.main-content');
          const leftSidebar = document.getElementById('left-sidebar');
          const centerArea = document.getElementById('center-area');
          const rightSidebar = document.getElementById('right-sidebar');
          const viewGallery = document.getElementById('view-gallery');
          const galleryGrid = document.getElementById('gallery-grid');
          
          const logCs = (el) => {
            if (!el) return 'NOT FOUND';
            const cs = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return `display=${cs.display}, height=${cs.height}, width=${cs.width}, position=${cs.position}, top=${r.top}, left=${r.left}, bottom=${r.bottom}, right=${r.right}`;
          };

          const report = `DOM layout dimensions report:
- #main-app: (${logCs(mainApp)})
- .main-content: (${logCs(mainContent)})
- #left-sidebar: (${logCs(leftSidebar)})
- #center-area: (${logCs(centerArea)})
- #right-sidebar: (${logCs(rightSidebar)})
- #view-gallery: (${logCs(viewGallery)})
- #gallery-grid: (${logCs(galleryGrid)})`;
          Logger.debug('Welcome', report);
        }, 800);
      }
    } catch (err) {
      if (scanToken !== activeScanToken) return;
      App.currentFolder = '';
      Logger.error('Welcome', "Scan folder failed", err);
      Utils.toast(`Ошибка сканирования: ${err}`, 'error');
      document.getElementById('welcome-screen')?.classList.add('active');
      document.getElementById('main-app')?.classList.remove('active');
      document.getElementById('scan-progress')?.classList.add('hidden');
      document.getElementById('gallery-scan-progress')?.classList.add('hidden');
      document.getElementById('gallery-scanning-hud')?.classList.add('hidden');
    } finally {
      cleanup();
      if (activeCleanup === cleanup) {
        activeCleanup = null;
      }
    }
  }

  return { init, selectFolder };
})();

window.Welcome = Welcome;
