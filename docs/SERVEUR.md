# Serveur partagé Pilot5Q (Cloudflare)

Paquet `apps/api` (`@pilot5q/api`). Ce lot pose le serveur ; **l'interface ne s'en sert pas
encore** (elle reste sur IndexedDB, voir « Reste à faire »).

## Architecture

- **Un seul Worker Cloudflare**, `pilot5q`, servi sur `pilot5q.com` et `www.pilot5q.com` :
  - le site statique (`apps/web/dist`, repli SPA) est servi directement par Cloudflare ;
  - seules les adresses `/api/*` exécutent le Worker (`run_worker_first`).
- **Une base D1** (SQLite), `pilot5q`, liaison `DB`. Schéma par migrations SQL
  (`apps/api/migrations/`), jamais à la main.
- Le Worker (TypeScript strict, routeur Hono) importe le moteur `@pilot5q/domain` depuis ses
  sources, comme `apps/web`. Un tournoi reste un journal d'événements rejoué par le domaine ; une
  saison reste un document JSON (`SeasonDocument`).
- Configuration : `apps/api/wrangler.jsonc`. Le compte, la base et le domaine y sont écrits (ce ne
  sont pas des secrets). Le seul secret est le jeton d'API, dans GitHub.

## Schéma (`migrations/0001_init.sql`)

| Table | Contenu |
| --- | --- |
| `users` | Comptes : rôle `responsable` ou `dj`, identifiant (ou email), nom affiché, mot de passe haché (PBKDF2-SHA256, sel par compte, itérations stockées). Un DJ n'a pas de mot de passe. |
| `sessions` | SHA-256 du jeton (jamais le jeton), utilisateur, tournoi autorisé (null pour un responsable), expiration. |
| `seasons` | Document JSON de la saison, `version` (verrou optimiste), date et auteur de la dernière écriture. |
| `tournaments` | Saison, étape, nom, ville ; accès du DJ (email, code à 6 chiffres haché, expiration) ; tête du journal (`head_seq`), révision (`rev`), état de clôture. |
| `tournament_events` | Journal : clé `(tournament_id, seq)`, type, `payload` JSON, horodatage `at`, auteur. |
| `tournament_states` | État du tournoi à la tête du journal (résultat du rejeu), pour ne pas tout rejouer à chaque score. Se reconstruit depuis le journal. |
| `journal_ops` | Trace de chaque opération : qui, quand, séquence de base, troncature, nombre d'événements ajoutés et retirés. Les événements retirés par une annulation y sont conservés. |
| `auth_attempts` | Compteurs d'essais de connexion ratés (fenêtre glissante). |

## Routes

Réponses en JSON. Erreurs : `{ "error": { "code", "message", "details"? } }`, message en français.

| Route | Accès | Rôle |
| --- | --- | --- |
| `GET /api/health` | public | État du service et de la base. |
| `POST /api/auth/login` | public | Responsable : `{ login, password }`. |
| `POST /api/auth/dj` | public | DJ : `{ email, code, tournamentId? }`. Session limitée à UN tournoi. |
| `POST /api/auth/logout`, `GET /api/auth/me` | session | Fermer / lire la session. |
| `GET /api/seasons/:id` | responsable | `{ id, version, doc, updatedAt, updatedBy }`. |
| `PUT /api/seasons/:id` | responsable | `{ version, doc }` ; `version` = version lue (0 pour créer). 409 `version_conflict` sinon. |
| `POST /api/tournaments` | responsable | `{ id?, seasonId, stage, events[], dj: { email, name?, expiresAt? } }`. Crée le tournoi, son journal initial et l'accès du DJ. Le code à 6 chiffres n'apparaît que dans cette réponse. |
| `GET /api/tournaments/:id` | responsable, DJ du tournoi | Fiche du tournoi. |
| `POST /api/tournaments/:id/dj-access` | responsable | Nouveau code (code perdu, changement de DJ) ; l'ancien code et ses sessions tombent. |
| `GET /api/tournaments/:id/journal?after=seq` | responsable, DJ du tournoi | `{ headSeq, rev, closureStatus, events[] }`. |
| `POST /api/tournaments/:id/journal` | voir « Droits » | Opération atomique `{ baseSeq, baseRev?, truncateTo?, events[] }`. |
| `GET /api/public/tournaments/:id/tn.json` | public | Tournoi au format de l'application 5 Quilles (`toLiveJson`). Cache 15 s, `ETag`. |
| `GET /api/public/ranking.json` | public | Classement glissant (`appRanking`) de la saison courante, ou `?season=`. Cache 5 min, `ETag`. 404 `ranking_unavailable` s'il n'y en a pas. |

