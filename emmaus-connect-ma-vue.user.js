// ==UserScript==
// @name         Emmaüs Connect – Ma vue calendrier
// @namespace    perso.emmaus-connect
// @version      4.0.0
// @description  Perm co, parcours, formations et mes créneaux d'Emmaüs Connect : trouver, comprendre, s'inscrire, ajouter à son agenda.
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
 * - Inscription et désinscription : après confirmation, mêmes appels que les boutons du site
 *   (registerForShift, cancelRegistrationForShift), jamais en tant qu'animateur·ice.
 * - Les autres inscrit·es apparaissent en « Prénom I. » dans la fiche, comme sur le site mais abrégé. Rien n'est envoyé ailleurs que vers le site lui-même.
 * - Les prérequis affichés viennent des intitulés du site (« pré-requis : formation en binôme »).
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
    formats: [],            // filtre de formats du calendrier : non mémorisé d'une visite à l'autre
    tab: null,
    screen: 'tabs',
    pcDays: 14,
    sel: new Set(),
    confirm: null,
    charteOk: null,
    cursor: startOfDay(new Date()),
    detail: null,
    root: null,
    autoOpened: false,
    returning: false,
  };

  // ---------------------------------------------------------------- préférences
  function defaults() { return { loc: '', onlyOpen: true, dismissedMsg: '', tab: 'permco', pcLoc: 'victoires', pcTod: '' }; }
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
      case 'recond': return /pr[ée].?requis/i.test(s.title) ? { text: 'Le site demande une formation en binôme avant ton premier atelier de reconditionnement.', formationCat: /recondition/ } : null;
      case 'atelier': return { text: 'Tu co-animes avec l’équipe. Pour certains ateliers, il faut contacter le ou la référent·e avant pour récupérer les supports (voir la description).', formationCat: null, soft: true };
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
    if (s.format.key === 'cours') return cohortTitle(s);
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
    state.charteOk = rv.contactInfo && rv.contactInfo.isValidSignatureCharte === false ? false : true;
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
        open: volLeft > 0, // les places « A/F » sont réservées aux animateur·ices et formateur·ices
        startRaw: s.GW_Volunteers__Start_Date_Time__c,
        descRaw: s.GW_Volunteers__Description__c || '',
        shiftDesc: htmlToText(s.GW_Volunteers__Description__c || ''),
        jobDesc: htmlToText(j.GW_Volunteers__Description__c || ''),
        icsLoc: [j.LocationName__c, j.GW_Volunteers__Location_Street__c, j.GW_Volunteers__Location_Zip_Postal_Code__c, j.GW_Volunteers__Location_City__c].filter(Boolean).join(' '),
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
  const plural = (n, one, many) => `${n} ${n > 1 ? (many || one + 's') : one}`;
  const fWeekdayShort = fmt({ weekday: 'short' });

  const ICONS = {
    permco: '<path d="M4 19h16M7 15V9a5 5 0 0 1 10 0v6M9 19v-4h6v4"/>',
    parcours: '<path d="M4 6h16M4 12h10M4 18h7"/><circle cx="18" cy="16" r="3"/>',
    formations: '<path d="M3 9l9-5 9 5-9 5-9-5zM7 11.5V16c2.5 2 7.5 2 10 0v-4.5"/>',
    mine: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4M9 15l2 2 4-4"/>',
  };
  const TABS = [
    { k: 'permco', label: 'Perm co', title: 'Permanences connectées' },
    { k: 'parcours', label: 'Parcours', title: 'Parcours & ateliers' },
    { k: 'formations', label: 'Formations', title: 'Formations' },
    { k: 'mine', label: 'Mes créneaux', title: 'Mes créneaux' },
  ];
  const LOC_CHIPS = [{ v: 'victoires', l: 'Victoires' }, { v: 'villette', l: 'La Villette' }, { v: 'ailleurs', l: 'Ailleurs' }, { v: '', l: 'Tous' }];
  const inLoc = (s, v) => !v || (v === 'ailleurs' ? !['victoires', 'villette'].includes(s.loc.group) : s.loc.group === v);
  const isFuture = s => s.end > new Date();
  const isMine = s => state.mine.has(s.id);
  const canTake = s => s.open && s.start > new Date() && !isMine(s);

  const CSS = `
  :host{all:initial}
  *{box-sizing:border-box}
  [hidden]{display:none !important}
  .wrap,.modal,.toast{font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#111827}
  .wrap{position:fixed;inset:0;z-index:2147483000;background:#f4f5f7;display:flex;flex-direction:column}
  main{flex:1;overflow:auto;-webkit-overflow-scrolling:touch}
  .inner{max-width:720px;margin:0 auto;padding:calc(12px + env(safe-area-inset-top)) 16px 28px}
  button,select{font:inherit;color:inherit;border:1px solid #d1d5db;background:#fff;border-radius:10px;padding:8px 12px;cursor:pointer}
  button:disabled{opacity:.4;cursor:default}
  a{color:#1d4ed8}
  .muted{color:#6b7280}
  .th{display:flex;align-items:center;gap:8px;margin:4px 0 12px}
  .th h1{font-size:22px;line-height:1.15;margin:0;flex:1}
  .ico{min-width:40px;height:40px;padding:0;display:inline-flex;align-items:center;justify-content:center}
  .chips{display:flex;gap:6px;overflow-x:auto;padding-bottom:2px;margin-bottom:8px;scrollbar-width:none}
  .chips::-webkit-scrollbar{display:none}
  .chip{flex:none;border-radius:999px;padding:6px 13px;font-size:14px;white-space:nowrap}
  .chip.on{background:#111827;color:#fff;border-color:#111827}
  .note{background:#eef2ff;border:1px solid #c7d2fe;color:#1e1b4b;border-radius:12px;padding:10px 12px;font-size:14px;margin:6px 0 12px}
  .note.warn{background:#fff7ed;border-color:#fed7aa;color:#7c2d12}
  h2.sec{font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:#4b5563;margin:20px 2px 8px}
  h3.day{font-size:15px;margin:18px 2px 6px;display:flex;justify-content:space-between;align-items:baseline}
  h3.day small{font-weight:400;color:#6b7280;font-size:12.5px}
  .row{all:unset;box-sizing:border-box;cursor:pointer;display:grid;grid-template-columns:86px minmax(0,1fr) auto;gap:10px;align-items:center;width:100%;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:11px 12px;margin-bottom:6px}
  .row .tm{font-weight:700;font-variant-numeric:tabular-nums}.row .tm small{display:block;font-weight:400;color:#6b7280;font-size:12.5px}
  .row .ti{font-weight:600}.row .sub{display:block;font-size:13px;color:#4b5563;margin-top:2px}
  .row.mine{border:2px solid #111827}
  .pl{font-weight:700;color:#047857;white-space:nowrap;text-align:right;font-size:14px}
  .pl.full{color:#9ca3af}.pl.mine{color:#111827}
  .site{display:inline-block;border:1px solid #374151;border-radius:5px;padding:0 6px;font-size:12px;line-height:17px;font-weight:600;color:#374151;background:#fff;vertical-align:1px}
  .site.victoires{background:#374151;color:#fff}
  .site.other,.site.online{border-style:dashed;font-weight:500}
  .card{all:unset;box-sizing:border-box;display:block;cursor:pointer;width:100%;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:14px;margin-bottom:10px}
  .card h4{margin:0 0 4px;font-size:17px;line-height:1.25}
  .card .line{font-size:14px;color:#374151;margin-top:3px}
  .status{display:inline-block;font-size:12.5px;font-weight:700;border-radius:999px;padding:2px 9px;margin-bottom:6px}
  .status.now{background:#dbeafe;color:#1e3a8a}.status.soon{background:#dcfce7;color:#14532d}.status.done{background:#f3f4f6;color:#4b5563}
  .dates{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
  .dchip{font-size:13.5px;padding:6px 10px;border-radius:9px}
  .dchip .pl{margin-left:6px;font-size:13px}
  .more{display:block;width:100%;margin:10px 0}
  .empty{padding:28px 12px;text-align:center;color:#6b7280}
  .empty button{margin-top:12px}
  .foot{display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;margin-top:24px;font-size:13px}
  nav.tabs{flex:none;display:flex;justify-content:center;background:#fff;border-top:1px solid #e5e7eb;padding:4px 4px calc(4px + env(safe-area-inset-bottom))}
  nav.tabs button{all:unset;cursor:pointer;flex:1;max-width:180px;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px 2px;font-size:11.5px;color:#6b7280;border-radius:10px}
  nav.tabs button.on{color:#111827;font-weight:700}
  nav.tabs svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
  nav.tabs .bd{position:relative}
  nav.tabs .bd b{position:absolute;top:-4px;right:-10px;min-width:17px;height:17px;border-radius:9px;background:#111827;color:#fff;font-size:10.5px;line-height:17px;text-align:center;padding:0 4px}
  .modal{position:fixed;inset:0;z-index:2147483001;background:rgba(17,24,39,.45);display:flex;justify-content:center;align-items:flex-end}
  .sheet{background:#fff;width:100%;max-width:720px;height:100%;overflow:auto;display:flex;flex-direction:column}
  .sheet .body{padding:calc(10px + env(safe-area-inset-top)) 16px 16px;flex:1}
  .back{border:none;background:none;padding:6px 0;color:#1d4ed8;font-size:16px}
  .sheet h2{font-size:21px;line-height:1.25;margin:6px 0 2px}
  .orig{font-size:12.5px;color:#6b7280}
  .kv{display:grid;grid-template-columns:24px 1fr;gap:10px 8px;margin:16px 0;font-size:15px}
  .kv .k{font-size:17px;line-height:1.3;text-align:center}
  .kv small{color:#6b7280}
  .desc{white-space:pre-wrap;font-size:14.5px;background:#f9fafb;border-radius:12px;padding:12px;margin:8px 0}
  .sheet h3{font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:#4b5563;margin:18px 0 8px}
  .sess{display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:8px;align-items:center;padding:10px 4px;border-bottom:1px solid #f1f2f4}
  .sess input{width:20px;height:20px;margin:0;accent-color:#111827}
  .sess.past{opacity:.45}
  .sess .n{font-size:12.5px;color:#6b7280}
  .actions{position:sticky;bottom:0;background:#fff;border-top:1px solid #e5e7eb;padding:10px 16px calc(10px + env(safe-area-inset-bottom));display:flex;gap:8px;flex-wrap:wrap}
  .actions button{flex:1;padding:12px 10px;font-weight:600;white-space:nowrap}
  .primary{background:#111827;color:#fff;border-color:#111827}
  .danger{color:#b91c1c;border-color:#fecaca}
  .confirm{background:#fff;width:100%;max-width:520px;border-radius:18px 18px 0 0;padding:18px 16px calc(14px + env(safe-area-inset-bottom));max-height:80%;overflow:auto}
  .confirm h2{margin:0 0 8px;font-size:19px}
  .confirm ul{padding-left:18px;margin:8px 0 14px}
  .confirm .actions{position:static;border:none;padding:0}
  .toast{position:fixed;left:50%;bottom:calc(84px + env(safe-area-inset-bottom));transform:translateX(-50%);background:#111827;color:#fff;padding:10px 14px;border-radius:10px;font-size:14px;z-index:2147483003;max-width:90vw}
  .busy{opacity:.55;pointer-events:none}
  /* Calendrier (vue secondaire) */
  .calh{display:flex;align-items:center;gap:6px;margin-bottom:8px}
  .period{font-weight:700;font-size:17px;white-space:nowrap}
  .spacer{flex:1}
  .chipf{flex:none;border-radius:999px;padding:6px 12px;font-size:13.5px;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
  .chipf .dot{width:9px;height:9px;border-radius:50%}
  .chipf.sel{border-color:var(--c);background:color-mix(in srgb,var(--c) 16%,#fff);box-shadow:inset 0 0 0 1px var(--c);font-weight:600}
  .month{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:5px}
  .dow{font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;text-align:center}
  .daybox{background:#fff;border:1px solid #e5e7eb;border-radius:10px;min-height:90px;display:flex;flex-direction:column}
  .daybox.past{opacity:.5}.daybox.today{border-color:#111827}
  .dnum{font-size:12px;font-weight:700;padding:5px 7px 2px;display:flex;justify-content:space-between}
  .list{padding:0 5px 5px;display:flex;flex-direction:column;gap:3px}
  .sh{all:unset;cursor:pointer;display:block;border-left:4px solid var(--c);background:color-mix(in srgb,var(--c) 9%,#fff);border-radius:5px;padding:3px 6px;font-size:12px;line-height:1.3}
  .sh .t{font-weight:700}.sh .meta{display:flex;justify-content:space-between;gap:4px;font-size:11.5px;margin-top:1px}
  .sh.mine{outline:2px solid #111827;background:#fff}
  .sh .pl{font-size:11.5px}
  .day.compact{all:unset;box-sizing:border-box;cursor:pointer;background:#fff;border:1px solid #e5e7eb;border-radius:8px;min-height:54px;display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:5px 0}
  .day.compact.past{opacity:.4}.day.compact.today{border-color:#111827}
  .day.compact.hasmine{box-shadow:inset 0 0 0 2px #111827}
  .day.compact.sel{background:#111827;border-color:#111827;color:#fff}
  .day.compact .dnum{padding:0;font-size:15px;color:inherit}
  .day.compact .cnt{font-size:11px;line-height:13px;min-height:13px;opacity:.8;display:flex;flex-wrap:wrap;justify-content:center;gap:0 4px;font-weight:600}
  .dots{display:flex;gap:3px;min-height:6px}
  .dots i,.legend i{width:6px;height:6px;border-radius:50%;display:inline-block}
  .day.compact.sel .dots i{box-shadow:0 0 0 1px #fff}
  .legend{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12px;color:#4b5563;margin:10px 2px}
  .legend i{width:9px;height:9px;margin-right:5px}.legend .lk{width:100%}
  .place{margin:0 0 14px}
  .placeh{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin:12px 2px 6px;font-size:15px}
  .placeh .muted{font-size:12px;font-weight:400}
  .arow{all:unset;box-sizing:border-box;cursor:pointer;display:grid;grid-template-columns:56px minmax(0,1fr) auto;gap:10px;align-items:center;width:100%;background:#fff;border:1px solid #e5e7eb;border-left:5px solid var(--c);border-radius:10px;padding:10px;margin-bottom:5px}
  .arow.mine{outline:2px solid #111827}
  .arow .tm{font-weight:700;font-size:13px}.arow .tm small{display:block;font-weight:400;color:#6b7280}
  .arow .ttl{font-weight:600}.arow .sub{font-size:12.5px;color:#4b5563}
  @media (min-width:${MOBILE}px){ .sheet{border-radius:16px;height:calc(100% - 40px);margin-top:40px} }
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
    state.confirm = null;
    state.root.querySelector('.modal-slot').innerHTML = '';
    document.documentElement.style.overflow = '';
    updateFab();
  }

  function placesText(s, mine) {
    if (mine) return '✓ inscrit·e';
    if (s.start <= new Date()) return 'passé';
    if (s.volLeft > 0) return plural(s.volLeft, 'place');
    return 'complet';
  }
  const plHtml = s => { const m = isMine(s); return `<span class="pl ${m ? 'mine' : s.open ? '' : 'full'}">${esc(placesText(s, m))}</span>`; };

  // ---------------------------------------------------------------- parcours (cohortes)
  const DATE_RE = /(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/g;
  function parseDescDates(text) {
    const out = []; let m;
    DATE_RE.lastIndex = 0;
    while ((m = DATE_RE.exec(text || ''))) {
      const y = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : new Date().getFullYear();
      const d = new Date(y, +m[2] - 1, +m[1], 12);
      if (!isNaN(d) && +m[2] <= 12) out.push(d);
    }
    return out;
  }
  function cohortTitle(s) {
    const base = cap(String(s.cat || 'Parcours').replace(/^parcours\s+(d['’]\s*)?/i, '').trim());
    const n = /#\s?(\d+)/.exec(s.title);
    return base + (n ? ` · #${n[1]}` : '');
  }
  function cohortPlace(s) {
    if (s.loc.group === 'victoires' || s.loc.group === 'villette') return s.loc.label;
    const venue = String(s.title).split(/\s[-–]\s/).map(x => x.trim()).filter(x => !/parcours|^\W*20\d\d|atelier/i.test(x)).pop();
    return venue ? `${venue} (${s.loc.short})` : s.loc.label;
  }
  function cohorts() {
    const out = [];
    state.byJob.forEach((list, jobId) => {
      const s0 = list[0];
      if (s0.format.key !== 'cours') return;
      const fut = list.filter(isFuture);
      if (!fut.length || !list.some(x => x.volWanted > 0)) return; // terminé, ou réservé aux salarié·es
      const txt = [s0.jobDesc, s0.shiftDesc].join(' ');
      const nTot = +((/(\d+)\s*s[ée]ances/i.exec(txt) || [])[1]) || 0;
      const nums = fut.map(x => +x.seance).filter(Boolean);
      const minN = nums.length ? Math.min(...nums) : 0;
      const weekly = s0.seanceKind === 'semaine';
      const dd = parseDescDates(txt);
      const started = minN > 1 || list[0].start < new Date();
      const start = minN === 1 && !started ? fut[0].start : (dd[0] || null);
      // la fin vient de la même source que le début : les séances si on les a depuis la première, sinon la description
      const end = start ? fut[fut.length - 1].start : (dd.length > 1 ? dd[dd.length - 1] : fut[fut.length - 1].start);
      const days = [...new Set(fut.map(x => (x.start.getDay() + 6) % 7))].sort().map(i => fWeekdayShort.format(addDays(mondayOf(new Date()), i)));
      const t0 = fut[0];
      let status;
      if (weekly) status = { cls: 'now', text: `En cours · semaine ${minN || '?'}` };
      else if (started && minN > 1) status = { cls: 'now', text: `En cours · séance ${minN}${nTot ? ` sur ${nTot}` : ''} à venir` };
      else status = { cls: 'soon', text: `Commence ${fDayShort.format(fut[0].start)}` };
      out.push({
        jobId, list, fut, s0, nTot, minN, weekly, start, end, status,
        title: cohortTitle(s0), place: cohortPlace(s0),
        rhythm: `${days.join(', ')} · ${fTime.format(t0.start)}–${fTime.format(t0.end)}`,
        open: fut.filter(canTake).length, mineCount: fut.filter(isMine).length,
      });
    });
    const rank = c => (c.s0.loc.group === 'victoires' ? 0 : c.s0.loc.group === 'villette' ? 1 : 2);
    return out.sort((a, b) => rank(a) - rank(b) || (a.status.cls === 'now' ? 0 : 1) - (b.status.cls === 'now' ? 0 : 1) || a.fut[0].start - b.fut[0].start);
  }
  const periodText = c => c.start
    ? `Du ${fDayShort.format(c.start)} au ${fDayShort.format(c.end)}`
    : `Déjà commencé · jusqu’au ${fDayShort.format(c.end)}`;

  function cohortCard(c) {
    return `<button class="card" data-a="job" data-v="${esc(c.jobId)}">
      <span class="status ${c.status.cls}">${esc(c.status.text)}</span>
      <h4>${esc(c.title)}</h4>
      <div class="line">📍 ${esc(c.place)}</div>
      <div class="line">🗓 ${esc(periodText(c))}</div>
      <div class="line">🕑 ${esc(c.rhythm)}</div>
      <div class="line"><b>${c.mineCount ? `✓ inscrit·e à ${plural(c.mineCount, 'séance')} · ` : ''}${c.open ? plural(c.open, c.weekly ? 'jour' : 'séance') + ' avec place' : 'Complet'}</b> <span class="muted">sur ${c.fut.length} à venir</span></div>
    </button>`;
  }

  // ---------------------------------------------------------------- formations
  function unlockOf(s) {
    const t = fold(s.cat + ' ' + s.title);
    if (/recondition/.test(t)) return { key: 'recond', label: 'Atelier de reconditionnement' };
    if (/accueil/.test(t)) return { key: 'accueil', label: 'Accueil & comptoir solidaire' };
    if (/rdv|inscription/.test(t)) return { key: 'rdv', label: 'RDV d’inscription et vente' };
    if (/premiers pas/.test(t)) return { key: '', label: 'Bien démarrer comme bénévole' };
    return { key: '', label: 'Pour les bénévoles' };
  }
  function formationGroups() {
    const out = [];
    state.byJob.forEach((list, jobId) => {
      const s0 = list[0];
      if (s0.format.key !== 'formation') return;
      const fut = list.filter(isFuture);
      if (!fut.length) return;
      out.push({ jobId, s0, fut, unlock: unlockOf(s0) });
    });
    const rank = g => (g.s0.loc.group === 'victoires' ? 0 : g.s0.loc.group === 'villette' ? 1 : 2);
    return out.sort((a, b) => (a.unlock.key ? 0 : 1) - (b.unlock.key ? 0 : 1) || a.unlock.label.localeCompare(b.unlock.label, 'fr') || rank(a) - rank(b));
  }

  // ---------------------------------------------------------------- écrans
  function shiftRow(s, opts = {}) {
    const mine = isMine(s);
    const sub = [opts.title ? '' : '', opts.loc ? `<span class="site ${s.loc.group}">${esc(s.loc.short)}</span>` : '', opts.extra || ''].filter(Boolean).join(' ');
    return `<button class="row ${mine ? 'mine' : ''}" data-a="detail" data-v="${esc(s.id)}">
      <span class="tm">${fTime.format(s.start)}<small>→ ${fTime.format(s.end)}</small></span>
      <span><span class="ti">${esc(opts.title || s.short)}</span>${sub ? `<span class="sub">${sub}</span>` : ''}</span>
      ${plHtml(s)}</button>`;
  }
  function dayHeader(d, n) {
    const k = dayKey(d), today = dayKey(new Date()), tomorrow = dayKey(addDays(new Date(), 1));
    const lbl = k === today ? 'Aujourd’hui' : k === tomorrow ? 'Demain' : cap(fDay.format(d));
    return `<h3 class="day">${esc(lbl)}${n != null ? `<small>${esc(plural(n, 'créneau', 'créneaux'))}</small>` : ''}</h3>`;
  }
  function chipsRow(items, cur, action) {
    return `<div class="chips">${items.map(i => `<button class="chip ${i.v === cur ? 'on' : ''}" data-a="${action}" data-v="${i.v}" aria-pressed="${i.v === cur}">${esc(i.l)}</button>`).join('')}</div>`;
  }

  function renderPermco() {
    const p = state.prefs;
    const tod = p.pcTod || '';
    const horizon = addDays(startOfDay(new Date()), state.pcDays);
    const all = state.shifts.filter(s => s.format.key === 'permco' && isFuture(s) && inLoc(s, p.pcLoc) && (s.open || isMine(s)))
      .filter(s => !tod || (tod === 'am' ? s.start.getHours() < 12 : s.start.getHours() >= 12));
    const items = all.filter(s => s.start < horizon);
    let html = chipsRow(LOC_CHIPS, p.pcLoc, 'pcloc') + chipsRow([{ v: '', l: 'Toute la journée' }, { v: 'am', l: 'Matin' }, { v: 'pm', l: 'Après-midi' }], tod, 'pctod');
    if (!items.length) html += `<div class="empty">Aucune perm co avec place ${all.length ? `dans les ${state.pcDays} prochains jours` : 'avec ces choix'}.${all.length ? '<br><button data-a="more">Voir plus loin</button>' : ''}</div>`;
    let last = '';
    const byDay = items.reduce((m, s) => (m[s.dayKey] = (m[s.dayKey] || 0) + 1, m), {});
    for (const s of items) {
      if (s.dayKey !== last) { last = s.dayKey; html += dayHeader(s.start, byDay[s.dayKey]); }
      // un seul lieu choisi : inutile de le répéter, on montre plutôt avec qui on serait
      const single = p.pcLoc === 'victoires' || p.pcLoc === 'villette';
      html += shiftRow(s, single ? { title: 'Perm co', extra: s.names.length ? esc('Avec ' + s.names.join(', ')) : '' } : { title: s.loc.label });
    }
    const later = all.length - items.length;
    if (later > 0 && items.length) html += `<button class="more" data-a="more">Voir 2 semaines de plus (${plural(later, 'créneau', 'créneaux')} plus loin)</button>`;
    return html;
  }

  function renderParcours() {
    const cs = cohorts();
    const near = cs.filter(c => c.s0.loc.group === 'victoires'), far = cs.filter(c => c.s0.loc.group !== 'victoires');
    let html = '<div class="note">Un parcours, c’est le même groupe de personnes sur plusieurs séances. Touche un parcours pour voir son contenu et choisir tes séances.</div>';
    html += `<h2 class="sec">À Victoires</h2>${near.length ? near.map(cohortCard).join('') : '<div class="empty">Aucun parcours à venir à Victoires.</div>'}`;
    if (far.length) html += `<h2 class="sec">Ailleurs</h2>${far.map(cohortCard).join('')}`;
    const ats = state.shifts.filter(s => s.format.key === 'atelier' && isFuture(s) && (s.open || isMine(s)));
    if (ats.length) {
      html += '<h2 class="sec">Ateliers ponctuels</h2>';
      let last = '';
      for (const s of ats) {
        if (s.dayKey !== last) { last = s.dayKey; html += dayHeader(s.start); }
        html += shiftRow(s, { loc: true });
      }
    }
    return html;
  }

  function renderFormations() {
    const gs = formationGroups();
    let html = '<div class="note">D’après le calendrier, les <b>perm co</b> et les <b>parcours</b> ne demandent pas de formation. Les formations ci-dessous débloquent l’accueil, les RDV d’inscription et le reconditionnement.</div>';
    if (!gs.length) return html + '<div class="empty">Aucune formation à venir.</div>';
    for (const g of gs) {
      const dates = g.fut.slice(0, 4).map(s => `<button class="dchip" data-a="detail" data-v="${esc(s.id)}">${esc(cap(fDayShort.format(s.start)))} ${fTime.format(s.start)}${plHtml(s)}</button>`).join('');
      html += `<div class="card" style="cursor:default">
        <span class="status ${g.unlock.key ? 'soon' : 'done'}">${g.unlock.key ? 'Débloque' : 'Pour toi'} : ${esc(g.unlock.label)}</span>
        <h4>${esc(shortTitle(g.s0.title).replace(/^formation\s+(en\s+)?/i, m => cap(m)))}</h4>
        <div class="line">📍 ${esc(g.s0.loc.label)}${g.s0.loc.addr ? ` <span class="muted">· ${esc(g.s0.loc.addr)}</span>` : ''}</div>
        <div class="dates">${dates}</div>
        ${g.fut.length > 4 ? `<div class="line muted" style="margin-top:6px">+ ${plural(g.fut.length - 4, 'autre date')}</div>` : ''}
        ${g.unlock.key ? `<button class="more" data-a="calfmt" data-v="${g.unlock.key}">Voir les créneaux « ${esc(g.unlock.label)} »</button>` : ''}
      </div>`;
    }
    return html;
  }

  function renderMine() {
    const list = state.shifts.filter(s => isMine(s) && isFuture(s));
    let html = '';
    const msg = state.message;
    if (msg && !messageIsOutdated(msg) && state.prefs.dismissedMsg !== hash(msg)) html += `<div class="note">📣 ${esc(msg)} <button data-a="bannerClose" data-v="${hash(msg)}" style="margin-left:6px;padding:2px 8px">OK</button></div>`;
    if (!list.length) return html + '<div class="empty">Aucune inscription à venir.<br><button data-a="tab" data-v="permco">Trouver une perm co</button></div>';
    let last = '';
    for (const s of list) {
      if (s.dayKey !== last) { last = s.dayKey; html += dayHeader(s.start); }
      const arr = arrivalOf(s);
      html += `<div class="card" style="cursor:default">
        <h4>${esc(s.short)}</h4>
        <div class="line">🕑 ${fTime.format(s.start)}–${fTime.format(s.end)} · arrive vers ${esc(arr.text)}</div>
        <div class="line">📍 ${esc(s.loc.label)}${s.loc.addr ? ` · <a href="${mapsUrl(s)}" target="_blank" rel="noopener">${esc(s.loc.addr)}</a>` : ''}${s.loc.link ? ` · <a href="${esc(s.loc.link)}" target="_blank" rel="noopener">lien visio</a>` : ''}</div>
        <div class="dates">${agendaButtons(s)}<button class="dchip" data-a="detail" data-v="${esc(s.id)}">Détails</button></div>
      </div>`;
    }
    return html;
  }

  function render() {
    if (!isOpen()) return;
    const wrap = state.root.querySelector('.wrap');
    const oldMain = wrap.querySelector('main');
    const keepKey = state.tab + '|' + state.screen;
    const keep = oldMain && state.lastKey === keepKey ? oldMain.scrollTop : 0;
    state.lastKey = keepKey;
    if (!state.shifts) {
      wrap.innerHTML = `<main><div class="inner"><div class="th"><h1>Ma vue bénévolat</h1>${APP ? '' : '<button data-a="close">Site</button>'}</div><div class="empty">Chargement des créneaux…<br><button data-a="refresh">↻ Réessayer</button></div></div></main>`;
      return;
    }
    if (state.screen === 'calendar') {
      wrap.innerHTML = `<main><div class="inner">${renderCalendar()}</div></main>`;
    } else {
      const t = TABS.find(x => x.k === state.tab) || TABS[0];
      const body = { permco: renderPermco, parcours: renderParcours, formations: renderFormations, mine: renderMine }[t.k]();
      const charte = state.charteOk === false ? '<div class="note warn">Le site indique que tu n’as pas encore approuvé la charte des bénévoles actualisée : il refusera les inscriptions tant qu’elle n’est pas approuvée. <button data-a="close" style="margin-top:6px">Ouvrir le site</button></div>' : '';
      const nMine = state.shifts.filter(s => isMine(s) && isFuture(s)).length;
      wrap.innerHTML = `<main><div class="inner">
          <div class="th"><h1>${esc(t.title)}</h1><button class="ico" data-a="refresh" aria-label="Actualiser" title="Actualiser">↻</button><button data-a="cal">Calendrier</button></div>
          ${charte}${body}
          <div class="foot"><span class="muted">${state.updatedAt ? 'À jour à ' + fTime.format(state.updatedAt) : ''}</span><button data-a="close">Site d’origine ↗</button></div>
        </div></main>
        <nav class="tabs">${TABS.map(x => `<button class="${x.k === t.k ? 'on' : ''}" data-a="tab" data-v="${x.k}" aria-current="${x.k === t.k ? 'page' : 'false'}"><span class="bd"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[x.k]}</svg>${x.k === 'mine' && nMine ? `<b>${nMine}</b>` : ''}</span>${esc(x.label)}</button>`).join('')}</nav>`;
    }
    const m = wrap.querySelector('main');
    if (m) m.scrollTop = keep;
  }

  // ---------------------------------------------------------------- calendrier (vue secondaire)
  function renderCalendar() {
    const p = state.prefs;
    const now = new Date();
    const vis = visibleShifts();
    const fmtCounts = countBy(s => s.format.key, 'format');
    const atStart = state.cursor.getFullYear() * 12 + state.cursor.getMonth() <= now.getFullYear() * 12 + now.getMonth();
    const chips = [...FORMATS, OTHER_FORMAT].filter(f => fmtCounts[f.key] || state.formats.includes(f.key)).map(f => {
      const sel = state.formats.includes(f.key);
      return `<button class="chipf ${sel ? 'sel' : ''}" style="--c:${f.color}" data-a="format" data-v="${f.key}" aria-pressed="${sel}"><span class="dot" style="background:${f.color}"></span>${esc(f.tag)} <span class="muted">${fmtCounts[f.key] || 0}</span></button>`;
    }).join('');
    return `<div class="calh"><button class="back" data-a="back">‹ Retour</button><span class="spacer"></span>
        <button class="ico" data-a="prev" aria-label="Mois précédent" ${atStart ? 'disabled' : ''}>‹</button><span class="period">${esc(cap((W.innerWidth < 380 ? fMonthShort : fMonth).format(state.cursor)))}</span><button class="ico" data-a="next" aria-label="Mois suivant">›</button></div>
      ${chipsRow(LOC_CHIPS.map(x => ({ v: x.v === 'ailleurs' ? 'other' : x.v, l: x.l })), p.loc, 'calloc')}
      <div class="chips">${state.formats.length ? '<button class="chip on" data-a="allformats">Tout ✕</button>' : ''}${chips}</div>
      ${renderMonth(vis)}`;
  }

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
      const cls = ['daybox', d.getMonth() !== c.getMonth() ? 'out' : '', k === todayK ? 'today' : '', k < todayK ? 'past' : ''].join(' ');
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


  // ---------------------------------------------------------------- fiches
  const mapsUrl = s => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.loc.addr)}`;
  // Liens d'agenda générés par le site d'Emmaüs Connect lui-même (même service que son bouton « Ajouter à »)
  function icsUrl(s, f) {
    const q = k => encodeURIComponent(k || '');
    return `https://emmaus-connect.org/ical/event.php?f=${f}&c=${q(s.title)}&s=${q(s.startRaw)}&e=${s.dur}&d=${q(s.descRaw)}&l=${q(s.icsLoc)}`;
  }
  const agendaButtons = s => `<a class="dchip" style="text-decoration:none;color:inherit;border:1px solid #d1d5db" href="${icsUrl(s, 'ical')}" target="_blank" rel="noopener">＋ Apple / Outlook</a><a class="dchip" style="text-decoration:none;color:inherit;border:1px solid #d1d5db" href="${icsUrl(s, 'gcal')}" target="_blank" rel="noopener">＋ Google</a>`;

  function shiftSheet(s) {
    const mine = isMine(s), now = new Date();
    const arr = arrivalOf(s);
    const c = s.format.key === 'cours' ? cohorts().find(x => x.jobId === s.jobId) : null;
    const vol = s.volWanted ? `${plural(s.volLeft, 'place libre', 'places libres')} sur ${s.volWanted}` : 'Pas de place bénévole';
    let prereq = '';
    if (s.prereq && !s.prereq.soft) {
      const next = (state.shifts || []).filter(x => x.format.key === 'formation' && unlockOf(x).key === s.format.key && canTake(x))
        .sort((a, b) => (a.loc.group === s.loc.group ? 0 : 1) - (b.loc.group === s.loc.group ? 0 : 1) || a.start - b.start).slice(0, 3);
      prereq = `<div class="note warn">🎓 ${esc(s.prereq.text)}${next.length ? `<div class="dates">${next.map(x => `<button class="dchip" data-a="detail" data-v="${esc(x.id)}">${esc(cap(fDayShort.format(x.start)))} ${fTime.format(x.start)} · ${esc(x.loc.short)}</button>`).join('')}</div>` : ''}</div>`;
    }
    let action;
    if (mine) action = `<button class="danger" data-a="cancel" data-v="${esc(s.id)}" ${s.start <= now ? 'disabled' : ''}>Me désinscrire</button>`;
    else if (canTake(s)) action = `<button class="primary" data-a="register" data-v="${esc(s.id)}">M’inscrire</button>`;
    else action = `<button disabled>${s.start <= now ? 'Créneau passé' : 'Complet'}</button>`;
    return `<div class="body">
        <button class="back" data-a="closedetail">‹ Retour</button>
        <h2>${esc(s.short)}</h2>
        <div class="orig">${esc(s.title)}</div>
        ${mine ? '<p><b>✓ Tu es inscrit·e.</b></p>' : ''}
        <div class="kv">
          <span class="k">🗓</span><span><b>${esc(cap(fLong.format(s.start)))}</b><br>${fTime.format(s.start)}–${fTime.format(s.end)} · arrive vers ${esc(arr.text)} <small>(${esc(arr.src)})</small></span>
          <span class="k">📍</span><span><b>${esc(s.loc.label)}</b>${s.loc.addr ? `<br><a href="${mapsUrl(s)}" target="_blank" rel="noopener">${esc(s.loc.addr)}</a>` : ''}${s.loc.link ? `<br><a href="${esc(s.loc.link)}" target="_blank" rel="noopener">Lien visio</a>` : ''}</span>
          <span class="k">👥</span><span>${esc(vol)}${s.names.length ? `<br><small>Déjà inscrit·es : ${esc(s.names.join(', '))}</small>` : ''}${s.animNames.length ? `<br><small>Animation : ${esc(s.animNames.join(', '))}</small>` : ''}</span>
          ${s.seance ? `<span class="k">#</span><span>${s.seanceKind === 'semaine' ? 'Semaine' : 'Séance'} ${esc(s.seance)}${c && c.nTot && s.seanceKind !== 'semaine' ? ` sur ${c.nTot}` : ''}</span>` : ''}
        </div>
        ${c ? `<button class="more" data-a="job" data-v="${esc(s.jobId)}">Voir tout le parcours (${plural(c.fut.length, 'séance')} à venir) →</button>` : ''}
        ${prereq}
        ${s.desc ? `<h3>Description</h3><div class="desc">${esc(s.desc)}</div>` : ''}
        ${mine ? `<h3>Mon agenda</h3><div class="dates">${agendaButtons(s)}</div>` : ''}
      </div>
      <div class="actions">${action}</div>`;
  }

  function jobSheet(c) {
    const now = new Date();
    const sel = state.sel;
    const desc = [...new Set([c.s0.shiftDesc, c.s0.jobDesc].filter(Boolean))].join('\n\n');
    const rows = c.list.map(x => {
      const mine = isMine(x), past = x.end < now, can = canTake(x);
      const box = can ? `<input type="checkbox" data-a="sel" data-v="${esc(x.id)}" ${sel.has(x.id) ? 'checked' : ''} aria-label="Choisir ${esc(fDayShort.format(x.start))}">` : `<span>${mine ? '✓' : ''}</span>`;
      return `<label class="sess ${past ? 'past' : ''}">${box}<span><b>${esc(cap(fDayShort.format(x.start)))}</b> ${fTime.format(x.start)}–${fTime.format(x.end)}<br><span class="n">${esc(cap(seanceLabel(x)))}${c.nTot && x.seanceKind !== 'semaine' && x.seance ? ` sur ${c.nTot}` : ''}</span></span>${plHtml(x)}</label>`;
    }).join('');
    const nSel = [...sel].filter(id => c.list.some(x => x.id === id)).length;
    return `<div class="body">
        <button class="back" data-a="closedetail">‹ Retour</button>
        <span class="status ${c.status.cls}">${esc(c.status.text)}</span>
        <h2>${esc(c.title)}</h2>
        <div class="orig">${esc(c.s0.title)}</div>
        <div class="kv">
          <span class="k">📍</span><span><b>${esc(c.place)}</b>${c.s0.loc.addr ? `<br><a href="${mapsUrl(c.s0)}" target="_blank" rel="noopener">${esc(c.s0.loc.addr)}</a>` : ''}</span>
          <span class="k">🗓</span><span>${esc(periodText(c))}<br>${esc(c.rhythm)}</span>
          <span class="k">👥</span><span>Même groupe de personnes à chaque séance.${c.weekly ? ' Ici, le numéro correspond à la semaine : le parcours a lieu plusieurs jours par semaine.' : ''}</span>
        </div>
        ${desc ? `<h3>Ce qu’on y fait</h3><div class="desc">${esc(desc)}</div>` : '<p class="muted">Le site ne donne pas de description pour ce parcours.</p>'}
        <h3>Séances</h3>
        ${c.open ? '<p class="muted" style="margin:0 0 4px">Coche les séances qui te conviennent.</p>' : ''}
        ${c.open > 1 ? `<button class="dchip" data-a="selall" data-v="${esc(c.jobId)}" style="margin-bottom:4px">Tout cocher (${c.open})</button>` : ''}
        <div>${rows}</div>
      </div>
      <div class="actions"><button class="primary" data-a="registerSel" ${nSel ? '' : 'disabled'}>${nSel ? `M’inscrire à ${plural(nSel, 'séance')}` : 'Choisis des séances'}</button></div>`;
  }

  function confirmSheet(cf) {
    const list = cf.ids.map(id => state.shifts.find(x => x.id === id)).filter(Boolean);
    const li = list.map(s => `<li><b>${esc(cap(fDayShort.format(s.start)))} ${fTime.format(s.start)}–${fTime.format(s.end)}</b> · ${esc(s.short)} · ${esc(s.loc.short)}</li>`).join('');
    if (cf.result) {
      return `<div class="confirm" data-stop="1" role="dialog"><h2>${cf.result.ok === list.length ? (cf.action === 'cancel' ? 'Désinscription faite' : 'C’est noté !') : 'Pas tout à fait'}</h2>
        <ul>${cf.result.lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>
        ${cf.action === 'register' && cf.result.ok ? '<p class="muted">Tu retrouves ces créneaux dans « Mes créneaux », avec l’ajout à ton agenda.</p>' : ''}
        <div class="actions">${cf.action === 'register' && cf.result.ok ? '<button data-a="tab" data-v="mine">Mes créneaux</button>' : ''}<button class="primary" data-a="confirmno">OK</button></div></div>`;
    }
    const verb = cf.action === 'cancel' ? 'Te désinscrire' : 'T’inscrire';
    return `<div class="confirm" data-stop="1" role="dialog" aria-label="Confirmation">
      <h2>${verb} ${list.length > 1 ? `à ${list.length} créneaux` : 'à ce créneau'} ?</h2>
      <ul>${li}</ul>
      ${cf.warn ? `<div class="note warn">${esc(cf.warn)}</div>` : ''}
      <p class="muted" style="font-size:13px">${cf.action === 'cancel' ? 'Ta place sera libérée sur le site d’Emmaüs Connect.' : 'L’inscription est enregistrée sur le site d’Emmaüs Connect, comme avec son propre bouton.'}</p>
      <div class="actions"><button data-a="confirmno">Annuler</button><button class="primary" data-a="confirmyes" ${cf.block ? 'disabled' : ''}>${cf.action === 'cancel' ? 'Me désinscrire' : 'Confirmer'}</button></div></div>`;
  }

  function renderModal() {
    if (!state.root) return;
    const slot = state.root.querySelector('.modal-slot');
    if (!isOpen()) { slot.innerHTML = ''; return; }
    let sheet = '';
    const d = state.detail;
    if (d && d.kind === 'shift') { const s = (state.shifts || []).find(x => x.id === d.id); if (s) sheet = shiftSheet(s); }
    if (d && d.kind === 'job') { const c = cohorts().find(x => x.jobId === d.id); if (c) sheet = jobSheet(c); }
    const oldSheet = slot.querySelector('.sheet');
    const keep = oldSheet && state.lastDetail === JSON.stringify(d) ? oldSheet.scrollTop : 0;
    state.lastDetail = JSON.stringify(d);
    slot.innerHTML = (sheet ? `<div class="modal" data-a="closedetail"><div class="sheet" data-stop="1" role="dialog">${sheet}</div></div>` : '')
      + (state.confirm ? `<div class="modal" data-a="confirmno" style="z-index:2147483002">${confirmSheet(state.confirm)}</div>` : '');
    const sh = slot.querySelector('.sheet');
    if (sh) sh.scrollTop = keep;
  }

  // ---------------------------------------------------------------- inscription
  // Mêmes appels que le site (registerForShift / cancelRegistrationForShift), jamais en tant qu'animateur·ice.
  async function apex(name, shiftId) {
    if (APP) return APP.call(name, shiftId);
    if (!state.template) await buildTemplate();
    const ck = contactKey();
    if (!state.template || !ck) throw new Error('contexte du site introuvable');
    const params = name === 'registerForShift' ? { shiftId, contactKey: ck, asObserver: false } : { shiftId, contactKey: ck };
    const p = new URLSearchParams(state.template.body);
    p.set('message', JSON.stringify({ actions: [{ id: 'ecvw;a', descriptor: 'apex://VolunteerCalendarController/ACTION$' + name, callingDescriptor: 'UNKNOWN', params }] }));
    const r = await origFetch(`/benevolat/s/sfsites/aura?r=ecvw&other.VolunteerCalendar.${name}=1`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body: p.toString(), credentials: 'include',
    });
    const res = JSON.parse((await r.text()).replace(/^\s*while\(1\);\s*/, '').replace(/^\s*\/\*ERROR\*\/\s*/, ''));
    const a = (res.actions || [])[0] || {};
    return { state: a.state || 'ERROR', returnValue: a.returnValue };
  }

  const overlaps = (a, b) => a.start < b.end && b.start < a.end;
  const isWebcafe = s => /webcaf/i.test(s.title);
  function askRegister(ids) {
    const list = ids.map(id => state.shifts.find(x => x.id === id)).filter(Boolean);
    const mineList = state.shifts.filter(isMine);
    const clash = list.find(s => !isWebcafe(s) && mineList.some(m => !isWebcafe(m) && overlaps(s, m)));
    let warn = '', block = false;
    if (state.charteOk === false) { warn = 'Le site refusera l’inscription : la charte des bénévoles actualisée n’est pas encore approuvée.'; block = true; }
    else if (clash) { warn = `Tu es déjà inscrit·e à un créneau qui chevauche le ${fDayShort.format(clash.start)} à ${fTime.format(clash.start)}. Le site ne l’accepte pas : décoche-le d’abord.`; block = true; }
    state.confirm = { action: 'register', ids: list.map(s => s.id), warn, block };
    renderModal();
  }
  async function runConfirm() {
    const cf = state.confirm;
    if (!cf || cf.block || cf.running) return;
    cf.running = true;
    setBusy(true);
    const lines = []; let ok = 0;
    for (const id of cf.ids) {
      const s = state.shifts.find(x => x.id === id);
      const lbl = s ? `${cap(fDayShort.format(s.start))} ${fTime.format(s.start)}` : id;
      try {
        const r = await apex(cf.action === 'cancel' ? 'cancelRegistrationForShift' : 'registerForShift', id);
        // Le site traite une valeur de retour « true » comme un échec de l'inscription
        const good = r.state === 'SUCCESS' && r.returnValue !== true;
        if (good) ok++;
        lines.push(`${lbl} : ${good ? (cf.action === 'cancel' ? 'désinscrit·e' : 'inscrit·e') : 'refusé par le site'}`);
      } catch (e) {
        lines.push(`${lbl} : échec (${e.message || 'réseau'})`);
      }
    }
    await refresh(true);
    state.sel = new Set();
    cf.running = false;
    cf.result = { ok, lines };
    setBusy(false);
    render(); renderModal();
  }

  // ---------------------------------------------------------------- interactions
  function onClick(e) {
    const el = e.target.closest('[data-a]');
    if (!el) return;
    if (['closedetail', 'confirmno'].includes(el.dataset.a) && e.target.closest('[data-stop]') && !e.target.closest('button')) return;
    if (el.tagName === 'INPUT') return; // les cases à cocher passent par « change »
    const p = state.prefs;
    const a = el.dataset.a, v = el.dataset.v;
    switch (a) {
      case 'close': closeView(); return;
      case 'refresh': refresh(); return;
      case 'tab': state.tab = p.tab = v; state.screen = 'tabs'; state.detail = null; state.confirm = null; savePrefs(); render(); renderModal(); return;
      case 'cal': state.screen = 'calendar'; render(); return;
      case 'calfmt': state.formats = [v]; state.screen = 'calendar'; render(); return;
      case 'back': state.screen = 'tabs'; render(); return;
      case 'pcloc': p.pcLoc = v; break;
      case 'pctod': p.pcTod = v; break;
      case 'calloc': p.loc = v; break;
      case 'more': state.pcDays += 14; render(); return;
      case 'prev': state.cursor = startOfDay(new Date(state.cursor.getFullYear(), state.cursor.getMonth() - 1, 1)); render(); return;
      case 'next': state.cursor = startOfDay(new Date(state.cursor.getFullYear(), state.cursor.getMonth() + 1, 1)); render(); return;
      case 'format': state.formats = state.formats.includes(v) ? state.formats.filter(x => x !== v) : [...state.formats, v]; render(); return;
      case 'allformats': state.formats = []; render(); return;
      case 'selday': state.selDay = v; render(); return;
      case 'bannerClose': p.dismissedMsg = v; break;
      case 'detail': state.detail = { kind: 'shift', id: v }; renderModal(); return;
      case 'job': state.detail = { kind: 'job', id: v }; renderModal(); return;
      case 'closedetail': state.detail = null; renderModal(); return;
      case 'selall': { const c = cohorts().find(x => x.jobId === v); if (c) c.fut.filter(canTake).forEach(x => state.sel.add(x.id)); renderModal(); return; }
      case 'register': askRegister([v]); return;
      case 'registerSel': askRegister([...state.sel]); return;
      case 'cancel': state.confirm = { action: 'cancel', ids: [v] }; renderModal(); return;
      case 'confirmyes': runConfirm(); return;
      case 'confirmno': if (state.confirm && state.confirm.running) return; state.confirm = null; renderModal(); return;
      default: return;
    }
    savePrefs();
    render();
  }

  function onChange(e) {
    const el = e.target;
    if (el.dataset.a === 'sel') {
      if (el.checked) state.sel.add(el.dataset.v); else state.sel.delete(el.dataset.v);
      renderModal();
    }
  }

  function setBusy(b) { if (state.root) state.root.querySelectorAll('.wrap,.modal').forEach(x => x.classList.toggle('busy', b && !x.querySelector('.confirm'))); }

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
    if (!state.tab) state.tab = state.prefs.tab || 'permco';
    updateFab();
    if (!state.autoOpened && state.shifts) { state.autoOpened = true; openView(); return; }
    render();
    renderModal();
  }

  W.addEventListener('keydown', e => {
    if (e.key === 'Escape' && isOpen()) { if (state.confirm) { if (!state.confirm.running) { state.confirm = null; renderModal(); } } else if (state.detail) { state.detail = null; renderModal(); } else if (state.screen === 'calendar') { state.screen = 'tabs'; render(); } else if (!APP) closeView(); }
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
