'use strict';
// Suivi technique : capture (monitor.js) et écran super-admin (suivi/suivi.html).
const assert = require('node:assert/strict');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');

const day = (d = new Date()) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        {   // Capture : plantage, erreur console (sans doublon), lecture lente, ouverture de page
            const { page, ctx } = await newPage(browser, 'président', migratedSeed());
            await ctx.addInitScript(() => {
                window.__monWrites = [];
                window.__ASUFOR_MONITOR = { flushMs: 200, writer: (path, data) => { window.__monWrites.push({ path, data }); return Promise.resolve(); } };
            });
            await page.goto(base + '/counter/list.html');
            await page.waitForTimeout(500);
            await page.evaluate(() => {
                setTimeout(() => { throw new Error('boum test'); }, 0);
                console.error('Erreur test', new Error('détail'));
                console.error('Erreur test', new Error('détail'));
                window.AsuforMonitor.timing('Lecture Firebase', 4200, { path: 'Asufor/Asufor_a/compteurs' });
                window.AsuforMonitor.timing('Lecture Firebase', 9100, { path: 'Asufor/Asufor_a/backup', error: Object.assign(new Error('trop lent'), { code: 'TIMEOUT' }) });
            });
            await page.waitForTimeout(1200);
            const writes = await page.evaluate(() => window.__monWrites);
            const by = t => writes.filter(w => w.data.type === t);
            assert.ok(writes.every(w => /^monitoring\/events\/\d{4}-\d{2}-\d{2}\/[-0-9A-Za-z_]{20}$/.test(w.path)), 'chemin par jour + identifiant fixe');
            assert.equal(new Set(writes.map(w => w.path)).size, writes.length, 'identifiants uniques');
            assert.equal(by('crash').length, 1); assert.match(by('crash')[0].data.msg, /boum test/);
            assert.equal(by('error').length, 1, 'pas de doublon'); assert.equal(by('error')[0].data.count, 2, 'doublon compté');
            assert.equal(by('slow')[0].data.path, 'Asufor/Asufor_a/compteurs');
            assert.match(by('net')[0].data.msg, /TIMEOUT/);
            assert.equal(by('perf').length, 1);
            const d = by('crash')[0].data;
            assert.equal(d.app, 'admin'); assert.equal(d.forageKey, FA); assert.equal(d.role, 'président'); assert.equal(d.page, '/counter/list.html');
            assert.match(d.ua, /^\[navigateur 127\.0\.0\.1:\d+\] Mozilla/, 'contexte d\'ouverture en tête de l\'appareil');
            assert.ok(Object.keys(d).every(k => ['app','type','msg','ts','page','count','online','ver','forageKey','role','user','dur','path','stack','ua','net'].includes(k)), 'champs autorisés par les règles');
            console.log('  ✓ capture : plantage, erreur agrégée, lecture lente/échouée, ouverture de page');
            // Changement de page pendant un envoi : la page suivante renvoie la file locale encore pleine.
            // Le même identifiant est réutilisé, donc la règle « !data.exists() » refuse le doublon.
            const saved = await page.evaluate(() => {
                window.AsuforMonitor.log('Événement unique');
                return localStorage.getItem('asufor_mon_queue');
            });
            assert.match(saved, /"_id":"[-0-9A-Za-z_]{20}"/, 'identifiant gardé dans la file locale');
            await page.waitForTimeout(800);
            const first = (await page.evaluate(() => window.__monWrites)).filter(w => w.data.msg === 'Événement unique');
            assert.equal(first.length, 1);
            // File encore pleine à l'ouverture de la page suivante (posée après l'initialisation du test).
            await ctx.addInitScript(() => { const q = sessionStorage.getItem('__requeue'); if (q) { sessionStorage.removeItem('__requeue'); localStorage.setItem('asufor_mon_queue', q); } });
            await page.evaluate(q => sessionStorage.setItem('__requeue', q), saved);
            await page.reload();
            await page.waitForTimeout(2800); // file restaurée : envoi 2 s après l'ouverture
            const again = (await page.evaluate(() => window.__monWrites)).filter(w => w.data.msg === 'Événement unique');
            assert.equal(again.length, 1);
            assert.equal(again[0].path, first[0].path, 'renvoi au même chemin (refusé par les règles)');
            console.log('  ✓ doublons : un événement renvoyé par la page suivante garde le même identifiant');
            await ctx.close();
        }
        {   // Taille de la comptabilité : un seul journal par page, avec chaque nœud
            const { page, ctx } = await newPage(browser, 'président', migratedSeed());
            await ctx.addInitScript(() => {
                window.__monWrites = [];
                window.__ASUFOR_MONITOR = { flushMs: 200, writer: (path, data) => { window.__monWrites.push({ path, data }); return Promise.resolve(); } };
            });
            await page.goto(base + '/statistiques/stats.html');
            await page.waitForFunction(() => window.__monWrites.some(w => /^Taille comptabilité/.test(w.data.msg)), null, { timeout: 10000 });
            await page.waitForTimeout(500);
            const sizes = (await page.evaluate(() => window.__monWrites)).filter(w => /^Taille comptabilité/.test(w.data.msg));
            assert.equal(sizes.length, 1, 'un seul journal de taille par page');
            const m = sizes[0].data.msg;
            for (const n of ['factures', 'paiements', 'affectations', 'ajustements', 'soldes', 'migration']) assert.match(m, new RegExp(n + ' \\d[\\d\\s\u202f\u00a0]* Ko \\('), n + ' : ' + m);
            assert.equal(sizes[0].data.type, 'log'); assert.equal(sizes[0].data.path, 'compta'); assert.ok(sizes[0].data.dur >= 0);
            assert.ok(m.length <= 500);
            console.log('  ✓ taille de la comptabilité : un journal par page, poids et délai par nœud (' + m.slice(0, 60) + '…)');
            await ctx.close();
        }
        {   // Écran super-admin
            const t = migratedSeed();
            const now = Date.now();
            t.monitoring = { events: { [day()]: {
                '-e1': { app: 'relevage', type: 'crash', msg: 'TypeError: x is undefined', ts: now - 60000, page: '/', count: 3, forageKey: FA, user: 'Agent Un (ag1)', stack: 'at clients.js:10' },
                '-e2': { app: 'relevage', type: 'crash', msg: 'TypeError: x is undefined', ts: now - 30000, page: '/', count: 1, forageKey: FA, user: 'Agent Deux (ag2)' },
                '-e3': { app: 'admin', type: 'slow', msg: 'Lecture Firebase lente', ts: now - 20000, page: '/statistiques/stats.html', path: 'Asufor/Asufor_a/backup', dur: 5200, count: 1, forageKey: FA },
                '-e4': { app: 'admin', type: 'perf', msg: 'Ouverture de la page', ts: now - 10000, page: '/statistiques/stats.html', dur: 2400, count: 1 },
                '-e5': { app: 'relevage', type: 'perf', msg: 'Ouverture de la page', ts: now - 9000, page: '/', dur: 6100, count: 1 }
            } } };
            const { page, ctx, errors } = await newPage(browser, 'président', t);
            await ctx.addInitScript(() => {
                const s = JSON.parse(localStorage.getItem('asufor_session')); s.isSuperadmin = true; localStorage.setItem('asufor_session', JSON.stringify(s));
            });
            // Identité super-admin simulée sans adresse réelle.
            await page.route(/forage-context\.js/, async route => {
                const fs = require('fs'), path = require('path');
                const src = fs.readFileSync(path.join(__dirname, '..', '..', 'forage-context.js'), 'utf8');
                route.fulfill({ contentType: 'text/javascript', body: src + '\nwindow.ForageContext.isSuperadmin = function () { return true; };' });
            });
            await page.goto(base + '/suivi/suivi.html');
            await page.waitForSelector('#issues .issue', { timeout: 10000 });
            const issues = await page.$$eval('#issues .issue', els => els.map(e => e.innerText));
            assert.equal(issues.length, 2, issues.join('\n'));
            assert.match(issues[0], /Plantage[\s\S]*Relevage[\s\S]*×4[\s\S]*TypeError[\s\S]*2 utilisateur/);
            const pages = await page.$eval('#pages', e => e.innerText);
            assert.match(pages, /^[\s\S]*\/\s+Relevage[\s\S]*6,1 s[\s\S]*stats\.html[\s\S]*2,4 s/);
            const reads = await page.$eval('#reads', e => e.innerText);
            assert.match(reads, /Asufor\/\{village\}\/backup/);
            await page.selectOption('#f-app', 'admin');
            assert.equal(await page.$$eval('#issues .issue', els => els.length), 1);
            // v116 : détail d'un problème construit à l'ouverture ; recherche appliquée après une courte pause.
            await page.selectOption('#f-app', '');
            assert.equal(await page.$eval('#issues .issue .details', e => e.childElementCount), 0);
            await page.click('#issues .issue .msg');
            assert.equal(await page.$$eval('#issues .issue.open .details tr', rows => rows.length), 3, 'en-tête + 2 occurrences');
            assert.match(await page.$eval('#issues .issue.open .details', e => e.innerText), /Agent Deux \(ag2\)/);
            await page.fill('#f-search', 'backup');
            await page.waitForFunction(() => document.querySelectorAll('#issues .issue').length === 1);
            assert.match(await page.$eval('#issues', e => e.innerText), /Lecture Firebase lente/);
            await page.fill('#f-search', '');
            await page.waitForFunction(() => document.querySelectorAll('#issues .issue').length === 2);
            await page.selectOption('#f-app', 'admin');
            // Export JSON : résumé + événements bruts, puis version anonymisée sans événements.
            await page.selectOption('#f-app', '');
            const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-json')]);
            const fs = require('fs');
            const json = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
            assert.match(dl.suggestedFilename(), /^suivi-asufor-\d{4}-\d{2}-\d{2}\.json$/);
            assert.equal(json.format, 'asufor-suivi-technique/1');
            assert.equal(json.chiffres_cles.plantages, 4);
            assert.equal(json.problemes[0].type, 'crash'); assert.equal(json.problemes[0].nombre, 4); assert.equal(json.problemes[0].trace, 'at clients.js:10');
            assert.equal(json.problemes[0].villages[0], 'Forage A');
            assert.equal(json.pages_lentes[0].page, '/'); assert.equal(json.pages_lentes[0].pire_ms, 6100);
            assert.equal(json.lectures_firebase[0].chemin, 'Asufor/{village}/backup');
            assert.equal(json.evenements.length, 5);
            assert.ok(json.evenements.some(e => e.utilisateur === 'Agent Un (ag1)'));
            await page.check('#x-anon'); await page.uncheck('#x-events');
            const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#x-download')]);
            const anon = JSON.parse(fs.readFileSync(await dl2.path(), 'utf8'));
            assert.equal(anon.evenements, undefined);
            assert.ok(!JSON.stringify(anon).includes('Agent Un'), 'aucun nom en mode anonyme');
            assert.ok(anon.problemes[0].exemples.every(e => /^utilisateur_\d+$/.test(e.utilisateur)));
            // Réinitialisation : tout est supprimé, puis les événements antérieurs arrivés en retard sont ignorés.
            await page.click('#btn-reset');
            await page.waitForFunction(() => /depuis la réinitialisation/.test(document.getElementById('status').textContent), null, { timeout: 5000 });
            const ev = await page.evaluate(() => window.__DB.tree.monitoring.events);
            const all = Object.values(ev).flatMap(d => Object.values(d));
            assert.equal(all.length, 1, 'seul le repère de réinitialisation reste');
            assert.equal(all[0].msg, 'Suivi technique réinitialisé');
            assert.equal(await page.$$eval('#issues .issue', els => els.length), 0);
            const resetTs = all[0].ts;
            await page.evaluate(([d, ts]) => {
                const day = window.__DB.tree.monitoring.events[d];
                day['-late'] = { app: 'relevage', type: 'crash', msg: 'Ancien plantage envoyé en retard', ts: ts - 60000, page: '/', count: 1 };
                day['-new'] = { app: 'admin', type: 'error', msg: 'Nouvelle erreur', ts: ts + 1000, page: '/x', count: 1 };
            }, [day(), resetTs]);
            await page.click('#btn-refresh');
            await page.waitForFunction(() => document.querySelectorAll('#issues .issue').length === 1, null, { timeout: 5000 });
            assert.match(await page.$eval('#issues', e => e.innerText), /Nouvelle erreur/);
            const [dl3] = await Promise.all([page.waitForEvent('download'), page.click('#x-download')]);
            const after = JSON.parse(fs.readFileSync(await dl3.path(), 'utf8'));
            assert.equal(after.filtres.reinitialise_le, new Date(resetTs).toISOString());
            assert.equal(after.problemes.length, 1);
            // Sur 7 jours, les jours antérieurs à la réinitialisation (vidés) ne sont plus relus.
            await page.evaluate(() => { window.__DB.reads.length = 0; });
            await page.selectOption('#f-period', '7');
            await page.waitForFunction(() => window.__DB.reads.some(p => /^monitoring\/events\//.test(p)), null, { timeout: 5000 });
            await page.waitForTimeout(300);
            const dayReads = await page.evaluate(() => window.__DB.reads.filter(p => /^monitoring\/events\//.test(p)));
            assert.deepEqual(dayReads, ['monitoring/events/' + day()], dayReads.join(', '));
            console.log('  ✓ après réinitialisation : seuls les jours depuis le repère sont relus');
            console.log('  ✓ réinitialisation : tout supprimé, anciens événements tardifs ignorés');
            assert.deepEqual(errors, []);
            console.log('  ✓ export JSON : résumé, événements bruts, mode anonyme');
            console.log('  ✓ écran super-admin : regroupement, pages lentes, lectures lentes, filtre application');
            await ctx.close();
        }
    } finally { await browser.close(); server.close(); }
})().catch(e => { console.error('  ✗', e.message || e); process.exit(1); });