**Opération de journal.** Elle retire les événements de séquence > `truncateTo` (annulation),
puis ajoute `events`, en une seule transaction. Elle est refusée :

- 409 `journal_conflict` si `baseSeq` n'est pas la tête du journal (la réponse donne `headSeq`
  et `rev` courants). `baseRev`, facultatif, protège aussi du cas où deux journaux ont la même
  longueur (un autre poste a annulé puis ressaisi) ;
- 403 si les droits ne le permettent pas ;
- 422 `invalid_journal` si un événement est mal formé, ou si le journal résultant ne se rejoue
  pas avec le moteur du domaine.

C'est ce qui permettra à « Annuler » et « Rétablir » du cockpit de se synchroniser : une
annulation est `{ baseSeq: n, truncateTo: n - k, events: [] }`, un rétablissement un simple ajout.

« Saison courante » pour le classement public : la saison d'identifiant le plus grand
(« 2026-2027 ») qui a un classement non vide. **À confirmer** quand l'interface sera branchée.

## Droits

- **Responsable** : tout.
- **Directeur de jeu** : lit et écrit uniquement dans SON tournoi (403 ailleurs), et seulement
  tant que le tournoi n'a jamais été clôturé.
- **Clôture**, d'après `closureStatus` du domaine :
  - tournoi clôturé : plus personne n'écrit (403 `tournament_closed`). Seule exception : le
    responsable peut le rouvrir par un événement `tournament.reopened` ;
  - tournoi rouvert : seul le responsable écrit ; le DJ ne retrouve jamais la saisie.

## Sécurité

- Session : jeton aléatoire de 32 octets, dans un cookie `__Host-pilot5q_session`
  (`HttpOnly; Secure; SameSite=Lax; Path=/`). Seul son SHA-256 est en base. Durée : 7 jours
  (un DJ : au plus jusqu'à l'expiration de son code).
- Mots de passe et codes : PBKDF2-SHA256 (WebCrypto), comparaison à temps constant.
- Limite d'essais sur les deux connexions : 5 échecs par compte et 30 par adresse IP sur une
  fenêtre glissante de 15 minutes (429 `too_many_attempts`, en-tête `Retry-After`).
- CORS fermé : aucune ouverture, et toute écriture dont l'en-tête `Origin` désigne un autre site
  est refusée. Les écritures exigent `Content-Type: application/json`.
- Rien de sensible dans les journaux du Worker (ni corps de requête, ni cookie).
- Le cookie est propre à chaque nom de domaine : une session ouverte sur `www.pilot5q.com` ne
  vaut pas sur `pilot5q.com`. Rediriger l'un vers l'autre serait plus simple pour les utilisateurs.

## Lancer en local

Aucun compte Cloudflare n'est nécessaire : tout tourne dans `workerd`, avec une base D1 locale.

```sh
pnpm install
pnpm --filter @pilot5q/web build                       # le Worker sert apps/web/dist
pnpm --filter @pilot5q/api seed:admin --login <identifiant>   # premier responsable (local)
pnpm dev:api                                           # http://localhost:8787
pnpm --filter @pilot5q/api test                        # tests (workerd + D1 locale)
pnpm --filter @pilot5q/api bench                       # mesure du coût (voir plus bas)
```

