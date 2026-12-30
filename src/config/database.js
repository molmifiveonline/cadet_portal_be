const mysql = require("mysql2/promise");
require("dotenv").config();

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,

  waitForConnections: true,
  connectionLimit: 3,
  queueLimit: 0,

  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  connectTimeout: 10000,
  // Encrypt the connection to MySQL. Without TLS, MySQL 8's
  // caching_sha2_password login needs the server's public key after every
  // MySQL restart, which mysql2 refuses by default ("needs the server's RSA
  // public key"). The server's certificate is self-signed, so it is not
  // checked against a certificate authority.
  // Set DB_SSL=false only for a local MySQL that has no TLS.
  ssl:process.env.DB_SSL === 'false' ? undefined : { rejectUnauthorized: false },
});

// Test connection
pool
  .getConnection()
  .then((connection) => {
    console.log("Database connected successfully");
    connection.release();
  })
  .catch((err) => {
    console.error("Database connection failed:", err);
  });

module.exports = pool;
