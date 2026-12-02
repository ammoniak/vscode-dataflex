import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DiagnosticSeverity } from 'vscode-languageserver';
import {
  IncludeResolver,
  SymbolIndex,
  cliForWorkspace,
  findWorkspaceFiles,
  loadWorkspace
} from '@vscode-dataflex/workspace';
import { RULES, analyzeWorkspace, defaultRuleSettings } from '@vscode-dataflex/langserver/analysis';
import type { CheckOptions } from './options.js';
import { UsageError } from './options.js';
import { collectFindings, compareWithBaseline, readBaseline, writeBaseline } from './findings.js';
import type { AnalysisResult } from './findings.js';
import { codeQualityReport, jsonReport, junitReport, textReport } from './report.js';
import type { RunSummary } from './report.js';

/** Raised when the workspace cannot be resolved; the message is for the person reading the log. */
export class SetupError extends Error {}

export interface Output {
  out: (text: string) => void;
  err: (text: string) => void;
}

/**
 * The `.sws` to check. Every way of not finding one is an error: in CI a mistyped path that
 * analysed nothing and passed would look exactly like a clean codebase.
 */
function chooseSws(options: CheckOptions): string {
  if (options.sws !== undefined) {
    if (!existsSync(options.sws)) {
      throw new SetupError(`${options.sws} does not exist.`);
    }
    return options.sws;
  }
  const found = findWorkspaceFiles(options.root);
  if (found.length === 0) {
    throw new SetupError(`No .sws in ${options.root}. Pass --sws or --root.`);
  }
  return found[0]!;
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

/**
 * Loads the workspace, analyses it, writes the reports, and answers with the exit code.
 *
 * The workspace is resolved the way the editor resolves it -- `df-cli config` for the search
 * path, the version the `.sws` asks for -- so the CI run and the editor agree about which file a
 * `Use` name means.
 */
export async function runCheck(options: CheckOptions, io: Output): Promise<number> {
  const started = Date.now();

  const unknown = (options.rules ?? []).filter((rule) => !RULES.some((known) => known.id === rule));
  if (unknown.length > 0) {
    throw new UsageError(
      `Unknown rule(s): ${unknown.join(', ')}. Known: ${RULES.map((rule) => rule.id).join(', ')}.`
    );
  }

  const sws = chooseSws(options);
  const cli = await cliForWorkspace(sws, options.cli);
  if (cli.cliPath === undefined) {
    throw new SetupError(
      `df-cli was not found${cli.wanted === undefined ? '' : ` for DataFlex ${cli.wanted}`}. Pass --cli <path to df-cli.exe>.`
    );
  }
  if (cli.warning !== undefined) {
    io.err(`warning: ${cli.warning}\n`);
  }
  const workspace = await loadWorkspace(cli.cliPath, sws);
  if (workspace === undefined) {
    throw new SetupError(`${cli.cliPath} could not open ${sws}.`);
  }
  // Fatal here, though the editor carries on: with part of the search path missing, every `Use`
  // into the missing part is reported as unresolved, and the run would bury real findings in
  // ones that only say the setup is broken.
  if (!workspace.loadedSuccessfully) {
    throw new SetupError(
      `df-cli could not fully load ${sws}, so the search path is incomplete. ` +
        `Run "${cli.cliPath}" config ${sws} to see why.`
    );
  }

  const resolver = new IncludeResolver(workspace.searchPath);
  const index = new SymbolIndex();
  await index.build(resolver);

  const result = analyzeWorkspace({
    resolver,
    index,
    root: workspace.root,
    settings: defaultRuleSettings(),
    severity: DiagnosticSeverity.Hint,
    severityOverrides: {},
    exclude: options.exclude,
    ddSourcePaths: workspace.ddSourcePaths,
    ...(options.rules === undefined ? {} : { rules: options.rules })
  });

  if (result.filesAnalyzed === 0) {
    throw new SetupError(
      `No source files found under ${workspace.root}` +
        (result.filesSkipped > 0 ? ` (${result.filesSkipped} excluded by --exclude).` : '.')
    );
  }

  let findings = collectFindings(result as AnalysisResult, workspace.root, options.minSeverity);

  if (options.updateBaseline) {
    mkdirSync(dirname(options.baseline!), { recursive: true });
    writeBaseline(options.baseline!, findings);
    io.out(`Wrote ${findings.length} finding(s) to ${options.baseline}.\n`);
    return 0;
  }

  let fixed: number | undefined;
  if (options.baseline !== undefined) {
    const compared = compareWithBaseline(findings, readBaseline(options.baseline));
    findings = compared.findings;
    fixed = compared.fixed;
  }

  const summary: RunSummary = {
    workspace: basename(sws),
    filesAnalyzed: result.filesAnalyzed,
    filesSkipped: result.filesSkipped,
    findings,
    ...(fixed === undefined ? {} : { fixed }),
    durationMs: Date.now() - started
  };

  io.out(textReport(summary, options.pathRoot, options.all));
  if (options.json !== undefined) {
    write(options.json, jsonReport(summary, options.pathRoot));
  }
  if (options.codequality !== undefined) {
    write(options.codequality, codeQualityReport(findings, options.pathRoot));
  }
  if (options.junit !== undefined) {
    write(options.junit, junitReport(findings, options.pathRoot));
  }

  const counted =
    options.failOn === 'none' ? 0 : options.failOn === 'any' ? findings.length : findings.filter((f) => f.isNew).length;
  return counted > 0 ? 2 : 0;
}
