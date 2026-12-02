import { describe, expect, it } from 'vitest';
import { SymbolIndex } from '../src/symbolIndex';

const FILE = 'C:\\ws\\AppSrc\\View.wo';

describe('usesIn', () => {
  it('records each Use and #Include as written, with where it sits', () => {
    const index = new SymbolIndex();
    index.indexFile(FILE, 'Use cWebView.pkg\nUse Platform\\cUtils.pkg\n#Include Constants.inc\n');
    expect(index.usesIn(FILE).map((use) => [use.name, use.range.start.line])).toEqual([
      ['cWebView.pkg', 0],
      ['Platform\\cUtils.pkg', 1],
      ['Constants.inc', 2]
    ]);
  });

  it('is case-insensitive about the path, as Windows is', () => {
    const index = new SymbolIndex();
    index.indexFile(FILE, 'Use cWebView.pkg\n');
    expect(index.usesIn(FILE.toUpperCase())).toHaveLength(1);
  });

  it('forgets a file that is removed or re-indexed', () => {
    const index = new SymbolIndex();
    index.indexFile(FILE, 'Use cWebView.pkg\nUse cWebForm.pkg\n');
    index.indexFile(FILE, 'Use cWebView.pkg\n');
    expect(index.usesIn(FILE)).toHaveLength(1);
    index.removeFile(FILE);
    expect(index.usesIn(FILE)).toEqual([]);
  });
});

describe('declarationsIn', () => {
  it('lists what one file declares', () => {
    const index = new SymbolIndex();
    index.indexFile(FILE, 'Class cA is a cObject\nEnd_Class\nObject oB is a cA\nEnd_Object\n');
    expect(index.declarationsIn(FILE).map((d) => [d.kind, d.name])).toEqual([
      ['class', 'cA'],
      ['object', 'oB']
    ]);
    expect(index.declarationsIn('C:\\elsewhere.pkg')).toEqual([]);
  });
});
