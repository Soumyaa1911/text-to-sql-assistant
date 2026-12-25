import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

// Check whether the API key exists
const apiKey = process.env.GEMINI_API_KEY;

if (!apiKey) {
  throw new Error("Gemini API key is missing!");
}

// Create Gemini client
const ai = new GoogleGenAI({ apiKey });

// Function to send a prompt to Gemini
export async function generateText(prompt: string): Promise<string> {
  const response = await ai.interactions.create({
    model: "gemini-3.8-flash",
    input: prompt,
  });

  if (!response.output_text) {
  throw new Error("Gemini returned an empty response!");
}

return response.output_text;
}