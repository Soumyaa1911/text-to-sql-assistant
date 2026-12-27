
import express from "express";
import cors from "cors";
import { db } from "./config/db";
import { generateText } from "./services/gemini";
import { generateSQL } from "./services/sqlGenerator";
import { executeSQL, SqlExecutionError } from "./services/sqlExecutor";
import { validateSQL } from "./validators/sqlValidator";

const app = express();
const PORT = 5000;
const MAX_QUESTION_BYTES = 1000;

// Middleware
app.use(cors());
app.use(express.json());

// Welcome route
app.get("/", (req, res) => {
  res.send("Text-to-SQL Assistant Backend is running!");
});

// Test MySQL connection
app.get("/api/health/db", async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT DATABASE() AS databaseName"
    );

    res.json({
      success: true,
      message: "MySQL connected successfully!",
      database: rows,
    });
  } catch (error) {
    console.error("Database connection failed:", error);

    res.status(500).json({
      success: false,
      message: "MySQL connection failed!",
    });
  }
});

// Test Gemini API connection
app.get("/api/test-gemini", async (req, res) => {
  try {
    const response = await generateText(
      "Reply with exactly this sentence: Gemini connection successful!"
    );

    res.json({
      success: true,
      message: response,
    });
  } catch (error) {
    console.error("Gemini API error:", error);

    res.status(500).json({
      success: false,
      message: "Gemini API connection failed!",
    });
  }
});

// Generate and validate SQL from natural language
app.get("/api/generate-sql", async (req, res) => {
  try {
    const question = req.query.question;

    if (typeof question !== "string" || !question.trim()) {
      res.status(400).json({
        success: false,
        message: "Please provide a non-empty question as a single string!",
      });
      return;
    }

    if (Buffer.byteLength(question, "utf8") > MAX_QUESTION_BYTES) {
      res.status(400).json({
        success: false,
        message: `Question exceeds the maximum length of ${MAX_QUESTION_BYTES} UTF-8 bytes!`,
      });
      return;
    }

    // Generate SQL using Gemini
    const sql = await generateSQL(question);

    // Validate the generated SQL
    const validation = validateSQL(sql);

    // Reject unsafe SQL
    if (!validation.valid) {
      res.status(400).json({
        success: false,
        question: question,
        sql: sql,
        message: validation.message,
      });
      return;
    }

    // Return validated SQL
    res.json({
      success: true,
      question: question,
      sql: sql,
      message: validation.message,
    });

  } catch (error) {
    console.error("SQL generation error:", error);

    res.status(500).json({
      success: false,
      message: "Failed to generate SQL!",
    });
  }
});

// Execute validated SQL using the read-only database pool
app.post("/api/execute-sql", async (req, res) => {
  const body = req.body;

  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    typeof body.sql !== "string" ||
    !body.sql.trim()
  ) {
    res.status(400).json({
      success: false,
      message: "Please provide a non-empty SQL string!",
    });
    return;
  }

  if (
    body.limit !== undefined &&
    (typeof body.limit !== "number" || !Number.isSafeInteger(body.limit))
  ) {
    res.status(400).json({
      success: false,
      message: "Result limit must be an integer between 1 and 500.",
    });
    return;
  }

  try {
    const result = await executeSQL(body.sql, body.limit);

    res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    if (error instanceof SqlExecutionError) {
      res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
      return;
    }

    console.error("SQL execution failed.");
    res.status(500).json({
      success: false,
      message: "Query execution failed.",
    });
  }
});

// Test SQL validator without executing SQL
app.post("/api/test-validator", (req, res) => {
  const { sql } = req.body;

  if (typeof sql !== "string" || !sql.trim()) {
    res.status(400).json({
      success: false,
      message: "Please provide SQL in the request body!",
    });
    return;
  }

  const validation = validateSQL(sql);

  res.json({
    success: true,
    sql,
    validation,
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});
