/**
 * Building the object definition the DataFlex web framework renders from.
 *
 * `df.BaseApp#initJSON` takes a JSON description of an object tree and instantiates the whole
 * thing: for each node it looks up a JavaScript constructor by name, creates it, applies published
 * property values, adds it to its parent and calls `create`. That is normally the server's reply to
 * `LoadWebApp`. It is also, exactly, something a parser can produce -- which is what makes a design
 * time preview possible at all, with no build, no server and no DataFlex process.
 *
 * The shape below mirrors what `initJSON` reads, so what this returns can be posted to the webview
 * and handed over unaltered. See `docs/PREVIEW.md`.
 *
 * The values follow what the server sends. `cWebObject_mixin.DoSerializeObject` gives each class
 * entry the default of every published property -- `Client` and `ClientProtected` alike -- and
 * each object the values it holds. The JavaScript classes initialise their properties too, but not
 * always to the same thing: `df.WebBaseControl` starts piRowIndex at 0 where `cWebBaseControl`
 * declares C_WebDefault (-1, auto-place), so leaving the class defaults out drew every unplaced
 * grid-layout child in the first cell. So a class entry here carries the declared default of each
 * published property of a plain type, overlaid with the `Set`s its `Construct_Object` makes
 * (`cWebButton` does `Set pbShowLabel to False`); an object carries the `Set`s written in it.
 * A default that is an expression rather than a literal or constant is left out, and the
 * JavaScript class's own value applies.
 */
import { DfNode, Range, SourceUnit, TokenKind, lex, walk } from '@vscode-dataflex/parser';
import { SymbolIndex, argumentTokensBeforeTo, constantValue, valueTokensAfterTo } from '@vscode-dataflex/workspace';
import { PreviewValue, ValueResolver, coerce } from './values';

/** A published property a control exposes to the browser. */
interface ClientProperty {
  name: string;
  /** DataFlex declared type, which decides what the value has to be forced to. */
  type?: string;
  /** True for a `Property` -- which has storage and so a default -- as opposed to a setter/getter. */
  declared?: boolean;
  /** The default as written in the `Property` declaration, raw source text. */
  defaultValue?: string;
}

/** A class entry, as `initJSON` reads it. */
export interface PreviewClass {
  hClassId: number;
  /** The JavaScript constructor, resolved off the global `df` namespace. */
  sType: string;
  props: Record<string, PreviewValue>;
  advProps: Record<string, PreviewValue>;
}

/** An object entry, as `initJSON` reads it. */
export interface PreviewObject {
  sName: string;
  hClassId: number;
  props: Record<string, PreviewValue>;
  advProps: Record<string, PreviewValue>;
  aObjs: PreviewObject[];
}

/** The definition itself: everything `initJSON` needs and nothing else. */
export interface PreviewDefinition {
  aClasses: PreviewClass[];
  obj: PreviewObject;
}

/** Something the model could not do, reported rather than silently dropped. */
export interface PreviewProblem {
  message: string;
  range: Range;
  /**
   * The file `range` is in, absent for the document being previewed -- the same convention as
   * `PreviewRange.file`. Set for a problem in a class's own subobjects, which are written in the
   * class's file, not the view's.
   */
  file?: string;
}

/**
 * Where an object was written.
 *
 * `file` is absent for the document being previewed and set for anything else, which is what a
 * class-declared subobject is: `Object oModuleIcon is a cWebImage` belongs to
 * `cDashboardTileWidget.wo`, not to the view that instantiates the widget. Absent rather than
 * always-present so the common case stays a range and the extension only has to open another
 * document when there is one to open.
 */
export interface PreviewRange {
  range: Range;
  file?: string;
}

export interface PreviewModel {
  definition: PreviewDefinition;
  /**
   * Name of the object to render, or `undefined` when the file has nothing renderable.
   *
   * A view is rendered on its own rather than through `displayApp`, so the webview needs to know
   * which child of the synthesised app to show.
   */
  view?: string;
  /**
   * Source range of each object, keyed by its dotted long name (`oCustomer.oMainPanel.oName`), so
   * clicking a control can reveal its source.
   *
   * The long name and not the bare name because that is the framework's own identity for an
   * object: `df.BaseApp#findObj` splits on `.` and walks the tree, and `getLongName()` produces the
   * same string. A bare name would also collide the moment two panels each have an `oName`.
   */
  ranges: Record<string, PreviewRange>;
  problems: PreviewProblem[];
}

/** The JavaScript class every definition is rooted at; `initJSON` treats it as the app itself. */
const APP_TYPE = 'df.WebApp';

/**
 * The wrapper a lone custom control is previewed inside.
 *
 * A `.pkg` declaring `Class cMyWidget is a cWebWidget` has nothing to render into: a control needs
 * a view and a panel above it before the framework will lay it out. These are looked up by
 * DataFlex name rather than hard-coded to `df.WebView` / `df.WebPanel` so that a workspace on a
 * different Web UI version gets whatever that version calls them.
 */
