/**
 * compta-cache.js — Copie locale de la comptabilité sur l'appareil (IndexedDB), v106
 * ==================================================================================
 * Suivi technique : la page Statistiques retéléchargeait toute la comptabilité (~1 Mo, 3 à 9 s en 3G)
 * à chaque ouverture. ComptaUI garde maintenant la dernière copie reçue ici et, à l'ouverture suivante,
 * l'affiche tout de suite puis ne retélécharge que les clients modifiés (voir compta-ui.js, « copie locale »).
 *
 * IndexedDB plutôt que localStorage : ~1 Mo ne tient pas sereinement dans le quota de localStorage
 * (partagé avec les autres caches) et l'écriture y bloque l'écran. « Vider le cache » (security.js)
 * supprime toutes les bases IndexedDB, celle-ci comprise.
 *
 * API : AsuforComptaCache.load(key) → Promise<valeur|null> ; save(key, valeur) → Promise<bool> ;
 *       remove(key) → Promise. Jamais d'exception : en cas d'échec, l'application fonctionne sans copie.
 */
(function (root) {
    'use strict';
    var DB = 'asufor-compta-cache', STORE = 'etat', VERSION = 1;
    var opening = null;

    function open() {
        if (opening) return opening;
        opening = new Promise(function (resolve) {
            try {
                if (!root.indexedDB) return resolve(null);
                var req = root.indexedDB.open(DB, VERSION);
                req.onupgradeneeded = function () { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
                req.onsuccess = function () {
                    var db = req.result;
                    db.onversionchange = function () { try { db.close(); } catch (_) {} opening = null; };
                    resolve(db);
                };
                req.onerror = function () { resolve(null); };
                req.onblocked = function () { resolve(null); };
            } catch (_) { resolve(null); }
        });
        return opening;
    }
    function tx(mode, fn) {
        return open().then(function (db) {
            if (!db) return null;
            return new Promise(function (resolve) {
                try {
                    var t = db.transaction(STORE, mode), out = null;
                    var r = fn(t.objectStore(STORE));
                    if (r) r.onsuccess = function () { out = r.result; };
                    t.oncomplete = function () { resolve(out === undefined ? null : out); };
                    t.onerror = t.onabort = function () { resolve(null); };
                } catch (_) { resolve(null); }
            });
        });
    }

    root.AsuforComptaCache = {
        load: function (key) { return tx('readonly', function (s) { return s.get(key); }); },
        save: function (key, value) { return tx('readwrite', function (s) { return s.put(value, key); }).then(function () { return true; }); },
        remove: function (key) { return tx('readwrite', function (s) { return s.delete(key); }); }
    };
})(typeof window !== 'undefined' ? window : this);
