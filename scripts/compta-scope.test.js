/**
 * compta-scope.test.js — v101 : le relevé d'un client ne lit QUE ses factures, paiements, affectations
 * (de ses paiements), ajustements et son solde. Sur des données acceptées par les règles (une affectation
 * relie toujours un paiement et une facture du même client), cet état réduit donne EXACTEMENT les mêmes
 * calculs et les mêmes écritures que le grand livre complet.
 *
 * Exécution :  node scripts/compta-scope.test.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const C = require(path.join(__dirname, '..', 'compta.js'));

function rng(seed) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }; }
const iso = (d) => new Date(Date.UTC(2026, 0, 1) + d * 86400000).toISOString();
const copy = (v) => JSON.parse(JSON.stringify(v));
const PATHS = C.pathsFor('Asufor/F');
const USER = { uid: 'u1', nom: 'Président', role: 'président' };

/** Village cohérent : chaque affectation relie un paiement et une facture du même client (règle .validate). */
function randomVillage(r, nClients, nMonths) {
    const S = C.emptyState();
    const pick = (a) => a[Math.floor(r() * a.length)];
    const cids = Array.from({ length: nClients }, (_, i) => 'c' + i);
    const own = {};
    cids.forEach(cid => {
        own[cid] = [];
        for (let m = 1; m <= nMonths; m++) {
            if (r() < 0.15) continue;
            const cycle = '2026-' + String(m).padStart(2, '0'), fid = cycle + '_' + cid, mi = Math.round(r() * 8000);
            S.factures[fid] = { facture_id: fid, compteur_id: cid, cycle, montant_initial: mi, montant_net: mi, montant_paye: 0, reste_a_payer: mi, statut: 'ouverte', date_creation: iso(m * 30), source: 'cloture', rev: 1 };
            own[cid].push(fid);
        }
    });
    for (let i = 0, n = Math.floor(nClients * nMonths * 0.6); i < n; i++) {
        const cid = pick(cids), pid = 'p' + String(i).padStart(4, '0');
        const p = { paiement_id: pid, compteur_id: cid, montant: Math.round(r() * 9000) + 1, date_paiement: iso(Math.floor(r() * 400)), created_at: iso(Math.floor(r() * 400)), statut: r() < 0.08 ? 'annule' : 'valide', mode: 'especes', numero_recu: 'R' + i, source: 'encaissement' };
        if (r() < 0.1) p.releve_affecte = { montant: Math.round(r() * 3000), ancien_index: Math.floor(r() * 50) };
        S.paiements[pid] = p;
        for (let k = 0, m = Math.floor(r() * 3); k < m && own[cid].length; k++) {
            const fid = pick(own[cid]);
            (S.affectations[pid] = S.affectations[pid] || {})[fid] = { facture_id: fid, cycle: fid.slice(0, 7), montant: Math.round(r() * 4000), ordre: k + 1, date: iso(Math.floor(r() * 400)), statut: r() < 0.07 ? 'annulee' : 'valide', compteur_id: cid, releve_courant: r() < 0.05 };
        }
    }
    const fids = Object.keys(S.factures);
    for (let i = 0, n = Math.floor(fids.length * 0.1); i < n; i++) {
        const fid = pick(fids), aid = 'a' + i;
        S.ajustements[aid] = { ajustement_id: aid, facture_id: fid, compteur_id: S.factures[fid].compteur_id, type: pick(['remise', 'majoration', 'correction', 'annulation']), montant: Math.round(r() * 2000) - 500, statut: pick(['valide', 'valide', 'en_attente', 'rejete']), created_at: iso(Math.floor(r() * 400)), date_validation: iso(Math.floor(r() * 400)), motif: 'test', cree_par: 'u2' };
    }
    // Cache des soldes et champs dérivés des factures, comme après une vraie opération.
    const rb = C.buildSoldesRebuild(S, { paths: PATHS, now: iso(400) });
    Object.keys(rb.soldes).forEach(cid => { S.soldes[cid] = rb.soldes[cid]; });
    fids.forEach(fid => Object.assign(S.factures[fid], (({ montant_net, montant_paye, reste_a_payer, statut }) => ({ montant_net, montant_paye, reste_a_payer, statut }))(C.factureState(S, S.factures[fid]))));
    return { S, cids };
}

