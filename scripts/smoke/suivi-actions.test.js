'use strict';
// v118 — Suivi : actions qui ont précédé les blocages, à l'écran (détail du problème) et dans l'export JSON.
const assert = require('node:assert/strict');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
const day = (d = new Date()) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    try {
        const t = migratedSeed(), now = Date.now();
        const lag = (id, path, dur, ago, count = 1) => [id, { app: 'admin', type: 'lag', msg: 'Interface bloquée (≥ 300 ms)', ts: now - ago, page: '/statistiques/stats.html', path, dur, count, forageKey: FA }];
        t.monitoring = { events: { [day()]: Object.fromEntries([
            lag('-a1', 'Après : appui « Encaisser » [collect] (juste avant)', 700, 50000, 2),
            lag('-a2', 'Après : appui « Encaisser » [collect] (juste avant)', 1100, 40000),
            lag('-a3', 'Après : défilement (juste avant)', 400, 30000),
            ['-a4', { app: 'admin', type: 'slow', msg: 'Lecture Firebase lente', ts: now - 20000, page: '/statistiques/stats.html', path: 'Asufor/Asufor_a/factures', dur: 5000, count: 1, forageKey: FA }]
        ]) } };
        const { page, ctx, errors } = await newPage(browser, 'président', t);
        await ctx.addInitScript(() => { const s = JSON.parse(localStorage.getItem('asufor_session')); s.isSuperadmin = true; localStorage.setItem('asufor_session', JSON.stringify(s)); });
        await page.route(/forage-context\.js/, async route => {
            const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'forage-context.js'), 'utf8');
            route.fulfill({ contentType: 'text/javascript', body: src + '\nwindow.ForageContext.isSuperadmin = function () { return true; };' });
        });
        await page.goto(base + '/suivi/suivi.html');
        await page.waitForSelector('#issues .issue', { timeout: 10000 });
        const lagIssue = page.locator('#issues .issue', { hasText: 'Interface bloquée' });
        await lagIssue.locator('.msg').click();
        const txt = await lagIssue.locator('.details').innerText();
        assert.match(txt, /Actions avant le blocage[\s\S]*appui « Encaisser » \[collect\] \(juste avant\) — 3×, pire 1,1 s[\s\S]*défilement \(juste avant\) — 1×/, txt);
        console.log('✓ détail du blocage : actions qui l’ont précédé, les plus fréquentes d’abord');
        const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-json')]);
        const json = JSON.parse(require('fs').readFileSync(await dl.path(), 'utf8'));
        const p = json.problemes.find(x => x.type === 'lag');
        assert.deepEqual(p.actions_avant, [
            { action: 'Après : appui « Encaisser » [collect] (juste avant)', nombre: 3, pire_duree_ms: 1100 },
            { action: 'Après : défilement (juste avant)', nombre: 1, pire_duree_ms: 400 }
        ]);
        assert.ok(json.evenements.filter(e => e.type === 'lag').every(e => e.action && !e.chemin));
        assert.equal(json.evenements.find(e => e.type === 'slow').chemin, 'Asufor/Asufor_a/factures');
        assert.equal(json.problemes.find(x => x.type === 'slow').actions_avant, undefined);
        console.log('✓ export JSON : « action » sur chaque blocage, « actions_avant » par problème');
        assert.deepEqual(errors.filter(e => e.startsWith('pageerror')), []);
        await ctx.close();
    } finally { await browser.close(); server.close(); }
})().catch(e => { console.error(e); process.exit(1); });
