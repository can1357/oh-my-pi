import { Icon, IconButton, NavGroup, NavRow } from '@stencil-hq/ui';
import { createEffect, createSignal, For, on, Show } from 'solid-js';
import { type DocsPage, type DocsSection, PAGES, SECTIONS, twoDigits } from './pages';
import './docs-index.css';

/** Props for {@link DocsIndex}. */
export interface DocsIndexProps {
   /** The page being read: its row is lit and its section stands open. */
   current?: DocsPage;
   /** Called when a page row is followed, so a drawer holding the index can close. */
   onFollow?: () => void;
}

/**
 * The manual's index: ten numbered sections that fold, each listing its pages. The
 * section of the current page opens by itself; the others stay as the reader left them.
 */
export function DocsIndex(props: DocsIndexProps) {
   const [open, setOpen] = createSignal<ReadonlySet<DocsSection>>(new Set());
   let list: HTMLDivElement | undefined;

   createEffect(
      on(
         () => props.current,
         current => {
            if (!current) return;
            setOpen(before => new Set(before).add(current.section));
            // The row exists only after its section has opened.
            queueMicrotask(() =>
               list?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' })
            );
         }
      )
   );

   const toggle = (section: DocsSection) => {
      setOpen(before => {
         const next = new Set(before);
         if (!next.delete(section)) next.add(section);
         return next;
      });
   };
   const allOpen = () => open().size === SECTIONS.length;

   return (
      <nav class="dx-index" aria-label="Documentation">
         <header class="dx-index-head">
            <span class="stencil">Documentation</span>
            <span class="dx-index-total mono">
               {SECTIONS.length} § · {PAGES.length} pp.
            </span>
            <IconButton
               label={allOpen() ? 'Close every section' : 'Open every section'}
               icon="chevrons-up-down"
               size="sm"
               aria-pressed={allOpen()}
               onClick={() => setOpen(allOpen() ? new Set<DocsSection>() : new Set(SECTIONS))}
            />
         </header>
         <div
            ref={element => {
               list = element;
            }}
            class="dx-index-list"
         >
            <For each={SECTIONS}>
               {section => {
                  const panel = `dx-index-${section.numeral}`;
                  return (
                     <section
                        classList={{
                           'dx-index-section': true,
                           'is-open': open().has(section),
                           'is-here': props.current?.section === section,
                        }}
                     >
                        <button
                           type="button"
                           class="dx-index-tab"
                           aria-expanded={open().has(section)}
                           aria-controls={panel}
                           onClick={() => toggle(section)}
                        >
                           <span class="dx-index-numeral mono">§ {section.numeral}</span>
                           <span class="dx-index-name">{section.heading}</span>
                           <span class="dx-index-count mono">
                              {twoDigits(section.pages.length)}
                           </span>
                           <Icon
                              class="dx-index-chevron"
                              name="chevron-down"
                              size={12}
                              aria-hidden="true"
                           />
                        </button>
                        <Show when={open().has(section)}>
                           <NavGroup id={panel} class="dx-index-pages">
                              <For each={section.pages}>
                                 {page => (
                                    <NavRow
                                       href={page.href}
                                       active={page === props.current}
                                       onClick={() => props.onFollow?.()}
                                    >
                                       {page.title}
                                    </NavRow>
                                 )}
                              </For>
                           </NavGroup>
                        </Show>
                     </section>
                  );
               }}
            </For>
         </div>
      </nav>
   );
}
