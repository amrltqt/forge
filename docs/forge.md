# La forge locale

La forge fournit deux processus Deno avec des bases PostgreSQL, des jetons et des
historiques distincts. Le staging sert de brouillon exécutable. La publication
transfère la configuration d’une application. Les données restent sur leur instance.

Pour comprendre ce que contient une application et ce qui reste dans PostgreSQL,
lire le [cycle de développement et de publication](cycle-developpement.md).

## Démarrer

Depuis la racine du dépôt, avec Docker Compose. Si la Forge existe déjà,
[préparer la conversion](#conversion-des-anciennes-bases) avant le démarrage.

```sh
docker compose up -d
docker compose ps
```

| Instance | MCP d’administration | Fichier de jetons |
| --- | --- | --- |
| Staging | http://127.0.0.1:18790/mcp/sse | `target/forge/staging.env` |
| Production locale | http://127.0.0.1:18791/mcp/sse | `target/forge/production.env` |

La première exécution génère les identifiants. Le client de développement utilise
le jeton Bearer `RUNHOOK_ADMIN_TOKEN` du staging. Réserver celui de production à
la personne ou au processus de publication. Les tokens métier et HTTP sont distincts.
Le client en ligne de commande lit le fichier de la cible. Garder `target/` hors de Git.

PostgreSQL 17 héberge deux bases et deux rôles distincts. Son port reste
interne à Docker. Les volumes `data` et `credentials` persistent après
`docker compose down`. **Ne pas utiliser `down -v` pour une mise à jour**.
Après une modification du moteur, relancer avec `docker compose up -d --build`.
Pour sauvegarder la production hors du volume, utiliser par exemple un fichier neuf.

```sh
(umask 077; set -C; docker compose exec -T postgres pg_dump -U postgres -Fc production > target/production.dump)
```

Conserver aussi les fichiers de jetons et les secrets hors du dépôt. Vérifier
périodiquement la restauration du dump dans une base de test distincte.

### Sans Docker

Avec Deno 2.9, définir `RUNHOOK_STAGING_DATABASE_URL` et
`RUNHOOK_PRODUCTION_DATABASE_URL` avec deux URI PostgreSQL distinctes.
Chaque rôle doit posséder sa base. Lancer `deno task forge start` puis
`deno task forge ui` dans un second terminal. Pour gérer les instances
séparément, préciser `staging` ou `production` après `start`. Une fois le
staging arrêté, `deno task forge start staging --fresh` archive son schéma
`public` sous un nom unique et repart à vide en conservant les jetons.

Pour un seul serveur autonome, utiliser `deno task start` avec
`RUNHOOK_DATABASE_URL`, `RUNHOOK_ENV=staging` ou `production` et un
`RUNHOOK_ADMIN_TOKEN` fort. Utiliser un seul serveur par base. Les auteurs
de code doivent être de confiance.

## Conversion des anciennes bases

Arrêter les anciens serveurs et sauvegarder le répertoire `target/forge`
avec les bases, leurs journaux éventuels et les fichiers de jetons. Au
démarrage, la Forge détecte `staging.db` et `production.db` dans ce répertoire.
Elle importe chaque fichier en lecture seule vers sa propre base PostgreSQL vide.
Les deux imports sont transactionnels et indépendants. Une erreur de contrainte
annule l’import concerné. Corriger la cause et relancer. Consulter les résultats
avec `docker compose logs forge`.

L’import conserve les identifiants, champs absents, relations, archives,
révisions, actions, fonctions, files et échéances. Il accepte aussi l’ancien
format JSON `records`. Une cible déjà importée ignore la source. Une cible
non vide sans marqueur refuse la fusion. Comparer les lignes et l’historique
avant de ranger les originaux hors du répertoire. Les fichiers SQLite restent
inchangés et ne reçoivent plus les écritures. Ne jamais relancer les anciens
serveurs en parallèle, les tâches et mails en attente pourraient partir deux fois.

Pour une base autonome, définir `RUNHOOK_DATABASE_URL` puis exécuter avant
de démarrer le serveur la commande suivante avec le chemin du fichier source.

```sh
deno run --allow-net --allow-env --allow-read scripts/import-sqlite.ts runhook.db
```

PostgreSQL réserve certains noms de colonnes système comme `ctid` et refuse
les caractères NUL dans le texte. Les requêtes `ctx.sql` utilisant des fonctions
propres à SQLite doivent être adaptées et testées en staging. Pour examiner
les contraintes et les index d’un modèle, conserver la casse de son nom.

```sh
docker compose exec postgres psql -U postgres -d staging -c '\d "QuoteLine"'
```

## Interface locale

Ouvrir [la Forge](http://127.0.0.1:18792/). Le serveur lit les jetons sur disque
et appelle les MCP d’administration. Le navigateur ne reçoit aucun jeton MCP.
Réserver cette interface à une machine de confiance. Elle écoute sur la boucle
locale, sans compte utilisateur. Les autres processus locaux peuvent accéder aux
données et publier des changements. Ne pas exposer ce port via un proxy ou un tunnel.

- **Explorateur** permet de choisir une instance. Cliquer sur une carte pour
  consulter ses champs, ses contraintes et ses relations. La molette règle
  le zoom. Faire glisser le fond pour déplacer le schéma.
- **Données** affiche le contenu du modèle sélectionné en lecture seule,
  par pages de 25 lignes. Cliquer sur une ligne pour voir son JSON complet.
  Le nouvel outil MCP admin `models.records` renvoie les compteurs sans argument
  ou une page avec `{"name":"Customer","limit":25,"offset":0}`.
- **Comparaison** affiche les écarts entre configurations actives. Après une
  modification du staging par MCP, actualiser la vue et déplier chaque changement.
  **Valider les changements** simule le remplacement complet sur la production.
  Examiner les migrations, saisir un message puis confirmer avec **Publier en production**.
  Une révision obsolète impose une nouvelle revue. Aucune PR GitHub n’est créée
  ni vérifiée automatiquement. Pour publier un commit précis, utiliser la CLI.
- **Historique** liste les révisions de l’instance choisie. La restauration reste
  disponible via la CLI ou le MCP.

## Essayer le CRM

Le dossier [apps/plomberie](../apps/plomberie) contient la configuration seule.
Sur un staging vierge, choisir soit de l’importer, soit de le construire avec
ses données fictives en utilisant le client MCP.

```sh
RUNHOOK_PORT=18790 deno run --env-file=target/forge/staging.env \
  --allow-env=RUNHOOK_ADMIN_TOKEN,RUNHOOK_MCP_TOKEN,RUNHOOK_PORT \
  --allow-net=127.0.0.1:18790 examples/plomberie/crm.js install
```

Le staging force les envois mail en aperçu, même si le service déclare Resend.
Il n’a pas besoin de clés de production. Les workers de webhooks du staging
ont aussi le réseau désactivé. Les planifications et événements s’exécutent
sur les données locales.

## Du brouillon à la pull request

1. Modifier les modèles, actions, événements, bindings et services via le MCP
   du staging. Chaque modification effective crée une révision.
2. Exporter dans un nouveau dossier. L’export refuse d’écraser des fichiers.
3. Comparer avec le dossier suivi par Git. Reporter les changements retenus
   dans `apps/<application>`, y compris les suppressions voulues, puis ouvrir une PR.
4. Le [workflow GitHub](../.github/workflows/forge.yml) teste le moteur et
   valide chaque application sur un schéma PostgreSQL vide. Aucun jeton de production
   n’est nécessaire. La revue et la fusion restent gérées par GitHub.

```sh
deno task forge export staging target/candidate
git diff --no-index apps/plomberie target/candidate
# Définir RUNHOOK_TEST_DATABASE_URL vers une base PostgreSQL de test
deno task forge check target/candidate
```

Un dossier contient `manifest.json` avec `{"version":1}`, puis un fichier JSON
par définition dans `models/`, `actions/`, `events/`, `bindings/`, `services/`
et `migrations/`. Les actions et migrations associent `nom.json` à `nom.ts`.
Un dossier absent représente une collection vide. La publication remplace
l’ensemble de la configuration. Examiner les suppressions dans le diff.

Les exports excluent les données métier, les révisions, les files et tentatives,
les dates de prochaine exécution, les événements de modèle dérivés, les clés
et les anciennes fonctions webhooks. Les alias des secrets restent dans Git.
Le code et les paramètres fixes sont exportés littéralement. Ne jamais y intégrer
de données confidentielles.

## Publier une version relue

À partir du commit approuvé, exécuter les commandes sur la machine de la forge.
Remplacer `production` par `staging` pour tester le même dossier en amont.

```sh
deno task forge diff production apps/plomberie
deno task forge validate production apps/plomberie
deno task forge apply production apps/plomberie <plan> "PR 42 — Relances"
```

Remplacer `<plan>` par le résultat de la validation de cette cible. Les outils MCP
correspondants sont `config.export`, `config.diff`, `config.validate` et
`config.apply`. Transmettre la propriété `config` renvoyée par l’export dans
`{"config": ...}`, puis ajouter `plan` et éventuellement `message` à la publication.

La validation charge les modules TypeScript, contrôle les contrats, les références
et les lignes existantes, puis annule sa transaction. Elle ne prouve pas que le
code métier est correct. La publication rejoue ces contrôles et compare le plan,
lié à l’instance, la révision, la proposition et les données transformées. En cas
de divergence il faut valider à nouveau. Les opérations métier attendent pendant
la transaction. Prévoir une fenêtre adaptée pour les grandes tables.

La production bloque les modifications directes des définitions et des anciens
webhooks. Le jeton admin permet de valider puis publier. Il n’existe pas encore
de contrôle serveur imposant une approbation GitHub ou deux utilisateurs distincts.
Les tâches déjà en file gardent leurs noms d’actions et utiliseront leur version
active. Vérifier les tâches en attente avant de retirer une action.

## Migrer des données

Pour renommer `Contact.label` en `Contact.fullName`, modifier le modèle et ses
actions, puis ajouter les deux fichiers suivants dans le dossier de l’application.

`migrations/001_rename.json`

```json
{"name":"001_rename","model":"Contact"}
```

`migrations/001_rename.ts`

```ts
export function run({ record }) {
  const { label, ...rest } = record;
  return { ...rest, fullName: label };
}
```

Le hook reçoit les champs d’une ligne et renvoie tous ses nouveaux champs.
Le moteur conserve l’identifiant. Les hooks s’exécutent par nom dans l’ordre
lexicographique, par lots de 250, sans accès à ctx.db, aux services, aux
événements ou au réseau. Écrire des fonctions déterministes. Une migration déjà
appliquée ne peut être modifiée ni rejouée sous le même nom. Utiliser un nouveau
nom pour une correction. Les transformations ne déclenchent pas de relances.
Les migrations entre plusieurs modèles et les suppressions de lignes ne sont pas
prises en charge par ces hooks.

Tester sur des données de staging représentatives. La validation sur une base
vide charge le module sans exécuter le hook sur des lignes. En production, une
nouvelle migration copie les données de toutes les tables dans un schéma
`backup_<révision>_<identifiant>` au début de la transaction. La réponse
indique le schéma dans `backup`. Un échec annule aussi la copie. Ces instantanés
ne contiennent ni index ni contraintes et partagent le volume de production.
Conserver séparément des sauvegardes complètes avec `pg_dump`.
Ces copies contiennent les données métier. Protéger leur accès et gérer leur rétention.

## Revenir à une révision

```sh
deno task forge history production
deno task forge restore production 2
deno task forge restore production 2 <plan> "Retour à la version stable"
```

Via MCP, utiliser `revisions.list`, `revisions.get` et `revisions.restore`.
Le premier appel avec `{"revision":2}` simule la restauration. Le second avec
le plan crée une nouvelle révision. Les modèles retirés sont archivés et leurs
lignes conservées. Les mails, les échéances déjà traitées et les anciennes
migrations ne sont pas rejoués. Une restauration incompatible avec les données
actuelles échoue. Préparer alors une migration compensatoire. Restaurer un dump
PostgreSQL complet ferait aussi reculer les écritures métier et les files d’attente.
