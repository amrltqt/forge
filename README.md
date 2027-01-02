# Forge 0.2

Un agent de codage construit une application métier via MCP. Il envoie un changement qui crée des
tables PostgreSQL et installe des actions TypeScript. Les utilisateurs peuvent appeler les actions
exposées dès la validation de la transaction.

## Démarrer avec Codex

Depuis la racine du clone, avec Docker Compose et OpenSSL, exécuter

```sh
./setup-codex
```

Cette commande crée `.env` s’il manque, démarre Forge, détecte le port publié par Docker et
configure `forge_admin` et `forge_business` pour ce dossier. Elle peut être relancée. Les jetons
restent dans `.env` et `.codex/config.toml`, deux fichiers privés ignorés par Git. La configuration
globale de Codex reste intacte.

Pour travailler dans un dossier sans les sources de Forge, lancer `./setup-codex ../mon-crm` et
ouvrir `../mon-crm` dans Codex. Cette commande connecte le dossier à l’instance de ce clone. Changer
le dossier de travail ne change pas la base de données.

Ouvrir ce dossier comme projet de confiance dans Codex et démarrer une nouvelle conversation. Dans
la CLI, vérifier les deux connexions avec `/mcp`. Pour un premier essai, demander

> Utilise uniquement les outils MCP de Forge. Inspecte l’application avec app.describe, crée un
> modèle Quote et une action create_quote puis enregistre un devis de 500 €.

## Démarrer avec un autre client MCP

Depuis un clone neuf, avec Docker Compose et OpenSSL, créer une seule fois le fichier local de
secrets. Conserver ce fichier pour les prochains démarrages.

```sh
(umask 077; set -C; for key in POSTGRES_PASSWORD ADMIN_TOKEN BUSINESS_TOKEN; do
  printf '%s=%s\n' "$key" "$(openssl rand -hex 32)"
done > .env)
docker compose up -d --build
```

Configurer deux connexions MCP HTTP avec l’en-tête `Authorization: Bearer <jeton>`. Utiliser les
valeurs de `.env`.

| Accès                 | URL                                  | Jeton            |
| --------------------- | ------------------------------------ | ---------------- |
| Configuration et code | `http://127.0.0.1:8787/mcp`          | `ADMIN_TOKEN`    |
| Actions exposées      | `http://127.0.0.1:8787/mcp/business` | `BUSINESS_TOKEN` |

Pour un client SSE, ajouter `/sse` à chaque URL.

Réserver l’administration à un agent de confiance. Ce POC exécute une seule instance par base, avec
des appels sérialisés. Il utilise un nouveau volume PostgreSQL et ne reprend aucune donnée des
versions précédentes. `docker compose down` arrête les services en conservant les données.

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
