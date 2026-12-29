import { CopyButton, LinkButton, Masthead, Placard, Skeleton } from '@stencil-hq/ui';
import { Show } from 'solid-js';
import type { PageSurvey } from './PageBody';
import { type DocsPage, PAGES, twoDigits } from './pages';
import './page-head.css';

/** Titles from this many characters on are set a size smaller, so two lines and a lede still fit the plate. */
const LONG_TITLE = 24;

/** Props for {@link PageHead}. */
export interface PageHeadProps {
   page: DocsPage;
   /** The page's lede from its frontmatter; absent while the page is on its way. */
   lede?: string;
   /** Holds the lede as a skeleton: the page module has not arrived. */
   pending: boolean;
   /** The page as Markdown, for "Copy page"; absent while the page is on its way. */
   markdown?: string;
   /** What the mounted page holds; its sign lights a pictogram for each kind. */
   survey?: PageSurvey;
}

/**
 * The head of a docs page: the lettered plate (section, title, lede, a rule with the page
 * number and the neighbours) beside the room sign carrying the section numeral.
 */
export function PageHead(props: PageHeadProps) {
   const before = () => PAGES[props.page.ordinal - 2];
   const after = () => PAGES[props.page.ordinal];

   return (
      <>
         <div class={props.page.title.length >= LONG_TITLE ? 'dx-head is-long' : 'dx-head'}>
            <Show when={props.markdown}>
               {markdown => (
                  <label class="dx-copy-page">
                     <span class="stencil">Copy page</span>
                     <CopyButton text={markdown} label="Copy page as Markdown" size="sm" />
                  </label>
               )}
            </Show>
            <Masthead
               cols={12}
               rows={4}
               eyebrow={`§ ${props.page.section.numeral} · ${props.page.section.heading}`}
               title={props.page.title}
               lede={
                  <Show when={!props.pending} fallback={<Skeleton lines={2} width="28rem" />}>
                     {props.lede}
                  </Show>
               }
               actions={
                  <div class="dx-head-rule">
                     <span class="stencil">
                        Page {twoDigits(props.page.ordinal)} / {PAGES.length}
                     </span>
                     <i class="dx-head-ticks" aria-hidden="true" />
                     <Show when={before()}>
                        {page => (
                           <LinkButton variant="ghost" size="sm" icon="arrow-left" href={page().href}>
                              {page().title}
                           </LinkButton>
                        )}
                     </Show>
                     <Show when={after()}>
                        {page => (
                           <LinkButton
                              variant="ghost"
                              size="sm"
                              trailingIcon="arrow-right"
                              href={page().href}
                           >
                              {page().title}
                           </LinkButton>
                        )}
                     </Show>
                  </div>
               }
            />
         </div>
         <div class="dx-sign">
            <Placard
               label={props.page.section.heading}
               numeral={props.page.section.numeral}
               index={{ at: props.page.at, of: props.page.section.pages.length }}
               pictograms={[
                  { name: 'terminal', label: 'Code samples', on: props.survey?.code === true },
                  { name: 'panel', label: 'Tables', on: props.survey?.tables === true },
                  { name: 'warning', label: 'Notes', on: props.survey?.notes === true },
                  { name: 'key', label: 'Keyboard shortcuts', on: props.survey?.keys === true },
               ]}
            />
         </div>
      </>
   );
}