/** Ce que lit le relevé du client cid (compta-ui.js, lecture limitée). */
function scope(S, cid) {
    const out = C.emptyState();
    Object.keys(S.factures).forEach(fid => { if (fid === C.factureId(fid.slice(0, 7), cid)) out.factures[fid] = S.factures[fid]; });
    Object.keys(S.paiements).forEach(pid => { if (S.paiements[pid].compteur_id === cid) { out.paiements[pid] = S.paiements[pid]; if (S.affectations[pid]) out.affectations[pid] = S.affectations[pid]; } });
    Object.keys(S.ajustements).forEach(aid => { if (S.ajustements[aid].compteur_id === cid) out.ajustements[aid] = S.ajustements[aid]; });
    if (S.soldes[cid]) out.soldes[cid] = S.soldes[cid];
    return copy(out);
}
const base = (seq) => { let n = 0; return { paths: PATHS, user: USER, now: iso(401), newId: () => 'ev' + seq + '_' + (++n) }; };
/** Même opération sur les deux états : même résultat, même erreur métier. */
function sameOp(name, full, part, build) {
    let a, b, ea, eb;
    try { a = build(C.readOnlyState(copy(full)), 1); } catch (e) { ea = e.message; }
    try { b = build(C.readOnlyState(copy(part)), 1); } catch (e) { eb = e.message; }
    assert.strictEqual(eb, ea, name + ' : erreur différente');
    if (ea) return 0;
    assert.deepStrictEqual(b.updates, a.updates, name + ' : écritures différentes');
    if (a.apres) assert.deepStrictEqual(b.apres, a.apres, name + ' : compte après opération');
    return 1;
}

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.stack || e.message).split('\n').slice(0, 5).join('\n    ')); }
}

console.log('Relevé client : lecture limitée au client');

test('mêmes calculs que le grand livre complet (150 villages aléatoires)', () => {
    let n = 0;
    for (let seed = 1; seed <= 150; seed++) {
        const r = rng(seed);
        const { S, cids } = randomVillage(r, 4 + Math.floor(r() * 20), 1 + Math.floor(r() * 12));
        const RO = C.readOnlyState(copy(S));
        assert.deepStrictEqual(C.checkSoldes(S), [], 'jeu de test cohérent (graine ' + seed + ')');
        cids.concat(['inconnu']).forEach(cid => {
            const P = C.readOnlyState(scope(S, cid));
            const releve = { last_index: String(Math.floor(r() * 50)), new_index: Math.floor(r() * 80), facteur: 250 };
            assert.deepStrictEqual(C.computeAccount(P, cid), C.computeAccount(RO, cid), 'computeAccount ' + cid + ' (graine ' + seed + ')');
            assert.deepStrictEqual(C.amountDueNow(P, cid, releve), C.amountDueNow(RO, cid, releve), 'amountDueNow ' + cid);
            assert.deepStrictEqual(C.invoiceAmountDue(P, cid, releve), C.invoiceAmountDue(RO, cid, releve), 'invoiceAmountDue ' + cid);
            assert.deepStrictEqual(C.planAllocations(P, cid), C.planAllocations(RO, cid), 'planAllocations ' + cid);
            // Contrôle de compta-ui.js : le solde recalculé retrouve soldes/{cid}.
            assert.deepStrictEqual(C.checkSoldes(P), [], 'contrôle du solde en lecture limitée ' + cid);
            n += 5;
        });
    }
    console.log('    ' + n + ' comparaisons');
});

