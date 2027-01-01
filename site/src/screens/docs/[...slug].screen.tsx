import { useParams } from '@solidjs/router';
import { DocsShell } from '../../docs/shell/DocsShell';
import type { LoadedPage } from '../../docs/shell/pages';

/** `/docs` and `/docs/<slug>`: the manual, one page per slug, inside the docs shell. */
export default function DocsScreen(props: { initial?: LoadedPage }) {
   const params = useParams();
   return <DocsShell slug={params.slug ?? ''} initial={props.initial} />;
}
