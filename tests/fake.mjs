// Parcours complet sur le FAUX site (inscription, parcours, Mes créneaux, désinscription).
// Prérequis : npm run dev:fake (relais local branché sur tests/mock-site.mjs).
import { launch, phone, flat, run, APP_URL } from './browser.mjs';
run(async () => {
  const b = await launch();
  const pg = await (await b.newContext(phone)).newPage();
  const errs = []; pg.on('pageerror', e => errs.push(e.message)); pg.on('popup', p => p.close());
  await pg.addInitScript(() => localStorage.setItem('ecv-link', 'https://site.emmaus-connect.org/benevolat/s/x?contactKey=FACTICE123'));
  await pg.goto(APP_URL); await pg.waitForSelector('.ev');
  const $ = (s, o) => pg.locator(s, o);
  const freePerm = () => $('.ev:not(.mine):not(.full)', { hasText: 'Perm co' });
  for (let i = 0; i < 6 && !(await freePerm().count()); i++) await $('[data-a=nextweek]').click();
  await freePerm().first().click(); await $('.sheet [data-a=register]').click(); await $('[data-a=confirmyes]').click(); await pg.waitForTimeout(1500);
  console.log('perm co :', flat(await $('.confirm').innerText()).slice(0, 60));
  await $('.confirm [data-a=confirmno]').click(); await $('.sheet [data-a=closedetail]').last().click();
  console.log('bloc devenu inscrit :', (await $('.ev.mine', { hasText: 'Perm co' }).count()) > 0);
  const pcId = await pg.evaluate(() => window.ECV.state.shifts.find(x => x.format.key === 'cours' && x.open && x.start > new Date() && /#57/.test(x.title)).id);
  await pg.evaluate(id => { window.ECV.state.cursor = new Date(window.ECV.state.shifts.find(x => x.id === id).start); }, pcId);
  await $('[data-a=nextweek]').click(); await $('[data-a=prevweek]').click();
  await $(`.ev[data-v="${pcId}"]`).click(); await $('.sheet [data-a=job]').click();
  const bx = $('.sheet input[type=checkbox]'); await bx.nth(0).check(); await bx.nth(1).check();
  await $('[data-a=registerSel]').click(); await $('[data-a=confirmyes]').click(); await pg.waitForTimeout(2500);
  console.log('parcours :', flat(await $('.confirm').innerText()).slice(0, 90));
  await $('.confirm [data-a=minepage]').click(); await pg.waitForTimeout(300);
  console.log('mes créneaux :', (await $('.sheet .card h4').allInnerTexts()).join(' | '));
  await $('.sheet .card [data-a=detail]').first().click(); await $('.sheet [data-a=cancel]').click(); await $('[data-a=confirmyes]').click(); await pg.waitForTimeout(1500);
  console.log('désinscription :', flat(await $('.confirm').innerText()).slice(0, 50));
  await $('.confirm [data-a=confirmno]').click(); await $('.sheet [data-a=closedetail]').last().click();
  console.log('retour à Mes créneaux :', (await $('.sheet h2', { hasText: 'Mes créneaux' }).count()) > 0);
  console.log('erreurs JS :', errs.length ? errs : 'aucune');
  await b.close();
  if (errs.length) process.exit(1);
});
