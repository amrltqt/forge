async function required(model, id) {
  const row = await model.get(id);
  if (!row) throw Error("Enregistrement inconnu");
  return row;
}
async function draft(db, id) {
  const quote = await required(db.Quote, id);
  if (quote.status !== "draft") throw Error("Devis verrouillé");
  return quote;
}
export async function run({ db, input }) {
      await draft(db, input.quoteId);
      if (input.quantity < 1 || input.quantity > 10000) throw Error("Quantité incorrecte");
      const percent = input.discountPercent;
      if (percent < 0 || percent > 100 || Math.round(percent * 100) / 100 !== percent) {
        throw Error("Remise incorrecte (0 à 100 %, deux décimales maximum)");
      }
      const { id: _id, ...snapshot } = await required(db.Article, input.articleId);
      return db.QuoteLine.create({ ...input, ...snapshot });
    }