// sw.js — Service Worker Sat-eau Admin
//
// Stratégie (v93, d'après le Suivi technique : 11 à 14 s par ouverture de page en 3G) :
//  • App shell (pages, scripts, styles, icônes locaux, liste APP_SHELL) : CACHE D'ABORD.
//    Le téléphone affiche la page sans attendre le réseau. Les fichiers sont pré-cachés
//    ensemble, en une fois, à l'installation de chaque nouvelle version (cache: 'reload'
//    pour ne jamais reprendre une copie périmée du cache HTTP) : pages et scripts restent
//    toujours d'une même version, jamais mélangés.
//  • SDK Firebase (www.gstatic.com/firebasejs/<version>/…) : cache d'abord. Ces URL portent
//    leur numéro de version et ne changent jamais ; cache séparé, conservé entre versions.
//  • Autres ressources locales : réseau d'abord, cache en secours hors ligne.
//  • Données Firebase (firebaseio.com), Auth, autres CDN : jamais mis en cache.
//  • Page hors-ligne dédiée (offline.html) si aucune version en cache.
//
// ⚠️ RÈGLE ABSOLUE : à CHAQUE modification d'un fichier de l'application, incrémenter
//    CACHE_NAME ci-dessous. Sinon les téléphones gardent l'ancienne version (cache d'abord).
//    Le changement de sw.js déclenche l'installation de la nouvelle version, puis pwa.js
//    recharge la page automatiquement (controllerchange).

const CACHE_NAME = 'asufor-cache-v123';
// SDK Firebase : URL versionnées immuables, cache conservé d'une version de l'app à l'autre.
const SDK_CACHE = 'asufor-firebase-sdk';

// App shell relatif à la racine du scope (le SW est à la racine admin/)
const APP_SHELL = [
    './',
    './index.html',
    './offline.html',
    './manifest.json',
    './pwa.js',
    './billing.js',
    './compta.js',
    './closure-worker.js',
    './compta-cache.js',
    './compta-ui.js',
    './loader.js',
    './sync.js',
    './data-cache.js',
    './security.js',
    './biometric.js',
    './crypto.js',
    './admin-config.js',
    './firebase-config.js',
    './forage-context.js',
    './superadmin-village.js',
    './monitor.js',
    './abonnement-guard.js',
    './provisioning.js',
    './home/accueil.html',
    './counter/list.html',
    './statistiques/stats.html',
    './statistiques/stats.css',
    './statistiques/stats.js',
    './statistiques/abonnement.js',
    './impression/impression.html',
    './compte/releve.html',
    './compte/releve.css',
    './compte/recu.html',
    './reset/zero.html',
    './agents/agent.html',
    './admin/admin.html',
    './equipe/equipe.html',
    './suivi/suivi.html',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/logo.png',
    './icons/apple-touch-icon.png',
    './icons/favicon-16.png',
    './icons/favicon-32.png',
];

// Domaines à ne JAMAIS mettre en cache localement
const NEVER_CACHE = [
    'firebaseapp.com',
    'googleapis.com',
    'gstatic.com',
    'firebase.io',
    'firebaseio.com',
    'cdnjs.cloudflare.com',
    'cdn.jsdelivr.net',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'flaticon.com',
];

function shouldCache(url) {
    if (!url.startsWith('http://') && !url.startsWith('https://')) return false;
    return !NEVER_CACHE.some(d => url.includes(d));
}

// ── INSTALL : pré-cache de l'app shell ──
self.addEventListener('install', (e) => {
    console.log('[SW] Installation ' + CACHE_NAME);
    e.waitUntil(
        caches.open(CACHE_NAME).then(cache =>
            // addAll échoue si un seul fichier manque → on tolère les absences
            Promise.allSettled(APP_SHELL.map(u => cache.add(new Request(u, { cache: 'reload' }))))
        ).then(() => self.skipWaiting())
    );
});

// ── ACTIVATE : purge des anciens caches ──
self.addEventListener('activate', (e) => {
    console.log('[SW] Activation ' + CACHE_NAME);
    e.waitUntil(
        caches.keys().then(keys =>
            Promise.all(keys.filter(k => k !== CACHE_NAME && k !== SDK_CACHE).map(k => {
                console.log('[SW] Suppression ancien cache :', k);
                return caches.delete(k);
            }))
        ).then(() => self.clients.claim())
    );
});

// ── MESSAGE : mise à jour immédiate demandée par pwa.js ──
self.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

// URL absolues de l'app shell (sans paramètres) : servies depuis le cache d'abord.
const SHELL_URLS = new Set(APP_SHELL.map(u => new URL(u, self.registration.scope).href));
const isFirebaseSdk = (url) => /^https:\/\/www\.gstatic\.com\/firebasejs\/[0-9][^/]*\//.test(url);
const stripSearch = (url) => { const u = new URL(url); u.search = ''; u.hash = ''; return u.href; };

function offlineResponse(req) {
    if (req.destination === 'document' || req.mode === 'navigate') {
        return caches.match('./offline.html').then(off =>
            off || new Response(
                '<!doctype html><meta charset="utf-8"><title>Hors ligne</title>' +
                '<body style="font-family:system-ui;text-align:center;padding:48px;background:#0f172a;color:#fff">' +
                '<h2>📡 Hors ligne</h2><p>Reconnectez-vous pour accéder à Sat-eau Admin.</p></body>',
                { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
            )
        );
    }
    return Promise.resolve(new Response('', { status: 503 }));
}

function cacheable(response) {
    return response && response.status === 200 && (response.type === 'basic' || response.type === 'cors') && !response.bodyUsed;
}

// ── FETCH ──
self.addEventListener('fetch', (e) => {
    const req = e.request;
    const url = req.url;
    if (req.method !== 'GET') return;

    // 1) SDK Firebase versionné : cache d'abord (cache séparé, jamais purgé par les versions).
    if (isFirebaseSdk(url)) {
        e.respondWith(
            // Téléchargé en mode CORS (gstatic l'autorise) même pour un <script> classique : la réponse est
            // lisible (statut vérifié) au lieu d'être « opaque », donc jamais une erreur mise en cache.
            caches.open(SDK_CACHE).then(cache => cache.match(url, { ignoreVary: true }).then(hit => hit ||
                fetch(url, { mode: 'cors', credentials: 'omit' }).then(response => {
                    if (cacheable(response)) cache.put(url, response.clone()).catch(() => {});
                    return response;
                }, () => fetch(req))))
        );
        return;
    }

    if (!shouldCache(url)) return;

    // 2) App shell : cache d'abord (version cohérente pré-cachée à l'installation), réseau si absent.
    const shellKey = stripSearch(url);
    if (SHELL_URLS.has(shellKey)) {
        e.respondWith(
            caches.open(CACHE_NAME).then(cache => cache.match(shellKey, { ignoreVary: true }).then(hit => hit || fetch(req).then(response => {
                if (cacheable(response) && response.type === 'basic') cache.put(shellKey, response.clone()).catch(() => {});
                return response;
            }).catch(() => offlineResponse(req))))
        );
        return;
    }

    // 3) Autres ressources locales : réseau d'abord, cache en secours.
    e.respondWith(
        fetch(req).then(response => {
            if (cacheable(response)) {
                const clone = response.clone();
                caches.open(CACHE_NAME).then(c => c.put(req, clone).catch(() => {}));
            }
            return response;
        }).catch(() => caches.match(req).then(cached => cached || offlineResponse(req)))
    );
});
