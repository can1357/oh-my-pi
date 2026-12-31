import { Route, Router, useBeforeLeave, useIsRouting, useLocation } from '@solidjs/router';
import { flipTheme, Toaster } from '@stencil-hq/ui';
import { createEffect, on, onCleanup, onMount, type ParentProps } from 'solid-js';
import type { LoadedPage } from './docs/shell/pages';
import './site/theme';
import MissingScreen from './screens/[...missing].screen';
import DocsScreen from './screens/docs/[...slug].screen';
import HomeScreen from './screens/index.screen';
import OgScreen from './screens/og.screen';
import { routeHead } from './seo';
import { isTraversal, markTraversal } from './docs/shell/navigation';
import { OmpSite } from './site/OmpSite';

/** URL and loaded page used by the static renderer before the client router starts. */
export interface AppProps {
   url?: string;
   initial?: LoadedPage;
}

/** Landing, manual, link-preview artboard, and the site's 404. */
export function App(props: AppProps) {
   function Root(root: ParentProps) {
      const location = useLocation();
      useBeforeLeave(event => {
         const traversal = typeof event.to === 'number';
         // The router records an entry's position only from scroll events;
         // capture where the reader is before a push leaves this entry.
         if (!traversal) window.dispatchEvent(new Event('scroll'));
         markTraversal(traversal);
      });
      const routing = useIsRouting();
      createEffect(
         on(
            routing,
            isRouting => {
               // Once a push has committed, record where its entry landed: the router
               // records an entry's position only from scroll events. Traversals are
               // skipped so the target's saved offset is not overwritten.
               if (!isRouting && !isTraversal()) window.dispatchEvent(new Event('scroll'));
            },
            { defer: true },
         ),
      );
      const firstPath = location.pathname;
      let first = true;
      createEffect(() => {
         const pathname = location.pathname;
         if (first && document.head.querySelector('[data-omp-head]')) {
            first = false;
            return;
         }
         first = false;
         for (const tag of document.head.querySelectorAll('title, [data-omp-head]')) tag.remove();
         const template = document.createElement('template');
         template.innerHTML = routeHead(pathname, pathname === firstPath ? props.initial : undefined);
         document.head.append(template.content);
      });
      onMount(() => {
         // Record the entry's starting position even if the reader never scrolls.
         window.dispatchEvent(new Event('scroll'));
         const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 't' || event.defaultPrevented || event.repeat || event.isComposing) return;
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const target = event.target;
            if (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'))) return;
            flipTheme();
         };
         window.addEventListener('keydown', onKeyDown);
         onCleanup(() => window.removeEventListener('keydown', onKeyDown));
      });
      return (
         <>
            {root.children}
            <Toaster />
         </>
      );
   }

   return (
      <Router url={props.url} root={Root} scrollRestoration>
         <Route
            path="/"
            component={() => (
               <OmpSite>
                  <HomeScreen />
               </OmpSite>
            )}
         />
         <Route path="/docs/*slug" component={() => <DocsScreen initial={props.initial} />} />
         <Route path="/og" component={OgScreen} />
         <Route
            path="/*missing"
            component={() => (
               <OmpSite>
                  <MissingScreen />
               </OmpSite>
            )}
         />
      </Router>
   );
}
