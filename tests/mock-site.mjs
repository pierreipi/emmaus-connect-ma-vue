// Faux site Emmaüs Connect : remplace fetch dans le relais local, aucune requête ne part vers le vrai site.
// Usage : node --import ./tests/mock-site.mjs webapp/dev.mjs   (ou npm run dev:fake)
// Les appels reçus sont journalisés dans tests/out/calls.log (contactKey masqué).
import fs from 'node:fs';
const OUT = new URL('./out/', import.meta.url);
fs.mkdirSync(OUT, { recursive: true });
const LOG = new URL('calls.log', OUT), HTML = fs.readFileSync(new URL('./fixtures/site.html', import.meta.url), 'utf8');
fs.writeFileSync(LOG, '');
const real = globalThis.fetch; let id = 0;
const at = (d, h, m = 0) => { const x = new Date(); x.setDate(x.getDate() + d); x.setHours(h, m, 0, 0); return x.toISOString(); };
const L = { v: ['75002', '8 rue de la Banque', 'Paris', 'Centre Victoires'], l: ['Paris', '115 boulevard Macdonald', '75019', ''], r: ['75016', '10 rue Mozart', 'Paris', 'Club Mozart'], m: ['93100', 'Place Jean Jaurès', 'Montreuil', 'Bibliothèque'] };
const mk = (job, name, type, cat, d, h, m, dur, loc, want, left, ex = {}) => ({ Id: 'a0B' + String(++id).padStart(12, '0'), GW_Volunteers__Volunteer_Job__c: job, GW_Volunteers__Start_Date_Time__c: at(d, h, m), GW_Volunteers__Duration__c: dur, GW_Volunteers__Desired_Number_of_Volunteers__c: want, GW_Volunteers__Number_of_Volunteers_Still_Needed__c: left, Numero_de_la_seance__c: ex.n, Desired_Number_of_Observers__c: ex.af || 0, Number_of_Observers_Still_Needed__c: ex.afl || 0, GW_Volunteers__Description__c: ex.desc, GW_Volunteers__Volunteer_Hours__r: (ex.who || []).map(n => ({ ContactDisplayedName__c: n })), GW_Volunteers__Volunteer_Job__r: { Id: job, Name: name, VolunteerActivityType__c: type, VolunteerActivityCategory__c: cat, GW_Volunteers__Location_Zip_Postal_Code__c: L[loc][0], GW_Volunteers__Location_Street__c: L[loc][1], GW_Volunteers__Location_City__c: L[loc][2], LocationName__c: L[loc][3], GW_Volunteers__Description__c: ex.jdesc } });
const A = 'Accompagnement aux usages', sh = [];
const wd = d => new Date(Date.now() + d * 864e5).getDay();
let pcN = 3, c57 = 0;
for (let d = 0; d < 35; d++) {
  const w = wd(d); if (!w || w === 6) continue;
  sh.push(mk('JPV', 'Permanence connectée - Paris Victoires', A, 'Permanence Connectée', d, 14, 0, 1.5, 'v', 3, d % 4, { who: ['Camille Dupont', 'Nora Benali'].slice(0, 3 - (d % 4)) }));
  if (w === 2 || w === 4) sh.push(mk('JPV', 'Permanence connectée - Paris Victoires', A, 'Permanence Connectée', d, 10, 0, 1.5, 'v', 2, (d + 1) % 3));
  if (w === 3) sh.push(mk('JPL', 'Permanence connectée - La Villette', A, 'Permanence Connectée', d, 14, 0, 2, 'l', 2, 1));
  sh.push(mk('JAV', 'Accueil et comptoir Paris Victoires (pré-requis : formation en binôme)', 'Accueil, Comptoir solidaire & RDV', 'Accueil & vente de recharges', d, 13, 45, 3.5, 'v', 2, d % 2, { desc: 'Se présenter à 13h30 pour ouvrir la caisse.' }));
  if ([1, 3, 5].includes(w) && d < 6) sh.push(mk('JPC56', "Parcours d'initiation PC 2026 #56 Paris Victoires", A, "Parcours d'initiation PC (12h)", d, 14, 0, 2.5, 'v', 2, d % 2 ? 0 : 2, { n: String(++pcN), jdesc: 'Parcours en 6 séances' }));
  if ([1, 3, 5].includes(w) && d >= 14 && c57 < 6) sh.push(mk('JPC57', "Parcours d'initiation PC 2027 #57 Paris Victoires", A, "Parcours d'initiation PC (12h)", d, 14, 0, 2.5, 'v', 2, [0, 1, 1, 2, 2, 2][c57], { n: String(++c57), jdesc: '6 séances du 25/01/2027 au 05/02/2027' }));
  if ([1, 2, 4, 5].includes(w) && d < 21) {
    sh.push(mk('J50', 'Parcours 50h #5 - 2026 (Victoires - Alex)', A, 'Parcours employabilité (50h)', d, 9, 30, 3, 'v', 2, 1, { n: String(3 + Math.floor(d / 7)) }));
    sh.push(mk('J50S', 'Parcours 50h #5 - 2026 (Victoires-Alex)', A, 'Parcours employabilité (50h)', d, 9, 30, 3, 'v', 0, 0, { n: String(9 + d) }));
  }
  if (w === 4 && d < 8) sh.push(mk('JSM', "🚀 2026 - Parcours d'initiation smartphone-tablette - Club Mozart", A, "Parcours d'initiation smartphone / tablette", d, 14, 0, 2, 'r', 2, 1, { n: String(5 + Math.floor(d / 7)), desc: "Ce parcours initiation smartphone-tablette a lieu tous les jeudis à partir du 5 novembre jusqu'au 10 décembre 2026. Une fois inscrit.e, contacte Sam (sam@exemple.org) pour les supports." }));
  if (w === 3) sh.push(mk('JFA', 'Formation en binôme - Accueil - Paris Victoires', 'Formation métier', "L'accueil et le comptoir solidaire", d, 13, 45, 3.5, 'v', 1, 1));
  if (w === 1) sh.push(mk('JFR', 'Formation en binôme RDV inscription/vente - Paris Victoires', 'Formation métier', "Le RDV d'inscription", d, 14, 0, 3, 'v', 1, 1));
  if (d === 9) sh.push(mk('JAT', 'Atelier thématique - bibliothèque Montreuil - Découvrir les services Google', A, 'Atelier thématique', d, 14, 30, 2, 'm', 2, 1, { desc: 'Atelier pour 8 personnes. Contacter la référente pour les supports.' }));
}
const mine = new Set([sh.find(s => s.GW_Volunteers__Volunteer_Job__c === 'JPV' && s.GW_Volunteers__Number_of_Volunteers_Still_Needed__c > 0).Id]);
const log = x => fs.appendFileSync(LOG, JSON.stringify(x) + '\n');
globalThis.fetch = async (u, o = {}) => {
  u = String(u);
  if (!u.includes('emmaus-connect.org')) return real(u, o);
  if (!u.includes('/sfsites/aura')) return new Response(HTML, { headers: { 'Content-Type': 'text/html' } });
  const p = new URLSearchParams(String(o.body)); const acts = JSON.parse(p.get('message')).actions;
  const out = acts.map(a => {
    const name = a.descriptor.split('$')[1]; log({ name, params: { ...a.params, contactKey: a.params.contactKey ? '***' : undefined } });
    if (name === 'getCalendarData') return { id: a.id, state: 'SUCCESS', returnValue: { contactInfo: { calendarMessage: '', isValidSignatureCharte: true }, shiftList: sh.map(s => ({ ...s, GW_Volunteers__Number_of_Volunteers_Still_Needed__c: Math.max(0, s.GW_Volunteers__Number_of_Volunteers_Still_Needed__c - (mine.has(s.Id) && s._me ? 1 : 0)) })) } };
    if (name === 'getShiftsForCurrentUser') return { id: a.id, state: 'SUCCESS', returnValue: [...mine].map(x => ({ GW_Volunteers__Volunteer_Shift__c: x })) };
    if (name === 'registerForShift') { const s = sh.find(x => x.Id === a.params.shiftId); if (s && s.GW_Volunteers__Number_of_Volunteers_Still_Needed__c > 0) { mine.add(s.Id); s.GW_Volunteers__Number_of_Volunteers_Still_Needed__c--; return { id: a.id, state: 'SUCCESS', returnValue: false }; } return { id: a.id, state: 'SUCCESS', returnValue: true }; }
    if (name === 'cancelRegistrationForShift') { const s = sh.find(x => x.Id === a.params.shiftId); if (s && mine.delete(s.Id)) s.GW_Volunteers__Number_of_Volunteers_Still_Needed__c++; return { id: a.id, state: 'SUCCESS', returnValue: null }; }
    return { id: a.id, state: 'ERROR' };
  });
  return new Response(JSON.stringify({ actions: out }));
};
