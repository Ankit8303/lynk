require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { pool } = require('./connection');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   text        PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

async function runMigrations({ logger = console } = {}) {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const client = await pool.connect();
  const applied = [];

  try {
    await ensureMigrationsTable(client);

    const { rows } = await client.query('SELECT filename FROM schema_migrations');
    const alreadyApplied = new Set(rows.map((r) => r.filename));

    for (const file of files) {
      if (alreadyApplied.has(file)) continue;

      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        logger.info?.(`Applied migration: ${file}`) ?? logger.log?.(`Applied migration: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${err.message}`);
      }
    }

    return applied;
  } finally {
    client.release();
  }
}

let migrationPromise = null;

async function ensureMigrations({ logger = console } = {}) {
  if (!migrationPromise) {
    migrationPromise = runMigrations({ logger }).catch((err) => {
      migrationPromise = null;
      throw err;
    });
  }
  return migrationPromise;
}

if (require.main === module) {
  runMigrations()
    .then((applied) => {
      console.log(JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        event: 'db.migrations.complete',
        appliedCount: applied.length,
        applied,
      }));
      return pool.end();
    })
    .catch((err) => {
      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'error',
        event: 'db.migrations.failed',
        error: { message: err.message },
      }));
      process.exit(1);
    });
}

module.exports = { runMigrations, ensureMigrations };
