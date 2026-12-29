import { useLocation, useNavigate } from '@solidjs/router';
import { type CommandGroup, CommandMenu, type TocItem } from '@stencil-hq/ui';
import { createMemo, createSignal } from 'solid-js';
import { PAGES, SECTIONS } from './pages';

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
 * headings of the page being read. Every word of the query must be found.
 */
export function DocsSearch(props: DocsSearchProps) {
   const navigate = useNavigate();
   const location = useLocation();
   const [query, setQuery] = createSignal('');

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
      return [here, ...sections];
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
         emptyText={`No page or heading matches. The index lists all ${PAGES.length} pages.`}
      />
   );
}
