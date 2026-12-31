function checkPrice(cents) {
    if (cents < 0 || cents > 10000000) throw Error("Prix hors limites");
  }
export async function run({ db, input }) {
      const sku = input.sku.trim().toUpperCase();
      checkPrice(input.unitPriceCents);
      if (
        !sku || !input.unit.trim() || !input.label.trim() || input.vatBps < 0 ||
        input.vatBps > 10000
      ) throw Error("Article incorrect");
      if ((await db.Article.findMany({ sku })).length) throw Error("Référence déjà utilisée");
      return db.Article.create({ ...input, sku });
    }