const HOST_VIEW_CLASS = 'cWebView';
const HOST_PANEL_CLASS = 'cWebPanel';
/** The wrapper objects' names. Not in anyone's source, so they cannot collide with one. */
const HOST_VIEW_NAME = 'oPreviewHostView';
const HOST_PANEL_NAME = 'oPreviewHostPanel';
const HOST_CONTROL_NAME = 'oPreviewControl';

/**
 * The widget container's three classes, again by DataFlex name rather than by JavaScript one.
 *
 * A `cWebWidgetContainer` does not hold its widgets. `RegisterChildWebObject` intercepts every
 * `cWebWidget` child, keeps it out of the client tree entirely and collects it into
 * `paDefaultWidgets`; `End_Construct_Object` then creates a `cWebWidgetContainerInternal` -- the
 * grid the widgets are actually laid out in, the wrapper itself being flow -- and
 * `LoadConfigurationEx` re-creates the widgets as dynamic children of that. So a definition built
 * from the source nesting draws widgets in the wrong parent, with no grid. See `docs/PREVIEW.md`.
 */
const WIDGET_CONTAINER_CLASS = 'cWebWidgetContainer';
const WIDGET_HOST_CLASS = 'cWebWidgetContainerInternal';
const WIDGET_CLASS = 'cWebWidget';
/**
 * The root of every drawable web control, by DataFlex name. An object descending from it with no
 * JavaScript class is a surprise worth reporting; anything else without one is non-visual.
 */
const WEB_UI_OBJECT_CLASS = 'cWebBaseUIObject';
/** The synthesised internal container's name. Not in anyone's source. */
const WIDGET_HOST_NAME = 'oPreviewWidgetHost';
/**
 * What `LoadConfigurationEx` copies from the wrapper onto the internal container, verbatim.
 *
 * It has to be copied here rather than left to the framework: `initJSON` applies a parent's
 * properties before its children exist, so `df.WebWidgetContainer#set_piColumnCount`'s forward to
 * `this._oWidgetContainer` runs against a null and is lost.
 */
const WIDGET_GRID_PROPS = ['piRowCount', 'piColumnCount', 'psDefaultRowHeight', 'psDefaultColumnWidth'];

export interface PreviewOptions {
  /**
   * How to read a file the index points at, for tests that have no disk.
   *
   * Class defaults and enum constants live in packages the index knows the path of but not the
   * text of, so building a model means reading them.
   */
  readFile?: (path: string) => string | undefined;
  /**
   * The responsive mode to build for, as an `rm*` constant value (`rmTablet` is 20).
   *
   * Absent, or negative, means no `WebSetResponsive` rule is applied and the definition is the
   * base layout -- which is also what the framework does before its mode controller reports in
   * (`peMode` starts at -1, and `enforceRule` does nothing while it is below zero).
   */
  mode?: number;
}

/**
 * Builds the definition for one source file.
 *
 * `unit` is the parsed file; `index` supplies the class graph, which is what turns
 * `is a cWebForm` into `df.WebForm` and decides which properties are client-side.
 */
export function buildPreviewModel(
  unit: SourceUnit,
  index: SymbolIndex,
  options: PreviewOptions = {}
): PreviewModel {
  return new Builder(unit, index, options).build();
}

/**
 * Whether a node under `parents` runs while an object is being constructed: directly in a class
 * body, or in its `Construct_Object`. Anything in another procedure or function runs later, if
 * at all. Blocks in between (`If`, `Case`) are not methods and do not change the answer.
 */
function runsAtConstruction(parents: readonly DfNode[]): boolean {
  const method = [...parents]
    .reverse()
    .find((p) => p.kind === 'procedure' || p.kind === 'function' || p.kind === 'class');
  if (method === undefined || method.kind === 'class') {
    return true;
  }
  return method.kind === 'procedure' && method.name?.toLowerCase() === 'construct_object';
}

/** Declared types whose default the preview sends: the ones `coerce` knows how to force. */
const PLAIN_TYPES = new Set([
  'string',
  'char',
  'integer',
  'uinteger',
  'number',
  'bigint',
  'ubigint',
  'short',
  'boolean'
]);

/**
 * A value in the form the server puts on the wire: every published property goes out as a string
 * (`ConvertToTransport`, `jsonTypeString`) and the JavaScript side casts it by the type *it*
 * registered. That matters where the two sides disagree. `cWebBaseDEO` declares
 * `Integer pbRequired C_WebDefault` and `df.WebBaseDEO` registers it as `tBool`: `df.toBool("-1")`
 * is false, `df.toBool(-1)` is true, and sending the number drew a required asterisk on every
 * form in the view.
 */
function toTransport(value: PreviewValue): string {
  if (typeof value === 'boolean') {
    return value ? '1' : '0';
  }
  return String(value);
}

