'use strict';
// v113 — Impression : même copie de la comptabilité sur le téléphone que Statistiques (seuls les clients
// modifiés sont relus) ; Statistiques : une carte inchangée n'est pas reconstruite.
const assert = require('node:assert/strict');
const path = require('node:path');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
const Compta = require(path.join(__dirname, '../../compta.js'));
const paths = Compta.pathsFor('Asufor/' + FA);
const KEY = 'compta:' + paths.factures.replace(/\/factures$/, '');
const LEDGER = ['factures', 'paiements', 'affectations', 'ajustements'].map(k => paths[k]);
const user = { uid: 'u1', nom: 'Président', role: 'président' };
let n = 0;
const newId = () => 'pc' + (++n);
function apply(tree, updates) {
    for (const [p, v] of Object.entries(updates)) {
        const parts = p.split('/'); let node = tree;
        for (const part of parts.slice(0, -1)) node = node[part] ||= {};
        if (v === null) delete node[parts.at(-1)]; else node[parts.at(-1)] = JSON.parse(JSON.stringify(v));
    }
    return tree;
}
const pay = (tree, cid, montant) => {
    const f = tree.Asufor[FA];
    return apply(tree, Compta.buildPaymentOps({ ...Compta.emptyState(), ...f }, { paths, compteurId: cid, montant, mode: 'especes', numero_recu: 'R-' + newId(), releve: f.compteurs[cid], user, now: new Date().toISOString(), newId }).updates);
};
const listText = page => page.evaluate(() => [...document.querySelectorAll('.facture-item')].map(el => el.innerText.replace(/\s+/g, ' ').trim()).sort());
const printReady = page => page.waitForFunction(() => document.querySelector('.facture-item') && document.getElementById('print-loading').hidden && window.ComptaUI.isReady(), null, { timeout: 10000 });

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const tree = migratedSeed();
        const { page, errors, ctx } = await newPage(browser, 'président', tree);
        await page.addInitScript(() => {
            window.__ASUFOR_SYNC = { debounce: 5, minResume: 0, hydrate: 3000, cacheSave: 50 };
            const t = sessionStorage.getItem('__tree'); if (t) window.__DB.tree = JSON.parse(t);
            const d = sessionStorage.getItem('__soldesDelay'); if (d) { window.__DB.listenDelays = JSON.parse(d); sessionStorage.removeItem('__soldesDelay'); }
        });
        // 1re ouverture : grand livre complet, copie enregistrée.
        await page.goto(base + '/impression/impression.html');
        await printReady(page);
        const first = await page.evaluate(() => window.__DB.onValuePaths.slice());
        assert.ok(LEDGER.every(p => first.includes(p)), 'première ouverture : grand livre complet');
        await page.waitForFunction(k => window.AsuforComptaCache.load(k).then(c => { window.__c = c; }) && window.__c && window.__c.savedAt && window.__c.v === 2, KEY, { polling: 100, timeout: 5000 });
        console.log('✓ Impression, 1re ouverture : comptabilité complète, copie enregistrée sur le téléphone');

        // Un versement pour c2 sur un autre téléphone, puis réouverture avec des soldes lents.
        const t2 = pay(JSON.parse(JSON.stringify(await page.evaluate(() => window.__DB.tree))), 'c2', 500);
        await page.evaluate(([t, d]) => { sessionStorage.setItem('__tree', JSON.stringify(t)); sessionStorage.setItem('__soldesDelay', JSON.stringify(d)); }, [t2, { [paths.soldes]: 1200 }]);
        await page.goto(base + '/impression/impression.html');
        await page.waitForTimeout(400);
        assert.equal(await page.locator('#print-loading').isVisible(), true, 'copie non confirmée : pas encore d’impression');
        await page.click('#master-cb', { force: true, trial: true }).catch(() => {});
        assert.equal(await page.locator('#master-cb').isDisabled(), true);
        await printReady(page);
        const second = await page.evaluate(() => ({ listens: window.__DB.onValuePaths.slice(), reads: window.__DB.reads.slice(), queries: (window.__DB.queries || []).slice() }));
        for (const p of LEDGER) {
            assert.equal(second.listens.filter(x => x === p).length, second.queries.filter(q => q.startsWith('on ' + p + '?')).length, 'aucune écoute complète de ' + p);
            assert.equal(second.reads.filter(x => x === p).length, second.queries.filter(q => q.startsWith('get ' + p + '?')).length, 'aucune lecture complète de ' + p);
        }
        const qs = second.queries.join('\n');
        assert.match(qs, new RegExp('get ' + paths.factures + '\\?child:compteur_id&eq:c2'));
        assert.doesNotMatch(qs, /eq:c1|eq:c3/, 'les clients inchangés ne sont pas relus');
        const fromCopy = await listText(page);

        // Même résultat qu'une ouverture sans copie (téléphone neuf).
        const fresh = await newPage(browser, 'président', t2);
        await fresh.page.goto(base + '/impression/impression.html');
        await printReady(fresh.page);
        assert.deepEqual(fromCopy, await listText(fresh.page), 'factures identiques à une lecture complète');
        await fresh.ctx.close();
        console.log('✓ Impression, réouverture : copie du téléphone, seul c2 relu, factures identiques à une lecture complète');

        // Statistiques : après un versement de c1, la carte de c2 (inchangée) n'est pas reconstruite.
        await page.goto(base + '/statistiques/stats.html');
        await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false' && document.getElementById('stats-loading').hidden);
        await page.evaluate(() => {
            const card = document.querySelector('[data-counter-id="c2"]');
            window.__c2 = card; window.__c2Mut = 0;
            new MutationObserver(list => { window.__c2Mut += list.length; }).observe(card, { childList: true, subtree: true, attributes: true, characterData: true });
            window.__c1 = document.querySelector('[data-counter-id="c1"] .citem-amt').textContent;
        });
        await page.locator('[data-counter-id="c1"] [data-action="collect"]').click();
        await page.locator('#cui-montant').fill('500');
        await page.locator('#cui-ok').click();
        await page.locator('#cui-close').waitFor();
        await page.locator('#cui-close').click();
        await page.waitForFunction(() => document.querySelector('[data-counter-id="c1"] .citem-amt').textContent !== window.__c1);
        await page.waitForTimeout(300);
        assert.equal(await page.evaluate(() => document.querySelector('[data-counter-id="c2"]') === window.__c2 && window.__c2Mut), 0, 'carte inchangée reprise telle quelle');
        // Recherche : filtrée après une courte pause de frappe, sans erreur.
        await page.locator('#search-client').pressSequentially('Boubacar', { delay: 30 });
        await page.waitForFunction(() => !document.querySelector('#releves-list > [data-counter-id="c1"]'));
        assert.ok(await page.locator('#releves-list > [data-counter-id="c2"]').isVisible());
        await page.locator('#search-client').fill('');
        await page.waitForFunction(() => !!document.querySelector('#releves-list > [data-counter-id="c1"]'));
        console.log('✓ Statistiques : carte inchangée non reconstruite après un versement ; recherche après une pause de frappe');
        assert.deepEqual(errors.filter(e => e.startsWith('pageerror')), []);
        console.log('✓ aucune erreur JavaScript');
        await ctx.close();
    } finally {
        await browser.close(); server.close();
    }
})().catch(e => { console.error(e); process.exit(1); });
