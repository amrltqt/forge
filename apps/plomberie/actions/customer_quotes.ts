
export async function run({ db, input, actions }) {
      const results = [];
      for (;;) {
        const quotes = await db.Customer.related(input.customerId, "quotes", {
          limit: 500,
          offset: results.length,
        });
        for (const quote of quotes) {
          const { totalCents } = await actions.get_quote({ quoteId: quote.id });
          results.push({ ...quote, totalCents });
        }
        if (quotes.length < 500) return results;
      }
    }