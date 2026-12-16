(function () {
  'use strict';
  const key = 'chistov.analytics-consent.v1';
  const counter = 114697939;
  const panel = document.querySelector('#analytics-consent');
  const settings = document.querySelector('#analytics-settings');
  const viewed = new Set();
  const products = new Set(['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera']);
  function modelOf(card) {
    return card.querySelector('[data-buy]')?.dataset.buy;
  }
  let choice;
  try { choice = localStorage.getItem(key); } catch { /* Storage may be disabled. */ }
  let initialized = false;

  // Local mock. The event detail deliberately excludes URLs, referrers and form data.
  function mock(command, goal, product) {
    const detail = {counter, command};
    if (goal) detail.goal = goal;
    if (goal === 'product_view' && products.has(product)) detail.product = product;
    document.dispatchEvent(new CustomEvent('chistov:metrika-mock', {detail: Object.freeze(detail)}));
  }

  function goal(name, product) {
    if (choice === 'accepted' && initialized) mock('reachGoal', name, product);
  }

  const observer = typeof window.IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    if (choice !== 'accepted') return;
    for (const entry of entries) {
      const product = modelOf(entry.target);
      if (entry.intersectionRatio < 0.5 || !products.has(product) || viewed.has(product)) continue;
      viewed.add(product);
      observer.unobserve(entry.target);
      goal('product_view', product);
    }
  }, {threshold: 0.5}) : null;

  function removeAnalyticsCookies() {
    const paths = new Set(['/']);
    let path = '';
    for (const part of location.pathname.split('/').filter(Boolean)) {
      path += '/' + part;
      paths.add(path);
      paths.add(path + '/');
    }
    for (const item of document.cookie.split(';')) {
      const name = item.split('=')[0].trim();
      if (!/^(?:_ym_[a-z0-9_]+|yandexuid|ymex)$/i.test(name)) continue;
      for (const scope of paths) {
        const expiry = name + '=; Max-Age=0; Path=' + scope;
        document.cookie = expiry;
        document.cookie = expiry + '; Domain=' + location.hostname;
      }
    }
  }

  function applyChoice() {
    observer?.disconnect();
    if (choice === 'accepted') {
      if (!initialized) {
        initialized = true;
        mock('init');
      }
      document.querySelectorAll('.price-card').forEach(card => {
        const product = modelOf(card);
        if (products.has(product) && !viewed.has(product)) observer?.observe(card);
      });
    } else if (choice === 'rejected') {
      removeAnalyticsCookies();
    }
    panel.hidden = choice === 'accepted' || choice === 'rejected';
  }

  settings.addEventListener('click', () => {
    panel.hidden = false;
    panel.querySelector('button').focus();
  });
  panel.addEventListener('click', event => {
    const button = event.target.closest('button[data-consent]');
    if (!button) return;
    choice = button.dataset.consent;
    try { localStorage.setItem(key, choice); } catch { /* Keep the choice for this page. */ }
    applyChoice();
    settings.focus();
  });
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    try {
      if (event.storageArea !== localStorage) return;
      choice = localStorage.getItem(key);
    } catch { return; }
    applyChoice();
  });

  document.addEventListener('click', event => {
    const href = event.target.closest('a[href]')?.getAttribute('href') || '';
    if (/^tel:/i.test(href)) goal('phone_click');
    else if (/^mailto:/i.test(href)) goal('email_click');
    else if (/^https:\/\/t\.me\//i.test(href)) goal('telegram_click');
    else if (/^https:\/\/wa\.me(?:[/?#]|$)/i.test(href)) goal('whatsapp_click');
    else if (/^https:\/\/max\.ru\//i.test(href)) goal('max_click');
  });

  window.ChistovShop = Object.freeze({
    track(name) {
      if (name === 'open_order_form') goal('request_offer');
    }
  });
  applyChoice();
})();
