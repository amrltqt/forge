async function all(model, filter = {}) {
  const rows = [];
  for (;;) {
    const page = await model.findMany(filter, { limit: 500, offset: rows.length });
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}
export async function run({ db, input }) {
      return (await all(db.Customer)).filter((c) =>
        [c.name, c.email, c.address].some((v) =>
          v.toLowerCase().includes(input.query.trim().toLowerCase())
        )
      );
    }