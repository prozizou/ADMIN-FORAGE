'use strict';
// v109 — Installation Compteur en 3G : agents et liste des compteurs affichés depuis la copie du téléphone,
// un seul téléchargement des agents, transfert grisé tant que la liste du serveur n'est pas arrivée.
const assert = require('node:assert/strict');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
const root = 'Asufor/' + FA;
const SLOW = 3000;
(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const tree = migratedSeed();
        tree.Asufor[FA].agents.ag2 = { agent: 'Agent Deux', zone: 'Sud', agent_tel: '772223344' };
        tree.Asufor[FA].config.siege = 'Siège A';
        tree.Asufor[FA].config.logo = 'x'.repeat(5000);          // le reste du nœud config n'est plus lu
        const { page, errors } = await newPage(browser, 'président', tree);
        await page.addInitScript(([r, slow]) => {
            window.__DB.delays = { [r + '/agents']: slow, [r + '/compteurs']: slow, [r + '/config/siege']: slow, [r + '/config/nom']: slow };
            window.__DB.listenDelays = { [r + '/agents']: slow };
        }, [root, SLOW]);
        // 1re ouverture : rien sur le téléphone, on attend le réseau.
        await page.goto(base + '/counter/list.html?transfert=1');
        await page.waitForFunction(() => document.querySelectorAll('#agentSelect option').length === 3, null, { timeout: 10000 });
        await page.locator('#trResults .tr-result').first().waitFor({ timeout: 10000 });
        const first = await page.evaluate(r => ({ agents: window.__DB.valueDeliveries[r + '/agents'] || 0, getsAgents: window.__DB.reads.filter(p => p === r + '/agents').length, config: window.__DB.reads.filter(p => p === r + '/config').length, child: window.__DB.child || {} }), root);
        assert.equal(first.getsAgents, 0, 'plus de get() des agents en plus de l\'écoute');
        assert.equal(first.agents, 1, 'agents téléchargés une seule fois');
        assert.deepEqual(first.child, {}, 'aucune écoute enfant');
        assert.equal(first.config, 0, 'le nœud config entier n\'est plus lu');
        console.log('✓ 1re ouverture : agents téléchargés une fois, config limitée à siège/nom');

        // 2e ouverture (3G) : agents et liste visibles tout de suite depuis la copie du téléphone.
        const t0 = Date.now();
        await page.goto(base + '/counter/list.html?transfert=1');
        await page.waitForFunction(() => document.querySelectorAll('#agentSelect option').length === 3 && document.querySelectorAll('#trResults .tr-result').length === 3, null, { timeout: 2500 });
        const shown = Date.now() - t0;
        assert.ok(shown < SLOW, 'affiché en ' + shown + ' ms, avant la réponse du serveur');
        assert.equal(await page.locator('#loader-overlay, .asufor-loader.is-visible').count(), 0);
        await page.locator('.tr-result', { hasText: 'Aminata' }).click();
        await page.selectOption('#trAgent', 'ag2');
        assert.equal(await page.locator('#trSubmit').isDisabled(), true, 'transfert grisé tant que la liste n\'est pas vérifiée');
        assert.match(await page.locator('#trSubmit').innerText(), /VÉRIFICATION/);
        await page.waitForFunction(() => !document.getElementById('trSubmit').disabled, null, { timeout: 8000 });
        assert.equal(await page.locator('#trSubmit').innerText(), 'TRANSFÉRER');
        console.log('✓ 2e ouverture en 3G : agents et compteurs affichés en ' + shown + ' ms ; transfert actif après vérification');
        assert.deepEqual(errors, []);
        console.log('✓ aucune erreur JavaScript');
    } finally { await browser.close(); server.close(); }
})().catch(e => { console.error(e); process.exit(1); });
