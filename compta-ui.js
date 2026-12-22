/**
 * compta-ui.js — Liaison Firebase + fenêtres comptables (encaissement, migration)
 * ================================================================================
 * AUCUNE règle métier ici : tous les calculs et toutes les écritures viennent de compta.js
 * (window.Compta). Ce module :
 *   • charge / écoute le grand livre du forage (factures, paiements, affectations, ajustements, soldes),
 *   • relit l'état FRAIS juste avant chaque écriture, puis applique l'objet multi-chemins en UNE fois,
 *   • affiche la fenêtre de versement (montant reçu et reste des factures à payer),
 *   • pilote la migration comptable (aperçu, sauvegarde téléchargée, exécution unique).
 *
 * Usage (depuis un module ES qui importe le SDK Firebase) :
 *   ComptaUI.init({ db, ref, get, update, push, onValue, P, session, getUid, basePath, customerFactures })
 *   customerFactures (facultatif) : read() et watch(onSnapshot, onError, onPending),
 *   pour lire et écouter les seuls documents de facture du client consulté.
 *   customer (facultatif) : { id, query, orderByChild, equalTo } — relevé d'UN client : seuls ses
 *   paiements, ajustements, affectations et son solde sont lus (index compteur_id des règles).
 *   Contrôle à la réception : le calcul doit retrouver soldes/{id} et les montants enregistrés sur ses
 *   factures ; sinon (données incohérentes, index absent), repli automatique sur le grand livre complet.
 */
