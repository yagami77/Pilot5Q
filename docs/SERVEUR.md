# Serveur partagé Pilot5Q (Cloudflare)

Paquet `apps/api` (`@pilot5q/api`), et son branchement dans l'interface (`apps/web`). Sur
`pilot5q.com`, le responsable national et le directeur de jeu (DJ) travaillent depuis des appareils
différents : sessions, saison et journaux des tournois passent par le serveur, et le cockpit
continue hors ligne. Voir « Modes », « Synchronisation du journal » et « Règle de conflit ».

## Architecture

- **Deux environnements**, même code (voir « Déploiement ») :

  | Environnement    | Worker         | Base D1        | Domaine            | `ENVIRONMENT` | Déployé par                                       |
  | ---------------- | -------------- | -------------- | ------------------ | ------------- | ------------------------------------------------- |
  | production       | `pilot5q`      | `pilot5q`      | `pilot5q.com`      | `production`  | push sur `production` ou `main`, lancement manuel |
  | test (`staging`) | `pilot5q-test` | `pilot5q-test` | `test.pilot5q.com` | `staging`     | push sur `claude/**`, lancement manuel            |

  `GET /api/health` donne l'environnement ; hors production, l'interface affiche en haut de
  chaque page un ruban permanent « Environnement de test ». Les deux bases sont séparées : comptes,
  saisons et tournois de test n'atteignent jamais la production.

- **Un Worker Cloudflare par environnement**, `pilot5q` servi sur `pilot5q.com` et
  `www.pilot5q.com` :
  - le site statique (`apps/web/dist`, repli SPA) est servi directement par Cloudflare ;
  - seules les adresses `/api/*` exécutent le Worker (`run_worker_first`).
- **Une base D1** (SQLite) par environnement, `pilot5q` ou `pilot5q-test`, liaison `DB`. Schéma par migrations SQL
  (`apps/api/migrations/`), jamais à la main.
- Le Worker (TypeScript strict, routeur Hono) importe le moteur `@pilot5q/domain` depuis ses
  sources, comme `apps/web`. Un tournoi reste un journal d'événements rejoué par le domaine ; une
  saison reste un document JSON (`SeasonDocument`).
- Configuration : `apps/api/wrangler.jsonc`. Le compte, la base et le domaine y sont écrits (ce ne
  sont pas des secrets). Deux secrets, jamais dans le dépôt : le jeton d'API du déploiement (dans
  GitHub) et le code de première mise en service `SETUP_CODE` (secret du Worker).

## Schéma (`migrations/0001_init.sql` à `0004_snapshots.sql`)

| Table               | Contenu                                                                                                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `users`             | Comptes : rôle `responsable` ou `dj`, identifiant (ou email), nom affiché, mot de passe haché (PBKDF2-SHA256, sel par compte, itérations stockées), administrateur (`is_admin`), désactivation (`disabled_at`), dernière connexion. Un DJ n'a pas de mot de passe. |
| `invitations`       | Liens envoyés par un administrateur : SHA-256 du jeton, type `invite` ou `reset`, nom affiché prévu, compte visé (réinitialisation), créateur, expiration (7 jours), date d'utilisation.                                                                           |
| `password_grants`   | Jetons de changement de mot de passe (SHA-256), 5 minutes, liés à la session qui a vérifié l'ancien mot de passe.                                                                                                                                                  |
| `sessions`          | SHA-256 du jeton (jamais le jeton), utilisateur, tournoi autorisé (null pour un responsable), expiration.                                                                                                                                                          |
| `seasons`           | Document JSON de la saison, `version` (verrou optimiste), date et auteur de la dernière écriture.                                                                                                                                                                  |
| `tournaments`       | Saison, étape, nom, ville ; accès du DJ (email, code à 6 chiffres haché, expiration) ; tête du journal (`head_seq`), révision (`rev`), état de clôture ; `dj_locked_at` : clôture de l'étape par le responsable (le DJ ne fait plus que consulter).                |
| `tournament_events` | Journal : clé `(tournament_id, seq)`, type, `payload` JSON, horodatage `at`, auteur.                                                                                                                                                                               |
| `tournament_states` | État du tournoi à la tête du journal (résultat du rejeu), pour ne pas tout rejouer à chaque score. Se reconstruit depuis le journal.                                                                                                                               |
| `journal_ops`       | Trace de chaque opération : qui, quand, séquence de base, troncature, nombre d'événements ajoutés et retirés, révision obtenue (`rev`), identifiant donné par le poste (`op_id`). Les événements retirés par une annulation y sont conservés.                      |
| `auth_attempts`     | Compteurs d'essais de connexion ratés (fenêtre glissante).                                                                                                                                                                                                         |
| `snapshots`         | Instantanés automatiques d'une saison à chaque clôture d'étape (ou annulation de clôture) : documents avant et après, date, auteur, étapes concernées. 20 derniers par saison.                                                                                     |

## Routes

Réponses en JSON. Erreurs : `{ "error": { "code", "message", "details"? } }`, message en français.

