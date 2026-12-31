
export function run({ db, input }) {
    if (!input.title.trim()) throw Error("Objet requis");
    return db.Quote.create({
      ...input,
      number: "DEV-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
      createdAt: new Date().toISOString(),
      status: "draft",
    });
  }