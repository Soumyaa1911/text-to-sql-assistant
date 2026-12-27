import mysql from "mysql2/promise";
import { Parser } from "node-sql-parser";
import type { Select } from "node-sql-parser";
import { readOnlyDb } from "../config/db";
import { validateSQL } from "../validators/sqlValidator";

const DEFAULT_ROW_LIMIT = 100;
const MAX_ROW_LIMIT = 500;
const MAX_EXECUTION_WAIT_MS = 5000;
const MAX_SERVER_EXECUTION_MS = 5000;

const parser = new Parser();

export class SqlExecutionError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 500 | 504,
  ) {
    super(message);
    this.name = "SqlExecutionError";
  }
}

interface SqlExecutionResult {
  rows: unknown[];
  rowCount: number;
  limit: number;
}

interface BoundedQuery {
  sql: string;
  limit: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function remainingTime(deadline: number): number {
  const remaining = deadline - Date.now();

  if (remaining <= 0) {
    throw new SqlExecutionError("Query execution exceeded the 5,000 ms limit.", 504);
  }

  return remaining;
}

async function acquireConnection(deadline: number) {
  const connectionPromise = readOnlyDb.getConnection();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;

  const pendingConnection = connectionPromise.then((connection) => {
    if (timedOut) {
      connection.release();
    }

    return connection;
  });

  try {
    return await Promise.race([
      pendingConnection,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(
            new SqlExecutionError(
              "Query execution exceeded the 5,000 ms limit.",
              504,
            ),
          );
        }, remainingTime(deadline));
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function getLiteralLimitValue(value: unknown): number {
  if (
    !isRecord(value) ||
    value.type !== "number" ||
    typeof value.value !== "number" ||
    !Number.isSafeInteger(value.value) ||
    value.value < 0
  ) {
    throw new SqlExecutionError(
      "Parameterized or invalid LIMIT/OFFSET values are not supported.",
      400,
    );
  }

  return value.value;
}

function enforceRowLimit(sql: string, requestedLimit: number): BoundedQuery {
  const ast = parser.astify(sql, { database: "MySQL" });

  if (Array.isArray(ast) || ast.type !== "select") {
    throw new SqlExecutionError("Only a single SELECT query can be executed.", 400);
  }

  let lastBranch: Select = ast;
  const visitedBranches = new Set<Select>();

  while (lastBranch._next) {
    if (visitedBranches.has(lastBranch)) {
      throw new SqlExecutionError("Could not safely apply the result limit.", 400);
    }

    visitedBranches.add(lastBranch);
    lastBranch = lastBranch._next;
  }

  if (lastBranch.limit === null) {
    lastBranch.limit = {
      seperator: "",
      value: [{ type: "number", value: requestedLimit }],
    };
  } else {
    const limit = lastBranch.limit;
    const countIndex = limit.seperator === "," ? 1 : 0;
    const offsetIndex = limit.seperator === "," || limit.seperator === "offset"
      ? (limit.seperator === "," ? 0 : 1)
      : null;

    if (
      !["", ",", "offset"].includes(limit.seperator) ||
      limit.value.length !== (offsetIndex === null ? 1 : 2) ||
      countIndex >= limit.value.length
    ) {
      throw new SqlExecutionError(
        "Parameterized or invalid LIMIT/OFFSET values are not supported.",
        400,
      );
    }

    const existingCount = getLiteralLimitValue(limit.value[countIndex]);

    if (offsetIndex !== null) {
      getLiteralLimitValue(limit.value[offsetIndex]);
    }

    const effectiveLimit = Math.min(existingCount, requestedLimit);
    limit.value[countIndex] = { type: "number", value: effectiveLimit };
  }

  const boundedSql = parser.sqlify(ast, { database: "MySQL" });
  const validation = validateSQL(boundedSql);

  if (!validation.valid) {
    throw new SqlExecutionError(validation.message, 400);
  }

  const boundedAst = parser.astify(boundedSql, { database: "MySQL" });

  if (Array.isArray(boundedAst) || boundedAst.type !== "select") {
    throw new SqlExecutionError("Could not safely apply the result limit.", 400);
  }

  let boundedLastBranch = boundedAst;
  while (boundedLastBranch._next) {
    boundedLastBranch = boundedLastBranch._next;
  }

  const boundedLimit = boundedLastBranch.limit;

  if (!boundedLimit) {
    throw new SqlExecutionError("Could not safely apply the result limit.", 400);
  }

  const boundedCountIndex = boundedLimit.seperator === "," ? 1 : 0;
  const effectiveLimit = getLiteralLimitValue(
    boundedLimit.value[boundedCountIndex],
  );

  return {
    sql: boundedSql,
    limit: effectiveLimit,
  };
}

function isTimeoutError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }

  return (
    error.code === "PROTOCOL_SEQUENCE_TIMEOUT" ||
    error.code === "ER_QUERY_TIMEOUT" ||
    error.code === "ER_STATEMENT_TIMEOUT"
  );
}

function getSessionExecutionLimit(rows: unknown): number {
  if (!Array.isArray(rows) || !isRecord(rows[0])) {
    throw new Error("Invalid session setting response.");
  }

  const value = Number(rows[0].max_execution_time);

  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid session setting value.");
  }

