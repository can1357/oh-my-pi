import { useEffect, useRef } from "react";
import type { Stencil } from "../gen/poster";
import { drawPoster } from "../poster/still";

/* Same internal-resolution budget the stencil.so renderer uses. */
const FULL_PIXEL_BUDGET = 2_200_000;

/**
 * The stencil.so landing artwork: the animated WebGPU eclipse with a
 * synchronous CPU-painted fallback, ported from `@stencil-hq/ui`'s Poster.
 *
 * Two stacked canvases: the CPU still (`poster/still.ts`, bit-exact frame 0)
 * stays visible while wasm boots — and permanently when WebGPU is missing —
 * then hides once the wasm renderer presents. Honors reduced motion. Place
 * inside a positioned, sized ancestor.
 */
export function Poster({ className = "", hue = 0 }: { className?: string; hue?: number }) {
	const containerRef = useRef<HTMLDivElement>(null);
	const posterRef = useRef<HTMLCanvasElement>(null);
	const fieldRef = useRef<HTMLCanvasElement>(null);

	useEffect(() => {
		const container = containerRef.current;
		const posterCanvas = posterRef.current;
		const fieldCanvas = fieldRef.current;
		if (!container || !posterCanvas || !fieldCanvas) return;

		const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
		let renderer: Stencil | undefined;
		let animationFrame: number | undefined;
		let resizeFrame: number | undefined;
		let timelineOrigin: number | undefined;
		let currentTime = 0;
		let disposed = false;
		let released = false;

		const internalSize = () => {
			const bounds = container.getBoundingClientRect();
			const cssWidth = Math.max(320, bounds.width);
			const cssHeight = Math.max(240, bounds.height);
			const deviceScale = Math.max(1, window.devicePixelRatio || 1);
			const budgetScale = Math.sqrt(FULL_PIXEL_BUDGET / (cssWidth * cssHeight));
			const resolution = Math.max(0.55, Math.min(deviceScale, budgetScale));
			return {
				width: Math.round(cssWidth * resolution),
				height: Math.round(cssHeight * resolution),
			};
		};

		const paintPoster = () => {
			if (!posterCanvas.isConnected) return;
			const { width, height } = internalSize();
			drawPoster(posterCanvas, width, height, hue);
		};

		const stopAnimation = () => {
			if (animationFrame === undefined) return;
			cancelAnimationFrame(animationFrame);
			animationFrame = undefined;
		};

		const releaseRenderer = () => {
			if (!renderer || released) return;
			released = true;
			renderer.free();
			renderer = undefined;
		};

		/* React owns the canvas node, so hide it instead of removing it. */
		const retirePoster = () => {
			requestAnimationFrame(() => {
				requestAnimationFrame(() => {
					if (!disposed) posterCanvas.style.visibility = "hidden";
				});
			});
		};

		const resize = () => {
			if (!renderer) {
				paintPoster();
				return;
			}
			const { width, height } = internalSize();
			renderer.resize(width, height);
			renderer.render(currentTime);
		};

		const queueResize = () => {
			if (resizeFrame !== undefined) return;
			resizeFrame = requestAnimationFrame(() => {
				resizeFrame = undefined;
				resize();
			});
		};

		const draw = (timestamp: number) => {
			if (!renderer || timelineOrigin === undefined) return;
			currentTime = timestamp - timelineOrigin;
			renderer.render(currentTime);
			animationFrame = requestAnimationFrame(draw);
		};

		const startAnimation = () => {
			if (!renderer || animationFrame !== undefined || reducedMotion.matches) return;
			timelineOrigin = performance.now() - currentTime;
			animationFrame = requestAnimationFrame(draw);
		};

		const syncMotionPreference = () => {
			if (!renderer) return;
			if (reducedMotion.matches) {
				stopAnimation();
				renderer.render(currentTime);
			} else {
				startAnimation();
			}
		};

		const onPageHide = () => {
			stopAnimation();
			/* The document is being discarded; freeing here races GPU teardown
			   closures still in flight (wasm memory-OOB on reload). Mark released
			   so no later path frees — the page's wasm memory dies with it. */
			released = true;
		};

		const boot = async () => {
			if (!("gpu" in navigator)) return;
			// Dynamic import: the wasm bundle is ~1.5 MB and only useful once the
			// WebGPU capability check above passes — never load it statically.
			const { default: init, create_stencil } = await import("../gen/poster.js");
			await init();
			if (disposed) return;
			renderer = await create_stencil(fieldCanvas, hue);
			if (disposed) {
				releaseRenderer();
				return;
			}
			resize();
			retirePoster();
			reducedMotion.addEventListener("change", syncMotionPreference);
			window.addEventListener("pagehide", onPageHide, { once: true });
			syncMotionPreference();
		};

		paintPoster();
		window.addEventListener("resize", queueResize, { passive: true });
		/* Defer boot one frame: StrictMode's mount→cleanup→mount would otherwise
		   start two renderers on the same GPUCanvasContext, and freeing the
		   first corrupts the second (intermittent wasm memory-OOB). */
		const bootFrame = requestAnimationFrame(() => {
			void boot().catch(error => {
				releaseRenderer();
				console.error(error);
			});
		});

		return () => {
			disposed = true;
			cancelAnimationFrame(bootFrame);
			stopAnimation();
			if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
			window.removeEventListener("resize", queueResize);
			window.removeEventListener("pagehide", onPageHide);
			reducedMotion.removeEventListener("change", syncMotionPreference);
			releaseRenderer();
		};
	}, [hue]);

	return (
		<div ref={containerRef} className={className} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
			<canvas
				ref={posterRef}
				aria-hidden
				style={{ position: "absolute", inset: 0, width: "100%", height: "100%", imageRendering: "pixelated" }}
			/>
			<canvas
				ref={fieldRef}
				aria-hidden
				style={{ position: "absolute", inset: 0, width: "100%", height: "100%", imageRendering: "pixelated" }}
			/>
		</div>
	);
}