test('mêmes écritures : versement, annulation de paiement, validation / rejet de correction', () => {
    let n = 0;
    for (let seed = 1; seed <= 150; seed++) {
        const r = rng(1000 + seed);
        const { S, cids } = randomVillage(r, 4 + Math.floor(r() * 15), 1 + Math.floor(r() * 10));
        cids.forEach(cid => {
            const part = scope(S, cid);
            const releve = { last_index: String(Math.floor(r() * 50)), new_index: Math.floor(r() * 80), facteur: 250 };
            const due = C.amountDueNow(C.readOnlyState(copy(S)), cid, releve).total_du;
            [1, Math.max(1, Math.floor(due / 2)), due, due + 1].forEach((montant, k) => {
                n += sameOp('versement ' + cid, S, part, (X) => C.buildPaymentOps(X, { ...base(k), compteurId: cid, montant, mode: 'especes', numero_recu: 'R' + k, paiementId: 'new' + k, source: 'versement', releve }));
                n += sameOp('encaissement ' + cid, S, part, (X) => C.buildPaymentOps(X, { ...base(k), compteurId: cid, montant, mode: 'wave', numero_recu: 'W' + k, paiementId: 'enc' + k }));
            });
            Object.keys(part.paiements).forEach(pid => {
                n += sameOp('annulation ' + pid, S, part, (X) => C.buildPaymentCancelOps(X, { ...base(9), paiementId: pid, motif: 'Erreur de saisie', releve }));
            });
            Object.keys(part.ajustements).forEach(aid => {
                ['valide', 'rejete'].forEach(decision => {
                    n += sameOp('correction ' + aid + ' ' + decision, S, part, (X) => C.buildAdjustmentValidationOps(X, { ...base(7), ajustementId: aid, decision, releve }));
                });
            });
        });
    }
    assert.ok(n > 1000, 'trop peu d\'opérations comparées : ' + n);
    console.log('    ' + n + ' opérations identiques');
});

test('donnée incohérente (affectation d\'un autre client) : le contrôle du solde la détecte', () => {
    let detected = 0, cases = 0;
    for (let seed = 1; seed <= 80; seed++) {
        const r = rng(5000 + seed);
        const { S, cids } = randomVillage(r, 6, 6);
        // Paiement de c0 affecté à une facture ouverte de c1 (interdit par les règles, possible avant elles).
        const pid = Object.keys(S.paiements).find(p => S.paiements[p].compteur_id === 'c0' && S.paiements[p].statut === 'valide');
        const fid = Object.keys(S.factures).find(f => S.factures[f].compteur_id === 'c1' && S.factures[f].reste_a_payer > 0);
        if (!pid || !fid || !cids.includes('c1')) continue;
        (S.affectations[pid] = S.affectations[pid] || {})[fid] = { facture_id: fid, cycle: fid.slice(0, 7), montant: 1, ordre: 9, date: iso(10), statut: 'valide' };
        const rb = C.buildSoldesRebuild(S, { paths: PATHS, now: iso(400) });
        Object.keys(rb.soldes).forEach(cid => { S.soldes[cid] = rb.soldes[cid]; });
        Object.keys(S.factures).forEach(f => Object.assign(S.factures[f], (({ montant_paye, reste_a_payer }) => ({ montant_paye, reste_a_payer }))(C.factureState(S, S.factures[f]))));
        cases++;
        const P = C.readOnlyState(scope(S, 'c1'));
        const diff = C.computeAccount(P, 'c1').arrieres !== C.computeAccount(C.readOnlyState(copy(S)), 'c1').arrieres;
        assert.ok(diff, 'cas de test : la lecture limitée doit différer');
        if (C.checkSoldes(P).length) detected++;
    }
    assert.ok(cases > 20, 'trop peu de cas : ' + cases);
    assert.strictEqual(detected, cases, 'écart non détecté');
    console.log('    ' + cases + ' cas détectés');
});

console.log('\n' + passed + ' réussi(s), ' + failed + ' échec(s)');
process.exit(failed ? 1 : 0);