  return value;
}

export async function executeSQL(
  sql: string,
  requestedLimit: number = DEFAULT_ROW_LIMIT,
): Promise<SqlExecutionResult> {
  if (
    typeof requestedLimit !== "number" ||
    !Number.isSafeInteger(requestedLimit) ||
    requestedLimit < 1 ||
    requestedLimit > MAX_ROW_LIMIT
  ) {
    throw new SqlExecutionError(
      `Result limit must be an integer between 1 and ${MAX_ROW_LIMIT}.`,
      400,
    );
  }

  const validation = validateSQL(sql);

  if (!validation.valid) {
    throw new SqlExecutionError(validation.message, 400);
  }

  const boundedQuery = enforceRowLimit(sql, requestedLimit);
  const deadline = Date.now() + MAX_EXECUTION_WAIT_MS;

  let connection: mysql.PoolConnection | undefined;
  let previousExecutionLimit: number | undefined;
  let sessionMayHaveChanged = false;
  let destroyConnection = false;
  let executionError: unknown;
  let rows: unknown[] | undefined;

  try {
    connection = await acquireConnection(deadline);

    const [sessionRows] = await connection.query({
      sql: "SELECT @@SESSION.max_execution_time AS max_execution_time",
      timeout: remainingTime(deadline),
    });

    previousExecutionLimit = getSessionExecutionLimit(sessionRows);
    sessionMayHaveChanged = true;

    await connection.query({
      sql: `SET SESSION max_execution_time = ${Math.min(
        MAX_SERVER_EXECUTION_MS,
        remainingTime(deadline),
      )}`,
      timeout: remainingTime(deadline),
    });

    const [resultRows] = await connection.query({
      sql: boundedQuery.sql,
      timeout: remainingTime(deadline),
    });

    if (
      !Array.isArray(resultRows) ||
      resultRows.length > boundedQuery.limit
    ) {
      throw new Error("Unexpected query result.");
    }

    rows = resultRows;
  } catch (error) {
    executionError = error;
    destroyConnection = isTimeoutError(error);
  } finally {
    if (connection) {
      if (sessionMayHaveChanged && !destroyConnection) {
        try {
          await connection.query({
            sql: `SET SESSION max_execution_time = ${previousExecutionLimit}`,
            timeout: remainingTime(deadline),
          });
        } catch (error) {
          executionError = executionError ?? error;
          destroyConnection = true;
        }
      }

      if (destroyConnection) {
        connection.destroy();
      } else {
        connection.release();
      }
    }
  }

  if (executionError) {
    if (
      executionError instanceof SqlExecutionError &&
      executionError.statusCode === 504
    ) {
      throw executionError;
    }

    if (isTimeoutError(executionError)) {
      throw new SqlExecutionError(
        "Query execution exceeded the 5,000 ms limit.",
        504,
      );
    }

    throw new SqlExecutionError("Query execution failed.", 500);
  }

  if (!rows) {
    throw new SqlExecutionError("Query execution failed.", 500);
  }

  return {
    rows,
    rowCount: rows.length,
    limit: boundedQuery.limit,
  };
}
