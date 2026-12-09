const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createContext, runInContext } = require('node:vm');

const sourceDirectory = join(__dirname, '../../src');

// Apps Script files share one global scope. Give each test its own scope and
// substitute its fake Google services before loading the actual project files.
function loadAppsScript(services = {}) {
  const context = createContext(services);
  const files = readdirSync(sourceDirectory, { recursive: true });
  for (const file of files) {
    if (file.endsWith('.js')) {
      const source = readFileSync(join(sourceDirectory, file), 'utf8');
      runInContext(source, context, { filename: file });
    }
  }
  return context;
}

module.exports = { loadAppsScript };
