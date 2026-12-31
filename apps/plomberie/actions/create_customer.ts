
export async function run({ db, input }) {
      const email = input.email.trim().toLowerCase();
      if (!input.name.trim() || !input.address.trim() || !email.includes("@")) {
        throw Error(
          "Coordonnées incomplètes",
        );
      }
      if ((await db.Customer.findMany({ email })).length) throw Error("Client déjà enregistré");
      return db.Customer.create({ ...input, email });
    }