async function all(model, filter = {}) {
  const rows = [];
  for (;;) {
    const page = await model.findMany(filter, { limit: 500, offset: rows.length });
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}
export async function run({ db, schedule }) {
      const day = new Intl.DateTimeFormat("sv-SE", { timeZone: schedule.timezone }).format(
        new Date(schedule.scheduledAt),
      );
      const existing = new Set((await all(db.QuoteReminder, { day })).map((r) => r.quoteId));
      for (const quote of await all(db.Quote, { status: "sent" })) {
        if (!existing.has(quote.id)) {
          await db.QuoteReminder.create({
            quoteId: quote.id,
            day,
            status: "pending",
          });
        }
      }
    }