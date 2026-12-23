import { NavLink } from "react-router-dom";
import { docsNav } from "./nav";

export function Sidebar() {
	return (
		<nav aria-label="Documentation" className="docs-sidebar text-[13.5px] leading-[1.55]">
			<div className="text-[10px] uppercase tracking-[0.28em] text-[var(--fg-faint)] mono-fig mb-4">
				Documentation
			</div>
			{docsNav.map(group => (
				<div key={group.heading} className="mb-7">
					<div className="text-[10.5px] uppercase tracking-[0.22em] mono-fig text-[var(--accent)] mb-2.5">
						{group.heading}
					</div>
					<ul className="space-y-1.5 border-l hairline">
						{group.pages.map(p => (
							<li key={p.path}>
								<NavLink
									to={`/docs${p.path ? `/${p.path}` : ""}`}
									end={p.path === ""}
									className={({ isActive }) =>
										`block -ml-px border-l pl-3.5 py-1 transition ${
											isActive
												? "border-[var(--accent)] text-[var(--fg)]"
												: "border-transparent text-[var(--fg-dim)] hover:text-[var(--fg)] hover:border-[var(--rule-strong)]"
										}`
									}
								>
									{p.title}
								</NavLink>
							</li>
						))}
					</ul>
				</div>
			))}
		</nav>
	);
}