(function (root) {
    'use strict';
    var C = root.Compta;
    var fb = null;               // { db, ref, get, update, push, onValue }
    var paths = null;
    var customerFactures = null;
    var customer = null;         // { id, query, orderByChild, equalTo } : lecture limitée au client
    var customerFull = false;    // repli : grand livre complet (contrôle échoué ou requête refusée)
    var keepSubscriptionsOnResume = false;
    var ctx = { session: {}, getUid: function () { return null; } };
    var state = null;            // état comptable normalisé (dernier chargé)
    var migration = null;        // migration_comptable/v1 (ou null)
    var listeners = [];
    var ready = false;           // grand livre entièrement chargé
    // v106 — copie locale (page Statistiques) : { store, query, orderByChild, equalTo, startAt }
    var localCache = null;
    var delta = null;            // copie locale chargée : mise à jour ciblée des seuls clients modifiés

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]; });
    }
    function fcfa(n) { return (Math.round(Number(n) || 0)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' F'; }
    function cycleLabel(c) {
        if (!c) return '—';
        var p = String(c).split('-');
        var d = new Date(+p[0], +p[1] - 1, 1);
        var l = d.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
        return l.charAt(0).toUpperCase() + l.slice(1);
    }

    function user() {
        var s = ctx.session || {};
        return { uid: ctx.getUid() || 'inconnu', nom: s.nom || s.email || s.role || null, role: s.role || 'inconnu' };
    }
    function newId() { return fb.push(fb.ref(fb.db, paths.audit)).key; }
    function isDenied(err) { return !!err && (err.code === 'PERMISSION_DENIED' || /permission/i.test(String(err.message || err))); }

    function init(o) {
        fb = { db: o.db, ref: o.ref, get: o.get, update: o.update, push: o.push, onValue: o.onValue };
        ctx.session = o.session || {};
        ctx.getUid = o.getUid || ctx.getUid;
        paths = C.pathsFor(o.basePath || String(o.P.compteurs).replace(/\/compteurs$/, ''));
        customerFactures = o.customerFactures || null;
        customer = o.customer && o.customer.id && o.customer.query && o.customer.orderByChild && o.customer.equalTo ? o.customer : null;
        customerFull = false;
        var lc = o.localCache;
        localCache = lc && lc.store && lc.query && lc.orderByChild && lc.equalTo && lc.startAt ? lc : null;
        keepSubscriptionsOnResume = !!o.keepSubscriptionsOnResume;
        ensureStyle();
        return paths;
    }

    var Sync = function () { return root.AsuforSync || null; };
    /** get() protégé (délai maximal + nouvelles tentatives) quand sync.js est chargé. */
    function sget(r) { var y = Sync(); return y ? y.safeGet(fb.get, r) : fb.get(r); }

    // ── Lecture limitée à un client (relevé) ──
    function scoped() { return !!customer && !customerFull; }
    function snapOf(v) { return { exists: function () { return !!v && Object.keys(v).length > 0; }, val: function () { return v; } }; }
    /** Requête serveur : les seuls enregistrements de ce client (index compteur_id). */
    function customerQuery(n) { return customer.query(fb.ref(fb.db, paths[n]), customer.orderByChild('compteur_id'), customer.equalTo(customer.id)); }
    function soldeRef() { return fb.ref(fb.db, paths.soldes + '/' + customer.id); }
    function wrapSolde(snap) { var v = snap && snap.val(), o = {}; if (v != null) o[customer.id] = v; return snapOf(o); }
    function affRef(pid) { return fb.ref(fb.db, paths.affectations + '/' + pid); }
    /** Affectations des seuls paiements donnés (une petite lecture par paiement, 4 à la fois). */
    function readAffectations(pays, getFn) {
        var pids = Object.keys(pays || {}), out = {}, next = 0;
        function worker() {
            if (next >= pids.length) return Promise.resolve();
            var pid = pids[next++];
            return getFn(affRef(pid)).then(function (snap) { var v = snap.val(); if (v != null) out[pid] = v; return worker(); });
        }
        var workers = [];
        for (var i = 0; i < Math.min(4, pids.length); i++) workers.push(worker());
        return Promise.all(workers).then(function () { return snapOf(out); });
    }
    function readScoped(n, getFn, pays) {
        if (n === 'paiements' || n === 'ajustements') return getFn(customerQuery(n));
        if (n === 'soldes') return getFn(soldeRef()).then(wrapSolde);
        if (n === 'affectations') return (pays ? Promise.resolve(pays) : readScoped('paiements', getFn).then(function (s) { return s.val() || {}; }))
            .then(function (p) { return readAffectations(p, getFn); });
        return getFn(fb.ref(fb.db, nodePath(n)));
    }
    function readNode(n) {
        if (n === 'factures' && customerFactures) return customerFactures.read();
        return scoped() ? readScoped(n, sget) : sget(fb.ref(fb.db, nodePath(n)));
    }
    function logScope(msg, path) { try { if (root.AsuforMonitor) root.AsuforMonitor.log(msg, { path: path || '' }); } catch (_) {} }
    /**
     * Contrôle de la lecture limitée : le calcul du client doit retrouver son solde enregistré et les montants
     * enregistrés sur chacune de ses factures. Un écart signale une affectation ou une correction rattachée à
     * un autre client (donnée incohérente) : seule la lecture complète donne alors le même résultat qu'avant.
     * @returns {string|null} raison de l'écart
     */
    function scopeMismatch(S) { return accountMismatch(S, customer.id); }
    function accountMismatch(S, cid) {
        try {
            var acc = C.computeAccount(S, cid), c = C.soldeCache(acc), s = (S.soldes || {})[cid] || {};
            var r0 = function (v) { return Math.round(Number(v) || 0); };
            var bad = ['solde', 'arrieres', 'avance', 'total_facture', 'total_paye'].filter(function (k) { return r0(s[k]) !== r0(c[k]); });
            if (bad.length) return 'solde (' + bad.join(', ') + ')';
            for (var i = 0; i < acc.factures.length; i++) {
                var f = acc.factures[i], raw = S.factures[f.facture_id] || {};
                if (raw.montant_paye == null && raw.reste_a_payer == null) continue;
                if (r0(raw.montant_paye) !== r0(f.montant_paye) || r0(raw.reste_a_payer) !== r0(f.reste_a_payer)) return 'facture ' + f.facture_id;
            }
            return null;
        } catch (e) { return 'calcul impossible'; }
    }

    function readAll() {
        var names = ['factures', 'paiements', 'affectations', 'ajustements', 'soldes'];
        var pay = readNode('paiements');
        var reads = names.map(function (n) {
            if (n === 'paiements') return pay;
            if (n === 'affectations' && scoped()) return pay.then(function (s) { return readAffectations(s.val() || {}, sget); });
            return readNode(n);
        });
        return Promise.all(reads.concat([sget(fb.ref(fb.db, paths.migration + '/v1'))])).then(function (snaps) {
            var S = {};
            names.forEach(function (n, i) { S[n] = snaps[i].exists() ? snaps[i].val() : {}; });
            return { S: S, migration: snaps[names.length].exists() ? snaps[names.length].val() : null };
        });
    }
    /** Relit l'état comptable (celui du client en lecture limitée) et la migration depuis Firebase. */
    function reload() {
        if (delta) return reloadDelta();
        var wasScoped = scoped();
        return readAll().then(function (r) {
            // Avant une écriture, l'état frais du client est contrôlé lui aussi : un écart passe en lecture complète.
            var why = wasScoped && scopeMismatch(C.readOnlyState(r.S));
            if (why) { fallBackToFull(why); return readAll(); }
            return r;
        }).then(function (r) {
            state = C.readOnlyState(r.S); stateFrom = null;
            migration = r.migration;
            return state;
        });
    }

    // ── Écoute continue du grand livre : états loading / ready / degraded / error, avec reprise automatique ──
    var NODES = ['factures', 'paiements', 'affectations', 'ajustements', 'soldes', 'migration'];
    var live = { S: null, got: {}, failed: {}, attempts: {}, timers: {}, unsubs: {}, hydrate: null, on: false, start: 0, firstAt: {}, sized: false, checked: false };
    var lastInfo = { status: 'loading', failed: [] };

    function nodePath(n) { return n === 'migration' ? paths.migration + '/v1' : paths[n]; }
    function computeInfo() {
        var failed = NODES.filter(function (n) { return live.failed[n]; });
        var st = ready ? (failed.length ? 'degraded' : 'ready') : (failed.length ? 'error' : 'loading');
        return { status: st, failed: failed };
    }
    // v115 : l'état affiché n'est reconstruit que si une partie de la comptabilité a changé (une réception du
    // statut de migration, par exemple, ne recalcule plus tous les montants de la liste).
    var STATE_NODES = ['factures', 'paiements', 'affectations', 'ajustements', 'soldes'];
    var stateFrom = null;
    function fire(keepState) {
        var same = !!state && !!stateFrom && STATE_NODES.every(function (n) { return stateFrom[n] === live.S[n]; });
        if (!state || !(keepState || same)) state = C.readOnlyState(live.S);
        stateFrom = {}; STATE_NODES.forEach(function (n) { stateFrom[n] = live.S[n]; });
        // ready reste vrai une fois le grand livre reçu en entier : une panne ultérieure d'un nœud donne « degraded »
        // (les données affichées restent valables ; toute écriture relit l'état frais).
        if (NODES.every(function (n) { return live.got[n]; })) {
            // Lecture limitée au client : contrôlée une fois, à la première réception complète.
            if (scoped() && !live.checked) {
                live.checked = true;
                var why = scopeMismatch(state);
                if (why) { fallBackToFull(why); return; }
            }
            ready = true; scheduleSizeReport();
            scheduleSave();
        }
        lastInfo = computeInfo();
        listeners.forEach(function (f) { try { f(state, migration, ready, lastInfo); } catch (e) { console.error(e); } });
    }
    function setNode(n, snap) {
        if (n === 'migration') migration = snap.exists() ? snap.val() : null;
        else live.S[n] = snap.val() || {};
        if (!live.firstAt[n]) live.firstAt[n] = Date.now();
        live.got[n] = true; live.failed[n] = false; live.attempts[n] = 0;
    }
    function scheduleRetry(n) {
        clearTimeout(live.timers[n]);
        var k = live.attempts[n] = (live.attempts[n] || 0) + 1;
        var wait = Math.min(30000, 1500 * Math.pow(2, k - 1)) * (root.__ASUFOR_SYNC && root.__ASUFOR_SYNC.fast ? 0.02 : 1);
        live.timers[n] = setTimeout(function () { attach(n); }, wait);
    }
    // Affectations du client : une écoute par paiement du client, suivie au fil de ses paiements.
    var aff = { subs: {}, vals: {}, got: {}, pids: null, on: false };
    function stopAffectations() {
        var old = aff;
        aff = { subs: {}, vals: {}, got: {}, pids: null, on: false };
        Object.keys(old.subs).forEach(function (pid) { try { old.subs[pid](); } catch (_) {} });
    }
    function affComplete() { return !!aff.pids && aff.pids.every(function (pid) { return aff.got[pid]; }); }
    function emitAffectations() { setNode('affectations', snapOf(Object.assign({}, aff.vals))); }
    function syncAffectations(onErr) {
        if (!aff.on || !live.got.paiements) return;
        var gen = aff, pids = Object.keys(live.S.paiements || {});
        aff.pids = pids;
        Object.keys(aff.subs).forEach(function (pid) {
            if (pids.indexOf(pid) >= 0) return;
            try { aff.subs[pid](); } catch (_) {}
            delete aff.subs[pid]; delete aff.vals[pid]; delete aff.got[pid];
        });
        pids.forEach(function (pid) {
            if (aff.subs[pid]) return;
            aff.subs[pid] = fb.onValue(affRef(pid), function (snap) {
                if (aff !== gen || gen.pids.indexOf(pid) < 0) return;
                var v = snap.val();
                if (v != null) gen.vals[pid] = v; else delete gen.vals[pid];
                gen.got[pid] = true;
                if (affComplete()) { emitAffectations(); fire(); }
            }, function (err) { if (aff === gen) (onErr || gen.onErr)(err); });
        });
    }
    function attachScoped(n, onSnapshot, onErr) {
        if (n === 'paiements') return fb.onValue(customerQuery(n), function (snap) {
            setNode(n, snap);
            syncAffectations();
            // Nouveau paiement : on attend ses affectations avant d'afficher (pas d'avance fantôme).
            if (affComplete()) { emitAffectations(); fire(); } else if (!aff.on) fire();
        }, onErr);
        if (n === 'ajustements') return fb.onValue(customerQuery(n), onSnapshot, onErr);
        if (n === 'soldes') return fb.onValue(soldeRef(), function (snap) { onSnapshot(wrapSolde(snap)); }, onErr);
        if (n === 'affectations') {
            stopAffectations();
            var gen = aff;
            gen.on = true; gen.onErr = onErr;
            syncAffectations();
            if (affComplete()) { emitAffectations(); fire(); }
            return function () { if (aff === gen) stopAffectations(); };
        }
        return fb.onValue(fb.ref(fb.db, nodePath(n)), onSnapshot, onErr);
    }
    /** Écart constaté en lecture limitée : on repasse au grand livre complet (comportement d'avant). */
    function fallBackToFull(why) {
        if (!customer || customerFull) return;
        customerFull = true;
        logScope('Relevé : écart en lecture limitée au client (' + why + '), lecture complète', 'compta (client ' + customer.id + ')');
        stopAffectations();
        if (!live.on) return;
        ready = false;
        ['paiements', 'affectations', 'ajustements', 'soldes'].forEach(function (n) { live.got[n] = false; attach(n); });
        lastInfo = computeInfo();
        armHydrate();
    }
    function attach(n) {
        clearTimeout(live.timers[n]);
        var un;
        var onErr = function (err) {
            console.error('[Compta] lecture ' + n + ' :', err && err.code);
            live.failed[n] = true; fire(); scheduleRetry(n);
        };
        try {
            var onSnapshot = function (snap) { setNode(n, snap); fire(); };
            // Copie locale : factures, paiements, affectations et ajustements viennent de la copie + lectures
            // ciblées ; seuls les soldes (≈ 8 % du volume) sont écoutés en entier, ils signalent les clients modifiés.
            if (delta && DELTA_NODES[n]) { live.got[n] = true; live.failed[n] = false; return; }
            if (delta && n === 'soldes') un = fb.onValue(fb.ref(fb.db, paths.soldes), onSoldesDelta, onErr);
            else if (n === 'factures' && customerFactures) un = customerFactures.watch(onSnapshot, onErr, function () { live.got[n] = false; ready = false; fire(); });
            else if (scoped()) un = attachScoped(n, onSnapshot, onErr);
            else un = fb.onValue(fb.ref(fb.db, nodePath(n)), onSnapshot, onErr);
        } catch (e) { onErr(e); return; }
        var y = Sync();
        if (y) y.track('compta:' + n, un); else { if (live.unsubs[n]) { try { live.unsubs[n](); } catch (_) {} } live.unsubs[n] = un; }
    }
    /**
     * Filet de sécurité : si un nœud n'a toujours rien reçu, lecture directe protégée.
     * ⚠️ Une lecture lancée pendant que l'écoute du même nœud télécharge encore RETÉLÉCHARGE tout
     * le nœud (le SDK n'a pas encore de copie complète) : en 3G, le Suivi technique montrait la
     * comptabilité téléchargée deux fois. On attend donc longtemps (20 s), on ne déclenche jamais
     * hors connexion (la reconnexion relance l'écoute), et on le signale pour mesurer les vrais cas.
     */
    // v100 (Suivi technique : comptabilité de ~1 Mo, 62 s au lieu de 19 s en 3G) : la lecture de secours
    // d'un gros nœud n'a plus de limite de 9 s ni de nouvel essai — en 3G, 450 Ko n'arrivent pas en 9 s :
    // la lecture échouait, était relancée, et chaque essai retéléchargeait tout le nœud.
    function hydrateOpts() {
        var t = root.__ASUFOR_SYNC || {};
        return { timeout: t.hydrateTimeout != null ? t.hydrateTimeout : (t.timeout != null ? t.timeout : 90000), retries: t.retries != null ? t.retries : 0 };
    }
    function readNodeForHydrate(n) {
        if (n === 'factures' && customerFactures) return customerFactures.read();
        var y = Sync();
        var getFn = function (r) { return y ? y.safeGet(fb.get, r, hydrateOpts()) : fb.get(r); };
        if (scoped()) return readScoped(n, getFn, live.got.paiements ? live.S.paiements : null);
        return getFn(fb.ref(fb.db, nodePath(n)));
    }
    function hydrateMissing() {
        var missing = NODES.filter(function (n) { return !live.got[n]; });
        if (missing.length) {
            try { if (root.AsuforMonitor) root.AsuforMonitor.log('Comptabilité : écoute sans réponse, lecture de secours', { path: missing.join(',') }); } catch (_) {}
        }
        missing.forEach(function (n) {
            readNodeForHydrate(n).then(function (snap) {
                if (live.got[n]) return;
                setNode(n, snap); fire();
            }, function () { live.failed[n] = true; fire(); });
        });
    }
    /**
     * Suivi technique : taille réelle de la comptabilité reçue (une fois par page, à la première réception
     * complète). Pour chaque nœud : poids approximatif (JSON), nombre d'éléments et délai de réception.
     * Mesuré 2 s après la réception pour ne pas gêner l'affichage.
     */
    function scheduleSizeReport() {
        if (live.sized || !root.AsuforMonitor) return;
        live.sized = true;
        // v115 : une partie mesurée par tâche (avant : ~1 Mo converti en texte d'un seul coup, écran figé).
        var fmtKo = function (b) { return Math.max(1, Math.round(b / 1024)).toLocaleString('fr-FR') + ' Ko'; };
        var fmtS = function (ms) { return (ms / 1000).toFixed(1).replace('.', ',') + ' s'; };
        var total = 0, parts = [], i = 0;
        function step() {
            try {
                if (i < NODES.length) {
                    var n = NODES[i++];
                    var v = n === 'migration' ? migration : (live.S && live.S[n]);
                    var b = 0, c = 0;
                    // v118 : poids repris du texte de la copie locale quand il correspond encore aux données
                    // (avant : chaque partie, ~450 Ko, reconvertie en texte : deux blocages 5 s après l'ouverture).
                    var known = live.bytes && live.bytes[n];
                    try { b = known && known.of === v ? known.len : (v ? JSON.stringify(v).length : 0); c = v && typeof v === 'object' ? Object.keys(v).length : 0; } catch (_) {}
                    total += b;
                    var at = live.firstAt[n] ? live.firstAt[n] - live.start : null;
                    parts.push(n + ' ' + fmtKo(b) + ' (' + c.toLocaleString('fr-FR') + ' él.' + (at != null ? ', ' + fmtS(at) : '') + ')');
                    setTimeout(step, 50);
                    return;
                }
                var last = Math.max.apply(null, NODES.map(function (n) { return live.firstAt[n] || live.start; })) - live.start;
                root.AsuforMonitor.log('Taille comptabilité : ' + fmtKo(total) + ' — ' + parts.join(' · '),
                    { path: 'compta' + (scoped() ? ' (client seulement)' : customerFactures ? ' (factures du client seulement)' : delta ? ' (copie locale)' : ''), dur: last });
            } catch (_) { /* jamais bloquant */ }
        }
        setTimeout(step, 2000);
    }

    // ─────────────────────────────────────────────────────────────
    // v106 — Copie locale de la comptabilité (page Statistiques)
    // ─────────────────────────────────────────────────────────────
    // Chaque opération comptable (compta.js) incrémente soldes/{client}.rev — les règles l'exigent — :
    // un rev différent de celui de la copie désigne exactement les clients à relire. Seule la résolution
    // technique d'un problème (secrétaire) modifie une facture sans toucher au solde : elle est captée par
    // l'écoute des factures modifiées récemment (updated_at). Un client relu est contrôlé (calcul = solde
    // enregistré) ; au moindre écart, ou si trop de clients ont changé (clôture), relecture complète.
    var DELTA_NODES = { factures: 1, paiements: 1, affectations: 1, ajustements: 1 };
    var DELTA_MAX_CLIENTS = 40;
    var CACHE_FORMAT = 2;
    // v115 : copie enregistrée par partie (une clé par nœud + une fiche « meta » avec soldes et date). Lecture en
    // plusieurs tâches courtes ; à l'enregistrement, seules les parties modifiées sont réécrites (le plus souvent :
    // la fiche meta seule, ~80 Ko au lieu de ~1,1 Mo). Chaque partie porte la date de son écriture, contrôlée
    // à la lecture : une copie incohérente est ignorée (lecture complète, comme sans copie).
    var CACHE_PARTS = ['factures', 'paiements', 'affectations', 'ajustements'];
    function partKey(n) { return cacheKey() + '#' + n; }
    function useLocalCache() { return !!localCache && !customer && !customerFactures; }
    function cacheKey() { return 'compta:' + paths.factures.replace(/\/factures$/, ''); }
    function monitorLog(msg, path, dur) { try { if (root.AsuforMonitor) root.AsuforMonitor.log(msg, { path: path || 'compta (copie locale)', dur: dur }); } catch (_) {} }

    function readCopy() {
        var st = localCache.store, keys = [cacheKey()].concat(CACHE_PARTS.map(partKey));
        if (st.loadMany) return st.loadMany(keys);
        return Promise.all(keys.map(function (k) { return st.load(k); }));
    }
    function loadLocal() {
        return Promise.resolve().then(readCopy).then(function (got) {
            var c = got && got[0];
            if (!c || !c.savedAt || !live.on) return;
            live.saved = {}; live.savedGen = {};
            if (c.v === CACHE_FORMAT) {
                var parts = {}, bytes = {};
                for (var i = 0; i < CACHE_PARTS.length; i++) {
                    var n = CACHE_PARTS[i], part = got[i + 1];
                    if (!part || !c.parts || part.gen !== c.parts[n] || typeof part.json !== 'string') return;
                    var data = null;
                    try { data = JSON.parse(part.json); } catch (_) { return; }
                    if (!data || typeof data !== 'object') return;
                    parts[n] = data;
                    bytes[n] = part.json.length;
                }
                var soldes = {};
                try { soldes = typeof c.soldes === 'string' ? JSON.parse(c.soldes) : (c.soldes || {}); } catch (_) { return; }
                live.S = { factures: parts.factures, paiements: parts.paiements, affectations: parts.affectations, ajustements: parts.ajustements, soldes: soldes };
                CACHE_PARTS.forEach(function (n) { live.saved[n] = parts[n]; live.savedGen[n] = c.parts[n]; });
                live.bytes = { soldes: { of: soldes, len: typeof c.soldes === 'string' ? c.soldes.length : 0 } };
                CACHE_PARTS.forEach(function (n) { live.bytes[n] = { of: parts[n], len: bytes[n] }; });
                if (!live.bytes.soldes.len) delete live.bytes.soldes;
            } else if (c.v === 1 && c.S) {                // copie enregistrée avant la v115 : reprise, réécrite par partie
                live.S = { factures: c.S.factures || {}, paiements: c.S.paiements || {}, affectations: c.S.affectations || {}, ajustements: c.S.ajustements || {}, soldes: c.S.soldes || {} };
            } else return;
            migration = c.migration || null;
            // Marge de 24 h sur « modifié depuis » : horloges des téléphones pas toujours à l'heure.
            delta = { savedAt: c.savedAt, synced: false, since: new Date(Date.parse(c.savedAt) - 864e5).toISOString(), pending: null, busy: false, waiters: [], t0: Date.now(), reported: false, recentFailed: false };
            var now = Date.now();
            NODES.forEach(function (n) { live.got[n] = true; live.failed[n] = false; live.firstAt[n] = now; });
            fire();                                   // montants affichés tout de suite (copie locale)
        }).catch(function () { delta = null; });
    }
    function scheduleSave() {
        if (!useLocalCache() || !ready) return;
        // v113 : la copie qui vient d'être lue n'est réenregistrée qu'une fois confirmée par le serveur
        // (avant : réécrite telle quelle 3 s après l'ouverture — 1 Mo recopié — avec une date trompeuse hors connexion).
        if (delta && !delta.synced) return;
        clearTimeout(live.saveT);
        live.saveT = setTimeout(function () {
            if (!ready || !live.S) return;
            var S = live.S, st = localCache.store, gen = new Date().toISOString();
            var saved = live.saved || {}, savedGen = live.savedGen || {};
            if (!st.saveMany) {                            // magasin sans écriture groupée : ancien format, d'un bloc
                st.save(cacheKey(), { v: 1, savedAt: gen, migration: migration,
                    S: { factures: S.factures, paiements: S.paiements, affectations: S.affectations, ajustements: S.ajustements, soldes: S.soldes } });
                return;
            }
            var meta = { v: CACHE_FORMAT, savedAt: gen, migration: migration, soldes: JSON.stringify(S.soldes), parts: {} }, entries = {}, wrote = {};
            live.bytes = live.bytes || {}; live.bytes.soldes = { of: S.soldes, len: meta.soldes.length };
            CACHE_PARTS.forEach(function (n) {
                if (saved[n] === S[n] && savedGen[n]) { meta.parts[n] = savedGen[n]; return; }
                // Texte JSON : relu bien plus vite qu'un millier d'objets recopiés un à un par le navigateur.
                var json = JSON.stringify(S[n]);
                entries[partKey(n)] = { gen: gen, json: json };
                live.bytes = live.bytes || {}; live.bytes[n] = { of: S[n], len: json.length };
                meta.parts[n] = gen; wrote[n] = S[n];
            });
            entries[cacheKey()] = meta;
            st.saveMany(entries).then(function (ok) {
                if (!ok) return;
                live.saved = Object.assign({}, live.saved, wrote);
                live.savedGen = Object.assign({}, live.savedGen);
                Object.keys(wrote).forEach(function (n) { live.savedGen[n] = gen; });
            });
        }, (root.__ASUFOR_SYNC && root.__ASUFOR_SYNC.cacheSave != null) ? root.__ASUFOR_SYNC.cacheSave : 3000);
    }
    function deltaGet(r) { var y = Sync(); return y ? y.safeGet(fb.get, r, hydrateOpts()) : fb.get(r); }
    function clientQuery(n, cid) { return localCache.query(fb.ref(fb.db, paths[n]), localCache.orderByChild('compteur_id'), localCache.equalTo(cid)); }
    /** Tous les enregistrements d'UN client (index compteur_id) et les affectations de ses paiements. */
    function readClient(cid) {
        return Promise.all([deltaGet(clientQuery('factures', cid)), deltaGet(clientQuery('paiements', cid)), deltaGet(clientQuery('ajustements', cid))]).then(function (r) {
            var pays = r[1].val() || {};
            return readAffectations(pays, deltaGet).then(function (a) {
                return { factures: r[0].val() || {}, paiements: pays, ajustements: r[2].val() || {}, affectations: a.val() || {} };
            });
        });
    }
    function mapLimit(list, n, fn) {
        var out = new Array(list.length), next = 0;
        function worker() { if (next >= list.length) return Promise.resolve(); var i = next++; return fn(list[i]).then(function (v) { out[i] = v; return worker(); }); }
        var ws = [];
        for (var i = 0; i < Math.min(n, list.length); i++) ws.push(worker());
        return Promise.all(ws).then(function () { return out; });
    }
    /** Remplace dans la copie TOUT ce qui concerne ce client par ce qui vient d'être relu. */
    function mergeClient(cid, sl) {
        var S = live.S, oldPids = Object.keys(S.paiements).filter(function (pid) { return S.paiements[pid] && S.paiements[pid].compteur_id === cid; });
        ['factures', 'paiements', 'ajustements'].forEach(function (n) {
            var m = Object.assign({}, S[n]);
            Object.keys(m).forEach(function (k) { if (m[k] && m[k].compteur_id === cid) delete m[k]; });
            S[n] = Object.assign(m, sl[n]);
        });
        var a = Object.assign({}, S.affectations);
        oldPids.forEach(function (pid) { delete a[pid]; });
        S.affectations = Object.assign(a, sl.affectations);
    }
    function fullRefresh(why) {
        monitorLog('Comptabilité (copie locale) : relecture complète — ' + why);
        var names = ['factures', 'paiements', 'affectations', 'ajustements'];
        return Promise.all(names.map(function (n) { return deltaGet(fb.ref(fb.db, nodePath(n))); })).then(function (snaps) {
            names.forEach(function (n, i) { live.S[n] = snaps[i].val() || {}; });
        });
    }
    function applySoldesDelta(next) {
        var old = live.S.soldes || {};
        var all = Object.keys(next).concat(Object.keys(old).filter(function (cid) { return !(cid in next); }));
        var changed = all.filter(function (cid) { var a = old[cid], b = next[cid]; return !a || !b || Number(a.rev) !== Number(b.rev); });
        var work;
        if (!changed.length) work = Promise.resolve();
        else if (changed.length > DELTA_MAX_CLIENTS) work = fullRefresh(changed.length + ' clients modifiés');
        else work = mapLimit(changed, 4, readClient).then(function (slices) {
            changed.forEach(function (cid, i) { mergeClient(cid, slices[i]); });
            var S = C.readOnlyState(Object.assign({}, live.S, { soldes: next })), bad = null;
            for (var i = 0; i < changed.length && !bad; i++) { var why = accountMismatch(S, changed[i]); if (why) bad = changed[i] + ' : ' + why; }
            // Un solde plus récent est déjà arrivé : le prochain passage relira et contrôlera ce client.
            if (bad && !delta.pending) return fullRefresh('écart ' + bad);
        });
        return work.then(function () {
            live.S.soldes = next;
            delta.synced = true;
            live.got.soldes = true; live.failed.soldes = false; live.attempts.soldes = 0;
            // v115 : aucun client modifié → mêmes montants : l'état affiché est gardé (pas de recalcul de toute la liste).
            fire(!changed.length && state && state.soldes !== undefined); scheduleSave();
            if (!delta.reported) {
                delta.reported = true;
                var ms = Date.now() - delta.t0;
                monitorLog('Comptabilité (copie locale) : ' + changed.length + ' client(s) mis à jour en ' + (ms / 1000).toFixed(1).replace('.', ',') + ' s', null, ms);
            }
        });
    }
    function onSoldesDelta(snap) {
        if (!delta) return;
        delta.pending = snap.val() || {};
        pumpDelta();
    }
    function pumpDelta() {
        if (!delta || delta.busy) return;
        if (!delta.pending) { var w = delta.waiters; delta.waiters = []; w.forEach(function (f) { f(); }); return; }
        var next = delta.pending;
        delta.pending = null; delta.busy = true;
        applySoldesDelta(next).then(null, function (err) {
            console.error('[Compta] mise à jour de la copie locale :', err && (err.code || err.message));
            live.failed.soldes = true; fire(); scheduleRetry('soldes');
        }).then(function () { delta.busy = false; pumpDelta(); });
    }
    function whenDeltaIdle() {
        return new Promise(function (resolve) { if (!delta.busy && !delta.pending) resolve(); else delta.waiters.push(resolve); });
    }
    /** Avant une écriture : soldes frais, clients modifiés relus, puis état à jour. */
    function reloadDelta() {
        return deltaGet(fb.ref(fb.db, paths.soldes)).then(function (snap) {
            delta.pending = snap.val() || {};
            pumpDelta();
            return whenDeltaIdle();
        }).then(function () { state = C.readOnlyState(live.S); stateFrom = null; return state; });
    }
    /** Factures modifiées sans changement de solde (résolution d'un problème) : écoute des récentes. */
    function attachRecent() {
        var q = localCache.query(fb.ref(fb.db, paths.factures), localCache.orderByChild('updated_at'), localCache.startAt(delta.since));
        var un = fb.onValue(q, function (snap) {
            delta.recentFailed = false;
            var v = snap.val();
            if (!v || !Object.keys(v).length) return;
            // v115 : ces factures récentes sont presque toujours déjà dans la copie à l'identique : on ne recalcule
            // (toute la liste) que si l'une d'elles a vraiment changé.
            var cur = live.S.factures || {};
            var diff = Object.keys(v).filter(function (fid) { return JSON.stringify(cur[fid]) !== JSON.stringify(v[fid]); });
            if (!diff.length) return;
            var next = Object.assign({}, cur);
            diff.forEach(function (fid) { next[fid] = v[fid]; });
            live.S.factures = next;
            fire(); scheduleSave();
        }, function (err) { delta.recentFailed = true; console.error('[Compta] factures récentes :', err && err.code); });
        var y = Sync();
        if (y) y.track('compta:factures-recentes', un); else { if (live.unsubRecent) { try { live.unsubRecent(); } catch (_) {} } live.unsubRecent = un; }
    }

    function subscribe(cb) {
        if (cb) {
            listeners.push(cb);
            if (live.on) { try { cb(state || C.emptyState(), migration, ready, lastInfo); } catch (e) { console.error(e); } }
        }
        if (live.on) return;
        live.on = true;
        live.start = Date.now();
        live.S = C.emptyState();
        var y = Sync();
        if (y) y.onResync(function (why) {
            var force = why === 'reconnect' || why === 'pageshow-bfcache' || why === 'visible' || why === 'loader-retry' || why === 'badge';
            if (keepSubscriptionsOnResume && y._state.connected === true && lastInfo.status === 'ready' && (why === 'visible' || why === 'pageshow-bfcache')) force = false;
            return restart(force);
        });
        if (!useLocalCache()) { NODES.forEach(attach); armHydrate(); return; }
        live.loadingCache = true;
        loadLocal().then(function () {
            live.loadingCache = false;
            if (!live.on) return;
            NODES.forEach(attach);
            if (delta) attachRecent();
            armHydrate();
        });
    }
    /**
     * v100 : tant que la connexion est ACTIVE, une écoute sans réponse est presque toujours une écoute qui
     * TÉLÉCHARGE encore (1 Mo en 3G : 12 à 60 s). Une lecture de secours à ce moment redemandait tout en
     * parallèle et doublait le téléchargement. Connexion active : on attend jusqu'à 2 min (vraie écoute
     * bloquée seulement) ; état de connexion inconnu (sans sync.js) : 20 s comme avant ; hors ligne : jamais.
     */
    function armHydrate() {
        clearTimeout(live.hydrate);
        var t = root.__ASUFOR_SYNC || {};
        var ms = t.hydrate || 20000;
        var connectedMs = t.hydrateConnected != null ? t.hydrateConnected : (t.hydrate != null ? t.hydrate : 120000);
        var armedAt = Date.now();
        live.hydrate = setTimeout(function tick() {
            if (ready || !live.on) return;
            var y = Sync();
            // Hors connexion : une lecture échouerait aussi ; on réessaie plus tard (la reconnexion relance l'écoute).
            if (y && y._state && y._state.connected === false) { live.hydrate = setTimeout(tick, 2000); return; }
            if (y && y._state && y._state.connected === true) {
                var left = connectedMs - (Date.now() - armedAt);
                if (left > 0) { live.hydrate = setTimeout(tick, Math.min(left, 5000)); return; }
            }
            hydrateMissing();
        }, ms);
    }
    /**
     * Relance l'écoute : nœuds en échec ou jamais reçus toujours ; tous les nœuds si `force` (retour d'arrière-plan,
     * reconnexion) pour éviter les listeners zombies. L'état affiché n'est jamais vidé.
     */
    function restart(force) {
        if (!live.on || live.loadingCache) return Promise.resolve();
        NODES.forEach(function (n) { if (force || live.failed[n] || !live.got[n]) attach(n); });
        if (delta && (force || delta.recentFailed)) attachRecent();
        // Pas de lecture immédiate en plus de l'écoute relancée (double téléchargement) : filet réarmé.
        if (!ready) armHydrate();
        return Promise.resolve();
    }
    function retry() { return restart(true); }
    function getStatus() { return lastInfo; }
    /** Copie du téléphone en cours d'utilisation : { savedAt, synced } (synced = confirmée par le serveur), sinon null. */
    function localCopy() { return delta ? { savedAt: delta.savedAt, synced: !!delta.synced } : null; }

    function getState() { return state || C.emptyState(); }
    function isReady() { return ready; }
    function getMigration() { return migration; }
    function isMigrated() { return !!(migration && migration.statut === 'terminee'); }
    function canCollect() { var r = (ctx.session || {}).role; return r === 'président' || r === 'trésorier'; }
    function isPresident() { return (ctx.session || {}).role === 'président'; }

    /**
     * Exécute une opération comptable : relit l'état frais, construit les écritures avec compta.js,
     * les applique en une fois. build(S) doit renvoyer { updates, ... }.
     */
    /**
     * v113 (Suivi : écran figé à l'encaissement) : les opérations d'UN client sont construites sur l'état réduit
     * à ce client (Compta.clientState) — mêmes écritures, sans recopier toute la comptabilité du village.
     */
    function forClient(S, cid) { return cid && C.clientState ? C.clientState(S, cid) : S; }
    function paymentClient(S, pid) { var p = (S.paiements || {})[pid]; return p ? p.compteur_id : null; }
    function run(build) {
        return reload().then(function (S) {
            var r = build(S, { paths: paths, user: user(), now: new Date().toISOString(), newId: newId });
            if (!r || !r.updates || !Object.keys(r.updates).length) return r;
            return fb.update(fb.ref(fb.db), r.updates).then(function () { return reload().then(function () { return r; }); });
        }).catch(function (err) {
            if (isDenied(err)) {
                var e = new Error("Opération refusée : droits insuffisants, ou les données de ce client viennent d'être modifiées par un autre utilisateur. Rechargez puis réessayez.");
                e.cause = err; throw e;
            }
            throw err;
        });
    }

    // ─────────────────────────────────────────────────────────────
    // Styles & fenêtre modale générique
    // ─────────────────────────────────────────────────────────────
    function ensureStyle() {
        if (typeof document === 'undefined' || document.getElementById('compta-ui-style')) return;
        var st = document.createElement('style');
        st.id = 'compta-ui-style';
        st.textContent = [
            '.cui-ov{position:fixed;inset:0;z-index:100000;background:rgba(15,23,42,.55);display:flex;align-items:flex-end;justify-content:center;padding:12px;font-family:inherit}',
            '@media(min-width:600px){.cui-ov{align-items:center}}',
            '.cui-box{background:var(--surface,#fff);color:var(--text-main,#0f172a);width:100%;max-width:460px;max-height:92vh;overflow:auto;border-radius:18px;padding:20px;box-shadow:0 20px 50px rgba(0,0,0,.3)}',
            '.cui-box h3{margin:0 0 4px;font-size:1.1rem}',
            '.cui-sub{color:var(--text-sub,#64748b);font-size:.85rem;margin:0 0 14px}',
            '.cui-box label{display:block;font-size:.8rem;font-weight:600;color:var(--text-sub,#475569);margin:10px 0 4px}',
            '.cui-box input,.cui-box select,.cui-box textarea{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid var(--border,#cbd5e1);border-radius:10px;font-size:1rem;background:var(--surface,#fff);color:inherit}',
            '.cui-row{display:flex;gap:10px}.cui-row>div{flex:1}',
            '.cui-due{display:grid;grid-template-columns:1fr auto;gap:4px 12px;font-size:.88rem;background:var(--bg,#f1f5f9);border-radius:12px;padding:10px 12px;margin-bottom:6px}',
            '.cui-due b{text-align:right}',
            '.cui-prev{margin-top:12px;border:1px dashed var(--border,#cbd5e1);border-radius:12px;padding:10px 12px;font-size:.86rem}',
            '.cui-prev ul{margin:6px 0;padding-left:18px}',
            '.cui-prev .ok{color:#15803d;font-weight:600}.cui-prev .warn{color:#b45309;font-weight:600}',
            '.cui-err{color:#b91c1c;font-size:.86rem;min-height:1.2em;margin-top:8px}',
            '.cui-act{display:flex;gap:10px;margin-top:14px}',
            '.cui-act button{flex:1;padding:13px;border-radius:12px;border:0;font-size:.98rem;font-weight:600;cursor:pointer}',
            '.cui-primary{background:#0439a0;color:#fff}.cui-primary:disabled{opacity:.55;cursor:wait}',
            '.cui-ghost{background:var(--bg,#e2e8f0);color:inherit}',
            '.cui-banner{display:flex;gap:10px;align-items:center;background:#fff7ed;border:1px solid #fdba74;color:#9a3412;border-radius:12px;padding:10px 12px;margin:10px 0;font-size:.88rem}',
            '.cui-banner button{margin-left:auto;background:#c2410c;color:#fff;border:0;border-radius:10px;padding:8px 12px;font-weight:600;cursor:pointer}'
        ].join('\n');
        document.head.appendChild(st);
    }

    function modal(html) {
        var ov = document.createElement('div');
        ov.className = 'cui-ov';
        ov.setAttribute('role', 'dialog');
        ov.setAttribute('aria-modal', 'true');
        ov.innerHTML = '<div class="cui-box">' + html + '</div>';
        document.body.appendChild(ov);
        ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
        function close() { if (ov.parentNode) ov.parentNode.removeChild(ov); }
        return { el: ov, close: close, q: function (s) { return ov.querySelector(s); } };
    }

    function defaultRecu() {
        var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
        return 'R' + String(d.getFullYear()).slice(2) + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
    }

    // ─────────────────────────────────────────────────────────────
    // Fenêtre d'encaissement
    // ─────────────────────────────────────────────────────────────
    /**
     * @param {object} o - { compteurId, releve (relevé courant ou null), client, numero, recuUrl(pid), onDone(result) }
     */
    // Le relevé par tranches ne demande que la somme effectivement reçue.
    function openInstallmentDialog(o) {
        var du = C.invoiceAmountDue(getState(), o.compteurId, o.releve);
        var pid = newId();
        var receipt = defaultRecu() + '-' + pid.slice(-6);
        var saving = false;
        // v112 : avec des arriérés, on choisit le mois à payer (ou tous les mois, les plus anciens d'abord).
        var choices = monthChoices(du);
        var m = modal(
            '<h3>Ajouter un versement</h3>' +
            (choices.length > 1 ? '<label for="cui-cible">Mois à payer</label><select id="cui-cible">' +
                choices.map(function (c) { return '<option value="' + esc(c.value) + '">' + esc(c.label) + '</option>'; }).join('') + '</select>' : '') +
            '<label for="cui-montant">Montant à encaisser (FCFA)</label>' +
            '<input id="cui-montant" type="number" inputmode="numeric" min="1" step="1" max="' + du.total_du + '" aria-describedby="cui-prev" autocomplete="off">' +
            '<p class="cui-remaining" id="cui-prev" role="status" aria-live="polite"></p>' +
            '<div class="cui-err" id="cui-err" role="alert"></div>' +
            '<div class="cui-act"><button type="button" class="cui-ghost" id="cui-cancel">Retour</button><button type="button" class="cui-primary" id="cui-ok">Enregistrer</button></div>'
        );
        function cible() { var el = m.q('#cui-cible'); return el ? el.value : 'tous'; }
        function dueFor(d, value) { var c = monthChoices(d).filter(function (x) { return x.value === value; })[0]; return c ? c.due : 0; }
        function values(amount) { var v = { compteurId: o.compteurId, releve: o.releve, client: o.client, montant: amount, mode: 'autre', numero_recu: receipt, reference: null, source: 'versement', paiementId: pid }; if (cible() !== 'tous') v.cible = cible(); return v; }
        function check(amount, due) {
            if (!Number.isInteger(amount) || amount <= 0) throw new Error('Saisissez un montant entier supérieur à 0.');
            if (amount > due) throw new Error('Le montant dépasse la somme à payer (' + fcfa(due) + ').');
        }
        function remaining(result) {
            return C.accountAmountDue(result.apres,o.releve).total_du;
        }
        function preview() {
            var amount = Number(m.q('#cui-montant').value);
            m.q('#cui-err').textContent = '';
            var due = dueFor(du, cible());
            m.q('#cui-montant').max = due;
            m.q('#cui-prev').textContent = (cible() === 'tous' ? 'Montant à payer : ' : 'Reste de ce mois : ') + fcfa(due);
            if (m.q('#cui-montant').value === '') return;
            try {
                check(amount, due);
                var result = C.buildInvoicePaymentOps(forClient(getState(), o.compteurId), Object.assign({}, values(amount), {
                    paths: paths, user: user(), now: new Date().toISOString(), newId: function () { return 'apercu'; }
                }));
                m.q('#cui-prev').textContent = (cible() === 'tous' ? '' : 'Reste de ce mois : ' + fcfa(due) + ' · ') + 'Après ce versement : ' + fcfa(remaining(result));
            } catch (error) { m.q('#cui-err').textContent = error.message; }
        }
        m.q('#cui-montant').addEventListener('input', preview);
        if (m.q('#cui-cible')) m.q('#cui-cible').addEventListener('change', function () {
            // Un mois choisi : son reste est proposé (modifiable pour un paiement partiel).
            m.q('#cui-montant').value = cible() === 'tous' ? '' : String(dueFor(du, cible()));
            preview();
        });
        m.q('#cui-cancel').addEventListener('click', m.close);
        // Une fermeture involontaire pendant l'enregistrement ne doit pas inviter à ressaisir le paiement.
        m.el.addEventListener('click', function (event) { if (saving && event.target === m.el) event.stopImmediatePropagation(); }, true);
        m.q('#cui-ok').addEventListener('click', function () {
            if (saving) return;
            var amount = Number(m.q('#cui-montant').value);
            try { check(amount, dueFor(du, cible())); } catch (error) { m.q('#cui-err').textContent = error.message; return; }
            saving = true;
            m.q('#cui-ok').disabled = true; m.q('#cui-cancel').disabled = true; m.q('#cui-montant').disabled = true;
            if (m.q('#cui-cible')) m.q('#cui-cible').disabled = true;
            m.q('#cui-err').textContent = '';
            run(function (S, base) {
                // Après une coupure, réessayer ce même formulaire ne crée pas un second versement.
                var existing = S.paiements[pid];
                // v118 : contrôle du montant sur l'état du client seul, comme les écritures (avant : index de
                // toute la comptabilité du village reconstruit pendant l'appui sur « Valider »).
                var CS = forClient(S, o.compteurId);
                if (existing) {
                    if (existing.compteur_id !== o.compteurId || existing.montant !== amount || existing.statut !== 'valide') throw new Error('Ce versement a déjà été traité. Revenez au relevé.');
                    return { updates: {}, paiementId: pid, apres: C.computeAccount(CS, o.compteurId) };
                }
                check(amount, dueFor(C.invoiceAmountDue(CS, o.compteurId, o.releve), cible()));
                return C.buildInvoicePaymentOps(CS, Object.assign({}, base, values(amount)));
            }).then(function (result) {
                saving = false;
                var box = m.el.querySelector('.cui-box');
                box.innerHTML = '<h3>Versement enregistré</h3><p class="cui-remaining">Montant à payer : <strong>' + fcfa(remaining(result)) + '</strong></p><div class="cui-act"><button type="button" class="cui-primary" id="cui-close">Fermer</button></div>';
                box.querySelector('#cui-close').addEventListener('click', m.close);
                if (o.onDone) o.onDone(result);
            }, function (error) {
                saving = false;
                m.q('#cui-ok').disabled = false; m.q('#cui-cancel').disabled = false; m.q('#cui-montant').disabled = false;
                if (m.q('#cui-cible')) m.q('#cui-cible').disabled = false;
                m.q('#cui-err').textContent = error.message || String(error);
            });
        });
        preview();
        setTimeout(function () { var field = m.q('#cui-montant'); if (field) field.focus(); }, 60);
    }

    /**
     * v112 — Choix proposés à l'encaissement : « Tous les mois » (FIFO, comme avant), puis chaque mois impayé
     * (le plus ancien d'abord), puis la consommation du mois en cours s'il reste à payer. Un seul choix
     * (« Tous les mois ») quand il n'y a pas d'arriérés : le sélecteur n'est alors pas affiché.
     */
    var MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
    function cycleLabel(cycle) {
        var mm = /^(\d{4})-(\d{2})/.exec(String(cycle || ''));
        if (!mm) return String(cycle || 'Mois');
        var l = MOIS[Number(mm[2]) - 1] || mm[2];
        return l.charAt(0).toUpperCase() + l.slice(1) + ' ' + mm[1];
    }
    function monthChoices(du) {
        var open = du.account.factures.filter(function (f) { return !f.annulee && f.reste_a_payer > 0; });
        var reading = Math.max(0, Math.round(du.facture_provisoire - du.releve_paye));
        var out = [{ value: 'tous', due: du.total_du, label: 'Tous les mois — ' + fcfa(du.total_du) }];
        if (!open.length) return out;
        open.forEach(function (f) { out.push({ value: f.facture_id, due: Math.min(f.reste_a_payer, du.total_du), label: cycleLabel(f.cycle) + ' — reste ' + fcfa(f.reste_a_payer) }); });
        if (reading > 0) out.push({ value: 'releve', due: Math.min(reading, du.total_du), label: 'Mois en cours (relevé) — ' + fcfa(reading) });
        return out;
    }

    function openPaymentDialog(o) {
        if (!canCollect()) { alert("Seuls le président et le trésorier peuvent encaisser."); return; }
        if (!isMigrated()) { alert("La migration comptable doit d'abord être effectuée par le président."); return; }
        if (C.invoiceAmountDue(getState(), o.compteurId, o.releve).total_du <= 0) {
            alert('Aucune facture ou consommation relevée ne reste à payer.');
            return;
        }
        return openInstallmentDialog(o);
    }

    // ─────────────────────────────────────────────────────────────
    // Annulation d'un encaissement (correction : président, ou trésorier avec avis au président)
    // ─────────────────────────────────────────────────────────────
    /**
     * @param {object} o - { compteurId, client, numero, onDone(result) }
     * Réutilise Compta.buildPaymentCancelOps() : aucune logique comptable propre à l'UI.
     * Le paiement n'est jamais supprimé (statut « annule » + motif tracé, audit PAIEMENT_ANNULE).
     */
    function openPaymentCancelDialog(o) {
        if (!canCollect()) { alert("Seuls le président et le trésorier peuvent annuler un encaissement."); return; }
        // Trésorier : l'annulation est faite tout de suite, et le président en est avisé (il peut la maintenir
        // ou rétablir le paiement : openCancellationReview).
        var signaler = !isPresident();
        var S0 = getState();
        var list = Object.keys(S0.paiements || {})
            .map(function (id) { return S0.paiements[id]; })
            .filter(function (p) { return p.compteur_id === o.compteurId && p.statut === 'valide'; })
            .sort(function (a, b) { return String(b.date_paiement).localeCompare(String(a.date_paiement)); });
        if (!list.length) { alert("Aucun paiement valide à annuler pour ce client."); return; }
        var dt = function (iso) { return iso ? new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'; };
        var rows = list.map(function (p, i) {
            return '<label class="cui-cancel-row" style="display:flex;gap:10px;align-items:flex-start;padding:10px 0;' + (i ? 'border-top:1px solid var(--border,#e2e8f0)' : '') + '">' +
                '<input type="radio" name="cui-pid" value="' + esc(p.paiement_id) + '" style="width:auto;margin-top:3px"' + (list.length === 1 ? ' checked' : '') + '>' +
                '<span style="flex:1;font-size:.86rem">' +
                '<b>' + fcfa(p.montant) + '</b> — ' + esc(C.MODES_LABEL[p.mode] || p.mode) + '<br>' +
                '<span style="color:var(--text-sub,#64748b)">' + dt(p.date_paiement) + ' · reçu n°' + esc(p.numero_recu) + (p.reference ? ' · réf. ' + esc(p.reference) : '') + '</span>' +
                '</span></label>';
        }).join('');
        var m = modal(
            '<h3>Annuler un encaissement</h3>' +
            '<p class="cui-sub">' + esc(o.client || '') + (o.numero ? ' — compteur n°' + esc(o.numero) : '') + '. Le paiement n\'est jamais supprimé : il est marqué annulé, ses factures rouvrent et l\'écart est tracé.</p>' +
            (signaler ? '<p class="cui-banner" style="margin-top:0">Le président sera avisé de cette annulation et pourra rétablir le paiement s\'il ne la valide pas.</p>' : '') +
            '<div id="cui-cancel-list">' + rows + '</div>' +
            '<label for="cui-motif">Motif de l\'annulation (obligatoire)</label>' +
            '<textarea id="cui-motif" rows="2" maxlength="300" placeholder="ex. montant saisi par erreur"></textarea>' +
            '<div class="cui-err" id="cui-err" role="alert"></div>' +
            '<div class="cui-act"><button type="button" class="cui-ghost" id="cui-no">Retour</button>' +
            '<button type="button" class="cui-primary" id="cui-yes" style="background:#b91c1c">Annuler ce paiement</button></div>'
        );
        m.q('#cui-no').addEventListener('click', m.close);
        m.q('#cui-yes').addEventListener('click', function () {
            var sel = m.el.querySelector('input[name="cui-pid"]:checked');
            var motif = m.q('#cui-motif').value.trim();
            m.q('#cui-err').textContent = '';
            if (!sel) { m.q('#cui-err').textContent = 'Choisissez le paiement à annuler.'; return; }
            if (motif.length < 3) { m.q('#cui-err').textContent = "Le motif est obligatoire (3 caractères minimum)."; return; }
            var p = list.filter(function (x) { return x.paiement_id === sel.value; })[0];
            if (!confirm('Confirmer l\'annulation du paiement de ' + fcfa(p.montant) + ' du ' + dt(p.date_paiement) + ' ?\n\nCette action est tracée mais ne peut pas être répétée sur ce même paiement.')) return;
            var btn = m.q('#cui-yes');
            btn.disabled = true;
            run(function (S, base) {
                return C.buildPaymentCancelOps(forClient(S, paymentClient(S, sel.value)), Object.assign({}, base, { paiementId: sel.value, motif: motif, releve: o.releve, signaler: signaler, client: o.client }));
            }).then(function (r) {
                var box = m.el.querySelector('.cui-box');
                box.innerHTML = '<h3>✅ Paiement annulé</h3>' +
                    '<p class="cui-sub">' + fcfa(p.montant) + ' — reçu n°' + esc(p.numero_recu) + '</p>' +
                    '<p>Arriérés désormais dus : <b>' + fcfa(r.apres.arrieres) + '</b></p>' +
                    (signaler ? '<p class="cui-sub">Le président a été avisé.</p>' : '') +
                    '<div class="cui-act"><button type="button" class="cui-primary" id="cui-close2">Fermer</button></div>';
                box.querySelector('#cui-close2').addEventListener('click', m.close);
                if (o.onDone) o.onDone(r);
            }, function (err) {
                btn.disabled = false;
                m.q('#cui-err').textContent = err.message || String(err);
            });
        });
    }

    // ─────────────────────────────────────────────────────────────
    // Annulations faites par le trésorier : avis au président (v104)
    // ─────────────────────────────────────────────────────────────
    // « le trésorier (Nom) » : jamais d'adresse e-mail technique à l'écran.
    function who(a) {
        var role = a.role === 'président' ? 'le président' : 'le trésorier';
        var nom = String(a.annule_par_nom || '').trim();
        return nom && nom.indexOf('@') === -1 && nom.toLowerCase() !== String(a.role || '').toLowerCase() ? role + ' (' + nom + ')' : role;
    }
    function pendingList(val) {
        return Object.keys(val || {}).map(function (k) { return val[k]; })
            .filter(function (a) { return a && a.statut === 'a_verifier'; })
            .sort(function (a, b) { return String(b.annule_le).localeCompare(String(a.annule_le)); });
    }
    /** Suit les annulations « à vérifier » (président) : cb(liste). Renvoie la fonction d'arrêt. */
    function watchCancellations(cb) {
        if (!isPresident() || !paths || !fb.onValue) return function () {};
        return fb.onValue(fb.ref(fb.db, paths.annulations), function (snap) { cb(pendingList(snap.val())); }, function () { cb([]); });
    }
    /**
     * Le président examine les annulations du trésorier : « Maintenir l'annulation » ou « Rétablir le paiement ».
     * o = { getReleve(compteurId) → Promise<relevé courant|null>, onDone() }. Toute la logique est dans
     * Compta.buildCancelReviewOps (rétablissement = nouveau paiement identique, jamais de réécriture).
     */
    function openCancellationReview(o) {
        o = o || {};
        if (!isPresident()) { alert('Seul le président peut traiter les annulations.'); return; }
        var dt = function (iso) { return iso ? new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'; };
        var m = modal('<h3>Annulations à vérifier</h3><p class="cui-sub">Chargement…</p>');
        function render() {
            return fb.get(fb.ref(fb.db, paths.annulations)).then(function (snap) {
                var list = pendingList(snap.val());
                var box = m.el.querySelector('.cui-box');
                if (!list.length) {
                    box.innerHTML = '<h3>Annulations à vérifier</h3><p class="cui-sub">Aucune annulation en attente.</p><div class="cui-act"><button type="button" class="cui-primary" data-close>Fermer</button></div>';
                    box.querySelector('[data-close]').addEventListener('click', m.close);
                    return;
                }
                box.innerHTML = '<h3>Annulations à vérifier</h3>' +
                    '<p class="cui-sub">Le trésorier a annulé ' + (list.length > 1 ? 'ces paiements' : 'ce paiement') + '. Maintenez l\'annulation si elle est juste, sinon rétablissez le paiement : il redevient valide, à l\'identique.</p>' +
                    list.map(function (a) {
                        return '<div class="cui-review" data-pid="' + esc(a.paiement_id) + '" style="border:1px solid var(--border,#e2e8f0);border-radius:14px;padding:12px;margin-top:10px">' +
                            '<div style="display:flex;justify-content:space-between;gap:8px;align-items:baseline"><b>' + esc(a.client || 'Client') + '</b><b style="color:#b42318">' + fcfa(a.montant) + '</b></div>' +
                            '<div style="font-size:.84rem;color:var(--text-sub,#64748b);margin-top:4px">Reçu n°' + esc(a.numero_recu || '—') + ' · payé le ' + dt(a.date_paiement) + (a.encaisse_par_nom ? ' · encaissé par ' + esc(a.encaisse_par_nom) : '') + '</div>' +
                            '<div style="font-size:.84rem;margin-top:6px">Annulé par <b>' + esc(who(a)) + '</b> le ' + dt(a.annule_le) + '</div>' +
                            '<div style="font-size:.84rem;margin-top:4px;background:#fff7ed;border-radius:10px;padding:6px 10px">Motif : ' + esc(a.motif) + '</div>' +
                            '<div class="cui-err" role="alert"></div>' +
                            '<div class="cui-act" style="margin-top:8px"><button type="button" class="cui-ghost" data-decision="confirme">Maintenir l\'annulation</button>' +
                            '<button type="button" class="cui-primary" data-decision="restaure" style="background:#15803d">Rétablir le paiement</button></div></div>';
                    }).join('') +
                    '<div class="cui-act"><button type="button" class="cui-ghost" data-close>Fermer</button></div>';
                box.querySelector('[data-close]').addEventListener('click', m.close);
                [].forEach.call(box.querySelectorAll('[data-decision]'), function (btn) {
                    btn.addEventListener('click', function () {
                        var card = btn.closest('.cui-review'), pid = card.getAttribute('data-pid'), decision = btn.getAttribute('data-decision');
                        var a = list.filter(function (x) { return x.paiement_id === pid; })[0];
                        var q = decision === 'restaure'
                            ? 'Rétablir le paiement de ' + fcfa(a.montant) + ' (' + (a.client || '') + ') ?\n\nIl redevient valide et ses factures sont de nouveau réglées.'
                            : 'Maintenir l\'annulation du paiement de ' + fcfa(a.montant) + ' (' + (a.client || '') + ') ?';
                        if (!confirm(q)) return;
                        [].forEach.call(card.querySelectorAll('button'), function (b) { b.disabled = true; });
                        card.querySelector('.cui-err').textContent = '';
                        Promise.resolve(decision === 'restaure' && o.getReleve ? o.getReleve(a.compteur_id) : null).catch(function () { return null; }).then(function (releve) {
                            return run(function (S, base) {
                                return C.buildCancelReviewOps(forClient(S, paymentClient(S, pid)), Object.assign({}, base, { paiementId: pid, avis: a, decision: decision, releve: releve }));
                            });
                        }).then(function () {
                            if (o.onDone) o.onDone(decision, a);
                            return render();
                        }, function (err) {
                            [].forEach.call(card.querySelectorAll('button'), function (b) { b.disabled = false; });
                            card.querySelector('.cui-err').textContent = err.message || String(err);
                        });
                    });
                });
            }, function (err) {
                var box = m.el.querySelector('.cui-box');
                box.innerHTML = '<h3>Annulations à vérifier</h3><p class="cui-err">' + esc(err.message || String(err)) + '</p><div class="cui-act"><button type="button" class="cui-ghost" data-close>Fermer</button></div>';
                box.querySelector('[data-close]').addEventListener('click', m.close);
            });
        }
        render();
        return m;
    }

    // ─────────────────────────────────────────────────────────────
    // Migration comptable (président)
    // ─────────────────────────────────────────────────────────────
    function downloadJson(obj, name) {
        var blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
        var url = URL.createObjectURL(blob), a = document.createElement('a');
        a.href = url; a.download = name; document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    }

    function openMigrationDialog(o) {
        if (!isPresident()) { alert('Seul le président peut lancer la migration comptable.'); return; }
        var base = paths.compteurs.replace(/\/compteurs$/, '');
        var m = modal('<h3>Migration comptable</h3><p class="cui-sub">Chargement de l\'aperçu…</p>');
        Promise.all([reload(), fb.get(fb.ref(fb.db, paths.backup)), fb.get(fb.ref(fb.db, paths.compteurs))]).then(function (res) {
            if (isMigrated()) { m.el.querySelector('.cui-box').innerHTML = '<h3>Migration déjà effectuée</h3><div class="cui-act"><button class="cui-ghost" id="x">Fermer</button></div>'; m.q('#x').onclick = m.close; return; }
            var backup = res[1].exists() ? res[1].val() : {};
            var compteurs = res[2].exists() ? res[2].val() : {};
            var pre = C.buildMigrationOps(res[0], { paths: paths, backup: backup, compteurs: compteurs, now: new Date().toISOString(), user: user(), newId: function () { return 'apercu'; } }).resume;
            var cyc = Object.keys(pre.par_cycle || {}).sort().map(function (c) { return '<li>' + esc(cycleLabel(c)) + ' : <b>' + fcfa(pre.par_cycle[c]) + '</b></li>'; }).join('');
            var saved = false;
            m.el.querySelector('.cui-box').innerHTML =
                '<h3>Migration comptable</h3>' +
                '<p class="cui-sub">Les dettes réellement impayées des archives deviennent des factures (« migration_backup »). Aucun paiement n\'est inventé ; les archives ne sont pas modifiées.</p>' +
                '<div class="cui-due"><span>Arriérés retrouvés</span><b>' + fcfa(pre.total_arrieres) + '</b>' +
                '<span>Factures créées</span><b>' + pre.nb_factures_migrees + '</b><span>Compteurs concernés</span><b>' + pre.nb_compteurs + '</b>' +
                '<span>Relevés en anomalie exclus</span><b>' + pre.anomalies_exclues + '</b></div>' +
                (cyc ? '<div class="cui-prev"><strong>Par mois</strong><ul>' + cyc + '</ul></div>' : '') +
                (pre.releves_marques_payes ? '<div class="cui-prev"><span class="warn">⚠️ ' + pre.releves_marques_payes + ' relevé(s) du mois en cours sont marqués « payé » sans paiement enregistré. Aucun paiement ne sera inventé : ils seront facturés à la clôture ; saisissez leurs encaissements (avec reçu) après la migration.</span></div>' : '') +
                '<div class="cui-err" id="cui-err" role="alert"></div>' +
                '<div class="cui-act"><button class="cui-ghost" id="cui-save">1. Télécharger la sauvegarde</button><button class="cui-primary" id="cui-run" disabled>2. Lancer la migration</button></div>' +
                '<div class="cui-act"><button class="cui-ghost" id="cui-cancel">Annuler</button></div>';
            m.q('#cui-cancel').onclick = m.close;
            m.q('#cui-save').onclick = function () {
                fb.get(fb.ref(fb.db, base)).then(function (snap) {
                    downloadJson({ meta: { type: 'sauvegarde_avant_migration_comptable', date: new Date().toISOString(), forage: base }, donnees: snap.val() }, 'sauvegarde-avant-migration-' + base.replace(/\//g, '_') + '-' + new Date().toISOString().slice(0, 10) + '.json');
                    saved = true; m.q('#cui-run').disabled = false; m.q('#cui-save').textContent = '✓ Sauvegarde téléchargée';
                }, function (e) { m.q('#cui-err').textContent = 'Sauvegarde impossible : ' + (e.code || e.message); });
            };
            m.q('#cui-run').onclick = function () {
                if (!saved) return;
                if (!confirm('Lancer la migration comptable ? Elle ne peut être exécutée qu\'une seule fois.')) return;
                m.q('#cui-run').disabled = true;
                fb.get(fb.ref(fb.db, paths.backup)).then(function (bs) {
                    return fb.get(fb.ref(fb.db, paths.compteurs)).then(function (cs) {
                        return run(function (S, b) { return C.buildMigrationOps(S, Object.assign({}, b, { backup: bs.exists() ? bs.val() : {}, compteurs: cs.exists() ? cs.val() : {} })); });
                    });
                }).then(function (r) {
                    m.el.querySelector('.cui-box').innerHTML = '<h3>✅ Migration effectuée</h3><p>' + r.resume.nb_factures_migrees + ' facture(s), ' + fcfa(r.resume.total_arrieres) + ' d\'arriérés.</p><div class="cui-act"><button class="cui-primary" id="x">Fermer</button></div>';
                    m.q('#x').onclick = m.close;
                    if (o && o.onDone) o.onDone(r);
                }, function (e) { m.q('#cui-err').textContent = e.message; m.q('#cui-run').disabled = false; });
            };
        }, function (e) { m.el.querySelector('.cui-box').innerHTML = '<h3>Erreur</h3><p>' + esc(e.message) + '</p>'; });
    }

    /** Bandeau « migration requise » (président : bouton ; autres : information). */
    function migrationBanner(container, onDone) {
        if (!container) return;
        container.innerHTML = '';
        if (isMigrated()) { container.style.display = 'none'; return; }
        container.style.display = '';
        var d = document.createElement('div');
        d.className = 'cui-banner';
        d.innerHTML = isPresident()
            ? '<span>⚠️ Comptabilité à initialiser : les arriérés historiques doivent être migrés avant tout encaissement.</span><button type="button">Migrer</button>'
            : '<span>⚠️ Comptabilité en attente d\'initialisation par le président : les encaissements sont momentanément bloqués.</span>';
        container.appendChild(d);
        var b = d.querySelector('button');
        if (b) b.addEventListener('click', function () { openMigrationDialog({ onDone: onDone }); });
    }

    root.ComptaUI = {
        init: init, reload: reload, subscribe: subscribe, run: run, retry: retry, restart: restart, getStatus: getStatus, localCopy: localCopy,
        getState: getState, isReady: isReady, getMigration: getMigration, isMigrated: isMigrated,
        canCollect: canCollect, isPresident: isPresident, user: user, newId: newId,
        openPaymentDialog: openPaymentDialog, openPaymentCancelDialog: openPaymentCancelDialog, openCancellationReview: openCancellationReview, watchCancellations: watchCancellations, openMigrationDialog: openMigrationDialog, migrationBanner: migrationBanner,
        modal: modal, fcfa: fcfa, esc: esc, cycleLabel: cycleLabel, paths: function () { return paths; }
    };
})(typeof window !== 'undefined' ? window : this);
