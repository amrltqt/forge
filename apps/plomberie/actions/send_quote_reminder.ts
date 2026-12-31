
export async function run({ event, db, actions, services }) {
      const reminder = await db.QuoteReminder.get(event.after.id);
      if (!reminder || reminder.status !== "pending") return;
      const quote = await actions.get_quote({ quoteId: reminder.quoteId });
      if (quote.status !== "sent") {
        return db.QuoteReminder.update(reminder.id, {
          status: "cancelled",
        });
      }
      const amount = (quote.totalCents / 100).toLocaleString("fr-FR", {
        style: "currency",
        currency: "EUR",
      });
      const message = await services.mail.send({
        to: quote.customer.email,
        subject: "Votre devis " + quote.number + " — " + quote.title,
        text: "Bonjour " + quote.customer.name + ",\n\nAvez-vous pu consulter notre devis pour « " +
          quote.title + " » (" + amount +
          " TTC) ? N’hésitez pas à répondre à ce mail si vous avez des questions.\n\nBonne journée,\nL’équipe plomberie",
      });
      return db.QuoteReminder.update(reminder.id, {
        messageId: message.id,
        status: message.status === "preview" ? "preview" : "queued",
      });
    }