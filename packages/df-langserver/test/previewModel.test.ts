import { describe, expect, it } from 'vitest';
import { parseSource } from '@vscode-dataflex/parser';
import { SymbolIndex } from '@vscode-dataflex/workspace';
import { buildPreviewModel } from '../src/preview/model';

/**
 * The web view preview model.
 *
 * What is being asserted is that a `.wo` turns into the exact JSON `df.BaseApp#initJSON` builds an
 * object tree from. The tests below are the cheap half of that; the expensive half is
 * `npm run preview-check`, which puts the output through the real framework in a real browser,
 * because a definition can be structurally perfect and still draw nothing.
 */

const LIB = 'C:\\DfPkg\\Web_UI\\AppSrc\\Web.pkg';
const LIBRARY = [
  'Class cWebObject is a cObject',
  '    Procedure Construct_Object',
  '        Set psJSClass to "df.WebObject"',
  '    End_Procedure',
  'End_Class',
  '',
  'Class cWebView is a cWebObject',
  '    Procedure Construct_Object',
  '        { WebProperty=Client }',
  '        Property String psCaption ""',
  '        { WebProperty=Client }',
  '        Property Integer piColumnCount 12',
  '        Set psJSClass to "df.WebView"',
  '    End_Procedure',
  'End_Class',
  '',
  'Class cWebPanel is a cWebView',
  '    Procedure Construct_Object',
  '        Set psJSClass to "df.WebPanel"',
  '    End_Procedure',
  'End_Class',
  '',
  'Class cWebForm is a cWebObject',
  '    Procedure Construct_Object',
  '        { WebProperty=Client }',
  '        Property String psLabel ""',
  '        { WebProperty=Client }',
  '        Property Integer peLabelAlign 0',
  '        { WebProperty=Client }',
  '        Property Boolean pbShowLabel True',
  '        Property String psServerOnly ""',
  '        Set psJSClass to "df.WebForm"',
  '    End_Procedure',
  'End_Class',
  '',
  '// A control that changes a default on itself, which the preview has to carry over.',
  'Class cQuietForm is a cWebForm',
  '    Procedure Construct_Object',
  '        Set pbShowLabel to False',
  '    End_Procedure',
  'End_Class',
  '',
  '// No psJSClass anywhere in its chain: nothing can draw it.',
  'Class cCustomerDataDictionary is a cObject',
  'End_Class',
  ''
].join('\n');

const CONSTANTS = 'C:\\DfPkg\\Web_UI\\AppSrc\\WebUIConstants.pkg';
const CONSTANT_SOURCE = [
  'Define C_WebDefault for -1',
  '',
  'Enum_List',
  '    Define alignLeft',
  '    Define alignCenter',
  '    Define alignRight',
  'End_Enum_List',
  ''
].join('\n');

const FILE = 'C:\\ws\\AppSrc\\Customer.wo';

function build(source: string, file = FILE) {
  const index = new SymbolIndex();
  index.indexFile(LIB, LIBRARY);
  index.indexFile(CONSTANTS, CONSTANT_SOURCE);
  index.indexFile(file, source);

  const files: Record<string, string> = { [LIB]: LIBRARY, [CONSTANTS]: CONSTANT_SOURCE };
  return buildPreviewModel(parseSource(source, { uri: file }), index, {
    readFile: (path) => files[path]
  });
}

