import { StencilMark } from "./StencilMark";

/**
 * Bottom lockup, borrowed from the stencil.so landing: the Stencil mark and
 * wordmark with the legal links and copyright chip opposite. Product links
 * live in the nav; a bottom scrim keeps both legible over the artwork. The
 * privacy link must stay on the home page: Google's OAuth brand verification
 * checks for it.
 */
export function Footer() {
	return (
		<footer className="relative">
			<span
				aria-hidden
				className="absolute inset-x-0 bottom-0 h-32 bg-gradient-to-t from-[#09090b] via-[#09090b]/55 to-transparent pointer-events-none"
			/>
			<div className="w-full px-5 sm:px-8 pb-8 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 relative">
				<a
					href="https://stencil.so"
					target="_blank"
					rel="noreferrer noopener"
					aria-label="Stencil Labs"
					title="Stencil Labs"
					className="inline-flex items-center gap-2.5 text-[var(--fg)]"
				>
					<StencilMark size={26} />
					<span className="font-brand text-[17px] font-semibold tracking-tight">Stencil</span>
				</a>

				<div className="flex items-center gap-5">
					<nav aria-label="Legal" className="mono-fig flex gap-4 text-[10px] uppercase tracking-[0.22em]">
						<a href="https://stencil.so/legal/terms" className="text-[var(--fg-dim)] hover:text-[var(--fg)]">
							Terms
						</a>
						<a href="https://stencil.so/legal/privacy" className="text-[var(--fg-dim)] hover:text-[var(--fg)]">
							Privacy
						</a>
					</nav>
					<p className="mono-fig text-[10px] uppercase tracking-[0.22em] text-[var(--fg-faint)] border hairline bg-[#09090b]/70 px-2.5 py-1">
						Stencil Labs, Inc. © 2026
					</p>
				</div>
			</div>
		</footer>
	);
}
