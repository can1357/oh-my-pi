import { Prose, type TocItem } from '@stencil-hq/ui';
import { onMount } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import { mdxComponents } from './mdx';
import { isTraversal } from './navigation';
import type { DocsModule } from './pages';

/** What a mounted page turned out to hold: its headings, and which kinds of matter it carries. */
export interface PageSurvey {
   /** The `h2` and `h3` headings, in page order. */
   headings: TocItem[];
   code: boolean;
   tables: boolean;
   notes: boolean;
   keys: boolean;
}

/** Props for {@link PageBody}. */
export interface PageBodyProps {
   module: DocsModule;
   /** Receives the survey of the page once its body is in the document. */
   onSurvey: (survey: PageSurvey) => void;
}

/** A heading's own lettering, without the `#` anchor `Prose` hangs on it. */
function letteringOf(heading: Element): string {
   let text = '';
   for (const node of heading.childNodes) {
      if (node instanceof Element && node.classList.contains('prose-anchor')) continue;
      text += node.textContent ?? '';
   }
   return text.trim();
}

/**
 * The body of a docs page: its compiled MDX in `Prose`, with the docs components provided.
 * Once mounted it reports what it holds and, when the address carries a hash, scrolls to it.
 */
export function PageBody(props: PageBodyProps) {
   let article: HTMLElement | undefined;

   onMount(() => {
      const root = article;
      if (!root) return;
      const headings: TocItem[] = [];
      for (const heading of root.querySelectorAll('h2[id], h3[id]')) {
         headings.push({
            id: heading.id,
            label: letteringOf(heading),
            depth: heading.tagName === 'H2' ? 2 : 3,
         });
      }
      props.onSurvey({
         headings,
         code: root.querySelector('pre') !== null,
         tables: root.querySelector('table') !== null,
         notes: root.querySelector('.callout') !== null,
         keys: root.querySelector('kbd') !== null,
      });
      const target = window.location.hash.slice(1);
      // A traversal restores the saved position (or keeps the fragment the browser picked);
      // jumping to the hash again would undo it.
      if (target !== '' && !isTraversal()) document.getElementById(target)?.scrollIntoView();
   });

   return (
      <Prose
         ref={element => {
            article = element;
         }}
      >
         <Dynamic component={props.module.default} components={mdxComponents} />
      </Prose>
   );
}
