'use strict';
// v115 — Ouverture de Statistiques : copie enregistrée par partie (seules les parties modifiées sont réécrites),
// reprise d'une copie de l'ancien format, et montants des cartes calculés une seule fois.
const assert = require('node:assert/strict');
const path = require('node:path');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
const Compta = require(path.join(__dirname, '../../compta.js'));
const paths = Compta.pathsFor('Asufor/' + FA);
const KEY = 'compta:' + paths.factures.replace(/\/factures$/, '');
const LEDGER = ['factures', 'paiements', 'affectations', 'ajustements'].map(k => paths[k]);
const ready = page => page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false' && document.getElementById('stats-loading').hidden, null, { timeout: 10000 });
const meta = page => page.evaluate(k => window.AsuforComptaCache.loadMany([k, k + '#factures', k + '#paiements']), KEY);

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const { page, errors, ctx } = await newPage(browser, 'président', migratedSeed());
        await page.addInitScript(() => {
            window.__ASUFOR_SYNC = { debounce: 5, minResume: 0, hydrate: 3000, cacheSave: 50 };
            window.__adn = 0;
            let C0 = null;
            Object.defineProperty(window, 'Compta', { configurable: true, get() { return C0; }, set(c) {
                C0 = c; const g = c.amountDueNow; c.amountDueNow = function () { window.__adn++; return g.apply(this, arguments); };
            } });
        });
        await page.goto(base + '/statistiques/stats.html');
        await ready(page);
        await page.waitForFunction(k => window.AsuforComptaCache.load(k).then(c => { window.__m = c; }) && window.__m && window.__m.v === 2, KEY, { polling: 100, timeout: 5000 });
        const [m1, f1, p1] = await meta(page);
        assert.equal(typeof f1.json, 'string');
        assert.equal(m1.parts.factures, f1.gen);
        assert.equal(m1.parts.paiements, p1.gen);
        console.log('✓ copie enregistrée par partie (factures, paiements… + fiche avec soldes et date)');

        // Réouverture sans changement : montants calculés une fois ; seule la fiche est réécrite.
        await page.goto(base + '/statistiques/stats.html');
        await ready(page);
        await page.waitForFunction(([k, at]) => window.AsuforComptaCache.load(k).then(c => { window.__m2 = c; }) && window.__m2 && window.__m2.savedAt !== at, [KEY, m1.savedAt], { polling: 100, timeout: 5000 });
        const [m2, f2] = await meta(page);
        assert.equal(f2.gen, f1.gen, 'factures inchangées : pas réécrites');
        assert.equal(m2.parts.factures, f1.gen);
        const n = await page.evaluate(() => Object.keys(window.__DB.tree.Asufor.Asufor_a.compteurs).length);
        assert.ok(await page.evaluate(() => window.__adn) <= n, 'montants calculés une seule fois à l’ouverture');
        const net = await page.evaluate(() => ({ listens: window.__DB.onValuePaths.slice(), queries: (window.__DB.queries || []).slice() }));
        for (const p of LEDGER) assert.equal(net.listens.filter(x => x === p).length, net.queries.filter(q => q.startsWith('on ' + p + '?')).length, 'aucune écoute complète de ' + p);
        console.log('✓ réouverture sans changement : montants calculés une seule fois, seule la fiche réécrite');

        // Copie de l'ancien format (avant v115) : reprise sans relecture complète, puis réécrite par partie.
        await page.evaluate(async k => {
            const [mm, ...parts] = await window.AsuforComptaCache.loadMany([k, k + '#factures', k + '#paiements', k + '#affectations', k + '#ajustements']);
            const S = { factures: JSON.parse(parts[0].json), paiements: JSON.parse(parts[1].json), affectations: JSON.parse(parts[2].json), ajustements: JSON.parse(parts[3].json), soldes: JSON.parse(mm.soldes) };
            await Promise.all(['#factures', '#paiements', '#affectations', '#ajustements'].map(s => window.AsuforComptaCache.remove(k + s)));
            await window.AsuforComptaCache.save(k, { v: 1, savedAt: mm.savedAt, migration: mm.migration, S });
        }, KEY);
        await page.goto(base + '/statistiques/stats.html');
        await ready(page);
        const net3 = await page.evaluate(() => ({ listens: window.__DB.onValuePaths.slice(), queries: (window.__DB.queries || []).slice() }));
        for (const p of LEDGER) assert.equal(net3.listens.filter(x => x === p).length, net3.queries.filter(q => q.startsWith('on ' + p + '?')).length, 'ancienne copie reprise : aucune écoute complète de ' + p);
        await page.waitForFunction(k => window.AsuforComptaCache.load(k).then(c => { window.__m3 = c; }) && window.__m3 && window.__m3.v === 2, KEY, { polling: 100, timeout: 5000 });
        const [, f3] = await meta(page);
        assert.equal(typeof f3.json, 'string');
        console.log('✓ copie de l’ancien format reprise, puis réenregistrée par partie');

        // Partie incohérente (date différente de la fiche) : copie ignorée, lecture complète.
        await page.evaluate(async k => { const [f] = await window.AsuforComptaCache.loadMany([k + '#factures']); f.gen = 'autre'; await window.AsuforComptaCache.save(k + '#factures', f); }, KEY);
        await page.goto(base + '/statistiques/stats.html');
        await ready(page);
        const net4 = await page.evaluate(() => window.__DB.onValuePaths.slice());
        assert.ok(LEDGER.every(p => net4.includes(p)), 'copie incohérente : comptabilité relue en entier');
        console.log('✓ copie incohérente ignorée : comptabilité relue en entier');
        assert.deepEqual(errors.filter(e => e.startsWith('pageerror')), []);
        console.log('✓ aucune erreur JavaScript');
        await ctx.close();
    } finally {
        await browser.close(); server.close();
    }
})().catch(e => { console.error(e); process.exit(1); });
