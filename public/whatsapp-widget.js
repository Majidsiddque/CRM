/* global document, fetch */
// Floating "Chat on WhatsApp" button (bottom-right).
// Reads the institute's number from GET /api/site-config; stays hidden when
// no number is configured (hPanel setting WHATSAPP_CONTACT_NUMBER).
(function () {
  'use strict';
  if (document.getElementById('wa-chat-btn')) return;

  var ICON =
    '<svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true" focusable="false">' +
    '<path fill="#fff" d="M16.04 3C9.09 3 3.45 8.63 3.45 15.58c0 2.22.58 4.39 1.69 6.3L3.35 28.4l6.69-1.75a12.55 12.55 0 0 0 6 1.53h.01c6.94 0 12.59-5.64 12.59-12.59 0-3.36-1.31-6.52-3.69-8.9A12.5 12.5 0 0 0 16.04 3zm0 23.05h-.01a10.45 10.45 0 0 1-5.33-1.46l-.38-.23-3.97 1.04 1.06-3.87-.25-.4a10.43 10.43 0 0 1-1.6-5.55c0-5.78 4.7-10.48 10.49-10.48 2.8 0 5.43 1.09 7.41 3.07a10.41 10.41 0 0 1 3.07 7.42c0 5.78-4.7 10.46-10.49 10.46zm5.75-7.84c-.31-.16-1.86-.92-2.15-1.02-.29-.11-.5-.16-.71.16-.21.31-.81 1.02-1 1.23-.18.21-.37.24-.68.08-.31-.16-1.33-.49-2.53-1.56-.94-.83-1.57-1.86-1.75-2.18-.18-.31-.02-.48.14-.64.14-.14.31-.37.47-.55.16-.18.21-.31.31-.52.1-.21.05-.39-.03-.55-.08-.16-.71-1.71-.97-2.34-.26-.62-.52-.53-.71-.54h-.61c-.21 0-.55.08-.84.39-.29.31-1.1 1.07-1.1 2.62s1.13 3.04 1.28 3.25c.16.21 2.22 3.39 5.38 4.75.75.32 1.34.52 1.8.66.76.24 1.44.21 1.99.13.61-.09 1.86-.76 2.12-1.5.26-.73.26-1.36.18-1.5-.08-.13-.29-.21-.6-.37z"/>' +
    '</svg>';

  var CSS =
    '#wa-chat-btn{position:fixed;right:20px;bottom:20px;z-index:2147483000;width:58px;height:58px;' +
    'border-radius:50%;background:#25d366;display:grid;place-items:center;text-decoration:none;' +
    'box-shadow:0 6px 18px rgba(0,0,0,.22);transition:transform .2s,box-shadow .2s}' +
    '#wa-chat-btn:hover{transform:scale(1.07);box-shadow:0 8px 24px rgba(0,0,0,.28)}' +
    '#wa-chat-btn:focus-visible{outline:3px solid #128c7e;outline-offset:3px}' +
    '#wa-chat-btn .wa-tip{position:absolute;right:70px;white-space:nowrap;background:#13212a;color:#fff;' +
    'font:500 13px/1 system-ui,sans-serif;padding:8px 10px;border-radius:8px;opacity:0;pointer-events:none;transition:opacity .2s}' +
    '#wa-chat-btn:hover .wa-tip,#wa-chat-btn:focus-visible .wa-tip{opacity:1}' +
    '@media (max-width:600px){#wa-chat-btn{right:14px;bottom:14px;width:52px;height:52px}}' +
    '@media (prefers-reduced-motion:reduce){#wa-chat-btn{transition:none}}' +
    '@media print{#wa-chat-btn{display:none}}';

  function render(cfg) {
    var wa = cfg && cfg.whatsapp;
    if (!wa || !/^\d{8,15}$/.test(String(wa.number))) return;
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    var a = document.createElement('a');
    a.id = 'wa-chat-btn';
    a.href = 'https://wa.me/' + wa.number + '?text=' + encodeURIComponent(wa.message || '');
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.setAttribute('aria-label', 'Chat with us on WhatsApp');
    a.innerHTML = ICON + '<span class="wa-tip">Chat with us on WhatsApp</span>';
    document.body.appendChild(a);
  }

  fetch('/api/site-config', { credentials: 'omit' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(render)
    .catch(function () { /* no button if the settings cannot be loaded */ });
})();
