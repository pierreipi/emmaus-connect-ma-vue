// Lance Chrome (installé sur le Mac) en mode headless via playwright-core, sans télécharger de navigateur.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
export const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const OUT = new URL('./out/', import.meta.url).pathname;
fs.mkdirSync(OUT, { recursive: true });
export const APP_URL = process.env.APP_URL || 'http://localhost:8787/';
export const launch = () => chromium.launch({ executablePath: CHROME, headless: true });
export const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
export const flat = t => t.replace(/\s+/g, ' ').trim();
export const run = fn => fn().catch(e => { console.log('ÉCHEC', e.message.slice(0, 400)); process.exit(1); });
