// VRAIES données, en LECTURE SEULE : toute requête /api/action (inscription, désinscription) est bloquée.
// Prérequis : npm run dev (relais local branché sur le vrai site). Lien lu dans le trousseau macOS, jamais affiché.
// Captures d'écran dans tests/out/real/.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { launch, phone, flat, run, APP_URL, OUT } from './browser.mjs';
const LINK = execFileSync('security', ['find-generic-password', '-s', 'ma-vue-benevolat', '-a', 'benevolat', '-w'], { encoding: 'utf8' }).trim();
const DIR = OUT + 'real/'; fs.mkdirSync(DIR, { recursive: true });
run(async () => {
  const b = await launch();
  const pg = await (await b.newContext(phone)).newPage();
  let blocked = 0; await pg.route('**/api/action', r => { blocked++; return r.abort(); });
  const errs = []; pg.on('pageerror', e => errs.push(e.message));
  await pg.addInitScript(l => {
    localStorage.setItem('ecv-link', l);
    if (!sessionStorage.getItem('init')) { sessionStorage.setItem('init', 1); localStorage.setItem('ecv-prefs-v3', JSON.stringify({ acts: ['permco', 'cours', 'atelier'], sites: ['victoires', 'villette'], showFull: true })); }
  }, LINK);
  await pg.goto(APP_URL); await pg.waitForSelector('.ev', { timeout: 90000 });
  const $ = (s, o) => pg.locator(s, o);
  const shot = async n => { await pg.waitForTimeout(400); await pg.screenshot({ path: `${DIR}${n}.png` }); };
  const evs = async () => [...new Set(await $('.ev').evaluateAll(e => e.map(x => x.innerText.replace(/\n/g, ' '))))].slice(0, 12).join(' | ');
  console.log('lieux :', flat(await $('.segs').innerText()));
  console.log('grille 1er centre :', await evs()); await shot('1-centre-1');
  const segs = $('.seg'); if (await segs.count() > 1) { await segs.nth(1).click(); console.log('grille 2e centre :', await evs()); await shot('2-centre-2'); await segs.nth(0).click(); }
  console.log('en-têtes :', flat(await $('.summary').innerText()));
  await $('[data-a=ppage]').click(); await shot('3-parcours');
  console.log('types :', (await $('.tcard').allInnerTexts()).map(flat).join('\n   '));
  await $('.tcard').first().click(); await shot('4-type');
  console.log('écritures bloquées :', blocked, '| erreurs JS :', errs.length ? errs : 'aucune');
  await b.close();
  if (errs.length) process.exit(1);
});
