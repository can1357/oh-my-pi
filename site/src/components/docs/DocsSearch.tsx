import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

/* ---------------------------------------------------------------- *
 *  Docs search palette. Fetches /docs-search.json (written by
 *  scripts/prerender.ts at build time) on first open, filters it
 *  client-side, and deep-links to the heading anchors the MDX build
 *  already emits. Square corners, hairlines, mono microlabels per
 *  the Cyanotype rules; no decorative motion.
 * ---------------------------------------------------------------- */

/** One searchable unit: a page (no heading) or a section under an h2/h3. */
type SearchRecord = {
	/** Page slug appended to /docs ("" = docs index). */
	p: string;
	/** Sidebar group. */
	g: string;
	/** Page title. */
	t: string;
	/** Section heading text. */
	h?: string;
	/** Heading anchor id from the rehype headingIds plugin. */
	a?: string;
	/** Section body text. */
	x?: string;
};

let indexPromise: Promise<SearchRecord[]> | null = null;

/** Fetch once per session; a failure resets the cache so a reopen can retry. */
function loadIndex(): Promise<SearchRecord[]> {
	if (!indexPromise) {
		// Any failure (HTTP status or network) clears the cache, so Retry and a
		// reopen both get a fresh fetch.
		indexPromise = fetch("/docs-search.json")
			.then(res => {
				if (!res.ok) throw new Error(`search index ${res.status}`);
				return res.json() as Promise<SearchRecord[]>;
			})
			.catch(error => {
				indexPromise = null;
				throw error;
			});
	}
	return indexPromise;
}

/** All query tokens must hit; title matches rank above heading, heading above body. */
function searchDocs(records: SearchRecord[], query: string): SearchRecord[] {
	const q = query.toLowerCase().trim();
	const tokens = q.split(/\s+/).filter(Boolean);
	if (!tokens.length) return [];
	const hits: Array<{ record: SearchRecord; rank: number }> = [];
	for (const record of records) {
		const title = record.t.toLowerCase();
		const heading = (record.h ?? "").toLowerCase();
		const text = (record.x ?? "").toLowerCase();
		if (!tokens.every(token => title.includes(token) || heading.includes(token) || text.includes(token))) continue;
		// Section records inherit the page title, so only a page-level record may
		// claim a title rank; otherwise every section of a title match outranks
		// a direct heading hit elsewhere.
		const rank = !record.h && title.includes(q) ? 0 : heading.includes(q) ? 1 : 2;
		hits.push({ record, rank });
	}
	// A page-level title hit has no heading of its own, so it must not fill
	// the list ahead of a section whose heading actually matched: cap the
	// title-only block at two slots while any heading match exists.
	const titleOnly = hits.filter(hit => hit.rank === 0 && !hit.record.h);
	const rest = hits.filter(hit => !(hit.rank === 0 && !hit.record.h));
	rest.sort((a, b) => a.rank - b.rank);
	const cap = rest.some(hit => hit.rank <= 1) ? 2 : titleOnly.length;
	return [...titleOnly.slice(0, cap), ...rest]
		.slice(0, 12)
		.map(hit => hit.record);
}

