# Suivi technique (super-admin)

Écran **Accueil → Suivi technique** (`suivi/suivi.html`), réservé au super-admin : plantages,
erreurs, blocages, lenteurs et coupures réseau des **deux** applications (Admin et Relevage).

## Capture : `monitor.js`

Fichier **identique** dans ADMIN-FORAGE et ASUFOR-RELEVAGE, chargé en premier dans chaque page
(`<script src="monitor.js" data-app="admin|relevage">`). Il écrit dans
`monitoring/events/{AAAA-MM-JJ}/{id}` avec le SDK Firebase déjà chargé par la page.

| Type | Ce qui est capté |
|------|------------------|
| `crash` | erreur JavaScript non rattrapée, promesse rejetée sans traitement |
| `error` | `console.error` (erreurs gérées : synchro, écriture, chargement…) |
| `resource` | script / feuille de style / image qui ne se charge pas |
| `lag` / `freeze` | interface bloquée ≥ 300 ms / gelée ≥ 3 s |
| `slow` / `net` | lecture Firebase ≥ 3 s (`sync.js` safeGet, tournée Relevage) / en échec |
| `stuck` | écran de chargement bloqué (chien de garde de `loader.js`, échec affiché) |
| `offline` | connexion perdue puis retrouvée (durée) |
| `perf` | temps d'ouverture de chaque page |

Garde-fous : pas de doublon dans une page (compteur ×N, renvoi au plus une fois par minute),
40 événements par page, 300 par appareil et par jour, textes tronqués, file locale pour les
événements produits hors ligne ou avant la connexion. Le suivi ne bloque jamais l'application.

## Règles Firebase (à publier)

Le nœud `monitoring` doit être ajouté à `database.rules.json` (même fichier dans les deux
dépôts) puis publié : sans lui, les événements sont refusés et l'écran affiche
« Lecture refusée ». Lecture et purge : super-admin ; écriture : tout compte connecté
(agents compris), **ajout seulement** ; champs et tailles validés.

## Entretien

Bouton « Supprimer les événements de plus de 30 jours » en bas de l'écran.
