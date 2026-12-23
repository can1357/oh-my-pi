import { useSyncExternalStore } from "react";
import { InstallBlock } from "./InstallBlock";
import { type Channel, TransmissionGrid } from "./Transmissions";
import { WorksWith } from "./WorksWith";

/** The user agent never changes within a page, so there is nothing to subscribe to. */
const staticSubscribe = () => () => {};

/**
 * Whether the visitor's browser reports Windows. False on the server so the
 * prerendered HTML omits Windows-only copy and hydration reveals it.
 */
function useIsWindows() {
	return useSyncExternalStore(
		staticSubscribe,
		() => navigator.userAgent.includes("Windows"),
		() => false,
	);
}

/**
 * Product content anchored to the lower-left of the void, mirroring the
 * stencil.so lockup position: eyebrow, headline, one sentence, install row.
 * The top-right stays empty for the limb art.
 */
export function Hero({ channel, onTune }: { channel: Channel | null; onTune: (next: Channel | null) => void }) {
	const windows = useIsWindows();
	return (
		<section id="top" className="relative flex-1 flex flex-col justify-start lg:justify-center pt-28 pb-20 lg:pb-24">
			<div className="mx-auto w-full max-w-[1280px] px-5 sm:px-8 lg:pl-40">
				<div className="max-w-[640px]">
					<p className="sunray mono-fig mb-5 w-fit text-[11px] uppercase tracking-[0.24em]">omp², soon!</p>
					<h1 className="display text-[clamp(2.4rem,1.2rem+3.8vw,4.4rem)] font-medium leading-[0.98]">
						A coding <span className="whitespace-nowrap">agent</span>
						<br />
						<span className="text-[var(--fg-dim)]">with the</span>
						<br />
						<span className="whitespace-nowrap text-[var(--accent)]">
							IDE wired in<span className="text-[var(--fg)]">.</span>
						</span>
					</h1>

					<p className="mt-6 max-w-[46ch] text-[var(--fg-dim)] text-[clamp(0.98rem,0.92rem+0.3vw,1.08rem)] leading-relaxed">
						An agentic harness with all you need built in, powered by a native Rust core, with every tool tuned
						against real sessions.
						{windows && (
							<span className="block text-[var(--fg)]">
								Windows-native, skip the <s>WSL.</s>
							</span>
						)}
					</p>

					<div className="mt-8">
						<InstallBlock />
					</div>
					<WorksWith className="mt-7" />
					<div className="mt-6">
						<TransmissionGrid mobile channel={channel} onTune={onTune} />
					</div>
				</div>
			</div>
		</section>
	);
}
