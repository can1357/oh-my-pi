import { useState } from "react";
import { Footer } from "../components/Footer";
import { Hero } from "../components/Hero";
import { Poster } from "../components/Poster";
import { Seo } from "../components/Seo";
import { type Channel, TransmissionFeed, TransmissionGrid } from "../components/Transmissions";
import { HOME_DESCRIPTION, HOME_OG_DESCRIPTION, HOME_TITLE } from "../seo";

/**
 * The stencil.so landing grammar applied to omp: the real eclipse artwork
 * (vendored renderer) fills the viewport, product content anchors low-left.
 *
 * Two effects shift it into omp's own colorway without touching the engine:
 * a hue rotation (native in the renderer — no CSS filter layer) maps the brand violet mass onto omp magenta and the cyan
 * rim onto iris (the π-mark gradient), and a faint scanline pass reads as
 * terminal phosphor. One viewport on desktop; small screens grow and scroll.
 *
 * The transmissions grid above the footer tunes the void into real omp
 * captures: the feed layer renders over the hero with its own scanline
 * pass; art and type ghost through a near-opaque backdrop.
 */
export function Landing() {
	const [channel, setChannel] = useState<Channel | null>(null);

	return (
		<div className="relative flex min-h-[100svh] flex-col overflow-clip bg-[#09090b]">
			<Seo title={HOME_TITLE} description={HOME_DESCRIPTION} ogDescription={HOME_OG_DESCRIPTION} path="/" />
			<Poster hue={41} className="[transform:scaleY(-1)]" />
			<span
				aria-hidden
				className="absolute inset-0 pointer-events-none opacity-35 [background:repeating-linear-gradient(to_bottom,rgba(0,0,0,0.4)_0_1px,transparent_1px_3px)]"
			/>
			<Hero channel={channel} onTune={setChannel} />
			<TransmissionFeed channel={channel} onDismiss={() => setChannel(null)} onTune={setChannel} />
			<TransmissionGrid channel={channel} onTune={setChannel} />
			<Footer />
		</div>
	);
}
