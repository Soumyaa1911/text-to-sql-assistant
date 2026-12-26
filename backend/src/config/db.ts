import mysql from "mysql2/promise";
import dotenv from "dotenv";
import { readFileSync } from "node:fs";

dotenv.config();

export const db = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,

  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

const readOnlyCaCertPath = process.env.DB_READONLY_CA_CERT_PATH;

if (!readOnlyCaCertPath) {
  throw new Error("DB_READONLY_CA_CERT_PATH is required for read-only database TLS.");
}

export const readOnlyDb = mysql.createPool({
  host: process.env.DB_READONLY_HOST,
  port: Number(process.env.DB_READONLY_PORT),
  user: process.env.DB_READONLY_USER,
  password: process.env.DB_READONLY_PASSWORD,
  database: process.env.DB_READONLY_NAME,
  ssl: {
    ca: readFileSync(readOnlyCaCertPath),
    rejectUnauthorized: true,
  },

  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});