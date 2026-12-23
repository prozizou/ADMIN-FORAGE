/**
 * monitor.js — Suivi technique ASUFOR (fichier IDENTIQUE dans ADMIN-FORAGE et ASUFOR-RELEVAGE)
 * ==============================================================================================
 *
 * Capte, sur l'appareil de chaque utilisateur, ce qui plante, ce qui cale et ce qui ralentit,
 * puis l'envoie dans Firebase (monitoring/events/{AAAA-MM-JJ}/{id}) pour l'écran super-admin
 * « Suivi technique » (ADMIN-FORAGE, suivi/suivi.html). Lecture réservée au super-admin.
 *
 * Types d'événements :
 *   crash    erreur JavaScript non rattrapée / promesse rejetée sans traitement
 *   error    console.error (erreurs gérées mais signalées par l'application)
 *   resource script, feuille de style ou image qui ne se charge pas
 *   lag      interface bloquée ≥ 300 ms (tâche longue)          → dur = pire blocage, count = nombre
 *   freeze   interface gelée ≥ 3 s
 *   slow     lecture Firebase / chargement de données lent (≥ 3 s) ; path = chemin lu
 *   net      lecture Firebase échouée (délai dépassé, réseau…)
 *   stuck    écran de chargement bloqué (chien de garde du loader, échec affiché)
 *   offline  connexion perdue puis retrouvée                     → dur = durée hors ligne
 *   perf     temps de chargement de la page (à chaque ouverture) → dur
 *   log      événement notable signalé par le code (AsuforMonitor.log)
 *
 * Garde-fous : aucun événement en double dans une même page (count agrégé, renvoi au plus une
 * fois par minute), 40 événements max par page, 300 par appareil et par jour, textes tronqués,
 * file d'attente locale (localStorage) pour les événements produits hors ligne ou avant la
 * connexion Firebase. Le suivi ne doit JAMAIS casser l'application : tout est sous try/catch.
 *
 * Branchement : <script src="monitor.js" data-app="admin|relevage"></script>, le plus tôt
 * possible dans <head>. L'écriture utilise le SDK Firebase déjà chargé par la page
 * (compat : window.firebase ; modulaire : mêmes URL gstatic que la page, donc mêmes instances).
 *
 * API : AsuforMonitor.record(type, msg, extra) · .log(msg, extra) · .timing(label, ms, extra)
 *       .flush() · .context() ; réglages de test : window.__ASUFOR_MONITOR = { writer, flushMs, … }
 */
