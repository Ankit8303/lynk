require('dotenv').config();
const app = require('../src/app');
const { ensureMigrations } = require('../src/db/migrate');
const { logger } = require('../src/utils/logger');

app.set('serverless', true);

module.exports = async (req, res) => {
  if (process.env.NODE_ENV !== 'test') {
    await ensureMigrations({ logger }).catch((err) => {
      logger.warn('Database migration check skipped/failed on serverless cold start', {
        event: 'db.migrations.cold_start_warn',
        error: err,
      });
    });
  }
  return app(req, res);
};
