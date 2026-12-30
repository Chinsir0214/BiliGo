const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');

async function removeFile(file) {
  // Node only applies maxRetries in recursive mode. Keep removal limited to one file.
  const options = { force: true, maxRetries: 3 };
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rm(file, options);
      return;
    } catch (error) {
      if (attempt >= options.maxRetries || !['EBUSY', 'EPERM'].includes(error.code)) throw error;
      await delay(100 * (attempt + 1));
    }
  }
}

module.exports = { removeFile };
