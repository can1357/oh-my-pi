import { type ComponentType, lazy, Suspense, useEffect, useState } from "react";
import { Route, Routes, useLocation } from "react-router-dom";
import { DocsSearch, DocsSearchButton } from "../components/docs/DocsSearch";
import { defineMdxPage, type MdxMeta } from "../components/docs/MdxPage";
import { flatPages } from "../components/docs/nav";
import { Sidebar } from "../components/docs/Sidebar";
import { NotFound } from "./docs/NotFound";

/* ---------------------------------------------------------------- *
 *  Lazy doc pages, one chunk each. `docs/pages/<slug>.mdx` backs
 *  /docs/<slug> (`index.mdx` backs /docs); `nav.ts` decides which
 *  pages exist and in what order. The prerender step checks that
 *  every nav entry has its file and frontmatter (entry-server.tsx).
 * ---------------------------------------------------------------- */
const loaders = import.meta.glob<{ default: ComponentType; meta: MdxMeta }>("./docs/pages/*.mdx");

const pageRoutes = flatPages.map(({ path }) => {
	const file = `./docs/pages/${path || "index"}.mdx`;
	const load = loaders[file];
	if (!load) throw new Error(`nav.ts lists /docs/${path} but ${file} does not exist`);
	return { path, Page: lazy(() => load().then(m => ({ default: defineMdxPage(m.default, m.meta) }))) };
});

/* Suspense fallback — minimal, on-brand, not jarring. Sidebar stays
   visible during the brief chunk fetch; only the content slot pulses. */
function PageFallback() {
	return (
		<div className="py-12" aria-busy="true">
			<div className="mono-fig text-[10px] uppercase tracking-[0.22em] text-[var(--fg-faint)] animate-pulse">
				loading…
			</div>
		</div>
	);
}

/* Inside the page Suspense boundary: even a slow first visit has mounted
   its headings before this effect runs. Different pages can share an id. */
function DocAnchor() {
	const { hash, pathname } = useLocation();
	useEffect(() => {
		if (!hash) return;
		const heading = document.getElementById(hash.slice(1));
		if (heading) heading.scrollIntoView();
		else window.scrollTo({ top: 0 });
	}, [hash, pathname]);
	return null;
}

export function DocsRoute() {
	const { pathname } = useLocation();
	const slug = pathname.replace(/^\/docs\/?/, "");
	const active = flatPages.find(p => p.path === slug);

	/* ⌘K / Ctrl+K and `/` open the palette; `/` is skipped while typing. */
	const [searchOpen, setSearchOpen] = useState(false);
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
				e.preventDefault();
				setSearchOpen(v => !v);
			} else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
				const target = e.target instanceof Element ? e.target : null;
				if (target?.closest("input, textarea, select, [contenteditable]")) return;
				e.preventDefault();
				setSearchOpen(true);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	return (
		<div className="pt-24 pb-32">
			<DocsSearch open={searchOpen} onClose={() => setSearchOpen(false)} />
			<div className="mx-auto max-w-[1280px] px-5 sm:px-8 grid gap-x-12 gap-y-6 lg:grid-cols-[14rem_minmax(0,1fr)] items-start">
				{/* mobile: collapsible sidebar */}
				<details className="lg:hidden border-y hairline -mx-5 sm:-mx-8 px-5 sm:px-8 py-3 group">
					<summary className="flex items-center justify-between gap-3 cursor-pointer list-none text-[12px] uppercase tracking-[0.22em] text-[var(--fg-dim)] mono-fig">
						<span>
							<span className="text-[var(--accent)]">docs</span>
							{active && (
								<>
									<span aria-hidden> · </span>
									<span className="text-[var(--fg)]">{active.title}</span>
								</>
							)}
						</span>
						<span aria-hidden className="text-[var(--accent)] transition-transform group-open:rotate-180">
							▾
						</span>
					</summary>
					<div className="pt-5 pb-2">
						<DocsSearchButton onOpen={() => setSearchOpen(true)} />
						<Sidebar />
					</div>
				</details>

				{/* desktop: sticky sidebar */}
				<aside className="hidden lg:block lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto pr-2 -mr-2">
					<DocsSearchButton onOpen={() => setSearchOpen(true)} />
					<Sidebar />
				</aside>

				<div className="min-w-0">
					<Suspense fallback={<PageFallback />}>
						<DocAnchor />
						<Routes>
							{pageRoutes.map(({ path, Page }) =>
								path === "" ? (
									<Route key="" index element={<Page />} />
								) : (
									<Route key={path} path={path} element={<Page />} />
								),
							)}
							<Route path="*" element={<NotFound />} />
						</Routes>
					</Suspense>
				</div>
			</div>
		</div>
	);
}