/** A path or `file:` uri reduced to something two spellings of the same file agree on. */
function normalizePath(pathOrUri: string): string {
  const withoutScheme = pathOrUri.replace(/^file:\/{2,3}/i, '');
  return decodeURIComponent(withoutScheme).replace(/\\/g, '/').toLowerCase();
}

class Builder {
  private readonly resolver: ValueResolver;
  private readonly classIds = new Map<string, number>();
  /** `membersOf` is cached in the index, but filtering it per object is not. */
  private readonly clientCache = new Map<string, Map<string, ClientProperty>>();
  private readonly classes: PreviewClass[] = [];
  private readonly ranges: Record<string, PreviewRange> = {};
  private readonly problems: PreviewProblem[] = [];
  /** Keys of the problems already in `problems`; see `report`. */
  private readonly reported = new Set<string>();
  /**
   * Classes whose body is being expanded right now, so a cycle terminates.
   *
   * `Class cPanel is a cWebPanel` whose body declares `Object oInner is a cPanel` is legal source
   * that never runs -- DataFlex would recurse in `Construct_Object` too -- but it must not hang the
   * language server on the way to saying so.
   */
  private readonly expanding = new Set<string>();
  /** Per class, lower-cased: what `constructionStatements` and `classDefaults` found. */
  private readonly constructionCache = new Map<string, { node: DfNode; unit: SourceUnit }[]>();
  private readonly defaultsCache = new Map<string, Record<string, PreviewValue>>();
  /** Declared default source text -> its value; the same few texts recur across every class. */
  private readonly defaultValues = new Map<string, PreviewValue | undefined>();
  private nextClassId = 1;

  constructor(
    private readonly unit: SourceUnit,
    private readonly index: SymbolIndex,
    private readonly options: PreviewOptions
  ) {
    this.resolver = new ValueResolver(index, options.readFile);
  }

  build(): PreviewModel {
    const app: PreviewObject = {
      sName: '',
      hClassId: this.classIdFor(APP_TYPE, APP_TYPE),
      props: {},
      advProps: {},
      aObjs: []
    };

    const view = this.rootObject() ?? this.controlHost();
    if (view !== undefined) {
      app.aObjs.push(view);
    }

    return {
      definition: { aClasses: this.classes, obj: app },
      view: view?.sName,
      ranges: this.ranges,
      problems: this.problems
    };
  }

  /** The outermost `Object ... is a <class>` in the file, which for a `.wo` is the view. */
  private rootObject(): PreviewObject | undefined {
    const top = (this.unit.root.children ?? []).find((node) => node.kind === 'object');
    return top === undefined ? undefined : this.objectFrom(top, this.unit, undefined);
  }

  /**
   * A scratch view wrapping the control class this file declares.
   *
   * Only used when the file declares no object, which is what a custom control package looks like.
   * The wrapper is not in anyone's source, so it gets a name that cannot collide with one.
   */
  private controlHost(): PreviewObject | undefined {
    const declared = (this.unit.root.children ?? []).find(
      (node) => node.kind === 'class' && node.name !== undefined
    );
    if (declared?.name === undefined) {
      return undefined;
    }

    const type = this.jsClassOf(declared.name);
    if (type === undefined) {
      this.report(
        `${declared.name} is not a web control: no DesignerJSClass tag and no psJSClass, in it or anything it inherits from.`,
        declared.nameRange ?? declared.headerRange,
        undefined
      );
      return undefined;
    }

    const viewType = this.jsClassOf(HOST_VIEW_CLASS);
    const panelType = this.jsClassOf(HOST_PANEL_CLASS);
    if (viewType === undefined || panelType === undefined) {
      this.report(
        `Cannot preview a control on its own: ${HOST_VIEW_CLASS} and ${HOST_PANEL_CLASS} are not in this workspace's index, so there is nothing to host it in.`,
        declared.nameRange ?? declared.headerRange,
        undefined
      );
      return undefined;
    }

    const path = [HOST_VIEW_NAME, HOST_PANEL_NAME, HOST_CONTROL_NAME].join('.');
    // No object body, but the class's own responsive rules still apply for the mode asked for.
    const props: Record<string, PreviewValue> = {};
    this.applyResponsive(
      props,
      declared.name,
      undefined,
      this.unit,
      this.clientProperties(declared.name)
    );
    const instance: PreviewObject = {
      sName: HOST_CONTROL_NAME,
      hClassId: this.classIdFor(declared.name, type, this.classDefaults(declared.name)),
      props,
      advProps: {},
      // The class's own subobjects, the same as for an instance written in a view -- otherwise a
      // widget previewed on its own is the one place it draws as the empty box it never is.
      aObjs: this.childrenOf(undefined, declared.name, this.unit, undefined, path).map(
        (child) => child.object
      )
    };
    this.ranges[path] = {
      range: declared.range
    };

    return {
      sName: HOST_VIEW_NAME,
      hClassId: this.classIdFor(HOST_VIEW_CLASS, viewType),
      props: { psCaption: declared.name },
      advProps: {},
      aObjs: [
        {
          sName: HOST_PANEL_NAME,
          hClassId: this.classIdFor(HOST_PANEL_CLASS, panelType),
          props: {},
          advProps: {},
          aObjs: [instance]
        }
      ]
    };
  }

