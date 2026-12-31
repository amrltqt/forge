async function required(model, id) {
  const row = await model.get(id);
  if (!row) throw Error("Enregistrement inconnu");
  return row;
}
async function all(model, filter = {}) {
  const rows = [];
  for (;;) {
    const page = await model.findMany(filter, { limit: 500, offset: rows.length });
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}
async function detail(db, id) {
  const quote = await required(db.Quote, id);
  const customer = await required(db.Customer, quote.customerId);
  const lines = (await all(db.QuoteLine, { quoteId: id })).map((line) => {
    const grossCents = line.unitPriceCents * line.quantity;
    const discountBps = Math.round((line.discountPercent ?? 0) * 100);
    const discountCents = Math.round(grossCents * discountBps / 10000);
    const netCents = grossCents - discountCents;
    const vatCents = Math.round(netCents * line.vatBps / 10000);
    return { ...line, discountCents, netCents, vatCents, totalCents: netCents + vatCents };
  });
  const netCents = lines.reduce((n, l) => n + l.netCents, 0);
  const vatCents = lines.reduce((n, l) => n + l.vatCents, 0);
  if (!Number.isSafeInteger(netCents + vatCents)) throw Error("Montant trop élevé");
  return { ...quote, customer, lines, netCents, vatCents, totalCents: netCents + vatCents };
}
export function run({ db, input }) {
      return detail(db, input.quoteId);
    }