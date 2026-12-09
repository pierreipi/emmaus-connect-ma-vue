# Ma vue – contexte pour développer

Vue bénévole personnelle du calendrier Emmaüs Connect. Elle existe en **web app** (usage principal, sur iPhone)
et en **userscript** (Mac, sur le site d'origine). Tout est en français : UI, commentaires, messages de commit.

## Règles non négociables

- **Dépôt public.** Ne jamais committer de `contactKey`, de lien de calendrier, d'e-mail, de mot de passe, de vrai nom
  ou d'export de conversation. Commits uniquement sous l'identité anonyme
  `pierreipi <32924071+pierreipi@users.noreply.github.com>` (à passer avec `git -c user.name=… -c user.email=…`).
- **Le lien perso** est dans le trousseau macOS (service `ma-vue-benevolat`, compte `benevolat`).
  Le lire avec `security find-generic-password -s ma-vue-benevolat -a benevolat -w`, ne jamais l'afficher ni le redemander.
- **Aucune vraie inscription ni désinscription pendant les tests.** L'URL déployée est celle utilisée au quotidien :
  une fausse inscription laisse des traces chez Emmaüs Connect. Écritures = faux site uniquement (`npm run dev:fake`).
  Les tests sur vraies données bloquent `/api/action`.
- Le déploiement Cloudflare reste anonyme (sous-domaine workers.dev aléatoire).

## Fichiers

| Fichier | Rôle |
|---|---|
| `emmaus-connect-ma-vue.user.js` | **Toute l'UI**, un seul fichier (~1 450 lignes). C'est aussi le `app.js` de la web app : `wrangler.toml` le copie en `webapp/public/app.js` au déploiement (copie ignorée par git, ne pas l'éditer). |
| `webapp/public/boot.js` | Garde le lien sur l'appareil (localStorage `ecv-link`), définit `window.ECV_APP` (`contactKey`, `load`, `call`, `openSite`) puis charge `app.js`. |
| `webapp/public/index.html` | Coquille de la web app, formulaire du lien, polices Google Fonts (Barlow, Fira Sans). |
| `webapp/worker.mjs` | Relais Cloudflare. `/api/calendar` : lecture, ne renvoie que les champs listés (`SHIFT`, `JOB`), noms abrégés « Prénom I. ». `/api/action` : seulement `registerForShift` (jamais en animateur·ice) et `cancelRegistrationForShift`. |
| `webapp/dev.mjs` | Serveur local http://localhost:8787 (relais + fichiers, sert le `.user.js` directement : pas de build). |
| `tests/` | Tests Playwright sur le Chrome du Mac, faux site, page factice (voir plus bas). |

Dans le `.user.js`, `APP` (= `window.ECV_APP`) vaut `null` en userscript. Les sections « capture Aura »,
« calendrier d'origine » et « bouton flottant » ne servent qu'au userscript.

## Plan du `.user.js` (sections `// ----`)

1. **constantes, préférences** : `ecv-prefs-v3` → `acts`, `sites`, `showFull`, `ptypes` (null = tous), `seenCohorts`, `viewSite`, `dismissedMsg`.
2. **capture Aura** : interception XHR/fetch (userscript), contexte Aura, cache local de la dernière réponse (ouverture instantanée).
3. **normalisation** : `ingestAll` transforme les shifts Salesforce en objets `{ id, start, end, title, seance, week, volWanted, open, … }`.
   Données : lieux (`SITES`), formats (`FORMATS`), `PARCOURS_TYPES` (catalogue Ressourcerie), `parcoursType(s)`.
4. **dates**, **filtres**.
5. **UI** : `ACTS` (couleurs par activité), `relevant` / `inView` / `viewSite`, le bloc `CSS`, `renderWeek`, `nextPills`, `siteSwitch`, `render`.
6. **parcours** (`cohorts`, sessions nouvelles), **formations**, **panneaux** (`minePage`, `parcoursPage`, `typePage`, réglages…, `renderModal`).
7. **inscription**, **interactions** (`onClick` / `onChange`), **calendrier d'origine**, **bouton flottant**.
8. `window.ECV = { open, close, refresh, jump, state }` : point d'accès utilisé par les tests.

Mécanique UI : un shadow DOM (`#ecv-host`), la délégation d'événements par `data-a="action"` / `data-v="valeur"`
dans `onClick` et `onChange`, des panneaux empilés via `openDetail(d)` / `closeDetail()`, puis `render()` + `renderModal()`.

## Données (API Salesforce Aura, `VolunteerCalendarController`)

- `getCalendarData` (tous les créneaux + `contactInfo`) et `getShiftsForCurrentUser` (mes inscriptions) : lecture.
- `registerForShift` (renvoie `true` = refusé, complet) et `cancelRegistrationForShift` : écriture.
- Pas de champ « type de parcours » : il se déduit de la catégorie puis du titre (`parcoursType`).
- **50h** : `Numero_de_la_seance__c` y est le numéro de **semaine**. Le numéro de séance se recalcule avec la semaine et les jours fixes
  (vérifié sur vraies données : #5 → 16 séances, #6 → 17).
- Des créneaux en double, réservés aux salarié·es, ont `volWanted = 0` : ils sont exclus.

## Standards attendus

L'utilisateur est très visuel et exigeant. Le travail bâclé est refusé (« arrête de pisser ton code »).
- Le calendrier d'abord, jamais d'écran vide à l'ouverture, peu de clics. Pas de barres d'onglets ni de listes façon « CRUD ».
- Les données dans leur section, les styles dans le bloc `CSS` (avec les tokens `--ink`, `--teal`, `--yellow`…, sans style inline ni emoji d'interface),
  les filtres dans les réglages, aucun effet de bord dans l'ingestion, pas de balisage dupliqué.
- Charte Emmaüs Connect : marine #272350, turquoise #00acb0 (texte #00777a), jaune #fecc38, bleu #213a8e, crème #ffefbe.
  Barlow pour le texte, Fira Sans 800 pour les titres.
- Avant de livrer : relire tout son diff (vérifier qu'aucune fonction n'a disparu), `npm run check`, les tests,
  puis des captures sur vraies données (lecture seule).

## Commandes

```sh
npm install                 # une fois : playwright-core (utilise le Chrome installé, aucun navigateur téléchargé)
npm run check               # syntaxe des 3 fichiers JS

npm run dev                 # relais local branché sur le VRAI site → http://localhost:8787
npm run test:real           # (dans un autre terminal) lecture seule, écritures bloquées, captures dans tests/out/real/

npm run dev:fake            # relais local branché sur le FAUX site (tests/mock-site.mjs)
npm run test:fake           # inscription, parcours, Mes créneaux, désinscription ; appels dans tests/out/calls.log

npm run test:mac            # userscript sur une page factice, sans serveur ; capture tests/out/mac.png
pkill -f dev.mjs            # arrêter le serveur local
```

Pour voir l'app sur le faux site dans un navigateur : `npm run dev:fake`, ouvrir http://localhost:8787 et coller
`https://site.emmaus-connect.org/benevolat/s/x?contactKey=FACTICE123`.

## Publier

1. Augmenter `@version` dans l'en-tête du `.user.js`. Mettre à jour le `README.md` si le comportement change.
2. Committer sous l'identité anonyme, avec un message du type `v5.4.0 : …`, puis `git push`.
3. `npm run deploy` : `wrangler deploy`, puis vérifie que le `app.js` en ligne est identique au `.user.js`.
