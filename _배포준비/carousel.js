/* A user-controlled, swipeable rail; never auto-advances. */
(() => {
  'use strict';
  const rail = document.getElementById('instagram-rail');
  const prev = document.querySelector('.carousel-prev');
  const next = document.querySelector('.carousel-next');
  const progress = document.querySelector('.rail-progress-fill');
  if (!rail) return;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const isRtl = () => getComputedStyle(rail).direction === 'rtl';
  function position() {
    const max = Math.max(0, rail.scrollWidth - rail.clientWidth);
    if (!isRtl()) return rail.scrollLeft;
    // RTL: modern engines use 0..-max, legacy WebKit uses max..0. Normalize to 0..max from the start edge.
    return rail.scrollLeft <= 0 ? -rail.scrollLeft : max - rail.scrollLeft;
  }
  function refresh() {
    const x = position();
    const max = Math.max(0, rail.scrollWidth - rail.clientWidth);
    if (prev) prev.disabled = x < 2;
    if (next) next.disabled = x + rail.clientWidth >= rail.scrollWidth - 2;
    const count = rail.querySelectorAll('.social-tile').length;
    if (progress && count) progress.style.width = `${(100 / count) + (100 - 100 / count) * (max ? x / max : 1)}%`;
  }
  function move(direction) {
    const tile = rail.querySelector('.social-tile');
    if (!tile) return;
    const gap = parseFloat(getComputedStyle(rail).gap) || 0;
    const sign = isRtl() ? -1 : 1;
    rail.scrollBy({ left: sign * direction * (tile.getBoundingClientRect().width + gap), behavior: reducedMotion.matches ? 'instant' : 'smooth' });
  }
  if (prev) prev.addEventListener('click', () => move(-1));
  if (next) next.addEventListener('click', () => move(1));
  rail.addEventListener('scroll', refresh, { passive: true });
  window.addEventListener('resize', refresh);
  document.addEventListener('zanzan:languagechange', () => requestAnimationFrame(refresh));
  refresh();
})();
