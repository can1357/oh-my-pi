// Synchronous CPU poster: a bit-exact mirror of shader.wgsl at t = 0.
//
// Painted blocking at module start so the page always shows the artwork —
// before the wasm renderer boots, and permanently when WebGPU is missing.
// Uses the same hash_u32 counter hashes, seeds, geometry, and pass order
// (field, particles, grade) as the shader, so swapping in the first GPU
// frame is invisible. Constants must stay in sync with crate/src/lib.rs
// (RIM_* caps, write_scene) and crate/src/shader.wgsl.

type Color = readonly [number, number, number];

const SKY: Color = [56, 189, 248];
const VIOLET: Color = [192, 132, 252];
const PLUM: Color = [70, 15, 85];
const SILVER: Color = [250, 250, 252];
const BLACK: Color = [9, 9, 11];
const TAU = Math.PI * 2;
const MAX_PARTICLES = 30000;
/** CSS/SVG `hue-rotate` matrix applied to the palette, clamped to 0..255.
    Grays (grain, grade speckle) are hue-invariant, so rotating the palette
    equals filtering the finished frame. Mirror of lib.rs `rotated_palette`. */
function rotatePalette(hueDeg: number): {
	sky: Color;
	violet: Color;
	plum: Color;
	silver: Color;
	black: Color;
} {
	const rad = (hueDeg * Math.PI) / 180;
	const cos = Math.cos(rad);
	const sin = Math.sin(rad);
	const m: readonly [Color, Color, Color] = [
		[0.213 + cos * 0.787 - sin * 0.213, 0.715 - cos * 0.715 - sin * 0.715, 0.072 - cos * 0.072 + sin * 0.928],
		[0.213 - cos * 0.213 + sin * 0.143, 0.715 + cos * 0.285 + sin * 0.14, 0.072 - cos * 0.072 - sin * 0.283],
		[0.213 - cos * 0.213 - sin * 0.787, 0.715 - cos * 0.715 + sin * 0.715, 0.072 + cos * 0.928 + sin * 0.072],
	] as const;
	const dot = (row: Color, c: Color) => Math.min(255, Math.max(0, row[0] * c[0] + row[1] * c[1] + row[2] * c[2]));
	const rotate = (c: Color): Color => [dot(m[0], c), dot(m[1], c), dot(m[2], c)];
	return {
		sky: rotate(SKY),
		violet: rotate(VIOLET),
		plum: rotate(PLUM),
		silver: rotate(SILVER),
		black: rotate(BLACK),
	};
}

// mirror of shader.wgsl hash_u32 (u32 arithmetic via imul/>>>)
function hashU32(value: number): number {
	let v = value >>> 0;
	v = Math.imul(v ^ (v >>> 16), 0x7feb352d);
	v = Math.imul(v ^ (v >>> 15), 0x846ca68b);
	return (v ^ (v >>> 16)) >>> 0;
}

function random01(value: number): number {
	return (hashU32(value) >>> 8) / 16777216;
}

// mirror of lib.rs write_scene (capped rim anchors) + visible_arc
function geometry(
	width: number,
	height: number,
): {
	scale: number;
	centerX: number;
	centerY: number;
	radius: number;
	thetaMin: number;
	thetaMax: number;
} {
	const scale = Math.min(2, Math.max(0.5, Math.sqrt((width * height) / (1920 * 1080))));
	const legacyCx = -724 * scale + (width - 1920 * scale) * 0.4;
	const legacyCy = 2000 * scale;
	const legacyR = 2500 * scale;
	const legacyTopX = legacyCx + Math.sqrt(legacyR * legacyR - legacyCy * legacyCy);
	const edgeDx = width - legacyCx;
	const legacyRightY = legacyR > edgeDx ? legacyCy - Math.sqrt(legacyR * legacyR - edgeDx * edgeDx) : Infinity;
	const p1x = Math.min(legacyTopX, width * 0.405);
	const p2y = Math.min(legacyRightY, height * 0.585);
	const dx = width - p1x;
	const dy = p2y;
	const chord = Math.hypot(dx, dy);
	const sagitta = chord * 0.062;
	const radius = (chord * chord) / (8 * sagitta) + sagitta * 0.5;
	const centerX = (p1x + width) * 0.5 - (dy / chord) * (radius - sagitta);
	const centerY = p2y * 0.5 + (dx / chord) * (radius - sagitta);

	let thetaMin = Infinity;
	let thetaMax = -Infinity;
	for (let step = 0; step <= 32; step++) {
		const ratio = step / 32;
		for (const [x, y] of [
			[width * ratio, 0],
			[width * ratio, height],
			[0, height * ratio],
			[width, height * ratio],
		] as const) {
			const theta = Math.atan2(y - centerY, x - centerX);
			if (theta < thetaMin) thetaMin = theta;
			if (theta > thetaMax) thetaMax = theta;
		}
	}
	return { scale, centerX, centerY, radius, thetaMin: thetaMin - 0.04, thetaMax: thetaMax + 0.04 };
}

