'use strict';
// Performances (Suivi technique, 3G) : pages servies par le service worker sans attendre le réseau,
// SDK Firebase en cache, et aucune lecture en double de la comptabilité pendant une écoute lente.
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');

const ROOT = path.resolve(__dirname, '..', '..');
const hits = {};
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
const swServer = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    hits[p] = (hits[p] || 0) + 1;
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('nf'); }
    res.writeHead(200, { 'content-type': mime[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
});
const FAKE_SDK = 'export const initializeApp = () => ({}); export const getApps = () => []; export const getApp = () => ({});' +
    'export const getAuth = () => ({}); export const onAuthStateChanged = () => () => {}; export const signInWithEmailAndPassword = async () => ({});' +
    'export const signOut = async () => {}; export const getDatabase = () => ({}); export const ref = () => ({}); export const get = async () => ({ exists: () => false, val: () => null });';

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    await new Promise(r => swServer.listen(0, '127.0.0.1', r));
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        {   // 1) Service worker : cache d'abord pour l'app shell, SDK en cache, ouverture hors ligne.
            const base = 'http://127.0.0.1:' + swServer.address().port;
            const ctx = await browser.newContext();
            let sdkFetches = 0;
            await ctx.route(/www\.gstatic\.com\/firebasejs\//, route => { sdkFetches++; route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body: FAKE_SDK }); });
            await ctx.route(/^https:\/\/(?!www\.gstatic\.com\/firebasejs)/, route => route.fulfill({ status: 200, body: '' }));
            const page = await ctx.newPage();
            await page.goto(base + '/index.html');
            await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 });
            // pwa.js recharge la page quand le service worker prend la main (controllerchange).
            await page.waitForTimeout(1500);
            await page.waitForLoadState('load');
            const keys = await page.evaluate(() => caches.keys());
            assert.ok(keys.some(k => /^asufor-cache-v\d+$/.test(k)), 'cache de l\'app : ' + keys);
            // Une fois contrôlée, la page ne retélécharge plus ni le HTML ni ses scripts.
            await page.reload(); await page.waitForLoadState('load');
            const before = { html: hits['/index.html'], sync: hits['/sync.js'], sdk: sdkFetches };
            await page.reload(); await page.waitForLoadState('load');
            assert.equal(hits['/index.html'], before.html, 'index.html servi depuis le cache');
            assert.equal(hits['/sync.js'], before.sync, 'sync.js servi depuis le cache');
            assert.equal(sdkFetches, before.sdk, 'SDK Firebase servi depuis le cache');
            assert.ok((await page.evaluate(() => caches.keys())).includes('asufor-firebase-sdk'));
            // Hors ligne : la page s'ouvre quand même (avec paramètres d'URL).
            await ctx.setOffline(true);
            await page.goto(base + '/index.html?source=pwa');
            assert.match(await page.title(), /Sat-eau|Satigué|ASUFOR|Connexion/i);
            await ctx.setOffline(false);
            console.log('  ✓ service worker : pages et SDK depuis le cache, ouverture hors ligne');
            await ctx.close();
        }
        {   // 2) Comptabilité lente (7 s > ancien filet de 6 s) : aucune lecture get() en double.
            const base = 'http://127.0.0.1:' + server.address().port;
            const root = 'Asufor/' + FA;
            const { page, ctx, errors } = await newPage(browser, 'président', migratedSeed());
            await page.addInitScript(root => {
                window.__DB.listenDelays = {};
                ['factures', 'paiements', 'affectations', 'ajustements', 'soldes', 'migration_comptable/v1'].forEach(n => { window.__DB.listenDelays[root + '/' + n] = 7000; });
            }, root);
            await page.goto(base + '/statistiques/stats.html');
            await page.waitForFunction(() => window.ComptaUI && window.ComptaUI.isReady(), null, { timeout: 15000 });
            const dup = await page.evaluate(root => window.__DB.reads.filter(p => /\/(factures|paiements|affectations|ajustements|soldes|migration_comptable\/v1)$/.test(p) && p.startsWith(root)), root);
            assert.deepEqual(dup, [], 'lectures en double : ' + dup.join(', '));
            assert.deepEqual(errors, []);
            console.log('  ✓ comptabilité lente : écoute seule, aucun téléchargement en double');
            await ctx.close();
        }
        {   // 3) v100 : connexion active + écoute plus lente que le filet de secours (1 s < 4 s) → aucune lecture
            //    de secours (l'écoute télécharge encore ; une lecture en parallèle doublait le téléchargement en 3G).
            const base = 'http://127.0.0.1:' + server.address().port;
            const root = 'Asufor/' + FA;
            const { page, ctx, errors } = await newPage(browser, 'président', migratedSeed());
            await page.addInitScript(root => {
                window.__ASUFOR_SYNC = { hydrate: 1000, hydrateConnected: 60000 };
                window.__DB.listenDelays = {};
                ['factures', 'paiements', 'affectations', 'ajustements', 'soldes', 'migration_comptable/v1'].forEach(n => { window.__DB.listenDelays[root + '/' + n] = 4000; });
            }, root);
            await page.goto(base + '/statistiques/stats.html');
            await page.waitForFunction(() => window.ComptaUI && window.ComptaUI.isReady(), null, { timeout: 15000 });
            const dup = await page.evaluate(root => window.__DB.reads.filter(p => /\/(factures|paiements|affectations|ajustements|soldes|migration_comptable\/v1)$/.test(p) && p.startsWith(root)), root);
            assert.deepEqual(dup, [], 'lecture de secours pendant le téléchargement : ' + dup.join(', '));
            assert.deepEqual(errors, []);
            console.log('  ✓ connexion active, écoute lente (> filet) : pas de lecture de secours, aucun double téléchargement');
            await ctx.close();
        }
    } finally { await browser.close(); server.close(); swServer.close(); }
})().catch(e => { console.error('  ✗', e.message || e); process.exit(1); });
