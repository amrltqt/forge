
export async function run({ db, input, actions, events }) {
      const quote = await actions.get_quote({ quoteId: input.quoteId });
      if (!quote.lines.length) throw Error("Devis vide");
      const allowed = quote.status === "draft"
        ? ["sent"]
        : quote.status === "sent"
        ? ["accepted", "rejected"]
        : [];
      if (!allowed.includes(input.status)) throw Error("Transition interdite");
      const updated = await db.Quote.update(quote.id, { status: input.status });
      if (input.status === "accepted") {
        await events.emit("quote.accepted", {
          quoteId: quote.id,
          customerId: quote.customerId,
          totalCents: quote.totalCents,
        });
      }
      return updated;
    }