  /**
   * One `Object ... End_Object` and everything under it.
   *
   * `unit` is the file the object is written in and `file` its path, absent for the document being
   * previewed. The two travel with the node because an object is no longer necessarily from the
   * previewed file: a class's own subobjects are expanded into every instance of it, the way
   * `Construct_Object` creates them at runtime, and those are written wherever the class is.
   *
   * `parentPath` is the dotted long name of the enclosing object, empty at the top, which is how
   * `ranges` gets keyed the way the framework names things.
   */
  private objectFrom(
    node: DfNode,
    unit: SourceUnit,
    file: string | undefined,
    parentPath = ''
  ): PreviewObject | undefined {
    if (node.name === undefined || node.superClass === undefined) {
      return undefined;
    }
    const path = parentPath === '' ? node.name : `${parentPath}.${node.name}`;

    const type = this.jsClassOf(node.superClass);
    if (type === undefined) {
      // Most objects without a JavaScript class are ones the running application does not draw
      // either -- data dictionaries, server-side helpers -- and are skipped without a word. Only
      // two cases are worth saying something about: a web control that cannot be drawn, and a
      // class the index has never heard of, which is a typo or a missing `Use`.
      const range = node.nameRange ?? node.headerRange;
      if (this.index.resolveChain(node.superClass).length === 0) {
        this.report(
          `${node.name} is a ${node.superClass}, which is not declared anywhere the workspace ` +
            'index can see -- a typo, or a missing Use -- so it cannot be drawn.',
          range,
          file
        );
      } else if (this.descendsFrom(node.superClass, WEB_UI_OBJECT_CLASS)) {
        this.report(
          `${node.name} is a ${node.superClass}, a web control with no JavaScript class -- no ` +
            'DesignerJSClass tag and no psJSClass in it or anything it inherits from -- so it ' +
            'cannot be drawn.',
          range,
          file
        );
      }
      return undefined;
    }

    const object: PreviewObject = {
      sName: node.name,
      hClassId: this.classIdFor(node.superClass, type, this.classDefaults(node.superClass)),
      props: this.instanceProps(node, node.superClass, unit, file),
      advProps: {},
      aObjs: []
    };
    this.ranges[path] = file === undefined ? { range: node.range } : { range: node.range, file };

    const children = this.childrenOf(node, node.superClass, unit, file, path);
    if (this.descendsFrom(node.superClass, WIDGET_CONTAINER_CLASS)) {
      object.aObjs = this.hostWidgets(children, node, node.superClass, object, path, file);
    } else {
      object.aObjs = children.map((child) => child.object);
    }

    return object;
  }

  /**
   * The children of an object: what its class declares first, then what the object itself does.
   *
   * That order is `Construct_Object`'s. A class's subobjects are created while the class is
   * constructing, before the object body's own `Object ... End_Object`s are reached, and the
   * framework lays a container's children out in the order they were added.
   *
   * Each child carries which class expanded it (`from`), which is what lets a widget container tell
   * its widgets apart from the rest without looking at the tree twice.
   */
  private childrenOf(
    node: DfNode | undefined,
    className: string,
    unit: SourceUnit,
    file: string | undefined,
    path: string
  ): { object: PreviewObject; superClass: string }[] {
    const built: { object: PreviewObject; superClass: string }[] = [];
    const taken = new Set<string>();

    const add = (
      child: DfNode,
      childUnit: SourceUnit,
      childFile: string | undefined
    ): void => {
      if (child.name === undefined || child.superClass === undefined) {
        return;
      }
      // DataFlex would refuse the duplicate, and `initJSON` would silently overwrite
      // `oParent[sName]` with the second one, losing the first and everything under it.
      if (taken.has(child.name.toLowerCase())) {
        return;
      }
      const object = this.objectFrom(child, childUnit, childFile, path);
      if (object !== undefined) {
        taken.add(child.name.toLowerCase());
        built.push({ object, superClass: child.superClass });
      }
    };

    // The cycle guard is held for the whole expansion, not just for finding the objects: what
    // recurses is building them, and by the time the first one is built the class would otherwise
    // be off the stack again and free to expand itself once more.
    const key = className.toLowerCase();
    if (!this.expanding.has(key)) {
      this.expanding.add(key);
      try {
        for (const declared of this.classBodyObjects(className)) {
          add(declared.node, declared.unit, declared.file);
        }
      } finally {
        this.expanding.delete(key);
      }
    }

    for (const child of node?.children ?? []) {
      if (child.kind === 'object') {
        add(child, unit, file);
      }
    }

    return built;
  }

