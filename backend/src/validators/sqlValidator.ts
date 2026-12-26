import { Parser } from "node-sql-parser";
import type { Select, With } from "node-sql-parser";

const parser = new Parser();

const MAX_SQL_QUERY_BYTES = 8192;
const MAX_JOINS_PER_SELECT_BRANCH = 4;
const MAX_NESTED_SELECT_DEPTH = 3;
const MAX_CTE_DEFINITIONS = 5;
const MAX_CTE_NESTING_DEPTH = 3;
const MAX_UNION_BRANCHES = 4;
const ALLOWED_DATABASE = "olist_db";

// Tables our application is allowed to access
const ALLOWED_TABLES = [
  "customers",
  "orders",
  "order_items",
];

const ALLOWED_AGGREGATE_FUNCTIONS = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
]);

const ALLOWED_SCALAR_FUNCTIONS = new Set([
  "ABS",
  "ROUND",
  "COALESCE",
  "IFNULL",
  "LOWER",
  "UPPER",
]);

const ALLOWED_EXPRESSION_NODE_TYPES = new Set([
  "backticks_quote_string",
  "binary_expr",
  "bool",
  "boolean",
  "bit_string",
  "case",
  "column_ref",
  "date",
  "datetime",
  "default",
  "double_quote_string",
  "dual",
  "else",
  "expr_list",
  "full_hex_string",
  "hex_string",
  "natural_string",
  "null",
  "number",
  "origin",
  "param",
  "regex_string",
  "select",
  "single_quote_string",
  "star",
  "string",
  "time",
  "timestamp",
  "unary_expr",
  "var_string",
  "when",
]);

interface ValidationState {
  approvedTableCount: number;
}

interface ComplexityState {
  visitedSelects: WeakSet<object>;
  cteDefinitionCount: number;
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

function validateQueryComplexity(ast: Select): string | null {
  const state: ComplexityState = {
    visitedSelects: new WeakSet(),
    cteDefinitionCount: 0,
  };

  return validateSelectComplexity(ast, 0, 0, state);
}

function validateSelectComplexity(
  select: Select,
  selectDepth: number,
  cteDepth: number,
  state: ComplexityState,
): string | null {
  let branch: unknown = select;
  let unionBranchCount = 0;
  const branches: Select[] = [];

  while (branch !== null && branch !== undefined) {
    if (!isSelectAst(branch)) {
      return "Could not validate a SELECT branch!";
    }

    if (state.visitedSelects.has(branch)) {
      break;
    }

    state.visitedSelects.add(branch);
    branches.push(branch);
    unionBranchCount += 1;

    if (unionBranchCount > MAX_UNION_BRANCHES) {
      return `UNION chains may contain at most ${MAX_UNION_BRANCHES} SELECT branches!`;
    }

    branch = branch._next;
  }

  for (const currentBranch of branches) {
    if (selectDepth > MAX_NESTED_SELECT_DEPTH) {
      return `Nested SELECT depth may not exceed ${MAX_NESTED_SELECT_DEPTH}!`;
    }

    const sources = Array.isArray(currentBranch.from)
      ? currentBranch.from
      : currentBranch.from === null
        ? []
        : [currentBranch.from];

    let joinCount = 0;

    for (const source of sources) {
      if (!isRecord(source)) {
        continue;
      }

      if (Object.prototype.hasOwnProperty.call(source, "join")) {
        joinCount += 1;
      }
    }

    if (joinCount > MAX_JOINS_PER_SELECT_BRANCH) {
      return `A SELECT branch may contain at most ${MAX_JOINS_PER_SELECT_BRANCH} JOINs!`;
    }

    const ctes = currentBranch.with;

    if (ctes !== null && !Array.isArray(ctes)) {
      return "Could not validate the SELECT CTE clause!";
    }

    if (Array.isArray(ctes)) {
      for (const cte of ctes) {
        state.cteDefinitionCount += 1;

        if (state.cteDefinitionCount > MAX_CTE_DEFINITIONS) {
          return `A query may define at most ${MAX_CTE_DEFINITIONS} CTEs!`;
        }

        if (!isRecord(cte) || !isRecord(cte.stmt) || !isSelectAst(cte.stmt.ast)) {
          return "Could not validate a CTE query!";
        }

        const nestedCteDepth = cteDepth + 1;

        if (nestedCteDepth > MAX_CTE_NESTING_DEPTH) {
          return `CTE nesting depth may not exceed ${MAX_CTE_NESTING_DEPTH}!`;
        }

        const cteError = validateSelectComplexity(
          cte.stmt.ast,
          selectDepth,
          nestedCteDepth,
          state,
        );

        if (cteError) {
          return cteError;
        }
      }
    }

    for (const [key, value] of Object.entries(currentBranch)) {
      if (
        key === "with" ||
        key === "_next" ||
        key === "tableList" ||
        key === "columnList" ||
        key === "loc"
      ) {
        continue;
      }

      const nestedError = validateNestedSelectComplexity(
        value,
        selectDepth,
        cteDepth,
        state,
      );

      if (nestedError) {
        return nestedError;
      }
    }
  }

  return null;
}

function validateNestedSelectComplexity(
  value: unknown,
  parentSelectDepth: number,
  cteDepth: number,
  state: ComplexityState,
): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const nestedError = validateNestedSelectComplexity(
        item,
        parentSelectDepth,
        cteDepth,
        state,
      );

