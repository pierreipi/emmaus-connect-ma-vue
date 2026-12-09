# Emmaüs Connect – Ma vue calendrier

Vue bénévole d'Emmaüs Connect, en web app (iPhone) ou en userscript (Mac) : **ta semaine en grille horaire**,
comme un agenda, avec seulement tes activités et tes lieux (réglés une fois). Pour chaque activité, l'en-tête dit
quand est la prochaine place libre. Si tu suis plusieurs lieux, un sélecteur affiche un centre à la fois.
Un tap sur un créneau : détails et inscription. Les parcours affichent leur avancement (« séance 9 sur 16 »,
y compris pour le 50h dont le planning ne numérote que les semaines).
Le détail d'un parcours dit qui l'anime, séance par séance quand ça change ou qu'il manque quelqu'un.
La page « Parcours » liste les types de parcours (Initiation, Smartphone, Employabilité…) ; chacun ouvre ses
sessions au planning et son programme d'après la Ressourcerie d'Emmaüs Connect. Les sessions nouvellement
programmées sont signalées ; les types suivis se choisissent dans les réglages. Couleurs et polices suivent la
charte d'Emmaüs Connect. La page « Formations » liste les formations
avec leur première date libre. Une page « Mes créneaux » rassemble tes inscriptions, avec l'ajout à ton agenda. L'app s'ouvre instantanément sur
la dernière version connue, puis se met à jour.

## Installation sur iPhone / iPad (Safari)

1. Installer l'app gratuite **Userscripts** (App Store, éditeur : Justin Wasack, open source).
2. Ouvrir l'app une fois et suivre l'assistant (choix du dossier des scripts).
3. Réglages › Safari › Extensions › **Userscripts** : activer, puis
   « Autres sites web » › **Autoriser**. On peut aussi limiter l'autorisation
   à `site.emmaus-connect.org` depuis le bouton « AA » de Safari.
4. Dans Safari, ouvrir
   https://raw.githubusercontent.com/pierreipi/emmaus-connect-ma-vue/main/emmaus-connect-ma-vue.user.js
   puis toucher « AA » › Userscripts › **Installer**.
5. Ouvrir ton lien de calendrier bénévole habituel : la vue s'affiche par-dessus
   au bout de quelques secondes. Le bouton « 📅 Ma vue » en bas à droite la rouvre.

**Mises à jour** : Safari › « AA » › Userscripts › vérifier les mises à jour.
Ce n'est pas automatique pour l'instant dans Userscripts.

## Installation sur ordinateur

- **Chrome / Edge / Firefox** : extension **Violentmonkey**, puis ouvrir l'URL brute du
  fichier `.user.js` et cliquer sur « Installer ». Sur Chrome, activer aussi
  « Autoriser les scripts utilisateur » dans les détails de l'extension
  (chrome://extensions).
- **Safari macOS** : la même app Userscripts.

## Web app, sans extension

`webapp/` affiche la même vue dans une page ordinaire, via un petit relais Cloudflare Workers :
https://ma-vue-benevolat.vue-2e3208.workers.dev

- Sur iPhone : ouvrir l'adresse dans Safari, Partager › Sur l'écran d'accueil, puis coller son lien
  de calendrier dans l'app installée.
- Le lien reste sur l'appareil. La clé traverse le relais à chaque chargement, sans y être enregistrée.
- Essai local : `npm run dev`, puis http://localhost:8787. Déploiement : `npm run deploy`.

## Développer

`CLAUDE.md` décrit l'architecture, les données, les conventions et les tests (`npm install`, puis
`npm run test:fake`, `test:real` en lecture seule, `test:mac`). Les tests utilisent le Chrome installé et un faux site
pour toute inscription.

## Publier une nouvelle version

1. Modifier le script et augmenter `@version` (ex. 3.2.0 → 3.2.1).
2. `git commit` puis `git push`.
3. Sur chaque appareil : « vérifier les mises à jour » dans l'extension.


## Confidentialité

- Le script ne contient aucun identifiant : ton `contactKey` reste dans l'adresse
  de la page.
- Au chargement, il demande lui-même les créneaux et tes inscriptions au site, en lecture seule.
- Inscription et désinscription : seulement après ta confirmation dans l'app, avec les mêmes appels que
  les boutons du site (`registerForShift`, `cancelRegistrationForShift`), jamais en tant
  qu'animateur·ice. Les règles du site sont reprises : charte approuvée, pas de créneaux qui se chevauchent.
- « Ajouter à mon agenda » utilise le service de liens d'agenda du site d'Emmaüs Connect.
- Le userscript n'envoie rien ailleurs que vers le site d'Emmaüs Connect.
- Les autres inscrit·es d'un créneau sont affichés en « Prénom I. ». Dans la web app, le relais abrège
  les noms avant de les envoyer au téléphone.
