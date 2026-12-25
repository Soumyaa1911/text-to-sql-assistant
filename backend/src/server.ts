
import express from "express";
import cors from "cors";
import { db } from "./config/db";
import { generateText } from "./services/gemini";

const app = express();
const PORT = 5000;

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
    const [rows] = await db.query("SELECT DATABASE() AS databaseName");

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

// Start server
app.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});