## Amorcer le premier responsable

Il n'y a aucun mot de passe par défaut. Le script demande le mot de passe au clavier (12
caractères au moins), ou en tire un au hasard (`--generate`, affiché une seule fois), le hache
sur votre machine, et n'envoie que le hachage et le sel.

- **En local** : `pnpm --filter @pilot5q/api seed:admin --login <identifiant> --name "<Nom>"`.
- **En production**, au choix :
  1. sans rien installer : `pnpm --filter @pilot5q/api seed:admin --login <identifiant> --print`
     affiche le SQL ; le coller dans la console de la base `pilot5q` (tableau de bord Cloudflare,
     D1) ;
  2. avec wrangler : `CLOUDFLARE_API_TOKEN=… pnpm --filter @pilot5q/api seed:admin --login
     <identifiant> --remote`, qui lance `wrangler d1 execute DB --remote --file <SQL>`.

Relancer le script sur un identifiant existant change son mot de passe et ferme ses sessions.

## Déploiement

`.github/workflows/deploy-cloudflare.yml`, sur push de `main` et `claude/**` : build de
`apps/web` avec `BASE_PATH=/`, migrations D1 distantes, `wrangler deploy`.

- **Un seul secret GitHub** : `CLOUDFLARE_API_TOKEN` (droits : Workers Scripts, Workers Routes
  sur la zone pilot5q.com, DNS, Zone en lecture, D1 en écriture). S'il est absent, le workflow se
  termine en succès avec le message « secret absent, déploiement ignoré ».
- **Le déploiement ne passe que par GitHub Actions.** Lancé depuis une session cloud de Claude,
  `wrangler deploy` échoue à l'envoi des fichiers statiques : le relais sécurisé de la session
  remplace l'en-tête d'autorisation par le jeton d'API, alors que cet envoi exige le jeton
  temporaire de la session d'upload (401).
- GitHub Pages (`deploy-pages.yml`, base `/Pilot5Q/`) reste l'environnement de recette.

## Mesure : coût du contrôle serveur et offre gratuite

L'offre gratuite limite le calcul à **10 ms de CPU par requête**. Mesure du 1er décembre 2026,
par `pnpm --filter @pilot5q/api bench`, dans `workerd` (environnement de test), sur le journal
réel complet du TN 2 2026-2027 de Ronchin : **234 événements** (222 scores, 7 clôtures de
phase…), 49 Ko de JSON. Le journal vient du test d'or du domaine ; un journal du cockpit compte
quelques dizaines d'événements de plus (billards, arbitres).