      if (nestedError) {
        return nestedError;
      }
    }

    return null;
  }

  if (!isRecord(value)) {
    return null;
  }

  if (isSelectAst(value)) {
    return validateSelectComplexity(
      value,
      parentSelectDepth + 1,
      cteDepth,
      state,
    );
  }

  for (const [key, child] of Object.entries(value)) {
    if (key === "tableList" || key === "columnList" || key === "loc") {
      continue;
    }

    const nestedError = validateNestedSelectComplexity(
      child,
      parentSelectDepth,
      cteDepth,
      state,
    );

    if (nestedError) {
      return nestedError;
    }
  }

  return null;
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

function validateFunctionNode(
  node: Record<string, unknown>,
  isAggregate: boolean,
): string | null {
  const allowedNodeKeys = new Set(["type", "name", "args", "over", "loc"]);

  if (Object.keys(node).some((key) => !allowedNodeKeys.has(key))) {
    return "Could not validate function structure!";
  }

  let functionName: string;

  if (isAggregate) {
    const windowError = validateNoWindowClause(node);

    if (windowError) {
      return windowError;
    }

    if (typeof node.name !== "string") {
      return "Could not validate aggregate function name!";
    }

    functionName = node.name.toUpperCase();

    if (!isRecord(node.args) || !Object.prototype.hasOwnProperty.call(node.args, "expr")) {
      return "Could not validate aggregate function arguments!";
    }

    if (!ALLOWED_AGGREGATE_FUNCTIONS.has(functionName)) {
      return `Aggregate function '${functionName}' is not allowed!`;
    }

    return null;
  }

  const windowError = validateNoWindowClause(node);

  if (windowError) {
    return windowError;
  }

  if (
    !isRecord(node.name) ||
    Object.keys(node.name).length !== 1 ||
    !Object.prototype.hasOwnProperty.call(node.name, "name") ||
    !Array.isArray(node.name.name) ||
    node.name.name.length !== 1
  ) {
    return "Qualified or malformed function names are not allowed!";
  }

  const namePart = node.name.name[0];

  if (
    !isRecord(namePart) ||
    namePart.type !== "default" ||
    typeof namePart.value !== "string"
  ) {
    return "Could not validate function name!";
  }

  functionName = namePart.value.toUpperCase();

  if (
    !isRecord(node.args) ||
    node.args.type !== "expr_list" ||
    !Array.isArray(node.args.value)
  ) {
    return "Could not validate function arguments!";
  }

  if (!ALLOWED_SCALAR_FUNCTIONS.has(functionName) && functionName !== "NOT") {
    return `Function '${functionName}' is not allowed!`;
  }

  if (functionName === "NOT" && node.args.value.length !== 1) {
    return "Could not validate NOT expression!";
  }

  return null;
}

