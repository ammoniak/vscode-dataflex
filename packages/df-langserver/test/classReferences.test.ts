import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DiagnosticSeverity } from 'vscode-languageserver';
import { parseSource } from '@vscode-dataflex/parser';
import { IncludeResolver, SymbolIndex, readSourceFile } from '@vscode-dataflex/workspace';
import { analyzeWorkspace } from '../src/analysis/analyzeWorkspace';
import { IncludeGraph, findClassReferenceProblems, useNameFor } from '../src/analysis/classReferences';
import { defaultRuleSettings } from '../src/analysis/rules';

const scratch = mkdtempSync(join(tmpdir(), 'df-classrefs-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A workspace root with an `AppSrc` and a separate library folder, both on the search path. */
async function workspace(files: Record<string, string>) {
  const root = mkdtempSync(join(scratch, 'ws-'));
  const appSrc = join(root, 'AppSrc');
  const library = join(root, 'Lib');
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  mkdirSync(appSrc, { recursive: true });
  mkdirSync(library, { recursive: true });
  const resolver = new IncludeResolver([appSrc, library]);
  const index = new SymbolIndex();
  await index.build(resolver);
  return { root, appSrc, resolver, index };
}

async function problemsIn(files: Record<string, string>, file: string) {
  const { root, resolver, index } = await workspace(files);
  const path = join(root, file);
  const unit = parseSource(readSourceFile(path)!, { uri: path });
  return findClassReferenceProblems(unit, path, index, resolver, new IncludeGraph(index, resolver));
}

const BASE = { 'Lib/cBase.pkg': 'Class cBase is a cObject\nEnd_Class\n' };

describe('missing-use', () => {
  it('reports a superclass the file never loads, naming the Use to add', async () => {
    const found = await problemsIn(
      { ...BASE, 'AppSrc/View.wo': 'Object oView is a cBase\nEnd_Object\n' },
      'AppSrc/View.wo'
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.rule).toBe('missing-use');
    expect(found[0]!.message).toContain('Add: Use cBase.pkg');
    expect(found[0]!.range.start).toEqual({ line: 0, character: 18 });
  });

  it('accepts a class loaded directly', async () => {
    const found = await problemsIn(
      { ...BASE, 'AppSrc/View.wo': 'Use cBase.pkg\nObject oView is a cBase\nEnd_Object\n' },
      'AppSrc/View.wo'
    );
    expect(found).toEqual([]);
  });

  it('accepts a class loaded through another Use', async () => {
    const found = await problemsIn(
      {
        ...BASE,
        'Lib/cMiddle.pkg': 'Use cBase.pkg\nClass cMiddle is a cBase\nEnd_Class\n',
        'AppSrc/View.wo': 'Use cMiddle.pkg\nObject oView is a cBase\nEnd_Object\n'
      },
      'AppSrc/View.wo'
    );
    expect(found).toEqual([]);
  });

  it('survives a Use cycle', async () => {
    const found = await problemsIn(
      {
        'Lib/cA.pkg': 'Use cB.pkg\nClass cA is a cObject\nEnd_Class\n',
        'Lib/cB.pkg': 'Use cA.pkg\nClass cB is a cObject\nEnd_Class\n',
        'AppSrc/View.wo': 'Use cA.pkg\nObject oView is a cB\nEnd_Object\n'
      },
      'AppSrc/View.wo'
    );
    expect(found).toEqual([]);
  });

  it('reports a Use that comes after the line needing it', async () => {
    const found = await problemsIn(
      { ...BASE, 'AppSrc/View.wo': 'Object oView is a cBase\nEnd_Object\nUse cBase.pkg\n' },
      'AppSrc/View.wo'
    );
    expect(found.map((f) => f.message)).toEqual([
      'Class cBase is used as a superclass before the Use that loads it. Move that Use above this line.'
    ]);
  });

  it('accepts a class declared earlier in the same file', async () => {
    const found = await problemsIn(
      { 'AppSrc/View.wo': 'Class cLocal is a cObject\nEnd_Class\nObject oView is a cLocal\nEnd_Object\n' },
      'AppSrc/View.wo'
    );
    expect(found).toEqual([]);
  });

  it('reports a class declared further down the same file', async () => {
    const found = await problemsIn(
      { 'AppSrc/View.wo': 'Object oView is a cLocal\nEnd_Object\nClass cLocal is a cObject\nEnd_Class\n' },
      'AppSrc/View.wo'
    );
    expect(found.map((f) => f.message)).toEqual([
      'Class cLocal is used as a superclass before it is declared, further down this file.'
    ]);
  });

  it('checks objects nested inside a class body too', async () => {
    const found = await problemsIn(
      {
        ...BASE,
        'AppSrc/cHost.pkg': 'Class cHost is a cObject\n    Object oPart is a cBase\n    End_Object\nEnd_Class\n'
      },
      'AppSrc/cHost.pkg'
    );
    expect(found.map((f) => f.rule)).toEqual(['missing-use']);
  });

  it('checks a mixin imported into a class', async () => {
    const found = await problemsIn(
      {
        'Lib/cTools_Mixin.pkg': 'Class cTools_Mixin is a Mixin\nEnd_Class\n',
        'AppSrc/cHost.pkg': 'Class cHost is a cObject\n    Import_Class_Protocol cTools_Mixin\nEnd_Class\n'
      },
      'AppSrc/cHost.pkg'
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toMatch(/^Mixin cTools_Mixin is declared in cTools_Mixin\.pkg/);
  });

  it('stays silent about a class declared nowhere: the runtime has classes no source declares', async () => {
    const found = await problemsIn(
      { 'AppSrc/View.wo': 'Object oFtp is a cFtpTransfer\nEnd_Object\nObject oList is an Array\nEnd_Object\n' },
      'AppSrc/View.wo'
    );
    expect(found).toEqual([]);
  });

  it('counts a Use under either branch of an #IFDEF as loaded', async () => {
    const found = await problemsIn(
      {
        ...BASE,
        'AppSrc/View.wo': '#IFDEF IS$WIN64\n#ELSE\nUse cBase.pkg\n#ENDIF\nObject oView is a cBase\nEnd_Object\n'
      },
      'AppSrc/View.wo'
    );
    expect(found).toEqual([]);
  });
});

describe('unresolved-use', () => {
  it('reports a Use naming a file that is not on the search path', async () => {
    const found = await problemsIn({ 'AppSrc/View.wo': 'Use cGone.pkg\n' }, 'AppSrc/View.wo');
    expect(found.map((f) => [f.rule, f.message])).toEqual([
      ['unresolved-use', 'Use cGone.pkg: no such file on the search path.']
    ]);
  });

  it('leaves Use UI alone, which the compiler supplies itself', async () => {
    expect(await problemsIn({ 'AppSrc/View.wo': 'Use UI\n' }, 'AppSrc/View.wo')).toEqual([]);
  });

  it('leaves a Use inside an #IF block alone, since that branch may never compile', async () => {
    const found = await problemsIn(
      { 'AppSrc/View.wo': '#IFDEF Is$WebApp\n#ELSE\n    Use Epend.sl\n#ENDIF\n' },
      'AppSrc/View.wo'
    );
    expect(found).toEqual([]);
  });

  it('still reports one after the #ENDIF', async () => {
    const found = await problemsIn(
      { 'AppSrc/View.wo': '#IFDEF Is$WebApp\n#ENDIF\nUse cGone.pkg\n' },
      'AppSrc/View.wo'
    );
    expect(found.map((f) => f.rule)).toEqual(['unresolved-use']);
  });
});

describe('useNameFor', () => {
  it('spells out a subdirectory the compiler cannot find on its own', async () => {
    const { root, resolver } = await workspace({
      'AppSrc/Platform/cDeep.pkg': 'Class cDeep is a cObject\nEnd_Class\n'
    });
    expect(useNameFor(join(root, 'AppSrc', 'Platform', 'cDeep.pkg'), resolver)).toBe(
      join('Platform', 'cDeep.pkg')
    );
  });
});

describe('analyzeWorkspace', () => {
  it('reports both rules as warnings and honours df-ignore', async () => {
    const { root, resolver, index } = await workspace({
      ...BASE,
      'AppSrc/View.wo': [
        'Use cGone.pkg',
        'Object oView is a cBase',
        'End_Object',
        '// df-ignore: missing-use',
        'Object oOther is a cBase',
        'End_Object',
        ''
      ].join('\n')
    });
    const result = analyzeWorkspace({
      resolver,
      index,
      root,
      settings: defaultRuleSettings(),
      severity: DiagnosticSeverity.Hint,
      severityOverrides: {},
      exclude: []
    });
    const findings = result.files.flatMap((file) =>
      file.diagnostics.map((d) => ({ file: fileURLToPath(file.uri), line: d.range.start.line, code: d.code, severity: d.severity }))
    );
    expect(findings).toEqual([
      { file: join(root, 'AppSrc', 'View.wo'), line: 0, code: 'unresolved-use', severity: DiagnosticSeverity.Warning },
      { file: join(root, 'AppSrc', 'View.wo'), line: 1, code: 'missing-use', severity: DiagnosticSeverity.Warning }
    ]);
  });

  it('runs neither rule without an index', async () => {
    const { root, resolver } = await workspace({ 'AppSrc/View.wo': 'Use cGone.pkg\n' });
    const result = analyzeWorkspace({
      resolver,
      root,
      settings: defaultRuleSettings(),
      severity: DiagnosticSeverity.Hint,
      severityOverrides: {},
      exclude: []
    });
    expect(result.findings).toBe(0);
  });
});
