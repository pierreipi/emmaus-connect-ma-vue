// Mode userscript (Mac) : charge le script dans une copie factice de la page du calendrier, appels Aura simulés.
// Aucun serveur requis, rien ne sort vers le vrai site. Capture : tests/out/mac.png
import fs from 'node:fs';
import { launch, flat, run, OUT } from './browser.mjs';
const html = fs.readFileSync(new URL('./fixtures/site.html', import.meta.url), 'utf8');
const us = fs.readFileSync(new URL('../emmaus-connect-ma-vue.user.js', import.meta.url), 'utf8');
run(async () => {
  const b = await launch();
  const pg = await (await b.newContext({ viewport: { width: 1280, height: 850 } })).newPage();
  const calls = []; let mine = [];
  const d = new Date(Date.now() + 3 * 864e5); d.setHours(14, 0, 0, 0);
  const shift = { Id: 'a0B000000000001', GW_Volunteers__Start_Date_Time__c: d.toISOString(), GW_Volunteers__Duration__c: 1.5, GW_Volunteers__Desired_Number_of_Volunteers__c: 3, GW_Volunteers__Number_of_Volunteers_Still_Needed__c: 2, GW_Volunteers__Volunteer_Job__c: 'J1', GW_Volunteers__Volunteer_Job__r: { Id: 'J1', Name: 'Permanence connectée - Paris Victoires', VolunteerActivityType__c: 'Accompagnement aux usages', VolunteerActivityCategory__c: 'Permanence Connectée', GW_Volunteers__Location_Zip_Postal_Code__c: '75002', GW_Volunteers__Location_Street__c: '8 rue de la Banque' } };
  await pg.route('**/*', r => {
    const q = r.request(), u = q.url();
    if (q.method() === 'POST' && /sfsites\/aura\?/.test(u)) {
      const acts = JSON.parse(new URLSearchParams(q.postData()).get('message')).actions;
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ actions: acts.map(a => {
        const n = a.descriptor.split('$')[1]; calls.push(n);
        if (n === 'getCalendarData') return { id: a.id, state: 'SUCCESS', returnValue: { contactInfo: { isValidSignatureCharte: true }, shiftList: [shift] } };
        if (n === 'getShiftsForCurrentUser') return { id: a.id, state: 'SUCCESS', returnValue: mine };
        if (n === 'registerForShift') { mine = [{ GW_Volunteers__Volunteer_Shift__c: a.params.shiftId }]; return { id: a.id, state: 'SUCCESS', returnValue: false }; }
        return { id: a.id, state: 'ERROR' };
      }) }) });
    }
    if (q.resourceType() === 'document') return r.fulfill({ contentType: 'text/html', body: html });
    return r.abort();
  });
  const errs = []; pg.on('pageerror', e => errs.push(e.message));
  const cdp = await pg.context().newCDPSession(pg); await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: us, worldName: 'userscripts' });
  await pg.goto('https://site.emmaus-connect.org/benevolat/s/?contactKey=FACTICE123'); await pg.waitForSelector('.ev', { timeout: 15000 });
  const $ = s => pg.locator(s);
  await $('.ev:not(.full)').first().click(); await $('.sheet [data-a=register]').click(); await $('[data-a=confirmyes]').click(); await pg.waitForTimeout(2000);
  console.log('résultat :', flat(await $('.confirm').innerText()).slice(0, 80));
  await pg.screenshot({ path: OUT + 'mac.png' });
  console.log('appels :', calls.join(', '), '| erreurs JS :', errs.length ? errs : 'aucune');
  await b.close();
  if (errs.length) process.exit(1);
});