  /**
   * The objects a class and its ancestors declare, base-first.
   *
   * `Composite cDashboardTileWidget is a cWebWidget` writes them straight in the body;
   * `Class ... / Procedure Construct_Object / Object ...` nests them under the procedure. Both are
   * the same thing to the runtime and both are found here, because the test is not "a direct child
   * of the class node" but "the nearest enclosing class or object is this class" -- an object
   * inside another object belongs to that one and is reached by the recursion instead.
   *
   * Base-first because that is the order the constructors run in: `cDashboardProjectTileWidget`'s
   * own subobjects come after the ones it inherits from `cDashboardTileWidget`.
   */
  private classBodyObjects(
    className: string
  ): { node: DfNode; unit: SourceUnit; file: string | undefined }[] {
    const found: { node: DfNode; unit: SourceUnit; file: string | undefined }[] = [];
    for (const record of [...this.index.resolveChain(className)].reverse()) {
      const unit = this.unitForClass(record);
      if (unit === undefined) {
        continue;
      }
      const file = this.isCurrentFile(record.file) ? undefined : record.file;
      walk(unit.root, (node, parents) => {
        if (node.kind !== 'object') {
          return undefined;
        }
        if (!this.declaredDirectlyIn(record.name, parents) || !runsAtConstruction(parents)) {
          return undefined;
        }
        found.push({ node, unit, file });
        // Its own children are this object's, not the class's.
        return false;
      });
    }
    return found;
  }

  /**
   * The statements a class and its ancestors run while an instance is being constructed,
   * base-first, with the file each one is written in.
   *
   * That is the class body itself and its `Construct_Object`, and nothing else. A class's other
   * methods run later, if at all, and usually against data: `cWebForm`'s `AfterAttachDDO` sets
   * `psInputMode` to "decimal" and then to "numeric" on two branches of a data-type test, and
   * reading both as defaults gave every form in every view the numeric keyboard hint.
   *
   * `End_Construct_Object` is left out on purpose. It runs after the object's own body, so a value
   * set there would beat the instance's `Set` -- which a class default sent in `aClasses` cannot
   * express -- and what it does set is almost always computed from the instance.
   */
  private constructionStatements(className: string): { node: DfNode; unit: SourceUnit }[] {
    const key = className.toLowerCase();
    const cached = this.constructionCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const found: { node: DfNode; unit: SourceUnit }[] = [];
    for (const record of [...this.index.resolveChain(className)].reverse()) {
      const unit = this.unitForClass(record);
      if (unit === undefined) {
        continue;
      }
      walk(unit.root, (node, parents) => {
        // By verb rather than kind: `Set` parses as a statement, `WebSetResponsive` -- a command
        // the parser has no grammar for -- as `unknown`, and both carry `verb` and `target`.
        if (node.verb === undefined || node.target === undefined) {
          return;
        }
        // Only this class's own body -- a file may declare several -- and only the body itself.
        // A `Set` inside one of the class's own subobjects is that object's: reading
        // `Set piHeight to 200` from a widget's `Object oModuleIcon is a cWebImage` as a default of
        // the widget gave every instance of the class the icon's height.
        if (!this.declaredDirectlyIn(record.name, parents) || !runsAtConstruction(parents)) {
          return;
        }
        found.push({ node, unit });
      });
    }
    this.constructionCache.set(key, found);
    return found;
  }

  /**
   * Whether a node sitting under `parents` belongs to the body of `className` itself.
   *
   * The nearest enclosing class *or object* has to be the class: an object in between means the
   * node belongs to that object, which is what keeps `Set piHeight to 200` written inside a class's
   * `Object oModuleIcon is a cWebImage` from being read as a default of the class.
   */
  private declaredDirectlyIn(className: string, parents: readonly DfNode[]): boolean {
    const owner = [...parents].reverse().find((p) => p.kind === 'class' || p.kind === 'object');
    return owner?.kind === 'class' && owner.name?.toLowerCase() === className.toLowerCase();
  }

