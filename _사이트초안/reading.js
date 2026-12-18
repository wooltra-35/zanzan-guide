/* Show four editorial cards first; keep all eight available without JS. */
(() => {
  'use strict';
  const section = document.querySelector('.reading-section');
  const viewport = document.getElementById('reading-viewport');
  const cards = [...(viewport?.querySelectorAll('.reading-item') || [])];
  const expand = section?.querySelector('.reading-toggle');
  const magazine = section?.querySelector('.reading-more');
  if (!section || !viewport || cards.length <= 4 || !expand || !magazine) return;

  function measure() {
    if (!section.classList.contains('is-collapsed')) return;
    const end = cards[3].getBoundingClientRect().bottom - viewport.getBoundingClientRect().top;
    viewport.style.setProperty('--reading-preview-height', `${Math.ceil(end + 86)}px`);
  }

  cards.slice(4).forEach(card => {
    card.inert = true;
    card.setAttribute('aria-hidden', 'true');
  });
  section.classList.add('is-collapsed');
  magazine.hidden = true;
  expand.hidden = false;
  measure();
  window.addEventListener('resize', measure);
  document.addEventListener('zanzan:languagechange', () => requestAnimationFrame(measure));
  if (window.ResizeObserver) new ResizeObserver(measure).observe(cards[3]);

  expand.addEventListener('click', () => {
    section.classList.remove('is-collapsed');
    viewport.style.removeProperty('--reading-preview-height');
    cards.slice(4).forEach(card => {
      card.inert = false;
      card.removeAttribute('aria-hidden');
    });
    expand.setAttribute('aria-expanded', 'true');
    expand.hidden = true;
    magazine.hidden = false;
    const firstNewTitle = cards[4].querySelector('strong');
    firstNewTitle.tabIndex = -1;
    firstNewTitle.focus();
  });
})();
