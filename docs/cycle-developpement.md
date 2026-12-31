# Cycle de développement et persistance

**Publier transfère la configuration complète d’une application.** Si le staging
contient trois devis fictifs et la production vingt devis clients, la production
garde ses vingt devis. Une migration peut en transformer les champs sur place.

## Ce qu’on construit

| Élément | Rôle | Exemple |
| --- | --- | --- |
| [Moteur](../src/) | Exécute les actions TypeScript, contrôle les écritures et distribue les événements. | Deno, PostgreSQL, `ctx.db` |
| [Application](../apps/plomberie/) | Décrit le métier dans des fichiers JSON et TypeScript exportables. | CRM de plomberie |
| Instance | Exécute une version de l’application avec sa base, ses secrets et son historique. | Staging ou production |
| [Forge](forge.md) | Interroge les instances via leur MCP d’administration pour explorer, comparer et publier. | Interface locale et CLI |

Dans le CRM, [QuoteLine.json](../apps/plomberie/models/QuoteLine.json) définit la
quantité minimale, la remise et les relations. L’action
[create_quote_with_lines.ts](../apps/plomberie/actions/create_quote_with_lines.ts)
compose plusieurs actions pour créer un devis et ses lignes dans une transaction.
Un binding choisit comment déclencher une action privée, par exemple depuis un
outil MCP, une route HTTP, un événement ou une planification.

Modifier le fichier sur disque ne change aucune instance. De même, une édition
par MCP modifie la base de l’instance sans mettre à jour le dépôt Git.

## Suivre une évolution de bout en bout

Imaginons que le plombier souhaite enregistrer plusieurs acomptes sur un devis.
Cet exemple décrit une évolution possible du CRM.

1. **Développer sur le staging.** L’agent lit `Quote` avec `models.get`, crée
   `Payment` relié à `Quote` avec `models.put`, puis utilise `actions.put` pour
   écrire `register_payment` et adapter `get_quote`. Avec `bindings.put`, il
   expose l’enregistrement d’un acompte au MCP métier. Chaque modification
   effective de configuration crée une révision locale.
2. **Tester le comportement.** Sur un devis fictif de 500 €, enregistrer 200 €
   puis 100 €. Vérifier que le solde vaut 200 € et qu’un versement de 201 €
   échoue sans créer de troisième paiement. L’explorateur permet de lire les
   lignes. Ces écritures métier ne créent aucune révision de configuration.
3. **Choisir la version à publier.** Les deux parcours ci-dessous permettent
   de choisir précisément la source de la publication.
4. **Valider en production.** Le moteur charge les modules, vérifie les contrats
   et les références, simule les migrations et contrôle les données, puis
   annule la transaction. Cette simulation ne teste pas le calcul du solde.
5. **Publier.** Le moteur rejoue les contrôles et vérifie le plan obtenu à
   l’étape précédente. Si le plan a changé, il faut valider à nouveau. En cas
   de succès, la transaction enregistre la configuration, les éventuelles
   transformations et une révision de production. Les numéros de révision
   des deux instances sont indépendants.

### Quelle version publie-t-on ?