/** Snippet around the first matched token, with an ellipsis only where text was cut. */
function snippet(record: SearchRecord, query: string): string {
	const text = record.x ?? "";
	if (!text) return "";
	const lower = text.toLowerCase();
	const token =
		query
			.toLowerCase()
			.trim()
			.split(/\s+/)
			.find(t => t.length > 0) ?? "";
	const at = token ? lower.indexOf(token) : -1;
	if (at < 0) return text.slice(0, 140);
	const start = Math.max(0, at - 48);
	const end = Math.min(text.length, start + 140);
	return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/** Route a result resolves to: /docs, /docs/<slug>, plus the #anchor when it has one. */
function hrefFor(record: SearchRecord): string {
	const base = record.p ? `/docs/${record.p}` : "/docs";
	return record.a ? `${base}#${record.a}` : base;
}

/** Small square launcher shown above the sidebar. */
export function DocsSearchButton({ onOpen }: { onOpen: () => void }) {
	return (
		<button
			type="button"
			onClick={onOpen}
			className="mb-6 flex w-full items-center justify-between gap-3 border hairline px-3 py-2 text-left text-[12px] text-[var(--fg-dim)] hover:border-[var(--rule-strong)] hover:text-[var(--fg)] transition"
		>
			<span>Search docs</span>
			<span className="mono-fig text-[10px] uppercase tracking-[0.22em] text-[var(--fg-faint)]">⌘K</span>
		</button>
	);
}

/** Modal palette: ⌘K/Ctrl+K or `/` opens, arrows move, Enter navigates, Esc closes. */
export function DocsSearch({ open, onClose }: { open: boolean; onClose: () => void }) {
	const navigate = useNavigate();
	const [query, setQuery] = useState("");
	const [records, setRecords] = useState<SearchRecord[] | null>(null);
	const [failed, setFailed] = useState(false);
	const [active, setActive] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const dialogRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLUListElement>(null);
	const results = useMemo(() => (records ? searchDocs(records, query) : []), [records, query]);

	useEffect(() => {
		if (!open) return;
		// Dismissal returns focus to whatever hosted the palette when it opened.
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		inputRef.current?.focus();
		if (!records) {
			loadIndex()
				.then(res => {
					setFailed(false);
					setRecords(res);
				})
				.catch(() => setFailed(true));
		}
		return () => {
			opener?.focus();
		};
	}, [open, records]);

	useEffect(() => {
		if (!open) return;
		const item = listRef.current?.children[Math.min(active, Math.max(results.length - 1, 0))];
		if (item instanceof Element) item.scrollIntoView({ block: "nearest" });
	}, [active, open, results]);

	const retryIndex = () => {
		setFailed(false);
		loadIndex()
			.then(res => {
				setFailed(false);
				setRecords(res);
			})
			.catch(() => setFailed(true));
	};

	/* Close resets the query, so a later open starts clean (event-driven, not in an effect). */
	const close = () => {
		setQuery("");
		setActive(0);
		onClose();
	};

	/* Tab stays inside the dialog (aria-modal does not trap focus), and Escape
	   works wherever focus is inside it. */
	const trapKeys = (e: React.KeyboardEvent) => {
		if (e.key === "Escape") {
			e.preventDefault();
			close();
			return;
		}
		if (e.key !== "Tab") return;
		const dialog = dialogRef.current;
		const focusables = dialog
			? Array.from(
					dialog.querySelectorAll<HTMLElement>("input, button, [href], [tabindex]:not([tabindex='-1'])"),
				).filter(el => !el.hasAttribute("disabled"))
			: [];
		if (!focusables.length) {
			e.preventDefault();
			inputRef.current?.focus();
			return;
		}
		const first = focusables[0];
		const last = focusables[focusables.length - 1];
		const current = document.activeElement;
		const inside = current !== null && dialog?.contains(current) === true;
		if (e.shiftKey && (!inside || current === first)) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && (!inside || current === last)) {
			e.preventDefault();
			first.focus();
		}
	};

	const go = (record: SearchRecord) => {
		close();
		navigate(hrefFor(record));
	};

	const activeIndex = Math.min(active, Math.max(results.length - 1, 0));

	if (!open) return null;

	return (
		<div
			className="fixed inset-0 z-50 bg-black/75 flex items-start justify-center px-4 pt-[12vh]"
			onClick={close}
			role="presentation"
		>
			<div
				ref={dialogRef}
				role="dialog"
				aria-modal="true"
				aria-label="Search docs"
				className="w-full max-w-[620px] border hairline bg-[var(--ink-2)]"
				onKeyDown={trapKeys}
				onClick={e => e.stopPropagation()}
			>
				<div className="flex items-center gap-3 border-b hairline px-4 py-3">
					<span className="mono-fig text-[10px] uppercase tracking-[0.24em] text-[var(--accent)]">search</span>
					<input
						ref={inputRef}
						value={query}
						onChange={e => setQuery(e.target.value)}
						onKeyDown={e => {
							if (e.key === "Escape") {
								close();
							} else if (e.key === "ArrowDown") {
								e.preventDefault();
								setActive(i => Math.min(i + 1, Math.max(results.length - 1, 0)));
							} else if (e.key === "ArrowUp") {
								e.preventDefault();
								setActive(i => Math.max(i - 1, 0));
							} else if (e.key === "Enter" && results[activeIndex]) {
								e.preventDefault();
								go(results[activeIndex]);
							}
						}}
						placeholder="Search the docs…"
						aria-label="Search the docs"
						className="w-full bg-transparent text-[14px] text-[var(--fg)] outline-none placeholder:text-[var(--fg-faint)]"
					/>
					<span className="mono-fig text-[10px] uppercase tracking-[0.22em] text-[var(--fg-faint)]">esc</span>
				</div>
				{failed && (
					<div className="px-4 py-6 text-[13px] text-[var(--fg-dim)]">
						Search index unavailable — it is generated by the production build.
						<button
							type="button"
							onClick={retryIndex}
							className="ml-2 underline text-[var(--accent)] hover:text-[var(--fg)]"
						>
							Retry
						</button>
					</div>
				)}
				{!failed && !records && (
					<div className="px-4 py-6 mono-fig text-[10px] uppercase tracking-[0.22em] text-[var(--fg-faint)]">
						loading…
					</div>
				)}
				{!failed && records && !query.trim() && (
					<div className="px-4 py-6 mono-fig text-[10px] uppercase tracking-[0.22em] text-[var(--fg-faint)]">
						{records.length ? `${new Set(records.map(r => r.p)).size} pages · type to search` : "no entries"}
					</div>
				)}
				{!failed && records && query.trim() && results.length === 0 && (
					<div className="px-4 py-6 text-[13px] text-[var(--fg-dim)]">No matches for “{query.trim()}”.</div>
				)}
				{results.length > 0 && (
					<ul ref={listRef} className="max-h-[55vh] overflow-y-auto">
						{results.map((record, i) => (
							<li key={`${record.p}-${record.a ?? ""}`} className="border-b hairline last:border-b-0">
								<button
									type="button"
									onMouseEnter={() => setActive(i)}
									onClick={() => go(record)}
									className={`block w-full px-4 py-3 text-left transition ${
										i === activeIndex ? "bg-[var(--ink-3)]" : ""
									}`}
								>
									<div className="flex items-baseline justify-between gap-3">
										<span className="text-[13.5px] text-[var(--fg)]">{record.t}</span>
										<span className="mono-fig text-[10px] uppercase tracking-[0.22em] text-[var(--fg-faint)]">
											{record.g}
										</span>
									</div>
									{record.h && <div className="mt-1 text-[12px] text-[var(--accent-2)]">{record.h}</div>}
									{record.x && (
										<div className="mt-1 text-[12px] leading-[1.5] text-[var(--fg-dim)]">
											{snippet(record, query)}
										</div>
									)}
								</button>
							</li>
						))}
					</ul>
				)}
			</div>
		</div>
	);
}
