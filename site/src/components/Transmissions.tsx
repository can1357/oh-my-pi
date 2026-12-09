import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react";

/** Where the captures live; `bun run clips:upload` pushes them from the gitignored `site/clips`. */
const CLIPS_URL = "https://cdn.stencil.so/omp/clips";

/** One tunable capture: an mp4 + poster pair at `${CLIPS_URL}/<id>.*`. */
export type Channel = {
	id: string;
	label: string;
	caption: string;
	icon: IconName;
};

type IconName = "debug" | "rules" | "agents" | "advisor" | "collab" | "web" | "conflict" | "codemod";

/** Grid roster — real sessions captured straight from the omp TUI via vhs. */
export const channels: ReadonlyArray<Channel> = [
	{ id: "dap", label: "debugger", caption: "lldb-dap attached to a segfaulting binary", icon: "debug" },
	{ id: "ttsr", label: "stream rules", caption: "a rule aborts the stream and retries in place", icon: "rules" },
	{ id: "irc", label: "subagents", caption: "two workers fan out and return typed results", icon: "agents" },
	{ id: "advisor", label: "advisor", caption: "a second model files a concern inline", icon: "advisor" },
	{ id: "collab", label: "collab", caption: "a sealed session join link and QR", icon: "collab" },
	{ id: "web", label: "web", caption: "web_search finds, read extracts", icon: "web" },
	{
		id: "conflict",
		label: "conflict resolution",
		caption: "a merge conflict resolved at conflict://1",
		icon: "conflict",
	},
	{ id: "codemod", label: "codemod", caption: "ast_edit stages, resolve applies atomically", icon: "codemod" },
];

/** Full-viewport session playback, shown while a channel is tuned. */
export function TransmissionFeed({
	channel,
	onDismiss,
	onTune,
}: {
	channel: Channel | null;
	onDismiss: () => void;
	onTune: (next: Channel) => void;
}) {
	/* matchMedia is browser-only: subscribe externally so SSR renders the
	   motion variant (server snapshot false) and the client tracks
	   preference changes without a render-phase read. */
	const still = useSyncExternalStore(
		notify => {
			const query = window.matchMedia("(prefers-reduced-motion: reduce)");
			query.addEventListener("change", notify);
			return () => query.removeEventListener("change", notify);
		},
		() => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
		() => false,
	);
	const touchStart = useRef<number | null>(null);
	const swiped = useRef(false);

	const tuneFromSwipe = (endX: number) => {
		if (touchStart.current === null || !channel) return;
		const distance = endX - touchStart.current;
		touchStart.current = null;
		if (Math.abs(distance) < 48) return;
		swiped.current = true;
		const currentIndex = channels.findIndex(candidate => candidate.id === channel.id);
		const nextIndex = (currentIndex + (distance < 0 ? 1 : -1) + channels.length) % channels.length;
		onTune(channels[nextIndex]);
	};

	return (
		<div
			aria-hidden={channel ? undefined : true}
			onTouchStart={event => {
				touchStart.current = event.touches[0]?.clientX ?? null;
			}}
			onTouchEnd={event => tuneFromSwipe(event.changedTouches[0]?.clientX ?? 0)}
			className={`absolute inset-0 bg-[#050507]/95 transition-opacity duration-300 ${
				channel ? "opacity-100" : "pointer-events-none opacity-0"
			}`}
		>
			{channel &&
				(still ? (
					<img
						src={`${CLIPS_URL}/${channel.id}-poster.webp`}
						alt={channel.caption}
						className="absolute inset-0 h-full w-full object-contain p-[4vmin] pt-20 pb-16 lg:pl-40"
					/>
				) : (
					<video
						key={channel.id}
						src={`${CLIPS_URL}/${channel.id}.mp4`}
						poster={`${CLIPS_URL}/${channel.id}-poster.webp`}
						autoPlay
						loop
						muted
						playsInline
						className="absolute inset-0 h-full w-full object-contain p-[4vmin] pt-20 pb-16 lg:pl-40"
					/>
				))}
			<span
				aria-hidden
				className="absolute inset-0 opacity-35 [background:repeating-linear-gradient(to_bottom,rgba(0,0,0,0.4)_0_1px,transparent_1px_3px)]"
			/>
			{channel && (
				<p className="mono-fig absolute right-5 top-20 z-20 border hairline bg-[#050507]/90 px-2.5 py-1.5 text-[10px] uppercase tracking-[0.22em] text-[var(--fg-dim)]">
					<span className="text-[var(--accent-2)]">live</span> · {channel.label}
				</p>
			)}
			{channel && (
				<button
					type="button"
					aria-label="Close session preview"
					onClick={() => {
						if (!swiped.current) onDismiss();
						swiped.current = false;
					}}
					className="absolute inset-0 z-10 cursor-pointer"
				/>
			)}
		</div>
	);
}