| Mesure | Résultat |
| --- | --- |
| `replay` complet, médiane sur 50 rejeux | **3,0 ms** (4 ms un par un, l'horloge de workerd ayant 1 ms de résolution) |
| `replay` complet, premier appel dans un isolat (à froid) | 14 à 15 ms |
| Ajout d'un score depuis l'état gardé (lire l'état, `reduce`, réécrire) | **0,20 ms** |
| Ajout d'un score de bout en bout, **avant** (journal relu et rejoué) | 7,4 à 9,1 ms |
| Ajout d'un score de bout en bout, **après** (état gardé) | 2,8 à 3,8 ms |
| Annulation du dernier score puis ressaisie (rejeu complet) | 8,2 à 10,2 ms |
| `tn.json` public : état gardé / rejeu complet / 304 | 1,6 à 1,8 ms / 8 à 8,6 ms / 0,7 à 0,9 ms |
| PBKDF2-SHA256, une vérification : 25 000 / 50 000 / 100 000 itérations | 3 ms / 6 ms / 12 ms |
| Connexion du responsable à 100 000 itérations | 14 ms |

Les lignes « de bout en bout » sont du temps écoulé, allers-retours avec la base locale compris
(une simple lecture de session prend déjà 0,5 à 0,8 ms) : le calcul n'en est qu'une partie.

**Parade retenue.** Rejouer tout le journal à chaque score prenait 3 à 4 ms de calcul, et 15 ms à
froid : trop près de la limite. Le serveur garde donc l'état à la tête du journal
(`tournament_states`). Pour un ajout, il repart de cet état et n'applique que les nouveaux
événements avec `reduce` du domaine : le résultat est le même qu'un rejeu complet (vérifié par un
test sur tout le week-end de Ronchin, opération par opération), pour 0,2 ms au lieu de 3. Le
rejeu complet reste utilisé pour une annulation, et une fois par tournoi après chaque déploiement
(l'état gardé porte l'identifiant du déploiement qui l'a calculé, car le moteur a pu changer).
`ctx.waitUntil` n'a pas été retenu : il déplace le calcul après la réponse sans le réduire.

**Mot de passe.** 100 000 itérations (12 ms) dépassent à elles seules la limite. Le réglage par
défaut est donc **50 000** (`PBKDF2_ITERATIONS` dans `wrangler.jsonc`, environ 6 ms). C'est en
dessous des recommandations actuelles (600 000) : la protection repose surtout sur un mot de passe
long (le script en tire un de 25 caractères) et sur la limite d'essais. Le nombre d'itérations
est stocké avec chaque hachage : on peut le relever plus tard (100 000 au plus sur les Workers,
plafond de la plateforme non reproduit en local).

**Ce que le banc ne dit pas.** Il mesure du temps écoulé sur une machine de développement (Xeon
2,3 GHz), pas le CPU facturé par Cloudflare, dont les serveurs et le compteur sont différents. Un
contrôle en Node natif donne le même ordre de grandeur (3,6 ms par rejeu). Les valeurs à froid
dépendent de l'état de l'isolat, imprévisible en production. La documentation de Cloudflare
indique qu'un dépassement occasionnel est toléré, et qu'un dépassement répété coupe la requête
(erreur 1102) : rien de cela n'a été vérifié en conditions réelles.

**Conclusion.** Le chemin courant (saisie d'un score, lecture publique, session) tient largement
dans l'offre gratuite. Trois cas rares s'approchent de la limite ou la dépassent à froid :
l'annulation, la première opération d'un tournoi après un déploiement, et la connexion. À
surveiller dans les journaux du Worker après la mise en service ; si des erreurs 1102
apparaissent, les remèdes sont des points de reprise intermédiaires de l'état (annulation), une
baisse de `PBKDF2_ITERATIONS`, ou l'offre payante (5 $ par mois, 30 s de CPU).

Autres limites de l'offre gratuite à connaître : 100 000 requêtes par jour ; D1 : 5 millions de
lignes lues et 100 000 lignes écrites par jour, 2 Mo par ligne (donc par document de saison : le
serveur refuse au-delà de 1,9 Mo). Une saisie de score écrit 4 lignes.

Piste côté domaine, hors de ce lot : les 48 scores des poules National coûtent 2,6 ms sur les
3,6 ms d'un rejeu (les huitièmes sont recalculés à chaque score).

## Reste à faire

1. **Brancher l'interface** (lot suivant) : connexion, chargement et synchronisation du journal
   (`baseSeq` / `rev`, reprise sur 409), saison avec verrou optimiste. `apps/web` n'appelle
   aujourd'hui aucune de ces routes.
2. **Envoi des convocations par Brevo**, avec le code du directeur de jeu (aujourd'hui renvoyé
   une seule fois au responsable, à lui de le transmettre).
3. **Publication vers l'application 5 Quilles** : les deux routes publiques existent ; reste à
   convenir avec l'application de l'adresse lue et de la saison courante.
4. Changement de mot de passe depuis l'interface (aujourd'hui : relancer le script d'amorçage).
5. Non vérifié sans accès à Cloudflare : le déploiement réel (migrations distantes, domaines),
   le CPU réellement facturé, et le plafond d'itérations PBKDF2 de la plateforme.
