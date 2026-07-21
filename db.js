// db.js — same MySQL database as the PHP int_chat app (shared users table).
// Set these as Environment Variables in Hostinger's Node.js Web App dashboard,
// NOT hardcoded here — this file just reads them.

const mysql = require('mysql2/promise');

const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'int_chat',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
});

module.exports = pool;
