const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");

const originalLoad = Module._load;

function loadExecutor(pool) {
  const executorPath = require.resolve("../dist/services/sqlExecutor.js");
  delete require.cache[executorPath];

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === executorPath && request === "../config/db") {
      return {
        db: {
          query: () => {
            throw new Error("Write-enabled pool must not be used.");
          },
        },
        readOnlyDb: pool,
      };
    }

    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require(executorPath);
  } finally {
    Module._load = originalLoad;
  }
}

function createPool({
  previousExecutionLimit = 321,
  queryError,
  restoreError,
  rows = [{ customer_id: "customer-1" }],
} = {}) {
  const calls = [];
  const state = {
    acquisitions: 0,
    releases: 0,
    destructions: 0,
  };

  const connection = {
    async query(options) {
      calls.push(options);
      const sql = options.sql;

      if (sql.startsWith("SELECT @@SESSION.max_execution_time")) {
        return [[{ max_execution_time: previousExecutionLimit }], []];
      }

      if (sql.startsWith("SET SESSION max_execution_time")) {
        if (restoreError && sql.endsWith(String(previousExecutionLimit))) {
          throw restoreError;
        }

        return [{ affectedRows: 1 }, []];
      }

      if (queryError) {
        throw queryError;
      }

      return [rows, []];
    },
    release() {
      state.releases += 1;
    },
    destroy() {
      state.destructions += 1;
    },
  };

  const pool = {
    async getConnection() {
      state.acquisitions += 1;
      return connection;
    },
  };

  return { pool, calls, state };
}

function getExecutedQuery(calls) {
  return calls.find((call) =>
    /^(SELECT|WITH)\b/i.test(call.sql) &&
    !call.sql.startsWith("SELECT @@SESSION.max_execution_time")
  );
}

test("executes validated SQL through read-only pool with bounded rows and session cleanup", async () => {
  const { pool, calls, state } = createPool();
  const { executeSQL } = loadExecutor(pool);

  const result = await executeSQL("SELECT customer_id FROM customers");

  assert.deepEqual(result.rows, [{ customer_id: "customer-1" }]);
  assert.equal(result.rowCount, 1);
  assert.equal(result.limit, 100);
  assert.match(getExecutedQuery(calls).sql, /LIMIT 100$/);
  assert.ok(getExecutedQuery(calls).timeout > 0);
  assert.ok(getExecutedQuery(calls).timeout <= 5000);
  assert.ok(calls.some((call) => /^SET SESSION max_execution_time = \d+$/.test(call.sql)));
  assert.ok(calls.some((call) => call.sql === "SET SESSION max_execution_time = 321"));
  assert.deepEqual(state, { acquisitions: 1, releases: 1, destructions: 0 });
});

test("caps existing LIMIT forms and only applies the cap to the outer query", async (t) => {
  const cases = [
    {
      name: "keeps a smaller LIMIT and OFFSET",
      sql: "SELECT customer_id FROM customers LIMIT 20 OFFSET 10",
      requestedLimit: 100,
      expected: /LIMIT 20 OFFSET 10$/,
      effectiveLimit: 20,
    },
    {
      name: "lowers a larger LIMIT",
      sql: "SELECT customer_id FROM customers LIMIT 900",
      requestedLimit: 500,
      expected: /LIMIT 500$/,
      effectiveLimit: 500,
    },
    {
      name: "preserves comma-style offset",
      sql: "SELECT customer_id FROM customers LIMIT 10, 600",
      requestedLimit: 500,
      expected: /LIMIT 10, 500$/,
      effectiveLimit: 500,
    },
    {
      name: "caps the global UNION limit",
      sql: "SELECT customer_id FROM customers UNION SELECT customer_id FROM customers LIMIT 600",
      requestedLimit: 500,
      expected: /LIMIT 500$/,
      effectiveLimit: 500,
    },
    {
      name: "preserves a CTE limit and adds an outer limit",
      sql: "WITH c AS (SELECT customer_id FROM customers LIMIT 20) SELECT customer_id FROM c",
      requestedLimit: 100,
      expected: /LIMIT 20\)[\s\S]*LIMIT 100$/,
      effectiveLimit: 100,
    },
    {
      name: "adds the cap outside a derived table",
      sql: "SELECT customer_id FROM (SELECT customer_id FROM customers) AS q",
      requestedLimit: 1,
      expected: /LIMIT 1$/,
      effectiveLimit: 1,
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const { pool, calls } = createPool();
      const { executeSQL } = loadExecutor(pool);
      const result = await executeSQL(testCase.sql, testCase.requestedLimit);

      assert.equal(result.limit, testCase.effectiveLimit);
      assert.match(getExecutedQuery(calls).sql, testCase.expected);
    });
  }
});

test("rejects unsafe SQL and invalid row limits before acquiring a connection", async (t) => {
  const cases = [
    ["non-SELECT SQL", "DELETE FROM customers", undefined],
    ["disallowed function", "SELECT SLEEP(1) FROM customers", undefined],
    ["qualified function", "SELECT schema_name.COUNT(*) FROM customers", undefined],
    ["window function", "SELECT SUM(customer_id) OVER () FROM customers", undefined],
    ["parameterized LIMIT", "SELECT customer_id FROM customers LIMIT ?", undefined],
    ["invalid row limit", "SELECT customer_id FROM customers", 501],
  ];

  for (const [name, sql, limit] of cases) {
    await t.test(name, async () => {
      const { pool, state } = createPool();
      const { executeSQL } = loadExecutor(pool);

      await assert.rejects(executeSQL(sql, limit), { statusCode: 400 });
      assert.equal(state.acquisitions, 0);
    });
  }
});

