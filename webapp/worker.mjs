// Relais : lit les créneaux d'Emmaüs Connect pour le contactKey fourni par le navigateur, et transmet
// l'inscription ou la désinscription confirmée dans l'app (mêmes appels que le site). Rien n'est stocké ni journalisé, et seuls les champs affichés sont renvoyés (noms des inscrit·es réduits à « Prénom I. »).
const SITE = 'https://site.emmaus-connect.org';
const BASE = SITE + '/benevolat/s/';
const CTRL = 'apex://VolunteerCalendarController/ACTION$';
const SHIFT = ['Id', 'GW_Volunteers__Start_Date_Time__c', 'GW_Volunteers__Duration__c', 'GW_Volunteers__Desired_Number_of_Volunteers__c',
  'GW_Volunteers__Number_of_Volunteers_Still_Needed__c', 'Desired_Number_of_Observers__c', 'Number_of_Observers_Still_Needed__c',
  'Thematique__c', 'GW_Volunteers__Volunteer_Job__c', 'Numero_de_la_seance__c', 'Nombre_de_participants__c',
  'Nb_participants_inscrits__c', 'GW_Volunteers__Description__c'];
const JOB = ['Id', 'Name', 'VolunteerActivityType__c', 'VolunteerActivityCategory__c', 'GW_Volunteers__Location_City__c',
  'GW_Volunteers__Location_Zip_Postal_Code__c', 'GW_Volunteers__Location_Street__c', 'LocationName__c', 'GW_Volunteers__Description__c'];
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o && o[k] != null).map(k => [k, o[k]]));

const shortName = n => {
  const p = String(n || '').trim().split(/\s+/).filter(Boolean);
  return p.length > 1 ? `${p[0]} ${p[p.length - 1].charAt(0).toUpperCase()}.` : p[0] || '';
};
const hours = s => {
  const h = s.GW_Volunteers__Volunteer_Hours__r;
  return (Array.isArray(h) ? h : (h && h.records) || []).map(x => ({ AsObserver__c: !!x.AsObserver__c, ContactDisplayedName__c: shortName(x.ContactDisplayedName__c) }));
};

let cache = null; // contexte technique public du site, sans donnée personnelle
async function context(fresh) {
  if (!fresh && cache && Date.now() - cache.at < 600e3) return cache.ctx;
  const html = await (await fetch(BASE)).text();
  const ctx = {};
  for (const [, enc] of html.matchAll(/\/sfsites\/l\/(%7B.*?%7D)\//gi)) {
    try {
      const d = JSON.parse(decodeURIComponent(enc));
      for (const k of ['mode', 'app', 'fwuid', 'loaded']) if (d[k] && !ctx[k]) ctx[k] = d[k];
    } catch { /* suivante */ }
  }
  if (!ctx.fwuid || !ctx.app || !ctx.loaded) throw new Error('contexte introuvable');
  cache = { at: Date.now(), ctx };
  return ctx;
}

async function callAura(contactKey, fresh, actions) {
  const action = (id, name, extra) => ({ id, descriptor: CTRL + name, callingDescriptor: 'UNKNOWN', params: { contactKey, ...extra } });
  const body = new URLSearchParams({
    message: JSON.stringify({ actions: (actions || [['ecv1;a', 'getCalendarData'], ['ecv2;a', 'getShiftsForCurrentUser']]).map(a => action(...a)) }),
    'aura.context': JSON.stringify({ ...(await context(fresh)), dn: [], globals: {}, uad: true }),
    'aura.pageURI': '/benevolat/s/',
    'aura.token': 'null',
  });
  const name = actions ? actions[0][1] : 'getCalendarData';
  const r = await fetch(BASE + `sfsites/aura?r=ecv&other.VolunteerCalendar.${name}=1`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body,
  });
  const text = (await r.text()).replace(/^\s*while\(1\);\s*/, '').replace(/^\s*\/\*ERROR\*\/\s*/, '');
  try { return JSON.parse(text).actions || null; } catch { return null; } // null : contexte périmé, à relire
}

const HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: HEADERS });

async function calendar(request, url) {
  if (request.method !== 'POST') return json(405, { error: 'méthode' });
  if (request.headers.get('Origin') !== url.origin) return json(403, { error: 'origine' });
  let key;
  try { key = (await request.json()).contactKey; } catch { /* corps invalide */ }
  if (typeof key !== 'string' || !/^[\w\-+/=.%]{6,200}$/.test(key)) return json(400, { error: 'clé' });
  try {
    const actions = (await callAura(key, false)) || (await callAura(key, true));
    const ok = id => (actions || []).find(a => a.id === id && a.state === 'SUCCESS');
    const all = ok('ecv1;a'), mine = ok('ecv2;a');
    if (!all || !all.returnValue) return json(502, { error: 'réponse du site' });
    const rv = all.returnValue;
    return json(200, { actions: [
      { id: 'ecv1;a', state: 'SUCCESS', returnValue: {
        contactInfo: pick(rv.contactInfo || {}, ['calendarMessage', 'isValidSignatureCharte']),
        shiftList: (rv.shiftList || []).map(s => ({ ...pick(s, SHIFT), GW_Volunteers__Volunteer_Hours__r: hours(s), GW_Volunteers__Volunteer_Job__r: pick(s.GW_Volunteers__Volunteer_Job__r || {}, JOB) })),
      } },
      ...(mine ? [{ id: 'ecv2;a', state: 'SUCCESS', returnValue: (mine.returnValue || []).map(h => pick(h, ['GW_Volunteers__Volunteer_Shift__c'])) }] : []),
    ] });
  } catch { return json(502, { error: 'site injoignable' }); }
}

// Inscription / désinscription : seules ces deux actions, et jamais en tant qu'animateur·ice (asObserver: false)
const WRITES = { registerForShift: { asObserver: false }, cancelRegistrationForShift: {} };
async function action(request, url) {
  if (request.method !== 'POST') return json(405, { error: 'méthode' });
  if (request.headers.get('Origin') !== url.origin) return json(403, { error: 'origine' });
  let b = {};
  try { b = await request.json(); } catch { /* corps invalide */ }
  if (typeof b.contactKey !== 'string' || !/^[\w\-+/=.%]{6,200}$/.test(b.contactKey)) return json(400, { error: 'clé' });
  if (!Object.hasOwn(WRITES, b.name) || typeof b.shiftId !== 'string' || !/^[a-zA-Z0-9]{15,18}$/.test(b.shiftId)) return json(400, { error: 'action' });
  try {
    const run = fresh => callAura(b.contactKey, fresh, [['ecvw;a', b.name, { shiftId: b.shiftId, ...WRITES[b.name] }]]);
    const actions = (await run(false)) || (await run(true));
    const a = (actions || []).find(x => x.id === 'ecvw;a');
    if (!a) return json(502, { error: 'réponse du site' });
    return json(200, { state: a.state, returnValue: typeof a.returnValue === 'boolean' ? a.returnValue : null });
  } catch { return json(502, { error: 'site injoignable' }); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/calendar') return calendar(request, url);
    if (url.pathname === '/api/action') return action(request, url);
    return env.ASSETS.fetch(request);
  },
};
