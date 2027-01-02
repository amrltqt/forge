# Forge 0.2

Un agent de codage construit une application métier via MCP. Il envoie un changement qui crée des
tables PostgreSQL et installe des actions TypeScript. Les utilisateurs peuvent appeler les actions
exposées dès la validation de la transaction.

## Créer une application avec Codex

Depuis le clone de Forge, avec Docker Compose et OpenSSL, lancer

```sh
./setup-codex ../mon-crm
```

Ouvrir `../mon-crm` comme projet de confiance dans Codex, démarrer une conversation et demander

> Utilise Forge pour créer un CRM avec des clients et des notes d’intervention. Je veux pouvoir
> chercher par mot-clé dans les notes.

Le script démarre Forge et configure les deux connexions MCP du dossier. `forge_admin` sert à
construire l’application et `forge_business` à l’utiliser. Sans dossier, le script configure le
clone.

Pour utiliser le même CRM avec le seul accès métier, lancer
`./setup-codex --business-only ../metier` et ouvrir `../metier` dans Codex. Cette option limite les
connexions MCP du projet. Une personne ayant accès à Docker ou au fichier `.env` du serveur peut
toujours récupérer le jeton admin.

Le script peut être relancé. Il actualise les URL et jetons dans `.codex/config.toml` sans modifier
la configuration globale de Codex. Après une mise à jour des URL, le relancer et ouvrir une nouvelle
conversation.

## Connecter un autre client MCP

Pour démarrer le serveur seul, lancer `./start`. Il crée `.env` au premier démarrage. Ouvrir
[Forge](http://127.0.0.1:8787/) et saisir le jeton du rôle voulu. La page affiche les URL de ce rôle
et permet de copier une URL seule ou la configuration Codex complète, jeton inclus. Le jeton reste
dans la mémoire de la page jusqu’à la déconnexion ou au rechargement. La déconnexion ne vide pas le
presse-papiers et ne révoque pas le jeton.

Pour une connexion manuelle, utiliser l’en-tête `Authorization: Bearer <jeton>`.

| Usage                  | URL HTTP     | URL SSE          | Jeton dans `.env` |
| ---------------------- | ------------ | ---------------- | ----------------- |
| Utiliser l’application | `/mcp`       | `/sse/mcp`       | `BUSINESS_TOKEN`  |
| Modifier l’application | `/admin/mcp` | `/sse/admin/mcp` | `ADMIN_TOKEN`     |

En local, l’URL métier est `http://127.0.0.1:8787/mcp`. Pour un téléphone, il faut un serveur
accessible en HTTPS et un client compatible avec les jetons Bearer. Utiliser uniquement l’URL
métier, par exemple `https://crm.example.com/mcp`, et le jeton métier. Par défaut, Docker publie
Forge uniquement sur la machine locale.

Conserver `.env` et `.codex/config.toml` privés. Réserver l’administration à un agent de confiance.
Ce POC exécute une seule instance par base, avec des appels sérialisés. `docker compose down` arrête
les services en conservant les données.

## Héberger sur Coolify

Créer une application depuis ce dépôt Git avec la stratégie Docker Compose et le seul fichier
`/compose.yaml`. Le fichier `compose.override.yaml` publie le port pour le développement local.
Utiliser une application par client, avec trois valeurs distinctes générées chacune par
`openssl rand -hex 32` pour `POSTGRES_PASSWORD`, `ADMIN_TOKEN` et `BUSINESS_TOKEN`. Conserver ces
valeurs lors des redéploiements.

Associer le domaine HTTPS au service `forge` sur le port interne `8787`. Déployer, puis ouvrir le
domaine et saisir un jeton. Transmettre uniquement le jeton métier aux utilisateurs de
l’application. Le contrôle Docker appelle `GET /health`. Cette route publique renvoie un corps vide
et le statut `200` si Forge peut lire le registre PostgreSQL en trois secondes, sinon `503`.

## Premier changement

Lire `app.describe`. La réponse contient un guide du moteur avec un exemple complet. Sur une
application vide, `head` vaut `null`. Envoyer ces arguments à `changes.push` sur la connexion
d’administration.

```json
{
  "id": "001_devis",
  "parent": null,
  "operations": [
    {
      "op": "model.put",
      "name": "Quote",
      "fields": { "totalCents": "integer" }
    },
    {
      "op": "action.put",
      "name": "create_quote",
      "description": "Créer un devis en centimes",
      "parameters": { "totalCents": "integer" },
      "exposed": true,
      "code": "export async function run({ input, db }) { if (input.totalCents <= 0) throw Error('Montant invalide'); return await db.Quote.create(input); }"
    }
  ]
}
```

Sur la connexion métier, deux outils sont disponibles dès le début de la conversation.
`actions.list` retourne les actions exposées et leurs schémas à jour. Appeler `actions.run` avec
`{"name":"create_quote","input":{"totalCents":50000}}` pour obtenir l’identifiant du devis et son
montant. Si le client affiche déjà `create_quote`, on peut aussi l’appeler directement avec
`{"totalCents":50000}`.

- Chaque changement indique le dernier `head` comme `parent`. Une erreur annule tout le lot.
  Renvoyer le même changement avec le même identifiant est sans effet.
- `model.put` attend la définition complète. Champs disponibles — `string`, `integer`, `string?`,
  `integer?` et `{"references":"Quote"}`. Après création, seuls les ajouts de champs facultatifs
  sont admis. Forge génère `id`.
- `action.put` remplace une action. Elle reste privée si `exposed` est absent ou faux. Les noms
  `actions_list` et `actions_run` sont réservés. `app.describe` avec `{"name":"create_quote"}`
  renvoie aussi sa source. Une action dispose de `await db.Quote.create(data)`, `get(id)`,
  `update(id, patch)`, `findMany(filter)`, `search(field, text, filter)` et
  `await actions.autre(input)`. Les sous-appels partagent la transaction et le délai de 1,5 seconde.
  Le worker n’a aucun accès direct au disque, au réseau ou aux variables d’environnement.
- `await db.Client.update(id, { telephone })` modifie le téléphone et conserve les autres champs.
  `await db.Note.search("texte", "réfection", { clientId })` cherche une sous-chaîne littérale dans
  PostgreSQL en ignorant la casse et les accents. Omettre le filtre pour chercher chez tous les
  clients.
- `changes.list` renvoie le journal dans l’ordre, éventuellement après un identifiant avec
  `{"after":"001_devis"}`. Pour reconstruire l’application, soumettre chaque changement à
  `changes.push` sur une base vide. Les données métier restent sur l’instance d’origine.

## Vérifier

Avec Deno 2.9.9 et `TEST_DATABASE_URL` pointant vers une base PostgreSQL 17 de test, exécuter
`deno task test`. Le [scénario MCP](tests/erp_test.js) ajoute des acomptes à un devis existant,
vérifie le solde et rejoue le journal.
