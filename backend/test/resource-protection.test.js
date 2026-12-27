const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");

const originalLoad = Module._load;

test("both database pools use a finite configurable queue limit", () => {
  const dbPath = require.resolve("../dist/config/db.js");
  const previousQueueLimit = process.env.DB_QUEUE_LIMIT;
  const previousCaPath = process.env.DB_READONLY_CA_CERT_PATH;

  function loadPools(queueLimit) {
    if (queueLimit === undefined) {
      delete process.env.DB_QUEUE_LIMIT;
    } else {
      process.env.DB_QUEUE_LIMIT = queueLimit;
    }

    process.env.DB_READONLY_CA_CERT_PATH = "mock-ca-path";
    delete require.cache[dbPath];

    const poolOptions = [];
    Module._load = function (request, parent, isMain) {
      if (request === "mysql2/promise") {
        return {
          createPool: (options) => {
            poolOptions.push(options);
            return { config: options };
          },
        };
      }

      if (request === "dotenv") {
        return { config: () => ({}) };
      }

      if (request === "node:fs") {
        return { readFileSync: () => Buffer.from("mock CA") };
      }

      return originalLoad.call(this, request, parent, isMain);
    };

    try {
      require(dbPath);
    } finally {
      Module._load = originalLoad;
    }

    return poolOptions;
  }

  try {
    const defaultPools = loadPools(undefined);
    assert.equal(defaultPools.length, 2);
    assert.deepEqual(defaultPools.map((options) => options.queueLimit), [10, 10]);

    for (const limit of [1, 10, 100]) {
      const configuredPools = loadPools(String(limit));
      assert.equal(configuredPools.length, 2);
      assert.deepEqual(
        configuredPools.map((options) => options.queueLimit),
        [limit, limit],
      );
    }

    for (const invalidLimit of ["0", "101", "1.5", "invalid"]) {
      assert.throws(
        () => loadPools(invalidLimit),
        /DB_QUEUE_LIMIT must be an integer between 1 and 100/,
      );
    }
  } finally {
    Module._load = originalLoad;
    delete require.cache[dbPath];

    if (previousQueueLimit === undefined) {
      delete process.env.DB_QUEUE_LIMIT;
    } else {
      process.env.DB_QUEUE_LIMIT = previousQueueLimit;
    }

    if (previousCaPath === undefined) {
      delete process.env.DB_READONLY_CA_CERT_PATH;
    } else {
      process.env.DB_READONLY_CA_CERT_PATH = previousCaPath;
    }
  }
});

test("question endpoint rejects invalid and over-limit inputs before generation", async () => {
  const serverPath = require.resolve("../dist/server.js");
  const realExpress = originalLoad.call(Module, "express", module, false);
  const previousLog = console.log;
  const generatedQuestions = [];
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
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === serverPath) {
      if (request === "express") {
        return expressStub;
      }

      if (request === "./config/db") {
        return { db: { query: async () => [[], []] } };
      }

      if (request === "./services/gemini") {
        return { generateText: async () => "" };
      }

      if (request === "./services/sqlGenerator") {
        return {
          generateSQL: async (question) => {
            generatedQuestions.push(question);
            return "SELECT customer_id FROM customers";
          },
        };
      }

      if (request === "./validators/sqlValidator") {
        return {
          validateSQL: () => ({ valid: true, message: "ok" }),
        };
      }
    }

    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    require(serverPath);
  } finally {
    Module._load = originalLoad;
    console.log = previousLog;
  }

  try {
    await new Promise((resolve) => server.once("listening", resolve));

    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    async function requestQuestion(query) {
      return fetch(`${baseUrl}/api/generate-sql${query}`);
    }

    for (const query of [
      "",
      "?question=",
      "?question=%20%20",
      "?question=one&question=two",
    ]) {
      const response = await requestQuestion(query);
      assert.equal(response.status, 400);
      await response.json();
      assert.equal(generatedQuestions.length, 0);
    }

    const overLimitResponse = await requestQuestion(`?question=${"a".repeat(1001)}`);
    assert.equal(overLimitResponse.status, 400);
    assert.match((await overLimitResponse.json()).message, /1000 UTF-8 bytes/);
    assert.equal(generatedQuestions.length, 0);

    const shortQuestion = "show recent orders";
    const shortResponse = await requestQuestion(
      `?question=${encodeURIComponent(shortQuestion)}`,
    );
    assert.equal(shortResponse.status, 200);
    assert.equal(generatedQuestions.at(-1), shortQuestion);

    const exactAsciiQuestion = "a".repeat(1000);
    const exactAsciiResponse = await requestQuestion(
      `?question=${exactAsciiQuestion}`,
    );
    assert.equal(exactAsciiResponse.status, 200);
    assert.equal(generatedQuestions.at(-1), exactAsciiQuestion);

    const unicodeCharacter = String.fromCodePoint(0x6f22);
    const exactUnicodeQuestion = `${unicodeCharacter.repeat(333)}a`;
    assert.equal(Buffer.byteLength(exactUnicodeQuestion, "utf8"), 1000);
    const exactUnicodeResponse = await requestQuestion(
      `?question=${encodeURIComponent(exactUnicodeQuestion)}`,
    );
    assert.equal(exactUnicodeResponse.status, 200);
    assert.equal(generatedQuestions.at(-1), exactUnicodeQuestion);

    const overLimitUnicodeQuestion = unicodeCharacter.repeat(334);
    assert.equal(Buffer.byteLength(overLimitUnicodeQuestion, "utf8"), 1002);
    const overLimitUnicodeResponse = await requestQuestion(
      `?question=${encodeURIComponent(overLimitUnicodeQuestion)}`,
    );
    assert.equal(overLimitUnicodeResponse.status, 400);
    assert.match((await overLimitUnicodeResponse.json()).message, /1000 UTF-8 bytes/);
    assert.equal(generatedQuestions.length, 3);
  } finally {
    delete require.cache[serverPath];

    if (server && server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }
});
