import type { Component, JSX } from 'solid-js';
import { docsNav } from '../nav';
import { pageMarkdown } from './markdown';

/** Frontmatter of a docs page, exported by its compiled module as `meta`. */
export interface DocsMeta {
   group: string;
   slug: string;
   title: string;
   lede?: string;
   description?: string;
}

/** Components handed to a compiled page by name: its own tags (`Callout`, `Steps`) and element overrides (`pre`). */
export type MdxComponents = Record<string, (props: never) => JSX.Element>;

/** A compiled `.mdx` page: its body component and its frontmatter. */
export interface DocsModule {
   default: Component<{ components?: MdxComponents }>;
   meta: DocsMeta;
}

/** One numbered section of the manual and its pages in reading order. */
export interface DocsSection {
   /** Two-digit section number, `01` to `10`. */
   numeral: string;
   heading: string;
   pages: DocsPage[];
}

/** One page of the manual with its place in its section and in the whole run. */
export interface DocsPage {
   /** Slug under `/docs`; empty for the overview. */
   path: string;
   title: string;
   summary?: string;
   href: string;
   section: DocsSection;
   /** 1-based position inside its section. */
   at: number;
   /** 1-based position in the manual. */
   ordinal: number;
   load: () => Promise<DocsModule>;
   /** The page's `.mdx` file as written, frontmatter included: what "Copy page" starts from. */
   source: () => Promise<string>;
}

/** The compiled module and Markdown copy used both in the docs shell and static exports. */
export interface LoadedPage {
   page: DocsPage;
   module: DocsModule;
   markdown: string;
}

const loaders = import.meta.glob<DocsModule>('../pages/**/*.mdx');
const sources = import.meta.glob<string>('../pages/**/*.mdx', { query: '?raw', import: 'default' });

/** Compiled-module and source loaders of each page file by slug; `index.mdx` is the empty slug. */
const files = new Map<string, Pick<DocsPage, 'load' | 'source'>>();
for (const file in loaders) {
   const name = /([^/]+)\.mdx$/.exec(file)?.[1];
   if (name !== undefined)
      files.set(name === 'index' ? '' : name, { load: loaders[file], source: sources[file] });
}

const pages: DocsPage[] = [];

/** The ten sections of the manual, numbered in sidebar order. */
export const SECTIONS: DocsSection[] = docsNav.map((group, index) => {
   const section: DocsSection = {
      numeral: String(index + 1).padStart(2, '0'),
      heading: group.heading,
      pages: [],
   };
   for (const entry of group.pages) {
      const file = files.get(entry.path);
      if (!file) {
         throw new Error(
            `nav.ts lists /docs/${entry.path} but docs/pages/**/${entry.path || 'index'}.mdx does not exist`
         );
      }
      const page: DocsPage = {
         path: entry.path,
         title: entry.title,
         summary: entry.summary,
         href: entry.path === '' ? '/docs' : `/docs/${entry.path}`,
         section,
         at: section.pages.length + 1,
         ordinal: pages.length + 1,
         load: file.load,
         source: file.source,
      };
      section.pages.push(page);
      pages.push(page);
   }
   return section;
});

/** Every page in previous/next order. */
export const PAGES: readonly DocsPage[] = pages;

const bySlug = new Map(pages.map(page => [page.path, page]));

/** The page a slug names, or `undefined` when the manual has no such page. */
export function pageAt(slug: string): DocsPage | undefined {
   return bySlug.get(slug);
}

/** Find the manual entry for a browser pathname, including the overview. */
export function pageForPath(pathname: string): DocsPage | undefined {
   const path = pathname.replace(/\/$/, '');
   if (/^\/docs$/i.test(path)) return pageAt('');
   if (/^\/docs\//i.test(path)) return pageAt(path.slice('/docs/'.length));
   return undefined;
}

const loadedPages = new Map<DocsPage, LoadedPage>();

/** A page already loaded in this document, so a revisit renders in one frame with its full height. */
export function cachedPage(page: DocsPage): LoadedPage | undefined {
   return loadedPages.get(page);
}

/** Load one route's page body and copyable Markdown together. */
export async function loadPage(page: DocsPage): Promise<LoadedPage> {
   const cached = loadedPages.get(page);
   if (cached) return cached;
   const [module, source] = await Promise.all([page.load(), page.source()]);
   const loaded = { page, module, markdown: pageMarkdown(module.meta, source) };
   loadedPages.set(page, loaded);
   return loaded;
}

/** Two-digit lettering for a position or a count. */
export function twoDigits(value: number): string {
   return String(value).padStart(2, '0');
}