| Route                                                | Accès                      | Rôle                                                                                                                                                                                   |
| ---------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                                    | public                     | État du service et de la base.                                                                                                                                                         |
| `GET /api/setup/status`                              | public                     | `{ needsSetup, available }` : vrai tant qu'aucun responsable n'existe ; `available` dit si le code de mise en service est posé.                                                        |
| `POST /api/setup`                                    | public, une seule fois     | `{ code, login, displayName, password }` : crée le premier responsable et ouvre sa session. Voir « Première mise en service ».                                                         |
| `POST /api/auth/login`                               | public                     | Responsable : `{ login, password }`.                                                                                                                                                   |
| `POST /api/auth/dj`                                  | public                     | DJ : `{ email, code, tournamentId? }`. Session limitée à UN tournoi.                                                                                                                   |
| `POST /api/auth/logout`, `GET /api/auth/me`          | session                    | Fermer / lire la session.                                                                                                                                                              |
| `POST /api/auth/password/verify`                     | responsable                | `{ currentPassword }` → `{ token, expiresAt }` : jeton de 5 minutes. 5 essais ratés par quart d'heure. Voir « Changement de mot de passe ».                                            |
| `POST /api/auth/password`                            | responsable                | `{ token, newPassword }` (12 caractères au moins). Ferme les autres sessions du compte.                                                                                                |
| `GET /api/users`                                     | administrateur             | Responsables : `{ users: [{ id, login, name, admin, disabledAt, lastLoginAt, createdAt, me }] }`, sans aucun hachage.                                                                  |
| `POST /api/users/invitations`                        | administrateur             | `{ displayName }` → `{ invitation, link }` : le lien `https://<origine>/invitation/<jeton>` n'est donné que dans cette réponse.                                                        |
| `GET /api/users/invitations`                         | administrateur             | Liens en attente (invitations et réinitialisations), sans jeton.                                                                                                                       |
| `DELETE /api/users/invitations/:id`                  | administrateur             | Annule un lien en attente (404 s'il a déjà servi).                                                                                                                                     |
| `PATCH /api/users/:id`                               | administrateur             | `{ disabled?, admin? }`. 409 `cannot_disable_self`, 409 `last_admin`. Désactiver ferme les sessions du compte et retire ses liens en attente.                                          |
| `POST /api/users/:id/reset`                          | administrateur             | Lien de réinitialisation à usage unique (remplace le précédent). 409 si le compte est désactivé.                                                                                       |
| `GET /api/invitations/:token`                        | public                     | `{ kind, displayName, login, expiresAt }` ; 404 `invitation_not_found`, 410 `invitation_expired` ou `invitation_used`.                                                                 |
| `POST /api/invitations/:token/accept`                | public, limité en essais   | Invitation : `{ login, password }` (201, compte créé) ; réinitialisation : `{ password }`. Ouvre la session. 10 échecs par adresse IP et par quart d'heure.                            |
| `GET /api/seasons`                                   | responsable                | Saisons enregistrées, la plus récente d'abord : `{ seasons: [{ id, version, updatedAt, updatedBy }] }`, sans les documents.                                                            |
| `GET /api/seasons/:id`                               | responsable                | `{ id, version, doc, updatedAt, updatedBy }`.                                                                                                                                          |
| `PUT /api/seasons/:id`                               | responsable                | `{ version, doc }` ; `version` = version lue (0 pour créer). 409 `version_conflict` sinon.                                                                                             |
| `DELETE /api/seasons/:id`                            | responsable                | Supprime la saison et tout ce qui en dépend : ses tournois, leurs journaux, les accès et les sessions de leurs DJ.                                                                     |
| `GET /api/tournaments?seasonId=`                     | responsable                | Tournois enregistrés (fiches, jamais le code du DJ).                                                                                                                                   |
| `POST /api/tournaments`                              | responsable                | `{ id?, seasonId, stage, events[], dj: { email, name?, expiresAt? } }`. Crée le tournoi, son journal initial et l'accès du DJ. Le code à 6 chiffres n'apparaît que dans cette réponse. |
| `GET /api/tournaments/:id`                           | responsable, DJ du tournoi | Fiche du tournoi.                                                                                                                                                                      |
| `POST /api/tournaments/:id/dj-access`                | responsable                | Nouveau code (code perdu, changement de DJ) ; l'ancien code et ses sessions tombent.                                                                                                   |
| `DELETE /api/tournaments/:id/dj-access`              | responsable                | « Retirer l'ouverture » : le code ne vaut plus, les sessions du DJ sont fermées. Le tournoi et son journal restent enregistrés.                                                        |
| `POST /api/tournaments/:id/dj-lock`                  | responsable                | `{ locked }` : clôture de l'étape (points attribués) ou annulation de cette clôture. Tant qu'elle vaut, le DJ lit son tournoi sans plus écrire (403 `tournament_closed`).              |
| `GET /api/tournaments/:id/journal?after=seq&rev=rev` | responsable, DJ du tournoi | `{ headSeq, rev, closureStatus, djLockedAt, after, reset, ops[], events[] }`. Voir « Lecture du journal ».                                                                             |
| `POST /api/tournaments/:id/journal`                  | voir « Droits »            | Opération atomique `{ baseSeq, baseRev?, truncateTo?, events[], opId? }`.                                                                                                              |
| `GET /api/public/tournaments/:id/tn.json`            | public                     | Tournoi au format de l'application 5 Quilles (`toLiveJson`). Cache 15 s, `ETag`.                                                                                                       |
| `GET /api/public/ranking.json`                       | public                     | Classement glissant (`appRanking`) de la saison courante, ou `?season=`. Cache 5 min, `ETag`. 404 `ranking_unavailable` s'il n'y en a pas.                                             |
| `GET /api/backup`                                    | administrateur             | Sauvegarde datée (fichier JSON) : saisons, tournois et journaux complets. Voir « Sauvegardes et restauration ».                                                                        |
| `GET /api/seasons/:id/snapshots`                     | responsable                | Instantanés de la saison, sans les documents : `{ snapshots: [{ id, takenAt, reason, stages, versionBefore, versionAfter, hasBefore, author }] }`.                                     |
| `GET /api/seasons/:id/snapshots/:n`                  | responsable                | Un instantané complet : `{ …, before, after }` (documents de saison).                                                                                                                  |

**Opération de journal.** Elle retire les événements de séquence > `truncateTo` (annulation),
puis ajoute `events`, en une seule transaction. Elle est refusée :

- 409 `journal_conflict` si `baseSeq` n'est pas la tête du journal (la réponse donne `headSeq`
  et `rev` courants). `baseRev`, facultatif, protège aussi du cas où deux journaux ont la même
  longueur (un autre poste a annulé puis ressaisi) ;
