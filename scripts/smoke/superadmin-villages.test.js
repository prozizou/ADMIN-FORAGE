'use strict';
// Sélecteur de village super-admin : la liste se charge sans lire le nœud /Asufor entier.
const assert = require('node:assert/strict');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');

function seed2() {
    const t = migratedSeed();
    t.Asufor.Asufor_b = { config: { nom: 'Forage B' }, abonnement: t.Asufor[FA].abonnement };
    return t;
}
async function superadminPage(browser) {
    const r = await newPage(browser, 'président', seed2());
    await r.ctx.addInitScript(fa => {
        const s = JSON.parse(localStorage.getItem('asufor_session'));
        s.isSuperadmin = true; s.email = 'prozizou298@gmail.com'; delete s.forageKey;
        localStorage.setItem('asufor_session', JSON.stringify(s));
        localStorage.setItem('asufor_superadmin_forageKey', fa);
    }, FA);
    return r;
}

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        for (const url of ['/counter/list.html', '/statistiques/stats.html']) {
            const { page, ctx } = await superadminPage(browser);
            await page.goto(base + url);
            await page.waitForFunction(() => document.querySelectorAll('#sv-select option[value^="Asufor_"]').length === 2, null, { timeout: 15000 });
            const opts = await page.$$eval('#sv-select option', os => os.map(o => o.textContent));
            assert.deepEqual(opts.sort(), ['Forage A', 'Forage B'], url);
            const reads = await page.evaluate(() => ({ full: window.__DB.reads.filter(p => p === 'Asufor'), shallow: window.__DB.shallowReads || [] }));
            assert.deepEqual(reads.full, [], url + ' : /Asufor ne doit jamais être lu en entier');
            assert.ok(reads.shallow.includes('Asufor'), url + ' : liste par API shallow');
            console.log('  ✓ sélecteur de village chargé : ' + url);
            await ctx.close();
        }
        {   // REST shallow indisponible → repli sur la lecture complète, sans erreur affichée
            const { page, ctx } = await superadminPage(browser);
            await page.addInitScript(() => { window.__DB.failShallow = true; });
            await page.goto(base + '/counter/list.html');
            await page.waitForFunction(() => document.querySelectorAll('#sv-select option[value^="Asufor_"]').length === 2, null, { timeout: 15000 });
            console.log('  ✓ repli si l\'API shallow échoue');
            await ctx.close();
        }
    } finally { await browser.close(); server.close(); }
})().catch(e => { console.error('  ✗', e.message || e); process.exit(1); });
