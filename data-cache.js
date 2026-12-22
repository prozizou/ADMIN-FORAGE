/**
 * data-cache.js — Cache local partagé des données Firebase ASUFOR
 *
 * Objectif : permettre un affichage INSTANTANÉ (avant même la réponse
 * réseau) en réutilisant la dernière copie connue des données, et la
 * conserver d'une session à l'autre (localStorage, pas seulement en
 * mémoire) — voir home/accueil.html "Vider le cache" pour la purge
 * manuelle complète (service worker + IndexedDB), indépendante de ceci.
 *
 * Volontairement minimal : lecture/écriture JSON sécurisées, une clé par
 * jeu de données (ex. un chemin Firebase précis), aucune dépendance.
 *
 * API globale :
 *   AsuforCache.read(key)        → valeur désérialisée, ou null si absente/corrompue
 *   AsuforCache.write(key, val)  → sérialise et persiste (silencieux si échec, ex. quota)
 *   AsuforCache.writeSoon(key, val) → idem, un peu plus tard et seulement si la valeur a changé
 *   AsuforCache.remove(key)      → supprime l'entrée
 */
(function () {
    'use strict';

    var PREFIX = 'asufor_cache_v1:';
    var pending = {}, lastText = {}, timer = null;

    function read(key) {
        try {
            var raw = localStorage.getItem(PREFIX + key);
            if (!raw) return null;
            var value = JSON.parse(raw);
            lastText[key] = raw;                  // v118 : une valeur identique n'est pas réécrite
            return value;
        } catch (_) {
            return null;
        }
    }

    function write(key, value) {
        try {
            var text = JSON.stringify(value);
            localStorage.setItem(PREFIX + key, text);
            lastText[key] = text;
        } catch (_) {
            // Quota dépassé ou stockage indisponible (mode privé strict) : on
            // dégrade silencieusement — l'app reste fonctionnelle sans cache.
        }
    }

    // v118 : écriture différée (hors de la tâche qui affiche) et sautée si le texte est identique à la
    // dernière copie écrite (avant : ~400 relevés réécrits dans localStorage à chaque changement, pendant l'affichage).
    function flushSoon() {
        timer = null;
        Object.keys(pending).forEach(function (key) {
            var value = pending[key]; delete pending[key];
            try {
                var text = JSON.stringify(value);
                if (lastText[key] === text) return;
                localStorage.setItem(PREFIX + key, text);
                lastText[key] = text;
            } catch (_) {}
        });
    }
    function writeSoon(key, value, delay) {
        pending[key] = value;
        if (!timer) timer = setTimeout(flushSoon, delay == null ? 1500 : delay);
    }
    try { window.addEventListener('pagehide', function () { if (timer) { clearTimeout(timer); flushSoon(); } }); } catch (_) {}

    function remove(key) {
        delete lastText[key]; delete pending[key];
        try { localStorage.removeItem(PREFIX + key); } catch (_) {}
    }

    window.AsuforCache = { read: read, write: write, writeSoon: writeSoon, remove: remove };
})();
