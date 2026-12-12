'use strict';
// v104 — Le trésorier peut annuler un encaissement : le président en est avisé (accueil + statistiques)
// et peut maintenir l'annulation ou rétablir le paiement. Le président peut transférer un compteur
// d'un agent à un autre.
const assert = require('node:assert/strict');
const path = require('path');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
const C = require(path.join(__dirname, '..', '..', 'compta.js'));

function applyUpdates(tree, updates) {
    Object.keys(updates).forEach(k => {
        const parts = k.split('/'); let n = tree;
        for (let i = 0; i < parts.length - 1; i++) { if (n[parts[i]] == null || typeof n[parts[i]] !== 'object') n[parts[i]] = {}; n = n[parts[i]]; }
        const last = parts[parts.length - 1];
        if (updates[k] === null) delete n[last]; else n[last] = JSON.parse(JSON.stringify(updates[k]));
    });
    return tree;
}
function village() {
    const t = migratedSeed(), F = t.Asufor[FA];
    F.agents.ag2 = { agent: 'Agent Deux', zone: 'Sud', agent_tel: '772223344' };
    Object.assign(F.compteurs.c1, { agent_id: 'ag1', agent_name: 'Agent Un', agent_tel: '771234567' });
    Object.assign(F.compteurs.c2, { agent_id: 'ag1', agent_name: 'Agent Un', agent_tel: '771234567' });
    // Transféré avec la v104 (quartier resté celui de l'ancien agent).
    Object.assign(F.compteurs.c3, { agent_id: 'ag2', agent_name: 'Agent Deux', zone: 'Nord', agent_transfert: { de: 'ag1', vers: 'ag2', le: '2026-12-11T10:00:00Z' } });
    const r = C.buildPaymentOps(C.normState(F), {
        paths: C.pathsFor('Asufor/' + FA), compteurId: 'c1', montant: 2000, mode: 'especes', numero_recu: 'R-77', client: 'Aminata',
        paiementId: 'pay1', user: { uid: 'tres', nom: 'Trésorier', role: 'trésorier' }, now: new Date(Date.now() - 7200e3).toISOString(), newId: (() => { let n = 0; return () => 'ev' + (++n); })()
    });
    return applyUpdates(t, r.updates);
}
const node = (tree, p) => p.split('/').reduce((n, k) => n && n[k], tree);

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    let failures = 0;
    const check = (name, fn) => Promise.resolve().then(fn).then(() => console.log('  ✓ ' + name), e => { failures++; console.log('  ✗ ' + name + '\n    ' + (e.stack || e)); });
    const ready = page => page.waitForFunction(() => document.getElementById('stats-summary')?.getAttribute('aria-busy') === 'false');
    let tree = village();
    try {
        console.log('Annulation par le trésorier, avis au président, transfert de compteur (Installation Compteur)');
        {
            const { page, errors } = await newPage(browser, 'trésorier', tree);
            await page.setViewportSize({ width: 412, height: 900 });
            await page.goto(base + '/statistiques/stats.html');
            await ready(page);
            const card = page.locator('[data-counter-id="c1"]');
            await card.waitFor();
            await check('trésorier : « Annuler un paiement » sur la carte, pas de « Transférer »', async () => {
                await card.locator('[data-action="cancel"]').waitFor();
                assert.equal(await card.locator('[data-action="transfer"]').count(), 0);
            });
            await check('trésorier : annulation motivée, le président est avisé dans la même écriture', async () => {
                await card.locator('[data-action="cancel"]').click();
                await page.locator('.cui-box .cui-banner', { hasText: 'Le président sera avisé' }).waitFor();
                await page.fill('#cui-motif', 'Encaissé deux fois');
                await page.click('#cui-yes');
                await page.locator('.cui-box h3', { hasText: 'Paiement annulé' }).waitFor();
                tree = await page.evaluate(() => JSON.parse(JSON.stringify(window.__DB.tree)));
                const F = tree.Asufor[FA];
                assert.equal(F.paiements.pay1.statut, 'annule');
                assert.equal(F.annulations_paiement.pay1.statut, 'a_verifier');
                assert.equal(F.annulations_paiement.pay1.motif, 'Encaissé deux fois');
                assert.equal(F.annulations_paiement.pay1.montant, 2000);
            });
            await check('aucune erreur JavaScript (trésorier)', () => assert.deepEqual(errors, []));
            await page.context().close();
        }
        {
            const { page, errors } = await newPage(browser, 'président', tree);
            await page.setViewportSize({ width: 412, height: 900 });
            await page.goto(base + '/home/accueil.html');
            await check('accueil du président : avis « 1 paiement annulé par le trésorier »', async () => {
                const alert = page.locator('#cancel-review-home');
                await alert.waitFor({ state: 'visible' });
                assert.match(await alert.textContent(), /1 paiement annulé par le trésorier.*2[\s ]?000 F/);
                assert.match(await alert.getAttribute('href'), /stats\.html\?verifier=1$/);
            });
            await page.goto(base + '/statistiques/stats.html');
            await ready(page);
            await check('statistiques : bandeau « à vérifier », le président rétablit le paiement', async () => {
                await page.locator('#cancel-review .cancel-review-banner').waitFor();
                await page.click('#cancel-review [data-review]');
                const review = page.locator('.cui-review[data-pid="pay1"]');
                await review.waitFor();
                assert.match(await review.textContent(), /Aminata[\s\S]*Encaissé deux fois/);
                await review.locator('[data-decision="restaure"]').click();
                await page.locator('.cui-box .cui-sub', { hasText: 'Aucune annulation en attente' }).waitFor();
                const t = await page.evaluate(() => JSON.parse(JSON.stringify(window.__DB.tree)));
                const F = t.Asufor[FA];
                assert.equal(F.paiements.pay1.statut, 'annule');
                assert.equal(F.paiements.pay1_r.statut, 'valide');
                assert.equal(F.paiements.pay1_r.montant, 2000);
                assert.equal(F.paiements.pay1_r.encaisse_par, 'tres');
                assert.equal(F.annulations_paiement.pay1.statut, 'restaure');
                await page.locator('.cui-box [data-close]').click();
                await page.waitForFunction(() => document.getElementById('cancel-review').style.display === 'none');
            });
            await check('statistiques (v105) : ni « Transférer » ni « Paiements » sur les cartes du président', async () => {
                assert.equal(await page.locator('#releves-list [data-action="transfer"], #releves-list [data-action="payments"]').count(), 0);
                assert.ok(await page.locator('[data-counter-id="c1"] [data-action="details"]').count() === 1);
            });
            await page.goto(base + '/counter/list.html');
            await check('Installation Compteur : le président transfère UN compteur ; le quartier devient celui du nouvel agent', async () => {
                await page.click('#tab-transfer');
                // v108 : la liste complète (nom + n°) s'affiche sans rien taper ; on choisit d'un appui.
                await page.locator('#trResults .tr-result').first().waitFor();
                const names = await page.locator('#trResults .tr-result').allInnerTexts();
                assert.equal(names.length, 3, names.join(' | '));
                assert.match(names.join('\n'), /Aminata\s+Compteur n°1 · Agent Un – Nord[\s\S]*Boubacar\s+Compteur n°2[\s\S]*Coumba\s+Compteur n°3 · Agent Deux/);
                assert.match(await page.locator('#trCount').innerText(), /3 compteurs/);
                assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'tab-transfer', 'pas de clavier ouvert d\'office');
                await page.selectOption('#trFrom', 'ag2');
                assert.deepEqual(await page.locator('#trResults .tr-result').allInnerTexts().then(t => t.map(x => x.split('\n')[0])), ['Coumba']);
                await page.selectOption('#trFrom', '');
                await page.fill('#trSearch', '2');
                assert.deepEqual(await page.locator('#trResults .tr-result').allInnerTexts().then(t => t.map(x => x.split('\n')[0])), ['Boubacar']);
                await page.fill('#trSearch', '');
                await page.locator('.tr-result', { hasText: 'Aminata' }).click();
                assert.equal(await page.locator('.tr-result.is-selected').count(), 1);
                assert.match(await page.locator('.tr-result.is-selected').innerText(), /Aminata\s+Compteur n°1/);
                assert.match(await page.locator('#trSelected').innerText(), /Agent actuel\s+Agent Un[\s\S]*Quartier actuel\s+Nord/);
                assert.equal(await page.locator('#trAgent option[value="ag1"]').count(), 0, "l'agent actuel n'est pas proposé");
                assert.equal(await page.locator('#pane-transfer input[type="checkbox"]').count(), 0, 'aucun transfert en masse');
                await page.selectOption('#trAgent', 'ag2');
                assert.match(await page.locator('#trSelected').innerText(), /Nouvel agent\s+Agent Deux[\s\S]*Nouveau quartier\s+Sud/);
                await page.click('#trSubmit');
                await page.locator('#trMsg.msg-success').waitFor();
                const F = (await page.evaluate(() => JSON.parse(JSON.stringify(window.__DB.tree)))).Asufor[FA];
                assert.equal(F.compteurs.c1.agent_id, 'ag2');
                assert.equal(F.compteurs.c1.agent_name, 'Agent Deux');
                assert.equal(F.compteurs.c1.agent_tel, '772223344');
                assert.equal(F.compteurs.c1.zone, 'Sud');
                assert.deepEqual([F.compteurs.c1.agent_transfert.de, F.compteurs.c1.agent_transfert.zone_avant], ['ag1', 'Nord']);
                assert.equal(F.compteurs.c1.new_index, tree.Asufor[FA].compteurs.c1.new_index, 'index inchangé');
                assert.equal(F.compteurs.c2.agent_id, 'ag1', 'les autres compteurs de l\'agent ne bougent pas');
            });
            await check('compteur transféré avant v105 : « Mettre le quartier à jour » aligne le quartier sur l\'agent', async () => {
                await page.fill('#trSearch', 'aminata');
                await page.locator('.tr-result').first().click();
                assert.equal(await page.locator('#trFixZone').isVisible(), false, 'quartier déjà à jour : pas de bouton');
                await page.fill('#trSearch', 'coumba');
                await page.locator('.tr-result', { hasText: 'Coumba' }).click();
                assert.equal(await page.locator('#trFixZone').innerText(), 'Mettre le quartier à jour : Sud');
                await page.click('#trFixZone');
                await page.locator('#trMsg.msg-success', { hasText: 'Quartier mis à jour' }).waitFor();
                const c3 = (await page.evaluate(() => JSON.parse(JSON.stringify(window.__DB.tree)))).Asufor[FA].compteurs.c3;
                assert.deepEqual([c3.zone, c3.agent_id, c3.agent_transfert.zone_avant], ['Sud', 'ag2', 'Nord']);
                assert.equal(await page.locator('#trFixZone').isVisible(), false);
            });
            await check('aucune erreur JavaScript (président)', () => assert.deepEqual(errors, []));
            await page.context().close();
        }
        {
            const { page, errors } = await newPage(browser, 'secrétaire', tree);
            await page.goto(base + '/counter/list.html');
            await page.locator('#agentSelect option[value*="ag1"]').waitFor({ state: 'attached' });
            await check('Installation Compteur : pas d\'onglet « Transférer » pour le secrétaire', async () => {
                assert.equal(await page.locator('#tabs').isVisible(), false);
                assert.equal(await page.locator('#pane-new').isVisible(), true);
            });
            await check('aucune erreur JavaScript (secrétaire)', () => assert.deepEqual(errors, []));
            await page.context().close();
        }
    } finally {
        await browser.close();
        server.close();
    }
    console.log(failures ? failures + ' échec(s)' : 'OK');
    process.exit(failures ? 1 : 0);
})();