test("fails closed if the database returns more rows than the enforced limit", async () => {
  const { pool, state } = createPool({
    rows: [{ customer_id: "one" }, { customer_id: "two" }],
  });
  const { executeSQL } = loadExecutor(pool);

  await assert.rejects(executeSQL("SELECT customer_id FROM customers", 1), {
    statusCode: 500,
  });
  assert.deepEqual(state, { acquisitions: 1, releases: 1, destructions: 0 });
});

test("hides database errors and restores the previous session setting", async () => {
  const { pool, calls, state } = createPool({
    queryError: new Error("private database host and password"),
  });
  const { executeSQL } = loadExecutor(pool);

  await assert.rejects(executeSQL("SELECT customer_id FROM customers"), (error) => {
    assert.equal(error.statusCode, 500);
    assert.equal(error.message, "Query execution failed.");
    assert.doesNotMatch(error.message, /private|password|host/);
    return true;
  });

  assert.ok(calls.some((call) => call.sql === "SET SESSION max_execution_time = 321"));
  assert.deepEqual(state, { acquisitions: 1, releases: 1, destructions: 0 });
});

test("destroys a connection when a query times out or session cleanup fails", async (t) => {
  await t.test("query timeout", async () => {
    const timeout = new Error("client timeout");
    timeout.code = "PROTOCOL_SEQUENCE_TIMEOUT";
    const { pool, state } = createPool({ queryError: timeout });
    const { executeSQL } = loadExecutor(pool);

    await assert.rejects(executeSQL("SELECT customer_id FROM customers"), {
      statusCode: 504,
    });
    assert.deepEqual(state, { acquisitions: 1, releases: 0, destructions: 1 });
  });

  await t.test("failed session restoration", async () => {
    const { pool, state } = createPool({
      restoreError: new Error("session restoration failed"),
    });
    const { executeSQL } = loadExecutor(pool);

    await assert.rejects(executeSQL("SELECT customer_id FROM customers"), {
      statusCode: 500,
    });
    assert.deepEqual(state, { acquisitions: 1, releases: 0, destructions: 1 });
  });
});

test("execute-sql endpoint validates input and does not expose execution errors", async () => {
  const serverPath = require.resolve("../dist/server.js");
  const realExpress = originalLoad.call(Module, "express", module, false);
  const previousLog = console.log;
  const previousError = console.error;
  const executionCalls = [];
  let server;

  const expressStub = function (...args) {
    const app = realExpress(...args);
    const listen = app.listen.bind(app);
    app.listen = (_port, ...listenArgs) => {
      server = listen(0, ...listenArgs);
      return server;
    };
    return app;
  };
  Object.assign(expressStub, realExpress);

  delete require.cache[serverPath];
  console.log = () => {};
  console.error = () => {};
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === serverPath) {
      if (request === "express") return expressStub;
      if (request === "./config/db") return { db: { query: async () => [[], []] } };
      if (request === "./services/gemini") return { generateText: async () => "" };
      if (request === "./services/sqlGenerator") return { generateSQL: async () => "" };
      if (request === "./validators/sqlValidator") {
        return { validateSQL: () => ({ valid: true, message: "ok" }) };
      }
      if (request === "./services/sqlExecutor") {
        class SqlExecutionError extends Error {
          constructor(message, statusCode) {
            super(message);
            this.statusCode = statusCode;
          }
        }

        return {
          SqlExecutionError,
          executeSQL: async (sql, limit) => {
            executionCalls.push({ sql, limit });
            if (sql === "SELECT fail") throw new Error("private database details");
            return { rows: [{ customer_id: "customer-1" }], rowCount: 1, limit: limit || 100 };
          },
        };
      }
    }

    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    require(serverPath);
  } finally {
    Module._load = originalLoad;
  }

  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    async function post(body) {
      return fetch(`${baseUrl}/api/execute-sql`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    const missingSql = await post({});
    assert.equal(missingSql.status, 400);
    assert.equal(executionCalls.length, 0);

    const invalidLimit = await post({ sql: "SELECT customer_id FROM customers", limit: "10" });
    assert.equal(invalidLimit.status, 400);
    assert.equal(executionCalls.length, 0);

    const success = await post({ sql: "SELECT customer_id FROM customers", limit: 10 });
    assert.equal(success.status, 200);
    assert.deepEqual((await success.json()).rows, [{ customer_id: "customer-1" }]);
    assert.deepEqual(executionCalls[0], {
      sql: "SELECT customer_id FROM customers",
      limit: 10,
    });

    const failure = await post({ sql: "SELECT fail" });
    assert.equal(failure.status, 500);
    const failureBody = await failure.json();
    assert.equal(failureBody.message, "Query execution failed.");
    assert.doesNotMatch(JSON.stringify(failureBody), /private database details/);
  } finally {
    delete require.cache[serverPath];

    if (server && server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
    console.log = previousLog;
    console.error = previousError;
  }
});
