'use strict';
// v116 — Suivi technique : le temps passé dans une fenêtre de confirmation (l'utilisateur lit, puis répond)
// n'est pas compté comme un blocage de l'interface ; un vrai blocage l'est toujours.
const assert = require('node:assert/strict');
const { server, newPage, migratedSeed, chromium } = require('./smoke.test.js');

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const { page, ctx, errors } = await newPage(browser, 'président', migratedSeed());
        page.removeAllListeners('dialog');
        page.on('dialog', d => setTimeout(() => d.accept(), 1600));
        await ctx.addInitScript(() => {
            // v120 : fenêtre d'impression simulée (bloquante 1,6 s, comme sur Android pendant le choix de l'imprimante).
            window.print = function () { const t = performance.now(); while (performance.now() - t < 1600) {} };
            window.__monWrites = [];
            window.__ASUFOR_MONITOR = { flushMs: 200, writer: (path, data) => { window.__monWrites.push({ path, data }); return Promise.resolve(); } };
        });
        await page.goto(base + '/counter/list.html');
        await page.waitForTimeout(1500);
        const blocks = () => page.evaluate(() => window.__monWrites.filter(w => w.data.type === 'lag' || w.data.type === 'freeze').map(w => [w.data.type, Math.round(w.data.dur)]));
        await page.evaluate(() => { window.__monWrites.length = 0; });
        await page.evaluate(() => { setTimeout(() => { window.__r = confirm('Confirmer ?'); window.__r2 = alert('Fait.'); }, 0); });
        await page.waitForTimeout(5000);
        assert.deepEqual(await blocks(), [], 'confirmation et message : aucun blocage compté');
        console.log('✓ fenêtres de confirmation (3,2 s d’attente) : aucun blocage compté');
        await page.evaluate(() => { window.__monWrites.length = 0; setTimeout(() => window.print(), 0); });
        await page.waitForTimeout(3000);
        assert.deepEqual(await blocks(), [], 'fenêtre d’impression : aucun blocage compté');
        console.log('✓ fenêtre d’impression (1,6 s) : aucun blocage compté');
        await page.evaluate(() => { setTimeout(() => { const t = performance.now(); while (performance.now() - t < 700) {} }, 0); });
        await page.waitForTimeout(1500);
        const b = await blocks();
        assert.equal(b.length, 1, JSON.stringify(b));
        assert.equal(b[0][0], 'lag'); assert.ok(b[0][1] >= 650, String(b[0][1]));
        console.log('✓ vrai blocage de 0,7 s toujours compté');

        // v118 : l'action qui précède un blocage est envoyée avec lui (jamais le contenu d'une saisie).
        await page.evaluate(() => {
            window.__monWrites.length = 0;
            const b = document.createElement('button'); b.id = 'slow-btn'; b.dataset.action = 'collect'; b.textContent = 'Encaisser';
            b.onclick = () => { const t = performance.now(); while (performance.now() - t < 600) {} };
            const i = document.createElement('input'); i.id = 'q'; i.placeholder = 'Rechercher'; i.oninput = () => { const t = performance.now(); while (performance.now() - t < 500) {} };
            document.body.append(b, i);
        });
        await page.click('#slow-btn');
        await page.waitForTimeout(1500);
        let w = await page.evaluate(() => window.__monWrites.filter(x => x.data.type === 'lag').map(x => x.data.path));
        assert.deepEqual(w, ['Après : appui « Encaisser » [collect] (juste avant)'], JSON.stringify(w));
        await page.evaluate(() => { window.__monWrites.length = 0; });
        await page.fill('#q', 'Moussa secret');
        await page.waitForTimeout(1500);
        w = await page.evaluate(() => window.__monWrites.filter(x => x.data.type === 'lag').map(x => x.data.path));
        assert.deepEqual(w, ['Après : saisie « Rechercher » (juste avant)'], JSON.stringify(w));
        console.log('✓ blocage accompagné de l’action qui l’a précédé (bouton, champ — sans son contenu)');
        assert.deepEqual(errors.filter(e => e.startsWith('pageerror')), []);
        await ctx.close();
    } finally {
        await browser.close(); server.close();
    }
})().catch(e => { console.error(e); process.exit(1); });
