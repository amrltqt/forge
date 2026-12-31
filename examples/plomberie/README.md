# CRM de plomberie

Le client Deno configure le CRM uniquement via MCP. Il ne lit ni le code du serveur ni sa base.
Les clients, adresses, montants et statuts sont fictifs. Aucun e-mail ne part.
Les prix sont en centimes HT et la TVA de démonstration vaut 20 %, arrondie par ligne.
Les quantités sont entières. Le prix, le libellé et la TVA sont copiés sur la ligne à sa création.

## Utiliser la démo locale

Pour la démo autonome, définir `RUNHOOK_DATABASE_URL` vers une base PostgreSQL
dédiée. Pour reprendre une ancienne démo, [importer](../../docs/forge.md#conversion-des-anciennes-bases)
`target/plomberie.db` avant le premier démarrage. Avec Docker Compose, utiliser
directement le staging sur le port 18790 avec `target/forge/staging.env` et
`RUNHOOK_PORT=18790` au lieu du serveur autonome.

Le MCP métier est disponible sur `http://127.0.0.1:18787/mcp/business/sse`.
Donner à l’assistant uniquement `RUNHOOK_MCP_TOKEN` en Bearer pour le flux et les requêtes.
Réserver `http://127.0.0.1:18787/mcp/sse` et `RUNHOOK_ADMIN_TOKEN` aux agents
qui configurent le CRM. Les deux jetons distincts figurent dans `target/plomberie.env`.

Pour migrer une ancienne démo, ajouter un jeton métier aléatoire, redémarrer puis
remplacer `verify` par `bindings` dans la commande ci-dessous. Ce mode crée ou
remplace cinq bindings sans modifier les autres. Pour retirer un outil, appeler
`bindings.delete` avec son nom sans le préfixe `action.`.

Depuis la racine du dépôt, si le serveur est arrêté, le relancer avec la configuration existante.

```sh
deno run --env-file=target/plomberie.env --no-prompt --unstable-worker-options --allow-net --allow-read --allow-write --allow-env src/main.ts
```

Dans un autre terminal, vérifier les données initiales en lecture seule.

```sh
deno run --env-file=target/plomberie.env --allow-env=RUNHOOK_ADMIN_TOKEN,RUNHOOK_MCP_TOKEN,RUNHOOK_PORT --allow-net=127.0.0.1:18787 examples/plomberie/crm.js verify
```

Le test attend les valeurs exactes de départ. Après modification des données, omettre
`verify` pour simplement inspecter les outils et le schéma.

## Publier deux routes HTTP

Configurer un troisième jeton distinct `RUNHOOK_HTTP_TOKEN` dans le fichier
d’environnement avant de démarrer le serveur. Cette commande publie via MCP
`GET /api/catalog` et `GET /api/customers/:customerId/quotes`, puis compare
les résultats à ceux du MCP métier. Elle conserve les cinq outils métier.

```sh
deno run --env-file=target/plomberie.env --allow-env=RUNHOOK_ADMIN_TOKEN,RUNHOOK_MCP_TOKEN,RUNHOOK_HTTP_TOKEN,RUNHOOK_PORT --allow-net=127.0.0.1:18787 examples/plomberie/crm.js http
```

Utiliser le jeton HTTP en Bearer pour les deux routes.

## Essayer depuis un assistant MCP

> Cherche Léa Martin, retrouve ses devis, puis détaille les lignes et la TVA du devis accepté.

L’assistant peut enchaîner `action.search_customers` avec `{"query":"Martin"}`,
`action.customer_quotes` avec le `customerId`, puis `action.get_quote` avec le `quoteId`.
Pour créer un devis en un appel, utiliser `action.create_quote_with_lines` avec les
identifiants obtenus par `action.search_customers` et `action.catalog`.

```json
{
  "customerId": "<id du client>",
  "title": "Pose d’un mitigeur",
  "lines": [
    { "articleId": "<id du mitigeur>", "discountPercent": 12.5 },
    { "articleId": "<id de la main-d’œuvre>" }
  ]
}
```

Chaque ligne nécessite uniquement `articleId`. Les actions `add_line`,
`create_quote_with_line` et `create_quote_with_lines` appliquent les valeurs définies
via `actions.put` avec `quantity: { type: "integer", $default: 1 }` et
`discountPercent: { type: "number", $default: 0 }`. Une quantité de 0 reste invalide.

Le modèle `QuoteLine` définit aussi ces valeurs via `models.put`. Pour mettre à jour
uniquement le modèle sur une ancienne démo, remplacer `verify` par `constraints`.
Dans une action, voici comment enregistrer une ligne avec les valeurs du modèle.

```ts
const { id: articleId, ...snapshot } = await ctx.db.Article.get(ctx.input.articleId)
const line = await ctx.db.QuoteLine.create({ quoteId: ctx.input.quoteId, articleId, ...snapshot })
// line.quantity === 1 et line.discountPercent === 0
```

Le modèle impose `min: 1` pour la quantité entière et `min: 0, max: 100` pour
toute remise numérique. Ces bornes inclusives s’appliquent à `create` et à
`update`. La remise reste nullable. L’action `add_line` contrôle aussi le statut
du devis, le plafond de 10 000 unités et les deux décimales de la remise. Les valeurs par défaut
déclarées sur les paramètres d’une action sont indépendantes de celles du modèle.

La remise facultative `discountPercent` va de 0 à 100 avec deux décimales maximum.
Son absence vaut 0 %. Le calcul arrondit la remise au centime sur le total HT de
la ligne avant de calculer la TVA. Chaque ligne retourne `discountCents`.
Avec les tarifs de démonstration, seul le mitigeur bénéficie de 12,5 % de remise.
Le devis revient à 171,44 € TTC.

Le résultat contient le brouillon, les lignes et les totaux HT, TVA et TTC en centimes.
Fournir au moins une ligne et des quantités entières de 1 à 10 000. Si une ligne
échoue, toute la création est annulée. Les actions internes `create_quote` et `add_line` restent privées.

Seuls les brouillons sont modifiables. L’action privée `set_quote_status` passe de draft à sent,
puis à accepted ou rejected, sans envoi externe.

## Rejouer sur une nouvelle instance

Sur une autre installation, créer une configuration locale privée avant le premier démarrage.
Le mode exclusif protège tout fichier existant.

```sh
mkdir -p target
(umask 077; set -C; printf 'RUNHOOK_HOST=127.0.0.1\nRUNHOOK_PORT=18787\nRUNHOOK_ADMIN_TOKEN=%s\nRUNHOOK_MCP_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > target/plomberie.env)
```

Démarrer le serveur comme indiqué plus haut, puis exécuter la commande suivante une seule fois.
Elle refuse une instance déjà configurée. Chaque appel est indépendant, donc une interruption
peut laisser une installation partielle. Pendant le chargement des données fictives,
le script publie temporairement les actions internes. Attendre la fin de l’installation
avant de partager le jeton métier et vérifier les bindings en cas d’interruption.

```sh
deno run --env-file=target/plomberie.env --allow-env=RUNHOOK_ADMIN_TOKEN,RUNHOOK_MCP_TOKEN,RUNHOOK_PORT --allow-net=127.0.0.1:18787 examples/plomberie/crm.js install
```

## Déclencher une intervention à l’acceptation

Sur une installation vierge, `install` configure aussi les événements et vérifie
la livraison lors de l’acceptation du premier devis. Sur une ancienne démo,
remplacer `install` par `events` pour ajouter le modèle **Intervention**, définir
`quote.accepted`, publier les actions privées `set_quote_status` et
`plan_intervention`, puis les relier via le binding `on_quote_accepted`.
Ce mode remplace les définitions de ces deux actions. Les devis déjà acceptés
ne génèrent aucune intervention rétroactive.

Après validation du changement de statut, `set_quote_status` émet les identifiants
du devis et du client avec le montant TTC en centimes. Après commit,
`plan_intervention` crée une intervention au statut `to_schedule` si le devis
n’en a aucune. Inspecter les livraisons avec `events.deliveries` sur le MCP
d’administration. Les cinq outils métier restent inchangés.

## Préparer les relances chaque matin

Le mode `install` configure le binding `morning_reminders`. Sur une démo existante,
remplacer `verify` par `schedule` pour installer le modèle `QuoteReminder`, l’action
privée `prepare_quote_reminders` et le binding. Le serveur exécute cette action
chaque jour à 8 h, heure de Paris. Elle crée au maximum une tâche locale
`pending` par devis au statut `sent` et par date planifiée. Aucun message ne part.

Sur le MCP d’administration, consulter `bindings.get` avec
`{"name":"morning_reminders"}` pour connaître la prochaine échéance et
`events.deliveries` avec `{"binding":"morning_reminders"}` pour suivre les exécutions.
Pour suspendre les relances, appeler `bindings.put` avec le même nom, l’action,
le type, le cron, le fuseau et `enabled:false`.

## Prévisualiser les mails de relance

Le mode `install` configure le service `mail` en mode `preview`. Sur une démo
existante avec le modèle `QuoteReminder`, remplacer `verify` par `mail` dans
la commande de vérification. La configuration refuse de remplacer un service
déjà connecté à un fournisseur réel.

Chaque nouvelle tâche déclenche `send_quote_reminder` via
`model.QuoteReminder.created`. L’action vérifie que le devis est encore au
statut `sent` avant de préparer le mail. Le modèle garde le `messageId`.
Les anciennes tâches ne sont pas rejouées. Sur le MCP d’administration,
consulter `services.messages` avec `{"name":"mail"}` pour lire les aperçus.

Pour une instance métier avec de vrais destinataires, consulter la
[configuration Resend](../../README.md#email-services-and-secret-references).
Conserver le mode aperçu pour les données fictives de cette démo.

## Historiser les changements de statut

Le mode `model-events` ajoute à une démo existante le modèle `QuoteStatusChange`,
l’action privée `record_quote_status` et le binding `on_quote_updated`.
Le mode `install` les inclut aussi. Chaque écriture qui modifie un devis via
`ctx.db` déclenche `model.Quote.updated`. L’action compare `ctx.event.before.status`
et `ctx.event.after.status` et conserve uniquement les transitions. Les changements
antérieurs à l’installation du binding ne sont pas reconstitués.

## Composer des actions

L’action privée `create_quote_with_line` prend `customerId`, `title`, `articleId` et `quantity`.
Elle appelle `create_quote`, `add_line` puis `get_quote` dans une même transaction.
Une quantité invalide annule la création du brouillon. La liste des devis et le
changement de statut réutilisent aussi `get_quote`.

Pour ajouter les valeurs par défaut sur une démo existante, relancer le serveur à jour et
remplacer `verify` par `defaults` dans la commande du client. Ce mode (alias
`multiline` et `discounts`) ajoute le champ facultatif à `QuoteLine` et republie `get_quote`,
`add_line`, `create_quote_with_lines` et `create_quote_with_line`. Le mode
`compose` republie aussi `customer_quotes` et `set_quote_status`. Ces modes
remplacent les personnalisations des actions republiées et conservent les données.
