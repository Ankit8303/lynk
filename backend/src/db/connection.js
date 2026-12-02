const { Pool } = require('pg');
const { logger } = require('../utils/logger');
const { postgresBreaker } = require('../services/circuitBreakers');

const isSupabase = /supabase\.(co|com)/.test(process.env.DATABASE_URL || '');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isSupabase || process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  logger.error('Unexpected DB pool error', { event: 'db.pool.error', error: err });
});

async function query(text, params) {
  return postgresBreaker.execute(() => pool.query(text, params));
}

async function rawQuery(text, params) {
  return pool.query(text, params);
}

async function withClient(fn) {
  return postgresBreaker.execute(async () => {
    const client = await pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  });
}

module.exports = {
  query,
  rawQuery,
  withClient,
  pool,
};