  /**
   * Puts a widget container's widgets where the runtime puts them.
   *
   * `RegisterChildWebObject` keeps every `cWebWidget` out of the wrapper's client tree, and
   * `LoadConfigurationEx` re-creates them under the internal container after copying the grid
   * across. Anything that is not a widget -- the context menu the container makes for itself, say
   * -- is forwarded to the normal registration and stays on the wrapper.
   */
  private hostWidgets(
    children: { object: PreviewObject; superClass: string }[],
    node: DfNode,
    className: string,
    wrapper: PreviewObject,
    path: string,
    file: string | undefined
  ): PreviewObject[] {
    const hostType = this.jsClassOf(WIDGET_HOST_CLASS);
    if (hostType === undefined) {
      this.report(
        `${node.name} is a ${node.superClass}, but ${WIDGET_HOST_CLASS} is not in this ` +
          `workspace's index, so its widgets are drawn directly in it rather than in the grid the ` +
          `running application would lay them out in.`,
        node.nameRange ?? node.headerRange,
        file
      );
      return children.map((child) => child.object);
    }

    const host: PreviewObject = {
      sName: WIDGET_HOST_NAME,
      hClassId: this.classIdFor(
        WIDGET_HOST_CLASS,
        hostType,
        this.classDefaults(WIDGET_HOST_CLASS)
      ),
      props: {},
      advProps: {},
      aObjs: []
    };
    // The grid is the container's, so a click on an empty cell reveals the container.
    this.ranges[`${path}.${WIDGET_HOST_NAME}`] = this.ranges[path] ?? { range: node.range };

    // What the wrapper is actually running with: its class defaults, overlaid with what the object
    // sets, responsive rules already applied. `LoadConfigurationEx` reads the same four off it.
    const effective = { ...this.classDefaults(className), ...wrapper.props };
    for (const name of WIDGET_GRID_PROPS) {
      const value = effective[name];
      if (value !== undefined) {
        host.props[name] = value;
      }
    }

    const hostPath = `${path}.${WIDGET_HOST_NAME}`;
    const rest: PreviewObject[] = [];
    for (const child of children) {
      if (this.descendsFrom(child.superClass, WIDGET_CLASS)) {
        host.aObjs.push(child.object);
        this.rekey(`${path}.${child.object.sName}`, `${hostPath}.${child.object.sName}`);
      } else {
        rest.push(child.object);
      }
    }

    return [host, ...rest];
  }

  /**
   * Moves an object's `ranges` entries, and its subtree's, from one dotted long name to another.
   *
   * The keys are what `findObj` walks, so a widget that moved into the internal container has to be
   * keyed by where it ended up -- otherwise every click inside one reveals nothing.
   */
  private rekey(from: string, to: string): void {
    for (const key of Object.keys(this.ranges)) {
      if (key === from || key.startsWith(`${from}.`)) {
        this.ranges[to + key.slice(from.length)] = this.ranges[key]!;
        delete this.ranges[key];
      }
    }
  }

  /**
   * Records a problem once.
   *
   * A class's subobjects are expanded into every instance of the class, so a problem with one of
   * them would otherwise be listed once per instance -- the same line of the same package, twice.
   */
  private report(message: string, range: Range, file: string | undefined): void {
    const key = JSON.stringify([
      message,
      file === undefined ? '' : normalizePath(file),
      range.start.line,
      range.start.character
    ]);
    if (this.reported.has(key)) {
      return;
    }
    this.reported.add(key);
    this.problems.push(file === undefined ? { message, range } : { message, range, file });
  }

  /** Whether a class is, or inherits from, another -- `IsClassOfClass`, off the index. */
  private descendsFrom(className: string, ancestor: string): boolean {
    const wanted = ancestor.toLowerCase();
    return this.index
      .resolveChain(className)
      .some((record) => record.name.toLowerCase() === wanted);
  }