(function (root) {
    'use strict';
    if (!root || root.AsuforMonitor) return;

    var OPT = root.__ASUFOR_MONITOR || {};
    var script = root.document && root.document.currentScript;
    var APP = OPT.app || (script && script.getAttribute('data-app')) || 'admin';
    var CFG = {
        flushMs: OPT.flushMs || 4000,
        maxPerPage: OPT.maxPerPage || 40,
        maxPerDay: OPT.maxPerDay || 300,
        slowMs: OPT.slowMs || 3000,
        lagMs: OPT.lagMs || 300,
        freezeMs: OPT.freezeMs || 3000,
        resendMs: OPT.resendMs || 60000,
        queueMax: 60
    };
    var LS_QUEUE = 'asufor_mon_queue';
    var LS_DAY = 'asufor_mon_day';
    var TYPES = /^(crash|error|resource|lag|freeze|slow|net|stuck|offline|perf|log)$/;

    var queue = [];        // événements à écrire
    var seen = {};         // clé → { lastSent, dups, maxDur, pending }
    var acceptedThisPage = 0;
    var flushTimer = null;
    var flushing = false;
    var version = OPT.version || (script && script.getAttribute('data-version')) || '';
    var inConsoleError = false;

    function now() { return Date.now(); }
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    function dayKey(ts) { var d = new Date(ts); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
    function trunc(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
    function lsGet(k) { try { return root.localStorage.getItem(k); } catch (_) { return null; } }
    function lsSet(k, v) { try { root.localStorage.setItem(k, v); } catch (_) {} }
    function parse(s, d) { try { var v = JSON.parse(s); return v == null ? d : v; } catch (_) { return d; } }

    function pagePath() {
        try {
            var p = root.location.pathname || '/';
            return trunc(p.replace(/\/index\.html$/, '/'), 150);
        } catch (_) { return ''; }
    }

    // Contexte de l'utilisateur, lu dans la session locale de chaque application.
    function context() {
        var c = { forageKey: '', role: '', user: '' };
        try {
            if (APP === 'relevage') {
                c.role = 'agent';
                c.forageKey = lsGet('asufor_forage_key') || '';
                var id = lsGet('asufor_id') || '';
                var name = lsGet('agent_name') || '';
                c.user = id ? (name ? name + ' (' + id + ')' : id) : '';
            } else {
                var s = parse(lsGet('asufor_session'), {});
                c.role = s.isSuperadmin ? 'superadmin' : (s.role || '');
                c.forageKey = (s.isSuperadmin ? lsGet('asufor_superadmin_forageKey') : s.forageKey) || '';
                c.user = s.nom || s.email || '';
            }
        } catch (_) {}
        c.forageKey = trunc(c.forageKey, 80);
        c.role = trunc(c.role, 30);
        c.user = trunc(c.user, 80);
        return c;
    }

    function errText(e) {
        if (e == null) return '';
        if (typeof e === 'string') return e;
        if (e instanceof Error || (e && e.message)) return (e.code ? e.code + ': ' : '') + e.message;
        try { return JSON.stringify(e); } catch (_) { return String(e); }
    }

    // Identifiant fixe de l'événement, au format des clés push Firebase (tri chronologique).
    // Attribué dès l'enregistrement et gardé dans la file locale : si deux pages envoient le même
    // événement (changement de page pendant un envoi), la règle « !data.exists() » refuse le second.
    var PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
    function eventId(ts) {
        var id = '', t = Math.floor(ts) || now(), i;
        for (i = 0; i < 8; i++) { id = PUSH_CHARS.charAt(t % 64) + id; t = Math.floor(t / 64); }
        var rnd = null;
        try { if (root.crypto && root.crypto.getRandomValues) rnd = root.crypto.getRandomValues(new Uint8Array(12)); } catch (_) {}
        for (i = 0; i < 12; i++) id += PUSH_CHARS.charAt((rnd ? rnd[i] : Math.floor(Math.random() * 256)) % 64);
        return id;
    }

    // ── Enregistrement ──────────────────────────────────────────────────────────────────────────
    function record(type, msg, extra) {
        try {
            if (!TYPES.test(type)) type = 'log';
            extra = extra || {};
            msg = trunc(msg || type, 500);
            var page = pagePath();
            var key = type + '|' + msg + '|' + page + '|' + (extra.path || '');
            var dur = typeof extra.dur === 'number' && isFinite(extra.dur) ? Math.max(0, Math.round(extra.dur)) : null;
            var s = seen[key];
            if (s) {
                if (s.pending) {
                    s.pending.count = Math.min(10000, (s.pending.count || 1) + 1);
                    if (dur != null && (s.pending.dur == null || dur > s.pending.dur)) s.pending.dur = dur;
                } else {
                    s.dups++;
                    if (dur != null && dur > s.maxDur) s.maxDur = dur;
                    if (now() - s.lastSent >= CFG.resendMs) requeueDups(key, s);
                }
                return;
            }
            if (acceptedThisPage >= CFG.maxPerPage) return;
            acceptedThisPage++;
            var c = context();
            var ev = {
                app: APP, type: type, msg: msg, ts: now(), page: page, count: 1,
                online: !(root.navigator && root.navigator.onLine === false)
            };
            if (version) ev.ver = trunc(version, 20);
            if (c.forageKey) ev.forageKey = c.forageKey;
            if (c.role) ev.role = c.role;
            if (c.user) ev.user = c.user;
            if (dur != null) ev.dur = dur;
            if (extra.path) ev.path = trunc(extra.path, 200);
            if (extra.stack) ev.stack = trunc(extra.stack, 2000);
            // v110 : contexte d'ouverture en tête (application installée ou onglet du navigateur, adresse du site) :
            // deux contextes ont chacun leurs copies locales et leur version ; le Suivi doit pouvoir les distinguer.
            try { if (root.navigator) ev.ua = trunc(openContext() + root.navigator.userAgent, 200); } catch (_) {}
            try { var cn = root.navigator && root.navigator.connection; if (cn && cn.effectiveType) ev.net = trunc(cn.effectiveType, 20); } catch (_) {}
            ev._k = key;
            ev._id = eventId(ev.ts);
            seen[key] = { lastSent: 0, dups: 0, maxDur: 0, pending: ev };
            queue.push(ev);
            persist();
            schedule(type === 'crash' ? 300 : CFG.flushMs);
        } catch (_) { /* le suivi ne casse jamais l'application */ }
    }

    function requeueDups(key, s) {
        if (!s.dups) return;
        var base = s.last || {};
        var ev = {};
        for (var k in base) if (Object.prototype.hasOwnProperty.call(base, k)) ev[k] = base[k];
        ev.ts = now();
        ev.count = Math.min(10000, s.dups);
        if (s.maxDur) ev.dur = s.maxDur; else delete ev.dur;
        ev._k = key;
        ev._id = eventId(ev.ts);
        s.dups = 0; s.maxDur = 0; s.pending = ev;
        queue.push(ev);
        persist();
        schedule(CFG.flushMs);
    }

    function persist() {
        try {
            var q = queue.slice(-CFG.queueMax).map(function (e) { var o = {}; for (var k in e) if (k !== '_k') o[k] = e[k]; return o; });
            lsSet(LS_QUEUE, JSON.stringify(q));
        } catch (_) {}
    }

    function restore() {
        var q = parse(lsGet(LS_QUEUE), []);
        if (Array.isArray(q)) q.forEach(function (e) { if (e && e.type && e.ts) { if (!e._id) e._id = eventId(e.ts); queue.push(e); } });
    }

    function schedule(ms) {
        if (flushTimer) return;
        flushTimer = setTimeout(function () { flushTimer = null; flush(); }, ms);
    }

    // ── Écriture Firebase ──────────────────────────────────────────────────────────────────────
    var modular = null; // Promise<{ auth, db, ref, set }> (SDK modulaire de la page)
    function modularBase() {
        try {
            var entries = (root.performance && root.performance.getEntriesByType && root.performance.getEntriesByType('resource')) || [];
            for (var i = 0; i < entries.length; i++) {
                var m = /^(.*\/firebasejs\/[^/]+\/)firebase-app\.js/.exec(entries[i].name);
                if (m) return m[1];
            }
        } catch (_) {}
        return null;
    }
    function loadModular() {
        if (modular) return modular;
        var base = modularBase();
        if (!base) return Promise.resolve(null);
        // Pas d'eval (interdit par la CSP) : un <script type="module"> en ligne importe les modules
        // (mêmes URL que la page, donc mêmes instances Firebase) et les rend via un rappel global.
        modular = new Promise(function (resolve) {
            var cb = '__asuforMonitorMods' + Math.floor(Math.random() * 1e9);
            var done = function (v) { try { delete root[cb]; } catch (_) { root[cb] = undefined; } resolve(v); };
            var timer = setTimeout(function () { done(null); }, 10000);
            root[cb] = function (mods) { clearTimeout(timer); done(mods); };
            var s = root.document.createElement('script');
            s.type = 'module';
            s.textContent = 'import * as a from ' + JSON.stringify(base + 'firebase-app.js') + ';' +
                'import * as u from ' + JSON.stringify(base + 'firebase-auth.js') + ';' +
                'import * as d from ' + JSON.stringify(base + 'firebase-database.js') + ';' +
                'window[' + JSON.stringify(cb) + ']([a, u, d]);';
            s.onerror = function () { clearTimeout(timer); done(null); };
            (root.document.head || root.document.documentElement).appendChild(s);
        }).then(function (m) {
                if (!m) { modular = null; return null; }
                var apps = m[0].getApps ? m[0].getApps() : [];
                if (!apps.length) { modular = null; return null; }
                return { auth: m[1].getAuth(apps[0]), db: m[2].getDatabase(apps[0]), ref: m[2].ref, set: m[2].set };
            }, function () { modular = null; return null; });
        return modular;
    }

    // Renvoie une fonction write(chemin complet de l'événement, data) → Promise (écriture « set »), ou null si Firebase / l'utilisateur ne sont pas prêts.
    function getWriter() {
        if (typeof OPT.writer === 'function') return Promise.resolve(OPT.writer);
        try {
            var fb = root.firebase;
            if (fb && fb.apps && fb.apps.length && fb.auth && fb.database) {
                if (!fb.auth().currentUser) return Promise.resolve(null);
                return Promise.resolve(function (path, data) { return fb.database().ref(path).set(data); });
            }
        } catch (_) {}
        return loadModular().then(function (m) {
            if (!m || !m.auth.currentUser) return null;
            return function (path, data) { return m.set(m.ref(m.db, path), data); };
        });
    }

    function dayBudget() {
        var d = parse(lsGet(LS_DAY), {});
        var today = dayKey(now());
        if (d.day !== today) d = { day: today, n: 0 };
        return d;
    }

    function flush() {
        if (flushing || !queue.length) return Promise.resolve();
        if (root.navigator && root.navigator.onLine === false) { schedule(15000); return Promise.resolve(); }
        flushing = true;
        return getWriter().then(function (write) {
            if (!write) { schedule(10000); return; }
            var budget = dayBudget();
            var batch = queue.splice(0, queue.length);
            var failed = [];
            return Promise.all(batch.map(function (ev) {
                if (budget.n >= CFG.maxPerDay) return null; // quota du jour atteint : on abandonne
                budget.n++;
                var data = {};
                for (var k in ev) if (k !== '_k' && k !== '_id' && ev[k] !== undefined && ev[k] !== null) data[k] = ev[k];
                if (!ev._id) ev._id = eventId(ev.ts);
                return Promise.resolve().then(function () { return write('monitoring/events/' + dayKey(ev.ts) + '/' + ev._id, data); })
                    .then(function () {
                        var s = ev._k && seen[ev._k];
                        if (s) { s.lastSent = now(); s.last = data; if (s.pending === ev) s.pending = null; }
                    }, function (e) {
                        budget.n--;
                        // Refus définitif (règles non publiées, données invalides) : inutile de réessayer.
                        if (!/permission/i.test(String((e && (e.code || e.message)) || ''))) failed.push(ev);
                    });
            })).then(function () {
                lsSet(LS_DAY, JSON.stringify(budget));
                if (failed.length) { queue = failed.concat(queue); schedule(30000); }
            });
        }).catch(function () { schedule(30000); }).then(function () {
            flushing = false;
            persist();
        });
    }

    // ── Captures automatiques ──────────────────────────────────────────────────────────────────
    function install() {
        // Erreurs JS non rattrapées + échecs de chargement de ressources (phase de capture).
        root.addEventListener('error', function (ev) {
            try {
                var t = ev && ev.target;
                if (t && t !== root && t.nodeType === 1) {
                    // Élément sans adresse réelle (img src="" en attente d'une photo…) : pas un vrai échec.
                    var attr = t.getAttribute && (t.getAttribute('src') || t.getAttribute('href'));
                    if (attr && !/^(data:|blob:)/.test(attr)) record('resource', 'Échec de chargement : ' + trunc(t.src || t.href, 300));
                    return;
                }
                var err = ev.error;
                var where = ev.filename ? ' (' + String(ev.filename).split('/').pop() + ':' + (ev.lineno || 0) + ')' : '';
                record('crash', (errText(err) || ev.message || 'Erreur inconnue') + where, { stack: err && err.stack });
            } catch (_) {}
        }, true);

        root.addEventListener('unhandledrejection', function (ev) {
            try {
                var r = ev && ev.reason;
                record('crash', 'Promesse rejetée : ' + (errText(r) || 'raison inconnue'), { stack: r && r.stack });
            } catch (_) {}
        });

        // console.error → type « error » (l'original est toujours appelé).
        if (root.console && typeof root.console.error === 'function') {
            var original = root.console.error;
            root.console.error = function () {
                try {
                    if (!inConsoleError) {
                        inConsoleError = true;
                        var parts = [], stack = '';
                        for (var i = 0; i < arguments.length; i++) {
                            var a = arguments[i];
                            if (a instanceof Error) { parts.push(errText(a)); if (!stack) stack = a.stack || ''; }
                            else if (typeof a === 'object') { parts.push(errText(a)); }
                            else parts.push(String(a));
                        }
                        record('error', parts.join(' '), { stack: stack });
                    }
                } catch (_) {} finally { inConsoleError = false; }
                return original.apply(this, arguments);
            };
        }

        // v116 (Suivi : « Interface gelée 4,5 s » pendant les deux confirmations de la réinitialisation) : le temps
        // passé dans une fenêtre alert/confirm/prompt est l'attente de l'utilisateur, pas un blocage. Le navigateur
        // le compte dans la tâche en cours : il est retiré de la durée mesurée.
        var dialogs = [];
        var pnow = function () { return root.performance && root.performance.now ? root.performance.now() : now(); };
        // v120 : la fenêtre d'impression (window.print) aussi — l'utilisateur choisit son imprimante.
        ['alert', 'confirm', 'prompt', 'print'].forEach(function (name) {
            var orig = root[name];
            if (typeof orig !== 'function' || orig.__asuforDialog) return;
            var wrapped = function () {
                var start = pnow();
                try { return orig.apply(this, arguments); }
                finally { dialogs.push([start, pnow()]); if (dialogs.length > 20) dialogs.shift(); }
            };
            wrapped.__asuforDialog = true;
            try { root[name] = wrapped; } catch (_) {}
        });
        var dialogTime = function (start, end) {
            var t = 0;
            dialogs.forEach(function (d) { var a = Math.max(start, d[0]), b = Math.min(end, d[1]); if (b > a) t += b - a; });
            return t;
        };

        // v118 : dernière action de l'utilisateur avant un blocage (bouton touché, saisie, choix, défilement,
        // ouverture de la page), envoyée avec le blocage pour savoir QUELLE action est lente. Jamais le contenu
        // d'une saisie : seulement le nom du champ.
        var lastAction = { label: 'ouverture de la page', at: 0 };
        var clip = function (t) { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > 40 ? t.slice(0, 39) + '…' : t; };
        var fieldName = function (n) {
            return clip((n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('placeholder') || n.getAttribute('name'))) || n.id || (n.tagName || '').toLowerCase());
        };
        var describeTap = function (target) {
            var n = target && target.closest ? target.closest('button, a, [role="button"], [data-action], select, input, textarea, label, summary') : null;
            if (!n) return null;
            var tag = (n.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'select' || tag === 'textarea') return null;   // saisie / choix : voir plus bas
            var text = clip(n.getAttribute('aria-label') || n.textContent || n.getAttribute('title') || '');
            var act = n.getAttribute('data-action');
            return 'appui « ' + (text || act || n.id || tag) + ' »' + (act && text && act !== text ? ' [' + clip(act) + ']' : '');
        };
        var setAction = function (label) { if (label) { lastAction.label = label; lastAction.at = pnow(); } };
        if (root.document && root.document.addEventListener) {
            root.document.addEventListener('click', function (e) { try { setAction(describeTap(e.target)); } catch (_) {} }, true);
            root.document.addEventListener('input', function (e) { try { setAction('saisie « ' + fieldName(e.target) + ' »'); } catch (_) {} }, true);
            root.document.addEventListener('change', function (e) {
                try { var t = e.target; if (t && /^(select|input)$/i.test(t.tagName || '') && t.type !== 'text' && t.type !== 'search') setAction('choix « ' + fieldName(t) + ' »'); } catch (_) {}
            }, true);
            root.document.addEventListener('scroll', function () { lastAction.label = 'défilement'; lastAction.at = pnow(); }, { capture: true, passive: true });
            root.document.addEventListener('visibilitychange', function () { if (root.document.visibilityState === 'visible') setAction('retour sur la page'); });
        }
        var actionBefore = function (startP) {
            var ago = (startP == null ? pnow() : startP) - lastAction.at;
            var when = ago < 1000 ? 'juste avant' : ago < 5000 ? '1 à 5 s avant' : ago < 30000 ? '5 à 30 s avant' : 'plus de 30 s avant';
            return 'Après : ' + lastAction.label + ' (' + when + ')';
        };

        // Blocages de l'interface : tâches longues (Chrome/Android), sinon dérive d'un minuteur.
        var longTasks = false;
        try {
            if (root.PerformanceObserver && (root.PerformanceObserver.supportedEntryTypes || []).indexOf('longtask') >= 0) {
                new root.PerformanceObserver(function (list) {
                    list.getEntries().forEach(function (e) { lag(e.duration - dialogTime(e.startTime, e.startTime + e.duration), actionBefore(e.startTime)); });
                }).observe({ type: 'longtask', buffered: true });
                longTasks = true;
            }
        } catch (_) {}
        if (!longTasks) {
            var last = now(), lastP = pnow();
            setInterval(function () {
                var t = now(), p = pnow(), drift = t - last - 1000 - dialogTime(lastP, p);
                last = t; lastP = p;
                if (root.document && root.document.visibilityState === 'visible' && drift >= Math.max(CFG.lagMs, 700)) lag(drift, actionBefore(p - drift - 1000));
            }, 1000);
        }

        // Temps de chargement de la page.
        var reportLoad = function () {
            setTimeout(function () {
                try {
                    var nav = root.performance.getEntriesByType && root.performance.getEntriesByType('navigation')[0];
                    var ms = nav ? (nav.loadEventEnd || nav.domContentLoadedEventEnd) : 0;
                    if (!ms && root.performance.timing) ms = root.performance.timing.loadEventEnd - root.performance.timing.navigationStart;
                    if (ms > 0) record('perf', 'Ouverture de la page', { dur: ms });
                } catch (_) {}
            }, 0);
        };
        if (root.document && root.document.readyState === 'complete') reportLoad();
        else root.addEventListener('load', reportLoad);

        // Coupures réseau : un événement au retour de la connexion, avec la durée.
        var offlineSince = 0;
        root.addEventListener('offline', function () { offlineSince = now(); });
        root.addEventListener('online', function () {
            if (offlineSince) record('offline', 'Connexion perdue puis retrouvée', { dur: now() - offlineSince });
            offlineSince = 0;
            schedule(1500);
        });

        // Envoi avant de quitter / passer en arrière-plan (sinon la file locale le fera plus tard).
        root.addEventListener('pagehide', function () { persist(); flush(); });
        if (root.document) root.document.addEventListener('visibilitychange', function () {
            if (root.document.visibilityState === 'hidden') { persist(); flush(); }
        });
    }

    function lag(ms, action) {
        if (!(ms >= CFG.lagMs)) return;
        // v118 : l'action qui a précédé le blocage voyage dans « path » (champ déjà autorisé par les règles).
        if (ms >= CFG.freezeMs) record('freeze', 'Interface gelée (≥ ' + Math.round(CFG.freezeMs / 1000) + ' s)', { dur: ms, path: action });
        else record('lag', 'Interface bloquée (≥ ' + CFG.lagMs + ' ms)', { dur: ms, path: action });
    }

    function openContext() {
        var mode = 'navigateur';
        try { if ((root.matchMedia && root.matchMedia('(display-mode: standalone)').matches) || (root.navigator && root.navigator.standalone)) mode = 'appli'; } catch (_) {}
        var host = '';
        try { host = String((root.location && root.location.host) || ''); } catch (_) {}
        return '[' + mode + (host ? ' ' + host : '') + '] ';
    }

    // Version installée : nom du cache du service worker (asufor-cache-v90, asufor-v13.10.0…).
    function detectVersion() {
        if (version || !root.caches || !root.caches.keys) return;
        try {
            root.caches.keys().then(function (keys) {
                // v110 : tri NUMÉRIQUE (avant : tri alphabétique, « v92 » passait devant « v109 »).
                var num = function (k) { return (String(k).match(/\d+/g) || []).map(Number); };
                var cmp = function (a, b) { var x = num(a), y = num(b); for (var i = 0; i < Math.max(x.length, y.length); i++) { var d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
                var v = (keys || []).filter(function (k) { return /^asufor-(cache-)?v/.test(k); }).sort(cmp).pop();
                if (v) version = v.replace(/^asufor-(cache-)?/, '');
            }, function () {});
        } catch (_) {}
    }

    // ── API publique ───────────────────────────────────────────────────────────────────────────
    var API = {
        record: record,
        log: function (msg, extra) { record('log', msg, extra); },
        // Durée d'une opération : « slow » si elle dépasse le seuil (3 s), « net » si elle a échoué.
        timing: function (label, ms, extra) {
            extra = extra || {};
            if (extra.error) record('net', label + ' échouée : ' + trunc(errText(extra.error), 200), { dur: ms, path: extra.path });
            else if (ms >= CFG.slowMs) record('slow', label + ' lente', { dur: ms, path: extra.path });
        },
        flush: flush,
        context: context,
        _queue: function () { return queue.slice(); }
    };
    root.AsuforMonitor = API;

    try { restore(); install(); detectVersion(); if (queue.length) schedule(2000); } catch (_) {}
})(typeof window !== 'undefined' ? window : null);