function validateNoWindowClause(node: Record<string, unknown>): string | null {
  if (!Object.prototype.hasOwnProperty.call(node, "over")) {
    return "Could not validate function window clause!";
  }

  return node.over === null
    ? null
    : "Windowed functions are not allowed!";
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

  if (value.type === "function" || value.type === "aggr_func") {
    const functionError = validateFunctionNode(
      value,
      value.type === "aggr_func",
    );

    if (functionError) {
      return functionError;
    }
  } else if (
    typeof value.type === "string" &&
    !ALLOWED_EXPRESSION_NODE_TYPES.has(value.type)
  ) {
    return `SQL expression type '${value.type}' is not allowed!`;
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

function isMySqlDashCommentFollower(character: string | undefined): boolean {
  if (character === undefined) {
    return false;
  }

  const code = character.charCodeAt(0);

  return code <= 0x20 || code === 0x7f;
}

function scanSqlComments(sql: string): string | null {
  let index = 0;
  let quote: "'" | "\"" | "`" | null = null;

  while (index < sql.length) {
    const character = sql[index];

    if (quote !== null) {
      if (character === "\\") {
        let backslashCount = 1;

        while (sql[index + backslashCount] === "\\") {
          backslashCount += 1;
        }

        if (
          backslashCount % 2 === 1 &&
          sql[index + backslashCount] === quote
        ) {
          return "Backslash-escaped quotes are not allowed because SQL mode may change their meaning!";
        }

        index += backslashCount;
        continue;
      }

      if (character === quote) {
        if (sql[index + 1] === quote) {
          index += 2;
          continue;
        }

        quote = null;
      }

      index += 1;
      continue;
    }

    if (character === "'" || character === "\"" || character === "`") {
      quote = character;
      index += 1;
      continue;
    }

    if (character === "/" && sql[index + 1] === "*") {
      const commentMarker = sql[index + 2];

      if (commentMarker === "!" || commentMarker === "+") {
        return "Executable comments and optimizer hints are not allowed!";
      }

      if (
        (commentMarker === "M" || commentMarker === "m") &&
        sql[index + 3] === "!"
      ) {
        return "MariaDB executable comments are not allowed!";
      }

      let commentEnd = index + 2;

      while (
        commentEnd < sql.length &&
        !(sql[commentEnd] === "*" && sql[commentEnd + 1] === "/")
      ) {
        commentEnd += 1;
      }

      if (commentEnd >= sql.length) {
        return "Unterminated block comments are not allowed!";
      }

      index = commentEnd + 2;
      continue;
    }

    if (character === "#") {
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") {
        index += 1;
      }

      continue;
    }

    if (character === "-" && sql[index + 1] === "-") {
      if (!isMySqlDashCommentFollower(sql[index + 2])) {
        return "Ambiguous '--' syntax is not allowed!";
      }

      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") {
        index += 1;
      }

      continue;
    }

    index += 1;
  }

  if (quote !== null) {
    return "Unterminated quoted SQL content is not allowed!";
  }

  return null;
}

export function validateSQL(sql: string): {
  valid: boolean;
  message: string;
} {
  if (Buffer.byteLength(sql, "utf8") > MAX_SQL_QUERY_BYTES) {
    return {
      valid: false,
      message: `SQL query exceeds the maximum length of ${MAX_SQL_QUERY_BYTES} UTF-8 bytes!`,
    };
  }

  try {
    const commentError = scanSqlComments(sql);

    if (commentError) {
      return {
        valid: false,
        message: commentError,
      };
    }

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

    const complexityError = validateQueryComplexity(ast);

    if (complexityError) {
      return {
        valid: false,
        message: complexityError,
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