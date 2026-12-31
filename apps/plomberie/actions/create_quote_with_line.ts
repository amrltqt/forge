
export async function run({ actions, input }) {
      const { customerId, title, ...line } = input;
      const { id: quoteId } = await actions.create_quote({ customerId, title });
      await actions.add_line({ quoteId, ...line });
      return actions.get_quote({ quoteId });
    }