import { dirname, relative, sep } from 'node:path';
import { DfNode, Range, SourceUnit, walk } from '@vscode-dataflex/parser';

/**
 * Class references that only compile by luck of include order.
 *
 * The DataFlex compiler reads a program top to bottom, once. A view that says
 * `Object oKind is a cMyWebCombo` compiles as long as *something* loaded the package
 * declaring that class before the view was reached -- usually the program's `.src`, a dozen
 * `Use` lines earlier. Nothing in the view says so, and moving those lines, or using the view
 * from a second program, breaks the build in a file nobody touched.
 *
 * The Studio's Problem Resolution panel reports exactly this ("External reference to superclass
 * ... Verify that the correct Use declaration is present"), but only inside the Studio. These are
 * the same checks, answerable from the include graph the index already records:
 *
 *  - `missing-use`: the class is declared on the search path, but not in this file or anything
 *    it uses, directly or indirectly, before the line that names it.
 *  - `unresolved-use`: a `Use` names a file that is not on the search path.
 *
 * A class declared *nowhere* is not reported. The runtime defines classes no source declares --
 * `cObject`, `Array`, `cFtpTransfer`, the `DfBase*` controls -- and no file lists them all, so
 * "not found" cannot be told apart from "built in". The compiler rejects a class that truly does
 * not exist, so nothing is lost.
 *
 * The preprocessor is not evaluated, and both choices that follows from err towards silence:
 *
 *  - For visibility, both sides of an `#IFDEF` count as loaded. A class used under one branch and
 *    loaded under the other is not reported.
 *  - A `Use` inside any `#IF` block is not reported as missing. `#IFDEF Is$WebApp ... #ELSE
 *    Use Epend.sl` names a Windows lookup a web-only workspace never had, and never compiles.
 */

/** The slice of the workspace index these checks read. */
export interface ClassReferenceIndex {
  lookup(name: string): readonly { kind: string; file: string; nameRange: Range }[];
  usesIn(file: string): readonly { name: string; range: Range }[];
}

/** The slice of the include resolver these checks read. */
export interface UseResolver {
  resolve(name: string, fromDirectory?: string): string | undefined;
  readonly searchPath: readonly string[];
}

export interface ClassReferenceFinding {
  rule: 'missing-use' | 'unresolved-use';
  range: Range;
  message: string;
}

/**
 * `Use` names the compiler supplies itself, with no file behind them.
 *
 * `Use UI` appears in 26 files of the 26.0 runtime and its packages and names no file anywhere in
 * the installation.
 */
const BUILT_IN_USES: ReadonlySet<string> = new Set(['ui']);

/** Lines inside an `#IF`/`#IFDEF`/... block, any branch, as `[first, last]` pairs. */
function conditionalLines(unit: SourceUnit): [number, number][] {
  const directives: { line: number; name: string }[] = [];
  walk(unit.root, (node: DfNode) => {
    if (node.kind === 'directive' && node.verb === 'conditional' && node.name !== undefined) {
      directives.push({ line: node.range.start.line, name: node.name.toLowerCase() });
    }
  });
  directives.sort((a, b) => a.line - b.line);
  const blocks: [number, number][] = [];
  const open: number[] = [];
  for (const directive of directives) {
    if (directive.name.startsWith('#if')) {
      open.push(directive.line);
    } else if (directive.name === '#endif') {
      const start = open.pop();
      if (start !== undefined && open.length === 0) {
        blocks.push([start, directive.line]);
      }
    }
  }
  // An unclosed `#IF` runs to the end of the file.
  if (open.length > 0) {
    blocks.push([open[0]!, Number.MAX_SAFE_INTEGER]);
  }
  return blocks;
}

/**
 * Answers "which files has this file loaded by the time it reaches line N?".
 *
 * Built once per analysis and shared by every file: the resolved `Use` targets of each file are
 * cached, so the runtime library's include graph is resolved once rather than once per view.
 */
export class IncludeGraph {
  private readonly targets = new Map<string, { file: string; line: number }[]>();

  constructor(
    private readonly index: ClassReferenceIndex,
    private readonly resolver: UseResolver
  ) {}

  /** The resolved files a file uses directly, with the line of each `Use`. */
  directUses(file: string): { file: string; line: number }[] {
    const key = file.toLowerCase();
    const cached = this.targets.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const resolved: { file: string; line: number }[] = [];
    for (const use of this.index.usesIn(file)) {
      const target = this.resolver.resolve(use.name, dirname(file));
      if (target !== undefined) {
        resolved.push({ file: target, line: use.range.start.line });
      }
    }
    this.targets.set(key, resolved);
    return resolved;
  }

