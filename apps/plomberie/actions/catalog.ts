async function all(model, filter = {}) {
  const rows = [];
  for (;;) {
    const page = await model.findMany(filter, { limit: 500, offset: rows.length });
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}
export function run({ db }) {
      return all(db.Article);
    }