import { DATABASE_SCHEMA } from "../config/schema";
import { generateText } from "./gemini";

export async function generateSQL(
  question: string
): Promise<string> {
  const prompt = `
${DATABASE_SCHEMA}

Your task is to convert the user's question into a MySQL SELECT query.

Rules:
1. Generate only SELECT queries.
2. Use only the tables and columns provided in the schema.
3. Use correct JOIN conditions when multiple tables are needed.
4. Never generate INSERT, UPDATE, DELETE, DROP, or ALTER statements.
5. Do not include explanations or Markdown formatting.
6. Return only the SQL query.

User question:
${question}
`;

  const sql = await generateText(prompt);

  return sql.trim();
}