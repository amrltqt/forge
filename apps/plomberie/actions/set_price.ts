function checkPrice(cents) {
    if (cents < 0 || cents > 10000000) throw Error("Prix hors limites");
  }
export function run({ db, input }) {
    checkPrice(input.unitPriceCents);
    return db.Article.update(input.articleId, { unitPriceCents: input.unitPriceCents });
  }