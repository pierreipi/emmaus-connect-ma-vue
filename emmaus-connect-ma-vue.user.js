// ==UserScript==
// @name         Emmaüs Connect – Ma vue calendrier
// @namespace    perso.emmaus-connect
// @version      3.6.0
// @description  Vue lisible des créneaux de bénévolat : places, format d'activité, lieu, parcours complets, mes inscriptions.
// @match        https://site.emmaus-connect.org/benevolat/s/*
// @icon         https://raw.githubusercontent.com/pierreipi/emmaus-connect-ma-vue/main/webapp/public/icon.svg
// @run-at       document-start
// @inject-into  content
// @noframes
// @updateURL    https://raw.githubusercontent.com/pierreipi/emmaus-connect-ma-vue/main/emmaus-connect-ma-vue.user.js
// @downloadURL  https://raw.githubusercontent.com/pierreipi/emmaus-connect-ma-vue/main/emmaus-connect-ma-vue.user.js
// ==/UserScript==
// Injection en « content » : la CSP du site interdit les scripts inline, donc Safari peut bloquer l'injection
// dans la page. Le script ne voit alors pas les requêtes du site : il charge lui-même les créneaux, en lecture.

/*
 * Fonctionnement
 * - Le calendrier d'origine charge tous les créneaux au démarrage via l'appel Aura
 *   VolunteerCalendarController.getCalendarData (et tes inscriptions via getShiftsForCurrentUser).
 * - Ce script appelle ces deux méthodes en lecture, avec le contexte Aura public de la page et le contactKey
 *   de son adresse, puis affiche sa propre vue. S'il est injecté dans la page, il écoute aussi les réponses du site.
 * - ↻ et l'actualisation après une inscription rejouent ces mêmes lectures.
 * - L'inscription se fait toujours sur le site : « S'inscrire sur le site » ouvre le bon jour
 *   dans le calendrier d'origine et surligne le créneau.
 * - Les autres inscrit·es apparaissent en « Prénom I. » dans la fiche, comme sur le site mais abrégé. Rien n'est envoyé ailleurs que vers le site lui-même.
 * - Les « prérequis » affichés sont des conseils tirés des descriptions du site, pas des règles officielles.
 */
