require('dotenv').config();
const app = require('./app');
const { logger } = require('./utils/logger');

const PORT = process.env.PORT || 3001;

app.listen(PORT, () => {
  logger.info(`Lynk API running on port ${PORT}`, {
    event: 'server.started',
    port: Number(PORT),
    env: process.env.NODE_ENV || 'development',
  });
});
