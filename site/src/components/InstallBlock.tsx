import { useState } from "react";

type Tab = {
	id: string;
	label: string;
	cmd: string;
	hint?: string;
};

const tabs: ReadonlyArray<Tab> = [
	{ id: "curl", label: "curl", cmd: "curl -fsSL https://omp.sh/install | sh", hint: "macOS · Linux" },
	{ id: "brew", label: "brew", cmd: "brew install can1357/tap/omp", hint: "macOS · Linux" },
	{ id: "bun", label: "bun", cmd: "bun install -g @oh-my-pi/pi-coding-agent", hint: "recommended" },
	{ id: "ps", label: "ps1", cmd: "irm https://omp.sh/install.ps1 | iex", hint: "Windows" },
	{ id: "mise", label: "mise", cmd: "mise use -g github:can1357/oh-my-pi", hint: "pinned versions" },
];

export function InstallBlock({ className = "" }: { className?: string }) {
	const [active, setActive] = useState<string>(tabs[0]!.id);
	const [copied, setCopied] = useState(false);
	const tab = tabs.find(t => t.id === active) ?? tabs[0]!;

	return (
		<div className={`group relative ${className}`}>
			<div role="tablist" aria-label="Install method" className="flex flex-wrap items-center gap-1 mb-2.5">
				{tabs.map(t => {
					const selected = t.id === active;
					return (
						<button
							key={t.id}
							role="tab"
							aria-selected={selected}
							onClick={() => setActive(t.id)}
							className={`px-2.5 py-1 text-[11px] uppercase tracking-[0.22em] mono-fig transition ${
								selected
									? "text-[var(--fg)] border-b border-[var(--accent)]"
									: "text-[var(--fg-faint)] hover:text-[var(--fg-dim)] border-b border-transparent"
							}`}
						>
							{t.label}
						</button>
					);
				})}
				{tab.hint && (
					<span className="ml-auto text-[10px] uppercase tracking-[0.22em] text-[var(--fg-faint)]">
						{tab.hint}
					</span>
				)}
			</div>

			<div className="relative flex items-stretch border hairline bg-[var(--bg-elev)]">
				<span aria-hidden className="select-none px-3 py-3.5 text-[var(--accent)] terminal border-r hairline">
					$
				</span>
				<code className="flex-1 px-3 py-3.5 terminal text-[var(--fg)] overflow-x-auto whitespace-nowrap min-w-0">
					{tab.cmd}
				</code>
				<button
					type="button"
					onClick={async () => {
						await navigator.clipboard.writeText(tab.cmd);
						setCopied(true);
						window.setTimeout(() => setCopied(false), 1400);
					}}
					className="shrink-0 px-3.5 text-[11px] uppercase tracking-[0.22em] text-[var(--fg-dim)] hover:text-[var(--fg)] border-l hairline transition relative"
					aria-label={`Copy install command for ${tab.label}`}
				>
					<span className={copied ? "opacity-0" : "opacity-100 transition"}>copy</span>
					<span
						aria-hidden
						className={`absolute inset-0 flex items-center justify-center text-[var(--accent-2)] transition ${
							copied ? "opacity-100" : "opacity-0"
						}`}
					>
						✓ copied
					</span>
				</button>
			</div>
		</div>
	);
}
