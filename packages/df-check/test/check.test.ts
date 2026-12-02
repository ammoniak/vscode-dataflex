import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BaselineError,
  UsageError,
  codeQualityReport,
  collectFindings,
  compareWithBaseline,
  junitReport,
  parseArgs,
  readBaseline,
  textReport,
  writeBaseline
} from '../src/index';
import type { AnalysisResult, Finding } from '../src/index';

const scratch = mkdtempSync(join(tmpdir(), 'df-check-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ROOT = join(scratch, 'repo', 'MyApp');
const VIEW = join(ROOT, 'AppSrc', 'View.wo');

function result(diagnostics: [line: number, code: string, message: string, severity?: number][]): AnalysisResult {
  return {
    files: [
      {
        uri: pathToFileURL(VIEW).toString(),
        diagnostics: diagnostics.map(([line, code, message, severity]) => ({
          range: { start: { line, character: 4 } },
          message,
          severity: severity ?? 2,
          code
        }))
      }
    ]
  };
}

describe('parseArgs', () => {
  it('defaults to warnings, failing on new findings, paths from the cwd', () => {
    const options = parseArgs([], ROOT);
    expect(options).toMatchObject({ root: ROOT, minSeverity: 'warning', failOn: 'new', pathRoot: ROOT });
  });

  it('resolves paths against the cwd and splits the rule list', () => {
    const options = parseArgs(
      ['--sws', 'MyApp/MyApp.sws', '--rules', 'missing-use, dd-class-list', '--exclude', '**/Tests/**', '--exclude', '**/Gen/*'],
      join(scratch, 'repo')
    );
    expect(options.sws).toBe(join(scratch, 'repo', 'MyApp', 'MyApp.sws'));
    expect(options.rules).toEqual(['missing-use', 'dd-class-list']);
    expect(options.exclude).toEqual(['**/Tests/**', '**/Gen/*']);
  });

  it('rejects what it does not understand', () => {
    expect(() => parseArgs(['--bogus'])).toThrow(UsageError);
    expect(() => parseArgs(['--sws'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--min-severity', 'loud'])).toThrow(UsageError);
    expect(() => parseArgs(['--fail-on', 'sometimes'])).toThrow(UsageError);
    expect(() => parseArgs(['--update-baseline'])).toThrow(/--baseline/);
  });
});

describe('collectFindings', () => {
  it('drops findings below the minimum severity', () => {
    const found = collectFindings(
      result([
        [1, 'missing-use', 'a'],
        [2, 'unused-local', 'b', 4]
      ]),
      ROOT,
      'warning'
    );
    expect(found.map((f) => f.rule)).toEqual(['missing-use']);
    expect(found[0]).toMatchObject({ workspacePath: 'AppSrc/View.wo', line: 2, column: 5, severity: 'warning' });
  });

  it('keeps a fingerprint when the finding only moves to another line', () => {
    const before = collectFindings(result([[10, 'missing-use', 'Class cX ...']]), ROOT, 'warning');
    const after = collectFindings(result([[42, 'missing-use', 'Class cX ...']]), ROOT, 'warning');
    expect(after[0]!.fingerprint).toBe(before[0]!.fingerprint);
  });

  it('tells identical findings in one file apart', () => {
    const found = collectFindings(
      result([
        [10, 'missing-use', 'same'],
        [20, 'missing-use', 'same']
      ]),
      ROOT,
      'warning'
    );
    expect(new Set(found.map((f) => f.fingerprint)).size).toBe(2);
  });
});

describe('baseline', () => {
  const findings = (): Finding[] =>
    collectFindings(
      result([
        [10, 'missing-use', 'known'],
        [20, 'dd-class-list', 'also known']
      ]),
      ROOT,
      'warning'
    );

  it('treats every finding as new without a baseline file', () => {
    const { findings: marked, fixed } = compareWithBaseline(findings(), readBaseline(join(scratch, 'absent.json')));
    expect(marked.every((f) => f.isNew)).toBe(true);
    expect(fixed).toBe(0);
  });

  it('marks recorded findings known, new ones new, and counts the fixed', () => {
    const path = join(scratch, 'baseline.json');
    writeBaseline(path, findings());

    const now = collectFindings(
      result([
        [12, 'missing-use', 'known'],
        [30, 'argument-count', 'fresh']
      ]),
      ROOT,
      'warning'
    );
    const { findings: marked, fixed } = compareWithBaseline(now, readBaseline(path));
    expect(marked.map((f) => [f.message, f.isNew])).toEqual([
      ['known', false],
      ['fresh', true]
    ]);
    expect(fixed).toBe(1);
  });

  it('writes paths relative to the workspace, so the file reads the same on every machine', () => {
    const path = join(scratch, 'readable.json');
    writeBaseline(path, findings());
    const written = JSON.parse(readFileSync(path, 'utf8'));
    expect(written.tool).toBe('dataflex-check');
    expect(written.findings[0].file).toBe('AppSrc/View.wo');
  });

  it('refuses a file that is not a baseline', () => {
    const path = join(scratch, 'other.json');
    writeFileSync(path, '{"something": "else"}');
    expect(() => readBaseline(path)).toThrow(BaselineError);
  });
});

describe('reports', () => {
  const found = collectFindings(result([[10, 'missing-use', 'Class <cX> & "y"']]), ROOT, 'warning');
  const repo = join(scratch, 'repo');

  it('writes GitLab Code Quality with repository-relative paths', () => {
    expect(JSON.parse(codeQualityReport(found, repo))).toEqual([
      {
        description: 'Class <cX> & "y"',
        check_name: 'missing-use',
        fingerprint: found[0]!.fingerprint,
        severity: 'minor',
        location: { path: 'MyApp/AppSrc/View.wo', lines: { begin: 11 } }
      }
    ]);
  });

  it('writes one failed JUnit test per new finding, escaped', () => {
    const xml = junitReport(found, repo);
    expect(xml).toContain('failures="1"');
    expect(xml).toContain('Class &lt;cX&gt; &amp; &quot;y&quot;');
    expect(xml).toContain('name="MyApp/AppSrc/View.wo:11"');
  });

  it('writes a passing JUnit test when nothing is new', () => {
    const xml = junitReport(
      found.map((f) => ({ ...f, isNew: false })),
      repo
    );
    expect(xml).toContain('failures="0"');
    expect(xml).toContain('no new findings');
  });

  it('summarises by rule and lists only the new findings', () => {
    const marked = [found[0]!, { ...found[0]!, rule: 'argument-count', message: 'old', isNew: false }];
    const text = textReport(
      { workspace: 'MyApp.sws', filesAnalyzed: 3, filesSkipped: 0, findings: marked, fixed: 0, durationMs: 1200 },
      repo,
      false
    );
    expect(text).toContain('MyApp.sws: 3 files analysed in 1.2 s.');
    expect(text).toContain('2 finding(s), 1 new, 1 known.');
    expect(text).toContain('New findings:');
    expect(text).toContain('MyApp/AppSrc/View.wo:11:5  warning  missing-use');
    expect(text).not.toContain('old');
  });
});
