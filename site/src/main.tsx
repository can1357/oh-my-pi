import '@stencil-hq/ui/styles.css';
import { hydrate, render } from 'solid-js/web';
import { App } from './App';
import { type LoadedPage, loadPage, pageForPath } from './docs/shell/pages';

const root = document.getElementById('root');
if (!root) throw new Error('Missing app root');

const prerendered = root.hasAttribute('data-prerendered');
const page = pageForPath(location.pathname);
let initial: LoadedPage | undefined;
if (prerendered && page) {
   // If a cached deployment's chunk is unavailable, the docs shell can show a retry.
   try {
      initial = await loadPage(page);
   } catch {
      root.removeAttribute('data-prerendered');
   }
}

const app = () => <App initial={initial} />;
if (root.hasAttribute('data-prerendered')) hydrate(app, root);
else {
   root.replaceChildren();
   render(app, root);
}
