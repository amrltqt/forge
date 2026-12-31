// Action parameters: { status: "string" }
export async function run({ sql, input }: {
  sql: (parts: TemplateStringsArray, ...values: string[]) => Promise<unknown[]>;
  input: { status: string };
}) {
  return await sql`
    SELECT c.name AS customer, COUNT(DISTINCT q.id) AS quotes,
           COUNT(l.id) AS lines, COALESCE(SUM(l.quantity), 0) AS units
    FROM Customer AS c
    JOIN Quote AS q ON q.customerId = c.id
    LEFT JOIN QuoteLine AS l ON l.quoteId = q.id
    WHERE q.status = ${input.status}
    GROUP BY c.id, c.name
    ORDER BY quotes DESC, c.name, c.id
    LIMIT 500
  `;
}