  /**
   * `Set <property> to <value>` written directly in the object body.
   *
   * Only client-side published properties are forwarded. That filter is not tidiness: it is what
   * keeps `Set Main_File to Customer.File_Number` and `Set psJSClass to "df.WebForm"` -- neither of
   * which means anything in the browser -- from being pushed onto a JavaScript control, where
   * `initJSON` would happily create a property nothing reads.
   */
  /**
   * Applies the `WebSetResponsive` rules that a given mode would activate.
   *
   * Responsive values never travel in `initJSON`. `cWebObject_mixin.PassPropertyRules` sends each
   * one to the client separately as a `propRule` client action, and the client applies them for
   * whichever mode it detects -- so a statically built definition is the desktop base layout and
   * nothing else. Rebuilding that here is what lets a tablet or phone layout be inspected without
   * a server.
   *
   * The selection rule is the framework's own, from `df.WebObject#enforceRule`: rules are held
   * sorted by mode descending, and the first whose mode is **less than or equal to** the active
   * one wins. So it is a threshold, not an exact match -- a rule written for `rmTablet` (20) is
   * still in force at `rmTabletPortrait` (22) unless a more specific rule outranks it. Reproduced
   * rather than tidied: a landscape rule leaking into portrait when no portrait rule exists is
   * what the running application does.
   */
  private applyResponsive(
    props: Record<string, PreviewValue>,
    className: string,
    node: DfNode | undefined,
    unit: SourceUnit,
    client: Map<string, ClientProperty>,
    file?: string
  ): void {
    const mode = this.options.mode;
    if (mode === undefined || mode < 0) {
      return;
    }

    // The class's rules first, then the object's own. `propRule` keeps one rule per property and
    // mode and replaces its value when the same pair comes again, so an object's rule for a mode
    // overrides its class's rule for that mode while the class's rules for other modes stand --
    // `cWebDRReportViewer` sets `piZoom` per mode in its `Construct_Object`, and a view that
    // writes a tablet zoom of its own keeps the class's phone zoom.
    const rules = new Map<string, Map<number, PreviewValue>>();
    const collect = (child: DfNode, childUnit: SourceUnit, owner: DfNode | undefined): void => {
      if (child.verb !== 'websetresponsive' || child.target === undefined) {
        return;
      }
      if (child.ofObject !== undefined) {
        return;
      }
      const declared = client.get(child.target.toLowerCase());
      if (declared === undefined) {
        return;
      }

      // `WebSetResponsive <property> <mode> to <value>`: the mode is the last argument before `to`.
      const args = argumentTokensBeforeTo(childUnit, child);
      const modeToken = args[args.length - 1];
      const ruleMode =
        modeToken === undefined ? undefined : constantValue(this.index, modeToken.text);
      const value = this.resolver.resolve(valueTokensAfterTo(childUnit, child));

      if (typeof ruleMode !== 'number' || value === undefined) {
        // Reported for the object's own rules only. A class's rule is shared by every instance
        // and is about a line in a package nobody is editing.
        if (owner !== undefined) {
          this.report(
            `${owner.name}: could not work out the responsive rule for ${child.target}, so the ` +
              'base value is used.',
            child.headerRange,
            file
          );
        }
        return;
      }
      const byMode = rules.get(declared.name) ?? new Map<number, PreviewValue>();
      byMode.set(ruleMode, coerce(value, declared.type));
      rules.set(declared.name, byMode);
    };

    for (const statement of this.constructionStatements(className)) {
      collect(statement.node, statement.unit, undefined);
    }
    for (const child of node?.children ?? []) {
      collect(child, unit, node);
    }

    // `df.WebObject#enforceRule`: the highest rule mode at or below the active one wins.
    for (const [name, byMode] of rules) {
      let best: number | undefined;
      for (const ruleMode of byMode.keys()) {
        if (ruleMode <= mode && (best === undefined || ruleMode > best)) {
          best = ruleMode;
        }
      }
      if (best !== undefined) {
        props[name] = byMode.get(best)!;
      }
    }
  }

  private instanceProps(
    node: DfNode,
    className: string,
    unit: SourceUnit,
    file: string | undefined
  ): Record<string, PreviewValue> {
    const client = this.clientProperties(className);
    const props: Record<string, PreviewValue> = {};

    for (const child of node.children ?? []) {
      if (child.kind !== 'statement' || child.verb !== 'set' || child.target === undefined) {
        continue;
      }
      // `Set psLabel of oInner to "x"` belongs to oInner, which reaches this on its own turn.
      if (child.ofObject !== undefined) {
        continue;
      }
      const declared = client.get(child.target.toLowerCase());
      if (declared === undefined) {
        continue;
      }
      const value = this.resolver.resolve(valueTokensAfterTo(unit, child));
      if (value === undefined) {
        this.report(
          `${node.name}: could not work out what ${child.target} is set to, so the class default is used.`,
          child.headerRange,
          file
        );
        continue;
      }
      props[declared.name] = coerce(value, declared.type);
    }

    this.applyResponsive(props, className, node, unit, client, file);
    return props;
  }

  /**
   * Defaults a class sets on itself, gathered up its inheritance chain.
   *
   * `cWebButton` does `Set pbShowLabel to False` in `Construct_Object`, and a button drawn without
   * that has a stray empty label beside it. Walking nearest-last means a subclass overwrites what
   * its parent set, which is the order the constructors actually run in.
   */
  private classDefaults(className: string): Record<string, PreviewValue> {
    const key = className.toLowerCase();
    const cached = this.defaultsCache.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const client = this.clientProperties(className);
    const props: Record<string, PreviewValue> = {};

    // First the declared default of every published property, the way the server's class entry
    // carries them. Without these the JavaScript class's own initial values stand in, and they do
    // not always agree: `df.WebBaseControl` starts piRowIndex at 0 where `cWebBaseControl` declares
    // C_WebDefault (-1, auto-place), so every grid-layout child without an explicit row landed in
    // the first cell on top of the others.
    for (const property of client.values()) {
      const value = this.declaredDefault(property);
      if (value !== undefined) {
        props[property.name] = value;
      }
    }

    for (const { node, unit } of this.constructionStatements(className)) {
      if (node.verb !== 'set' || node.target === undefined || node.ofObject !== undefined) {
        continue;
      }
      const declared = client.get(node.target.toLowerCase());
      if (declared === undefined) {
        continue;
      }
      const value = this.resolver.resolve(valueTokensAfterTo(unit, node));
      if (value !== undefined) {
        props[declared.name] = coerce(value, declared.type);
      }
    }

    this.defaultsCache.set(key, props);
    return props;
  }