/** The object with this name, anywhere in the tree. */
function find(model: ReturnType<typeof build>, name: string) {
  const walk = (node: { sName: string; aObjs: unknown[] }): unknown => {
    if (node.sName === name) {
      return node;
    }
    for (const child of node.aObjs as { sName: string; aObjs: unknown[] }[]) {
      const found = walk(child);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  return walk(model.definition.obj) as
    | { sName: string; hClassId: number; props: Record<string, unknown>; aObjs: unknown[] }
    | undefined;
}

/** The class entry an object points at. */
function classOf(model: ReturnType<typeof build>, name: string) {
  const object = find(model, name);
  return model.definition.aClasses.find((entry) => entry.hClassId === object?.hClassId);
}

const VIEW = [
  'Object oCustomer is a cWebView',
  '    Set piColumnCount to 10',
  '    Set psCaption to "Customer Maintenance"',
  '',
  '    Object oWebMainPanel is a cWebPanel',
  '        Object oCustomerName is a cWebForm',
  '            Set psLabel to "Name:"',
  '            Set peLabelAlign to alignRight',
  '        End_Object',
  '',
  '        Object oCustomerCity is a cQuietForm',
  '            Set psLabel to "City:"',
  '        End_Object',
  '    End_Object',
  'End_Object',
  ''
].join('\n');

describe('the definition', () => {
  it('is rooted at df.WebApp, which initJSON binds to the app itself', () => {
    const model = build(VIEW);
    const root = model.definition.obj;
    expect(root.sName).toBe('');
    expect(classOf(model, '')?.sType).toBe('df.WebApp');
    // The view hangs off it, so a file declaring only a view still has somewhere to render.
    expect(root.aObjs).toHaveLength(1);
    expect(model.view).toBe('oCustomer');
  });

  it('nests objects the way the source does', () => {
    const model = build(VIEW);
    const panel = find(model, 'oWebMainPanel');
    expect((panel?.aObjs as { sName: string }[]).map((o) => o.sName)).toEqual([
      'oCustomerName',
      'oCustomerCity'
    ]);
  });

  it('resolves each class to the JavaScript class that draws it', () => {
    const model = build(VIEW);
    expect(classOf(model, 'oCustomer')?.sType).toBe('df.WebView');
    expect(classOf(model, 'oWebMainPanel')?.sType).toBe('df.WebPanel');
    expect(classOf(model, 'oCustomerName')?.sType).toBe('df.WebForm');
  });

  it('inherits the JavaScript class from an ancestor when a class declares none', () => {
    // cQuietForm sets no psJSClass of its own; the runtime draws it as its parent does.
    const model = build(VIEW);
    expect(classOf(model, 'oCustomerCity')?.sType).toBe('df.WebForm');
  });

  it('gives two DataFlex classes their own entry even when they share a JavaScript class', () => {
    const model = build(VIEW);
    const form = classOf(model, 'oCustomerName');
    const quiet = classOf(model, 'oCustomerCity');
    expect(form?.sType).toBe(quiet?.sType);
    // Same sType, different entry: otherwise cQuietForm's own defaults would be lost.
    expect(form?.hClassId).not.toBe(quiet?.hClassId);
  });
});

describe('property values', () => {
  it('reads strings, stripping the quotes', () => {
    expect(find(build(VIEW), 'oCustomerName')?.props.psLabel).toBe('Name:');
  });

  it('reads numbers as numbers', () => {
    expect(find(build(VIEW), 'oCustomer')?.props.piColumnCount).toBe(10);
  });

  it('resolves an Enum_List constant to its ordinal', () => {
    // The framework wants 2. `alignRight` is meaningless to it, and the JavaScript side spells the
    // same constant `df.ciAlignRight`, so only the number carries across.
    expect(find(build(VIEW), 'oCustomerName')?.props.peLabelAlign).toBe(2);
  });

  it('carries over a default a class sets on itself', () => {
    expect(classOf(build(VIEW), 'oCustomerCity')?.props.pbShowLabel).toBe(false);
    // cWebForm's own declared default.
    expect(classOf(build(VIEW), 'oCustomerName')?.props.pbShowLabel).toBe('1');
  });

  it('reads a plain Define with an explicit value', () => {
    const model = build(
      ['Object oX is a cWebForm', '    Set peLabelAlign to C_WebDefault', 'End_Object', ''].join('\n')
    );
    expect(find(model, 'oX')?.props.peLabelAlign).toBe(-1);
  });

  it('ignores properties that are not client-side', () => {
    const model = build(
      ['Object oX is a cWebForm', '    Set psServerOnly to "nope"', 'End_Object', ''].join('\n')
    );
    // Not a { WebProperty=Client } property, so it means nothing in the browser.
    expect(find(model, 'oX')?.props.psServerOnly).toBeUndefined();
  });

  it('omits a value it cannot work out rather than guessing at one', () => {
    const model = build(
      ['Object oX is a cWebForm', '    Set psLabel to (Trim(sName))', 'End_Object', ''].join('\n')
    );
    // Absent, not null and not undefined: initJSON would set the property to that literal value,
    // and a control labelled "undefined" is worse than one left at its default.
    expect(Object.keys(find(model, 'oX')?.props ?? {})).not.toContain('psLabel');
    expect(model.problems.map((p) => p.message).join(' ')).toContain('psLabel');
  });

  it('leaves a Set aimed at another object to that object', () => {
    const model = build(
      [
        'Object oX is a cWebView',
        '    Set psCaption of oInner to "elsewhere"',
        '    Object oInner is a cWebForm',
        '    End_Object',
        'End_Object',
        ''
      ].join('\n')
    );
    expect(find(model, 'oX')?.props.psCaption).toBeUndefined();
  });
});

describe('what cannot be drawn', () => {
  it('drops a non-visual object without a word, as the running application does', () => {
    const model = build(
      [
        'Object oCustomer is a cWebView',
        '    Object oCustomerDD is a cCustomerDataDictionary',
        '    End_Object',
        'End_Object',
        ''
      ].join('\n')
    );
    expect(find(model, 'oCustomerDD')).toBeUndefined();
    expect(model.problems).toEqual([]);
  });

  it('reports a class the index does not know, which is a typo or a missing Use', () => {
    const model = build(
      [
        'Object oCustomer is a cWebView',
        '    Object oName is a cWebFrom',
        '    End_Object',
        'End_Object',
        ''
      ].join('\n')
    );
    expect(find(model, 'oName')).toBeUndefined();
    expect(model.problems).toHaveLength(1);
    expect(model.problems[0]?.message).toContain('cWebFrom');
    expect(model.problems[0]?.message).toContain('missing Use');
    expect(model.problems[0]?.file).toBeUndefined();
  });

  it('reports a web control that has no JavaScript class', () => {
    const model = build(
      [
        'Class cWebBaseUIObject is a cObject',
        'End_Class',
        'Class cOddControl is a cWebBaseUIObject',
        'End_Class',
        'Object oCustomer is a cWebView',
        '    Object oOdd is a cOddControl',
        '    End_Object',
        'End_Object',
        ''
      ].join('\n')
    );
    expect(model.problems).toHaveLength(1);
    expect(model.problems[0]?.message).toContain('oOdd is a cOddControl');
  });

  it('reports a file with nothing renderable instead of an empty view', () => {
    const model = build(['Procedure DoNothing', 'End_Procedure', ''].join('\n'));
    expect(model.view).toBeUndefined();
    expect(model.definition.obj.aObjs).toHaveLength(0);
  });
});

describe('a custom control on its own', () => {
  const CONTROL = [
    'Class cMyWidget is a cWebForm',
    '    Procedure Construct_Object',
    '        Forward Send Construct_Object',
    '        Set psLabel to "Widget"',
    '    End_Procedure',
    'End_Class',
    ''
  ].join('\n');

  it('is wrapped in a view and a panel, since a control cannot lay itself out', () => {
    const model = build(CONTROL, 'C:\\ws\\AppSrc\\cMyWidget.pkg');
    expect(model.view).toBe('oPreviewHostView');
    expect(classOf(model, 'oPreviewHostView')?.sType).toBe('df.WebView');
    expect(classOf(model, 'oPreviewControl')?.sType).toBe('df.WebForm');
  });

  it('applies the defaults the control sets on itself', () => {
    const model = build(CONTROL, 'C:\\ws\\AppSrc\\cMyWidget.pkg');
    expect(classOf(model, 'oPreviewControl')?.props.psLabel).toBe('Widget');
  });
});

describe('source ranges', () => {
  it('records where each object was declared, keyed by the dotted long name findObj resolves', () => {
    const model = build(VIEW);
    expect(model.ranges['oCustomer.oWebMainPanel.oCustomerName']?.range.start.line).toBe(5);
    expect(model.ranges.oCustomer?.range.start.line).toBe(0);
    // The bare name is not a key: `df.BaseApp#findObj('oCustomerName')` would find nothing, and a
    // click tagged with it would reveal the view instead of the control.
    expect(model.ranges.oCustomerName).toBeUndefined();
  });

  it('keeps two objects with the same name apart when they live in different panels', () => {
    const model = build(
      [
        'Object oCustomer is a cWebView',
        '    Object oLeft is a cWebPanel',
        '        Object oName is a cWebForm',
        '        End_Object',
        '    End_Object',
        '    Object oRight is a cWebPanel',
        '        Object oName is a cWebForm',
        '        End_Object',
        '    End_Object',
        'End_Object',
        ''
      ].join('\n')
    );
    expect(model.ranges['oCustomer.oLeft.oName']?.range.start.line).toBe(2);
    expect(model.ranges['oCustomer.oRight.oName']?.range.start.line).toBe(6);
  });

  it('keys a lone custom control by its path inside the synthesised host', () => {
    const model = build(
      ['Class cWidget is a cWebForm', 'End_Class', ''].join('\n'),
      'C:\\ws\\AppSrc\\cWidget.pkg'
    );
    expect(model.ranges['oPreviewHostView.oPreviewHostPanel.oPreviewControl']?.range.start.line).toBe(0);
  });
});

describe('what a class sets at construction, and only that', () => {
  // A class, and a view using it, in one file: the class body is read from the parsed buffer.
  const SOURCE = [
    'Class cNumberForm is a cWebForm',
    '    Procedure Construct_Object',
    '        Forward Send Construct_Object',
    '        Set psLabel to "Amount"',
    '        If (True) Begin',
    '            Set peLabelAlign to alignRight',
    '        End',
    '        Object oInConstruct is a cWebForm',
    '        End_Object',
    '    End_Procedure',
    '',
    '    // Runs after a DDO is attached, against its data -- never at construction.',
    '    Procedure AfterAttachDDO',
    '        Set psLabel to "Numeric"',
    '        Set pbShowLabel to False',
    '        Object oInMethod is a cWebForm',
    '        End_Object',
    '    End_Procedure',
    '',
    '    Function LabelFor Returns String',
    '        Set peLabelAlign to alignCenter',
    '        Function_Return ""',
    '    End_Function',
    'End_Class',
    '',
    'Object oOrder is a cWebView',
    '    Object oPanel is a cWebPanel',
    '        Object oTotal is a cNumberForm',
    '        End_Object',
    '    End_Object',
    'End_Object',
    ''
  ].join('\n');

  it('takes Construct_Object, including its blocks, as the class default', () => {
    const props = classOf(build(SOURCE), 'oTotal')?.props;
    expect(props?.psLabel).toBe('Amount');
    expect(props?.peLabelAlign).toBe(2);
  });

  it('ignores a Set in any other method of the class', () => {
    // cWebForm's AfterAttachDDO sets psInputMode to "decimal" and then "numeric" on two branches;
    // read as defaults, every form in every view got the numeric keyboard hint.
    const props = classOf(build(SOURCE), 'oTotal')?.props;
    // The declared True, not AfterAttachDDO's False; Construct_Object's alignRight, not alignCenter.
    expect(props?.pbShowLabel).toBe('1');
    expect(props?.psLabel).toBe('Amount');
    expect(props?.peLabelAlign).toBe(2);
  });

  it('expands subobjects declared in Construct_Object, not those in other methods', () => {
    const total = find(build(SOURCE), 'oTotal');
    expect(total?.aObjs.map((child) => (child as { sName: string }).sName)).toEqual([
      'oInConstruct'
    ]);
  });
});

describe('responsive rules a class declares', () => {
  const MODES = 'C:\DfPkg\Web_UI\AppSrc\Modes.pkg';
  const MODE_SOURCE = ['Define rmTablet for 20', 'Define rmMobile for 30', ''].join('\n');
  const SOURCE = [
    'Class cZoomView is a cWebView',
    '    Procedure Construct_Object',
    '        Forward Send Construct_Object',
    '        WebSetResponsive piColumnCount rmTablet to 8',
    '        WebSetResponsive piColumnCount rmMobile to 4',
    '    End_Procedure',
    '',
    '    Procedure OnShow',
    '        WebSetResponsive piColumnCount rmMobile to 2',
    '    End_Procedure',
    'End_Class',
    '',
    'Object oZoom is a cZoomView',
    '    Set piColumnCount to 10',
    '    WebSetResponsive piColumnCount rmTablet to 6',
    'End_Object',
    ''
  ].join('\n');

  function buildFor(mode: number | undefined) {
    const index = new SymbolIndex();
    index.indexFile(LIB, LIBRARY);
    index.indexFile(CONSTANTS, CONSTANT_SOURCE);
    index.indexFile(MODES, MODE_SOURCE);
    index.indexFile(FILE, SOURCE);
    const files: Record<string, string> = {
      [LIB]: LIBRARY,
      [CONSTANTS]: CONSTANT_SOURCE,
      [MODES]: MODE_SOURCE
    };
    return buildPreviewModel(parseSource(SOURCE, { uri: FILE }), index, {
      readFile: (path) => files[path],
      ...(mode === undefined ? {} : { mode })
    });
  }

  it('leaves the base layout alone', () => {
    expect(find(buildFor(undefined), 'oZoom')?.props.piColumnCount).toBe(10);
  });

  it("lets the object's rule for a mode replace the class's rule for that mode", () => {
    expect(find(buildFor(22), 'oZoom')?.props.piColumnCount).toBe(6);
  });

  it("keeps the class's rule for a mode the object says nothing about", () => {
    // Not 2: the OnShow rule is not registered at construction.
    expect(find(buildFor(32), 'oZoom')?.props.piColumnCount).toBe(4);
  });
});

describe('declared defaults and protected properties', () => {
  const SOURCE = [
    'Class cPlacedControl is a cWebForm',
    '    Procedure Construct_Object',
    '        Forward Send Construct_Object',
    '        { WebProperty=Client }',
    '        Property Integer piRowIndex C_WebDefault',
    '        { WebProperty=Client }',
    '        Property String psPlaceholder',
    '        { WebProperty=Client }',
    '        Property Boolean pbFlag',
    '        { WebProperty=ClientProtected }',
    '        Property Boolean pbRender True',
    '        { WebProperty=Client }',
    '        Property Integer piComputed (1 + 2)',
    '    End_Procedure',
    'End_Class',
    '',
    'Object oView is a cWebView',
    '    Object oPanel is a cWebPanel',
    '        Object oPlaced is a cPlacedControl',
    '        End_Object',
    '        Object oHidden is a cPlacedControl',
    '            Set pbRender to False',
    '        End_Object',
    '    End_Object',
    'End_Object',
    ''
  ].join('\n');

  it('sends the declared default, so an unplaced grid child keeps piRowIndex -1 (auto)', () => {
    // df.WebBaseControl starts piRowIndex at 0, which stacks every unplaced child in cell 1/1.
    expect(classOf(build(SOURCE), 'oPlaced')?.props.piRowIndex).toBe('-1');
  });

  it("starts a property declared without a default at its type's zero", () => {
    const props = classOf(build(SOURCE), 'oPlaced')?.props;
    expect(props?.psPlaceholder).toBe('');
    expect(props?.pbFlag).toBe('0');
  });

  it('sends defaults as the strings the server sends, so the browser casts them by its own type', () => {
    // cWebBaseDEO declares `Integer pbRequired C_WebDefault`; df.WebBaseDEO registers it as tBool.
    // df.toBool("-1") is false, df.toBool(-1) is true -- a required asterisk on every form.
    const props = classOf(build(SOURCE), 'oPlaced')?.props;
    expect(typeof props?.piRowIndex).toBe('string');
    expect(props?.pbRender).toBe('1');
  });

  it('leaves out a default that is an expression', () => {
    expect(classOf(build(SOURCE), 'oPlaced')?.props).not.toHaveProperty('piComputed');
  });

  it('lets the Construct_Object of a class override an inherited declared default', () => {
    // cQuietForm sets pbShowLabel to False over cWebForm's declared True.
    expect(classOf(build(VIEW), 'oCustomerCity')?.props.pbShowLabel).toBe(false);
    expect(classOf(build(VIEW), 'oCustomerName')?.props.pbShowLabel).toBe('1');
  });

  it('carries a Set on a ClientProtected property, which pbRender, pbVisible and pbEnabled are', () => {
    const model = build(SOURCE);
    expect(classOf(model, 'oHidden')?.props.pbRender).toBe('1');
    expect(find(model, 'oHidden')?.props.pbRender).toBe(false);
  });
});

describe('problems in a class written elsewhere', () => {
  const WIDGET = 'C:\\ws\\AppSrc\\cTile.pkg';
  const WIDGET_SOURCE = [
    'Class cTile is a cWebPanel',
    '    Procedure Construct_Object',
    '        Forward Send Construct_Object',
    '        Object oHelper is a cWebHlper',
    '        End_Object',
    '    End_Procedure',
    'End_Class',
    ''
  ].join('\n');
  const SOURCE = [
    'Object oView is a cWebView',
    '    Object oFirst is a cTile',
    '    End_Object',
    '    Object oSecond is a cTile',
    '    End_Object',
    'End_Object',
    ''
  ].join('\n');

  function buildWithWidget() {
    const index = new SymbolIndex();
    index.indexFile(LIB, LIBRARY);
    index.indexFile(CONSTANTS, CONSTANT_SOURCE);
    index.indexFile(WIDGET, WIDGET_SOURCE);
    index.indexFile(FILE, SOURCE);
    const files: Record<string, string> = {
      [LIB]: LIBRARY,
      [CONSTANTS]: CONSTANT_SOURCE,
      [WIDGET]: WIDGET_SOURCE
    };
    return buildPreviewModel(parseSource(SOURCE, { uri: FILE }), index, {
      readFile: (path) => files[path]
    });
  }

  it('names the file the problem is in, and reports it once rather than once per instance', () => {
    const model = buildWithWidget();
    expect(model.problems).toHaveLength(1);
    expect(model.problems[0]?.file).toBe(WIDGET);
    expect(model.problems[0]?.range.start.line).toBe(3);
  });
});
