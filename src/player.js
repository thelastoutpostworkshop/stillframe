'use strict';

(() => {
  const image = document.getElementById('slide-image');
  const message = document.getElementById('slide-message');
  const controls = document.getElementById('controls');
  const counter = document.getElementById('slide-counter');
  const name = document.getElementById('slide-name');
  const previous = document.getElementById('previous');
  const next = document.getElementById('next');
  const toggle = document.getElementById('toggle-play');
  const progress = document.getElementById('progress');
  const pauseCue = document.getElementById('pause-cue');
  let images = [];
  let previewMode = false;
  let playbackReady = false;
  let duration = 5000;
  let loop = true;
  let index = 0;
  let playing = true;
  let ended = false;
  let loading = true;
  let timer;
  let pauseCueTimer;
  let deadline = 0;
  let remaining = duration;
  let generation = 0;
  let nextImage;
  const failed = new Set();

  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  function hidePauseCue() {
    clearTimeout(pauseCueTimer);
    pauseCueTimer = undefined;
    pauseCue.hidden = true;
  }

  function showPauseCue() {
    hidePauseCue();
    pauseCue.hidden = false;
    pauseCueTimer = setTimeout(hidePauseCue, 1500);
  }

  function closePlayback() {
    hidePauseCue();
    window.slideshow.closePlayback();
  }

  function setControlsVisible(visible) {
    visible = visible && playbackReady && !previewMode;
    controls.classList.toggle('hidden', !visible);
    controls.inert = !visible;
    document.body.classList.toggle('controls-hidden', !visible);
  }

  function handleMouseMove(event) {
    const bounds = controls.getBoundingClientRect();
    const hoveringControls = !controls.classList.contains('hidden')
      && event.clientX >= bounds.left && event.clientX <= bounds.right
      && event.clientY >= bounds.top && event.clientY <= bounds.bottom;
    setControlsVisible(event.clientY <= 64 || hoveringControls);
  }

  function updateControls() {
    document.body.dataset.slideIndex = String(index);
    document.body.dataset.playbackState = ended ? 'ended' : loading ? 'loading' : previewMode ? 'preview' : playing ? 'playing' : 'paused';
    counter.textContent = images.length ? `${index + 1} / ${images.length}` : '—';
    name.textContent = images[index]?.name || '';
    toggle.textContent = playing ? 'Ⅱ' : '▶';
    toggle.setAttribute('aria-label', ended ? 'Restart slideshow' : playing ? 'Pause slideshow' : 'Resume slideshow');
    toggle.title = ended ? 'Restart slideshow (Space)' : playing ? 'Pause (Space)' : 'Resume (Space)';
    previous.disabled = previewMode || !images.length || (!loop && index === 0);
    next.disabled = previewMode || !images.length || (!loop && index === images.length - 1);
  }

  function schedule() {
    clearTimer();
    if (previewMode || !playing || loading || ended || !images.length) return;
    deadline = performance.now() + remaining;
    timer = setTimeout(() => advance(1), remaining);
  }

  function finish() {
    clearTimer();
    hidePauseCue();
    playing = false;
    ended = true;
    remaining = 0;
    message.textContent = 'Slideshow complete.\nPress Space to replay, or Escape to return.';
    updateControls();
  }

  function preloadNext() {
    if (previewMode) return;
    const nextIndex = index + 1 < images.length ? index + 1 : loop ? 0 : -1;
    if (nextIndex === -1) return;
    nextImage = new Image();
    nextImage.src = images[nextIndex].src;
  }

  function showSlide(newIndex) {
    clearTimer();
    const token = ++generation;
    index = newIndex;
    loading = true;
    ended = false;
    remaining = duration;
    progress.style.width = '0%';
    message.textContent = image.hasAttribute('src') ? '' : 'Loading image…';
    updateControls();
    const pending = new Image();
    pending.onload = () => {
      if (token !== generation) return;
      failed.delete(images[index].id);
      image.src = images[index].src;
      image.alt = images[index].name;
      image.hidden = false;
      loading = false;
      message.textContent = '';
      updateControls();
      if (!previewMode) {
        schedule();
        preloadNext();
      }
    };
    pending.onerror = () => {
      if (token !== generation) return;
      failed.add(images[index].id);
      image.hidden = true;
      loading = false;
      message.textContent = `Could not open ${images[index].name}.\nThe file may have moved or may not be a readable image.`;
      if (previewMode) {
        message.textContent += '\nUse Left/Right arrows to change images, or Escape to return.';
        updateControls();
        return;
      }
      if (failed.size === images.length) {
        playing = false;
        hidePauseCue();
        message.textContent = 'None of these images could be opened.\nPress Escape to add other images.';
      }
      remaining = Math.min(duration, 1500);
      updateControls();
      schedule();
    };
    pending.src = images[index].src;
  }

  function advance(direction) {
    if (!images.length) return;
    const target = index + direction;
    if (previewMode) {
      if (target >= 0 && target < images.length) showSlide(target);
      return;
    }
    if (target >= images.length && !loop) return finish();
    if (target < 0 && !loop) return;
    showSlide((target + images.length) % images.length);
  }

  function togglePlayback() {
    if (previewMode || !images.length) return;
    if (ended) {
      hidePauseCue();
      playing = true;
      showSlide(0);
      return;
    }
    if (playing) {
      if (timer) remaining = Math.max(0, deadline - performance.now());
      clearTimer();
      playing = false;
      showPauseCue();
    } else {
      playing = true;
      hidePauseCue();
      schedule();
    }
    updateControls();
  }

  function updateProgress() {
    if (previewMode) return;
    const timeLeft = timer ? Math.max(0, deadline - performance.now()) : remaining;
    if (!loading) progress.style.width = `${Math.min(100, Math.max(0, (1 - timeLeft / duration) * 100))}%`;
    requestAnimationFrame(updateProgress);
  }

  previous.addEventListener('click', () => advance(-1));
  next.addEventListener('click', () => advance(1));
  toggle.addEventListener('click', togglePlayback);
  document.getElementById('exit').addEventListener('click', closePlayback);
  document.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') { closePlayback(); return; }
    if (previewMode) {
      if (event.code === 'Space' || event.key.startsWith('Arrow')) event.preventDefault();
      if (event.key === 'ArrowRight') advance(1);
      else if (event.key === 'ArrowLeft') advance(-1);
      return;
    }
    if (event.code === 'Space') { event.preventDefault(); togglePlayback(); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); advance(1); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); advance(-1); }
  });
  document.addEventListener('mousemove', handleMouseMove);
  document.addEventListener('mouseleave', () => setControlsVisible(false));
  window.addEventListener('blur', () => setControlsVisible(false));
  window.addEventListener('beforeunload', hidePauseCue);

  (async () => {
    try {
      const playback = await window.slideshow.getPlayback();
      previewMode = playback?.mode === 'preview';
      document.body.dataset.playbackMode = previewMode ? 'preview' : 'slideshow';
      document.getElementById('stage').setAttribute('aria-label', previewMode ? 'Fullscreen image preview' : 'Fullscreen slideshow');
      if (!playback?.images?.length) throw new Error(previewMode ? 'There is no image to preview.' : 'There are no images in this slideshow.');
      images = playback.images;
      if (previewMode) {
        playing = false;
        toggle.disabled = true;
      } else {
        duration = playback.durationSeconds * 1000;
        loop = playback.loop;
      }
      playbackReady = true;
      setControlsVisible(false);
      showSlide(previewMode ? playback.startIndex : 0);
      if (!previewMode) updateProgress();
    } catch (error) {
      hidePauseCue();
      playing = false;
      loading = false;
      toggle.disabled = true;
      playbackReady = true;
      message.textContent = `${error.message || 'Could not start the slideshow.'}\nPress Escape to return.`;
      updateControls();
    }
  })();
})();
