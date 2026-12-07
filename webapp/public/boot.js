(() => {
  const K = 'ecv-link';
  const parse = v => {
    try {
      const u = new URL(v);
      return u.origin === 'https://site.emmaus-connect.org' && u.pathname.startsWith('/benevolat/s/') && u.searchParams.get('contactKey') ? u : null;
    } catch { return null; }
  };
  const start = u => {
    window.ECV_APP = {
      contactKey: () => u.searchParams.get('contactKey'),
      load: contactKey => fetch('/api/calendar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactKey }) }),
      call: async (name, shiftId) => {
        const r = await fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactKey: u.searchParams.get('contactKey'), name, shiftId }) });
        if (!r.ok) throw new Error('relais ' + r.status);
        return r.json();
      },
      openSite: () => { window.open(u.href, '_blank', 'noopener'); },
    };
    const s = document.createElement('script');
    s.src = 'app.js';
    document.body.appendChild(s);
  };
  let saved = null;
  try { saved = parse(localStorage.getItem(K)); } catch { /* stockage indisponible */ }
  if (saved) { start(saved); return; }
  const form = document.getElementById('setup');
  form.hidden = false;
  form.addEventListener('submit', e => {
    e.preventDefault();
    const u = parse(document.getElementById('link').value.trim());
    if (!u) { document.getElementById('err').textContent = 'Ce lien n’est pas un lien de calendrier avec contactKey.'; return; }
    try { localStorage.setItem(K, u.href); } catch { /* pour cette visite seulement */ }
    form.hidden = true;
    start(u);
  });
})();
