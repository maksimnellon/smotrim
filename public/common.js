// Общие вещи для обеих страниц: название сайта, иконки, разбор ссылок YouTube.

// Название сайта — поменяйте здесь, и оно обновится везде.
window.SITE_NAME = 'Смотрим с Максимом ))';

window.ICONS = {
  heart: 'M19.5 12.6L12 20l-7.5-7.4A5 5 0 1 1 12 6a5 5 0 1 1 7.5 6.6',
  laugh: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M9 9h.01M15 9h.01M8 13h8a4 4 0 1 1-8 0',
  fire: 'M12 12c2-2.96 0-7-1-8 0 3-1.8 4.7-3 6-1.2 1.3-2 3.4-2 5.4A6 6 0 0 0 12 21a6 6 0 0 0 6-5.6c0-1.7-.6-3.6-1.5-4.9-.5 2-1.6 2.9-2.5 3.5 0-1.4-.7-3.5-2-2z',
  wow: 'M13 3v7h6l-8 11v-7H5l8-11',
  star: 'M12 17.75l-6.17 3.24 1.18-6.87-5-4.86 6.9-1 3.08-6.25 3.08 6.25 6.9 1-5 4.86 1.18 6.87z',
  sad: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M9 10h.01M15 10h.01M9.5 16a3.5 3.5 0 0 1 5 0',
  cool: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M7 10h4M13 10h4M9 15c1.7 1.3 4.3 1.3 6 0',
  micOn: 'M9 5a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 10a7 7 0 0 0 14 0M8 21h8M12 17v4',
  micOff: 'M3 3l18 18M9 5a3 3 0 0 1 6 0v5M5 10a7 7 0 0 0 11 5.7M8 21h8M12 17v4',
  headphones: 'M4 15a2 2 0 0 1 2-2h1a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM15 15a2 2 0 0 1 2-2h1a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2zM4 15v-3a8 8 0 0 1 16 0v3',
  send: 'M10 14L21 3M21 3l-6.5 18a.55.55 0 0 1-1 0L10 14l-7-3.5a.55.55 0 0 1 0-1z',
  link: 'M9 15l6-6M11 6l.5-.5a4.95 4.95 0 0 1 7 7l-.5.5M13 18l-.4.5a5 5 0 0 1-7.1-7l.5-.5',
  sync: 'M20 11A8.1 8.1 0 0 0 4.5 9M4 5v4h4M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4',
  chat: 'M8 9h8M8 13h6M18 4a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-5l-5 3v-3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3z',
  arrow: 'M5 12h14M13 6l6 6-6 6'
};

window.REACTIONS = [
  { id: 'heart', label: 'Сердце', bg: '#FF5C4D', ink: '#140806' },
  { id: 'laugh', label: 'Смех', bg: '#FFC24A', ink: '#1F1400' },
  { id: 'fire', label: 'Огонь', bg: '#FF8A3D', ink: '#1F0C00' },
  { id: 'wow', label: 'Вау', bg: '#8B7CFF', ink: '#0E0A26' },
  { id: 'star', label: 'Звезда', bg: '#3DDC97', ink: '#04261A' }
];

window.STICKERS = [
  { id: 'laugh', label: 'Стикер: смеюсь', bg: '#3A2E10', ink: '#FFC24A' },
  { id: 'sad', label: 'Стикер: грустно', bg: '#1B2340', ink: '#8FB4FF' },
  { id: 'heart', label: 'Стикер: люблю', bg: '#3A1714', ink: '#FF7A6E' },
  { id: 'cool', label: 'Стикер: круто', bg: '#10281F', ink: '#3DDC97' },
  { id: 'fire', label: 'Стикер: огонь', bg: '#3A2010', ink: '#FF9A55' }
];

// SVG-иконка строкой
window.icon = function (name, extraAttrs = '') {
  return `<svg class="i" viewBox="0 0 24 24" aria-hidden="true" ${extraAttrs}><path d="${window.ICONS[name]}"></path></svg>`;
};

// Достаёт 11-символьный id видео из любой ссылки YouTube (или из самого id)
window.parseYouTubeId = function (input) {
  const s = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s.startsWith('http') ? s : 'https://' + s);
    const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (host === 'youtu.be') return valid(u.pathname.slice(1, 12));
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.searchParams.get('v')) return valid(u.searchParams.get('v'));
      const m = u.pathname.match(/^\/(embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[2];
    }
  } catch (e) { /* не ссылка */ }
  return null;
  function valid(id) { return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null; }
};

window.escapeHtml = function (s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
};

window.randomRoomId = function () {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  const buf = new Uint32Array(8);
  crypto.getRandomValues(buf);
  for (const n of buf) s += a[n % a.length];
  return s;
};

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-site-name]').forEach((el) => { el.textContent = window.SITE_NAME; });
  document.title = document.title.replace('{site}', window.SITE_NAME);
});
