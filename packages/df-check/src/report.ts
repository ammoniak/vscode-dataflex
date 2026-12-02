import { relative } from 'node:path';
import type { Finding } from './findings.js';
import { toForwardSlashes } from './findings.js';
import type { SeverityName } from './options.js';

export interface RunSummary {
  workspace: string;
  filesAnalyzed: number;
  filesSkipped: number;
  findings: Finding[];
  /** Baseline entries no longer found. `undefined` when there is no baseline. */
  fixed?: number;
  durationMs: number;
}

/** A finding's path as reports write it: relative to `pathRoot`, forward slashes. */
export function reportPath(finding: Finding, pathRoot: string): string {
  return toForwardSlashes(relative(pathRoot, finding.file));
}

function line(finding: Finding, pathRoot: string): string {
  return `${reportPath(finding, pathRoot)}:${finding.line}:${finding.column}  ${finding.severity}  ${finding.rule}  ${finding.message}`;
}

/** The console report: a summary, then the new findings (or all, with `all`). */
export function textReport(summary: RunSummary, pathRoot: string, all: boolean): string {
  const total = summary.findings.length;
  const fresh = summary.findings.filter((finding) => finding.isNew);
  const out: string[] = [];

  out.push(
    `${summary.workspace}: ${summary.filesAnalyzed} files analysed` +
      (summary.filesSkipped > 0 ? `, ${summary.filesSkipped} excluded` : '') +
      ` in ${(summary.durationMs / 1000).toFixed(1)} s.`
  );

  const byRule = new Map<string, { total: number; fresh: number }>();
  for (const finding of summary.findings) {
    const entry = byRule.get(finding.rule) ?? { total: 0, fresh: 0 };
    entry.total++;
    if (finding.isNew) {
      entry.fresh++;
    }
    byRule.set(finding.rule, entry);
  }
  if (total === 0) {
    out.push('No findings.');
  } else {
    const baseline = summary.fixed !== undefined;
    out.push(
      baseline
        ? `${total} finding(s), ${fresh.length} new, ${total - fresh.length} known` +
            (summary.fixed! > 0 ? `; ${summary.fixed} from the baseline no longer found` : '') +
            '.'
        : `${total} finding(s).`
    );
    const width = Math.max(...[...byRule.keys()].map((rule) => rule.length));
    for (const [rule, counts] of [...byRule].sort((a, b) => b[1].total - a[1].total)) {
      out.push(
        `  ${rule.padEnd(width)}  ${String(counts.total).padStart(5)}` +
          (baseline ? `  (${counts.fresh} new)` : '')
      );
    }
  }
  if (total === 0 && summary.fixed !== undefined && summary.fixed > 0) {
    out.push(`${summary.fixed} finding(s) from the baseline no longer found.`);
  }

  const listed = all ? summary.findings : fresh;
  if (listed.length > 0) {
    out.push('');
    out.push(!all && summary.fixed !== undefined ? 'New findings:' : 'Findings:');
    for (const finding of listed) {
      out.push(`  ${line(finding, pathRoot)}${all && !finding.isNew ? '  (known)' : ''}`);
    }
  }
  if (summary.fixed !== undefined && summary.fixed > 0) {
    out.push('');
    out.push('Run with --update-baseline to drop the fixed ones from the baseline.');
  }
  return out.join('\n') + '\n';
}

export function jsonReport(summary: RunSummary, pathRoot: string): string {
  return (
    JSON.stringify(
      {
        workspace: summary.workspace,
        filesAnalyzed: summary.filesAnalyzed,
        filesSkipped: summary.filesSkipped,
        ...(summary.fixed === undefined ? {} : { fixed: summary.fixed }),
        findings: summary.findings.map((finding) => ({
          file: reportPath(finding, pathRoot),
          line: finding.line,
          column: finding.column,
          rule: finding.rule,
          severity: finding.severity,
          message: finding.message,
          fingerprint: finding.fingerprint,
          new: finding.isNew
        }))
      },
      null,
      2
    ) + '\n'
  );
}

const CODE_QUALITY_SEVERITY: Record<SeverityName, string> = {
  hint: 'info',
  information: 'info',
  warning: 'minor',
  error: 'major'
};

/**
 * GitLab's Code Quality format.
 *
 * Every finding is included, known or not: GitLab compares the report against the target
 * branch's itself and shows a merge request only what it adds or fixes. Paths must be relative to
 * the repository root, which is what `pathRoot` is for.
 */
export function codeQualityReport(findings: readonly Finding[], pathRoot: string): string {
  return (
    JSON.stringify(
      findings.map((finding) => ({
        description: finding.message,
        check_name: finding.rule,
        fingerprint: finding.fingerprint,
        severity: CODE_QUALITY_SEVERITY[finding.severity],
        location: { path: reportPath(finding, pathRoot), lines: { begin: finding.line } }
      })),
      null,
      2
    ) + '\n'
  );
}

function xml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * JUnit XML: one failed test per new finding, so GitLab's test summary lists exactly what this
 * change introduced. Known findings are not tests at all -- listing them as passed would be
 * claiming something about code that still has the problem.
 */
export function junitReport(findings: readonly Finding[], pathRoot: string): string {
  const fresh = findings.filter((finding) => finding.isNew);
  const cases =
    fresh.length === 0
      ? ['    <testcase classname="dataflex-check" name="no new findings"/>']
      : fresh.map((finding) => {
          const path = reportPath(finding, pathRoot);
          return (
            `    <testcase classname="${xml(finding.rule)}" name="${xml(`${path}:${finding.line}`)}" file="${xml(path)}">\n` +
            `      <failure message="${xml(finding.message)}" type="${xml(finding.severity)}">${xml(
              `${path}:${finding.line}:${finding.column} ${finding.message}`
            )}</failure>\n` +
            '    </testcase>'
          );
        });
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<testsuites tests="${Math.max(fresh.length, 1)}" failures="${fresh.length}">\n` +
    `  <testsuite name="dataflex-check" tests="${Math.max(fresh.length, 1)}" failures="${fresh.length}">\n` +
    cases.join('\n') +
    '\n  </testsuite>\n</testsuites>\n'
  );
}
