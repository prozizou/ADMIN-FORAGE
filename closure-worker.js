/**
 * closure-worker.js — v122 : calcul de la clôture mensuelle en arrière-plan.
 *
 * Même code comptable que la page (billing.js + compta.js, Compta.buildClosureOps) : seules les données
 * passent d'un fil à l'autre. Sur un téléphone modeste, le calcul pour ~400 clients figeait l'écran
 * 6,8 s (Suivi du 31/12) ; ici la page reste vivante pendant le calcul.
 *
 * Message reçu : { ledger, opts, ids } — opts = options de buildClosureOps sans la fonction newId ;
 * ids = identifiants d'audit préparés par la page (push Firebase), utilisés dans l'ordre.
 * Réponse : { ok: true, updates, keys, resume } ou { ok: false, message, metier }.
 * Aucune lecture ni écriture Firebase ici.
 */
/* global importScripts, Compta */
importScripts('billing.js', 'compta.js');

self.onmessage = function (event) {
    var data = event.data || {};
    try {
        var ids = (data.ids || []).slice();
        var opts = Object.assign({}, data.opts, {
            newId: function () {
                if (!ids.length) throw new Error('Identifiants d\'audit insuffisants pour la clôture.');
                return ids.shift();
            }
        });
        var out = Compta.buildClosureOps(data.ledger, opts);
        self.postMessage({ ok: true, updates: out.updates, keys: out.keys, resume: out.resume });
    } catch (e) {
        self.postMessage({ ok: false, message: String((e && e.message) || e), metier: !!(e && e.metier) });
    }
};
