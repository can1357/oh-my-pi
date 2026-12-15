import { useEffect, useRef } from "react";
import { PiMark } from "../components/PiMark";
import { StencilMark } from "../components/StencilMark";
import { drawPoster } from "../poster/still";

/**
 * Dev-only 1200×630 social card, screenshotted into `public/og-image.png`.
 * Reuses the landing grammar verbatim: the CPU eclipse still at hue 41
 * flipped so the limb rises bottom-right, the scanline pass, and the hero
 * stack low-left. Visit `/og` in dev and capture at device scale 2.
 */
export function OgCard() {
	const canvasRef = useRef<HTMLCanvasElement>(null);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (canvas) drawPoster(canvas, 2400, 1260, 41);
	}, []);

	return (
		<div id="og-card" className="relative overflow-hidden bg-[#09090b]" style={{ width: 1200, height: 630 }}>
			<canvas ref={canvasRef} aria-hidden className="absolute inset-0 h-full w-full [transform:scaleY(-1)]" />
			<span
				aria-hidden
				className="absolute inset-0 opacity-35 [background:repeating-linear-gradient(to_bottom,rgba(0,0,0,0.4)_0_1px,transparent_1px_3px)]"
			/>

			<div className="absolute inset-0 flex flex-col justify-between px-16 py-12">
				<div className="flex items-center gap-3 text-[var(--fg)]">
					<PiMark size={30} />
					<span className="font-brand text-[21px] font-bold tracking-tight">omp</span>
				</div>

				<div className="max-w-[780px]">
					<p className="mono-fig mb-5 w-fit font-mono text-[15px] uppercase tracking-[0.24em] text-[var(--accent-2)]">
						omp², soon!
					</p>
					<h1 className="display text-[86px] font-medium leading-[0.98]">
						A coding agent
						<br />
						<span className="text-[var(--fg-dim)]">with the</span>
						<br />
						<span className="text-[var(--accent)]">
							IDE wired in<span className="text-[var(--fg)]">.</span>
						</span>
					</h1>
					<p className="mt-6 max-w-[52ch]  text-[20px] leading-relaxed text-[var(--fg-dim)]">
						An agentic harness with all you need built in, powered by a native Rust core.
						<span className="block text-[var(--fg)]">
							Windows-native, skip the <s>WSL.</s>
						</span>
					</p>
				</div>

				<div className="flex items-end justify-between gap-8">
					<div className="flex w-fit items-stretch border hairline bg-[#09090b]/80">
						<span aria-hidden className="terminal border-r hairline px-4 py-3.5 text-[16px] text-[var(--accent)]">
							$
						</span>
						<code className="terminal whitespace-nowrap px-4 py-3.5 text-[16px] text-[var(--fg)]">
							curl -fsSL https://omp.sh/install | sh
						</code>
					</div>
					<div className="flex items-center gap-2.5 border hairline bg-[#09090b]/70 px-4 py-2.5 text-[var(--fg)]">
						<StencilMark size={22} />
						<span className="font-brand text-[15px] font-semibold tracking-tight">Stencil</span>
					</div>
				</div>
			</div>
		</div>
	);
}