- 403 si les droits ne le permettent pas ;
- 422 `invalid_journal` si un événement est mal formé, ou si le journal résultant ne se rejoue
  pas avec le moteur du domaine.

C'est ainsi que « Annuler » et « Rétablir » du cockpit se synchronisent : une annulation est
`{ baseSeq: n, truncateTo: n - k, events: [] }`, un rétablissement un simple ajout.

**Lecture du journal.** Un poste donne ce qu'il connaît : `after` (nombre d'événements) et `rev`
(révision). Le serveur répond par la suite du journal, et signale une annulation faite ailleurs :

- `after` (dans la réponse) est la séquence à partir de laquelle `events` remplace ce que le poste
  connaît ; `reset` vaut vrai si elle est plus basse que celle demandée. Le serveur la calcule à
  partir de la trace des opérations (`journal_ops`) : c'est le point de coupe le plus bas parmi les
  annulations postérieures à `rev`. Révision inconnue du serveur, ou poste plus loin que la tête
  sans explication : tout le journal (`after: 0`) ;
- `ops` donne les identifiants (`opId`) des opérations passées depuis `rev`. Un poste dont la
  réponse à une écriture s'est perdue en route y retrouve la sienne : il sait qu'elle est passée
  et ne la renvoie pas ;
- `djLockedAt` : clôture de l'étape par le responsable, que le poste du DJ apprend ainsi.

« Saison courante » pour le classement public : la saison d'identifiant le plus grand
(« 2026-2027 ») qui a un classement non vide et qui n'est pas une saison d'essai. **À confirmer**
avec l'application 5 Quilles. Une saison d'essai n'est jamais publiée : ni son classement
(`ranking.json`, même avec `?season=`), ni ses tournois (`tn.json` répond 404). Voir « Saison
réelle et saisons d'essai ».

## Droits

- **Responsable** : tout, sauf l'administration des comptes.
- **Administrateur** (un responsable dont `is_admin` vaut 1) : en plus, les routes `/api/users/*`
  (inviter, désactiver, réactiver, donner ou retirer ce rôle, lien de réinitialisation).
- **Directeur de jeu** : lit et écrit uniquement dans SON tournoi (403 ailleurs), et seulement
  tant que le tournoi n'a jamais été clôturé et que le responsable n'a pas clôturé l'étape
  (`dj-lock`).
- **Clôture**, d'après `closureStatus` du domaine :
  - tournoi clôturé : plus personne n'écrit (403 `tournament_closed`). Seule exception : le
    responsable peut le rouvrir par un événement `tournament.reopened` ;
  - tournoi rouvert : seul le responsable écrit ; le DJ ne retrouve jamais la saisie.

## Sécurité

- Session : jeton aléatoire de 32 octets, dans un cookie `__Host-pilot5q_session`
  (`HttpOnly; Secure; SameSite=Lax; Path=/`). Seul son SHA-256 est en base. Durée : 7 jours
  (un DJ : au plus jusqu'à l'expiration de son code).
- Mots de passe et codes : PBKDF2-SHA256 (WebCrypto), comparaison à temps constant.
- Liens d'invitation et de réinitialisation : jeton de 32 octets aléatoires, dont seul le SHA-256
  est en base (comparé à temps constant) ; à usage unique, 7 jours ; jamais renvoyé après sa
  création.
- Compte désactivé : connexion refusée (403 `account_disabled`, dit seulement à qui donne le bon
  mot de passe), sessions fermées, et toute session qui subsisterait est refusée à la lecture.
- Limite d'essais sur les deux connexions et sur le changement de mot de passe : 5 échecs par
  compte et 30 par adresse IP sur une fenêtre glissante de 15 minutes (429 `too_many_attempts`,
  en-tête `Retry-After`). Code de mise en service : 5 échecs par adresse IP. Acceptation d'un lien :
  10 échecs (lien inconnu, expiré ou déjà utilisé) par adresse IP.
- **Une seule dérivation PBKDF2 par requête** (test `test/cost.test.ts`) : la connexion d'un DJ
  n'essaie que son tournoi le plus récent (un autre se désigne par `tournamentId`), et le
  changement de mot de passe se fait en deux requêtes.
- Les emails des joueurs ne sortent que par des routes à session : le document de saison
  (responsable) et le journal d'un tournoi (responsable, DJ de ce tournoi). Les deux routes
  publiques (`tn.json`, `ranking.json`) n'en contiennent pas.
