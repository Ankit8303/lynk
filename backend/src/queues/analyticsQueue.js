const { enqueueJob } = require('./durableQueue');

async function enqueueClickEvent(payload, options = {}) {
  return enqueueJob('analytics.click', payload, options);
}

module.exports = { enqueueClickEvent };
