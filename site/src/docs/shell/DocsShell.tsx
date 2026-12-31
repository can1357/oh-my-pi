import {
   Button,
   Callout,
   Glass,
   Sheet,
   Skeleton,
   Toc,
} from '@stencil-hq/ui';
import {
   createEffect,
   createMemo,
   createSignal,
   Match,
   on,
   onCleanup,
   type ParentProps,
   Show,
   Switch,
} from 'solid-js';
import { OmpBar } from '../../site/OmpBar';
import { OmpFooter } from '../../site/OmpFooter';
import { Directory } from './Directory';
import { DocsIndex } from './DocsIndex';
import { DocsSearch } from './DocsSearch';
import { MissingPage } from './Missing';
import { PageBody, type PageSurvey } from './PageBody';
import { PageHead } from './PageHead';
import { Pager } from './Pager';
import { cachedPage, type DocsPage, type LoadedPage, loadPage, pageAt } from './pages';
import { createTileFit } from './tileFit';
import './docs-shell.css';

/** Props for {@link DocsShell}. */
export interface DocsShellProps {
   /** The slug under `/docs`; empty for the overview. */
   slug: string;
   /** The initial route's already-loaded page when prerendering or hydrating. */
   initial?: LoadedPage;
}

/** The plate the page body is set on, kept a whole number of tiles tall so the pager lands on a seam. */
function BodyPlate(props: ParentProps) {
   let plate: HTMLDivElement | undefined;
   createTileFit(() => plate, 12);
   return (
      <div
         ref={element => {
            plate = element;
         }}
         class="dx-sheet"
      >
         <div class="dx-sheet-content">{props.children}</div>
      </div>
   );
}

/**
 * The docs shell: the omp bar with search, the manual's index on the left, the page (head,
 * room sign, body, pager) in the centre, its contents in the right margin, and the footer.
 * Pages load one module each; an unknown slug shows the shared 404 under the same bar.
 */
export function DocsShell(props: DocsShellProps) {
   const page = createMemo(() => pageAt(props.slug));
   const [loaded, setLoaded] = createSignal(props.initial);
   const [failed, setFailed] = createSignal<DocsPage>();
   const [attempt, setAttempt] = createSignal(0);
   const [survey, setSurvey] = createSignal<PageSurvey>();
   const [searching, setSearching] = createSignal(false);
   const [drawer, setDrawer] = createSignal(false);

   createEffect(
      on([page, attempt], ([target]) => {
         setSurvey(undefined);
         setFailed(undefined);
         if (!target || target === loaded()?.page) return;
         const cached = cachedPage(target) ?? (target === props.initial?.page ? props.initial : undefined);
         if (cached) {
            setLoaded(cached);
            return;
         }
         let current = true;
         onCleanup(() => {
            current = false;
         });
         void loadPage(target).then(
            result => {
               if (current) setLoaded(result);
            },
            () => {
               if (current) setFailed(target);
            }
         );
      })
   );

   /** Show only the module that the current address asks for. */
   const ready = createMemo(() => {
      const target = page();
      if (!target) return undefined;
      const now = loaded();
      if (now?.page === target) return now;
      return cachedPage(target) ?? (target === props.initial?.page ? props.initial : undefined);
   });

   return (
      <div class="dx-docs">
         <OmpBar search={{ open: searching(), onOpen: () => setSearching(true) }} />
         <Glass class="dx-strip">
            <Button size="sm" icon="menu" aria-haspopup="dialog" onClick={() => setDrawer(true)}>
               Index
            </Button>
            <Show when={page()} fallback={<span class="dx-strip-place mono">404</span>}>
               {current => (
                  <span class="dx-strip-place mono">
                     <b>§ {current().section.numeral}</b>
                     {current().title}
                  </span>
               )}
            </Show>
         </Glass>
         <Show
            when={page()}
            fallback={
               <div id="main" class="dx-missing">
                  <MissingPage home="/docs" homeLabel="Go to the docs" />
               </div>
            }
         >
            {current => (
               <div class="dx-frame">
                     <aside class="dx-rail">
                        <DocsIndex current={current()} />
                     </aside>
                     <PageHead
                        page={current()}
                        lede={ready()?.module.meta.lede}
                        markdown={ready()?.markdown}
                        pending={ready() === undefined && failed() !== current()}
                        survey={survey()}
                     />
                     <main id="main" class="dx-main">
                        <Show when={current().path === ''}>
                           <Directory />
                        </Show>
                        <BodyPlate>
                           <Switch
                              fallback={
                                 <div class="dx-loading" aria-busy="true">
                                    <span class="stencil">Loading page</span>
                                    <Skeleton height="1.75rem" width="18rem" />
                                    <Skeleton lines={4} />
                                    <Skeleton height="6rem" />
                                    <Skeleton lines={3} />
                                 </div>
                              }
                           >
                              <Match when={failed() === current()}>
                                 <Callout
                                    tone="red"
                                    lead="This page did not load."
                                    actions={
                                       <Button
                                          size="sm"
                                          icon="refresh"
                                          onClick={() => setAttempt(attempt() + 1)}
                                       >
                                          Try again
                                       </Button>
                                    }
                                 >
                                    The rest of the manual is unaffected.
                                 </Callout>
                              </Match>
                              <Match when={ready()} keyed>
                                 {now => <PageBody module={now.module} onSurvey={setSurvey} />}
                              </Match>
                           </Switch>
                        </BodyPlate>
                        <Pager page={current()} />
                     </main>
                     <aside class="dx-margin">
                        <Show when={survey()?.headings.length}>
                           <div class="dx-toc">
                              <Toc items={survey()?.headings ?? []} />
                           </div>
                        </Show>
                     </aside>
               </div>
            )}
         </Show>
         <OmpFooter />
         <Sheet open={drawer()} onClose={() => setDrawer(false)} title="Index" width={320}>
            <div class="dx-drawer">
               <DocsIndex current={page()} onFollow={() => setDrawer(false)} />
            </div>
         </Sheet>
         <DocsSearch
            open={searching()}
            onClose={() => setSearching(false)}
            headings={survey()?.headings}
         />
      </div>
   );
}
