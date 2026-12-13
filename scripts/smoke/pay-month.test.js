'use strict';
// v112 — Encaisser : avec des arriérés, choix du mois à payer (ou tous les mois).
const assert = require('node:assert/strict');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const tree = migratedSeed();
        tree.Asufor[FA].compteurs.c9 = { ...tree.Asufor[FA].compteurs.c1, name: 'Nouveau client', numero_compteur: '9', last_index: '0', new_index: 4 };
        const { page, errors } = await newPage(browser, 'trésorier', tree);
        await page.setViewportSize({ width: 390, height: 800 });
        await page.goto(base + '/statistiques/stats.html');
        await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
        const card = k => page.locator('[data-counter-id="' + k + '"]');

        await card('c1').locator('[data-action="collect"]').click();
        const opts = await page.locator('#cui-cible option').allInnerTexts();
        const norm = t => t.replace(/[\s\u00a0\u202f]+/g, ' ');
        assert.deepEqual(opts.map(norm), ['Tous les mois — 7 500 F', 'Juin 2026 — reste 5 000 F', 'Juillet 2026 — reste 1 000 F', 'Mois en cours (relevé) — 1 500 F'], JSON.stringify(opts));
        console.log('✓ arriérés : « Mois à payer » propose tous les mois, chaque mois impayé et le mois en cours');
        await page.selectOption('#cui-cible', '2026-07_c1');
        assert.equal(await page.inputValue('#cui-montant'), '1000', 'le reste du mois choisi est proposé');
        assert.match(await page.locator('#cui-prev').innerText(), /Reste de ce mois/);
        await page.fill('#cui-montant', '1200');
        assert.match(await page.locator('#cui-err').innerText(), /dépasse/);
        await page.fill('#cui-montant', '1000');
        await page.click('#cui-ok');
        await page.locator('#cui-close').waitFor();
        await page.click('#cui-close');
        const F = (await page.evaluate(() => JSON.parse(JSON.stringify(window.__DB.tree)))).Asufor[FA];
        const p = Object.values(F.paiements).find(x => x.compteur_id === 'c1' && x.montant === 1000);
        assert.equal(p.cible, '2026-07_c1');
        assert.deepEqual(Object.keys(F.affectations[p.paiement_id]), ['2026-07_c1']);
        assert.equal(F.factures['2026-07_c1'].reste_a_payer, 0);
        assert.equal(F.factures['2026-06_c1'].reste_a_payer, 5000, 'juin reste dû');
        await page.waitForFunction(() => document.querySelector('[data-counter-id="c1"] .citem-amt').textContent.replace(/\D/g, '') === '6500');
        console.log('✓ juillet choisi : 1 000 F affectés à juillet seulement, juin reste dû, carte à jour');

        await card('c9').locator('[data-action="collect"]').click();
        assert.equal(await page.locator('#cui-cible').count(), 0, 'sans arriérés : pas de choix du mois');
        await page.click('#cui-cancel');
        console.log('✓ sans arriérés : fenêtre inchangée (pas de sélecteur)');
        assert.deepEqual(errors, []);
        console.log('✓ aucune erreur JavaScript');
    } finally { await browser.close(); server.close(); }
})().catch(e => { console.error(e); process.exit(1); });
