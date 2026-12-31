
export async function run({ actions, input }) {
      const { customerId, title, lines } = input;
      if (!lines.length) throw Error("Devis vide");
      const { id: quoteId } = await actions.create_quote({ customerId, title });
      for (const [index, line] of lines.entries()) {
        try {
          await actions.add_line({ quoteId, ...line });
        } catch (error) {
          throw Error("lines[" + index + "]: " + error.message);
        }
      }
      return actions.get_quote({ quoteId });
    }