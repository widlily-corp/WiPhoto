// ═══ Slideshow Module ═══

const Slideshow = (() => {
  let isInitialized = false;
  let isActive = false;
  let images = [];
  let currentIndex = -1;
  let isPlaying = false;
  let timerId = null;
  let slideRequestId = 0;
  const slideInterval = 4000; // 4 seconds per slide

  const overlay = () => document.getElementById('slideshow-overlay');
  const imageEl = () => document.getElementById('slideshow-image');
  const pauseBtn = () => document.getElementById('slideshow-pause');

  function init() {
    if (isInitialized) return;
    isInitialized = true;
    document.getElementById('slideshow-prev')?.addEventListener('click', prev);
    document.getElementById('slideshow-pause')?.addEventListener('click', togglePlay);
    document.getElementById('slideshow-next')?.addEventListener('click', next);
    document.getElementById('slideshow-close')?.addEventListener('click', stop);
  }

  function start() {
    if (isActive) {
      stop();
    }

    images = Gallery.getFilteredImages().filter(img => !img.is_video);
    if (images.length === 0) {
      Utils.toast('Нет изображений для слайдшоу', 'warning');
      return;
    }

    currentIndex = -1;
    const selected = Gallery.getSelectedImages().filter(img => !img.is_video);
    if (selected.length > 0) {
      currentIndex = images.findIndex(img => img.path === selected[0].path);
    }
    if (currentIndex < 0) {
      currentIndex = 0;
    }

    isActive = true;
    overlay()?.classList.remove('hidden');
    isPlaying = true;
    updatePauseButton();

    showSlide();

    window.addEventListener('keydown', handleSlideshowKeys);
  }

  function stop() {
    isActive = false;
    isPlaying = false;
    slideRequestId++;
    stopTimer();
    overlay()?.classList.add('hidden');
    const img = imageEl();
    if (img) img.removeAttribute('src');

    window.removeEventListener('keydown', handleSlideshowKeys);
  }

  function togglePlay() {
    isPlaying = !isPlaying;
    updatePauseButton();
    if (isPlaying) {
      next();
    } else {
      stopTimer();
    }
  }

  function next() {
    if (images.length === 0) return;
    stopTimer();
    currentIndex = (currentIndex + 1) % images.length;
    showSlide();
  }

  function prev() {
    if (images.length === 0) return;
    stopTimer();
    currentIndex = (currentIndex - 1 + images.length) % images.length;
    showSlide();
  }

  function scheduleNextSlide(reqId) {
    stopTimer();
    if (isPlaying && isActive && reqId === slideRequestId) {
      timerId = setTimeout(next, slideInterval);
    }
  }

  async function showSlide() {
    if (!isActive || currentIndex < 0 || currentIndex >= images.length) return;
    const reqId = ++slideRequestId;
    stopTimer();
    const imgInfo = images[currentIndex];
    const img = imageEl();
    if (!img) return;

    img.style.opacity = '0';

    try {
      const fullPath = await API.loadFullImage(imgInfo.path, 2500);
      if (!isActive || reqId !== slideRequestId) return;
      const src = Utils.assetUrl(fullPath);

      const tempImg = new Image();
      tempImg.onload = () => {
        if (!isActive || reqId !== slideRequestId) return;
        img.src = src;
        img.style.opacity = '1';
        scheduleNextSlide(reqId);
      };
      tempImg.onerror = () => {
        if (!isActive || reqId !== slideRequestId) return;
        Logger.error('Slideshow', `Failed to decode slide at ${imgInfo.path}`);
        img.removeAttribute('src');
        img.style.opacity = '0.3';
        scheduleNextSlide(reqId);
      };
      tempImg.src = src;
    } catch (err) {
      if (!isActive || reqId !== slideRequestId) return;
      Logger.error('Slideshow', `Failed to load slide at ${imgInfo.path}`, err);
      img.removeAttribute('src');
      img.style.opacity = '0.3';
      scheduleNextSlide(reqId);
    }
  }

  function stopTimer() {
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
  }

  function updatePauseButton() {
    const btn = pauseBtn();
    if (btn) {
      btn.textContent = isPlaying ? '⏸' : '▶';
    }
  }

  function handleSlideshowKeys(e) {
    const ov = overlay();
    if (!ov || ov.classList.contains('hidden')) return;

    switch (e.key) {
      case ' ':
        e.preventDefault();
        togglePlay();
        break;
      case 'ArrowRight':
        e.preventDefault();
        next();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        prev();
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        stop();
        break;
    }
  }

  return { init, start, stop };
})();

if (typeof window !== 'undefined') {
  window.Slideshow = Slideshow;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Slideshow;
}
