/**
 * Entry point: parse, run, exit. Everything worth testing lives in the modules it calls.
 */
import { USAGE, UsageError, parseArgs } from './options.js';
import { BaselineError } from './findings.js';
import { SetupError, runCheck } from './run.js';

declare const __CHECK_VERSION__: string;

const io = {
  out: (text: string): void => void process.stdout.write(text),
  err: (text: string): void => void process.stderr.write(text)
};

async function main(): Promise<number> {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      io.out(USAGE + '\n');
      return 0;
    }
    if (options.version) {
      io.out(`dataflex-check ${typeof __CHECK_VERSION__ === 'string' ? __CHECK_VERSION__ : 'dev'}\n`);
      return 0;
    }
    return await runCheck(options, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n\n${USAGE}\n`);
      return 1;
    }
    if (error instanceof SetupError || error instanceof BaselineError) {
      io.err(`error: ${error.message}\n`);
      return 1;
    }
    io.err(`error: ${(error as Error).stack ?? String(error)}\n`);
    return 1;
  }
}

process.exitCode = await main();
