// ═══ Batch Operations Module (Rename & Export) ═══

const BatchOps = (() => {
  let isInitialized = false;
  let isRenaming = false;
  let isExporting = false;

  function sanitizeFilenameStem(name) {
    return String(name || '').replace(/[\\/:*?"<>|]/g, '_').trim();
  }

  function init() {
    if (isInitialized) return;
    isInitialized = true;
    // ─── Rename Modal Triggers ───
    const patternSelect = document.getElementById('rename-pattern');
    patternSelect?.addEventListener('change', (e) => {
      const customGroup = document.getElementById('custom-prefix-group');
      if (customGroup) {
        if (e.target.value === 'custom') {
          customGroup.classList.remove('hidden');
        } else {
          customGroup.classList.add('hidden');
        }
      }
    });

    document.getElementById('btn-confirm-rename')?.addEventListener('click', confirmRename);

    // ─── Export Modal Triggers ───
    const exportFormat = document.getElementById('export-format');
    exportFormat?.addEventListener('change', (e) => {
      const qualityGroup = document.getElementById('export-quality-group');
      if (qualityGroup) {
        if (e.target.value === 'original' || e.target.value === 'png') {
          qualityGroup.classList.add('hidden');
        } else {
          qualityGroup.classList.remove('hidden');
        }
      }
    });

    const qualitySlider = document.getElementById('export-quality');
    if (qualitySlider) {
      qualitySlider.addEventListener('input', (e) => {
        const valSpan = document.getElementById('export-quality-value');
        if (valSpan) valSpan.textContent = e.target.value;
      });
    }

    document.getElementById('btn-confirm-export')?.addEventListener('click', confirmExport);
  }

  function showRenameModal() {
    const selected = Gallery.getSelectedImages();
    if (selected.length === 0) {
      Utils.toast('Выберите файлы для переименования', 'warning');
      return;
    }

    const countEl = document.getElementById('rename-count');
    if (countEl) countEl.textContent = selected.length;

    // Reset fields
    const pattern = document.getElementById('rename-pattern');
    if (pattern) {
      pattern.value = 'name_n';
      pattern.dispatchEvent(new Event('change'));
    }
    const customInput = document.getElementById('rename-custom-prefix');
    if (customInput) customInput.value = '';
    const startNum = document.getElementById('rename-start-num');
    if (startNum) startNum.value = '1';

    document.getElementById('modal-batch-rename')?.classList.remove('hidden');
  }

  async function confirmRename() {
    if (isRenaming) return;
    const selected = Gallery.getSelectedImages();
    if (selected.length === 0) return;

    const pattern = document.getElementById('rename-pattern').value;
    const startNumRaw = parseInt(document.getElementById('rename-start-num').value, 10);
    const startNum = Number.isFinite(startNumRaw) && startNumRaw >= 0 ? startNumRaw : 1;
    const customPrefix = sanitizeFilenameStem(document.getElementById('rename-custom-prefix').value);

    if (pattern === 'custom' && !customPrefix) {
      Utils.toast('Введите корректный префикс имени', 'warning');
      return;
    }

    const renameMap = [];
    selected.forEach((img, idx) => {
      const ext = Utils.getExtension(img.path);
      const sep = img.path.includes('/') ? '/' : '\\';
      const lastSep = img.path.lastIndexOf(sep);
      const dir = lastSep >= 0 ? img.path.substring(0, lastSep) : '';

      let stem = '';
      if (pattern === 'custom') {
        stem = customPrefix;
      } else if (pattern === 'date_n') {
        const d = Utils.parseExifDate(img.date_taken);
        if (d) {
          const y = d.getFullYear();
          const m = String(d.getMonth() + 1).padStart(2, '0');
          const day = String(d.getDate()).padStart(2, '0');
          stem = `${y}-${m}-${day}`;
        } else {
          stem = 'date-unknown';
        }
      } else {
        const origName = img.filename || Utils.getFilename(img.path);
        const dotIdx = origName.lastIndexOf('.');
        stem = sanitizeFilenameStem(dotIdx > 0 ? origName.substring(0, dotIdx) : origName) || 'file';
      }

      const newName = ext ? `${stem}_${startNum + idx}.${ext}` : `${stem}_${startNum + idx}`;
      const newPath = dir ? `${dir}${sep}${newName}` : newName;
      renameMap.push([img.path, newPath]);
    });

    isRenaming = true;
    try {
      const renamedCount = await API.batchRename(renameMap);
      if (renamedCount > 0) {
        if (renamedCount === renameMap.length) {
          // Sync paths in local memory when all succeeded
          renameMap.forEach(([oldPath, newPath]) => {
            const img = Gallery.getAllImages().find(i => i.path === oldPath);
            if (img) {
              img.path = newPath;
              img.filename = Utils.getFilename(newPath);
            }
            if (typeof Gallery.renameSelectedPath === 'function') {
              Gallery.renameSelectedPath(oldPath, newPath);
            }
          });
          Gallery.applyFilters();
        } else if (typeof App !== 'undefined' && App.currentFolder) {
          // Partial rename (e.g. skipped collisions): rescan to match disk state
          const recursive = document.getElementById('checkbox-recursive')?.checked ?? true;
          const refreshed = await API.scanFolder(App.currentFolder, recursive);
          Gallery.setImages(refreshed);
        }
        Utils.toast(`Успешно переименовано файлов: ${renamedCount}`, 'success');
      }
      document.getElementById('modal-batch-rename')?.classList.add('hidden');
    } catch (err) {
      Utils.toast(`Ошибка пакетного переименования: ${err}`, 'error');
    } finally {
      isRenaming = false;
    }
  }

  function showExportModal() {
    const selected = Gallery.getSelectedImages();
    if (selected.length === 0) {
      Utils.toast('Выберите файлы для экспорта', 'warning');
      return;
    }

    const countEl = document.getElementById('export-count');
    if (countEl) countEl.textContent = selected.length;

    // Reset fields
    const format = document.getElementById('export-format');
    if (format) {
      format.value = 'original';
      format.dispatchEvent(new Event('change'));
    }
    const quality = document.getElementById('export-quality');
    if (quality) quality.value = '90';
    const qualityVal = document.getElementById('export-quality-value');
    if (qualityVal) qualityVal.textContent = '90';
    const maxW = document.getElementById('export-max-w');
    if (maxW) maxW.value = '';
    const maxH = document.getElementById('export-max-h');
    if (maxH) maxH.value = '';
    const watermark = document.getElementById('export-watermark');
    if (watermark) watermark.value = '';

    document.getElementById('modal-batch-export')?.classList.remove('hidden');
  }

  async function confirmExport() {
    if (isExporting) return;
    const selected = Gallery.getSelectedImages();
    if (selected.length === 0) return;

    const maxWRaw = document.getElementById('export-max-w').value.trim();
    const maxHRaw = document.getElementById('export-max-h').value.trim();
    const parsedMaxW = maxWRaw ? parseInt(maxWRaw, 10) : null;
    const parsedMaxH = maxHRaw ? parseInt(maxHRaw, 10) : null;

    if ((maxWRaw && (!Number.isFinite(parsedMaxW) || parsedMaxW <= 0)) ||
        (maxHRaw && (!Number.isFinite(parsedMaxH) || parsedMaxH <= 0))) {
      Utils.toast('Ширина и высота должны быть положительными числами', 'warning');
      return;
    }

    isExporting = true;
    try {
      const destDir = await API.openFolderDialog();
      if (!destDir) return;

      const format = document.getElementById('export-format').value;
      const qualityRaw = parseInt(document.getElementById('export-quality').value, 10);
      const quality = Number.isFinite(qualityRaw) ? Math.min(100, Math.max(10, qualityRaw)) : 90;
      const watermarkText = document.getElementById('export-watermark').value.trim();

      const paths = selected.map(i => i.path);

      Utils.toast('Выполняется экспорт файлов...', 'info', 3000);
      document.getElementById('modal-batch-export')?.classList.add('hidden');

      const exportedCount = await API.exportFiles(
        paths,
        destDir,
        format,
        quality,
        parsedMaxW,
        parsedMaxH,
        watermarkText
      );
      Utils.toast(`Экспорт завершен! Обработано файлов: ${exportedCount}`, 'success');
    } catch (err) {
      Utils.toast(`Ошибка экспорта: ${err}`, 'error');
    } finally {
      isExporting = false;
    }
  }

  return { init, showRenameModal, showExportModal };
})();

window.BatchOps = BatchOps;
