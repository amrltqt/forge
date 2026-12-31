
export async function run({ db, event }) {
      const { before, after } = event;
      if (before.status === after.status) return;
      return db.QuoteStatusChange.create({
        quoteId: after.id,
        previous: before.status,
        current: after.status,
        deliveryId: event.deliveryId,
      });
    }