(function () {
  'use strict';

  const ACT_ALL = 'VolunteerCalendarController/ACTION$getCalendarData';
  const ACT_MINE = 'VolunteerCalendarController/ACTION$getShiftsForCurrentUser';
  const ACT_WRITE = /VolunteerCalendarController\/ACTION\$(registerForShift|cancelRegistrationForShift|registerParticipant)$/;
  const PREFS_KEY = 'ecv-prefs-v3';
  const TZ = 'Europe/Paris';
  const MOBILE = 760;
  const W = window;
  const APP = W.ECV_APP || null; // défini par la web app (webapp/) : mêmes vues, données via son relais
  const origFetch = W.fetch.bind(W);

  const state = {
    shifts: null,
    byJob: new Map(),
    mine: new Set(),
    message: '',
    updatedAt: null,
    template: null,
    prefs: loadPrefs(),
    formats: [],            // filtre de formats : non mémorisé d'une visite à l'autre
    filtersOpen: false,
    cursor: startOfDay(new Date()),
    detail: null,
    root: null,
    autoOpened: false,
    returning: false,
  };

  // ---------------------------------------------------------------- préférences
  function defaults() { return { loc: '', onlyOpen: true, dismissedMsg: '' }; }
  function loadPrefs() {
    try { return Object.assign(defaults(), JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')); }
    catch (e) { return defaults(); }
  }
  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs)); } catch (e) { /* stockage indisponible */ }
  }

  // ---------------------------------------------------------------- capture Aura
  const oOpen = XMLHttpRequest.prototype.open;
  const oSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__ecvUrl = String(u);
    return oOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__ecvUrl && this.__ecvUrl.includes('/sfsites/aura') && typeof body === 'string' &&
        body.includes('VolunteerCalendarController')) {
      const xhr = this;
      xhr.addEventListener('load', () => {
        try { handleAura(body, xhr.responseText); } catch (e) { console.warn('[Ma vue]', e); }
      });
    }
    return oSend.apply(this, arguments);
  };
  W.fetch = function (input, init) {
    const p = origFetch(input, init);
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const body = init && typeof init.body === 'string' ? init.body : '';
      if (url.includes('/sfsites/aura') && body.includes('VolunteerCalendarController')) {
        p.then(r => r.clone().text()).then(t => handleAura(body, t)).catch(() => {});
      }
    } catch (e) { /* ne jamais casser la page */ }
    return p;
  };

  function handleAura(body, text) {
    const params = new URLSearchParams(body);
    let msg;
    try { msg = JSON.parse(params.get('message') || '{}'); } catch (e) { return; }
    const descById = {};
    (msg.actions || []).forEach(a => { descById[a.id] = a.descriptor || ''; });
    if (!state.template && params.get('aura.context')) state.template = { body };
    let res;
    try { res = JSON.parse(String(text).replace(/^\s*while\(1\);\s*/, '').replace(/^\s*\/\*ERROR\*\/\s*/, '')); }
    catch (e) { return; }
    let changed = false, wrote = false;
    (res.actions || []).forEach(a => {
      if (a.state !== 'SUCCESS') return;
      const d = descById[a.id] || '';
      if (d.endsWith(ACT_ALL) && a.returnValue) { ingestAll(a.returnValue); changed = true; }
      else if (d.endsWith(ACT_MINE) && Array.isArray(a.returnValue)) { ingestMine(a.returnValue); changed = true; }
      else if (ACT_WRITE.test(d)) wrote = true;
    });
    if (changed) onData();
    if (wrote) setTimeout(() => refresh(true).then(() => toast('Inscriptions mises à jour.')), 600);
  }

  function contactKey() {
    if (APP) return APP.contactKey();
    const fromUrl = new URLSearchParams(location.search).get('contactKey');
    if (fromUrl) return fromUrl;
    try {
      const msg = JSON.parse(new URLSearchParams(state.template.body).get('message'));
      return msg.actions[0].params.contactKey;
    } catch (e) { return null; }
  }

  // Contexte Aura : présent dans l'adresse des fichiers /sfsites/l/{…}/ chargés par la page
  function contextFrom(urls) {
    const ctx = {};
    urls.forEach(u => {
      const m = /\/sfsites\/l\/(%7B.*?%7D)\//i.exec(u);
      if (!m) return;
      try {
        const d = JSON.parse(decodeURIComponent(m[1]));
        ['mode', 'app', 'fwuid', 'loaded'].forEach(k => { if (d[k] && !ctx[k]) ctx[k] = d[k]; });
      } catch (e) { /* adresse illisible : on essaie la suivante */ }
    });
    return ctx.fwuid && ctx.app && ctx.loaded ? ctx : null;
  }
  async function buildTemplate() {
    if (APP) { state.template = { body: '' }; return; }
    let ctx = contextFrom([...document.querySelectorAll('script[src],link[href]')].map(e => e.src || e.href || ''));
    if (!ctx) {
      const html = await (await origFetch(location.pathname + location.search, { credentials: 'include' })).text();
      ctx = contextFrom(html.match(/\/sfsites\/l\/%7B[^"'\s]*/gi) || []);
    }
    if (!ctx) return;
    const p = new URLSearchParams();
    p.set('aura.context', JSON.stringify({ mode: ctx.mode || 'PROD', fwuid: ctx.fwuid, app: ctx.app, loaded: ctx.loaded, dn: [], globals: {}, uad: true }));
    p.set('aura.pageURI', location.pathname + location.search);
    p.set('aura.token', 'null');
    state.template = { body: p.toString() };
  }

  async function refresh(silent) {
    if (!state.template) { try { await buildTemplate(); } catch (e) { console.warn('[Ma vue]', e); } }
    if (!state.template) {
      if (!silent) toast('Contexte du site introuvable, recharge la page.');
      return;
    }
    const ck = contactKey();
    if (!ck) { if (!silent) toast('Identifiant introuvable dans l’adresse de la page.'); return; }
    const p = new URLSearchParams(state.template.body);
    p.set('message', JSON.stringify({
      actions: [
        { id: 'ecv1;a', descriptor: 'apex://' + ACT_ALL, callingDescriptor: 'UNKNOWN', params: { contactKey: ck } },
        { id: 'ecv2;a', descriptor: 'apex://' + ACT_MINE, callingDescriptor: 'UNKNOWN', params: { contactKey: ck } },
      ],
    }));
    const bodyStr = p.toString();
    setBusy(true);
    try {
      const r = APP ? await APP.load(ck) : await origFetch('/benevolat/s/sfsites/aura?r=ecv&other.VolunteerCalendar.getCalendarData=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: bodyStr,
        credentials: 'include',
      });
      const before = state.updatedAt;
      handleAura(bodyStr, await r.text());
      if (state.updatedAt === before) throw new Error('réponse du site sans créneaux (HTTP ' + r.status + ')');
      if (!silent) toast('Créneaux mis à jour.');
    } catch (e) {
      console.warn('[Ma vue]', e);
      if (!silent) toast('Échec de la mise à jour, recharge la page.');
    } finally { setBusy(false); }
  }

  // ---------------------------------------------------------------- normalisation
  const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const titleCase = s => String(s).toLowerCase().replace(/(^|[\s-])\S/g, m => m.toUpperCase());

  // Lieux : 2 sites principaux, le reste regroupé
  const SITES = [
    { key: 'victoires', label: 'Victoires (Paris 2e)', short: 'Victoires', addr: '8 rue de la Banque, 75002 Paris', test: (zip, blob) => zip === '75002' && /banque|victoires/.test(blob) },
    { key: 'villette', label: 'La Villette (Paris 19e)', short: 'La Villette', addr: '115 boulevard Macdonald, 75019 Paris', test: (zip, blob) => zip === '75019' && /mc ?donald|macdonald|villette/.test(blob) },
  ];
  const LOC_OPTIONS = [
    { key: 'victoires', label: 'Victoires (Paris 2e)' },
    { key: 'villette', label: 'La Villette (Paris 19e)' },
    { key: 'other', label: 'Autres lieux' },
    { key: 'online', label: 'Visio' },
  ];

  function normLoc(j) {
    let city = (j.GW_Volunteers__Location_City__c || '').trim();
    let zip = (j.GW_Volunteers__Location_Zip_Postal_Code__c || '').trim();
    if (/^\d{5}$/.test(city) && !/^\d{5}$/.test(zip)) [city, zip] = [zip, city]; // champs inversés côté site
    const street = (j.GW_Volunteers__Location_Street__c || '').trim();
    const name = (j.LocationName__c || '').trim();
    const blob = fold(street + ' ' + name);
    if (/meet\.google|zoom\.us|teams\.microsoft|\bvisio\b|en ligne/.test(blob)) {
      const link = /^https?:/.test(name) ? name : (/meet\.google/.test(name) ? 'https://' + name : '');
      return { group: 'online', label: 'Visio', short: 'Visio', addr: '', link };
    }
    for (const s of SITES) if (s.test(zip, blob)) return { group: s.key, label: s.label, short: s.short, addr: s.addr };
    const m = /^750(\d\d)$/.exec(zip);
    const arr = m ? `${+m[1]}${+m[1] === 1 ? 'er' : 'e'}` : '';
    const cityName = city && !/^\d+$/.test(city) && fold(city) !== 'paris' ? titleCase(city) : '';
    const short = arr ? `Paris ${arr}` : (cityName || (zip ? zip : (name || 'Autre lieu')));
    const label = (name || street || 'Lieu non précisé') + (arr ? ` (Paris ${arr})` : (cityName ? ` (${cityName})` : ''));
    return { group: 'other', label, short, addr: [street, [zip, city].filter(Boolean).join(' ')].filter(Boolean).join(', ') };
  }

  // Formats : le site range parcours, ateliers et perm co sous le même type, on les sépare via la catégorie.
  // Couleurs par famille (modèle Emmaüs Connect : accompagner / accueillir & équiper / se former / vie bénévole).
  const FAMILIES = [
    { key: 'accompagner', label: 'Accompagner', color: '#1d6fd8' },
    { key: 'equiper', label: 'Accueillir & équiper', color: '#d9730d' },
    { key: 'former', label: 'Pour toi', color: '#0f8a5f' },
    { key: 'collectif', label: 'Entre bénévoles', color: '#a23fb5' },
  ];
  const FORMATS = [
    { key: 'cours', fam: 'accompagner', tag: 'Parcours', label: 'Parcours (cours en groupe)', color: '#1d6fd8', test: (t, c) => /^parcours/.test(c) },
    { key: 'atelier', fam: 'accompagner', tag: 'Atelier', label: 'Ateliers ponctuels', color: '#1d6fd8', test: (t, c, ti) => /accompagnement/.test(t) && (/atelier/.test(c) || /atelier/.test(ti)) },
    { key: 'permco', fam: 'accompagner', tag: 'Perm co', label: 'Permanences connectées (individuel)', color: '#1d6fd8', test: (t, c) => /permanence/.test(c) },
    { key: 'accueil', fam: 'equiper', tag: 'Accueil', label: 'Accueil & comptoir', color: '#d9730d', test: (t, c) => /^accueil/.test(t) && !/rdv/.test(c) },
    { key: 'rdv', fam: 'equiper', tag: 'RDV', label: 'RDV d’inscription', color: '#d9730d', test: t => /^accueil/.test(t) },
    { key: 'recond', fam: 'equiper', tag: 'Recond.', label: 'Reconditionnement d’ordinateurs', color: '#d9730d', test: t => /reemploi/.test(t) },
    { key: 'formation', fam: 'former', tag: 'Formation', label: 'Formations', color: '#0f8a5f', test: t => /formation metier/.test(t) },
    { key: 'immersion', fam: 'former', tag: 'Immersion', label: 'Immersion (découverte)', color: '#0f8a5f', test: (t, c) => /integration/.test(t) && /immersion/.test(c) },
    { key: 'ambassadeur', fam: 'collectif', tag: 'Accueil nouv.', label: 'Accueil des nouveaux bénévoles', color: '#a23fb5', test: t => /ambassad|integration/.test(t) },
    { key: 'collectif', fam: 'collectif', tag: 'Collectif', label: 'Vie bénévole', color: '#a23fb5', test: t => /temps collectif|organisation interne/.test(t) },
  ];
  const OTHER_FORMAT = { key: 'autre', fam: 'collectif', tag: 'Autre', label: 'Autre', color: '#a23fb5' };
  const FORMAT_BY_KEY = Object.fromEntries([...FORMATS, OTHER_FORMAT].map(f => [f.key, f]));
  function formatOf(type, cat, title) {
    const t = fold(type), c = fold(cat), ti = fold(title);
    return FORMATS.find(f => f.test(t, c, ti)) || OTHER_FORMAT;
  }

  // Conseils avant une première fois (d'après les descriptions publiées par Emmaüs Connect)
  function prereqOf(s) {
    switch (s.format.key) {
      case 'accueil': return { text: 'Une formation en binôme « Accueil et comptoir » est proposée avant ta première fois (ouverture et fermeture de la caisse, recharges, cartes SIM).', formationCat: /accueil et le comptoir/ };
      case 'rdv': return { text: 'Une formation en binôme « RDV d’inscription » est proposée avant ta première fois (diagnostic numérique et social, vente de matériel).', formationCat: /rdv d.inscription/ };
      case 'cours': return { text: 'Tu appuies un·e animateur·ice auprès d’un groupe d’environ 8 personnes. Emmaüs Connect propose une formation d’une demi-journée à l’animation des parcours : renseigne-toi auprès de l’équipe.', formationCat: null };
      case 'atelier': return { text: 'Tu co-animes avec l’équipe. Pour certains ateliers, il faut contacter le ou la référent·e avant pour récupérer les supports (voir la description).', formationCat: null, soft: true };
      case 'permco': return { text: 'Les premières fois, tu es avec des bénévoles habitué·es et des salarié·es : pas de formation obligatoire annoncée.', formationCat: null, soft: true };
      default: return null;
    }
  }

  // Titre court pour les cases : sans emoji, sans année, sans le nom du site (déjà affiché)
  function shortTitle(t) {
    const s = String(t)
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
      .replace(/\((?:[^)]*?(?:victoires|villette))[^)]*\)/gi, '')
      .replace(/\b20\d\d\b/g, '')
      .replace(/[-–_\s]*\b(?:paris\s+)?(?:centre\s+)?(?:victoires|la ?villette)\b/gi, ' ')
      .replace(/\bLV\b/g, '')
      .replace(/(\s*[-–_]\s*)+$/g, '').replace(/^(\s*[-–_]\s*)+/g, '')
      .replace(/\s*[-–]\s*[-–]\s*/g, ' - ')
      .replace(/\s{2,}/g, ' ').trim();
    return s || String(t).trim();
  }

  // Un même type d'activité porte toujours le même nom dans les listes. Le titre du site reste entier dans la fiche.
  const CANON = { permco: 'Permanence connectée', accueil: 'Accueil & comptoir', rdv: 'RDV d’inscription', recond: 'Reconditionnement', immersion: 'Immersion' };
  function displayTitle(s) {
    if (CANON[s.format.key]) return CANON[s.format.key];
    const c = shortTitle(s.title).replace(/\s*\([^)]*pr[ée]requis[^)]*\)/gi, '').trim() || s.title;
    return cap(c === c.toUpperCase() ? c.toLowerCase() : c);
  }

  function htmlToText(html) {
    if (!html) return '';
    const withBreaks = String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d)>/gi, '\n');
    try { return (new DOMParser().parseFromString(withBreaks, 'text/html').body.textContent || '').replace(/\n{3,}/g, '\n\n').trim(); }
    catch (e) { return String(html); }
  }

  // Heure d'arrivée : explicite dans la description si elle y est, sinon la consigne du site (15-30 min avant)
  function arrivalOf(s) {
    const m = /(?:pr[ée]senter|venir|arriver|[êe]tre l[àa])[^.\n]{0,40}?(?:^|\s)(?:à|a|vers|dès)\s*(\d{1,2})\s*h\s*(\d{2})?/i.exec(s.desc || '');
    if (m) return { text: `${m[1].padStart(2, '0')}:${m[2] || '00'}`, src: 'indiqué dans la description' };
    const a = new Date(s.start.getTime() - 30 * 60e3), b = new Date(s.start.getTime() - 15 * 60e3);
    return { text: `${fTime.format(a)} – ${fTime.format(b)}`, src: '15-30 min avant, consigne du site' };
  }

  // « Prénom I. » : le nom complet n'est ni gardé ni affiché
  function shortName(n) {
    const p = String(n || '').trim().split(/\s+/).filter(Boolean);
    if (!p.length) return '';
    return p[0] + (p.length > 1 ? ' ' + p[p.length - 1].charAt(0).toUpperCase() + '.' : '');
  }
  function namesOf(s, anim) {
    const h = s.GW_Volunteers__Volunteer_Hours__r;
    return (Array.isArray(h) ? h : (h && h.records) || []).filter(x => !!x.AsObserver__c === anim).map(x => shortName(x.ContactDisplayedName__c)).filter(Boolean);
  }

  function ingestAll(rv) {
    state.message = htmlToText((rv.contactInfo && rv.contactInfo.calendarMessage) || '');
    state.shifts = (rv.shiftList || []).map(s => {
      const j = s.GW_Volunteers__Volunteer_Job__r || {};
      const start = new Date(s.GW_Volunteers__Start_Date_Time__c);
      const dur = Number(s.GW_Volunteers__Duration__c) || 0;
      const volWanted = +s.GW_Volunteers__Desired_Number_of_Volunteers__c || 0;
      const volLeft = Math.max(0, +s.GW_Volunteers__Number_of_Volunteers_Still_Needed__c || 0);
      const afWanted = +s.Desired_Number_of_Observers__c || 0;
      const afLeft = Math.max(0, +s.Number_of_Observers_Still_Needed__c || 0);
      const title = (j.Name || 'Sans titre').trim();
      const type = j.VolunteerActivityType__c || '';
      const cat = j.VolunteerActivityCategory__c || '';
      const theme = s.Thematique__c && !/a definir/.test(fold(s.Thematique__c)) ? s.Thematique__c : '';
      const sh = {
        id: s.Id,
        jobId: s.GW_Volunteers__Volunteer_Job__c || j.Id || '',
        start,
        end: new Date(start.getTime() + dur * 3600e3),
        dur,
        title,
        short: '',
        type, cat,
        format: formatOf(type, cat, title),
        loc: normLoc(j),
        volWanted, volLeft, afWanted, afLeft,
        names: namesOf(s, false), animNames: namesOf(s, true),
        open: volLeft > 0 || afLeft > 0,
        seance: s.Numero_de_la_seance__c || '',
        theme,
        participants: s.Nombre_de_participants__c ? `${s.Nb_participants_inscrits__c || 0}/${s.Nombre_de_participants__c}` : '',
        desc: htmlToText(s.GW_Volunteers__Description__c || j.GW_Volunteers__Description__c || ''),
        dayKey: dayKey(start),
      };
      sh.short = displayTitle(sh);
      sh.prereq = prereqOf(sh);
      return sh;
    }).filter(s => !isNaN(s.start)).sort((a, b) => a.start - b.start || a.loc.short.localeCompare(b.loc.short, 'fr') || a.short.localeCompare(b.short, 'fr'));
    state.byJob = new Map();
    state.shifts.forEach(s => { if (!state.byJob.has(s.jobId)) state.byJob.set(s.jobId, []); state.byJob.get(s.jobId).push(s); });
    // Dans certains parcours (ex. 50h), le « numéro de séance » est répété sur plusieurs jours : c'est en fait une semaine
    state.byJob.forEach(list => {
      const nums = list.map(x => x.seance).filter(Boolean);
      const weekly = new Set(nums).size < nums.length;
      list.forEach(x => { x.seanceKind = weekly ? 'semaine' : 'séance'; });
    });
    state.updatedAt = new Date();
  }

  const seanceLabel = s => s.seance ? `${s.seanceKind || 'séance'} ${s.seance}` : '';
  const seanceShort = s => s.seance ? (s.seanceKind === 'semaine' ? `sem. ${s.seance}` : `S${s.seance}`) : '';

  // Le message du calendrier n'est pas toujours mis à jour par l'association : masqué si toutes ses dates sont passées
  const MONTH_NAMES = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'];
  function messageIsOutdated(msg) {
    const re = new RegExp(`(\\d{1,2})(?:er)?\\s+(${MONTH_NAMES.join('|')})(?:\\s+(\\d{4}))?`, 'g');
    const text = fold(msg);
    let m, lastYear = new Date().getFullYear(), max = null;
    while ((m = re.exec(text))) {
      if (m[3]) lastYear = +m[3];
      const d = new Date(lastYear, MONTH_NAMES.indexOf(m[2]), +m[1], 23, 59);
      if (!max || d > max) max = d;
    }
    return !!max && max < new Date();
  }

  function ingestMine(list) {
    state.mine = new Set(list.map(h => h.GW_Volunteers__Volunteer_Shift__c).filter(Boolean));
  }

  const hasDoneImmersion = () => (state.shifts || []).some(s => s.format.key === 'immersion' && state.mine.has(s.id));

  // ---------------------------------------------------------------- dates
  const fmt = (opts) => new Intl.DateTimeFormat('fr-FR', Object.assign({ timeZone: TZ }, opts));
  const fTime = fmt({ hour: '2-digit', minute: '2-digit' });
  const fLong = fmt({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const fDay = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
  const fDayShort = fmt({ weekday: 'short', day: 'numeric', month: 'short' });
  const fMonthShort = fmt({ month: 'short', year: 'numeric' });
  const fMonth = fmt({ month: 'long', year: 'numeric' });
  const isCompact = () => W.innerWidth < MOBILE;
  const fParts = fmt({ year: 'numeric', month: '2-digit', day: '2-digit' });
  const fNative = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

  function dayKey(d) {
    const p = Object.fromEntries(fParts.formatToParts(d).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  function startOfDay(d) { const x = new Date(d); x.setHours(12, 0, 0, 0); return x; } // midi : évite les soucis d'heure d'été
  function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
  function mondayOf(d) { const x = startOfDay(d); const wd = (x.getDay() + 6) % 7; return addDays(x, -wd); }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  // ---------------------------------------------------------------- filtres
  function passes(s, ignore) {
    const p = state.prefs;
    const mine = state.mine.has(s.id);
    if (s.end < new Date() && !mine) return false;
    if (p.onlyOpen && !s.open && !mine) return false;
    if (ignore !== 'loc' && p.loc && s.loc.group !== p.loc) return false;
    if (ignore !== 'format') {
      if (state.formats.length && !state.formats.includes(s.format.key)) return false;
      if (!state.formats.length && s.format.key === 'immersion' && !mine && hasDoneImmersion()) return false;
    }
    return true;
  }
  const visibleShifts = () => (state.shifts || []).filter(s => passes(s));
  function countBy(keyFn, ignore) {
    const m = {};
    (state.shifts || []).forEach(s => { if (passes(s, ignore)) { const k = keyFn(s); m[k] = (m[k] || 0) + 1; } });
    return m;
  }

  // ---------------------------------------------------------------- UI
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hash = s => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return String(h); };

  const CSS = `
  :host{all:initial}
  *{box-sizing:border-box}
  [hidden]{display:none !important}
  .wrap,.modal,.toast{font:14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1f2937}
  .wrap{position:fixed;inset:0;z-index:2147483000;background:#f6f7f9;display:flex;flex-direction:column}
  header{background:#fff;border-bottom:1px solid #e5e7eb;padding:10px 16px;display:flex;flex-direction:column;gap:8px}
  .row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .period{font-weight:700;font-size:16px;min-width:140px;text-align:center}
  button,select{font:inherit;border:1px solid #d1d5db;background:#fff;border-radius:8px;padding:5px 10px;cursor:pointer;color:inherit}
  button:hover{background:#f3f4f6}
  select{padding-right:6px}
  .spacer{flex:1}
  .seg{display:inline-flex}.seg button{border-radius:0}.seg button:first-child{border-radius:8px 0 0 8px}.seg button:last-child{border-radius:0 8px 8px 0;margin-left:-1px}
  .seg button.on{background:#111827;color:#fff;border-color:#111827}
  .upd{font-size:12px;color:#6b7280}
  .banner{display:flex;gap:10px;align-items:flex-start;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:6px 10px;font-size:12.5px;color:#78350f}
  .banner .txt{flex:1;max-height:3.2em;overflow:hidden}
  .banner.open .txt{max-height:none}
  .banner button{padding:0 6px;border:none;background:transparent;color:#78350f;font-size:12.5px}
  .mine-bar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:13px}
  .mine-bar .lbl{font-weight:700;margin-right:2px}
  .mchip{border:1px solid #111827;border-left:4px solid var(--c);border-radius:6px;padding:2px 8px;font-size:12.5px;background:#fff}
  .muted{color:#6b7280}
  .chipf{border-radius:999px;padding:3px 10px;font-size:12.5px;display:inline-flex;align-items:center;gap:6px;background:#fff}
  .chipf .dot{width:9px;height:9px;border-radius:50%}
  .chipf .c{color:#6b7280;font-size:11.5px}
  .chipf.sel{border-color:var(--c);background:color-mix(in srgb,var(--c) 16%,#fff);box-shadow:inset 0 0 0 1px var(--c);font-weight:600}
  .chipf.hid{opacity:.55;border-style:dashed}
  .fam{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;padding-right:10px;margin-right:4px;border-right:1px solid #e5e7eb}
  .fam:last-of-type{border-right:none}
  .famlabel{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.03em;color:#6b7280}
  .clear{font-size:12.5px;border-radius:999px;padding:3px 10px;background:#111827;color:#fff;border-color:#111827}
  label.ck{display:inline-flex;gap:5px;align-items:center;font-size:13px;cursor:pointer}
  main{flex:1;overflow:auto;padding:12px 16px}
  .month{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px}
  .dow{font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;padding:0 4px}
  .day{background:#fff;border:1px solid #e5e7eb;border-radius:10px;min-height:90px;display:flex;flex-direction:column}
  .day.out{background:#f9fafb;opacity:.55}
  .day.today{border-color:#111827;box-shadow:0 0 0 1px #111827}
  .day.past{opacity:.5}
  .dnum{font-size:12px;font-weight:700;padding:5px 7px 2px;display:flex;justify-content:space-between;color:#374151}
  .dnum .n{font-weight:500;color:#6b7280}
  .list{padding:0 5px 5px;display:flex;flex-direction:column;gap:3px}
  .sh{all:unset;cursor:pointer;display:block;border-left:4px solid var(--c);background:color-mix(in srgb,var(--c) 9%,#fff);border-radius:5px;padding:3px 6px;font-size:12px;line-height:1.3}
  .sh:hover{background:color-mix(in srgb,var(--c) 18%,#fff)}
  .sh:focus-visible{outline:2px solid #111827}
  .sh .t{font-weight:700}
  .sh .ti{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
  .sh .meta{display:flex;justify-content:space-between;gap:4px;color:#4b5563;font-size:11.5px;margin-top:1px}
  .sh .lo{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .sh .tag{font-weight:600;color:#374151}
  .sh .pl{white-space:nowrap;font-weight:600;color:#047857}
  .sh.full .pl{color:#9ca3af}
  .sh.mine{outline:2px solid #111827;background:#fff}
  .sh.mine .pl{color:#111827}
  .agenda{max-width:900px;margin:0 auto}
  .agenda h3{font-size:13px;text-transform:uppercase;letter-spacing:.03em;color:#374151;margin:16px 0 6px}
  .agenda h3.today{color:#111827}
  .arow{all:unset;cursor:pointer;display:grid;grid-template-columns:92px 1fr auto;gap:10px;align-items:center;background:#fff;border:1px solid #e5e7eb;border-left:5px solid var(--c);border-radius:8px;padding:8px 10px;margin-bottom:5px;width:100%;box-sizing:border-box}
  .arow:hover{background:color-mix(in srgb,var(--c) 7%,#fff)}
  .arow.mine{outline:2px solid #111827}
  .arow .tm{font-weight:700;font-size:13px}.arow .tm small{display:block;font-weight:400;color:#6b7280}
  .arow .ttl{font-weight:600}
  .arow .sub{font-size:12px;color:#4b5563}
  .arow .pl{font-weight:700;color:#047857;white-space:nowrap;text-align:right;font-size:13px}
  .arow.full .pl{color:#9ca3af}
  .more{display:block;margin:12px auto}
  .empty{padding:40px;text-align:center;color:#6b7280}
  .modal{position:fixed;inset:0;z-index:2147483001;background:rgba(17,24,39,.45);display:flex;align-items:center;justify-content:center;padding:20px}
  .card{background:#fff;border-radius:14px;max-width:600px;width:100%;max-height:90vh;overflow:auto;padding:20px 22px;box-shadow:0 20px 50px rgba(0,0,0,.25)}
  .card h2{margin:6px 0 10px;font-size:18px}
  .card h4{margin:16px 0 6px;font-size:13px;text-transform:uppercase;letter-spacing:.03em;color:#374151}
  .pill{display:inline-block;border-radius:999px;padding:2px 10px;font-size:12px;color:#fff;background:var(--c)}
  .pill.g{background:#e5e7eb;color:#374151}
  .kv{display:grid;grid-template-columns:130px 1fr;gap:6px 12px;font-size:13.5px;margin:12px 0}
  .kv dt{color:#6b7280}.kv dd{margin:0}
  .kv small{color:#6b7280}
  .tip{background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:8px 10px;font-size:13px;color:#1e3a8a;margin-top:10px}
  .tip.warn{background:#fff7ed;border-color:#fed7aa;color:#7c2d12}
  .series{display:flex;flex-direction:column;gap:4px}
  .srow{all:unset;cursor:pointer;display:grid;grid-template-columns:1fr auto;gap:8px;font-size:13px;padding:5px 8px;border-radius:6px;border:1px solid #e5e7eb}
  .srow:hover{background:#f9fafb}
  .srow.cur{border-color:#111827;background:#f3f4f6;font-weight:600}
  .srow.past{opacity:.5}
  .srow .pl{font-weight:600;color:#047857}.srow.full .pl{color:#9ca3af}
  .wrow{border:1px solid #e5e7eb;border-radius:6px;padding:6px 8px}
  .wrow.cur{border-color:#111827}
  .wl{font-size:13px;font-weight:600;margin-bottom:4px}
  .wd{display:flex;gap:5px;flex-wrap:wrap}
  .dchip{font-size:12.5px;padding:2px 8px;border-radius:6px}
  .dchip .pl{font-weight:600;color:#047857;margin-left:4px}
  .dchip.full .pl{color:#9ca3af}
  .dchip.cur{border-color:#111827;background:#f3f4f6;font-weight:600}
  .dchip.past{opacity:.5}
  .desc{white-space:pre-wrap;font-size:13px;color:#374151;background:#f9fafb;border-radius:8px;padding:10px;margin-top:8px}
  .actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap}
  .primary{background:#111827;color:#fff;border-color:#111827}.primary:hover{background:#374151}
  a{color:#2563eb}
  .busy{opacity:.5;pointer-events:none}
  .toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#111827;color:#fff;padding:9px 14px;border-radius:8px;font-size:13px;z-index:2147483002}
  button:disabled{opacity:.35;cursor:default}
  .ico{min-width:36px;padding:5px 0;text-align:center}
  .ftoggle{white-space:nowrap;flex:none;display:inline-flex;align-items:center;height:40px}
  .badge{display:inline-block;min-width:20px;margin-left:7px;border-radius:999px;background:#111827;color:#fff;font-size:12px;line-height:20px;text-align:center}
  .mtop{display:flex;align-items:center;gap:6px;margin-bottom:10px}
  .day.compact{all:unset;box-sizing:border-box;cursor:pointer;background:#fff;border:1px solid #e5e7eb;border-radius:8px;min-height:54px;display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:5px 0}
  .day.compact.past{opacity:.4}
  .day.compact.today{border-color:#111827}
  .day.compact.hasmine{box-shadow:inset 0 0 0 2px #111827}
  .day.compact.sel{background:#111827;border-color:#111827;color:#fff}
  .day.compact .dnum{padding:0;font-size:15px;color:inherit}
  .day.compact .cnt{font-size:11px;line-height:13px;min-height:13px;opacity:.8;display:flex;flex-wrap:wrap;justify-content:center;gap:0 4px;font-weight:600}
  .legend .lk{width:100%}
  .site{display:inline-block;border:1px solid #374151;border-radius:4px;padding:0 5px;font-size:11px;line-height:15px;font-weight:600;color:#374151;background:#fff}
  .site.victoires{background:#374151;color:#fff}
  .site.other,.site.online{border-style:dashed;font-weight:500}
  .place{margin:0 0 14px}
  .placeh{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin:12px 2px 6px;font-size:15px;color:#111827}
  .placeh .muted{font-size:12px;font-weight:400}
  .dots{display:flex;gap:3px;min-height:6px}
  .dots i,.legend i{width:6px;height:6px;border-radius:50%;display:inline-block}
  .day.compact.sel .dots i{box-shadow:0 0 0 1px #fff}
  .legend{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12px;color:#4b5563;margin:10px 2px}
  .legend i{width:9px;height:9px;margin-right:5px}
  .foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-top:22px;font-size:13px}
  .sheetbg{position:absolute;inset:0;background:rgba(17,24,39,.45);display:flex;align-items:flex-end}
  .sheet{background:#fff;width:100%;max-height:85%;overflow:auto;border-radius:16px 16px 0 0;padding:16px 16px 0;display:flex;flex-direction:column;gap:12px}
  .sheet h2{margin:0;font-size:18px}
  .sheet>*{flex:none}
  /* iPhone / écrans étroits */
  @media (max-width:${MOBILE}px){
    .wrap{padding-top:env(safe-area-inset-top)}
    main{padding:10px 12px calc(80px + env(safe-area-inset-bottom))}
    button,select{font-size:16px;padding:7px 11px}        /* 16px : évite le zoom automatique de Safari */
    .period{min-width:0;font-size:17px;white-space:nowrap}
    .mtop{gap:4px}
    .mtop .ico{min-width:40px;height:40px;padding:0}
    .month{gap:4px}
    .dow{text-align:center;padding:0}
    .chips{display:flex;flex-direction:column;align-items:flex-start;gap:12px}
    .fam{border-right:none;padding-right:0}
    .chipf{font-size:14px;padding:6px 12px}
    .mine-bar{margin-bottom:10px;flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;padding-bottom:2px}
    .mine-bar .lbl{display:none}
    .mchip::before{content:'✓ ';font-weight:700}
    .mchip{flex:none;white-space:nowrap;font-size:13px;padding:5px 9px}
    .banner{font-size:13px}
    .arow{grid-template-columns:56px minmax(0,1fr) auto;padding:10px}
    .arow .ttl{font-size:15px}
    .modal{padding:0;align-items:stretch}
    .card{max-width:none;max-height:none;height:100%;border-radius:0;padding:calc(16px + env(safe-area-inset-top)) 16px calc(16px + env(safe-area-inset-bottom))}
    .kv{grid-template-columns:1fr}.kv dt{margin-top:6px}
    .actions{position:sticky;bottom:calc(-16px - env(safe-area-inset-bottom));background:#fff;padding:10px 0;margin-bottom:-6px}
    .sheet .actions{bottom:0;margin:0;padding-bottom:calc(14px + env(safe-area-inset-bottom))}
    .actions button{flex:1;white-space:nowrap;padding:10px 8px}
    .actions .primary{flex:2}
    .sheet .famlabel{width:100%}
    .dchip{font-size:14px;padding:6px 10px}
    .srow{padding:9px 10px}
  }
  `;

  function ensureRoot() {
    if (state.root) return state.root;
    const host = document.createElement('div');
    host.id = 'ecv-host';
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = `<style>${CSS}</style><div class="wrap" hidden></div><div class="modal-slot"></div><div class="toast-slot"></div>`;
    document.body.appendChild(host);
    sr.addEventListener('click', onClick);
    sr.addEventListener('change', onChange);
    state.root = sr;
    return sr;
  }

  function isOpen() { return !!state.root && !state.root.querySelector('.wrap').hidden; }
  function openView() {
    state.returning = false;
    ensureRoot().querySelector('.wrap').hidden = false;
    document.documentElement.style.overflow = 'hidden';
    render(); renderModal(); updateFab();
  }
  function closeView(keepDetail) {
    if (APP) { APP.openSite(); return; }
    if (!state.root) return;
    state.root.querySelector('.wrap').hidden = true;
    if (!keepDetail) state.detail = null;
    state.root.querySelector('.modal-slot').innerHTML = '';
    document.documentElement.style.overflow = '';
    updateFab();
  }

  function placesText(s, mine) {
    if (mine) return '✓ inscrit·e';
    if (s.volLeft > 0) return `${s.volLeft} pl.`;
    if (s.afLeft > 0) return `${s.afLeft} pl. anim.`;
    return 'complet';
  }

  function render() {
    if (!isOpen()) return;
    const wrap = state.root.querySelector('.wrap');
    const p = state.prefs;
    if (!state.shifts) {
      wrap.innerHTML = `<header><div class="row"><span class="spacer"></span>${APP ? '' : '<button data-a="close">Calendrier du site</button>'}</div></header>
        <main><div class="empty">Les créneaux ne sont pas encore chargés.<br><br><button data-a="refresh">↻ Charger les créneaux</button><br><br><small>Si rien ne vient, recharge la page.</small></div></main>`;
      return;
    }
    const vis = visibleShifts();
    const locCounts = countBy(s => s.loc.group, 'loc');
    const fmtCounts = countBy(s => s.format.key, 'format');
    const totalLoc = Object.values(locCounts).reduce((a, b) => a + b, 0);
    const immHidden = hasDoneImmersion();

    const formatChips = FAMILIES.map(fam => {
      const items = [...FORMATS, OTHER_FORMAT].filter(f => f.fam === fam.key && (fmtCounts[f.key] || state.formats.includes(f.key)));
      if (!items.length) return '';
      const chips = items.map(f => {
        const sel = state.formats.includes(f.key);
        const hid = !state.formats.length && f.key === 'immersion' && immHidden;
        return `<button class="chipf ${sel ? 'sel' : ''} ${hid ? 'hid' : ''}" style="--c:${f.color}" data-a="format" data-v="${f.key}" aria-pressed="${sel}" title="${hid ? 'Tu as déjà fait une immersion : masquée par défaut, clique pour l’afficher' : ''}"><span class="dot" style="background:${f.color}"></span>${esc(f.label)} <span class="c">${hid ? 'masquée' : fmtCounts[f.key] || 0}</span></button>`;
      }).join('');
      return `<span class="fam"><span class="famlabel">${esc(fam.label)}</span>${chips}</span>`;
    }).join('');
    const activeFilters = state.formats.length
      ? `<button class="clear" data-a="allformats">Filtré : ${esc(state.formats.map(k => FORMAT_BY_KEY[k].tag).join(', '))} ✕</button>` : '';

    const now = new Date();
    const myNext = (state.shifts || []).filter(s => state.mine.has(s.id) && s.end > now);
    const mineBar = myNext.length ? `<div class="mine-bar"><span class="lbl">Mes inscriptions</span>${myNext.map(s => `<button class="mchip" style="--c:${s.format.color}" data-a="detail" data-v="${esc(s.id)}">${esc(cap(fDayShort.format(s.start)))} ${fTime.format(s.start)} · ${esc(s.format.tag)} · ${esc(s.loc.short)}</button>`).join('')}</div>` : '';

    const msg = state.message;
    const msgHash = msg ? hash(msg) : '';
    const banner = msg && p.dismissedMsg !== msgHash && !messageIsOutdated(msg)
      ? `<div class="banner"><span class="txt">📣 ${esc(msg)}</span><button data-a="bannerToggle" title="Lire tout">⋯</button><button data-a="bannerClose" data-v="${msgHash}" title="Masquer ce message">✕</button></div>` : '';

    const upd = state.updatedAt ? `à jour à ${fTime.format(state.updatedAt)}` : '';
    const compact = isCompact();
    const nActive = state.formats.length + (p.loc ? 1 : 0);
    const atStart = state.cursor.getFullYear() * 12 + state.cursor.getMonth() <= now.getFullYear() * 12 + now.getMonth();
    const nav = `<button class="ico" data-a="prev" aria-label="Mois précédent" ${atStart ? 'disabled' : ''}>‹</button><span class="period">${esc(cap((W.innerWidth < 380 ? fMonthShort : fMonth).format(state.cursor)))}</span><button class="ico" data-a="next" aria-label="Mois suivant">›</button>`;
    const locSel = `<select data-a="loc" aria-label="Lieu">
        <option value="">Tous les lieux (${totalLoc})</option>
        ${LOC_OPTIONS.filter(o => locCounts[o.key] || o.key === p.loc).map(o => `<option value="${o.key}" ${o.key === p.loc ? 'selected' : ''}>${esc(o.label)} (${locCounts[o.key] || 0})</option>`).join('')}
      </select>`;
    const openCk = `<label class="ck"><input type="checkbox" data-a="onlyOpen" ${p.onlyOpen ? 'checked' : ''}> Seulement avec des places</label>`;
    const oldMain = wrap.querySelector('main'), oldSheet = wrap.querySelector('.sheet');
    const keep = [oldMain ? oldMain.scrollTop : 0, oldSheet ? oldSheet.scrollTop : 0];

    if (compact) {
      const sheet = state.filtersOpen ? `<div class="sheetbg" data-a="filters"><div class="sheet" data-stop="1" role="dialog" aria-label="Filtres">
          <h2>Filtres</h2>${locSel}${openCk}
          <div class="chips">${formatChips}</div>
          <div class="actions"><button data-a="clearall" ${nActive ? '' : 'disabled'}>Tout effacer</button><button class="primary" data-a="filters">Voir ${vis.length} créneau${vis.length > 1 ? 'x' : ''}</button></div>
        </div></div>` : '';
      wrap.innerHTML = `<main>
          <div class="mtop">${nav}<span class="spacer"></span><button class="ftoggle" data-a="filters" aria-expanded="${state.filtersOpen}">Filtres<span class="badge" ${nActive ? '' : 'hidden'}>${nActive}</span></button></div>
          ${banner}${mineBar}
          ${renderMonth(vis)}
          <div class="foot"><button data-a="refresh">↻ Actualiser</button><span class="muted">${esc(upd)}</span><button data-a="close">Site d’origine ↗</button></div>
        </main>${sheet}`;
    } else {
      wrap.innerHTML = `<header>
          <div class="row">${nav}<button data-a="today">Aujourd’hui</button>${locSel}${openCk}<span class="spacer"></span><span class="upd">${esc(upd)}</span><button class="ico" data-a="refresh" title="Recharger les créneaux" aria-label="Recharger">↻</button><button data-a="close">${APP ? 'Site d’origine ↗' : 'Calendrier du site'}</button></div>
          ${banner}${mineBar}
          <div class="row chips">${formatChips}${activeFilters}</div>
        </header><main>${renderMonth(vis)}</main>`;
    }
    const m = wrap.querySelector('main'), sh = wrap.querySelector('.sheet');
    if (m) m.scrollTop = keep[0];
    if (sh) sh.scrollTop = keep[1];
  }

  // Le lieu se lit par la forme et le texte : la couleur est réservée à la famille d'activité.
  const locBadge = s => `<span class="site ${s.loc.group}">${esc(s.loc.short)}</span>`;
  // Dans une case du mois : V = Victoires, L = La Villette, + = ailleurs ou visio
  function siteCounts(items) {
    const n = g => items.filter(s => g.includes(s.loc.group)).length;
    return [['V', n(['victoires'])], ['L', n(['villette'])], ['+', n(['other', 'online'])]].filter(x => x[1]).map(([k, v]) => `<span>${k}${v}</span>`).join('');
  }
  // Créneaux d'un jour regroupés par lieu, les deux sites principaux d'abord
  function groupedRows(list) {
    const groups = new Map();
    LOC_OPTIONS.forEach(o => list.filter(s => s.loc.group === o.key).forEach(s => {
      const k = o.key === 'other' ? s.loc.label : o.label;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    }));
    return [...groups.entries()].map(([label, items]) => `<section class="place"><h4 class="placeh"><span>📍 ${esc(label)}</span><span class="muted">${items.length} créneau${items.length > 1 ? 'x' : ''}</span></h4>${items.map(s => rowHtml(s, false)).join('')}</section>`).join('');
  }

  function chip(s, showLoc) {
    const mine = state.mine.has(s.id);
    // le titre dit déjà de quoi il s'agit et la couleur donne la famille : pas de libellé de format en plus
    const meta = (showLoc ? locBadge(s) : '') + (s.format.key === 'cours' && s.seance ? ' ' + esc(seanceShort(s)) : '');
    const cls = ['sh', mine ? 'mine' : '', s.open ? '' : 'full'].join(' ');
    const grad = s.prereq && !s.prereq.soft ? ' 🎓' : '';
    return `<button class="${cls}" style="--c:${s.format.color}" data-a="detail" data-v="${esc(s.id)}" title="${esc(s.title + ' — ' + s.format.label + ' — ' + s.loc.label + (grad ? ' — formation conseillée avant' : ''))}">
      <span class="ti"><span class="t">${fTime.format(s.start)}</span> ${esc(s.short)}${grad}</span>
      <span class="meta"><span class="lo">${meta}</span><span class="pl">${placesText(s, mine)}</span></span></button>`;
  }

  function renderMonth(vis) {
    const c = state.cursor;
    const now = new Date();
    const first = startOfDay(new Date(c.getFullYear(), c.getMonth(), 1));
    const last = startOfDay(new Date(c.getFullYear(), c.getMonth() + 1, 0));
    const isCurrentMonth = c.getFullYear() === now.getFullYear() && c.getMonth() === now.getMonth();
    const startD = isCurrentMonth ? mondayOf(now) : mondayOf(first); // pas de semaines déjà passées
    const end = addDays(mondayOf(last), 6);
    if (isCompact()) return renderMonthCompact(vis, startD, end, c);
    const map = new Map();
    vis.forEach(s => { if (!map.has(s.dayKey)) map.set(s.dayKey, []); map.get(s.dayKey).push(s); });
    const todayK = dayKey(now);
    const showLoc = !state.prefs.loc;
    let html = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'].map(x => `<div class="dow">${x}</div>`).join('');
    for (let d = startD; d <= end; d = addDays(d, 1)) {
      const k = dayKey(d);
      const items = map.get(k) || [];
      const cls = ['day', d.getMonth() !== c.getMonth() ? 'out' : '', k === todayK ? 'today' : '', k < todayK ? 'past' : ''].join(' ');
      html += `<div class="${cls}"><div class="dnum"><span>${d.getDate()}</span>${items.length ? `<span class="n">${items.length}</span>` : ''}</div>
        <div class="list">${items.map(s => chip(s, showLoc)).join('')}</div></div>`;
    }
    return `<div class="month">${html}</div>`;
  }

  function rowHtml(s, showLoc) {
    const mine = state.mine.has(s.id);
    const sub = [showLoc ? s.loc.short : '', s.format.key === 'cours' ? seanceLabel(s) : '', s.prereq && !s.prereq.soft ? '🎓 formation conseillée' : ''].filter(Boolean).join(' · ');
    return `<button class="arow ${mine ? 'mine' : ''} ${s.open ? '' : 'full'}" style="--c:${s.format.color}" data-a="detail" data-v="${esc(s.id)}">
      <span class="tm">${fTime.format(s.start)}<small>→ ${fTime.format(s.end)}</small></span>
      <span><span class="ttl">${esc(s.short)}</span><br><span class="sub">${esc(sub)}</span></span>
      <span class="pl">${placesText(s, mine)}</span></button>`;
  }

  // Mois sur téléphone : une pastille de couleur par créneau, on touche un jour pour voir sa liste en dessous
  function renderMonthCompact(vis, startD, end, c) {
    const now = new Date();
    const todayK = dayKey(now);
    const map = new Map();
    vis.forEach(s => { if (!map.has(s.dayKey)) map.set(s.dayKey, []); map.get(s.dayKey).push(s); });
    const inMonth = k => k.slice(0, 7) === dayKey(c).slice(0, 7);
    if (!state.selDay || !inMonth(state.selDay)) {
      // par défaut : le prochain jour du mois qui a encore un créneau à venir
      const upcoming = [...map.entries()].filter(([k, list]) => inMonth(k) && list.some(s => s.end > now)).map(([k]) => k).sort();
      state.selDay = upcoming[0] || '';
    }
    let html = ['L', 'M', 'M', 'J', 'V', 'S', 'D'].map(x => `<div class="dow">${x}</div>`).join('');
    for (let d = startD; d <= end; d = addDays(d, 1)) {
      const k = dayKey(d);
      const items = map.get(k) || [];
      if (!inMonth(k)) { html += '<div></div>'; continue; } // les jours d'un autre mois ne sont pas sélectionnables
      const mine = items.some(s => state.mine.has(s.id));
      const cls = ['day', 'compact', k === todayK ? 'today' : '', k < todayK ? 'past' : '', k === state.selDay ? 'sel' : '', mine ? 'hasmine' : ''].join(' ');
      const fams = FAMILIES.filter(f => items.some(s => s.format.fam === f.key));
      html += `<button class="${cls}" data-a="selday" data-v="${k}" aria-pressed="${k === state.selDay}" aria-label="${esc(cap(fDay.format(d)))} : ${items.length} créneau${items.length > 1 ? 'x' : ''}${mine ? ', inscription' : ''}">
        <span class="dnum">${d.getDate()}</span><span class="dots">${fams.map(f => `<i style="background:${f.color}"></i>`).join('')}</span><span class="cnt">${state.prefs.loc ? (items.length || '') : siteCounts(items)}</span></button>`;
    }
    const legend = `<div class="legend">${FAMILIES.map(f => `<span><i style="background:${f.color}"></i>${esc(f.label)}</span>`).join('')}${state.prefs.loc ? '' : '<span class="lk"><b>V</b> Victoires · <b>L</b> La Villette · <b>+</b> ailleurs ou visio</span>'}</div>`;
    const sel = state.selDay ? (map.get(state.selDay) || []) : [];
    const selDate = state.selDay ? new Date(state.selDay + 'T12:00:00') : null;
    const below = selDate
      ? `<div class="agenda"><h3>${esc(cap(fDay.format(selDate)))}</h3>${sel.length ? groupedRows(sel) : '<div class="empty" style="padding:16px">Aucun créneau ce jour-là avec ces filtres.</div>'}</div>`
      : '';
    return `<div class="month">${html}</div>${legend}${below}`;
  }

  function renderModal() {
    if (!state.root) return;
    const slot = state.root.querySelector('.modal-slot');
    const s = isOpen() && state.detail && (state.shifts || []).find(x => x.id === state.detail);
    if (!s) { slot.innerHTML = ''; return; }
    const mine = state.mine.has(s.id);
    const now = new Date();
    const vol = s.volWanted ? `${s.volLeft} place${s.volLeft > 1 ? 's' : ''} libre${s.volLeft > 1 ? 's' : ''} sur ${s.volWanted}` : 'pas de place bénévole sur ce créneau';
    const af = s.afWanted ? `${s.afLeft} libre${s.afLeft > 1 ? 's' : ''} sur ${s.afWanted} <small>(rôle d’animation ou de formation, pour les bénévoles qui animent déjà)</small>` : '';
    const maps = s.loc.addr ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.loc.addr)}` : '';
    const arr = arrivalOf(s);

    // Toutes les séances du même parcours / de la même activité récurrente
    let series = '';
    const sib = (state.byJob.get(s.jobId) || []);
    if (s.format.key === 'cours' && sib.length > 1) {
      const fut = sib.filter(x => x.end >= now);
      const open = fut.filter(x => x.open).length;
      const hours = x => `${fTime.format(x.start)}–${fTime.format(x.end)}`;
      const dayBtn = (x, withTime) => {
        const m = state.mine.has(x.id);
        return `<button class="dchip ${x.id === s.id ? 'cur' : ''} ${x.end < now ? 'past' : ''} ${x.open ? '' : 'full'}" data-a="detail" data-v="${esc(x.id)}">${esc(cap(fDayShort.format(x.start)))}${withTime === true ? ' ' + hours(x) : ''} <span class="pl">${placesText(x, m)}</span></button>`;
      };
      let rows;
      if (s.seanceKind === 'semaine') {
        // une ligne par semaine du parcours, avec ses jours
        const weeks = new Map();
        sib.forEach(x => { const k = x.seance || '?'; if (!weeks.has(k)) weeks.set(k, []); weeks.get(k).push(x); });
        rows = [...weeks.entries()].map(([k, list]) => {
          const same = list.every(x => hours(x) === hours(list[0]));
          return `<div class="wrow ${list.some(x => x.id === s.id) ? 'cur' : ''}"><div class="wl">Semaine ${esc(k)} ${same ? `<span class="muted">· ${hours(list[0])}</span>` : ''}</div><div class="wd">${list.map(x => dayBtn(x, !same)).join('')}</div></div>`;
        }).join('');
      } else {
        rows = sib.map(x => {
          const m = state.mine.has(x.id);
          return `<button class="srow ${x.id === s.id ? 'cur' : ''} ${x.end < now ? 'past' : ''} ${x.open ? '' : 'full'}" data-a="detail" data-v="${esc(x.id)}">
            <span>${esc(cap(fDayShort.format(x.start)))} · ${fTime.format(x.start)}–${fTime.format(x.end)}${x.seance ? ` · séance ${esc(x.seance)}` : ''}</span>
            <span class="pl">${placesText(x, m)}</span></button>`;
        }).join('');
      }
      const rhythm = s.seanceKind === 'semaine' ? ' Ce parcours a lieu plusieurs jours par semaine : tu peux venir sur les jours qui te conviennent.' : '';
      series = `<h4>Calendrier du parcours (${sib.length} créneaux)</h4>
        <div class="muted" style="font-size:12.5px;margin-bottom:6px">Un parcours suit le même groupe dans la durée : l’équipe compte sur une présence régulière.${rhythm} ${fut.length} créneau${fut.length > 1 ? 'x' : ''} à venir, dont ${open} avec des places.</div>
        <div class="series">${rows}</div>`;
    }

    // Conseil avant une première fois
    let prereq = '';
    if (s.prereq) {
      let links = '';
      if (s.prereq.formationCat) {
        const next = (state.shifts || []).filter(x => x.format.key === 'formation' && x.open && x.end > now && s.prereq.formationCat.test(fold(x.cat)))
          .sort((a, b) => (a.loc.group === s.loc.group ? 0 : 1) - (b.loc.group === s.loc.group ? 0 : 1) || a.start - b.start).slice(0, 3);
        if (next.length) links = `<div class="series" style="margin-top:6px">${next.map(x => `<button class="srow" data-a="detail" data-v="${esc(x.id)}"><span>🎓 ${esc(cap(fDayShort.format(x.start)))} · ${fTime.format(x.start)} · ${esc(x.loc.short)}</span><span class="pl">${placesText(x, state.mine.has(x.id))}</span></button>`).join('')}</div>`;
      }
      prereq = `<div class="tip ${s.prereq.soft ? '' : 'warn'}">${s.prereq.soft ? 'ℹ️' : '🎓'} ${esc(s.prereq.text)}${links}<div style="margin-top:4px;font-size:11.5px;opacity:.8">Conseil tiré des descriptions du site. Le site peut aussi refuser une inscription selon ton profil.</div></div>`;
    }

    slot.innerHTML = `<div class="modal" data-a="closedetail"><div class="card" data-stop="1" role="dialog" aria-label="${esc(s.title)}">
      <span class="pill" style="--c:${s.format.color}">${esc(s.format.label)}</span>
      ${s.cat ? `<span class="pill g">${esc(s.cat)}</span>` : ''}
      ${mine ? '<span class="pill" style="--c:#111827">✓ Tu es inscrit·e</span>' : ''}
      <h2>${esc(s.title)}</h2>
      <dl class="kv">
        <dt>Quand</dt><dd>${esc(cap(fLong.format(s.start)))}<br>${fTime.format(s.start)} – ${fTime.format(s.end)} (${String(s.dur).replace('.', ',')} h)</dd>
        <dt>Arrivée</dt><dd>${esc(arr.text)} <small>(${esc(arr.src)})</small></dd>
        <dt>Lieu</dt><dd>${esc(s.loc.label)}${s.loc.addr ? `<br>${esc(s.loc.addr)} · <a href="${maps}" target="_blank" rel="noopener">Plan</a>` : ''}${s.loc.link ? `<br><a href="${esc(s.loc.link)}" target="_blank" rel="noopener">Lien visio</a>` : ''}</dd>
        <dt>Places bénévoles</dt><dd>${esc(vol)}</dd>
        ${s.names.length ? `<dt>Bénévoles inscrit·es</dt><dd>${esc(s.names.join(', '))}</dd>` : ''}
        ${af ? `<dt>Places anim./form.</dt><dd>${af}</dd>` : ''}
        ${s.animNames.length ? `<dt>Anim./form.</dt><dd>${esc(s.animNames.join(', '))}</dd>` : ''}
        ${s.seance ? `<dt>${s.seanceKind === 'semaine' ? 'Semaine' : 'Séance'}</dt><dd>n° ${esc(s.seance)}</dd>` : ''}
        ${s.theme ? `<dt>Thématique</dt><dd>${esc(s.theme)}</dd>` : ''}
        ${s.participants ? `<dt>Participants</dt><dd>${esc(s.participants)} inscrits</dd>` : ''}
      </dl>
      ${prereq}
      ${s.desc ? `<h4>Description</h4><div class="desc">${esc(s.desc)}</div>` : ''}
      ${series}
      <div class="actions">
        <button data-a="closedetail">Fermer</button>
        <button class="primary" data-a="gonative" data-v="${esc(s.id)}">${mine ? 'Voir / me désinscrire sur le site →' : (!s.open ? 'Voir sur le site →' : 'S’inscrire sur le site →')}</button>
      </div></div></div>`;
    const card = slot.querySelector('.card');
    if (card) card.scrollTop = 0;
  }

  function onClick(e) {
    const el = e.target.closest('[data-a]');
    if (!el) return;
    if (el.dataset.a === 'closedetail' && e.target.closest('[data-stop]') && !e.target.closest('button')) return;
    const p = state.prefs;
    const a = el.dataset.a, v = el.dataset.v;
    switch (a) {
      case 'close': closeView(); return;
      case 'refresh': refresh(); return;
      case 'prev': state.cursor = startOfDay(new Date(state.cursor.getFullYear(), state.cursor.getMonth() - 1, 1)); render(); return;
      case 'next': state.cursor = startOfDay(new Date(state.cursor.getFullYear(), state.cursor.getMonth() + 1, 1)); render(); return;
      case 'today': state.cursor = startOfDay(new Date()); render(); return;
      case 'format': {
        state.formats = state.formats.includes(v) ? state.formats.filter(x => x !== v) : [...state.formats, v];
        render(); return;
      }
      case 'allformats': state.formats = []; render(); return;
      case 'clearall': state.formats = []; p.loc = ''; break;
      case 'filters':
        if (e.target.closest('[data-stop]') && !e.target.closest('button')) return;
        state.filtersOpen = !state.filtersOpen; render(); return;
      case 'selday': state.selDay = v; render(); return;
      case 'bannerToggle': el.closest('.banner').classList.toggle('open'); return;
      case 'bannerClose': p.dismissedMsg = v; break;
      case 'detail': state.detail = v; renderModal(); return;
      case 'closedetail': state.detail = null; renderModal(); return;
      case 'gonative': { const s = state.shifts.find(x => x.id === v); if (s) jumpToNative(s.start, s); return; }
      default: return;
    }
    savePrefs();
    render();
  }

  function onChange(e) {
    const el = e.target;
    const p = state.prefs;
    switch (el.dataset.a) {
      case 'loc': p.loc = el.value; break;
      case 'onlyOpen': p.onlyOpen = el.checked; break;
      default: return;
    }
    savePrefs();
    render();
  }

  function setBusy(b) { if (state.root) state.root.querySelector('.wrap').classList.toggle('busy', b); }

  let toastTimer;
  function toast(msg) {
    const sr = ensureRoot();
    const slot = sr.querySelector('.toast-slot');
    slot.innerHTML = `<div class="toast">${esc(msg)}</div>`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { slot.innerHTML = ''; }, 3500);
  }

  // ---------------------------------------------------------------- calendrier d'origine
  const MONTHS = Array.from({ length: 12 }, (_, m) => fold(fNative.formatToParts(new Date(2026, m, 15)).find(x => x.type === 'month').value).replace(/\./g, ''));
  const clean = t => fold(t).replace(/[\s  ]+/g, ' ').replace(/\./g, '').trim();
  function parseNative(t) {
    const m = /^(\d{1,2}) (\S+) (\d{4})$/.exec(clean(t));
    if (!m) return null;
    const mi = MONTHS.indexOf(m[2]);
    return mi < 0 ? null : startOfDay(new Date(+m[3], mi, +m[1]));
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Dans la fenêtre « Inscription » du site, fait défiler jusqu'au créneau choisi et le surligne
  async function highlightInNative(s) {
    const time = 'Début : ' + fTime.format(s.start).replace(/ | /g, ' ');
    const want = clean(s.title);
    for (let i = 0; i < 15; i++) {
      await sleep(300);
      const dlg = [...document.querySelectorAll('[role="dialog"], .slds-modal')].find(d => !d.closest('#ecv-host') && d.getClientRects().length);
      if (!dlg) continue;
      const cands = [...dlg.querySelectorAll('div, article, li')].filter(el => {
        const t = el.innerText || '';
        return clean(t).includes(want) && t.includes(time);
      });
      if (!cands.length) continue;
      const best = cands.reduce((a, b) => ((a.innerText || '').length <= (b.innerText || '').length ? a : b));
      const card = best.closest('article, .slds-card') || best;
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      card.style.outline = '3px solid #16a34a';
      card.style.outlineOffset = '2px';
      card.style.borderRadius = '6px';
      return;
    }
  }

  async function jumpToNative(date, shift) {
    if (APP) { APP.openSite(); return; }
    closeView(true);
    state.returning = true;
    updateFab();
    const target = startOfDay(new Date(fParts.format(date).split('/').reverse().join('-') + 'T12:00:00'));
    for (let i = 0; i < 60; i++) {
      const slots = [...document.querySelectorAll('.gridSlot')];
      // la date est rendue dans le shadow DOM de <lightning-formatted-date-time> : innerText la voit, textContent non
      const withDates = slots.map(el => ({ el, d: parseNative(((el.querySelector('.gridDate') || el).innerText || '').split('\n')[0]) })).filter(x => x.d);
      const hit = withDates.find(x => x.d.getTime() === target.getTime());
      if (hit) { hit.el.scrollIntoView({ block: 'center' }); hit.el.click(); if (shift) highlightInNative(shift); return; }
      if (!withDates.length) { await sleep(400); continue; }
      const max = Math.max(...withDates.map(x => +x.d)), min = Math.min(...withDates.map(x => +x.d));
      const title = +target > max ? 'Semaine suivante' : (+target < min ? 'Semaine précédente' : null);
      const btn = title && document.querySelector(`button[title="${title}"]`);
      if (!btn) break;
      btn.click();
      await sleep(600);
    }
    toast('Jour introuvable dans le calendrier du site.');
  }

  // ---------------------------------------------------------------- bouton flottant
  let fab;
  function updateFab() {
    if (!document.body || APP) return;
    if (!fab) {
      fab = document.createElement('button');
      fab.id = 'ecv-fab';
      fab.style.cssText = 'position:fixed;right:18px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:2147483003;font:600 14px system-ui,sans-serif;background:#111827;color:#fff;border:none;border-radius:999px;padding:11px 16px;box-shadow:0 6px 20px rgba(0,0,0,.25);cursor:pointer';
      fab.addEventListener('click', () => {
        if (isOpen()) { closeView(); return; }
        // ferme la fenêtre « Inscription » du site si elle est ouverte, puis revient à la vue
        const x = [...document.querySelectorAll('button')].find(b => /Annuler et fermer/i.test((b.title || '') + (b.getAttribute('aria-label') || '') + b.textContent) && b.getClientRects().length);
        if (x) x.click();
        state.detail = null;
        openView();
      });
      document.body.appendChild(fab);
    }
    fab.hidden = isOpen();
    fab.textContent = state.returning ? '← Retour à ma vue' : '📅 Ma vue';
  }

  function onData() {
    updateFab();
    if (!state.autoOpened && state.shifts) { state.autoOpened = true; openView(); return; }
    render();
    renderModal();
  }

  W.addEventListener('keydown', e => {
    if (e.key === 'Escape' && isOpen()) { if (state.detail) { state.detail = null; renderModal(); } else if (!APP) closeView(); }
  });
  let rz;
  W.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { render(); }, 200); });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', updateFab);
  else updateFab();

  // Chargement autonome, si les réponses du site n'ont pas été interceptées.
  async function fallbackLoad() {
    await sleep(1500);
    if (state.shifts || !contactKey()) return;
    await refresh(true);
    if (!state.shifts) toast('Créneaux non chargés. Touche « Ma vue » puis ↻ pour réessayer.');
  }
  if (document.readyState === 'complete') fallbackLoad();
  else W.addEventListener('load', fallbackLoad);

  // Inscription ou désinscription faite sur le site : visible dans l'adresse de la requête, même sans interception.
  try {
    new PerformanceObserver(l => {
      if (l.getEntries().some(e => /\/sfsites\/aura\?.*VolunteerCalendar\.(registerForShift|cancelRegistrationForShift|registerParticipant)=/.test(e.name))) {
        setTimeout(() => refresh(true), 600);
      }
    }).observe({ type: 'resource' });
  } catch (e) { /* non pris en charge : ↻ reste disponible */ }

  // Accès console (debug) : ECV.open(), ECV.refresh()
  W.ECV = { open: openView, close: closeView, refresh, jump: jumpToNative, state };
})();