  /**
   * Every file `file` loads, each mapped to the line of the `Use` in `file` that first brings it
   * in. A class declared in one of them is visible from just after that line.
   */
  reachable(file: string): Map<string, number> {
    const reached = new Map<string, number>();
    const own = file.toLowerCase();
    const direct = [...this.directUses(file)].sort((a, b) => a.line - b.line);
    for (const start of direct) {
      const stack = [start.file];
      while (stack.length > 0) {
        const next = stack.pop()!;
        const key = next.toLowerCase();
        if (key === own || reached.has(key)) {
          continue;
        }
        reached.set(key, start.line);
        for (const target of this.directUses(next)) {
          stack.push(target.file);
        }
      }
    }
    return reached;
  }
}

/** How a `Use` line naming `file` would be written, preferring the bare file name. */
export function useNameFor(file: string, resolver: UseResolver): string {
  const base = file.slice(file.lastIndexOf(sep) + 1);
  if (resolver.resolve(base)?.toLowerCase() === file.toLowerCase()) {
    return base;
  }
  for (const directory of resolver.searchPath) {
    const path = relative(directory, file);
    if (!path.startsWith('..') && resolver.resolve(path)?.toLowerCase() === file.toLowerCase()) {
      return path;
    }
  }
  return base;
}

/** Every place a file names a class it depends on: `is a` superclasses and imported mixins. */
function classReferences(unit: SourceUnit): { name: string; range: Range; what: string }[] {
  const found: { name: string; range: Range; what: string }[] = [];
  walk(unit.root, (node: DfNode) => {
    if ((node.kind === 'class' || node.kind === 'object') && node.superClass !== undefined) {
      found.push({
        name: node.superClass,
        range: node.superClassRange ?? node.headerRange,
        what: 'superclass'
      });
    } else if (
      node.kind === 'statement' &&
      node.verb === 'import_class_protocol' &&
      node.target !== undefined
    ) {
      found.push({ name: node.target, range: node.targetRange ?? node.headerRange, what: 'mixin' });
    }
  });
  return found;
}

/** Whether `a` comes before `b` in the file. */
function before(a: Range, b: Range): boolean {
  return (
    a.start.line < b.start.line ||
    (a.start.line === b.start.line && a.start.character < b.start.character)
  );
}

/** A declaring file, written the way the rest of the report writes paths. */
function displayPath(file: string, resolver: UseResolver): string {
  for (const directory of resolver.searchPath) {
    const path = relative(directory, file);
    if (!path.startsWith('..')) {
      return path;
    }
  }
  return file;
}

/**
 * Checks every class reference and `Use` in one file.
 *
 * `file` must be the path the index knows the file by; the unit is the parse of that file.
 */
export function findClassReferenceProblems(
  unit: SourceUnit,
  file: string,
  index: ClassReferenceIndex,
  resolver: UseResolver,
  graph: IncludeGraph
): ClassReferenceFinding[] {
  const findings: ClassReferenceFinding[] = [];
  const own = file.toLowerCase();

  const conditional = conditionalLines(unit);
  const inConditional = (line: number): boolean =>
    conditional.some(([first, last]) => line > first && line < last);

  for (const use of index.usesIn(file)) {
    if (BUILT_IN_USES.has(use.name.toLowerCase()) || inConditional(use.range.start.line)) {
      continue;
    }
    if (resolver.resolve(use.name, dirname(file)) === undefined) {
      findings.push({
        rule: 'unresolved-use',
        range: use.range,
        message: `Use ${use.name}: no such file on the search path.`
      });
    }
  }

  let reached: Map<string, number> | undefined;
  for (const reference of classReferences(unit)) {
    const declarations = index.lookup(reference.name).filter((d) => d.kind === 'class');
    if (declarations.length === 0) {
      continue;
    }

    reached ??= graph.reachable(file);
    const line = reference.range.start.line;
    const visible = declarations.some((declaration) => {
      const declaringFile = declaration.file.toLowerCase();
      if (declaringFile === own) {
        return before(declaration.nameRange, reference.range);
      }
      const usedAt = reached!.get(declaringFile);
      return usedAt !== undefined && usedAt <= line;
    });
    if (visible) {
      continue;
    }

    const local = declarations.find((d) => d.file.toLowerCase() === own);
    if (local !== undefined) {
      findings.push({
        rule: 'missing-use',
        range: reference.range,
        message: `Class ${reference.name} is used as a ${reference.what} before it is declared, further down this file.`
      });
      continue;
    }

    const declaring = declarations[0]!.file;
    const usedLater = reached.has(declaring.toLowerCase());
    findings.push({
      rule: 'missing-use',
      range: reference.range,
      message: usedLater
        ? `Class ${reference.name} is used as a ${reference.what} before the Use that loads it. ` +
          `Move that Use above this line.`
        : `${reference.what === 'mixin' ? 'Mixin' : 'Class'} ${reference.name} is declared in ${displayPath(declaring, resolver)}, which this file does not Use. ` +
          `It compiles only if an earlier file has already loaded it. Add: Use ${useNameFor(declaring, resolver)}`
    });
  }
  return findings;
}
