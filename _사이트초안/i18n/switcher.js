/* Offline-capable guest-guide translations; no external translation service. */
(() => {
  'use strict';
  const pack = window.ZANZAN_I18N;
  const control = document.querySelector('.language-control');
  const trigger = document.getElementById('language-trigger');
  const menu = document.getElementById('language-menu');
  const current = document.getElementById('language-current');
  const icon = document.getElementById('language-icon');
  const options = [...(menu?.querySelectorAll('[data-lang]') || [])];
  if (!pack || !control || !trigger || !menu || !current || !icon || options.length !== 9) return;
  const nativeLabels = { ko: '한국어', en: 'English', ja: '日本語', 'zh-CN': '简体中文', 'zh-TW': '繁體中文', es: 'Español', de: 'Deutsch', fr: 'Français', ar: 'العربية' };
  const languages = ['ko', 'en', 'zh-CN', 'zh-TW', 'ja', 'es', 'de', 'fr', 'ar'];
  const keyIndex = new Map(pack.ko.map((text, index) => [text, index]));
  const originalTitle = document.title;
  const description = document.querySelector('meta[name="description"]');
  const originalDescription = description?.content || '';
  const textNodes = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.nodeValue.trim() || ['SCRIPT', 'STYLE'].includes(node.parentElement?.tagName)) continue;
    const original = node.nodeValue;
    const key = original.trim();
    if (keyIndex.has(key)) textNodes.push({ node, original, key });
  }
  const attributes = [];
  document.querySelectorAll('[alt], [aria-label], [title]').forEach(element => {
    for (const attribute of ['alt', 'aria-label', 'title']) {
      if (element.hasAttribute(attribute)) {
        attributes.push({ element, attribute, original: element.getAttribute(attribute) });
      }
    }
  });
  function textFor(key, language) {
    if (language === 'ko') return key;
    const index = keyIndex.get(key);
    return index === undefined ? key : (pack[language]?.[index] || key);
  }
  function setLanguage(language, updateUrl = false) {
    if (!languages.includes(language)) language = 'ko';
    for (const { node, original, key } of textNodes) {
      const left = original.match(/^\s*/u)[0];
      const right = original.match(/\s*$/u)[0];
      node.nodeValue = left + textFor(key, language) + right;
    }
    for (const { element, attribute, original } of attributes) {
      element.setAttribute(attribute, textFor(original, language));
    }
    document.title = textFor(originalTitle, language);
    if (description) description.content = textFor(originalDescription, language);
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    current.textContent = nativeLabels[language];
    icon.setAttribute('src', `images/language-${language}.svg`);
    options.forEach(option => option.setAttribute('aria-pressed', String(option.dataset.lang === language)));
    try { localStorage.setItem('zanzan-guide-language', language); } catch (_) { /* private mode */ }
    document.dispatchEvent(new CustomEvent('zanzan:languagechange', { detail: { language } }));
    if (updateUrl) {
      try {
        const url = new URL(location.href);
        if (language === 'ko') url.searchParams.delete('lang');
        else url.searchParams.set('lang', language);
        history.replaceState(null, '', url);
      } catch (_) { /* file:// and restrictive browsers may reject URL changes */ }
    }
  }
  const query = new URLSearchParams(location.search).get('lang');
  let saved = null;
  try { saved = localStorage.getItem('zanzan-guide-language'); } catch (_) { /* private mode */ }
  const browserLanguage = (navigator.languages || [navigator.language]).map(value => {
    const lower = value.toLowerCase();
    if (lower.startsWith('zh')) return (lower.includes('hant') || /^zh-(tw|hk|mo)\b/.test(lower)) ? 'zh-TW' : 'zh-CN';
    if (lower.startsWith('ja')) return 'ja';
    if (lower.startsWith('en')) return 'en';
    if (lower.startsWith('es')) return 'es';
    if (lower.startsWith('de')) return 'de';
    if (lower.startsWith('fr')) return 'fr';
    if (lower.startsWith('ar')) return 'ar';
    if (lower.startsWith('ko')) return 'ko';
    return null;
  }).find(Boolean);
  setLanguage(languages.includes(query) ? query : (languages.includes(saved) ? saved : (browserLanguage || 'ko')));
  function toggleMenu(open) {
    menu.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
  }
  trigger.addEventListener('click', () => toggleMenu(menu.hidden));
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      toggleMenu(true);
      (event.key === 'ArrowDown' ? options.find(option => option.dataset.lang === document.documentElement.lang) : options.at(-1)).focus();
    }
  });
  menu.addEventListener('click', event => {
    const option = event.target.closest('[data-lang]');
    if (!option) return;
    setLanguage(option.dataset.lang, true);
    toggleMenu(false);
    trigger.focus();
  });
  menu.addEventListener('keydown', event => {
    const currentIndex = options.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault(); toggleMenu(false); trigger.focus();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 :
        (currentIndex + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      options[nextIndex].focus();
    }
  });
  document.addEventListener('pointerdown', event => {
    if (!control.contains(event.target)) toggleMenu(false);
  });
  control.addEventListener('focusout', event => {
    if (!control.contains(event.relatedTarget)) toggleMenu(false);
  });
})();
