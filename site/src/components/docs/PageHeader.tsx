import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { docsNav, flatPages } from "./nav";

/**
 * Top of every docs page: eyebrow (group label), display title, optional
 * lede paragraph, and prev/next links inferred from the flat page order.
 */
export function PageHeader({
	group,
	title,
	lede,
	slug,
}: {
	group: string;
	title: string;
	lede?: ReactNode;
	slug: string;
}) {
	const idx = flatPages.findIndex(p => p.path === slug);
	const prev = idx > 0 ? flatPages[idx - 1] : undefined;
	const next = idx >= 0 && idx < flatPages.length - 1 ? flatPages[idx + 1] : undefined;
	const groupNumber = String(docsNav.findIndex(g => g.heading === group) + 1).padStart(2, "0");

	return (
		<header className="mb-12">
			<div className="flex items-center gap-3 text-[11px] uppercase tracking-[0.22em] mono-fig">
				<span className="text-[var(--accent)]">§ {groupNumber}</span>
				<span className="text-[var(--fg-faint)]">{group}</span>
				<span aria-hidden className="flex-1 h-px bg-[var(--rule)] translate-y-px" />
				{(prev || next) && (
					<span className="flex items-center gap-3 normal-case tracking-[0.18em] text-[var(--fg-faint)]">
						{prev && (
							<Link
								to={`/docs${prev.path ? `/${prev.path}` : ""}`}
								className="link text-[var(--fg-dim)] hover:text-[var(--fg)]"
							>
								← {prev.title}
							</Link>
						)}
						{next && (
							<Link
								to={`/docs${next.path ? `/${next.path}` : ""}`}
								className="link text-[var(--fg-dim)] hover:text-[var(--fg)]"
							>
								{next.title} →
							</Link>
						)}
					</span>
				)}
			</div>
			<h1 className="display mt-5 text-[clamp(2rem,1.4rem+2vw,3.2rem)] font-medium leading-[1.04]">{title}</h1>
			{lede && (
				<p className="mt-4 text-[var(--fg-dim)] text-[clamp(1rem,0.92rem+0.25vw,1.12rem)] leading-relaxed max-w-[58ch]">
					{lede}
				</p>
			)}
		</header>
	);
}
