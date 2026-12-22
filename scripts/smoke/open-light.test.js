'use strict';
// v118 — Statistiques, réouverture : taille de la comptabilité reprise de la copie locale (exacte, sans tout
// reconvertir en texte) ; relevés gardés dans localStorage seulement s'ils ont changé, hors de l'affichage.
const assert = require('node:assert/strict');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const { page, ctx, errors } = await newPage(browser, 'président', migratedSeed());
        await ctx.addInitScript(() => {
            window.__ASUFOR_SYNC = { debounce: 5, minResume: 0, cacheSave: 50 };
            window.__monWrites = [];
            window.__ASUFOR_MONITOR = { flushMs: 200, writer: (path, data) => { window.__monWrites.push({ path, data }); return Promise.resolve(); } };
            window.__sets = [];
            const set = Storage.prototype.setItem;
            Storage.prototype.setItem = function (k, v) { if (/^asufor_cache_v1:/.test(k)) window.__sets.push([k, performance.now()]); return set.call(this, k, v); };
        });
        const ready = () => page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
        await page.goto(base + '/statistiques/stats.html'); await ready();
        await page.waitForTimeout(2500);
        let sets = await page.evaluate(() => window.__sets.map(s => s[0]));
        assert.ok(sets.some(k => /releves|compteurs/.test(k)), 'relevés gardés sur le téléphone : ' + sets.join(', '));
        // Réouverture : copie locale lue ; relevés inchangés → aucune réécriture.
        await page.goto(base + '/statistiques/stats.html'); await ready();
        await page.waitForFunction(() => window.__monWrites.some(w => /^Taille comptabilité/.test(w.data.msg)), null, { timeout: 10000 });
        await page.waitForTimeout(2500);
        sets = await page.evaluate(() => window.__sets.map(s => s[0]));
        assert.deepEqual(sets.filter(k => /releves|compteurs|agents/.test(k)), [], 'aucune réécriture des relevés inchangés : ' + sets.join(', '));
        const msg = await page.evaluate(() => window.__monWrites.find(w => /^Taille comptabilité/.test(w.data.msg)).data.msg);
        const real = await page.evaluate(fa => { const t = window.__DB.tree.Asufor[fa]; const ko = o => Math.max(1, Math.round(JSON.stringify(o || {}).length / 1024)); return { factures: ko(t.factures), paiements: ko(t.paiements) }; }, FA);
        for (const n of ['factures', 'paiements']) assert.match(msg, new RegExp(n + ' ' + real[n] + ' Ko'), n + ' : ' + msg);
        console.log('✓ réouverture : taille exacte reprise de la copie, relevés inchangés non réécrits (' + msg.slice(0, 70) + '…)');
        assert.deepEqual(errors.filter(e => e.startsWith('pageerror')), []);
        await ctx.close();
    } finally { await browser.close(); server.close(); }
})().catch(e => { console.error(e); process.exit(1); });
