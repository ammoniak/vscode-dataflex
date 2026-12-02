import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SeverityName } from './options.js';

/** One finding, flattened from the language server's diagnostics. */
export interface Finding {
  rule: string;
  severity: SeverityName;
  message: string;
  /** Absolute path. */
  file: string;
  /** Path relative to the workspace root, with forward slashes. What the baseline records. */
  workspacePath: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  /**
   * Identifies the finding across runs without its line number.
   *
   * Lines move whenever code above a finding is edited, so a fingerprint containing one would
   * turn every known finding below an edit into a "new" one. Rule, file and message are stable;
   * the ordinal tells apart identical findings in one file.
   */
  fingerprint: string;
  /** Not in the baseline. Every finding is new when there is no baseline. */
  isNew: boolean;
}

/** The shape `analyzeWorkspace` answers with, reduced to what is read here. */
export interface AnalysisResult {
  files: {
    uri: string;
    diagnostics: {
      range: { start: { line: number; character: number } };
      message: string;
      severity?: number;
      code?: number | string;
    }[];
  }[];
}

const SEVERITY_BY_NUMBER: Record<number, SeverityName> = {
  1: 'error',
  2: 'warning',
  3: 'information',
  4: 'hint'
};

const RANK: Record<SeverityName, number> = { hint: 0, information: 1, warning: 2, error: 3 };

export function atLeast(severity: SeverityName, minimum: SeverityName): boolean {
  return RANK[severity] >= RANK[minimum];
}

export function toForwardSlashes(path: string): string {
  return path.split(sep).join('/');
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** Flattens an analysis result into findings, sorted by file and position, with fingerprints. */
export function collectFindings(
  result: AnalysisResult,
  workspaceRoot: string,
  minSeverity: SeverityName
): Finding[] {
  const flat: Omit<Finding, 'fingerprint' | 'isNew'>[] = [];
  for (const analysed of result.files) {
    const file = fileURLToPath(analysed.uri);
    const workspacePath = toForwardSlashes(relative(workspaceRoot, file));
    for (const diagnostic of analysed.diagnostics) {
      const severity = SEVERITY_BY_NUMBER[diagnostic.severity ?? 4] ?? 'hint';
      if (!atLeast(severity, minSeverity)) {
        continue;
      }
      flat.push({
        rule: String(diagnostic.code ?? 'unknown'),
        severity,
        message: diagnostic.message,
        file,
        workspacePath,
        line: diagnostic.range.start.line + 1,
        column: diagnostic.range.start.character + 1
      });
    }
  }

  flat.sort(
    (a, b) =>
      a.workspacePath.toLowerCase().localeCompare(b.workspacePath.toLowerCase()) ||
      a.line - b.line ||
      a.column - b.column ||
      a.rule.localeCompare(b.rule)
  );

  const ordinals = new Map<string, number>();
  return flat.map((finding) => {
    const key = `${finding.rule}\u0000${finding.workspacePath.toLowerCase()}\u0000${finding.message}`;
    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    return { ...finding, fingerprint: hash(`${key}\u0000${ordinal}`), isNew: true };
  });
}

/** What a baseline file holds. Line numbers are there for a reader; matching ignores them. */
interface BaselineFile {
  tool: 'dataflex-check';
  version: 1;
  findings: { fingerprint: string; rule: string; file: string; line: number; message: string }[];
}

export class BaselineError extends Error {}

/** Fingerprint to how many times it is recorded. Absent file means an empty baseline. */
export function readBaseline(path: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (!existsSync(path)) {
    return counts;
  }
  let parsed: BaselineFile;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as BaselineFile;
  } catch (error) {
    throw new BaselineError(`${path} is not a dataflex-check baseline: ${(error as Error).message}`);
  }
  if (parsed?.tool !== 'dataflex-check' || !Array.isArray(parsed.findings)) {
    throw new BaselineError(`${path} is not a dataflex-check baseline.`);
  }
  for (const finding of parsed.findings) {
    counts.set(finding.fingerprint, (counts.get(finding.fingerprint) ?? 0) + 1);
  }
  return counts;
}

/** Marks each finding new or known against a baseline, and counts the ones since fixed. */
export function compareWithBaseline(
  findings: Finding[],
  baseline: Map<string, number>
): { findings: Finding[]; fixed: number } {
  const remaining = new Map(baseline);
  const marked = findings.map((finding) => {
    const left = remaining.get(finding.fingerprint) ?? 0;
    if (left > 0) {
      remaining.set(finding.fingerprint, left - 1);
      return { ...finding, isNew: false };
    }
    return { ...finding, isNew: true };
  });
  let fixed = 0;
  for (const count of remaining.values()) {
    fixed += count;
  }
  return { findings: marked, fixed };
}

export function writeBaseline(path: string, findings: readonly Finding[]): void {
  const content: BaselineFile = {
    tool: 'dataflex-check',
    version: 1,
    findings: findings.map((finding) => ({
      fingerprint: finding.fingerprint,
      rule: finding.rule,
      file: finding.workspacePath,
      line: finding.line,
      message: finding.message
    }))
  };
  writeFileSync(path, JSON.stringify(content, null, 2) + '\n', 'utf8');
}