/**
 * Eight real-session icons. Desktop hover uses the left dock as a tuner;
 * mobile retains a tap-to-toggle grid because hover is unavailable.
 */
export function TransmissionGrid({
	channel,
	onTune,
	mobile = false,
}: {
	channel: Channel | null;
	onTune: (next: Channel | null) => void;
	mobile?: boolean;
}) {
	useEffect(() => {
		if (!channel) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") onTune(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [channel, onTune]);

	return mobile ? (
		<div className={`relative z-10 lg:hidden ${channel ? "hidden" : ""}`}>
			<ChannelCells channel={channel} onTune={onTune} />
		</div>
	) : (
		<div className="absolute left-5 top-1/2 z-10 hidden -translate-y-1/2 lg:block" onMouseLeave={() => onTune(null)}>
			<ChannelCells channel={channel} onTune={onTune} hover />
		</div>
	);
}

function ChannelCells({
	channel,
	onTune,
	hover = false,
}: {
	channel: Channel | null;
	onTune: (next: Channel | null) => void;
	hover?: boolean;
}) {
	return (
		<div className="grid w-fit grid-cols-4 gap-px border hairline bg-[var(--rule)] sm:grid-cols-8 lg:grid-cols-1">
			{channels.map((channelOption, index) => {
				const active = channel?.id === channelOption.id;
				return (
					<button
						key={channelOption.id}
						type="button"
						aria-label={channelOption.label}
						aria-pressed={active}
						onClick={() => !hover && onTune(active ? null : channelOption)}
						onFocus={() => onTune(channelOption)}
						onBlur={() => hover && onTune(null)}
						onMouseEnter={() => hover && onTune(channelOption)}
						className={`relative grid h-12 w-12 cursor-pointer place-items-center bg-[#050507] transition-colors sm:h-14 sm:w-14 ${
							active ? "text-[var(--accent-2)]" : "text-[var(--fg-faint)] hover:text-[var(--fg)]"
						}`}
					>
						<ChannelIcon name={channelOption.icon} />
						<span className="mono-fig absolute bottom-1 right-1 text-[8px] tracking-[0.1em] opacity-55">
							{active ? "▸" : String(index + 1).padStart(2, "0")}
						</span>
						{active && <span aria-hidden className="absolute inset-0 ring-1 ring-[var(--accent-2)] ring-inset" />}
					</button>
				);
			})}
		</div>
	);
}

function ChannelIcon({ name }: { name: IconName }) {
	const paths: Record<IconName, ReactNode> = {
		debug: (
			<>
				<circle cx="12" cy="12" r="5" />
				<path d="M12 2v4m0 12v4M2 12h4m12 0h4" />
			</>
		),
		rules: (
			<>
				<path d="M4 5h16M4 12h11M4 19h16" />
				<circle cx="17" cy="12" r="2" />
			</>
		),
		agents: (
			<>
				<circle cx="8" cy="8" r="3" />
				<circle cx="16" cy="16" r="3" />
				<path d="m10 10 4 4M5 18c0-2 1.5-3 3-3m8-6c1.5 0 3 1 3 3" />
			</>
		),
		advisor: (
			<>
				<path d="M12 3 4 7v5c0 5 3.4 8 8 9 4.6-1 8-4 8-9V7l-8-4Z" />
				<path d="m9 12 2 2 4-4" />
			</>
		),
		collab: (
			<>
				<circle cx="8" cy="10" r="3" />
				<circle cx="17" cy="9" r="2" />
				<path d="M3 20c.5-3.5 2.3-5 5-5s4.5 1.5 5 5m0-4c2.8-.2 4.5 1 5 3" />
			</>
		),
		web: (
			<>
				<circle cx="12" cy="12" r="9" />
				<path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" />
			</>
		),
		conflict: (
			<>
				<path d="M8 3v7a4 4 0 0 0 8 0V3M8 21v-3a4 4 0 0 1 8 0v3" />
				<circle cx="8" cy="3" r="2" />
				<circle cx="16" cy="21" r="2" />
			</>
		),
		codemod: (
			<>
				<path d="M5 5h6v6H5zM13 13h6v6h-6zM11 8h2m-7 5v-2m2 2h3m2-2v2" />
			</>
		),
	};
	return (
		<svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="h-5 w-5">
			{paths[name]}
		</svg>
	);
}
