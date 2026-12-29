import { useLocation, useNavigate } from '@solidjs/router';
import { type CommandGroup, CommandMenu, type TocItem } from '@stencil-hq/ui';
import { createEffect, createMemo, createSignal } from 'solid-js';
import { PAGES, SECTIONS } from './pages';
import { searchSections, type SearchSection } from './search';

/** Props for {@link DocsSearch}. */
export interface DocsSearchProps {
   open: boolean;
   onClose: () => void;
   /** Headings of the page being read, once it has mounted; they answer the query too. */
   headings: TocItem[] | undefined;
}

/** What a query is matched against for each page: title, summary, section and slug, lowercased. */
const HAYSTACKS = new Map(
   PAGES.map(page => [
      page,
      `${page.title} ${page.summary ?? ''} ${page.section.heading} ${page.path}`.toLowerCase(),
   ])
);

/**
 * The docs palette: every page of the manual by title, summary and section, and the
 * headings and body text across the manual. Every word of the query must be found.
 */
export function DocsSearch(props: DocsSearchProps) {
   const navigate = useNavigate();
   const location = useLocation();
   const [query, setQuery] = createSignal('');

   const [index, setIndex] = createSignal<SearchSection[]>();
   const [failed, setFailed] = createSignal(false);
   let loading = false;
   createEffect(() => {
      if (!props.open || index() || loading) return;
      loading = true;
      setFailed(false);
      fetch('/docs-search.json')
         .then(async response => {
            if (!response.ok) throw new Error('Missing search index');
            const rows = await response.json();
            if (
               !Array.isArray(rows) ||
               !rows.every(
                  row =>
                     typeof row?.href === 'string' &&
                     row.href.startsWith('/docs') &&
                     typeof row.heading === 'string' &&
                     typeof row.text === 'string' &&
                     typeof row.title === 'string'
               )
            )
               throw new Error('Invalid search index');
            setIndex(rows);
         })
         .catch(() => setFailed(true))
         .finally(() => {
            loading = false;
         });
   });

   const groups = createMemo<CommandGroup[]>(() => {
      const words = query().toLowerCase().split(/\s+/).filter(Boolean);
      const found = (text: string) => words.every(word => text.includes(word));
      const here: CommandGroup = {
         label: 'On this page',
         items: (props.headings ?? [])
            .filter(heading => found(heading.label.toLowerCase()))
            .map(heading => ({
               id: `heading:${heading.id}`,
               label: heading.label,
               hint: heading.depth === 2 ? 'section' : 'subsection',
               icon: 'text',
               onSelect: () => navigate(`${location.pathname}${location.search}#${heading.id}`),
            })),
      };
      const sections = SECTIONS.map((section): CommandGroup => ({
         label: `§ ${section.numeral} · ${section.heading}`,
         items: section.pages
            .filter(page => found(HAYSTACKS.get(page) ?? ''))
            .map(page => ({
               id: `page:${page.path}`,
               label: page.title,
               hint: page.summary,
               icon: 'file',
               onSelect: () => navigate(page.href),
            })),
      }));
      const existing = new Set(
         here.items.map(item => `${location.pathname}#${item.id.slice('heading:'.length)}`)
      );
      for (const page of PAGES) if (found(HAYSTACKS.get(page) ?? '')) existing.add(page.href);
      const matches: CommandGroup = {
         label: 'In the manual',
         items: searchSections(index() ?? [], words)
            .filter(row => !existing.has(row.href))
            .slice(0, 30)
            .map(row => ({
               id: `section:${row.href}`,
               label: row.heading || row.title,
               description: row.heading ? row.title : undefined,
               icon: 'text',
               onSelect: () => navigate(row.href),
            })),
      };
      return [here, ...sections, matches];
   });

   const close = () => {
      setQuery('');
      props.onClose();
   };

   return (
      <CommandMenu
         open={props.open}
         onClose={close}
         query={query()}
         onQueryChange={setQuery}
         groups={groups()}
         placeholder="Search the docs"
         emptyText={
            failed()
               ? 'No page or local heading matches. Full-text search is unavailable.'
               : index()
                 ? 'No matches in the manual.'
                 : 'Searching the manual…'
         }
      />
   );
}
