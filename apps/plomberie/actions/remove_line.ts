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
      const line = await required(db.QuoteLine, input.lineId);
      await draft(db, line.quoteId);
      return db.QuoteLine.delete(line.id);
    }