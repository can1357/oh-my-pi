/** Vertical sprite strips for the arrow and its press ring. Each cell has the same hotspot. */
const BLADE = [
	"##",
	"###",
	"####",
	"######",
	"#######",
	"########",
	"##########",
	"###########",
	"############",
	"##############",
	"###############",
	"################",
	"##################",
	"##########",
	"##########",
	"#####.#####",
	"####..#####",
	"###....#####",
	"#......#####",
	"........#####",
	"........#####",
	".........#####",
];
// Two clear rows between poses keep Chrome from sampling the next tip at fractional zoom.
const ARROW_STRIDE = 26;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const FILL = ["#ffb46e", "#ff929c", "#ff7bef"];
const HEAT = ["#ffbd71", "#ffa568", "#ff8d85", "#ff829d", "#ff78bd", "#ff79e6"];
const SHADOW = ["#c65a32", "#b73c62", "#b83e8d", "#7e357d"];
const TICKS = [HEAT[0], HEAT[4], HEAT[5]];
const ORBIT = HEAT.map((color, i) => `color-mix(in srgb, ${color} 75%, ${SHADOW[Math.round((i * 3) / 5)]})`);

function shade(u: number, v: number): string {
	const s = Math.max(0, Math.min(1, (u + 0.214 * v - 3.4) / 14.6));
	const i = s < 0.52 ? 0 : 1;
	const weight = i === 0 ? 1 - s / 0.52 : (1 - s) / 0.48;
	return `color-mix(in srgb, ${FILL[i]} ${weight * 100}%, ${FILL[i + 1]})`;
}

/** Five poses, each with a one-pixel outline around an 18×22 face. The tip stays at (1, 1). */
export function paintArrow(canvas: HTMLCanvasElement): void {
	canvas.width = 20;
	canvas.height = 24 + 4 * ARROW_STRIDE;
	const ctx = canvas.getContext("2d");
	if (!ctx) return;
	for (let press = 0; press <= 4; press++) {
		const scale = 1 - (0.13 * press) / 4;
		const w = Math.round(18 * scale);
		const h = Math.round(22 * scale);
		const mask = new Set<number>();
		for (const [y, row] of BLADE.entries()) {
			for (let x = 0; x < row.length; x++) {
				if (row[x] === "#") mask.add(Math.round((y * (h - 1)) / 21) * w + Math.round((x * (w - 1)) / 17));
			}
		}
		// Outline after compression: shrinking an outlined bitmap drops whole edges at 1×.
		ctx.fillStyle = "#110d18";
		for (const i of mask) ctx.fillRect(i % w, Math.floor(i / w), 3, 3);
		for (const i of mask) {
			const x = i % w;
			const y = Math.floor(i / w);
			// Keep the fill front on the original grid while the silhouette compresses.
			const u = (17 * x) / (w - 1);
			const v = (21 * y) / (h - 1);
			const front = v + 0.71 * u - 0.018 * u * u - 16.55 + 1.2 * press;
			const grain = (BAYER[(x & 3) + (y & 3) * 4] + 0.5) / 16;
			ctx.fillStyle = front + (0.5 - grain) * 8 >= 0 ? shade(u, v) : "#fffaf2";
			ctx.fillRect(x + 1, y + 1, 1, 1);
		}
		ctx.translate(0, ARROW_STRIDE);
	}
}

/** The corona expands about the contact point. Its three ticks shorten into the ring itself. */
function corona(ctx: CanvasRenderingContext2D, t: number): void {
	const r = 4 + 10 * (1 - (1 - t) ** 3);
	const glow = ctx.createRadialGradient(0, 0, r - 3, 0, 0, r + 3);
	glow.addColorStop(0, "#ff852c00");
	glow.addColorStop(0.5, "#ff765983");
	glow.addColorStop(1, "#ff76b900");
	ctx.fillStyle = glow;
	ctx.fillRect(-18, -18, 36, 36);
	const radius = Math.round(r);
	for (let i = 0; i < 36; i++) {
		if (i % 9 === 0 || (i % 2 && i / 37 < t)) continue;
		const angle = (i * Math.PI) / 18;
		const d = radius + (i % 3 === 1 ? 1 : 0);
		const x = Math.round(Math.cos(angle) * d);
		const y = Math.round(Math.sin(angle) * d);
		const s = Math.max(0, Math.min(1, (x + 9 + (y + 5) * 0.18) / 19));
		ctx.fillStyle = ORBIT[Math.round(s * (ORBIT.length - 1))];
		ctx.fillRect(x, y, 1, 1);
		if (i % 3 === 1) ctx.fillRect(Math.round((d + 2) * Math.cos(angle)), Math.round((d + 2) * Math.sin(angle)), 1, 1);
	}
	const length = Math.round(3 * (1 - t)) + 1;
	const top = -radius - Math.ceil(length / 2);
	ctx.rotate(Math.PI);
	for (const [i, color] of TICKS.entries()) {
		ctx.rotate(Math.PI / 2);
		ctx.fillStyle = color;
		ctx.fillRect(-1, top, 2, length);
		ctx.fillStyle = SHADOW[i];
		ctx.fillRect(-1, top, 2, 1);
		if (t < 0.52) {
			ctx.fillStyle = "#fff3d6";
			ctx.fillRect(-1, top + length - 1, 2, 1);
		}
	}
}

/** One 36×36 cell per step of the ring animation, including its endpoints. */
export function paintRing(canvas: HTMLCanvasElement): void {
	canvas.width = 36;
	canvas.height = 36 * 25;
	const ctx = canvas.getContext("2d");
	if (!ctx) return;
	for (let frame = 0; frame <= 24; frame++) {
		ctx.setTransform(1, 0, 0, 1, 18, 18 + frame * 36);
		corona(ctx, frame / 24);
	}
}
