/* A user-controlled, swipeable rail; never auto-advances. */
(() => {
  'use strict';
  const rail = document.getElementById('instagram-rail');
  const prev = document.querySelector('.carousel-prev');
  const next = document.querySelector('.carousel-next');
  const progress = document.querySelector('.rail-progress-fill');
  if (!rail) return;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  function refresh() {
    if (prev) prev.disabled = rail.scrollLeft < 2;
    if (next) next.disabled = rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 2;
    const max = Math.max(0, rail.scrollWidth - rail.clientWidth);
    const count = rail.querySelectorAll('.social-tile').length;
    if (progress && count) progress.style.width = `${(100 / count) + (100 - 100 / count) * (max ? rail.scrollLeft / max : 1)}%`;
  }
  function move(direction) {
    const tile = rail.querySelector('.social-tile');
    if (!tile) return;
    const gap = parseFloat(getComputedStyle(rail).gap) || 0;
    rail.scrollBy({ left: direction * (tile.getBoundingClientRect().width + gap), behavior: reducedMotion.matches ? 'instant' : 'smooth' });
  }
  if (prev) prev.addEventListener('click', () => move(-1));
  if (next) next.addEventListener('click', () => move(1));
  rail.addEventListener('scroll', refresh, { passive: true });
  window.addEventListener('resize', refresh);
  refresh();
})();
