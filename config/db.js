const mysql = require('mysql2/promise');
require('dotenv').config();

const port = Number(process.env.DB_PORT || 3306);
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'renara_route',
  port: Number.isInteger(port) && port > 0 ? port : 3306,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  decimalNumbers: true,
});

module.exports = pool;