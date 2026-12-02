import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DiagnosticSeverity } from 'vscode-languageserver';
import { parseSource } from '@vscode-dataflex/parser';
import { IncludeResolver, SymbolIndex, readSourceFile } from '@vscode-dataflex/workspace';
import { analyzeWorkspace } from '../src/analysis/analyzeWorkspace';
import { checkDdClassList, ddFindingsForFile, parseDdClassList } from '../src/analysis/ddClassList';
import { defaultRuleSettings } from '../src/analysis/rules';

const scratch = mkdtempSync(join(tmpdir(), 'df-ddlist-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function list(entries: [table: string, className: string, classFile?: string][]): string {
  const byTable = new Map<string, [string, string | undefined][]>();
  for (const [table, className, classFile] of entries) {
    byTable.set(table, [...(byTable.get(table) ?? []), [className, classFile]]);
  }
  const tables = [...byTable].map(
    ([table, classes]) =>
      `\t\t<Table>\n\t\t\t<tableName>${table}</tableName>\n\t\t\t<DDClasses>\n` +
      classes
        .map(
          ([className, classFile]) =>
            `\t\t\t\t<DDClass>\n\t\t\t\t\t<className>${className}</className>\n` +
            `\t\t\t\t\t<classFile>${classFile ?? `${className}.dd`}</classFile>\n\t\t\t\t</DDClass>\n`
        )
        .join('') +
      '\t\t\t</DDClasses>\n\t\t</Table>\n'
  );
  return `<?xml version="1.0"?>\n<DataDictionaryList>\n\t<Tables>\n${tables.join('')}\t</Tables>\n</DataDictionaryList>\n`;
}

const dd = (name: string, parent: string, body = ''): string =>
  `Class ${name} is a ${parent}\n    Procedure Construct_Object\n        Forward Send Construct_Object\n${body}    End_Procedure\nEnd_Class\n`;
const mainFile = (table: string): string => `        Set Main_File to ${table}.File_Number\n`;

async function workspace(files: Record<string, string>) {
  const root = mkdtempSync(join(scratch, 'ws-'));
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  const ddSrc = join(root, 'DDSrc');
  const appSrc = join(root, 'AppSrc');
  mkdirSync(ddSrc, { recursive: true });
  mkdirSync(appSrc, { recursive: true });
  const resolver = new IncludeResolver([appSrc, ddSrc]);
  const index = new SymbolIndex();
  await index.build(resolver);
  return { root, ddSrc, resolver, index };
}

/** A base DD with no table, one DD per table, and the runtime's habit of `Main_File` from a variable. */
const COMMON = {
  'DDSrc/DataDictionary.pkg':
    'Class DataDictionary is a cObject\n    Procedure Init Integer iTable\n        Set Main_File to iTable\n    End_Procedure\nEnd_Class\n',
  'DDSrc/cAppDataDictionary.dd': dd('cAppDataDictionary', 'DataDictionary'),
  'DDSrc/cCustomerDataDictionary.dd': dd('cCustomerDataDictionary', 'cAppDataDictionary', mainFile('Customer'))
};

describe('parseDdClassList', () => {
  it('reads each entry with its table and the position of its class name', () => {
    const entries = parseDdClassList(list([['Customer', 'cCustomerDataDictionary']]));
    expect(entries).toEqual([
      {
        table: 'Customer',
        className: 'cCustomerDataDictionary',
        classFile: 'cCustomerDataDictionary.dd',
        range: { start: { line: 7, character: 16 }, end: { line: 7, character: 39 } }
      }
    ]);
  });
});

describe('checkDdClassList', () => {
  it('is silent when no DDClassList.xml exists', async () => {
    const { ddSrc, index, resolver } = await workspace(COMMON);
    expect(checkDdClassList([ddSrc], index, resolver)).toBeUndefined();
  });

  it('finds nothing when every table DD is listed, and ignores base classes', async () => {
    const { ddSrc, index, resolver } = await workspace({
      ...COMMON,
      'DDSrc/DDClassList.xml': list([['Customer', 'cCustomerDataDictionary']])
    });
    const check = checkDdClassList([ddSrc], index, resolver)!;
    expect(check.listFindings).toEqual([]);
    expect([...check.unlisted.keys()]).toEqual([]);
  });

  it('reports a DD setting its own table, and one inheriting it', async () => {
    const { ddSrc, index, resolver } = await workspace({
      ...COMMON,
      'DDSrc/cOrderDataDictionary.dd': dd('cOrderDataDictionary', 'cAppDataDictionary', mainFile('OrderHeader')),
      'DDSrc/cCustomerAdmin.dd': dd('cCustomerAdmin', 'cCustomerDataDictionary'),
      'DDSrc/DDClassList.xml': list([['Customer', 'cCustomerDataDictionary']])
    });
    const check = checkDdClassList([ddSrc], index, resolver)!;
    expect([...check.unlisted.values()].map((u) => [u.name, u.table, u.inheritedFrom])).toEqual(
      expect.arrayContaining([
        ['cOrderDataDictionary', 'OrderHeader', undefined],
        ['cCustomerAdmin', 'Customer', 'cCustomerDataDictionary']
      ])
    );
    expect(check.unlisted.size).toBe(2);
  });

  it('takes an alias DD table from Alias_File', async () => {
    const { ddSrc, index, resolver } = await workspace({
      ...COMMON,
      'DDSrc/cCustomerAlias.dd': dd(
        'cCustomerAlias',
        'cCustomerDataDictionary',
        '        Set Alias_File to CustomerAlias.File_Number\n'
      ),
      'DDSrc/DDClassList.xml': list([
        ['Customer', 'cCustomerDataDictionary'],
        ['CustomerAlias', 'cCustomerAlias']
      ])
    });
    const check = checkDdClassList([ddSrc], index, resolver)!;
    expect(check.listFindings).toEqual([]);
    expect(check.unlisted.size).toBe(0);
  });

  it('reports entries naming a missing class, or a table the code does not manage', async () => {
    const { ddSrc, index, resolver } = await workspace({
      ...COMMON,
      'DDSrc/DDClassList.xml': list([
        ['Customer', 'cCustomerDataDictionary'],
        ['Kred', 'cGoneDataDictionary'],
        ['Kred', 'cCustomerDataDictionary']
      ])
    });
    const check = checkDdClassList([ddSrc], index, resolver)!;
    expect(check.listFindings.map((f) => f.message)).toEqual([
      'cGoneDataDictionary is listed for table Kred, but neither the class nor cGoneDataDictionary.dd exists. Remove the entry or restore the class.',
      'cCustomerDataDictionary is listed for table Kred, but its code manages Customer.'
    ]);
    expect(check.listFindings[0]!.file).toBe(join(ddSrc, 'DDClassList.xml'));
  });
});

describe('ddFindingsForFile', () => {
  it('reports the declaration in DDSrc and each use elsewhere', async () => {
    const { root, ddSrc, index, resolver } = await workspace({
      ...COMMON,
      'DDSrc/cOrderDataDictionary.dd': dd('cOrderDataDictionary', 'cAppDataDictionary', mainFile('OrderHeader')),
      'DDSrc/DDClassList.xml': list([['Customer', 'cCustomerDataDictionary']]),
      'AppSrc/Order.wo':
        'Use cOrderDataDictionary.dd\nObject oOrder_DD is a cOrderDataDictionary\nEnd_Object\nObject oCustomer_DD is a cCustomerDataDictionary\nEnd_Object\n'
    });
    const check = checkDdClassList([ddSrc], index, resolver)!;
    const findingsIn = (relative: string) => {
      const path = join(root, relative);
      return ddFindingsForFile(parseSource(readSourceFile(path)!), path, check);
    };
    expect(findingsIn('DDSrc/cOrderDataDictionary.dd').map((f) => f.message)).toEqual([
      'cOrderDataDictionary manages table OrderHeader but is not in DDClassList.xml, so the Studio does not offer it for OrderHeader.'
    ]);
    expect(findingsIn('AppSrc/Order.wo').map((f) => [f.range.start.line, f.message])).toEqual([
      [1, 'cOrderDataDictionary (table OrderHeader) is not in DDClassList.xml.']
    ]);
  });
});

describe('analyzeWorkspace', () => {
  it('reports list findings against DDClassList.xml as warnings', async () => {
    const { root, ddSrc, index, resolver } = await workspace({
      ...COMMON,
      'DDSrc/DDClassList.xml': list([['Kred', 'cGoneDataDictionary']])
    });
    const result = analyzeWorkspace({
      resolver,
      index,
      root,
      settings: defaultRuleSettings(),
      severity: DiagnosticSeverity.Hint,
      severityOverrides: {},
      exclude: [],
      ddSourcePaths: [ddSrc]
    });
    const xml = result.files.find((file) => fileURLToPath(file.uri).endsWith('DDClassList.xml'))!;
    expect(xml.diagnostics.map((d) => [d.code, d.severity])).toEqual([
      ['dd-class-list', DiagnosticSeverity.Warning]
    ]);
    // cCustomerDataDictionary manages a table and is not listed either.
    expect(result.byRule['dd-class-list']).toBe(2);
  });

  it('skips the rule when the workspace names no DD source directory', async () => {
    const { root, index, resolver } = await workspace({
      ...COMMON,
      'DDSrc/DDClassList.xml': list([['Kred', 'cGoneDataDictionary']])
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
    expect(result.byRule['dd-class-list']).toBeUndefined();
  });
});
