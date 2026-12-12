'use strict';
// v103 — Liste des clients (Material 3) : cartes blanches sur #F5F7FB ; la couleur parle (novices) :
// volet de gauche (mois + montant) rouge = arriérés, jaune = mois en cours, vert = payé, gris = à relever ;
// détail mois / arriérés, alerte orange compacte, hiérarchie des actions.
const assert = require('node:assert/strict');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');

function village() {
    const t = migratedSeed(), F = t.Asufor[FA];
    Object.assign(F.compteurs.c1, { name: 'Abou Dembeyel Ba', zone: 'sinthiou', numero_compteur: '394', last_modified_by: 'président', last_modified_at: '2026-12-04T10:00:00Z' });
    Object.assign(F.compteurs.c2, { name: 'Amadou Tourel 1', zone: 'HLM 2', numero_compteur: '393', note: 'Compteur hors service' });
    return t;
}
const rgb = c => c.replace(/\s/g, '');

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    let failures = 0;
    const check = (name, fn) => Promise.resolve().then(fn).then(() => console.log('  ✓ ' + name), e => { failures++; console.log('  ✗ ' + name + '\n    ' + (e.stack || e)); });
    try {
        console.log('Liste des clients — Material 3');
        const { page, ctx, errors } = await newPage(browser, 'trésorier', village());
        await page.setViewportSize({ width: 412, height: 900 });
        await page.goto(base + '/statistiques/stats.html');
        await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
        const card = key => page.locator('[data-counter-id="' + key + '"]');
        await card('c1').waitFor();

        await check('fond #F5F7FB, cartes blanches de 20 px', async () => {
            const s = await page.evaluate(() => {
                const el = document.querySelector('[data-counter-id="c1"]'), cs = getComputedStyle(el);
                return { body: getComputedStyle(document.body).backgroundColor, bg: cs.backgroundColor, radius: cs.borderTopLeftRadius, cls: el.className };
            });
            assert.equal(rgb(s.body), 'rgb(245,247,251)');
            assert.equal(rgb(s.bg), 'rgb(255,255,255)');
            assert.equal(s.radius, '20px');
            assert.match(s.cls, /bg-impaye/, 'classe de statut conservée');
        });
        const tone = key => card(key).evaluate(el => {
            const pane = el.querySelector('.citem-pane'), chip = el.querySelector('.citem-chip'), dot = el.querySelector('.status-dot .dot');
            return { tone: pane.className.match(/tone-(\w+)/)[1], chip: chip.textContent, chipBg: getComputedStyle(chip).backgroundColor, paneBg: getComputedStyle(pane).backgroundColor,
                dot: getComputedStyle(dot).backgroundColor, status: el.querySelector('.status-dot').textContent.trim(), name: el.querySelector('.citem-name').textContent,
                amt: (el.querySelector('.citem-amt') || {}).textContent || '', label: (el.querySelector('.citem-amt-label') || {}).textContent || '' };
        });
        const month = (() => { const l = new Date().toLocaleDateString('fr-FR', { month: 'long' }); return l[0].toUpperCase() + l.slice(1); })();
        await check('arriérés : volet rouge (mois + montant), point rouge « Impayé · en retard »', async () => {
            const t = await tone('c1');
            assert.equal(t.tone, 'late'); assert.equal(t.chip, month);
            assert.equal(rgb(t.chipBg), 'rgb(220,38,38)'); assert.equal(rgb(t.dot), 'rgb(220,38,38)'); assert.equal(rgb(t.paneBg), 'rgb(254,242,242)');
            assert.equal(t.name, 'Abou Dembeyel Ba'); assert.equal(t.status, 'Impayé · en retard');
            assert.equal(t.amt.replace(/\D/g, ''), '7500'); assert.equal(t.label, 'Reste à payer');
        });
        await check('mois en cours seulement : jaune « Impayé » ; payé : vert ; non relevé : gris', async () => {
            const tree = await page.evaluate(() => window.__DB.tree);
            const ids = await page.$$eval('#releves-list [data-counter-id]', els => els.map(e => e.dataset.counterId));
            const seen = {};
            for (const id of ids) seen[id] = await tone(id);
            const byTone = t => Object.values(seen).filter(x => x.tone === t);
            assert.ok(byTone('open').length && byTone('open').every(x => x.status === 'Impayé' && rgb(x.chipBg) === 'rgb(245,177,0)'), JSON.stringify(seen));
            assert.ok(byTone('todo').every(x => x.status === 'À relever'));
            assert.ok(byTone('paid').every(x => /Payé|payée/.test(x.status) && rgb(x.chipBg) === 'rgb(22,163,74)'));
            assert.ok(tree);
        });
        await check('détail : mois et arriérés séparés, somme = montant dû', async () => {
            const rows = await card('c1').locator('.citem-breakdown .cb-cell').evaluateAll(cells => cells.map(c => [c.querySelector('dt').textContent, Number(c.querySelector('dd').textContent.replace(/\D/g, ''))]));
            assert.deepEqual(rows.map(r => r[0]), ['Mois', 'Arriérés']);
            assert.equal(rows[0][1] + rows[1][1], 7500);
        });
        await check('compteur hors service : encadré orange compact', async () => {
            const a = await card('c2').locator('.citem-note').evaluate(el => ({ text: el.textContent.trim(), cls: el.className, h: el.getBoundingClientRect().height }));
            assert.equal(a.text, 'Compteur hors service');
            assert.match(a.cls, /citem-alert-warn/);
            assert.ok(a.h <= 36, 'encadré compact (' + a.h + ' px)');
        });
        await check('actions : Encaisser plein bleu, Paiements tonal, Détails contour', async () => {
            const st = await card('c1').locator('.client-action-chip').evaluateAll(chips => chips.map(c => ({ a: c.dataset.action, bg: getComputedStyle(c).backgroundColor, border: getComputedStyle(c).borderTopColor })));
            assert.deepEqual(st.slice(0, 3).map(x => x.a), ['collect', 'payments', 'details']);
            assert.equal(rgb(st[0].bg), 'rgb(0,82,254)');
            assert.equal(rgb(st[1].bg), 'rgb(227,235,255)');
            assert.equal(rgb(st[2].bg), 'rgba(0,0,0,0)');
        });
        for (const width of [320, 360, 412, 768, 1440]) {
            await check('largeur ' + width + ' : aucune coupure ni débordement' + (width >= 360 ? ', trois actions visibles' : ''), async () => {
                await page.setViewportSize({ width, height: 900 });
                const m = await card('c1').evaluate(el => {
                    const row = el.querySelector('.citem-actions'), r = row.getBoundingClientRect();
                    const one = n => { const g = document.createRange(); g.selectNodeContents(n); return g.getClientRects().length === 1; };
                    return {
                        overflow: document.documentElement.scrollWidth > innerWidth,
                        visible: [...row.querySelectorAll('.client-action-chip')].slice(0, 3).every(c => { const b = c.getBoundingClientRect(); return b.left >= r.left - 1 && b.right <= r.right + 1; }),
                        unbroken: [...el.querySelectorAll('.citem-amt, .nw')].every(one)
                    };
                });
                assert.equal(m.overflow, false);
                assert.ok(m.unbroken, 'montant ou unité coupé sur deux lignes');
                if (width >= 360) assert.ok(m.visible, 'Encaisser · Paiements · Détails visibles sans balayer');
            });
        }
        assert.deepEqual(errors, []);
        await ctx.close();
    } finally {
        await browser.close();
        server.close();
    }
    if (failures) { console.log(failures + ' échec(s)'); process.exit(1); }
    console.log('OK');
})().catch(e => { console.error(e); process.exit(1); });