- Sur l'appareil, les copies locales d'une session serveur (saison, journaux) sont retirées à la
  déconnexion, sauf ce qui n'a pas encore atteint le serveur.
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
echo 'SETUP_CODE=un-code-local-de-16-caracteres-au-moins' > apps/api/.dev.vars   # mise en service
pnpm dev:api                                           # http://localhost:8787
pnpm --filter @pilot5q/api test                        # tests (workerd + D1 locale)
pnpm --filter @pilot5q/api bench                       # mesure du coût (voir plus bas)
```

## Modes de l'interface

Détectés à l'exécution (`apps/web/src/server/mode.ts`) :

- **Mode serveur** : l'adresse du site répond à `GET /api/health` (pilot5q.com, `wrangler dev`).
  Sessions, saison et journaux passent par le serveur.
- **Mode local** : pas d'API à cette adresse (GitHub Pages `yagami77.github.io/Pilot5Q/`,
  `pnpm dev`, hors ligne au tout premier chargement). Tout reste dans le navigateur, exactement
  comme avant le serveur. C'est aussi le mode des tests.

Le dernier mode connu est mémorisé (`localStorage`, clé `pilot5q:mode`) : un appareil déjà passé
en mode serveur y reste, sans attendre le réseau, y compris quand il démarre hors ligne.

**La démonstration reste locale dans les deux modes.** Le lien « Démonstration » de l'accueil et
le compte de démonstration (`responsable` / `5quilles-demo`) ne sont jamais envoyés au serveur :
cet identifiant est aiguillé vers le fournisseur local (`auth/context.tsx`), et `POST /api/setup`
refuse de créer un compte de ce nom. Un accès de DJ ouvert par le compte de démonstration reste
lui aussi dans le navigateur.

**Deux jeux de clés IndexedDB**, pour que rien ne se mélange (`lib/storageScope.ts`) :
`pilot5q:*` pour le navigateur seul (mode local, démonstration), `pilot5q:srv:*` pour la copie
locale d'une session serveur (saison, journaux, file d'envoi). Une seule session à la fois :
ouvrir l'une ferme l'autre.

**Hors ligne.** La dernière session serveur connue de l'appareil est gardée (sans aucun secret,
le cookie étant `HttpOnly`) : serveur injoignable, l'utilisateur reste dans son espace, en mode
« hors ligne », et la session est revérifiée au retour du réseau. Un service worker
(`apps/web/public/sw.js`) permet de rouvrir ou de recharger la page sans réseau : il sert
toujours le réseau d'abord et ne se rabat sur sa copie que si le réseau ne répond pas ; il ne
touche jamais à `/api/*`.

## Première mise en service

Tant qu'aucun responsable n'existe, « Accès Responsable » affiche l'écran **Première mise en
service** à la place de la connexion : code de mise en service, identifiant, nom affiché, mot de
passe saisi deux fois (12 caractères au moins). Le mot de passe ne transite donc nulle part
ailleurs que dans ce formulaire ; il n'est gardé que haché (PBKDF2, réglages du Worker).

`POST /api/setup` est refusé : 409 si un responsable existe déjà ; 503 si le secret `SETUP_CODE`
du Worker n'est pas défini (ou fait moins de 16 caractères) ; 403 si le code ne correspond pas
(comparaison à temps constant, 5 essais par adresse IP et par quart d'heure) ; 400 si le mot de
passe fait moins de 12 caractères ou si l'identifiant est invalide ou réservé.

**Poser le code (coordinateur).** `SETUP_CODE` est un secret du Worker `pilot5q` : aucune valeur
n'est dans le dépôt. Choisir une valeur longue et aléatoire (par exemple `openssl rand -base64 24`),
puis l'enregistrer par l'API Cloudflare des secrets de Worker, avec un jeton qui a le droit
« Workers Scripts : modifier » :

```sh
curl -X PUT \
  "https://api.cloudflare.com/client/v4/accounts/52fbd9fb5cccca00acbcff58248d3e50/workers/scripts/pilot5q/secrets" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  --data '{"name":"SETUP_CODE","text":"<la valeur choisie>","type":"secret_text"}'
```

(ou, avec wrangler sur un poste autorisé : `wrangler secret put SETUP_CODE`, ou le tableau de bord
Cloudflare : Workers, `pilot5q`, Paramètres, Variables et secrets). Un secret survit aux
déploiements suivants. Transmettre la valeur au responsable par un canal sûr ; il crée son compte
sur `https://pilot5q.com/?acces=responsable`. Une fois le compte créé, la route refuse toute
nouvelle création : le secret peut être supprimé (`DELETE …/secrets/SETUP_CODE`).

Le compte créé par la mise en service est **administrateur** : c'est lui qui invite les autres
responsables (voir « Comptes des responsables »). La migration `0003_accounts.sql` a rendu
administrateurs tous les responsables qui existaient au moment où elle s'est appliquée (en
production : le compte du propriétaire, créé le 1er décembre 2026).

Le mot de passe se change ensuite dans **Paramètres, « Mon compte »** (ancien mot de passe,
nouveau saisi deux fois).

## Comptes des responsables

Plusieurs responsables nationaux, chacun avec son compte (lui, Alberto, Thierry, d'autres plus
tard). Dans **Paramètres**, un administrateur voit la carte **« Comptes »** :

- la liste des responsables : nom, identifiant, administrateur ou non, dernière connexion,
  désactivé ;
- **« Inviter un responsable »** : le nom de la personne, puis un lien
  `https://pilot5q.com/invitation/<jeton>` à copier, « valable 7 jours, à usage unique : envoyez-le
  vous-même à la personne ». Pilot5Q n'envoie aucun email ; le lien n'est affiché qu'une fois ;
- les **liens en attente** (invitations et réinitialisations), qu'on peut annuler ;
- **Désactiver / Réactiver** (on ne se désactive pas soi-même), **Lien de réinitialisation** (mot
  de passe oublié : un lien à usage unique, que l'administrateur transmet), **Rendre
  administrateur / Retirer le rôle d'administrateur** (il reste toujours au moins un
  administrateur actif).

La personne invitée ouvre le lien : la page publique `/invitation/<jeton>` lui fait choisir son
identifiant (l'identifiant `responsable` reste réservé à la démonstration) et son mot de passe,
saisi deux fois (12 caractères au moins) ; son compte est créé, non administrateur, et sa session
ouverte. Un lien de réinitialisation ne demande que le nouveau mot de passe, et ferme les autres
sessions du compte. Un lien expiré, déjà utilisé ou annulé donne un message clair.

Les bandeaux de conflit de saison nomment la personne qui a modifié (`updatedByName`, donné par
`GET /api/seasons/:id` et par le 409), quand le serveur la connaît.

**Voie de secours.** Le script d'amorçage (`seed:admin`, ci-dessous) écrit un compte
administrateur et actif : il sert aussi si plus aucun administrateur ne peut se connecter.

### Changement de mot de passe

En deux requêtes, pour qu'aucune ne fasse plus d'une dérivation PBKDF2 (environ 6 ms, pour 10 ms
de calcul permises par requête sur l'offre gratuite) : `POST /api/auth/password/verify` vérifie
l'ancien mot de passe et rend un jeton de 5 minutes, à usage unique et lié à la session ;
`POST /api/auth/password` pose le nouveau avec ce jeton. L'interface enchaîne les deux.

## Amorcer le premier responsable par script (autre voie)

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

## Saison du responsable

En mode serveur, le document de saison est chargé par `GET /api/seasons` (liste) puis
`GET /api/seasons/:id`, et enregistré par `PUT` avec verrou de version
(`apps/web/src/admin/seasonSync.ts`) :

- **envoi regroupé** : chaque modification est gardée sur l'appareil tout de suite, et une seule
  requête part quand la saisie marque une pause (1,5 s), jamais une requête par frappe, et une
  seule à la fois ;
- **copie locale** pour le hors-ligne : la saison se consulte et se modifie sans réseau, les
  modifications partent au retour ;
- **conflit (409)**, la saison a été modifiée depuis un autre appareil : la version du serveur est
  rechargée, rien n'est écrasé sur le serveur, et un bandeau le dit clairement. La version de cet
  appareil est gardée de côté et téléchargeable (« Télécharger ma version »). Le verrou porte sur
  le document entier : deux appareils qui modifient en même temps des parties différentes de la
  saison sont en conflit eux aussi ;
- une nouvelle saison (voir « Saison réelle et saisons d'essai ») est créée sur le serveur en
  version 0. Une seule saison par identifiant : si le serveur en a déjà une, rien n'est créé et
  l'accueil dit de la supprimer d'abord. Le document de la saison réelle pèse environ 130 Ko, pour
  1,9 Mo permis ;
- « Supprimer la saison » supprime sur le serveur la saison, ses tournois et les accès de leurs
  DJ (`DELETE /api/seasons/:id`), puis leurs copies locales. Refusé hors ligne.

## Saison réelle et saisons d'essai

Accueil du responsable connecté au serveur, quand aucune saison n'existe :

1. **« Démarrer la saison 2026-2027 (état réel après le TN 2) »**, choix principal
   (`realSeason()`, `apps/web/src/admin/realSeason.ts`), à partir des données réelles du dépôt
   (`apps/web/src/data/season-exemple.json`) : calendrier réel des 5 TN, 142 clubs, base des
   329 joueurs transmise par le responsable national le 11 novembre (`currentPlace` = POS_ACTUELLE,
   `lastPlace` = POS_PASSEE), classement glissant après le TN 2 (fenêtre du classeur de référence
   plus le résultat du TN 2 de chaque joueur : 129 classés, exactement le classement officiel
   publié et le `RANKING.json` réel, vérifié par les tests). TN 1 (Saint-Raphaël) et TN 2 (Ronchin)
   sont terminés et marqués « joué hors Pilot5Q » (`playedOutside`) : ni journal, ni inscriptions,
   et leur page ne propose ni ouverture au DJ ni clôture. TN 3 (Laxou), 4 et 5 sont à venir ; leurs
   dates et adresse d'inscription sont à saisir dans le calendrier. Rien n'est simulé.
2. **« Saison d'essai : rejouer le TN 2 de Ronchin »**, sur le serveur de test seulement :
   l'ancienne démonstration (saison « avant le TN 2 », avec les inscrits de Ronchin), marquée
   `kind: "test"`. Un bandeau discret mais permanent l'indique dans l'espace du responsable :
   « Saison d'essai : rien n'est publié ».
3. **« Créer une saison vide »**.

En mode local (GitHub Pages, démonstration), l'accueil ne change pas.

### Site officiel et serveur de test

Décision du propriétaire : « le site officiel doit être correct : Ronchin a déjà été joué, le
prochain tournoi est le TN 3 ; le site de test laisse la liberté de tester ce qu'on veut ». Les
**essais** — saison d'essai qui rejoue Ronchin, bouton « Jouer le week-end avec les scores réels »
d'une étape, lien « Démonstration » de l'accueil public, compte de démonstration affiché dans la
fenêtre de connexion — ne sont proposés que :

- en mode local (GitHub Pages, `pnpm dev`) ;
- sur un serveur dont `GET /api/health` donne un environnement autre que `production`
  (`test.pilot5q.com`, `ENVIRONMENT=staging`), avec le ruban « Environnement de test ».

Sur un serveur, un environnement **absent ou inconnu vaut production** : les essais n'y sont
jamais exposés par erreur (règle `trialsAllowed`, `apps/web/src/server/environment.ts`, testée
dans les deux cas). Sur le site officiel, l'accueil ne propose que la saison réelle et la saison
vide. Si une saison d'essai, ou l'ancienne saison de démonstration, y est déjà enregistrée,
l'espace du responsable n'affiche qu'un écran qui le dit et propose « Supprimer la saison
d'essai » (avec confirmation) ; une fois supprimée, l'accueil propose la saison réelle. Aucune
autre voie. Le compte de démonstration n'est plus affiché sur le site officiel, mais reste
utilisable dans le navigateur pour qui le saisit (il ne touche jamais le serveur).

**Règle pour une saison sans marqueur** (`seasonKind.ts`, côté interface et côté serveur, où elle
est écrite en SQL). Avant le marqueur, « Charger la démonstration » créait sur le serveur une
saison « avant le TN 2 » sans `kind`. Une saison sans `kind` est tenue pour une saison d'essai si
elle porte la signature de cette démonstration, que les données réelles n'ont jamais : une adresse
d'inscription sur le domaine fictif `https://inscriptions.exemple.fr/` (la démonstration en donnait
une à chaque étape), ou des inscrits importés du fichier `inscriptions-tn2-exemple.csv`. Toute
autre saison sans marqueur est une saison réelle.

**Une seule saison par identifiant.** La saison d'essai et la saison réelle ont le même
identifiant (« 2026-2027 ») : pour démarrer la saison réelle alors qu'une saison d'essai existe,
il faut d'abord supprimer celle-ci (Paramètres, « Zone sensible » ; le bandeau le rappelle).

## Ouverture d'un tournoi au DJ

« Ouvrir le TN au DJ » appelle `POST /api/tournaments` avec le journal initial et l'email du DJ.
Le code à 6 chiffres vient du serveur, qui n'en garde qu'une empreinte : il est affiché une seule
fois (il disparaît au rechargement de la page), avec « Régénérer » branché sur
`POST /api/tournaments/:id/dj-access` (le nouveau code remplace l'ancien et ferme la session du
DJ). Le DJ se connecte sur son propre appareil avec son email et ce code, et retrouve son tournoi.
« Retirer l'ouverture » retire l'accès sur le serveur ; la clôture de l'étape par le responsable
pose `dj-lock`. Dans l'espace du responsable, le cockpit suit le tournoi de l'étape affichée.

## Synchronisation du journal

Module `apps/web/src/sync` (testé hors React avec un faux serveur), branché dans
`store/tournament.tsx`.

- **Le cockpit ne dépend jamais du réseau.** Chaque changement est appliqué d'abord sur
  l'appareil, puis devient une opération `{ baseSeq, baseRev, truncateTo?, events, opId }` placée
  dans une **file persistée** (IndexedDB) et envoyée dans l'ordre : un ajout pour une saisie, une
  troncature pour « Annuler », un ajout pour « Rétablir ». La pile « Rétablir » reste locale à
  l'appareil ; elle est vidée quand le journal change du fait d'un autre appareil.
- **Hors ligne**, la file grossit ; tout part au retour du réseau (événement `online`, nouvelles
  tentatives à 1, 2, 5, 10 puis 30 secondes). L'enregistrement local contient le journal connu du
  serveur et la file, écrits ensemble : onglet fermé hors ligne puis rouvert, le journal affiché
  est reconstruit, rien n'est perdu.
- **Lecture des changements des autres** : `GET …/journal?after=&rev=` toutes les 5 secondes
  onglet visible, suspendue onglet masqué, immédiate au retour au premier plan. Le responsable qui
  regarde le cockpit voit donc les scores du DJ arriver, et une annulation faite ailleurs ramène
  son journal au point de coupe (`reset`).
- **401 / 403** (session expirée, tournoi clôturé, DJ non autorisé) : l'envoi s'arrête, le message
  du serveur est affiché tel quel, les saisies en attente restent dans la file. L'envoi reprend
  après reconnexion, ou si la clôture est levée.
- **Indicateur** dans la barre du haut, à la place du point « Prêt » : « Synchronisé »,
  « Envoi… », « Hors ligne · 3 en attente », « Conflit résolu », « Saisies non envoyées »,
  « Session expirée », « Envoi refusé ». Un clic en ouvre le détail. En mode local, l'indicateur
  d'origine ne change pas.

### Règle de conflit

Un conflit, c'est un 409 : cet appareil a des saisies en attente, et un autre a écrit entre-temps.
Le journal du serveur est rechargé, puis (`apps/web/src/sync/rebase.ts`) :

**les saisies locales sont rejouées par-dessus le journal du serveur seulement si toutes ces
conditions sont réunies :**

1. le serveur n'a fait qu'ajouter des événements (aucune annulation ailleurs) ;
2. les saisies locales ne font qu'ajouter des événements (aucune annulation ici) ;
3. des deux côtés, ce ne sont que des scores (`score.entered`) ou des arbitres (`arbitre.set`) :
   ni tirage, ni classement, ni forfait, ni billards, ni clôture ;
4. aucun match n'est touché des deux côtés ;
5. chaque match saisi ici oppose toujours les deux mêmes joueurs dans le journal du serveur ;
6. le journal obtenu se rejoue sans erreur avec le moteur de règles.

**Sinon, la version du serveur est gardée telle quelle** et les saisies locales non appliquées
sont **mises de côté** : conservées sur l'appareil, consultables dans le détail de l'indicateur
(« Saisies non envoyées »), avec « Ressaisir telles quelles » ou « Écarter » (avec confirmation).
Elles ne sont jamais supprimées en silence, et l'utilisateur est prévenu par un message.

Même traitement pour une opération que le serveur refuse pour de bon (422, journal qui ne se
rejoue pas) : version du serveur, saisies de côté. Une réponse perdue en route n'est pas un
conflit : le serveur nomme l'opération déjà passée (`ops`), elle n'est ni renvoyée ni mise de côté.

### Limites connues

- Le suivi local du DJ hors journal (documents imprimés, validations du jeudi, primes payées,
  texte d'informations), les notifications du responsable au DJ et les pièces jointes des
  convocations restent propres à chaque appareil : ils ne sont pas synchronisés.
- La règle de conflit est prudente : deux appareils qui corrigent le même match, ou dont l'un
  classe une phase pendant que l'autre saisit, donnent des « Saisies non envoyées » à ressaisir.
- Seul le tournoi affiché par le cockpit est synchronisé. Des saisies en attente pour un autre
  tournoi restent sur l'appareil et ne partent que quand ce tournoi est rouvert dans le cockpit.
- Chaque onglet visible interroge le serveur toutes les 5 secondes : 720 requêtes par heure et par
  appareil, à rapporter aux 100 000 requêtes par jour de l'offre gratuite.
- Saisie d'un score (corrigé au lot 3) : une validation donne un seul événement `score.entered`,
  aucun si le score n'a pas changé ; un match en un set n'est enregistré qu'au moment où le focus
  quitte le match (plus de score à moitié saisi dans le journal), un match en plusieurs sets à
  chaque set validé. « Annuler » retire donc la saisie en une seule action.
- Coûts non mesurés sur Cloudflare : la mise en service, la connexion, l'acceptation d'un lien et
  chacune des deux requêtes du changement de mot de passe (un hachage chacune, environ 6 ms d'après
  le banc), et le rejeu complet d'une annulation (voir « Mesure »).

## Sauvegardes et restauration

Trois filets, du plus simple au plus complet.

1. **« Télécharger une sauvegarde »** (Paramètres, carte « Sauvegarde », administrateur) :
   `GET /api/backup` rend un fichier `pilot5q-sauvegarde-AAAA-MM-JJTHHhMM.json` avec les comptes
   des responsables (sans aucun secret), toutes les saisons (documents complets, version, date et
   auteur de la dernière écriture), chaque tournoi (fiche et journal complet, événement par
   événement) et la liste des instantanés. Ni hachage de mot de passe ou de code, ni jeton (session,
   invitation) ; les seuls emails sont ceux que contiennent les documents eux-mêmes (base joueurs,
   accès du DJ). À faire au moins avant et après chaque TN, et à garder hors du serveur.
2. **Instantanés automatiques** (table `snapshots`) : à chaque écriture de la saison qui ajoute une
   clôture d'étape (ou qui en annule une), le serveur garde, dans la même transaction, le document
   d'avant (copié par la base) et celui d'après, avec la date et l'auteur. Les 20 derniers de
   chaque saison sont conservés ; ils survivent à la suppression de la saison. Ils se lisent par
   `GET /api/seasons/:id/snapshots` puis `…/snapshots/:n` (pas encore d'écran dans l'interface).
   Le document d'avant n'est omis que si les deux ensemble dépasseraient 2 Mo (taille d'une ligne
   D1).
3. **Retour arrière de la base D1** (« Time Travel » de Cloudflare, toujours actif) : la base
   `pilot5q` peut être ramenée à n'importe quelle minute des derniers jours (7 jours sur l'offre
   gratuite, 30 sur l'offre payante, selon la documentation de Cloudflare). C'est TOUTE la base qui
   revient en arrière (comptes, saisons, tournois, sessions), pas une saison seule. Commande, sur un
   poste autorisé, avec le jeton d'API (jamais depuis une session d'agent) :

   ```sh
   pnpm --filter @pilot5q/api exec wrangler d1 time-travel info pilot5q   # point de restauration actuel
   pnpm --filter @pilot5q/api exec wrangler d1 time-travel restore pilot5q --timestamp=2027-01-17T20:00:00Z
   ```

**La restauration reste une opération manuelle**, et rien de ce qui précède ne l'automatise :

- revenir sur une saison seule : relire l'instantané (ou la saison de la sauvegarde), puis
  l'enregistrer à la place de la saison courante par `PUT /api/seasons/:id` avec la version
  courante (depuis la console du navigateur, connecté en responsable) ; les autres appareils la
  rechargent d'eux-mêmes ;
- reconstruire un tournoi depuis la sauvegarde : `POST /api/tournaments` avec son identifiant et
  ses événements (un nouveau code de DJ est tiré ; l'auteur de chaque événement n'est pas repris) ;
- tout perdu (base supprimée) : migrations sur une base neuve, mise en service ou script
  d'amorçage, puis saisons et tournois comme ci-dessus. Les comptes des autres responsables sont à
  réinviter (la sauvegarde ne contient pas leurs mots de passe, par construction).

Aucun de ces gestes n'a été essayé en production.

## Parcours de bout en bout

`apps/api/e2e/lot2.e2e.mjs` : le site construit, servi par `wrangler dev` sur une base D1 neuve,
piloté par Playwright avec trois contextes de navigateur (le responsable, le DJ, un second
responsable) : (a) mise en service du responsable ; (b) chargement de la saison d'essai sur le
serveur ; (c) ouverture du TN 2 au DJ et lecture du code ; (d) connexion du DJ ; (e) le DJ saisit
des scores, le responsable les voit arriver sans recharger ; (f) le DJ passe hors ligne, saisit 3
scores, ferme et rouvre la page, revient en ligne, les 3 scores arrivent ; (g) une seule annulation
côté DJ répercutée (un événement par score saisi) ; (g') conflit réel entre les deux appareils
(409) : saisies rejouées, puis même match saisi des deux côtés et saisie mise de côté ; (h) clôture
par le DJ, écriture refusée, réouverture par le responsable ; (i) saison d'essai : bandeau, rien de
publié, sauvegarde avec le journal complet ; (j) saison d'essai supprimée, saison réelle démarrée
et publiée ; (k) invitation d'un second responsable acceptée dans un autre contexte, même saison ;
(l) l'un modifie, l'autre reçoit le bandeau de conflit avec le nom de l'auteur ; (m) désactivation
du second compte, sa session tombe ; (n) réinitialisation par lien ; (o) sauvegarde téléchargée.
Le parcours principal tourne sur l'environnement de test (`ENVIRONMENT=staging`), qui propose les
essais ; il est précédé de (p), sur un second serveur en production : ni lien ni compte de
démonstration, pas de saison d'essai proposée, saison d'essai existante signalée puis supprimée,
saison réelle démarrée (TN 2 joué hors Pilot5Q, TN 3 Laxou à venir). Résultat du 2 décembre
2026 : 18 étapes réussies sur 18.

```sh
pnpm --filter @pilot5q/web build
pnpm --filter @pilot5q/api e2e
```

Hors CI (une minute environ, et Playwright n'est pas une dépendance du dépôt : il doit être
installé sur la machine). Le script démarre et arrête lui-même le serveur ; `E2E_SHOTS=<dossier>`
garde une capture de chaque contexte en cas d'échec.

## Déploiement

`.github/workflows/deploy-cloudflare.yml` : build de `apps/web` avec `BASE_PATH=/`, migrations D1
distantes de l'environnement visé, `wrangler deploy`. Le résumé de l'exécution dit en clair
« Déployé sur test.pilot5q.com » ou « Déployé en production (pilot5q.com) ».

- **Push sur `claude/**`** (branches de travail des sessions) : environnement de **test**
  (`--env staging` : Worker `pilot5q-test`, base `pilot5q-test`, `test.pilot5q.com`). La
  production n'est pas touchée.
- **Production** (`pilot5q.com`) : push sur la branche `production` ou sur `main`, ou lancement
  manuel (GitHub, Actions, « Deploy Cloudflare », « Run workflow », choisir la branche et la cible
  `production`).
- **Promouvoir en production** ce qui a été vérifié sur `test.pilot5q.com` : soit pousser le
  même commit sur `production` (`git push origin <commit>:production`, la branche est créée au
  premier push), soit le lancement manuel ci-dessus sur la branche vérifiée. Les migrations de la
  base de production partent avec le déploiement ; une migration se vérifie donc d'abord sur la
  base de test.
- **Mise en service de l'environnement de test** : la base `pilot5q-test` part vide. Poser le
  secret `SETUP_CODE` du Worker `pilot5q-test` (même procédure que « Première mise en service »,
  en remplaçant `scripts/pilot5q` par `scripts/pilot5q-test` dans l'adresse de l'API Cloudflare),
  puis créer le premier compte sur `https://test.pilot5q.com/?acces=responsable`.

- **Un seul secret GitHub** : `CLOUDFLARE_API_TOKEN` (droits : Workers Scripts, Workers Routes
  sur la zone pilot5q.com, DNS, Zone en lecture, D1 en écriture). S'il est absent, le workflow se
  termine en succès avec le message « secret absent, déploiement ignoré ».
- **Le déploiement ne passe que par GitHub Actions.** Lancé depuis une session cloud de Claude,
  `wrangler deploy` échoue à l'envoi des fichiers statiques : le relais sécurisé de la session
  remplace l'en-tête d'autorisation par le jeton d'API, alors que cet envoi exige le jeton
  temporaire de la session d'upload (401).
- GitHub Pages (`deploy-pages.yml`, base `/Pilot5Q/`) reste la version locale de démonstration
  (tout dans le navigateur, sans serveur).

## Mesure : coût du contrôle serveur et offre gratuite

L'offre gratuite limite le calcul à **10 ms de CPU par requête**. Mesure du 1er décembre 2026,
par `pnpm --filter @pilot5q/api bench`, dans `workerd` (environnement de test), sur le journal
réel complet du TN 2 2026-2027 de Ronchin : **234 événements** (222 scores, 7 clôtures de
phase…), 49 Ko de JSON. Le journal vient du test d'or du domaine ; un journal du cockpit compte
quelques dizaines d'événements de plus (billards, arbitres).

| Mesure                                                                 | Résultat                                                                   |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `replay` complet, médiane sur 50 rejeux                                | **3,0 ms** (4 ms un par un, l'horloge de workerd ayant 1 ms de résolution) |
| `replay` complet, premier appel dans un isolat (à froid)               | 14 à 15 ms                                                                 |
| Ajout d'un score depuis l'état gardé (lire l'état, `reduce`, réécrire) | **0,20 ms**                                                                |
| Ajout d'un score de bout en bout, **avant** (journal relu et rejoué)   | 7,4 à 9,1 ms                                                               |
| Ajout d'un score de bout en bout, **après** (état gardé)               | 2,8 à 3,8 ms                                                               |
| Annulation du dernier score puis ressaisie (rejeu complet)             | 8,2 à 10,2 ms                                                              |
| `tn.json` public : état gardé / rejeu complet / 304                    | 1,6 à 1,8 ms / 8 à 8,6 ms / 0,7 à 0,9 ms                                   |
| PBKDF2-SHA256, une vérification : 25 000 / 50 000 / 100 000 itérations | 3 ms / 6 ms / 12 ms                                                        |
| Connexion du responsable à 100 000 itérations                          | 14 ms                                                                      |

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

1. **Envoi des convocations par Brevo**, avec le code du directeur de jeu (aujourd'hui affiché une
   seule fois au responsable, à lui de le transmettre).
2. **Publication vers l'application 5 Quilles** : les deux routes publiques existent ; reste à
   convenir avec l'application de l'adresse lue et de la saison courante.
3. Synchroniser ce qui reste propre à chaque appareil (voir « Limites connues ») : suivi local du
   DJ, notifications du responsable, pièces jointes.
4. Non vérifié sans accès à Cloudflare : le CPU réellement facturé (mise en service, changement de
   mot de passe, lecture toutes les 5 secondes), et le plafond d'itérations PBKDF2 de la plateforme.
