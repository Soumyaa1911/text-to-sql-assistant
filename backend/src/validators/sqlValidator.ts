import { Parser } from "node-sql-parser";
import type { Select, With } from "node-sql-parser";

const parser = new Parser();

const ALLOWED_DATABASE = "olist_db";

// Tables our application is allowed to access
const ALLOWED_TABLES = [
  "customers",
  "orders",
  "order_items",
];

interface ValidationState {
  approvedTableCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSelectAst(value: unknown): value is Select {
  return isRecord(value) && value.type === "select";
}

function getCteName(cte: With): string | null {
  const name = cte.name?.value;

  return typeof name === "string" && name.length > 0
    ? name.toLowerCase()
    : null;
}

function validateSelectSafetyClauses(select: Select): string | null {
  if (!isRecord(select)) {
    return "Could not validate SELECT clauses!";
  }

  const withClause = select["with"];

  if (withClause !== null && !Array.isArray(withClause)) {
    return "Could not validate the SELECT CTE clause!";
  }

  const options = select["options"];

  if (
    options !== null &&
    (!Array.isArray(options) || options.length > 0)
  ) {
    return "Unapproved SELECT options are not allowed!";
  }

  const into = select["into"];

  if (!isRecord(into) || !Object.prototype.hasOwnProperty.call(into, "position")) {
    return "Could not validate the SELECT INTO clause!";
  }

  if (into.position !== null || Object.keys(into).length !== 1) {
    return "SELECT INTO clauses are not allowed!";
  }

  const lockingRead = select["locking_read"];

  if (lockingRead === null) {
    return null;
  }

  if (typeof lockingRead !== "string") {
    return "Could not validate the SELECT locking clause!";
  }

  if (lockingRead.length > 0) {
    return "SELECT locking clauses are not allowed!";
  }

  return null;
}

function validateSelect(
  select: Select,
  inheritedCteNames: ReadonlySet<string>,
  state: ValidationState,
): string | null {
  const safetyError = validateSelectSafetyClauses(select);

  if (safetyError) {
    return safetyError;
  }

  const visibleCteNames = new Set(inheritedCteNames);

  for (const cte of select.with ?? []) {
    const cteName = getCteName(cte);

    if (!cteName || !isSelectAst(cte.stmt?.ast)) {
      return "Could not validate a CTE query!";
    }

    const cteScope = new Set(visibleCteNames);

    if (isRecord(cte) && cte.recursive === true) {
      cteScope.add(cteName);
    }

    const cteError = validateSelect(cte.stmt.ast, cteScope, state);

    if (cteError) {
      return cteError;
    }

    visibleCteNames.add(cteName);
  }

  const sources = Array.isArray(select.from)
    ? select.from
    : select.from === null
      ? []
      : [select.from];

  for (const source of sources) {
    if (!isRecord(source)) {
      return "Could not validate a table reference!";
    }

    if (source.type === "dual") {
      continue;
    }

    if ("expr" in source) {
      if (!isRecord(source.expr) || !isSelectAst(source.expr.ast)) {
        return "Could not validate a table reference!";
      }

      continue;
    }

    if (
      typeof source.table !== "string" ||
      !("db" in source) ||
      (source.db !== null && typeof source.db !== "string")
    ) {
      return "Could not validate a table reference!";
    }

    const tableName = source.table.toLowerCase();
    const databaseName = source.db;

    if (databaseName === null && visibleCteNames.has(tableName)) {
      continue;
    }

    if (
      typeof databaseName === "string" &&
      databaseName.toLowerCase() !== ALLOWED_DATABASE
    ) {
      return `Access to database '${databaseName}' is not allowed!`;
    }

    if (!ALLOWED_TABLES.includes(tableName)) {
      return `Access to table '${tableName}' is not allowed!`;
    }

    state.approvedTableCount += 1;
  }

  for (const [key, value] of Object.entries(select)) {
    if (key === "with" || key === "tableList" || key === "columnList" || key === "loc") {
      continue;
    }

    const nestedError = validateNestedSelects(value, visibleCteNames, state);

    if (nestedError) {
      return nestedError;
    }
  }

  return null;
}

function validateNestedSelects(
  value: unknown,
  visibleCteNames: ReadonlySet<string>,
  state: ValidationState,
): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const nestedError = validateNestedSelects(item, visibleCteNames, state);

      if (nestedError) {
        return nestedError;
      }
    }

    return null;
  }

  if (!isRecord(value)) {
    return null;
  }

  if (value.type === "var") {
    return "User and system variables are not allowed!";
  }

  if (value.type === "assign") {
    return "Variable assignments are not allowed!";
  }

  if (isSelectAst(value)) {
    return validateSelect(value, visibleCteNames, state);
  }

  for (const [key, child] of Object.entries(value)) {
    if (key === "tableList" || key === "columnList" || key === "loc") {
      continue;
    }

    const nestedError = validateNestedSelects(child, visibleCteNames, state);

    if (nestedError) {
      return nestedError;
    }
  }

  return null;
}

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

    const state: ValidationState = { approvedTableCount: 0 };
    const validationError = validateSelect(ast, new Set(), state);

    if (validationError) {
      return {
        valid: false,
        message: validationError,
      };
    }

    if (state.approvedTableCount === 0) {
      return {
        valid: false,
        message: "SELECT query must reference at least one approved table!",
      };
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