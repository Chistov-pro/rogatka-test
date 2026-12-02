(function () {
  'use strict';
  const query = new URLSearchParams(location.search);
  const attribution = {};
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'yclid']) {
    const value = query.get(key);
    if (value && /^[\p{L}\p{N}_.~ -]{1,120}$/u.test(value)) attribution[key] = value;
  }
  const goals = new Set([
    'view_product', 'select_variant', 'select_size', 'check_compatibility',
    'open_gallery', 'play_video', 'order_click', 'open_order_form', 'form_start',
    'order_success', 'order_error', 'phone_click', 'messenger_click', 'contacts_click'
  ]);
  const products = new Set(['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera']);
  const terminalEvents = new Set();
  const shop = {
    attribution: Object.freeze(attribution),
    track(name, product, size) {
      if (!goals.has(name) || name === 'order_success' || name === 'order_error') return;
      emit(name, product, size);
    }
  };
  window.ChistovShop = Object.freeze(shop);

  function emit(name, product, size) {
    const params = {};
    if (products.has(product)) params.product = product;
    if (size === '95' || size === '105') params.size = size;
    document.dispatchEvent(new CustomEvent('chistov:shop', {detail: {name, ...params}}));
    if (counterId && window.CHISTOV_METRIKA?.consent === true) {
      try { window.ym(counterId, 'reachGoal', name, params); } catch { /* Analytics must not interrupt the storefront. */ }
    }
  }

  let counterId = 0;
  // Production config must be supplied separately after approval and consent.
  const production = location.protocol === 'https:' &&
    location.hostname === 'xn--80addhrlzphp.xn--p1ai';
  if (!production) return;
  const config = window.CHISTOV_METRIKA;
  if (!config || config.consent !== true || !Number.isSafeInteger(config.id) ||
      config.id <= 0 || typeof window.ym !== 'function') return;
  counterId = config.id;
  document.addEventListener('chistov:order-result', function (event) {
    const result = event.detail;
    if (!result || typeof result.attempt !== 'string' || terminalEvents.has(result.attempt)) return;
    if (result.status !== 'accepted' && result.status !== 'failed') return;
    terminalEvents.add(result.attempt);
    emit(result.status === 'accepted' ? 'order_success' : 'order_error', result.product, result.size);
  });
})();
