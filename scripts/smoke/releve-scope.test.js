'use strict';
// v101 — Relevé d'un client : seuls ses paiements, ajustements, affectations et son solde sont lus
// (requêtes compteur_id), le montant affiché est celui du grand livre complet, un versement écrit le
// même solde, et un écart avec soldes/{client} fait repasser la page en lecture complète.
const assert = require('node:assert/strict');
const C = require('../../compta.js');
const { server, newPage, migratedSeed, FA, chromium } = require('./smoke.test.js');
const root = 'Asufor/' + FA;
const num = text => Number(String(text).replace(/−/g, '-').replace(/[^\d-]/g, ''));
const NODES = ['paiements', 'affectations', 'ajustements', 'soldes'];

function apply(tree, updates) {
    for (const [k, v] of Object.entries(updates)) {
        const parts = k.split('/'); let n = tree;
        for (let i = 0; i < parts.length - 1; i++) n = n[parts[i]] = n[parts[i]] || {};
        if (v === null) delete n[parts[parts.length - 1]]; else n[parts[parts.length - 1]] = JSON.parse(JSON.stringify(v));
    }
    return tree;
}
/** Village migré avec des versements sur deux clients : le relevé de c1 ne doit rien lire de c2. */
function village() {
    const tree = migratedSeed(), base = { paths: C.pathsFor(root), user: { uid: 'u1', nom: 'P', role: 'président' } };
    let n = 0; const newId = () => 'ev' + (++n);
    const pay = (cid, montant, i) => {
        const F = tree.Asufor[FA];
        const r = C.buildPaymentOps(F, { ...base, compteurId: cid, montant, mode: 'especes', numero_recu: 'R' + i, paiementId: 'p' + i, date_paiement: '2026-11-0' + i + 'T10:00:00Z', now: '2026-11-0' + i + 'T10:00:00Z', newId });
        apply(tree, r.updates);
    };
    pay('c1', 2000, 1); pay('c2', 500, 2); pay('c1', 1000, 3);
    return tree;
}
function full(tree) { return tree.Asufor[FA]; }
async function open(browser, base, tree) {
    const r = await newPage(browser, 'président', tree);
    await r.page.goto(base + '/compte/releve.html?c=c1');
    await r.page.waitForFunction(() => document.getElementById('balance')?.getAttribute('aria-busy') === 'false', null, { timeout: 10000 });
    return r;
}
const access = page => page.evaluate(([root, nodes]) => {
    const D = window.__DB, out = {};
    for (const n of nodes) {
        const p = root + '/' + n, q = (D.queries || []).filter(x => x.split(' ')[1].startsWith(p + '?'));
        out[n] = {
            fullListen: (D.onValuePaths || []).filter(x => x === p).length - q.filter(x => x.startsWith('on ')).length,
            fullRead: D.reads.filter(x => x === p).length - q.filter(x => x.startsWith('get ')).length,
            queries: [...new Set(q.map(x => x.split(' ')[1]))],
            children: [...new Set([...(D.onValuePaths || []), ...D.reads].filter(x => x.startsWith(p + '/')))].sort()
        };
    }
    return out;
}, [root, NODES]);
const due = async page => num(await page.locator('#total-due').innerText());

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    let failures = 0;
    const check = (name, fn) => Promise.resolve().then(fn).then(() => console.log('  ✓ ' + name), e => { failures++; console.log('  ✗ ' + name + '\n    ' + (e.stack || e)); });
    try {
        console.log('Relevé client — lecture limitée au client');
        {
            const tree = village();
            const expected = C.invoiceAmountDue(full(tree), 'c1', full(tree).compteurs.c1).total_du;
            assert.ok(expected > 0, 'jeu de test : c1 doit encore devoir');
            const { page, ctx, errors } = await open(browser, base, tree);
            await check('montant affiché = grand livre complet', async () => assert.equal(await due(page), expected));
            await check('aucune lecture complète de paiements / affectations / ajustements / soldes', async () => {
                const a = await access(page);
                for (const n of NODES) { assert.equal(a[n].fullListen, 0, n + ' écouté en entier'); assert.equal(a[n].fullRead, 0, n + ' lu en entier'); }
                assert.deepEqual(a.paiements.queries, [root + '/paiements?child:compteur_id&eq:c1']);
                assert.deepEqual(a.ajustements.queries, [root + '/ajustements?child:compteur_id&eq:c1']);
                assert.deepEqual(a.affectations.children, [root + '/affectations/p1', root + '/affectations/p3']);
                assert.ok(a.soldes.children.every(p => p === root + '/soldes/c1'), 'seul soldes/c1 : ' + a.soldes.children);
            });
            await check('état chargé : rien du client c2', async () => {
                const s = await page.evaluate(() => { const S = window.ComptaUI.getState(); return { p: Object.values(S.paiements).map(p => p.compteur_id), a: Object.keys(S.affectations), s: Object.keys(S.soldes) }; });
                assert.deepEqual([...new Set(s.p)], ['c1']); assert.deepEqual(s.a.sort(), ['p1', 'p3']); assert.deepEqual(s.s, ['c1']);
            });
            await check('versement : mêmes écritures et même solde que le grand livre complet', async () => {
                await page.click('#btn-pay');
                await page.waitForSelector('#cui-montant');
                await page.fill('#cui-montant', '1500');
                await page.click('#cui-ok');
                await page.waitForSelector('#cui-close');
                await page.click('#cui-close');
                await page.waitForFunction(e => document.getElementById('total-due').textContent.replace(/\D/g, '') === String(e), expected - 1500, { timeout: 8000 });
                const after = await page.evaluate(() => window.__DB.tree);
                const F = after.Asufor[FA];
                const cache = { ...F.soldes.c1 }; delete cache.rev; delete cache.updated_at;
                assert.deepEqual(cache, C.soldeCache(C.computeAccount(F, 'c1')), 'solde écrit = recalcul complet');
                assert.deepEqual(C.checkSoldes(F), [], 'aucun écart de solde dans le village');
                assert.equal(F.soldes.c2.rev, full(tree).soldes.c2.rev, 'c2 intact');
                const a = await access(page);
                for (const n of NODES) { assert.equal(a[n].fullListen, 0, n); assert.equal(a[n].fullRead, 0, n); }
                // la nouvelle affectation du versement est suivie elle aussi
                assert.ok(a.affectations.children.length === 3, a.affectations.children.join(','));
            });
            assert.deepEqual(errors, []);
            await ctx.close();
        }
        console.log('Relevé client — écart avec le solde enregistré');
        {
            const tree = village();
            const F = full(tree);
            const expected = C.invoiceAmountDue(F, 'c1', F.compteurs.c1).total_du;
            F.soldes.c1.solde += 777;          // cache faux : la lecture limitée ne peut pas le confirmer
            const { page, ctx, errors } = await open(browser, base, tree);
            await check('repli sur la lecture complète, montant toujours exact', async () => {
                await page.waitForFunction(r => (window.__DB.onValuePaths || []).filter(p => p === r + '/affectations').length > 0, root, { timeout: 8000 });
                await page.waitForFunction(() => window.ComptaUI.isReady() && document.getElementById('balance').getAttribute('aria-busy') === 'false', null, { timeout: 8000 });
                assert.equal(await due(page), expected);
                const keys = await page.evaluate(() => Object.keys(window.ComptaUI.getState().affectations).sort());
                assert.deepEqual(keys, ['p1', 'p2', 'p3'], 'grand livre complet');
            });
            await check('écart signalé au Suivi technique', async () => {
                await page.waitForFunction(() => /lecture limit/.test(JSON.stringify(localStorage) + JSON.stringify(window.__DB.tree.monitoring || {})), null, { timeout: 8000 });
            });
            assert.deepEqual(errors, []);
            await ctx.close();
        }
    } finally {
        await browser.close();
        server.close();
    }
    if (failures) { console.log(failures + ' échec(s)'); process.exit(1); }
    console.log('OK');
})().catch(e => { console.error(e); process.exit(1); });
