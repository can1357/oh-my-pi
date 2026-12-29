import { expect, test } from 'bun:test';
import { searchSections } from '../src/docs/shell/search';
import { indexPage } from './search-index';

const html = `<nav>noise</nav><div class="prose"><p>Introduction</p>
<h2 id="setup-1">Set <code>up</code> &amp; run</h2><p>Use --verbose</p>
<h3 id="nested">Verbose</h3><p>Other text</p></div><footer>noise</footer>`;
const rows = await indexPage(html, '/docs/cli', 'CLI');

test('uses rendered anchors and limits text to the manual and current section', () => {
   expect(rows.map(row => row.href)).toEqual(['/docs/cli', '/docs/cli#setup-1', '/docs/cli#nested']);
   expect(rows[1]?.heading).toBe('Set up & run');
   expect(searchSections(rows, ['noise'])).toHaveLength(0);
   expect(searchSections(rows, ['--verbose', 'other'])).toHaveLength(0);
});

test('matches all words across title and body and puts heading matches first', () => {
   expect(searchSections(rows, ['cli', 'verbose']).map(row => row.href)).toEqual([
      '/docs/cli#nested',
      '/docs/cli#setup-1',
   ]);
   expect(searchSections(rows, [])).toHaveLength(0);
   expect(searchSections(rows, ['introduction'])[0]?.href).toBe('/docs/cli');
});
