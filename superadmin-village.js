/**
 * superadmin-village.js — Sélecteur de village pour la vue à 360° du super-admin.
 * =================================================================================
 *
 * Insère une barre en haut de page permettant au super-admin de choisir le
 * village (forage) à consulter/gérer sur les pages opérationnelles existantes
 * (Agent, Compteur, Statistiques, Rapports, Impression), exactement comme s'il
 * était président de ce village. Ne fait rien pour les autres rôles.
 *
 * Le changement de village persiste le choix (forage-context.js,
 * setSuperadminForageKey) puis recharge la page pour que toutes les lectures
 * Firebase déjà résolues via window.ForageContext.paths() pointent vers le
 * nouveau village.
 *
 * Usage, depuis le <script type="module"> de chaque page (après avoir obtenu
 * `session`, `db`, et les fonctions Firebase `get`/`ref`) :
 *
 *   if (window.SuperadminVillage) {
 *       window.SuperadminVillage.init({ db, get, ref, session, auth });
 *   }
 *
 * ⚠️ Liste des villages : on ne lit JAMAIS le nœud /Asufor entier (il contient toutes
 * les données de tous les villages : compteurs, archives, factures…). Sur mobile cette
 * lecture dépassait le délai de safeGet → « Erreur de chargement ». On lit les seules
 * clés via l'API REST shallow, puis Asufor/{clé}/config de chaque village.
 * listVillages({ db, get, ref, auth }) → Promise<[{ key, config }]> est aussi utilisé
 * par les écrans super-admin (Forages, Équipe).
 */
