import { resolve } from 'node:path';

export type SeverityName = 'hint' | 'information' | 'warning' | 'error';

export interface CheckOptions {
  /** An exact `.sws`; otherwise the first one in `root`. */
  sws?: string;
  /** Folder to look for a `.sws` in, and the default for `--sws`-less runs. */
  root: string;
  /** Run exactly these rules. Absent means every rule that is on by default. */
  rules?: string[];
  exclude: string[];
  /** Findings below this severity are left out entirely -- not counted, not compared. */
  minSeverity: SeverityName;
  baseline?: string;
  updateBaseline: boolean;
  /** `new`: exit 2 on findings not in the baseline. `any`: on any finding. `none`: never. */
  failOn: 'new' | 'any' | 'none';
  json?: string;
  codequality?: string;
  junit?: string;
  /** Paths in reports are written relative to this; GitLab wants the repository root. */
  pathRoot: string;
  cli?: string;
  /** List every finding in the console output, not only the new ones. */
  all: boolean;
  help: boolean;
  version: boolean;
}

export class UsageError extends Error {}

const SEVERITIES: readonly SeverityName[] = ['hint', 'information', 'warning', 'error'];

export const USAGE = `Usage: dataflex-check [options]

Runs the DataFlex static analysis rules over a workspace without compiling it.

Workspace
  --sws <file>             The workspace file. Default: the .sws in --root.
  --root <dir>             Folder holding the .sws. Default: the current directory.
  --cli <df-cli.exe>       df-cli to resolve the search path with. Default: the version the
                           .sws asks for.

What to check
  --rules <a,b,...>        Run exactly these rules, including ones that are off by default.
  --exclude <glob>         Skip matching files. Repeatable.
  --min-severity <level>   hint | information | warning | error. Default: warning.

Baseline
  --baseline <file>        Findings recorded here are known; only the others are new.
  --update-baseline        Write the current findings to --baseline and exit 0.
  --fail-on <when>         new (default) | any | none. Exit code 2 when it applies.

Reports
  --json <file>            Every finding, with a "new" flag.
  --codequality <file>     GitLab Code Quality report.
  --junit <file>           JUnit XML: one failed test per new finding.
  --path-root <dir>        Write report paths relative to this. Default: the current directory.
  --all                    List every finding on the console, not only new ones.

Exit codes: 0 nothing to report, 2 findings (see --fail-on), 1 the check could not run.`;

/** Parses the command line. Throws `UsageError` for anything it cannot make sense of. */
export function parseArgs(argv: readonly string[], cwd: string = process.cwd()): CheckOptions {
  const options: CheckOptions = {
    root: cwd,
    exclude: [],
    minSeverity: 'warning',
    updateBaseline: false,
    failOn: 'new',
    pathRoot: cwd,
    all: false,
    help: false,
    version: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new UsageError(`${arg} needs a value.`);
      }
      i++;
      return next;
    };
    switch (arg) {
      case '--sws':
        options.sws = resolve(cwd, value());
        break;
      case '--root':
        options.root = resolve(cwd, value());
        break;
      case '--cli':
        options.cli = resolve(cwd, value());
        break;
      case '--rules':
        options.rules = value()
          .split(',')
          .map((rule) => rule.trim())
          .filter((rule) => rule.length > 0);
        break;
      case '--exclude':
        options.exclude.push(value());
        break;
      case '--min-severity': {
        const level = value().toLowerCase();
        if (!SEVERITIES.includes(level as SeverityName)) {
          throw new UsageError(`--min-severity must be one of ${SEVERITIES.join(', ')}.`);
        }
        options.minSeverity = level as SeverityName;
        break;
      }
      case '--baseline':
        options.baseline = resolve(cwd, value());
        break;
      case '--update-baseline':
        options.updateBaseline = true;
        break;
      case '--fail-on': {
        const when = value().toLowerCase();
        if (when !== 'new' && when !== 'any' && when !== 'none') {
          throw new UsageError('--fail-on must be new, any or none.');
        }
        options.failOn = when;
        break;
      }
      case '--json':
        options.json = resolve(cwd, value());
        break;
      case '--codequality':
        options.codequality = resolve(cwd, value());
        break;
      case '--junit':
        options.junit = resolve(cwd, value());
        break;
      case '--path-root':
        options.pathRoot = resolve(cwd, value());
        break;
      case '--all':
        options.all = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--version':
        options.version = true;
        break;
      default:
        throw new UsageError(`Unknown option ${arg}.`);
    }
  }

  if (options.updateBaseline && options.baseline === undefined) {
    throw new UsageError('--update-baseline needs --baseline <file>.');
  }
  return options;
}
