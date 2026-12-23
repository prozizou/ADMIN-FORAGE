'use strict';
// v119 — Statistiques : cartes suivantes chargées en approchant du bas (observateur, sans mesure à chaque
// mouvement), sans doublon, jusqu'à la fin de la liste ; pas de chargement derrière la fiche Détails ouverte.
const assert = require('node:assert/strict');
const { server, newPage, seed, migratedSeed, FA, chromium } = require('./smoke.test.js');

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const t = seed();
        const C = t.Asufor[FA].compteurs, model = C[Object.keys(C)[0]];
        for (let i = 0; i < 75; i++) C['x' + String(i).padStart(3, '0')] = { ...model, name: 'Client ' + i, numero_compteur: String(5000 + i) };
        const total = Object.keys(C).length;
        const { page, ctx, errors } = await newPage(browser, 'président', migratedSeed(t));
        await page.setViewportSize({ width: 390, height: 800 });
        await page.goto(base + '/statistiques/stats.html');
        await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
        await page.waitForTimeout(800);
        const cards = () => page.$$eval('#releves-list .item', e => [e.length, new Set(e.map(x => x.dataset.counterId)).size]);
        const [n0, u0] = await cards();
        assert.equal(n0, u0); assert.ok(n0 < total, 'premier paquet seulement : ' + n0 + ' / ' + total);
        // Fiche Détails ouverte : défilement de la page derrière → aucune carte ajoutée.
        await page.evaluate(() => document.querySelector('#releves-list [data-action="details"]').click());
        await page.waitForFunction(() => document.body.classList.contains('customer-view-open'));
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(800);
        assert.equal((await cards())[0], n0, 'pas de chargement derrière la fiche');
        await page.evaluate(() => history.back());
        await page.waitForFunction(() => !document.body.classList.contains('customer-view-open'));
        // Défilement jusqu'en bas : toute la liste, sans doublon, puis plus de bouton.
        for (let i = 0; i < 40 && (await cards())[0] < total; i++) { await page.mouse.wheel(0, 1500); await page.waitForTimeout(150); }
        await page.waitForFunction(n => document.querySelectorAll('#releves-list .item').length === n, total, { timeout: 10000 });
        const [n1, u1] = await cards();
        assert.equal(n1, total); assert.equal(u1, total);
        assert.equal(await page.$eval('#btn-load-more', b => getComputedStyle(b).display), 'none');
        console.log('✓ défilement : ' + n0 + ' cartes puis toute la liste (' + total + '), sans doublon ; rien derrière la fiche Détails');
        await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(300);
        assert.equal(await page.$eval('#back-to-top', b => b.style.display), 'none');
        await page.evaluate(() => window.scrollTo(0, 2000)); await page.waitForTimeout(300);
        assert.equal(await page.$eval('#back-to-top', b => b.style.display), 'block');
        console.log('✓ bouton « haut de page » affiché / masqué selon la position');
        assert.deepEqual(errors.filter(e => e.startsWith('pageerror')), []);
        await ctx.close();
    } finally { await browser.close(); server.close(); }
})().catch(e => { console.error(e); process.exit(1); });
