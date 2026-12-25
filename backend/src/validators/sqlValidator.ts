import { Parser } from "node-sql-parser";

const parser = new Parser();

// Tables our application is allowed to access
const ALLOWED_TABLES = [
  "customers",
  "orders",
  "order_items",
];

export function validateSQL(sql: string): {
  valid: boolean;
  message: string;
} {
  try {
    // Parse the SQL query
    const ast = parser.astify(sql, {
      database: "MySQL",
    });

    // Block multiple SQL statements
    if (Array.isArray(ast)) {
      return {
        valid: false,
        message: "Multiple SQL statements are not allowed!",
      };
    }

    // Allow only SELECT statements
    if (ast.type !== "select") {
      return {
        valid: false,
        message: "Only SELECT queries are allowed!",
      };
    }

    // Extract tables used in the query
    const tables = parser.tableList(sql, {
      database: "MySQL",
    });

    // Check whether every table is approved
    for (const table of tables) {
      const tableName = table.split("::").pop()?.toLowerCase();

      if (!tableName || !ALLOWED_TABLES.includes(tableName)) {
        return {
          valid: false,
          message: `Access to table '${tableName}' is not allowed!`,
        };
      }
    }

    return {
      valid: true,
      message: "SQL query passed validation!",
    };

  } catch (error) {
    return {
      valid: false,
      message: "Invalid SQL query!",
    };
  }
}