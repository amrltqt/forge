
export async function run({ db, input, event }) {
      if ((await db.Intervention.findMany({ quoteId: input.quoteId })).length) return;
      return db.Intervention.create({
        quoteId: input.quoteId,
        status: "to_schedule",
        deliveryId: event.deliveryId,
      });
    }