  /**
   * What a `Property` declaration starts the property at, or `undefined` when that cannot be
   * worked out or is not a plain value.
   *
   * A declaration without a default starts at the type's zero -- "", 0 or False -- and the server
   * sends exactly that, so the preview does too. Types `coerce` does not handle (Handle, Date,
   * Real, arrays and structs, the last of which travel in advProps anyway) are left to the
   * JavaScript class.
   */
  private declaredDefault(property: ClientProperty): PreviewValue | undefined {
    if (property.declared !== true) {
      return undefined;
    }
    const type = property.type?.toLowerCase();
    if (type === undefined || !PLAIN_TYPES.has(type)) {
      return undefined;
    }
    if (property.defaultValue === undefined || property.defaultValue.trim() === '') {
      return toTransport(
        coerce(type === 'string' || type === 'char' ? '' : type === 'boolean' ? false : 0, type)
      );
    }
    const key = property.defaultValue;
    let value = this.defaultValues.get(key);
    if (!this.defaultValues.has(key)) {
      const tokens = lex(key).tokens.filter(
        (token) =>
          token.kind !== TokenKind.EndOfLine &&
          token.kind !== TokenKind.EndOfFile &&
          token.kind !== TokenKind.Comment
      );
      value = this.resolver.resolve(tokens);
      this.defaultValues.set(key, value);
    }
    return value === undefined ? undefined : toTransport(coerce(value, type));
  }

  /**
   * The parsed file a class is declared in.
   *
   * The class may be declared in the file being previewed. Reading that one back off disk would use
   * the last saved version, so a default changed in the editor would not show up until save -- and
   * the parsed buffer is right here.
   */
  private unitForClass(record: { file: string }): SourceUnit | undefined {
    return this.isCurrentFile(record.file) ? this.unit : this.resolver.unitOf(record.file);
  }

  /**
   * Whether an indexed file is the one being previewed.
   *
   * The index stores absolute paths and the parsed unit carries whatever the caller passed, which
   * from the language server is a `file:///c%3A/...` document uri. Comparing the decoded tails is
   * what makes the two meet; a false negative here costs a re-parse, never a wrong answer.
   */
  private isCurrentFile(file: string): boolean {
    const current = this.unit.uri;
    if (current === undefined) {
      return false;
    }
    return normalizePath(current) === normalizePath(file);
  }

  /**
   * Client-side published properties of a class, by lower-cased name.
   *
   * The declared type comes along because the value has to be forced to it before it is sent; see
   * `coerce`.
   */
  private clientProperties(className: string): Map<string, ClientProperty> {
    const cached = this.clientCache.get(className.toLowerCase());
    if (cached !== undefined) {
      return cached;
    }

    // `ClientProtected` is serialized exactly like `Client` (`DoSerializeObject` tests for either),
    // and it is what Web UI declares pbVisible, pbEnabled, pbRender and pbEditable as. Leaving it
    // out dropped every `Set pbRender to False` in a view, and the hidden control was drawn.
    const properties = new Map<string, ClientProperty>();
    for (const member of this.index.membersOf(className)) {
      const mode = member.webProperty?.toLowerCase();
      if (mode === 'client' || mode === 'clientprotected') {
        properties.set(member.name.toLowerCase(), {
          name: member.name,
          type: member.type,
          ...(member.kind === 'property' ? { declared: true } : {}),
          ...(member.defaultValue === undefined ? {} : { defaultValue: member.defaultValue })
        });
      }
    }
    this.clientCache.set(className.toLowerCase(), properties);
    return properties;
  }

  /**
   * The JavaScript class for a DataFlex class, or that of the nearest ancestor declaring one.
   *
   * Inheriting the answer is not a fallback but the normal case: an application's
   * `Class cCustomerForm is a cWebForm` names no JavaScript class of its own and is drawn by
   * `df.WebForm`, exactly as the runtime does it.
   */
  private jsClassOf(className: string): string | undefined {
    for (const record of this.index.resolveChain(className)) {
      if (record.jsClass !== undefined) {
        return record.jsClass;
      }
    }
    return undefined;
  }

  /**
   * The id for a DataFlex class, adding it to the table on first sight.
   *
   * Keyed on the DataFlex class, not the JavaScript one. Two classes routinely share a JavaScript
   * class -- an application's `cCustomerForm is a cWebForm` is drawn by `df.WebForm` just as
   * `cWebForm` is -- while setting entirely different defaults on themselves, and keying on the
   * JavaScript name would silently give the second one the first one's defaults. `initJSON` is
   * happy with two entries naming the same `sType`.
   */
  private classIdFor(
    dataflexClass: string,
    type: string,
    props: Record<string, PreviewValue> = {}
  ): number {
    const key = dataflexClass.toLowerCase();
    const existing = this.classIds.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const id = this.nextClassId++;
    this.classIds.set(key, id);
    this.classes.push({ hClassId: id, sType: type, props, advProps: {} });
    return id;
  }
}