| Parcours | Source | Procédure |
| --- | --- | --- |
| [Forge locale](forge.md#interface-locale) | Configuration active du staging | Comparer, valider, saisir un message et confirmer. Si une révision change pendant la revue, actualiser la comparaison. |
| [Revue Git](forge.md#du-brouillon-à-la-pull-request) | Dossier issu du commit approuvé | Exporter, relire le diff, ouvrir une PR puis utiliser la [CLI](forge.md#publier-une-version-relue) depuis le commit retenu. |

Le bouton **Publier en production** ne consulte pas GitHub. Si le staging a
évolué depuis la revue, utiliser la CLI depuis le commit approuvé pour publier
exactement ce qui a été relu. La CI vérifie l’application sur une base vide.

**Vérifier les suppressions dans le diff.** Une définition absente de la
configuration proposée est retirée de la configuration active. Un modèle
retiré est archivé avec ses lignes. Les tâches en attente utilisent la version
active de leur action au moment de l’exécution.

## Où vit chaque information ?

La Forge locale utilise deux bases distinctes, `staging` et `production`.
Chaque modèle possède une table PostgreSQL du même nom. Le moteur conserve
dans `models` la définition déclarée via MCP, notamment les noms des relations
inverses. Les colonnes métier sont typées. Par exemple, `QuoteLine.quoteId` est
une clé étrangère indexée vers `Quote.id`. On peut donc lire les devis avec une
jointure SQL ordinaire.

```sql
SELECT q.number, c.name, COUNT(l.id) AS lignes
FROM "Quote" AS q
JOIN "Customer" AS c ON c.id = q."customerId"
LEFT JOIN "QuoteLine" AS l ON l."quoteId" = q.id
GROUP BY q.id, q.number, c.name;
```

Dans une action TypeScript, [`ctx.sql`](../README.md#read-only-queries-with-ctxsql)
permet de faire cette jointure en lecture seule. Les valeurs interpolées sont
liées par PostgreSQL. La requête voit les écritures déjà effectuées via `ctx.db` dans
la transaction en cours. Voir [le rapport par statut](../examples/plomberie/quote_summary.ts).

PostgreSQL applique les valeurs par défaut, les bornes numériques et les contraintes
de présence. Les booléens sont stockés sous forme de 0 ou 1. Pour les champs
facultatifs, la colonne technique `_forge_absent` permet à `ctx.db` de distinguer
une propriété absente d’un `null` explicite. Les tables archivées conservent
leurs lignes et leurs clés étrangères, qui peuvent donc empêcher une suppression.

Les changements de définition passent par la Forge ou le MCP. Le moteur peut
reconstruire une table modifiée dans une transaction. Les index et déclencheurs
ajoutés manuellement ne sont pas gérés. Une écriture SQL externe ne déclenche
pas les événements de `ctx.db`.

| Information | Stockage local | Export de l’application |
| --- | --- | --- |
| Modèles actifs, actions, événements explicites, services et bindings | Tables PostgreSQL dédiées | JSON, avec le code des actions en TypeScript |
| Migrations | Table `migrations` et état d’application | Définitions actives et code TypeScript |
| Clients, devis, lignes | `Customer`, `Quote`, `QuoteLine` | Non |
| Versions de configuration | `revisions` | Non |
| Événements émis, livraisons, mails, prochaines échéances | `emissions`, `deliveries`, `mail_outbox` et état des bindings | Non |
| Jetons et clés de services | Environnement de chaque processus, fichiers locaux `.env` pour les jetons | Seuls les alias des secrets sont exportés |

Le code et les paramètres fixes sont exportés tels quels. Ne jamais y inscrire
de clé. Les anciennes fonctions webhook sont hors du périmètre de l’export.

## Comment revenir en arrière ?

- **Commit Git** — retrouver les fichiers relus et les republier après validation.
- **Révision PostgreSQL** — [restaurer une configuration](forge.md#revenir-à-une-révision)
  via la CLI ou le MCP. La restauration crée une nouvelle révision et conserve
  les données courantes. Si une ancienne définition est incompatible avec les
  lignes actuelles, préparer une [migration compensatoire](forge.md#migrer-des-données).
- **Sauvegarde PostgreSQL** — récupérer l’état complet de la base à un instant donné.
  Utiliser un dump externe en complément des copies de lignes locales créées
  avant migration. Restaurer un dump ferait aussi reculer les devis et les files
  d’attente. Les secrets restent à gérer séparément.

Si une erreur de calcul apparaît après huit nouveaux devis, commencer par
simuler la restauration de la configuration précédente. Cela permet de vérifier
si on peut conserver les huit devis sans restaurer toute la base.
