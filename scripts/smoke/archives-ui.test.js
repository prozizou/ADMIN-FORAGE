'use strict';
// v102 — Factures archivées d'un client (Material 3) : résumé = sommes des colonnes affichées,
// statuts, cartes sur mobile / tableau sur grand écran, index et montants jamais coupés.
const assert = require('node:assert/strict');
const C = require('../../compta.js');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
const root = 'Asufor/' + FA;
const num = text => Number(String(text).replace(/[^\d-]/g, ''));

function village() {
    const t = migratedSeed(), f = t.Asufor[FA];
    const rec = o => Object.assign({ name: 'Aminata Diallo', numero_compteur: '1', zone: 'Quartier Nord', facteur: 250, status: 'impaye', statut: false }, o);
    f.backup['2026-04'] = { info: { cycle: '2026-04' }, donnees: { c1: rec({ last_index: '1200', new_index: 1212, status: 'paye', statut: true }) } };  // archive payée
    f.backup['2026-05'] = { info: { cycle: '2026-05' }, donnees: { c1: rec({ last_index: '1212', new_index: 1199 }) } };                            // relevé à vérifier
    Object.assign(f.compteurs.c1, { name: 'Aminata Diallo', zone: 'Quartier Nord' });
    let n = 0;
    const r = C.buildPaymentOps(f, { paths: C.pathsFor(root), user: { uid: 'u1', role: 'président' }, now: new Date().toISOString(), newId: () => 'e' + (++n), compteurId: 'c1', montant: 2000, mode: 'especes', numero_recu: 'R1', paiementId: 'p1' });
    for (const [k, v] of Object.entries(r.updates)) { const p = k.split('/'); let o = t; for (let i = 0; i < p.length - 1; i++) o = o[p[i]] = o[p[i]] || {}; o[p[p.length - 1]] = v; }
    return t;
}

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    let failures = 0;
    const check = (name, fn) => Promise.resolve().then(fn).then(() => console.log('  ✓ ' + name), e => { failures++; console.log('  ✗ ' + name + '\n    ' + (e.stack || e)); });
    try {
        console.log('Factures archivées — Material 3');
        const { page, ctx, errors } = await newPage(browser, 'président', village());
        await page.setViewportSize({ width: 360, height: 800 });
        await page.goto(base + '/compte/releve.html?c=c1&vue=factures');
        await page.waitForSelector('#archives-table');
        const rows = () => page.$$eval('#archives-table tbody tr', trs => trs.map(tr => ({
            month: tr.querySelector('.inv-title').textContent, status: tr.className.match(/inv--(\w+)/)[1],
            amount: tr.querySelector('.inv-amount').textContent, paid: tr.querySelector('.inv-paid').textContent, due: tr.querySelector('.inv-due').textContent
        })));
        await check('statuts : payée, payée en partie, à payer, à vérifier', async () => {
            const r = await rows();
            assert.deepEqual(r.map(x => x.month), ['Juillet 2026', 'Juin 2026', 'Mai 2026', 'Avril 2026']);
            assert.deepEqual(r.map(x => x.status), ['ouverte', 'partielle', 'verifier', 'payee']);
        });
        await check('résumé = sommes des colonnes affichées (relevé à vérifier exclu)', async () => {
            const r = (await rows()).filter(x => x.status !== 'verifier');
            const tiles = await page.$$eval('.inv-summary .tile__value', els => els.map(e => e.textContent));
            const all = await rows();
            assert.equal(num(tiles[0]), r.reduce((s, x) => s + num(x.amount), 0));
            assert.equal(num(tiles[1]), all.reduce((s, x) => s + num(x.paid), 0));
            assert.equal(num(tiles[2]), r.reduce((s, x) => s + num(x.due), 0));
            assert.equal(num(tiles[3]), 4);
            assert.match(await page.locator('.inv-note').innerText(), /1 relevé\(s\) à vérifier/);
        });
        for (const width of [320, 360, 412, 768, 1280]) {
            await check('largeur ' + width + ' : ' + (width < 720 ? 'cartes' : 'tableau') + ', aucun débordement ni coupure', async () => {
                await page.setViewportSize({ width, height: 900 });
                const m = await page.evaluate(() => {
                    const one = el => { const r = document.createRange(); r.selectNodeContents(el); return r.getClientRects().length === 1; };
                    return {
                        overflow: document.documentElement.scrollWidth > innerWidth,
                        display: getComputedStyle(document.querySelector('#archives-table tbody tr')).display,
                        thead: document.querySelector('#archives-table thead').getBoundingClientRect().height > 1,
                        badges: [...document.querySelectorAll('#archives-table tbody tr')].map(tr => [...tr.querySelectorAll('.badge')].filter(b => b.offsetParent).length),
                        unbroken: [...document.querySelectorAll('#archives-table .idx, #archives-table .amount, .tile__value .amount')].every(one),
                        clipped: [...document.querySelectorAll('#archives-table .amount, .tile__value')].some(e => e.scrollWidth > e.clientWidth + 1)
                    };
                });
                assert.equal(m.overflow, false, 'défilement horizontal');
                assert.equal(m.display, width < 720 ? 'grid' : 'table-row');
                assert.equal(m.thead, width >= 720, 'en-têtes de colonnes visibles seulement en tableau');
                assert.ok(m.badges.every(n => n === 1), 'un seul badge de statut visible par facture');
                assert.ok(m.unbroken, 'un index (« 1 212 m³ ») ou un montant coupé sur deux lignes');
                assert.ok(!m.clipped, 'montant tronqué');
            });
        }
        await check('en-tête : avatar aux initiales, puces compteur et zone, retour accessible', async () => {
            assert.equal(await page.locator('#client-avatar').innerText(), 'AD');
            assert.deepEqual(await page.locator('#meta .chip').allInnerTexts(), ['Compteur n°1', 'Quartier Nord']);
            assert.equal(await page.getByRole('link', { name: 'Retour' }).count(), 1);
        });
        assert.deepEqual(errors, []);
        await ctx.close();

        // Montants longs sur petit écran : liste libellé / valeur, rien de tronqué.
        const t = migratedSeed();
        for (const f of Object.values(t.Asufor[FA].factures)) if (f.compteur_id === 'c1') { f.montant_net = f.montant_initial = f.reste_a_payer = 12345678; }
        const big = await newPage(browser, 'président', t);
        await big.page.setViewportSize({ width: 320, height: 900 });
        await big.page.goto(base + '/compte/releve.html?c=c1&vue=factures');
        await big.page.waitForSelector('#archives-table');
        await check('montants de 8 chiffres à 320 px : affichés en entier', async () => {
            assert.ok(await big.page.$('#archives-table.inv-table--long'));
            const ok = await big.page.$$eval('#archives-table .amount', els => els.every(e => e.scrollWidth <= e.clientWidth + 1 && e.getClientRects().length === 1));
            assert.ok(ok);
            assert.ok(await big.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        });
        assert.deepEqual(big.errors, []);
        await big.ctx.close();
    } finally {
        await browser.close();
        server.close();
    }
    if (failures) { console.log(failures + ' échec(s)'); process.exit(1); }
    console.log('OK');
})().catch(e => { console.error(e); process.exit(1); });