(function (root, factory) {
    var api = factory();
    if (root) root.SuperadminVillage = api;
})(typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    function injectStyles() {
        if (document.getElementById('sv-style')) return;
        var style = document.createElement('style');
        style.id = 'sv-style';
        style.textContent =
            '.sv-bar{position:sticky;top:0;z-index:9999;display:flex;align-items:center;' +
            'flex-wrap:wrap;gap:10px;padding:10px 16px;background:rgba(168,85,247,0.14);' +
            'backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);' +
            'border-bottom:1px solid rgba(168,85,247,0.35);' +
            'font-family:"Segoe UI",system-ui,sans-serif;font-size:0.8rem;color:#f8fafc;}' +
            '.sv-bar .sv-label{font-weight:700;color:#c084fc;white-space:nowrap;}' +
            '.sv-bar select{flex:1;min-width:160px;max-width:280px;padding:8px 10px;' +
            'border-radius:8px;background:#1e293b;color:#fff;' +
            'border:1px solid rgba(168,85,247,0.4);font-size:0.82rem;}';
        document.head.appendChild(style);
    }

    function buildBar() {
        var bar = document.createElement('div');
        bar.className = 'sv-bar';
        bar.id = 'sv-bar';
        bar.innerHTML =
            '<span class="sv-label">🏘️ Super-admin — Village consulté :</span>' +
            '<select id="sv-select" aria-label="Choisir le village à consulter">' +
            '<option value="">Chargement…</option></select>';
        return bar;
    }

    function readGet(get, r) {
        return window.AsuforSync ? window.AsuforSync.safeGet(get, r) : get(r);
    }

    // Clés directes de /Asufor (API REST ?shallow=true : aucune donnée de village téléchargée).
    // init() est appelé avant la restauration du jeton Firebase : on attend l'utilisateur.
    function waitForUser(auth, maxMs) {
        if (!auth) return Promise.resolve(null);
        if (auth.currentUser) return Promise.resolve(auth.currentUser);
        var ready = typeof auth.authStateReady === 'function'
            ? auth.authStateReady().then(function () { return auth.currentUser; }, function () { return null; })
            : null;
        var poll = new Promise(function (resolve) {
            var start = Date.now();
            (function tick() {
                if (auth.currentUser || Date.now() - start >= maxMs) return resolve(auth.currentUser || null);
                setTimeout(tick, 100);
            })();
        });
        return ready ? Promise.race([ready, poll]) : poll;
    }

    function shallowForageKeys(auth) {
        return waitForUser(auth, 10000).then(function (user) { return shallowKeysFor(user); });
    }

    function shallowKeysFor(user) {
        var cfg = window.ASUFOR_FIREBASE_CONFIG;
        if (!user || !cfg || !cfg.databaseURL || typeof fetch !== 'function') {
            return Promise.reject(new Error('SHALLOW_UNAVAILABLE'));
        }
        return user.getIdToken().then(function (token) {
            var url = new URL('Asufor.json', cfg.databaseURL.replace(/\/?$/, '/'));
            url.searchParams.set('shallow', 'true');
            url.searchParams.set('auth', token);
            var controller = typeof AbortController === 'function' ? new AbortController() : null;
            var timer = controller ? setTimeout(function () { controller.abort(); }, 15000) : null;
            return fetch(url.toString(), { signal: controller ? controller.signal : undefined, cache: 'no-store', credentials: 'omit' })
                .then(function (res) {
                    if (!res.ok) throw new Error('VILLAGES_LIST_' + res.status);
                    return res.json();
                })
                .then(function (result) {
                    if (result !== null && (typeof result !== 'object' || Array.isArray(result))) throw new Error('VILLAGES_LIST_INVALID');
                    return Object.keys(result || {}).sort();
                })
                .finally(function () { if (timer) clearTimeout(timer); });
        });
    }

    // Renvoie [{ key, config, <enfant>… }] ; opts.children = sous-nœuds à lire par village
    // (défaut ['config'], ex. ['config', 'abonnement'] pour l'écran Forages).
    function listVillages(opts) {
        var db = opts.db, get = opts.get, ref = opts.ref, auth = opts.auth;
        var children = opts.children || ['config'];
        if (children.indexOf('config') < 0) children = ['config'].concat(children);
        function pick(key, node) {
            var out = { key: key };
            children.forEach(function (c) { out[c] = (node && node[c]) || {}; });
            return out;
        }
        return shallowForageKeys(auth).then(function (keys) {
            return Promise.all(keys.map(function (key) {
                return Promise.all(children.map(function (c) {
                    return readGet(get, ref(db, 'Asufor/' + key + '/' + c)).then(function (snap) {
                        return (snap && snap.exists()) ? snap.val() : null;
                    }, function () { return null; }); // illisible : valeur vide, on affiche la clé
                })).then(function (vals) {
                    var node = {};
                    children.forEach(function (c, i) { node[c] = vals[i]; });
                    return pick(key, node);
                });
            }));
        }, function (err) {
            // Repli (pas de session Auth exploitable, REST indisponible) : ancienne lecture complète.
            console.warn('[ASUFOR] SuperadminVillage : liste shallow indisponible, lecture complète', err);
            return readGet(get, ref(db, 'Asufor')).then(function (snap) {
                var forages = (snap && snap.exists()) ? (snap.val() || {}) : {};
                return Object.keys(forages).map(function (key) { return pick(key, forages[key]); });
            });
        });
    }

    function init(opts) {
        var db      = opts && opts.db;
        var get     = opts && opts.get;
        var ref     = opts && opts.ref;
        var session = opts && opts.session;
        if (!session || !session.isSuperadmin || !db || !get || !ref) return;
        if (document.getElementById('sv-bar')) return; // déjà initialisé

        injectStyles();
        var bar = buildBar();
        document.body.insertBefore(bar, document.body.firstChild);
        var select = document.getElementById('sv-select');

        var esc = window.escHtml || function (v) {
            return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
                .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        };
        listVillages({ db: db, get: get, ref: ref, auth: opts.auth }).then(function (villages) {
            if (villages.length === 0) {
                select.innerHTML = '<option value="">Aucun village créé</option>';
                return;
            }
            var current = window.ForageContext.getForageKey();
            select.innerHTML = villages.map(function (v) {
                var nom = (v.config && v.config.nom) || v.key;
                return '<option value="' + esc(v.key) + '"' + (v.key === current ? ' selected' : '') + '>' +
                    esc(nom) + '</option>';
            }).join('');
            select.addEventListener('change', function () {
                window.ForageContext.setSuperadminForageKey(select.value);
                location.reload();
            });
        }).catch(function (e) {
            console.error('[ASUFOR] SuperadminVillage : chargement des villages échoué', e);
            select.innerHTML = '<option value="">Erreur de chargement</option>';
        });
    }

    return { init: init, listVillages: listVillages };
});
