// ==UserScript==
// @name         Emmaüs Connect – Ma vue calendrier
// @namespace    perso.emmaus-connect
// @version      5.4.0
// @description  Ton calendrier de bénévole Emmaüs Connect en vue semaine : tes activités, tes lieux, tes créneaux, inscription en un geste.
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
  function hash(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return String(h); }

  const state = {
    shifts: null,
    byJob: new Map(),
    mine: new Set(),
    message: '',
    updatedAt: null,
    template: null,
    prefs: loadPrefs(),
    formats: [],            // filtre de formats du calendrier : non mémorisé d'une visite à l'autre
    freshCohorts: null,     // sessions marquées « nouveau » pendant la visite de la page Parcours
    stack: [],
    syncing: false,
    fromCache: false,
    weekChosen: false,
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
  function defaults() { return { loc: '', onlyOpen: true, dismissedMsg: '', acts: ['permco', 'cours', 'atelier'], sites: ['victoires'], showFull: true, ptypes: null, seenCohorts: null, viewSite: 'victoires' }; }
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

  // Dernière réponse gardée sur l'appareil : l'app s'ouvre aussitôt dessus, puis se met à jour en arrière-plan
  const cacheKey = () => 'ecv-cache-' + hash(contactKey() || '');
  function saveCache(body, text) { try { localStorage.setItem(cacheKey(), JSON.stringify({ body, text, at: Date.now() })); } catch (e) { /* plein ou indisponible */ } }
  function loadCache() {
    try {
      const c = JSON.parse(localStorage.getItem(cacheKey()) || 'null');
      if (!c || Date.now() - c.at > 14 * 864e5) return false;
      handleAura(c.body, c.text);
      state.updatedAt = new Date(c.at);
      state.fromCache = true;
      return !!state.shifts;
    } catch (e) { return false; }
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
      const text = await r.text();
      handleAura(bodyStr, text);
      if (state.updatedAt === before) throw new Error('réponse du site sans créneaux (HTTP ' + r.status + ')');
      state.fromCache = false;
      saveCache(bodyStr, text);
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

  // Les parcours de la Ressourcerie d'Emmaüs Connect (programme public des animateur·ices).
  // Le planning n'a pas de champ « type » : on le reconnaît à la catégorie et au titre du créneau.
  // tag : nom court dans les cases du calendrier ; mods : grandes étapes, d'après les fiches de la Ressourcerie.
  const RESSOURCERIE = 'https://ressourcerie.emmaus-connect.org/';
  const PARCOURS_TYPES = [
    {
      k: 'initiation', name: 'Initiation', tag: 'PC', pitch: 'Premiers pas sur l’ordinateur',
      match: /initiation|\bpc\b/, page: 'Parcours-d-initiation-2ff9b8a6396380b79f58ee8a3a50f29e',
      mods: ['Découvrir l’ordinateur, la souris et le clavier', 'Se repérer sur le bureau Windows ou Linux', 'Naviguer et faire une recherche sur Internet', 'Découvrir sa boîte mail', 'Surfer en sécurité'],
    },
    {
      k: 'smartphone', name: 'Smartphone et tablette', tag: 'Smartphone', pitch: 'Prendre en main son smartphone',
      match: /smartphone|tablette/, page: 'Parcours-Smartphone-Tablette-3669b8a639638004aa75cd346f7f4f3a',
      mods: ['Prendre en main son smartphone et ses applis', 'Paramétrer et ranger ses équipements', 'Mails, documents et scan', 'WhatsApp et compte Google', 'Surfer en sécurité'],
    },
    {
      k: 'autonomie', name: 'Vers l’autonomie', tag: 'Autonomie', pitch: 'Du niveau débutant au niveau avancé',
      match: /autonomie/, page: 'Parcours-vers-l-autonomie-2ff9b8a63963802bb404c5742e9110bb',
      mods: ['Débutant : ordinateur, souris, clavier, bureau', 'Intermédiaire : Internet, mails, fichiers, envoi de documents', 'Avancé : traitement de texte, clé USB, formulaires, sécurité'],
    },
    {
      k: 'employabilite', name: 'Employabilité', tag: '50h', pitch: 'Le numérique pour l’emploi, 50 heures',
      match: /employab|\b50 ?h\b/, page: 'Parcours-Employabilit-2ff9b8a639638072a345e9901e6e32e4',
      mods: ['Modules choisis selon le niveau du groupe', 'Recherche d’emploi, y compris avec l’IA', 'Traitement de texte, tableurs, formulaires', 'Démarches en ligne : CAF, impôts, Ameli, Doctolib'],
    },
    {
      k: 'certification', name: 'Vers la certification', tag: 'Certif', pitch: 'Préparer une certification numérique',
      match: /certif|\bpix\b/, page: 'Parcours-vers-la-certification-2ff9b8a63963804480e4ece0c451597f',
      mods: ['Les bases de l’autonomie, du débutant à l’avancé', 'Tableurs', 'Tests de connaissances'],
    },
    {
      k: 'sante', name: 'Santé', tag: 'Santé', pitch: 'Les démarches de santé en ligne',
      match: /sante|ameli|doctolib/, page: 'Parcours-sant-3a09b8a63963807784a5f9396bb0bc6c',
      mods: ['Son compte Ameli', 'Mon Espace Santé et le partage de données', 'Rendez-vous et téléconsultation sur Doctolib'],
    },
  ];
  // « initiation » est le mot le plus vague (« initiation smartphone ») : il est testé en dernier.
  const TYPE_MATCH_ORDER = [...PARCOURS_TYPES.slice(1), PARCOURS_TYPES[0]];
  // la catégorie d'abord (« Parcours Initiation PC ») ; le titre seulement si elle ne dit rien
  function parcoursType(s) {
    if (s.format.key !== 'cours') return null;
    const find = t => TYPE_MATCH_ORDER.find(p => p.match.test(fold(t)));
    return find(s.cat) || find(s.title) || null;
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
    // Dans certains parcours (ex. 50h), le « numéro de séance » est répété sur plusieurs jours : c'est en fait une semaine.
    // Les jours de cours étant fixes (lun., mar., jeu., ven.), on en déduit le vrai numéro de séance :
    // semaine 3, lundi → séance 9. Vérifié sur le 50h #6, dont le créneau salarié porte les numéros de séance réels.
    state.byJob.forEach(list => {
      const nums = list.map(x => x.seance).filter(Boolean);
      if (new Set(nums).size === nums.length) return;
      const weekday = x => (x.start.getDay() + 6) % 7;
      const days = [...new Set(list.map(weekday))].sort();
      list.forEach(x => {
        if (!x.seance) return;
        x.week = +x.seance;
        x.seance = (x.week - 1) * days.length + days.indexOf(weekday(x)) + 1;
      });
    });
    state.updatedAt = new Date();
  }

  // « Séance 9 sur 17 · semaine 3 »
  const seanceText = (s, c) => (s.seance ? `séance ${s.seance}${c && c.nTot ? ` sur ${c.nTot}` : ''}${s.week ? ` · semaine ${s.week}` : ''}` : '');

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
  // Un seul écran : la semaine en grille horaire, comme un agenda. Les réglages (activités, lieux) se font une fois.
  // Un tap sur un bloc ouvre un panneau avec l'action principale. « Mes créneaux » est une page à part.
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const plural = (n, one, many) => `${n} ${n > 1 ? (many || one + 's') : one}`;
  const fWeekdayShort = fmt({ weekday: 'short' });
  const fDayNum = fmt({ day: 'numeric' });
  const fDayMonth = fmt({ day: 'numeric', month: 'short' });
  const hourOf = d => { const p = Object.fromEntries(fParts2.formatToParts(d).map(x => [x.type, x.value])); return +p.hour + +p.minute / 60; };
  const fParts2 = fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  // Activités : une couleur chacune, prise dans la charte d'Emmaüs Connect (livret d'accueil des bénévoles).
  // c : couleur de l'activité ; ink : texte de cette couleur sur fond clair (lisible) ; on : texte sur fond plein.
  const ACTS = [
    { k: 'permco', l: 'Perm co', keys: ['permco'], c: '#213a8e' },
    { k: 'cours', l: 'Parcours', keys: ['cours'], c: '#00acb0', ink: '#00777a' },
    { k: 'atelier', l: 'Ateliers', keys: ['atelier'], c: '#fecc38', ink: '#8a6400', on: '#272350' },
    { k: 'formation', l: 'Formations', keys: ['formation'], c: '#272350' },
    { k: 'accueil', l: 'Accueil & RDV', keys: ['accueil', 'rdv'], c: '#e0663f', ink: '#b2461f' },
    { k: 'recond', l: 'Reconditionnement', keys: ['recond'], c: '#4f8f3a' },
    { k: 'vie', l: 'Immersion & vie bénévole', keys: ['immersion', 'ambassadeur', 'collectif', 'autre'], c: '#8d8bab', ink: '#5f5d80' },
  ];
  const actVars = a => `--c:${a.c};--ci:${a.ink || a.c};--co:${a.on || '#fff'}`;
  const ACT_OF = Object.fromEntries(ACTS.flatMap(a => a.keys.map(k => [k, a])));
  const actOf = s => ACT_OF[s.format.key] || ACTS[ACTS.length - 1];
  const SITE_OPTS = [{ k: 'victoires', l: 'Victoires (Paris 2e)', short: 'Victoires' }, { k: 'villette', l: 'La Villette (Paris 19e)', short: 'La Villette' }, { k: 'other', l: 'Autres lieux et visio', short: 'Autres' }];
  const siteKey = s => (s.loc.group === 'victoires' || s.loc.group === 'villette' ? s.loc.group : 'other');
  const SITE_TAG = { victoires: 'V', villette: 'LV' };
  // Plusieurs lieux suivis : la grille en montre un à la fois (sinon les colonnes se partagent entre centres
  // et deviennent illisibles). Le sélecteur de lieu signale tes inscriptions dans les autres.
  const viewSite = () => (state.prefs.sites.includes(state.prefs.viewSite) ? state.prefs.viewSite : state.prefs.sites[0]);
  const inView = s => state.prefs.sites.length < 2 ? relevantSite(s) || isMine(s) : siteKey(s) === viewSite();
  const relevantSite = s => state.prefs.sites.includes(siteKey(s));

  const isFuture = s => s.end > new Date();
  const isMine = s => state.mine.has(s.id);
  const canTake = s => s.open && s.start > new Date() && !isMine(s);
  // Types de parcours suivis (réglages). null : tous, y compris ceux qui apparaîtront plus tard.
  const followsType = s => { const t = parcoursType(s); return !t || !state.prefs.ptypes || state.prefs.ptypes.includes(t.k); };
  // Ce qui t'intéresse : tes activités, tes lieux, tes types de parcours. Tes inscriptions sont toujours affichées.
  // Les créneaux sans place bénévole (doublons réservés aux salarié·es) ne concernent personne ici.
  const relevant = s => isMine(s) || (s.volWanted > 0 && actOf(s).k !== 'formation' && state.prefs.acts.includes(actOf(s).k) && relevantSite(s) && followsType(s) && (s.open || state.prefs.showFull));

  // Charte Emmaüs Connect : marine #272350 (texte, actions), turquoise #00acb0, jaune #fecc38, crème #ffefbe ;
  // Barlow pour le texte, Fira Sans pour les titres (chargées par la web app, sinon police système).
  const CSS = `
  :host{all:initial;--ink:#272350;--ink2:#56557a;--mute:#7b7a99;--line:#ebeaf2;--soft:#f5f5f9;--teal:#00acb0;--teal-ink:#00777a;--yellow:#fecc38;--cream:#fff3cf;--blue:#213a8e;--red:#d9363e;
    --font:Barlow,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--title:"Fira Sans",Barlow,system-ui,sans-serif}
  *{box-sizing:border-box}
  [hidden]{display:none !important}
  .wrap,.modal,.toast{font:500 15px/1.4 var(--font);color:var(--ink);-webkit-font-smoothing:antialiased}
  .wrap{position:fixed;inset:0;z-index:2147483000;background:#fff;display:flex;flex-direction:column}
  button,select{font:inherit;color:inherit;border:1px solid var(--line);background:#fff;border-radius:10px;padding:8px 12px;cursor:pointer}
  button:disabled{opacity:.35;cursor:default}
  a{color:var(--teal-ink)}
  b{font-weight:700}
  .muted{color:var(--mute)}
  header.top{flex:none;padding:calc(8px + env(safe-area-inset-top)) 12px 8px;border-bottom:1px solid var(--line);background:#fff}
  .bar{display:flex;align-items:center;gap:6px;max-width:980px;margin:0 auto}
  .wk{font:800 22px/1.2 var(--title);white-space:nowrap;letter-spacing:-.01em;overflow:hidden;text-overflow:ellipsis;min-width:0}
  .range{font-weight:600;font-size:15px;min-width:112px;text-align:center;white-space:nowrap}
  .today-btn{flex:none;border:none;background:var(--soft);border-radius:999px;padding:7px 11px;font-size:13.5px}
  .nav{flex:none;border:none;background:var(--soft);width:34px;height:34px;padding:0;border-radius:50%;font-size:20px;line-height:36px;text-align:center}
  .spacer{flex:1}
  .mine-btn{flex:none;border:none;background:var(--ink);color:#fff;border-radius:999px;padding:8px 13px;font-weight:600;font-size:14px;white-space:nowrap}
  .gear{flex:none;border:none;background:var(--soft);width:36px;height:36px;padding:0;border-radius:50%;font-size:17px}
  .segs{display:flex;gap:4px;max-width:980px;margin:8px auto 0;padding:3px;background:var(--soft);border-radius:12px}
  .seg{flex:1;border:none;background:none;border-radius:9px;padding:7px 6px;font-size:14px;font-weight:600;color:var(--ink2);white-space:nowrap}
  .seg.on{background:#fff;color:var(--ink);box-shadow:0 1px 3px rgba(39,35,80,.16)}
  .seg .me{color:var(--teal-ink);font-weight:800;margin-right:4px}
  .seg .cnt{display:inline-block;min-width:18px;font-size:11.5px;font-weight:700;background:var(--teal);color:#fff;border-radius:999px;padding:0 5px;margin-left:3px}
  .summary{max-width:980px;margin:8px auto 2px;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
  .pl-l{font-size:12.5px;color:var(--mute);margin-right:2px}
  .cap{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;font-size:13.5px;padding:4px 4px 4px 9px;border-radius:999px;background:color-mix(in srgb,var(--c,var(--ink)) 12%,#fff);color:var(--ink);white-space:nowrap}
  .cap i{width:8px;height:8px;border-radius:50%;background:var(--c)}
  .cap button{all:unset;cursor:pointer;font-weight:700;background:#fff;border-radius:999px;padding:2px 8px}
  .cap button.alt{font-weight:600;outline:1.5px dashed var(--ci);outline-offset:-1.5px}
  .cap em{font-style:normal;font-size:10.5px;font-weight:700;background:var(--ink);color:#fff;border-radius:4px;padding:0 4px}
  .cap .off{color:var(--mute);padding:2px 6px 2px 0}
  .cap .lbl{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:5px}
  .cap.form{cursor:pointer;background:var(--cream);padding:6px 11px}
  main{flex:1;overflow:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-x:none}
  .grid{max-width:980px;margin:0 auto;display:grid;padding:0 8px 24px 0}
  .dhead{position:sticky;top:0;z-index:2;background:#fff;text-align:center;padding:6px 0;font-size:12.5px;color:var(--mute);border-bottom:1px solid var(--line)}
  .dhead b{display:block;font:700 17px/1.2 var(--title);color:var(--ink)}
  .dhead.today b{background:var(--ink);color:#fff;border-radius:50%;width:30px;height:30px;line-height:30px;margin:0 auto}
  .dhead.past{opacity:.45}
  .hours{position:relative}
  .hours span{position:absolute;right:4px;font-size:11px;color:var(--mute);transform:translateY(-50%)}
  .col{position:relative;border-left:1px solid var(--line)}
  .col.today{background:#fffbef}
  .hl{position:absolute;left:0;right:0;border-top:1px solid var(--soft)}
  .now{position:absolute;left:-1px;right:0;border-top:2px solid var(--red);z-index:1}
  .now::before{content:'';position:absolute;left:-4px;top:-5px;width:8px;height:8px;border-radius:50%;background:var(--red)}
  .ev{all:unset;box-sizing:border-box;position:absolute;cursor:pointer;border-radius:7px;padding:3px 4px;overflow:hidden;font:500 12px/1.2 var(--font);background:color-mix(in srgb,var(--c) 16%,#fff);border-left:3px solid var(--c);color:var(--ink)}
  .ev b{display:block;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ev .p{display:block;font-weight:700;color:var(--ci);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ev .t{display:block;color:var(--ink2);white-space:nowrap;overflow:hidden}
  .ev .pg{display:block;font-weight:700;font-size:11.5px;white-space:nowrap;color:var(--ci)}
  .ev.mine{background:var(--c);color:var(--co);border-left-color:var(--ink)}
  .ev.mine .p,.ev.mine .t,.ev.mine .pg{color:var(--co)}
  .ev.full{background:repeating-linear-gradient(135deg,#fafafc 0 5px,var(--soft) 5px 10px);border-left-color:#cfcede;color:var(--mute)}
  .ev.full .p,.ev.full .pg{color:var(--mute)}
  .ev.away{outline:1.5px dashed var(--ci);outline-offset:-1.5px}
  .ev.past{opacity:.4}
  .ev .tag{position:absolute;top:2px;right:3px;font-size:9.5px;font-weight:700;background:var(--ink);color:#fff;border-radius:3px;padding:0 3px}
  .empty{max-width:520px;margin:28px auto;padding:0 16px;text-align:center;color:var(--ink2)}
  .empty button{margin-top:10px}
  .modal{position:fixed;inset:0;z-index:2147483001;background:rgba(39,35,80,.4);display:flex;justify-content:center;align-items:flex-end}
  .sheet{background:#fff;width:100%;max-width:640px;max-height:88%;overflow:auto;display:flex;flex-direction:column;border-radius:18px 18px 0 0;box-shadow:0 -10px 40px rgba(39,35,80,.2)}
  .sheet.full{height:100%;max-height:100%;border-radius:0}
  .grab{width:38px;height:5px;border-radius:3px;background:#d6d5e3;margin:8px auto 0;flex:none}
  .sheet .body{padding:8px 18px 16px;flex:1}
  .sheet.full .body{padding-top:calc(10px + env(safe-area-inset-top))}
  .back{border:none;background:none;padding:6px 0;color:var(--teal-ink);font-size:16px;font-weight:600}
  .kicker{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;color:var(--ci,var(--ink2));text-transform:uppercase;letter-spacing:.05em;margin-top:6px}
  .kicker i{width:10px;height:10px;border-radius:3px;background:var(--c)}
  .sheet h2{font:800 23px/1.2 var(--title);margin:4px 0 2px;letter-spacing:-.01em}
  .body > h2::after{content:'';display:block;width:44px;height:4px;border-radius:2px;background:#fde49a;margin-top:8px}
  .orig{font-size:13px;color:var(--mute)}
  .kv{display:grid;grid-template-columns:22px 1fr;gap:10px 8px;margin:14px 0;font-size:15px}
  .kv .k{font-size:16px;line-height:1.35;text-align:center}
  .kv small{color:var(--mute)}
  .desc{white-space:pre-wrap;font-size:14.5px;background:var(--soft);border-radius:12px;padding:12px;margin:8px 0}
  .sheet h3{font:700 13px/1.3 var(--font);letter-spacing:.06em;text-transform:uppercase;color:var(--ink2);margin:20px 0 8px}
  .note{background:var(--soft);border-radius:12px;padding:10px 12px;font-size:14px;margin:8px 0}
  .note.warn{background:var(--cream);color:#6b4a00}
  .dates{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
  .dchip{font-size:13.5px;padding:7px 11px;border-radius:9px;text-decoration:none;color:inherit;border:1px solid var(--line);background:#fff;display:inline-block}
  .pl{font-weight:700;color:var(--teal-ink);white-space:nowrap;font-size:14px}
  .pl.full{color:var(--mute)}.pl.mine{color:var(--ink)}
  .dchip .pl{margin-left:6px;font-size:13px}
  .sess{display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:8px;align-items:center;padding:10px 2px;border-bottom:1px solid var(--line)}
  .sess input,.opt input{width:20px;height:20px;margin:0;accent-color:var(--ink)}
  .sess.past{opacity:.45}
  .sess .n,.crow .n,.tcard .n{font-size:13px;color:var(--mute)}
  .more{display:block;width:100%;margin:10px 0;padding:11px;font-weight:600}
  .actions{position:sticky;bottom:0;background:#fff;border-top:1px solid var(--line);padding:10px 18px calc(10px + env(safe-area-inset-bottom));display:flex;gap:8px}
  .actions button{flex:1;padding:13px 10px;font-weight:700;white-space:nowrap;border-radius:12px}
  .primary{background:var(--ink);color:#fff;border-color:var(--ink)}
  .danger{color:var(--red);border-color:#f3c4c7}
  .confirm{background:#fff;width:100%;max-width:520px;border-radius:18px 18px 0 0;padding:18px 18px calc(14px + env(safe-area-inset-bottom));max-height:80%;overflow:auto}
  .confirm h2{margin:0 0 8px;font:800 20px/1.25 var(--title)}
  .confirm ul{padding-left:18px;margin:8px 0 14px}
  .confirm .actions{position:static;border:none;padding:0}
  .opt{display:flex;align-items:center;gap:10px;padding:11px 2px;border-bottom:1px solid var(--line);font-size:15px}
  .opt i{width:12px;height:12px;border-radius:3px}
  .opt.sub{padding-left:30px;font-size:14.5px}
  .card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:10px}
  .card h4{margin:0 0 4px;font:700 17px/1.25 var(--title)}
  .card .line{font-size:14px;color:var(--ink2);margin-top:3px}
  h3.day{font:700 15px/1.3 var(--title);margin:18px 2px 6px}
  .new{font-size:11px;font-weight:700;letter-spacing:.02em;background:var(--yellow);color:var(--ink);border-radius:999px;padding:1px 7px}
  .intro{margin:6px 0 10px;font-size:14.5px}
  .linkbtn{all:unset;cursor:pointer;color:var(--teal-ink);text-decoration:underline}
  .tcard{all:unset;box-sizing:border-box;cursor:pointer;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;width:100%;padding:13px 14px;margin-bottom:8px;border:1px solid var(--line);border-left:4px solid var(--teal);border-radius:12px;font-size:15px}
  .tcard b{font:700 17px/1.3 var(--title)}
  .tcard .sum{font-size:13.5px;font-weight:600;color:var(--teal-ink)}
  .tcard.later{border-left-color:#d6d5e3}
  .tcard.nofree .sum{color:var(--mute)}
  .tcard.later .sum{font-weight:500}
  .chev{font-size:22px;color:var(--mute)}
  .crow{all:unset;box-sizing:border-box;cursor:pointer;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;width:100%;padding:10px 2px;border-bottom:1px solid var(--line);font-size:15px}
  .bar-prog{display:block;height:6px;border-radius:3px;background:var(--soft);margin:8px 0 3px;overflow:hidden}
  .bar-prog i{display:block;height:100%;background:var(--teal);border-radius:3px}
  .mods{margin:6px 0;padding-left:20px;font-size:14.5px;line-height:1.5}
  .ress{font-size:14px}
  .toast{position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom));transform:translateX(-50%);background:var(--ink);color:#fff;padding:10px 14px;border-radius:10px;font-size:14px;z-index:2147483003;max-width:90vw}
  .busy{opacity:.55;pointer-events:none}
  .sync{font-size:12px;color:var(--mute);white-space:nowrap}
  @media (max-width:359px){ .wk{font-size:18px} .mine-btn{padding:7px 10px;font-size:13px} .seg{font-size:13px} }
  @media (min-width:${MOBILE}px){ .sheet{border-radius:18px;margin-bottom:24px} .sheet.full{height:calc(100% - 48px);border-radius:18px} }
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
    // glisser horizontalement sur la grille : semaine suivante / précédente
    let x0 = null, y0 = 0;
    sr.addEventListener('touchstart', e => { if (e.target.closest('main') && !e.target.closest('.modal')) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } }, { passive: true });
    sr.addEventListener('touchend', e => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
      x0 = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy)) moveWeek(dx < 0 ? 1 : -1);
    }, { passive: true });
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

  // ---------------------------------------------------------------- semaine
  function weekStart() { return mondayOf(state.cursor); }
  function moveWeek(n) { state.cursor = addDays(weekStart(), 7 * n); render(); }
  function weekShifts(from) {
    const to = addDays(from, 7);
    return (state.shifts || []).filter(s => s.start >= addDays(from, 0) - 12 * 3600e3 && s.start < to - 12 * 3600e3 && relevant(s) && inView(s));
  }
  // la semaine qui contient la prochaine chose intéressante, pour ne jamais ouvrir sur du vide
  function nextUsefulWeek() {
    const n = (state.shifts || []).find(s => isFuture(s) && relevant(s) && inView(s) && (isMine(s) || canTake(s)));
    return n ? mondayOf(n.start) : null;
  }

  function layoutDay(list) {
    // voies côte à côte pour les créneaux qui se chevauchent
    const items = list.map(s => ({ s, a: hourOf(s.start), b: hourOf(s.start) + s.dur })).sort((x, y) => x.a - y.a || y.b - x.b);
    let cluster = [], clusters = [];
    let end = -1;
    for (const it of items) {
      if (it.a >= end && cluster.length) { clusters.push(cluster); cluster = []; }
      cluster.push(it); end = Math.max(end, it.b);
    }
    if (cluster.length) clusters.push(cluster);
    for (const cl of clusters) {
      const lanes = [];
      for (const it of cl) {
        let i = lanes.findIndex(e => e <= it.a);
        if (i < 0) { i = lanes.length; lanes.push(0); }
        lanes[i] = it.b; it.lane = i;
      }
      cl.forEach(it => { it.lanes = lanes.length; });
    }
    return items;
  }

  // « 4/6 » pour une séance de parcours, « sem. 3 » pour un parcours hebdomadaire
  function evProgress(s) {
    if (s.format.key !== 'cours' || !s.seance) return '';
    const c = state.coh && state.coh.get(s.jobId);
    return c && c.nTot ? `${s.seance}/${c.nTot}` : `séance ${s.seance}`;
  }

  function evLabel(s) {
    if (s.format.key === 'cours') { const t = parcoursType(s), n = cohortNumber(s); return `${t ? t.tag : 'Parcours'}${n ? ' #' + n : ''}`; }
    if (s.format.key === 'permco') return 'Perm co';
    return s.short;
  }

  function renderWeek() {
    const p = state.prefs;
    const from = weekStart();
    const list = weekShifts(from);
    const now = new Date(), todayK = dayKey(now);
    let days = [0, 1, 2, 3, 4].map(i => addDays(from, i));
    [5, 6].forEach(i => { const d = addDays(from, i); if (list.some(s => s.dayKey === dayKey(d))) days.push(d); });
    const hs = list.map(s => hourOf(s.start)), he = list.map(s => hourOf(s.start) + s.dur);
    const h0 = Math.min(9, ...hs.map(Math.floor)), h1 = Math.max(18, ...he.map(Math.ceil));
    const pph = isCompact() ? 46 : 54;
    const H = (h1 - h0) * pph;
    const cols = days.map(d => {
      const k = dayKey(d);
      const items = layoutDay(list.filter(s => s.dayKey === k));
      const ev = items.map(it => {
        const s = it.s, mine = isMine(s), a = actOf(s);
        const top = (it.a - h0) * pph + 1, h = Math.max(20, (it.b - it.a) * pph - 3);
        const w = 100 / it.lanes, narrow = it.lanes > 1 && isCompact();
        const away = siteKey(s) !== viewSite(); // une de tes inscriptions dans un autre lieu
        const cls = ['ev', mine ? 'mine' : '', !mine && !s.open ? 'full' : '', away ? 'away' : '', s.end < now ? 'past' : ''].join(' ');
        const tag = away ? `<span class="tag">${esc(placeTag(s))}</span>` : '';
        const places = mine ? '✓' : s.open ? `${s.volLeft} pl.` : 'complet';
        const inner = narrow
          ? `${evProgress(s) ? `<span class="pg">${esc(evProgress(s).replace('séance ', 'S'))}</span>` : ''}<span class="p">${esc(mine ? '✓' : s.open ? s.volLeft : '–')}</span>${h > 44 ? `<span class="t">${fTime.format(s.start)}</span>` : ''}`
          : `<b>${esc(evLabel(s))}</b>${evProgress(s) ? `<span class="pg">${esc(evProgress(s))}</span>` : ''}${h > 34 ? `<span class="t">${fTime.format(s.start)}</span> ` : ''}<span class="p">${esc(places)}</span>`;
        return `<button class="${cls}" style="${actVars(a)};top:${top}px;height:${h}px;left:calc(${it.lane * w}% + 2px);width:calc(${w}% - 4px)" data-a="detail" data-v="${esc(s.id)}" aria-label="${esc(`${evLabel(s)}, ${cap(fDay.format(s.start))} ${fTime.format(s.start)}, ${s.loc.short}, ${placesText(s, mine)}`)}">${tag}${inner}</button>`;
      }).join('');
      const lines = Array.from({ length: h1 - h0 }, (_, i) => `<div class="hl" style="top:${i * pph}px"></div>`).join('');
      const nowLine = k === todayK && hourOf(now) > h0 && hourOf(now) < h1 ? `<div class="now" style="top:${(hourOf(now) - h0) * pph}px"></div>` : '';
      return `<div class="col ${k === todayK ? 'today' : ''}" style="height:${H}px">${lines}${nowLine}${ev}</div>`;
    }).join('');
    const heads = days.map(d => { const k = dayKey(d); return `<div class="dhead ${k === todayK ? 'today' : ''} ${k < todayK ? 'past' : ''}">${esc(fWeekdayShort.format(d).replace('.', ''))}<b>${fDayNum.format(d)}</b></div>`; }).join('');
    const hours = `<div class="hours" style="height:${H}px">${Array.from({ length: h1 - h0 }, (_, i) => i ? `<span style="top:${i * pph}px">${h0 + i}h</span>` : '').join('')}</div>`;
    let html = `<div class="grid" style="grid-template-columns:34px repeat(${days.length},minmax(0,1fr))"><div class="dhead"></div>${heads}${hours}${cols}</div>`;
    if (!list.length) {
      const nw = nextUsefulWeek();
      html += `<div class="empty">Rien pour toi cette semaine avec tes réglages.${nw && +nw !== +from ? `<br><button class="primary" data-a="goweek" data-v="${nw.getTime()}">Aller à la semaine du ${esc(fDayMonth.format(nw))}</button>` : ''}<br><button data-a="settings">Modifier mes réglages</button></div>`;
    }
    return { html, list, from };
  }

  const shortDate = d => { const k = dayKey(d); return k === dayKey(new Date()) ? 'auj.' : k === dayKey(addDays(new Date(), 1)) ? 'demain' : fDayMonth.format(d); };
  const placeTag = s => SITE_TAG[siteKey(s)] || s.loc.short;
  // Prochaine place libre par activité suivie (un tap y mène). Si c'est plus tôt hors de tes lieux, une 2e pastille le dit.
  function nextPills() {
    const p = state.prefs, all = state.shifts || [];
    const pills = ACTS.filter(a => a.k !== 'formation' && p.acts.includes(a.k)).map(a => {
      const mine = all.find(s => actOf(s) === a && siteKey(s) === viewSite() && followsType(s) && canTake(s));
      const alt = all.find(s => actOf(s) === a && siteKey(s) !== viewSite() && followsType(s) && canTake(s));
      const main = mine ? `<button data-a="gonext" data-v="${esc(mine.id)}">${esc(shortDate(mine.start))}</button>` : '<span class="off">complet</span>';
      const other = alt && (!mine || alt.start < mine.start) ? `<button class="alt" data-a="gonext" data-v="${esc(alt.id)}" title="Plus tôt à ${esc(alt.loc.label)}"><em>${esc(placeTag(alt))}</em> ${esc(shortDate(alt.start))}</button>` : '';
      // « Parcours » mène au catalogue par type, et signale les sessions nouvellement programmées
      const fresh = a.k === 'cours' ? newCohortIds().length : 0;
      const label = a.k === 'cours'
        ? `<button class="lbl" data-a="ppage">${esc(a.l)}${fresh ? ` <span class="new">${esc(plural(fresh, 'nouveau', 'nouveaux'))}</span>` : ''} ›</button>`
        : esc(a.l);
      return `<span class="cap" style="${actVars(a)}"><i></i>${label}${main}${other}</span>`;
    });
    pills.push(`<button class="cap form" data-a="formpage">🎓 Formations ›</button>`);
    return `<span class="pl-l">Prochaine place</span>${pills.join('')}`;
  }

  // Sélecteur de lieu (si plusieurs suivis), avec le nombre de créneaux où tu peux t'inscrire cette semaine
  function siteSwitch(from) {
    const p = state.prefs;
    if (p.sites.length < 2) return '';
    const to = addDays(from, 7);
    const opts = SITE_OPTS.filter(o => p.sites.includes(o.k)).map(o => {
      const week = state.shifts.filter(s => siteKey(s) === o.k && s.start >= from && s.start < to);
      const n = week.filter(s => relevant(s) && canTake(s)).length, mine = week.some(isMine);
      const on = o.k === viewSite();
      const title = `${o.l} : ${plural(n, 'créneau libre', 'créneaux libres')} cette semaine${mine ? ', et tu y es inscrit·e' : ''}`;
      return `<button class="seg ${on ? 'on' : ''}" data-a="viewsite" data-v="${o.k}" aria-pressed="${on}" aria-label="${esc(title)}">${mine ? '<span class="me">✓</span>' : ''}${esc(o.short)}${n ? ` <span class="cnt">${n}</span>` : ''}</button>`;
    });
    return `<div class="segs" role="group" aria-label="Lieu affiché">${opts.join('')}</div>`;
  }

  function render() {
    if (!isOpen()) return;
    const wrap = state.root.querySelector('.wrap');
    if (!state.shifts) {
      wrap.innerHTML = `<header class="top"><div class="bar"><span class="wk">Ma vue bénévolat</span><span class="spacer"></span>${APP ? '' : '<button data-a="close">Site</button>'}</div></header><main><div class="empty">Chargement des créneaux…<br><button data-a="refresh">Réessayer</button></div></main>`;
      return;
    }
    const oldMain = wrap.querySelector('main');
    const keep = oldMain ? oldMain.scrollTop : null;
    state.coh = new Map(cohorts().map(c => [c.jobId, c]));
    if (!state.prefs.seenCohorts) rememberCohorts();
    const w = renderWeek();
    const to = addDays(w.from, 4);
    const nMine = (state.shifts || []).filter(s => isMine(s) && isFuture(s)).length;
    const shownActs = ACTS.filter(a => state.prefs.acts.includes(a.k));
    const thisWeek = +mondayOf(new Date()) === +w.from;
    wrap.innerHTML = `<header class="top">
        <div class="bar">
          <span class="wk">${thisWeek ? 'Cette semaine' : +w.from === +addDays(mondayOf(new Date()), 7) ? 'Semaine prochaine' : `Sem. du ${esc(fDayMonth.format(w.from))}`}</span>
          <span class="spacer"></span>
          <button class="mine-btn" data-a="minepage">Mes créneaux${nMine ? ` · ${nMine}` : ''}</button>
          <button class="gear" data-a="settings" aria-label="Réglages">⚙︎</button>
        </div>
        <div class="bar" style="margin-top:6px">
          <button class="nav" data-a="prevweek" aria-label="Semaine précédente">‹</button>
          <span class="range">${esc(fDayMonth.format(w.from))} – ${esc(fDayMonth.format(to))}</span>
          <button class="nav" data-a="nextweek" aria-label="Semaine suivante">›</button>
          ${thisWeek ? '' : '<button class="today-btn" data-a="thisweek">Aujourd’hui</button>'}
          <span class="spacer"></span>
          ${state.updatedAt && thisWeek ? `<span class="sync">${state.syncing ? 'mise à jour…' : 'à jour à ' + fTime.format(state.updatedAt)}</span>` : ''}
        </div>
        ${siteSwitch(w.from)}
        <div class="summary">${nextPills()}</div>
        ${state.charteOk === false ? '<div class="note warn" style="max-width:980px;margin:6px auto 0">Le site indique que la charte des bénévoles actualisée n’est pas approuvée : il refusera les inscriptions. <button data-a="close">Ouvrir le site</button></div>' : ''}
      </header>
      <main>${w.html}</main>`;
    const m = wrap.querySelector('main');
    if (m) {
      // première ouverture d'une semaine : se placer sur la première activité, sinon garder le défilement
      const wk = +w.from;
      if (state.lastWeek === wk && keep != null) m.scrollTop = keep;
      else { const first = m.querySelector('.ev'); m.scrollTop = first ? Math.max(0, first.offsetTop - 40) : 0; }
      state.lastWeek = wk;
    }
  }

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
  const cohortNumber = s => (/#\s?(\d+)/.exec(s.title) || [])[1] || '';
  const cohortName = s => { const t = parcoursType(s); return t ? t.name : cap(String(s.cat || 'Parcours').replace(/^parcours\s+(d['’]\s*)?/i, '').trim()); };
  const cohortTitle = s => cohortName(s) + (cohortNumber(s) ? ` · #${cohortNumber(s)}` : '');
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
      const weekly = list.some(x => x.week);
      // parcours à la semaine : le planning va jusqu'au bout, la dernière séance donne le total
      const nTot = weekly ? Math.max(...list.map(x => x.seance || 0)) : +((/(\d+)\s*s[ée]ances/i.exec(txt) || [])[1]) || 0;
      const nums = fut.map(x => +x.seance).filter(Boolean);
      const minN = nums.length ? Math.min(...nums) : 0;
      const dd = parseDescDates(txt);
      const started = minN > 1 || list[0].start < new Date();
      const start = minN === 1 && !started ? fut[0].start : (dd[0] || null);
      // la fin vient de la même source que le début : les séances si on les a depuis la première, sinon la description
      const end = start ? fut[fut.length - 1].start : (dd.length > 1 ? dd[dd.length - 1] : fut[fut.length - 1].start);
      const days = [...new Set(fut.map(x => (x.start.getDay() + 6) % 7))].sort().map(i => fWeekdayShort.format(addDays(mondayOf(new Date()), i)));
      const t0 = fut[0];
      let status;
      if (started && minN > 1) status = { cls: 'now', text: `En cours · séance ${minN}${nTot ? ` sur ${nTot}` : ''} à venir` };
      else status = { cls: 'soon', text: `Commence ${fDayShort.format(fut[0].start)}` };
      out.push({
        jobId, list, fut, s0, nTot, minN, weekly, start, end, status,
        title: cohortTitle(s0), ref: cohortNumber(s0) ? `#${cohortNumber(s0)}` : '', place: cohortPlace(s0), type: parcoursType(s0),
        rhythm: `${days.join(', ')} · ${fTime.format(t0.start)}–${fTime.format(t0.end)}`,
        open: fut.filter(canTake).length, mineCount: fut.filter(isMine).length,
      });
    });
    // la numérotation repart chaque année : deux « #56 » coexistent en décembre, l'année les distingue
    const byTitle = new Map();
    out.forEach(c => byTitle.set(c.title, (byTitle.get(c.title) || 0) + 1));
    out.filter(c => c.ref && byTitle.get(c.title) > 1).forEach(c => { const y = ` (${c.fut[0].start.getFullYear()})`; c.title += y; c.ref += y; });
    const rank = c => (c.s0.loc.group === 'victoires' ? 0 : c.s0.loc.group === 'villette' ? 1 : 2);
    return out.sort((a, b) => rank(a) - rank(b) || (a.status.cls === 'now' ? 0 : 1) - (b.status.cls === 'now' ? 0 : 1) || a.fut[0].start - b.fut[0].start);
  }
  // Sessions de parcours apparues depuis ta dernière visite de la page Parcours (types suivis seulement).
  // Au tout premier lancement, tout ce qui existe est considéré comme déjà vu.
  function newCohortIds() {
    const seen = state.prefs.seenCohorts;
    if (!seen) return [];
    return [...state.coh.values()].filter(c => !seen.includes(c.jobId) && followsType(c.s0)).map(c => c.jobId);
  }
  function rememberCohorts() {
    const ids = [...state.coh.keys()];
    state.prefs.seenCohorts = [...new Set([...(state.prefs.seenCohorts || []), ...ids])].slice(-300);
    savePrefs();
  }
  // Animateur·ice : l'inscrit·e sur la place « A/F » de chaque séance (peut changer d'une séance à l'autre).
  // Les 50h n'ont pas de place A/F : leur référent·e salarié·e est dans le titre, « Parcours 50h #5 - 2026 (Victoires - Axelle) ».
  const titleLead = s => { const p = ((/\(([^()]*)\)\s*$/.exec(s.title) || [])[1] || '').split(/\s[-–]\s/); return p.length > 1 ? p[p.length - 1].trim() : ''; };
  function leadsOf(c) {
    const fut = c.fut.filter(x => x.afWanted > 0 || x.animNames.length);
    const names = [...new Set(fut.flatMap(x => x.animNames))];
    const missing = fut.filter(x => !x.animNames.length).length;
    return { names, missing, uniform: names.length <= 1 && !missing, ref: names.length || missing ? '' : titleLead(c.s0) };
  }
  function leadHtml(c) {
    const l = leadsOf(c);
    if (l.names.length) return `Animé par <b>${esc(l.names.join(', '))}</b>${l.missing ? `<br><small>${esc(plural(l.missing, 'séance'))} encore sans animateur·ice</small>` : ''}<br>`;
    if (l.missing) return 'Animateur·ice pas encore trouvé·e<br>';
    return l.ref ? `Référent·e : <b>${esc(l.ref)}</b><br>` : '';
  }
  const periodText = c => c.start
    ? `Du ${fDayShort.format(c.start)} au ${fDayShort.format(c.end)}`
    : `Déjà commencé · jusqu’au ${fDayShort.format(c.end)}`;

  // ---------------------------------------------------------------- formations
  function unlockOf(s) {
    const t = fold(s.cat + ' ' + s.title);
    if (/recondition/.test(t)) return { key: 'recond', label: 'Atelier de reconditionnement' };
    if (/accueil/.test(t)) return { key: 'accueil', label: 'Accueil & comptoir solidaire' };
    if (/rdv|inscription/.test(t)) return { key: 'rdv', label: 'RDV d’inscription et vente' };
    if (/premiers pas/.test(t)) return { key: '', label: 'Bien démarrer comme bénévole' };
    return { key: '', label: 'Pour les bénévoles' };
  }
  function renderMine() {
    const list = state.shifts.filter(s => isMine(s) && isFuture(s));
    let html = '';
    const msg = state.message;
    if (msg && !messageIsOutdated(msg) && state.prefs.dismissedMsg !== hash(msg)) html += `<div class="note">📣 ${esc(msg)} <button data-a="bannerClose" data-v="${hash(msg)}" style="margin-left:6px;padding:2px 8px">OK</button></div>`;
    if (!list.length) return html + '<div class="empty">Aucune inscription à venir.<br><button data-a="closedetail">Voir le calendrier</button></div>';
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

  // ---------------------------------------------------------------- panneaux
  const mapsUrl = s => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.loc.addr)}`;
  // Liens d'agenda générés par le site d'Emmaüs Connect lui-même (même service que son bouton « Ajouter à »)
  function icsUrl(s, f) {
    const q = k => encodeURIComponent(k || '');
    return `https://emmaus-connect.org/ical/event.php?f=${f}&c=${q(s.title)}&s=${q(s.startRaw)}&e=${s.dur}&d=${q(s.descRaw)}&l=${q(s.icsLoc)}`;
  }
  const agendaButtons = s => `<a class="dchip" href="${icsUrl(s, 'ical')}" target="_blank" rel="noopener">＋ Apple / Outlook</a><a class="dchip" href="${icsUrl(s, 'gcal')}" target="_blank" rel="noopener">＋ Google</a>`;
  function dayHeader(d) {
    const k = dayKey(d), today = dayKey(new Date()), tomorrow = dayKey(addDays(new Date(), 1));
    return `<h3 class="day">${esc(k === today ? 'Aujourd’hui' : k === tomorrow ? 'Demain' : cap(fDay.format(d)))}</h3>`;
  }
  const kicker = s => { const a = actOf(s); return `<span class="kicker" style="--c:${a.c}"><i></i>${esc(a.l)}</span>`; };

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
    return `<div class="grab"></div><div class="body">
        ${kicker(s)}
        <h2>${esc(s.format.key === 'permco' ? 'Permanence connectée' : s.short)}</h2>
        <div class="orig">${esc(s.title)}</div>
        <div class="kv">
          <span class="k">🗓</span><span><b>${esc(cap(fLong.format(s.start)))}</b><br>${fTime.format(s.start)}–${fTime.format(s.end)} · arrive vers ${esc(arr.text)}</span>
          <span class="k">📍</span><span><b>${esc(s.loc.label)}</b>${s.loc.addr ? `<br><a href="${mapsUrl(s)}" target="_blank" rel="noopener">${esc(s.loc.addr)}</a>` : ''}${s.loc.link ? `<br><a href="${esc(s.loc.link)}" target="_blank" rel="noopener">Lien visio</a>` : ''}</span>
          <span class="k">👥</span><span>${mine ? '<b>✓ Tu es inscrit·e</b><br>' : ''}${esc(vol)}${s.animNames.length ? `<br>Animé par <b>${esc(s.animNames.join(', '))}</b>` : ''}${s.names.length ? `<br><small>Avec ${esc(s.names.join(', '))}</small>` : ''}</span>
          ${c ? `<span class="k">#</span><span>${esc(c.title)} · ${esc(seanceText(s, c))}</span>` : ''}
        </div>
        ${c ? `<button class="more" data-a="job" data-v="${esc(s.jobId)}">Tout le parcours : contenu et ${plural(c.fut.length, 'séance')} à venir →</button>` : ''}
        ${prereq}
        ${s.desc ? `<h3>Description</h3><div class="desc">${esc(s.desc)}</div>` : ''}
        ${mine ? `<h3>Mon agenda</h3><div class="dates">${agendaButtons(s)}</div>` : ''}
      </div>
      <div class="actions"><button data-a="closedetail">Fermer</button>${action}</div>`;
  }

  function jobSheet(c) {
    const now = new Date();
    const sel = state.sel;
    const perRow = !leadsOf(c).uniform;
    const rowLead = x => (!perRow || (!x.animNames.length && !x.afWanted) ? '' : x.animNames.join(', ') || 'sans animateur·ice');
    const desc = [...new Set([c.s0.shiftDesc, c.s0.jobDesc].filter(Boolean))].join('\n\n');
    const rows = c.list.map(x => {
      const mine = isMine(x), past = x.end < now, can = canTake(x);
      const box = can ? `<input type="checkbox" data-a="sel" data-v="${esc(x.id)}" ${sel.has(x.id) ? 'checked' : ''} aria-label="Choisir ${esc(fDayShort.format(x.start))}">` : `<span>${mine ? '✓' : ''}</span>`;
      return `<label class="sess ${past ? 'past' : ''}">${box}<span><b>${esc(cap(fDayShort.format(x.start)))}</b> ${fTime.format(x.start)}–${fTime.format(x.end)}<br><span class="n">${esc([cap(seanceText(x, c)), rowLead(x)].filter(Boolean).join(' · '))}</span></span>${plHtml(x)}</label>`;
    }).join('');
    const nSel = [...sel].filter(id => c.list.some(x => x.id === id)).length;
    return `<div class="body">
        <button class="back" data-a="closedetail">‹ Retour</button><br>
        ${kicker(c.s0)} <span class="muted" style="font-size:13px">· ${esc(c.status.text)}</span>
        <h2>${esc(c.title)}</h2>
        <div class="kv">
          <span class="k">📍</span><span><b>${esc(c.place)}</b>${c.s0.loc.addr ? `<br><a href="${mapsUrl(c.s0)}" target="_blank" rel="noopener">${esc(c.s0.loc.addr)}</a>` : ''}</span>
          <span class="k">🗓</span><span>${esc(periodText(c))}<br>${esc(c.rhythm)}${progressBar(c)}</span>
          <span class="k">👥</span><span>${leadHtml(c)}Même groupe de personnes à chaque séance.</span>
        </div>
        ${c.type ? `<h3>Au programme</h3>${programme(c.type)}` : ''}
        ${desc ? `<h3>Infos de l’équipe</h3><div class="desc">${esc(desc)}</div>` : ''}
        <h3>Séances</h3>
        ${c.open > 1 ? `<button class="dchip" data-a="selall" data-v="${esc(c.jobId)}" style="margin-bottom:4px">Cocher toutes les séances libres (${c.open})</button>` : ''}
        <div>${rows}</div>
      </div>
      <div class="actions"><button class="primary" data-a="registerSel" ${nSel ? '' : 'disabled'}>${nSel ? `M’inscrire à ${plural(nSel, 'séance')}` : 'Coche les séances qui te conviennent'}</button></div>`;
  }

  // Avancement d'une session : séances passées sur le total
  function progressBar(c) {
    if (!c.nTot || !c.minN) return '';
    const done = Math.min(c.nTot, c.minN - 1);
    return `<span class="bar-prog" role="img" aria-label="${done} séances faites sur ${c.nTot}"><i style="width:${(100 * done / c.nTot).toFixed(1)}%"></i></span><small>${plural(done, 'séance faite', 'séances faites')} sur ${c.nTot}</small>`;
  }
  const programme = t => `<ul class="mods">${t.mods.map(m => `<li>${esc(m)}</li>`).join('')}</ul><a class="ress" href="${RESSOURCERIE + t.page}" target="_blank" rel="noopener">Fiches détaillées dans la Ressourcerie ↗</a>`;

  // Parcours en deux temps : d'abord les types (une ligne chacun, de quoi choisir), puis un type :
  // ses sessions au planning et son programme. Plus besoin de tout faire défiler.
  const sessionsOf = t => [...state.coh.values()].filter(c => c.type === t).sort((a, b) => a.fut[0].start - b.fut[0].start);
  function parcoursPage() {
    const fresh = state.freshCohorts || new Set();
    const card = t => {
      const list = sessionsOf(t), open = list.filter(c => c.open);
      const nNew = list.filter(c => fresh.has(c.jobId)).length;
      const sum = !list.length ? 'Pas encore au planning'
        : open.length ? `${plural(list.length, 'session')} · prochaine place ${shortDate(open[0].fut.find(canTake).start)}`
          : `${plural(list.length, 'session')} · complet`;
      return `<button class="tcard ${list.length ? '' : 'later'} ${open.length ? '' : 'nofree'}" data-a="typepage" data-v="${t.k}">
          <span><b>${esc(t.name)}</b>${nNew ? ` <span class="new">${esc(plural(nNew, 'nouvelle', 'nouvelles'))}</span>` : ''}<br><span class="n">${esc(t.pitch)}</span><br><span class="sum">${esc(sum)}</span></span>
          <span class="chev">›</span>
        </button>`;
    };
    const other = [...state.coh.values()].filter(c => !c.type);
    return `<div class="body"><button class="back" data-a="closedetail">‹ Calendrier</button><h2>Parcours</h2>
      <p class="muted intro">Les parcours de la Ressourcerie et leurs sessions au planning. Choisis ceux que tu suis dans <button class="linkbtn" data-a="settings">les réglages</button>.</p>
      ${PARCOURS_TYPES.map(card).join('')}
      ${other.length ? `<h3>Autres parcours</h3>${other.map(cohortRow).join('')}` : ''}</div>`;
  }
  const cohortRow = c => `<button class="crow" data-a="job" data-v="${esc(c.jobId)}">
      <span>${c.ref ? `<b>${esc(c.ref)}</b> · ` : ''}${esc(c.place)}${(state.freshCohorts || new Set()).has(c.jobId) ? ' <span class="new">nouveau</span>' : ''}<br><span class="n">${esc(periodText(c))} · ${esc(c.rhythm)}</span></span>
      <span class="pl ${c.mineCount ? 'mine' : c.open ? '' : 'full'}">${c.mineCount ? '✓ inscrit·e' : c.open ? esc(plural(c.open, 'séance libre', 'séances libres')) : 'complet'}</span>
    </button>`;
  function typePage(t) {
    const list = sessionsOf(t);
    return `<div class="body"><button class="back" data-a="closedetail">‹ Parcours</button>
      <h2>${esc(t.name)}</h2><div class="orig">${esc(t.pitch)}</div>
      <h3>Sessions au planning</h3>
      ${list.length ? list.map(cohortRow).join('') : '<p class="muted">Aucune session pour l’instant. Elle apparaîtra ici, signalée « nouveau », dès sa publication.</p>'}
      <h3>Au programme</h3>${programme(t)}</div>`;
  }

  function minePage() {
    return `<div class="body"><button class="back" data-a="closedetail">‹ Calendrier</button><h2>Mes créneaux</h2>${renderMine()}</div>`;
  }

  function formationsPage() {
    const groups = [];
    state.byJob.forEach((list, jobId) => {
      const s0 = list[0];
      if (actOf(s0).k !== 'formation') return;
      const fut = list.filter(isFuture);
      if (fut.length) groups.push({ jobId, s0, fut, first: fut.find(canTake), unlock: unlockOf(s0) });
    });
    groups.sort((a, b) => (a.unlock.key ? 0 : 1) - (b.unlock.key ? 0 : 1) || a.unlock.label.localeCompare(b.unlock.label, 'fr') || ((a.first ? a.first.start : 9e15) - (b.first ? b.first.start : 9e15)));
    let html = '<div class="note">Les perm co et les parcours ne demandent pas de formation. Celles-ci ouvrent d’autres missions, ou t’aident à démarrer.</div>';
    let last = '';
    for (const g of groups) {
      if (g.unlock.label !== last) { last = g.unlock.label; html += `<h3>${g.unlock.key ? 'Pour ' : ''}${esc(g.unlock.key ? g.unlock.label.charAt(0).toLowerCase() + g.unlock.label.slice(1) : g.unlock.label)}</h3>`; }
      const others = g.fut.filter(x => canTake(x) && x !== g.first).slice(0, 3);
      html += `<div class="card">
        <h4>${esc(shortTitle(g.s0.title))}</h4>
        <div class="line">📍 ${esc(g.s0.loc.label)}</div>
        <div class="line">${g.first ? `Première place : <button class="dchip" data-a="detail" data-v="${esc(g.first.id)}"><b>${esc(cap(fDayShort.format(g.first.start)))} ${fTime.format(g.first.start)}</b>${plHtml(g.first)}</button>` : '<span class="muted">Complet pour l’instant</span>'}</div>
        ${others.length ? `<div class="dates"><span class="muted" style="font-size:13px;align-self:center">Ensuite :</span>${others.map(x => `<button class="dchip" data-a="detail" data-v="${esc(x.id)}">${esc(fDayShort.format(x.start))}</button>`).join('')}</div>` : ''}
      </div>`;
    }
    if (!groups.length) html += '<div class="empty">Aucune formation à venir.</div>';
    return `<div class="body"><button class="back" data-a="closedetail">‹ Calendrier</button><h2>Formations</h2>${html}</div>`;
  }

  const typeOptions = () => PARCOURS_TYPES.map(t => `<label class="opt sub"><input type="checkbox" data-a="ptype" data-v="${t.k}" ${!state.prefs.ptypes || state.prefs.ptypes.includes(t.k) ? 'checked' : ''}>${esc(t.name)}</label>`).join('');

  function settingsSheet() {
    const p = state.prefs;
    return `<div class="grab"></div><div class="body">
        <h2>Ce que je veux voir</h2>
        <p class="muted" style="margin:2px 0 8px">Réglé une fois, gardé sur cet appareil. Tes inscriptions restent toujours visibles.</p>
        <h3>Activités</h3>
        ${ACTS.filter(a => a.k !== 'formation').map(a => `<label class="opt"><input type="checkbox" data-a="act" data-v="${a.k}" ${p.acts.includes(a.k) ? 'checked' : ''}><i style="background:${a.c}"></i>${esc(a.l)}</label>${a.k === 'cours' && p.acts.includes('cours') ? typeOptions() : ''}`).join('')}
        <h3>Lieux</h3>
        ${SITE_OPTS.map(o => `<label class="opt"><input type="checkbox" data-a="site" data-v="${o.k}" ${p.sites.includes(o.k) ? 'checked' : ''}>${esc(o.l)}</label>`).join('')}
        <h3>Affichage</h3>
        <label class="opt"><input type="checkbox" data-a="showfull" ${p.showFull ? 'checked' : ''}>Montrer aussi les créneaux complets</label>
        <div class="dates" style="margin-top:16px"><button class="dchip" data-a="refresh">↻ Actualiser maintenant</button><button class="dchip" data-a="close">Site d’origine ↗</button></div>
      </div>
      <div class="actions"><button class="primary" data-a="closedetail">OK</button></div>`;
  }

  function confirmSheet(cf) {
    const list = cf.ids.map(id => state.shifts.find(x => x.id === id)).filter(Boolean);
    const li = list.map(s => `<li><b>${esc(cap(fDayShort.format(s.start)))} ${fTime.format(s.start)}–${fTime.format(s.end)}</b> · ${esc(evLabel(s))} · ${esc(s.loc.short)}</li>`).join('');
    if (cf.result) {
      return `<div class="confirm" data-stop="1" role="dialog"><h2>${cf.result.ok === list.length ? (cf.action === 'cancel' ? 'Désinscription faite' : 'C’est noté !') : 'Pas tout à fait'}</h2>
        <ul>${cf.result.lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>
        ${cf.action === 'register' && cf.result.ok ? '<p class="muted">Retrouve-les dans « Mes créneaux », avec l’ajout à ton agenda.</p>' : ''}
        <div class="actions">${cf.action === 'register' && cf.result.ok ? '<button data-a="minepage">Mes créneaux</button>' : ''}<button class="primary" data-a="confirmno">OK</button></div></div>`;
    }
    const verb = cf.action === 'cancel' ? 'Te désinscrire' : 'T’inscrire';
    return `<div class="confirm" data-stop="1" role="dialog" aria-label="Confirmation">
      <h2>${verb} ${list.length > 1 ? `à ${list.length} créneaux` : 'à ce créneau'} ?</h2>
      <ul>${li}</ul>
      ${cf.warn ? `<div class="note warn">${esc(cf.warn)}</div>` : ''}
      <p class="muted" style="font-size:13px">${cf.action === 'cancel' ? 'Ta place sera libérée sur le site d’Emmaüs Connect.' : 'Enregistré sur le site d’Emmaüs Connect, comme avec son propre bouton.'}</p>
      <div class="actions"><button data-a="confirmno">Annuler</button><button class="primary" data-a="confirmyes" ${cf.block ? 'disabled' : ''}>${cf.action === 'cancel' ? 'Me désinscrire' : 'Confirmer'}</button></div></div>`;
  }

  function renderModal() {
    if (!state.root) return;
    const slot = state.root.querySelector('.modal-slot');
    if (!isOpen()) { slot.innerHTML = ''; return; }
    let sheet = '', full = false;
    const d = state.detail;
    if (d && d.kind === 'shift') { const s = (state.shifts || []).find(x => x.id === d.id); if (s) sheet = shiftSheet(s); }
    if (d && d.kind === 'job') { const c = cohorts().find(x => x.jobId === d.id); if (c) { sheet = jobSheet(c); full = true; } }
    if (d && d.kind === 'mine') { sheet = minePage(); full = true; }
    if (d && d.kind === 'settings') sheet = settingsSheet();
    if (d && d.kind === 'formations') { sheet = formationsPage(); full = true; }
    if (d && d.kind === 'parcours') { sheet = parcoursPage(); full = true; }
    if (d && d.kind === 'ptype') { const pt = PARCOURS_TYPES.find(x => x.k === d.id); if (pt) { sheet = typePage(pt); full = true; } }
    const oldSheet = slot.querySelector('.sheet');
    const keep = oldSheet && state.lastDetail === JSON.stringify(d) ? oldSheet.scrollTop : 0;
    state.lastDetail = JSON.stringify(d);
    slot.innerHTML = (sheet ? `<div class="modal" data-a="closedetail"><div class="sheet ${full ? 'full' : ''}" data-stop="1" role="dialog">${sheet}</div></div>` : '')
      + (state.confirm ? `<div class="modal" data-a="confirmno" style="z-index:2147483002">${confirmSheet(state.confirm)}</div>` : '');
    const sh = slot.querySelector('.sheet');
    if (sh) sh.scrollTop = keep;
  }
  // panneaux empilés : fermer revient au précédent (ex. Mes créneaux → détail → retour à Mes créneaux)
  function openDetail(d) { if (state.detail) state.stack.push(state.detail); state.detail = d; renderModal(); }
  function closeDetail() { state.detail = state.stack.pop() || null; renderModal(); }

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
    else if (clash) { warn = `Tu es déjà inscrit·e à un créneau qui chevauche le ${fDayShort.format(clash.start)} à ${fTime.format(clash.start)}. Le site ne l’accepte pas.`; block = true; }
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
    if (el.tagName === 'INPUT') return; // cases à cocher : voir onChange
    const p = state.prefs;
    const a = el.dataset.a, v = el.dataset.v;
    switch (a) {
      case 'close': closeView(); return;
      case 'refresh': refresh(); return;
      case 'prevweek': moveWeek(-1); return;
      case 'nextweek': moveWeek(1); return;
      case 'thisweek': state.cursor = startOfDay(new Date()); render(); return;
      case 'goweek': state.cursor = startOfDay(new Date(+v)); render(); return;
      case 'gonext': { const s = state.shifts.find(x => x.id === v); if (s) { if (p.sites.includes(siteKey(s))) { p.viewSite = siteKey(s); savePrefs(); } state.cursor = mondayOf(s.start); render(); openDetail({ kind: 'shift', id: v }); } return; }
      case 'viewsite': p.viewSite = v; savePrefs(); render(); return;
      case 'minepage': state.confirm = null; state.stack = []; state.detail = { kind: 'mine' }; renderModal(); return;
      case 'formpage': state.stack = []; state.detail = { kind: 'formations' }; renderModal(); return;
      case 'ppage': state.freshCohorts = new Set(newCohortIds()); rememberCohorts(); state.stack = []; state.detail = { kind: 'parcours' }; render(); renderModal(); return;
      case 'settings': if (state.detail && state.detail.kind !== 'settings') openDetail({ kind: 'settings' }); else { state.stack = []; state.detail = { kind: 'settings' }; renderModal(); } return;
      case 'bannerClose': p.dismissedMsg = v; savePrefs(); renderModal(); return;
      case 'detail': openDetail({ kind: 'shift', id: v }); return;
      case 'job': openDetail({ kind: 'job', id: v }); return;
      case 'typepage': openDetail({ kind: 'ptype', id: v }); return;
      case 'closedetail': closeDetail(); return;
      case 'selall': { const c = cohorts().find(x => x.jobId === v); if (c) c.fut.filter(canTake).forEach(x => state.sel.add(x.id)); renderModal(); return; }
      case 'register': askRegister([v]); return;
      case 'registerSel': askRegister([...state.sel]); return;
      case 'cancel': state.confirm = { action: 'cancel', ids: [v] }; renderModal(); return;
      case 'confirmyes': runConfirm(); return;
      case 'confirmno': if (state.confirm && state.confirm.running) return; state.confirm = null; renderModal(); return;
      default: return;
    }
  }

  function onChange(e) {
    const el = e.target, p = state.prefs, v = el.dataset.v;
    const toggle = (arr, k, on) => (on ? [...new Set([...arr, k])] : arr.filter(x => x !== k));
    switch (el.dataset.a) {
      case 'sel': if (el.checked) state.sel.add(v); else state.sel.delete(v); renderModal(); return;
      case 'act': p.acts = toggle(p.acts, v, el.checked); break;
      case 'site': p.sites = toggle(p.sites, v, el.checked); break;
      case 'showfull': p.showFull = el.checked; break;
      // tous cochés : retour à null, pour suivre aussi les types qui apparaîtront plus tard
      case 'ptype': { const on = toggle(p.ptypes || PARCOURS_TYPES.map(t => t.k), v, el.checked); p.ptypes = on.length === PARCOURS_TYPES.length ? null : on; break; }
      default: return;
    }
    savePrefs();
    render();
    renderModal();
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
      fab.style.cssText = 'position:fixed;right:18px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:2147483003;font:600 14px system-ui,sans-serif;background:#272350;color:#fff;border:none;border-radius:999px;padding:11px 16px;box-shadow:0 6px 20px rgba(0,0,0,.25);cursor:pointer';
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
    // ouvrir sur une semaine utile : si la semaine en cours n'a plus rien pour toi, aller à la suivante qui a quelque chose
    if (!state.weekChosen && state.shifts) {
      state.weekChosen = true;
      const now = new Date();
      if (!weekShifts(mondayOf(now)).some(s => isFuture(s) && (isMine(s) || canTake(s)))) { const nw = nextUsefulWeek(); if (nw) state.cursor = nw; }
    }
    updateFab();
    if (!state.autoOpened && state.shifts) { state.autoOpened = true; openView(); return; }
    render();
    renderModal();
  }

  W.addEventListener('keydown', e => {
    if (e.key === 'Escape' && isOpen()) { if (state.confirm) { if (!state.confirm.running) { state.confirm = null; renderModal(); } } else if (state.detail) closeDetail(); else if (!APP) closeView(); }
  });
  let rz;
  W.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { render(); }, 200); });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', updateFab);
  else updateFab();

  // Chargement autonome, si les réponses du site n'ont pas été interceptées.
  async function fallbackLoad() {
    if (!contactKey()) return;
    if (!state.shifts && loadCache()) onData();
    if (!APP) await sleep(1500);
    if (state.shifts && !state.fromCache) return; // déjà chargé par le site lui-même
    state.syncing = true; render();
    await refresh(true);
    state.syncing = false; render();
    if (!state.shifts) toast('Créneaux non chargés. Vérifie ta connexion puis réessaie (⚙︎ › Actualiser).');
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
