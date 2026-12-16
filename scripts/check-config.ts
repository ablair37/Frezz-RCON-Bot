import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, type LoadConfigOptions } from '../src/config/load.js';

/** Validate files and env only. Never construct the application or any network client. */
export function checkConfig(
  options: LoadConfigOptions = {},
  write: (text: string) => void = (text) => {
    process.stdout.write(text);
  },
): number {
  try {
    const config = loadConfig(options);
    write(
      `Configuration is valid for ${config.servers.length} server(s). No connections were made.\n`,
    );
    write('Check placeholder IDs, endpoints and the verified punishment actor before starting.\n');
    return 0;
  } catch (error) {
    write('Configuration check failed:\n');
    if (error instanceof ConfigError) {
      for (const problem of error.problems) {
        // Node's JSON parser may include an excerpt of the input, including a misplaced secret.
        const safe = problem.startsWith('config.json: could not read ')
          ? 'config.json: could not read or parse the file. Check CONFIG_PATH, file access and JSON syntax.'
          : problem;
        write(`  - ${safe}\n`);
      }
    } else {
      write('  - Could not load configuration. Check file access and try again.\n');
    }
    return 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
) {
  process.exitCode = checkConfig();
}
