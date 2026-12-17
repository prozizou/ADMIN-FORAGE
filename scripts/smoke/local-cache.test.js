'use strict';
// v106 — Statistiques : comptabilité gardée sur le téléphone, seuls les clients modifiés sont relus.
const assert = require('node:assert/strict');
const path = require('node:path');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
const Compta = require(path.join(__dirname, '../../compta.js'));
const paths = Compta.pathsFor('Asufor/' + FA);
const KEY = 'compta:' + paths.factures.replace(/\/factures$/, '');
const user = { uid: 'u1', nom: 'Président', role: 'président' };
let n = 0;
const newId = () => 'lc' + (++n);
function apply(tree, updates) {
    for (const [p, v] of Object.entries(updates)) {
        const parts = p.split('/'); let node = tree;
        for (const part of parts.slice(0, -1)) node = node[part] ||= {};
        if (v === null) delete node[parts.at(-1)]; else node[parts.at(-1)] = JSON.parse(JSON.stringify(v));
    }
    return tree;
}
const LEDGER = ['factures', 'paiements', 'affectations', 'ajustements'].map(k => paths[k]);
const amount = (page, cid) => page.locator('[data-counter-id="' + cid + '"] .citem-amt').innerText().then(t => Number(t.replace(/\D/g, '')));
const net = page => page.evaluate(() => ({ reads: window.__DB.reads.slice(), listens: window.__DB.onValuePaths.slice(), queries: (window.__DB.queries || []).slice() }));
async function reopen(page, base, tree) {
    await page.evaluate(t => sessionStorage.setItem('__tree', JSON.stringify(t)), tree);
    await page.goto(base + '/statistiques/stats.html');
    await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
}
(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const tree = migratedSeed();
        const { page, errors } = await newPage(browser, 'président', tree);
        await page.addInitScript(() => {
            window.__ASUFOR_SYNC = { debounce: 5, minResume: 0, hydrate: 3000, cacheSave: 50 };
            const t = sessionStorage.getItem('__tree'); if (t) window.__DB.tree = JSON.parse(t);
            if (sessionStorage.getItem('__off')) { window.__DB.connected = false; window.__DB.hangAll = true; }
        });
        // 1re ouverture : lecture complète, puis copie enregistrée sur le téléphone.
        await page.goto(base + '/statistiques/stats.html');
        await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
        let first = await net(page);
        assert.ok(LEDGER.every(p => first.listens.includes(p)), 'première ouverture : grand livre complet');
        await page.waitForFunction(k => window.AsuforComptaCache.load(k).then(c => { window.__c = c; }) && window.__c && window.__c.savedAt && window.__c.v === 2, KEY, { polling: 100, timeout: 5000 });
        const c1 = await amount(page, 'c1'), c2 = await amount(page, 'c2');
        console.log('✓ première ouverture : comptabilité complète, copie enregistrée sur le téléphone');

        // Pendant l'absence : un versement de 1 000 F pour c2 (autre téléphone).
        const t2 = JSON.parse(JSON.stringify(await page.evaluate(() => window.__DB.tree)));
        const f = t2.Asufor[FA];
        apply(t2, Compta.buildPaymentOps({ ...Compta.emptyState(), ...f }, { paths, compteurId: 'c2', montant: 1000, mode: 'especes', numero_recu: 'R-LC1', releve: f.compteurs.c2, user, now: new Date().toISOString(), newId }).updates);
        await page.evaluate(t => sessionStorage.setItem('__tree', JSON.stringify(t)), t2);
        await page.addInitScript(p => { if (sessionStorage.getItem('__slowOnce')) { sessionStorage.removeItem('__slowOnce'); window.__DB.delays[p] = 1500; } }, paths.factures);
        await page.evaluate(() => sessionStorage.setItem('__slowOnce', '1'));
        await page.goto(base + '/statistiques/stats.html');
        await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
        // v110 : copie affichée mais pas encore confirmée par le serveur → montants datés « mise à jour en cours ».
        assert.match(await page.locator('#stats-loading-message').innerText(), /Montants enregistrés sur ce téléphone \(\d\d\/\d\d à \d\d:\d\d\) — mise à jour en cours/);
        assert.ok(await page.locator('#stats-loading.phone-copy').isVisible());
        await page.waitForFunction(() => document.getElementById('stats-loading').hidden, null, { timeout: 8000 });
        await page.waitForFunction(v => Number(document.querySelector('[data-counter-id="c2"] .citem-amt').textContent.replace(/\D/g, '')) === v, c2 - 1000);
        assert.equal(await amount(page, 'c1'), c1);
        const second = await net(page);
        for (const p of LEDGER) assert.equal(second.listens.filter(x => x === p).length, second.queries.filter(q => q.startsWith('on ' + p + '?')).length, 'aucune écoute complète de ' + p);
        assert.ok(second.listens.includes(paths.soldes), 'les soldes signalent les clients modifiés');
        const qs = second.queries.join('\n');
        assert.match(qs, new RegExp('get ' + paths.factures + '\\?child:compteur_id&eq:c2'));
        assert.match(qs, new RegExp('get ' + paths.paiements + '\\?child:compteur_id&eq:c2'));
        assert.doesNotMatch(qs, /eq:c1|eq:c3/, 'les clients inchangés ne sont pas relus');
        assert.match(qs, new RegExp('on ' + paths.factures + '\\?child:updated_at&from:'));
        for (const p of LEDGER) assert.equal(second.reads.filter(r => r === p).length, second.queries.filter(q => q.startsWith('get ' + p + '?')).length, 'aucune lecture complète de ' + p);
        console.log('✓ réouverture : montants de la copie, seul le client modifié (c2) est relu');

        // Encaissement depuis la copie locale : état frais relu, écriture acceptée, carte à jour.
        await page.locator('[data-counter-id="c1"] [data-action="collect"]').click();
        await page.locator('#cui-montant').fill('500');
        await page.locator('#cui-ok').click();
        await page.locator('#cui-close').waitFor();
        await page.locator('#cui-close').click();
        await page.waitForFunction(v => Number(document.querySelector('[data-counter-id="c1"] .citem-amt').textContent.replace(/\D/g, '')) === v, c1 - 500);
        const after = await page.evaluate(() => window.__DB.tree);
        const S = { ...Compta.emptyState(), ...after.Asufor[FA] };
        assert.equal(Math.round(after.Asufor[FA].soldes.c1.solde), Math.round(Compta.computeAccount(S, 'c1').solde), 'solde enregistré = calcul complet');
        assert.ok(Object.values(after.Asufor[FA].paiements).some(p => p.compteur_id === 'c1' && p.montant === 500));
        console.log('✓ encaissement depuis la copie locale : écriture acceptée, carte mise à jour');

        // Hors connexion : les cartes s'affichent avec les montants de la copie du téléphone, datés.
        await page.waitForTimeout(150);
        const cOff = await amount(page, 'c1');
        await page.evaluate(() => sessionStorage.setItem('__off', '1'));
        await page.goto(base + '/statistiques/stats.html');
        await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false', null, { timeout: 8000 });
        assert.equal(await page.locator('#releves-list [data-counter-id]').count(), 3);
        assert.equal(await amount(page, 'c1'), cOff);
        assert.match(await page.locator('#stats-loading-message').innerText(), /Hors connexion — montants enregistrés sur ce téléphone \(\d\d\/\d\d à \d\d:\d\d\)/);
        assert.ok(await page.locator('#stats-loading').isVisible());
        assert.ok(await page.locator('.btn-export').evaluateAll(b => b.every(x => x.disabled)), 'exports réservés aux montants vérifiés');
        assert.equal(await page.locator('#tab-impaye').isDisabled(), false, 'filtres utilisables hors connexion');
        await page.locator('#tab-impaye').click();
        await page.locator('[data-counter-id="c1"] [data-action="collect"]').click();
        assert.match(await page.textContent('#toast'), /Hors connexion : reconnectez-vous/);
        assert.equal(await page.locator('#cui-montant').count(), 0);
        assert.equal(await page.evaluate(() => window.__DB.writes.length), 0);
        await page.evaluate(() => sessionStorage.removeItem('__off'));
        console.log('✓ hors connexion : cartes et montants de la copie du téléphone, datés ; encaissement et exports bloqués');

        // Écart (solde enregistré ≠ calcul) : relecture complète, comme avant.
        const t3 = JSON.parse(JSON.stringify(after));
        const s1 = t3.Asufor[FA].soldes.c1; s1.rev = Number(s1.rev) + 1; s1.solde = Number(s1.solde) + 7;
        await page.waitForTimeout(150);
        await reopen(page, base, t3);
        await page.waitForFunction(p => window.__DB.reads.filter(r => r === p).length > (window.__DB.queries || []).filter(q => q.startsWith('get ' + p + '?')).length, paths.paiements);
        console.log('✓ écart détecté sur un client relu : relecture complète de la comptabilité');

        // Résolution d'un problème (facture modifiée sans changer le solde) : captée par « factures récentes ».
        const t4 = JSON.parse(JSON.stringify(await page.evaluate(() => window.__DB.tree)));
        const fid = Object.keys(t4.Asufor[FA].factures).find(k => t4.Asufor[FA].factures[k].compteur_id === 'c2');
        await page.waitForTimeout(150);
        await page.evaluate(t => sessionStorage.setItem('__tree', JSON.stringify(t)), t4);
        await page.goto(base + '/statistiques/stats.html');
        await page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
        await page.evaluate(([p, now]) => import('https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js').then(m => m.update(m.ref(m.getDatabase(), p), { marque_test: 'v106', updated_at: now })), [paths.factures + '/' + fid, new Date().toISOString()]);
        await page.waitForFunction(id => (window.ComptaUI.getState().factures[id] || {}).marque_test === 'v106', fid);
        console.log('✓ facture modifiée sans changement de solde : reçue par l\'écoute des factures récentes');
        assert.deepEqual(errors, []);
        console.log('✓ aucune erreur JavaScript');
    } finally {
        await browser.close(); server.close();
    }
})().catch(e => { console.error(e); process.exit(1); });