/**
 * Renders the settled still (frame 0) into `target` at the given internal
 * pixel size. Called by main.js before wasm init and on pre-boot resizes.
 * `hueDeg` rotates the palette exactly like the wasm renderer's `hue_deg`.
 */
export function drawPoster(target: HTMLCanvasElement, width: number, height: number, hueDeg = 0): void {
	target.width = width;
	target.height = height;
	const pal = rotatePalette(hueDeg);
	const { scale, centerX, centerY, radius, thetaMin, thetaMax } = geometry(width, height);
	const glimmerK = (TAU * 2.2) / (thetaMax - thetaMin);
	const dustDepth = 500 * scale;
	const particleCount = Math.min(
		MAX_PARTICLES,
		Math.round(0.1 * 0.25 * (thetaMax - thetaMin) * (radius - dustDepth / 2) * dustDepth * 0.25),
	);

	const ctx = target.getContext("2d");
	if (!ctx) return;
	const img = ctx.createImageData(width, height);
	const d = img.data;
	const halfW = width / 2;
	const halfH = height / 2;
	const vigR = 1600 * scale;
	const vignette = (x: number, y: number): number => {
		const n = Math.hypot(x - halfW, y - halfH) / vigR;
		const f = 1 - n * n * n;
		return f > 0.2 ? f : 0.2;
	};

	// field pass, cell overlay first (one roll per 2x2 cell, like the shader)
	const cols = Math.ceil(width / 2);
	const rows = Math.ceil(height / 2);
	const cellCol = new Float32Array(cols * rows * 3);
	const cellOn = new Uint8Array(cols * rows);
	const e14 = 14 * scale;
	const e120 = 120 * scale;
	const e600 = 600 * scale;
	const e10 = 10 * scale;
	const e30 = 30 * scale;
	const rim5 = 5 * scale;
	for (let cy = 0; cy < rows; cy++) {
		const y = cy * 2;
		const dy = y - centerY;
		for (let cx = 0; cx < cols; cx++) {
			const x = cx * 2;
			const dx = x - centerX;
			const rim = Math.hypot(dx, dy) - radius;
			if (rim < 0) continue;
			const shade = vignette(x + 1, y + 1);
			let ink = null;
			let m = shade;
			if (rim < rim5) {
				m *= 1 + 0.16 * Math.sin(Math.atan2(dy, dx) * glimmerK);
				ink = pal.sky;
			} else {
				const sky = Math.exp(-rim / e14);
				const violet = Math.exp(-rim / e120) * Math.min(1, rim / e10) * 0.85;
				const plum = Math.exp(-rim / e600) * Math.min(1, rim / e30) * 0.7;
				const total = Math.min(1, sky + violet + plum);
				if (total > 0.003) {
					// at frame 0 every boil generation is 0, so the roll key
					// reduces to cell_index ^ 0x20260712 (see field_fragment)
					const roll = random01((cy * cols + cx) ^ 0x20260712);
					if (roll < sky) {
						m *= 1 + 0.16 * Math.sin(Math.atan2(dy, dx) * glimmerK);
						ink = pal.sky;
					} else if (roll < sky + violet) ink = pal.violet;
					else if (roll < total) ink = pal.plum;
				}
			}
			if (ink) {
				const ci = cy * cols + cx;
				cellOn[ci] = 1;
				cellCol[ci * 3] = ink[0] * m;
				cellCol[ci * 3 + 1] = ink[1] * m;
				cellCol[ci * 3 + 2] = ink[2] * m;
			}
		}
	}
	let pi = 0;
	let di = 0;
	for (let py = 0; py < height; py++) {
		const crow = (py >> 1) * cols;
		for (let px = 0; px < width; px++, pi++, di += 4) {
			const grain = (random01(pi ^ 0x9e3779b9) - 0.5) * 24;
			const ci = crow + (px >> 1);
			let r: number;
			let g: number;
			let b: number;
			if (cellOn[ci]) {
				r = cellCol[ci * 3]!;
				g = cellCol[ci * 3 + 1]!;
				b = cellCol[ci * 3 + 2]!;
			} else {
				const f = vignette(px + 0.5, py + 0.5);
				r = pal.black[0] * f;
				g = pal.black[1] * f;
				b = pal.black[2] * f;
			}
			d[di] = r + grain;
			d[di + 1] = g + grain;
			d[di + 2] = b + grain;
			d[di + 3] = 255;
		}
	}

	// particle pass (travel = offset at t = 0), src-alpha blended 2x2 quads
	for (let i = 0; i < particleCount; i++) {
		const seed = hashU32(i ^ 0xa511e9b3);
		const thetaBase = thetaMin + (thetaMax - thetaMin) * random01(seed);
		const sampled = dustDepth * (1 - Math.cbrt(random01(seed ^ 0x63d83595)));
		const maxDepth = Math.max(sampled, 14 * scale);
		const depth = random01(seed ^ 0xc2b2ae35) * maxDepth;
		const pr = radius - depth;
		const waveFreq = 0.004 + random01(seed ^ 0x27d4eb2f) * 0.011;
		const wavePhase = random01(seed ^ 0x165667b1) * TAU;
		const wander = (-(0.06 * scale) / waveFreq) * (Math.cos(wavePhase) / Math.max(pr, 1));
		const theta = thetaBase + wander;
		const ccx = centerX + pr * Math.cos(theta);
		const ccy = centerY + pr * Math.sin(theta);
		const alpha = Math.max(0, Math.min(depth / 3, (maxDepth - depth) / (maxDepth * 0.25)));
		if (alpha <= 0) continue;
		const inten = vignette(ccx, ccy);
		const x0 = Math.ceil(ccx - 1.5);
		const y0 = Math.ceil(ccy - 1.5);
		for (let y = y0; y < y0 + 2; y++) {
			if (y < 0 || y >= height) continue;
			for (let x = x0; x < x0 + 2; x++) {
				if (x < 0 || x >= width) continue;
				const j = (y * width + x) * 4;
				d[j]! += (pal.silver[0] * inten - d[j]!) * alpha;
				d[j + 1]! += (pal.silver[1] * inten - d[j + 1]!) * alpha;
				d[j + 2]! += (pal.silver[2] * inten - d[j + 2]!) * alpha;
			}
		}
	}

	// grade pass: 512px speckle tile, alpha 10/255
	di = 0;
	for (let py = 0; py < height; py++) {
		const ty = (py & 511) * 512;
		for (let px = 0; px < width; px++, di += 4) {
			const v = random01((ty + (px & 511)) ^ 0xc2b2ae35);
			if (v < 0.045) {
				const tone = v < 0.023 ? 0 : 255;
				const a = 10 / 255;
				d[di]! += (tone - d[di]!) * a;
				d[di + 1]! += (tone - d[di + 1]!) * a;
				d[di + 2]! += (tone - d[di + 2]!) * a;
			}
		}
	}

	ctx.putImageData(img, 0, 0);
}
