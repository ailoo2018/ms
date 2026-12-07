import mysql from "mysql2/promise";
import { loadConfig } from "@ailoo/shared-libs/config";
loadConfig()

console.log("about to create pool: " + process.env.DB_HOST);

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  // Convert string to number using Number() or the + prefix
  port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
  multipleStatements: true,
  waitForConnections: true,
  connectTimeout: 60000,
  connectionLimit: 10,
  // Closes connections idle for over a minute, before the network drops them (ECONNRESET).
  // mysql2 only does this when maxIdle is lower than connectionLimit.
  maxIdle: 9,
  idleTimeout: 60000,
  queueLimit: 0,
});

console.log("done create pool" + process.env.DB_HOST + " user " + process.env.DB_USER);

export { pool };