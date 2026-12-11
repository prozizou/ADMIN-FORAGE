/**
 * compta-index.test.js — L'index de lecture (readOnlyState) donne EXACTEMENT les mêmes résultats
 * que le calcul direct, et il est beaucoup plus rapide sur un village réaliste.
 *
 * Exécution :  node scripts/compta-index.test.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const C = require(path.join(__dirname, '..', 'compta.js'));

// Générateur pseudo-aléatoire reproductible.
function rng(seed) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }; }
const iso = (d) => new Date(Date.UTC(2026, 0, 1) + d * 86400000).toISOString();

function randomState(r, nClients, nMonths) {
    const S = C.emptyState();
    const pick = (a) => a[Math.floor(r() * a.length)];
    const cids = Array.from({ length: nClients }, (_, i) => 'c' + i);
    const fids = [];
    cids.forEach(cid => {
        for (let m = 1; m <= nMonths; m++) {
            if (r() < 0.15) continue;
            const cycle = '2026-' + String(m).padStart(2, '0');
            const fid = cycle + '_' + cid;
            const mi = Math.round(r() * 8000);
            S.factures[fid] = { facture_id: fid, compteur_id: cid, cycle, montant_initial: mi, montant_net: mi, montant_paye: 0, reste_a_payer: mi, statut: 'ouverte', date_creation: iso(m * 30 + Math.floor(r() * 5)), source: 'cloture', rev: 1 };
            fids.push(fid);
        }
    });
    const nPay = Math.floor(nClients * nMonths * 0.6);
    for (let i = 0; i < nPay; i++) {
        const cid = pick(cids), pid = 'p' + i;
        const p = { paiement_id: pid, compteur_id: cid, montant: Math.round(r() * 9000) + 1, date_paiement: iso(Math.floor(r() * 400)), created_at: iso(Math.floor(r() * 400)), statut: r() < 0.08 ? 'annule' : 'valide', mode: 'especes', numero_recu: 'R' + i };
        if (r() < 0.1) p.releve_affecte = { montant: Math.round(r() * 3000), ancien_index: Math.floor(r() * 50) };
        S.paiements[pid] = p;
        const own = fids.filter(f => f.endsWith('_' + cid));
        const n = Math.floor(r() * 3);
        for (let k = 0; k < n && own.length; k++) {
            const fid = pick(own);
            (S.affectations[pid] = S.affectations[pid] || {})[fid] = { facture_id: fid, montant: Math.round(r() * 4000), ordre: k + 1, date: iso(Math.floor(r() * 400)), statut: r() < 0.07 ? 'annulee' : 'valide', compteur_id: cid, releve_courant: r() < 0.05 };
        }
        // Quelques affectations incohérentes (facture d'un autre client, paiement inexistant) : même traitement attendu.
        if (r() < 0.02) (S.affectations['ghost' + i] = {})[pick(fids)] = { montant: 100, statut: 'valide', date: iso(10) };
    }
    const nAdj = Math.floor(fids.length * 0.1);
    for (let i = 0; i < nAdj; i++) {
        const fid = pick(fids), aid = 'a' + i;
        S.ajustements[aid] = { ajustement_id: aid, facture_id: fid, compteur_id: S.factures[fid].compteur_id, type: pick(['remise', 'majoration', 'correction', 'annulation']), montant: Math.round(r() * 2000) - 500, statut: pick(['valide', 'valide', 'en_attente', 'rejete']), created_at: iso(Math.floor(r() * 400)), date_validation: iso(Math.floor(r() * 400)), motif: 'test' };
    }
    return { S, cids: cids.concat(['inconnu']) };
}

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.stack || e.message).split('\n').slice(0, 4).join('\n    ')); }
}

console.log('Index de lecture comptable');

test('résultats identiques au calcul direct (200 villages aléatoires, avec et sans date de référence)', () => {
    let comparisons = 0;
    for (let seed = 1; seed <= 200; seed++) {
        const r = rng(seed);
        const { S, cids } = randomState(r, 5 + Math.floor(r() * 25), 1 + Math.floor(r() * 12));
        const RO = C.readOnlyState(JSON.parse(JSON.stringify(S)));
        cids.forEach(cid => {
            const releve = { last_index: String(Math.floor(r() * 50)), new_index: Math.floor(r() * 80), facteur: 250 };
            assert.deepStrictEqual(C.computeAccount(RO, cid), C.computeAccount(S, cid), 'computeAccount ' + cid + ' (graine ' + seed + ')');
            const asOf = Date.parse(iso(Math.floor(r() * 400)));
            const o = { asOf, cycleMax: '2026-0' + (1 + Math.floor(r() * 9)) };
            assert.deepStrictEqual(C.computeAccount(RO, cid, o), C.computeAccount(S, cid, o), 'computeAccount asOf ' + cid + ' (graine ' + seed + ')');
            const a = C.amountDueNow(RO, cid, releve), b = C.amountDueNow(S, cid, releve);
            assert.deepStrictEqual(a, b, 'amountDueNow ' + cid);
            comparisons += 3;
        });
        Object.keys(S.factures).forEach(fid => {
            assert.deepStrictEqual(C.factureState(RO, RO.factures[fid]), C.factureState(S, S.factures[fid]), 'factureState ' + fid);
            comparisons++;
        });
    }
    assert.ok(comparisons > 10000, comparisons + ' comparaisons');
});

test('un état non figé (opérations) n\'utilise jamais d\'index : une modification est prise en compte', () => {
    const { S } = randomState(rng(7), 3, 3);
    const cid = 'c0';
    const fid = Object.keys(S.factures).find(f => S.factures[f].compteur_id === cid && !C.factureState(S, S.factures[f]).annulee);
    const before = C.computeAccount(S, cid).total_facture;
    S.factures[fid].montant_initial += 1000;
    assert.strictEqual(C.computeAccount(S, cid).total_facture, before + 1000);
    // La copie de travail d'une opération (clone JSON) perd le marquage « lecture seule ».
    const RO = C.readOnlyState(S);
    assert.strictEqual(C.normState(RO), RO);
    const copy = JSON.parse(JSON.stringify(RO));
    assert.notStrictEqual(C.normState(copy), copy);
});

test('village réaliste (400 clients × 12 mois) : au moins 20× plus rapide sur toute la liste', () => {
    const { S, cids } = randomState(rng(42), 400, 12);
    const RO = C.readOnlyState(JSON.parse(JSON.stringify(S)));
    const releve = { last_index: '10', new_index: 20, facteur: 250 };
    let t0 = process.hrtime.bigint();
    cids.forEach(cid => C.amountDueNow(S, cid, releve));
    const direct = Number(process.hrtime.bigint() - t0) / 1e6;
    t0 = process.hrtime.bigint();
    cids.forEach(cid => C.amountDueNow(RO, cid, releve));
    const indexed = Number(process.hrtime.bigint() - t0) / 1e6;
    console.log('    ' + Object.keys(S.factures).length + ' factures, ' + Object.keys(S.paiements).length + ' paiements : direct ' + direct.toFixed(0) + ' ms, indexé ' + indexed.toFixed(1) + ' ms (×' + (direct / indexed).toFixed(0) + ')');
    assert.ok(direct / indexed >= 20, 'gain ×' + (direct / indexed).toFixed(1));
});

console.log('\n' + passed + ' test(s) réussi(s), ' + failed + ' échec(s).');
if (failed) process.exit(1);
