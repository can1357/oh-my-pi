import { lazy, Suspense, useEffect } from "react";
import { Route, Routes, useLocation } from "react-router-dom";
import { Nav } from "./components/Nav";
import { NotFound } from "./routes/docs/NotFound";
import { Landing } from "./routes/Landing";

const DocsRoute = lazy(() => import("./routes/Docs").then(m => ({ default: m.DocsRoute })));
/* Dev-only social-card artboard; screenshotted into public/og-image.png. */
const OgCard = lazy(() => import("./routes/OgCard").then(m => ({ default: m.OgCard })));

/* Top-level fallback for the docs shell. Keeps the nav visible while
   the docs bundle is in flight; the content slot inside DocsRoute has
   its own per-group Suspense once the shell mounts. */
function DocsShellFallback() {
	return (
		<div className="pt-24 pb-32" aria-busy="true">
			<div className="mx-auto max-w-[1280px] px-5 sm:px-8">
				<div className="h-4 w-40 bg-[var(--bg-elev)]" />
				<div className="mt-6 h-9 w-80 bg-[var(--bg-elev)]" />
				<div className="mt-10 space-y-3">
					<div className="h-4 w-full max-w-[66ch] bg-[var(--bg-elev)]" />
					<div className="h-4 w-4/5 max-w-[60ch] bg-[var(--bg-elev)]" />
					<div className="h-4 w-3/5 max-w-[48ch] bg-[var(--bg-elev)]" />
				</div>
			</div>
		</div>
	);
}

export function App() {
	const { hash, pathname } = useLocation();
	const ogArtboard = import.meta.env.DEV && pathname === "/og";

	/* honor #anchor inside routes; otherwise scroll to top on path change */
	useEffect(() => {
		if (hash) {
			// DocAnchor handles docs hashes once the lazy page has committed.
			if (pathname === "/docs" || pathname.startsWith("/docs/")) return;
			const el = document.getElementById(hash.slice(1));
			if (el) {
				el.scrollIntoView();
				return;
			}
		}
		window.scrollTo({ top: 0 });
	}, [hash, pathname]);

	if (ogArtboard) {
		return (
			<Suspense fallback={null}>
				<OgCard />
			</Suspense>
		);
	}

	return (
		<>
			<Nav />
			<main id="main">
				<Routes>
					<Route path="/" element={<Landing />} />
					<Route
						path="/docs/*"
						element={
							<Suspense fallback={<DocsShellFallback />}>
								<DocsRoute />
							</Suspense>
						}
					/>
					<Route path="*" element={<NotFound standalone />} />
				</Routes>
			</main>
		</>
	);
}
