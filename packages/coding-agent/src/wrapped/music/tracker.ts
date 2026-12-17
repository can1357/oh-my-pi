/**
 * A tiny tracker engine: compiles text patterns into row events and renders
 * them through band-limited chip voices on a tick clock. Synth state runs
 * continuously, so consecutive {@link TrackerSynth.render} calls and the loop
 * point are sample-accurate and click-free.
 */

/** Amplitude envelope; times in seconds. */
export interface Envelope {
	/** Linear rise from the current level to full scale. */
	attack: number;
	/** Exponential time constant toward `sustain` after the attack. */
	decay: number;
	/** Level held while the note stays gated. */
	sustain: number;
	/** Exponential time constant after a note-off. */
	release: number;
}

/** Pitched chip voice settings. */
export interface ToneInstrument {
	/** Oscillator: PolyBLEP pulse or triangle. */
	kind: "pulse" | "triangle";
	/** Linear output gain. */
	volume: number;
	/** Amplitude envelope. */
	envelope: Envelope;
	/** Pulse duty cycle (0–1); defaults to 0.5. */
	duty?: number;
	/** Pulse-width LFO: duty swing and rate in Hz. */
	pwm?: { depth: number; rate: number };
	/** Delayed pitch LFO: onset delay (s), depth (semitones), rate (Hz). */
	vibrato?: { delay: number; depth: number; rate: number };
	/** One-pole low-pass cutoff in Hz. */
	cutoff?: number;
	/** Feedback echo timed in pattern rows. */
	echo?: { rows: number; feedback: number; mix: number };
}

/** Noise-and-sine percussion kit; values are per-drum gains. */
export interface DrumKit {
	kind: "drums";
	kick: number;
	snare: number;
	hat: number;
}

/**
 * One channel: an instrument plus whitespace-separated order lists of track
 * names. An entry may carry a semitone transpose (`bass-4`, `arp+12`).
 */
export interface SongChannel {
	instrument: ToneInstrument | DrumKit;
	/** Plays once. */
	intro: string;
	/** Repeats forever after the intro. */
	loop: string;
}

/**
 * Tracker song. Tracks are whitespace-separated rows:
 * - tone rows: `.` hold, `-` note off, `C-4`/`C#4` note, optional `aXY` arpeggio
 *   (hex semitones, cycled per tick) and `pN` glide over N ticks;
 * - drum rows: `.` or any of `k` kick, `s` snare, `h` closed hat, `o` open hat.
 */
export interface Song {
	bpm: number;
	rowsPerBeat: number;
	ticksPerRow: number;
	tracks: Readonly<Record<string, string>>;
	channels: readonly SongChannel[];
}

const NOTE_EMPTY = -1;
const NOTE_OFF = -2;
const DRUM_KICK = 1;
const DRUM_SNARE = 2;
const DRUM_HAT = 4;
const DRUM_OPEN_HAT = 8;
const SEMITONES: Readonly<Record<string, number>> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const TONE_TOKEN = /^([A-G])([-#])(\d)(?:a([0-9a-f])([0-9a-f]))?(?:p(\d+))?$/;
const ORDER_ENTRY = /^(\w+?)([+-]\d+)?$/;
const TAU = Math.PI * 2;

interface CompiledChannel {
	/** Tone: MIDI note, {@link NOTE_EMPTY} or {@link NOTE_OFF}. Drums: trigger mask. */
	notes: Int16Array;
	/** Packed arpeggio offsets (`x << 4 | y`). */
	arps: Uint8Array;
	/** Glide length in ticks. */
	glides: Uint8Array;
}

function compileChannel(song: Song, channel: SongChannel, order: string): CompiledChannel {
	const drums = channel.instrument.kind === "drums";
	const notes: number[] = [];
	const arps: number[] = [];
	const glides: number[] = [];
	for (const entry of order.trim().split(/\s+/)) {
		const match = ORDER_ENTRY.exec(entry);
		const track = match ? song.tracks[match[1]] : undefined;
		if (!match || track === undefined) throw new Error(`Unknown track in order: ${entry}`);
		const transpose = match[2] ? Number.parseInt(match[2], 10) : 0;
		for (const token of track.trim().split(/\s+/)) {
			let note = NOTE_EMPTY;
			let arp = 0;
			let glide = 0;
			if (token === ".") {
				// Hold.
			} else if (drums) {
				note = 0;
				for (const ch of token) {
					if (ch === "k") note |= DRUM_KICK;
					else if (ch === "s") note |= DRUM_SNARE;
					else if (ch === "h") note |= DRUM_HAT;
					else if (ch === "o") note |= DRUM_OPEN_HAT;
					else throw new Error(`Bad drum row: ${token}`);
				}
			} else if (token === "-") {
				note = NOTE_OFF;
			} else {
				const tone = TONE_TOKEN.exec(token);
				if (!tone) throw new Error(`Bad tone row: ${token}`);
				note = (Number.parseInt(tone[3], 10) + 1) * 12 + SEMITONES[tone[1]] + (tone[2] === "#" ? 1 : 0) + transpose;
				if (tone[4]) arp = (Number.parseInt(tone[4], 16) << 4) | Number.parseInt(tone[5], 16);
				if (tone[6]) glide = Number.parseInt(tone[6], 10);
			}
			notes.push(note);
			arps.push(arp);
			glides.push(glide);
		}
	}
	return { notes: Int16Array.from(notes), arps: Uint8Array.from(arps), glides: Uint8Array.from(glides) };
}

/** PolyBLEP residual for a unit step at phase 0. */
function polyBlep(t: number, dt: number): number {
	if (t < dt) {
		const x = t / dt;
		return x + x - x * x - 1;
	}
	if (t > 1 - dt) {
		const x = (t - 1) / dt;
		return x * x + x + x + 1;
	}
	return 0;
}

/** Per-sample decay coefficient for an exponential time constant. */
function decayCoef(seconds: number, sampleRate: number): number {
	return Math.exp(-1 / (seconds * sampleRate));
}

/** One-pole low-pass smoothing factor for a cutoff. */
function onePole(cutoff: number, sampleRate: number): number {
	return 1 - Math.exp((-TAU * cutoff) / sampleRate);
}

const STAGE_IDLE = 0;
const STAGE_ATTACK = 1;
const STAGE_DECAY = 2;
const STAGE_RELEASE = 3;

class ToneVoice {
	readonly #inst: ToneInstrument;
	readonly #sampleRate: number;
	readonly #tickSeconds: number;
	readonly #pulse: boolean;
	readonly #volume: number;
	readonly #attackStep: number;
	readonly #decay: number;
	readonly #sustain: number;
	readonly #release: number;
	readonly #lpFactor: number;
	readonly #echo: Float32Array | null;
	readonly #echoFeedback: number;
	readonly #echoMix: number;
	#echoIndex = 0;
	#phase = 0;
	#dt = 0;
	#duty: number;
	#pitch = 0;
	#glideTarget = 0;
	#glideStep = 0;
	#arp = 0;
	#arpIndex = 0;
	#noteTime = 0;
	#lfoTime = 0;
	#stage = STAGE_IDLE;
	#level = 0;
	#lp = 0;

	constructor(inst: ToneInstrument, sampleRate: number, tickSeconds: number, rowSamples: number) {
		this.#inst = inst;
		this.#sampleRate = sampleRate;
		this.#tickSeconds = tickSeconds;
		this.#pulse = inst.kind === "pulse";
		this.#volume = inst.volume;
		this.#attackStep = 1 / Math.max(1, inst.envelope.attack * sampleRate);
		this.#decay = decayCoef(inst.envelope.decay, sampleRate);
		this.#sustain = inst.envelope.sustain;
		this.#release = decayCoef(inst.envelope.release, sampleRate);
		this.#lpFactor = inst.cutoff ? onePole(inst.cutoff, sampleRate) : 1;
		this.#duty = inst.duty ?? 0.5;
		const echo = inst.echo;
		this.#echo = echo ? new Float32Array(Math.max(1, Math.round(echo.rows * rowSamples))) : null;
		this.#echoFeedback = echo?.feedback ?? 0;
		this.#echoMix = echo?.mix ?? 0;
	}

	/** Applies a row event on the row's first tick. */
	row(note: number, arp: number, glide: number): void {
		if (note === NOTE_EMPTY) return;
		if (note === NOTE_OFF) {
			if (this.#stage !== STAGE_IDLE) this.#stage = STAGE_RELEASE;
			return;
		}
		if (glide > 0 && this.#stage !== STAGE_IDLE) {
			this.#glideTarget = note;
			this.#glideStep = (note - this.#pitch) / glide;
		} else {
			this.#pitch = note;
			this.#glideStep = 0;
		}
		this.#arp = arp;
		this.#arpIndex = 0;
		this.#noteTime = 0;
		// Re-attack from the current level: no amplitude discontinuity.
		this.#stage = STAGE_ATTACK;
	}

	/** Recomputes pitch and duty for the coming tick, then advances tick-clock effects. */
	tick(): void {
		let pitch = this.#pitch;
		if (this.#arp !== 0) {
			const step = this.#arpIndex % 3;
			if (step === 1) pitch += this.#arp >> 4;
			else if (step === 2) pitch += this.#arp & 15;
		}
		const vibrato = this.#inst.vibrato;
		if (vibrato && this.#noteTime > vibrato.delay) {
			const fadeIn = Math.min(1, (this.#noteTime - vibrato.delay) / 0.25);
			pitch += vibrato.depth * fadeIn * Math.sin(TAU * vibrato.rate * this.#noteTime);
		}
		this.#dt = (440 * 2 ** ((pitch - 69) / 12)) / this.#sampleRate;
		const pwm = this.#inst.pwm;
		if (pwm) {
			const duty = (this.#inst.duty ?? 0.5) + pwm.depth * Math.sin(TAU * pwm.rate * this.#lfoTime);
			this.#duty = Math.min(0.9, Math.max(0.1, duty));
		}
		this.#arpIndex++;
		this.#noteTime += this.#tickSeconds;
		this.#lfoTime += this.#tickSeconds;
		if (this.#glideStep !== 0) {
			this.#pitch += this.#glideStep;
			if (this.#glideStep > 0 ? this.#pitch >= this.#glideTarget : this.#pitch <= this.#glideTarget) {
				this.#pitch = this.#glideTarget;
				this.#glideStep = 0;
			}
		}
	}

	/** Mixes samples `[from, to)` into `out`. */
	render(out: Float32Array, from: number, to: number): void {
		if (this.#stage === STAGE_IDLE && this.#echo === null) return;
		const pulse = this.#pulse;
		const dt = this.#dt;
		const duty = this.#duty;
		const dcOffset = 2 * duty - 1;
		const sustain = this.#sustain;
		const decay = this.#decay;
		const release = this.#release;
		const attackStep = this.#attackStep;
		const lpFactor = this.#lpFactor;
		const volume = this.#volume;
		const echo = this.#echo;
		const feedback = this.#echoFeedback;
		const mix = this.#echoMix;
		let echoIndex = this.#echoIndex;
		let stage = this.#stage;
		let level = this.#level;
		let phase = this.#phase;
		let lp = this.#lp;
		for (let i = from; i < to; i++) {
			if (stage === STAGE_ATTACK) {
				level += attackStep;
				if (level >= 1) {
					level = 1;
					stage = STAGE_DECAY;
				}
			} else if (stage === STAGE_DECAY) {
				level = sustain + (level - sustain) * decay;
			} else if (stage === STAGE_RELEASE) {
				level *= release;
			}
			let v: number;
			if (pulse) {
				v = phase < duty ? 1 : -1;
				v += polyBlep(phase, dt);
				let fall = phase - duty;
				if (fall < 0) fall += 1;
				v -= polyBlep(fall, dt);
				v -= dcOffset;
			} else {
				v = 4 * Math.abs(phase - 0.5) - 1;
			}
			phase += dt;
			if (phase >= 1) phase -= 1;
			lp += (v * level - lp) * lpFactor;
			let y = lp * volume;
			if (echo) {
				const delayed = echo[echoIndex];
				echo[echoIndex] = y + delayed * feedback;
				if (++echoIndex === echo.length) echoIndex = 0;
				y += delayed * mix;
			}
			out[i] += y;
		}
		this.#echoIndex = echoIndex;
		this.#stage = stage;
		this.#level = level;
		this.#phase = phase;
		this.#lp = lp;
	}
}

class DrumVoice {
	readonly #kit: DrumKit;
	readonly #dtScale: number;
	readonly #attackStep: number;
	readonly #kickDecay: number;
	readonly #sweepDecay: number;
	readonly #snareDecay: number;
	readonly #bodyDecay: number;
	readonly #closedHatDecay: number;
	readonly #openHatDecay: number;
	readonly #snareLp: number;
	readonly #hatLp: number;
	#seed = 0x2f6b_1d35;
	#kickLevel = 0;
	#kickAttack = false;
	#kickPhase = 0;
	#sweep = 0;
	#snareLevel = 0;
	#snareAttack = false;
	#bodyLevel = 0;
	#bodyPhase = 0;
	#snareState = 0;
	#hatLevel = 0;
	#hatAttack = false;
	#hatDecay: number;
	#hatState = 0;

	constructor(kit: DrumKit, sampleRate: number) {
		this.#kit = kit;
		this.#dtScale = 1 / sampleRate;
		this.#attackStep = 1 / (0.0005 * sampleRate);
		this.#kickDecay = decayCoef(0.16, sampleRate);
		this.#sweepDecay = decayCoef(0.03, sampleRate);
		this.#snareDecay = decayCoef(0.08, sampleRate);
		this.#bodyDecay = decayCoef(0.04, sampleRate);
		this.#closedHatDecay = decayCoef(0.018, sampleRate);
		this.#openHatDecay = decayCoef(0.11, sampleRate);
		this.#snareLp = onePole(5000, sampleRate);
		this.#hatLp = onePole(6500, sampleRate);
		this.#hatDecay = this.#closedHatDecay;
	}

	/** Starts every drum in the trigger mask. */
	row(mask: number): void {
		if (mask <= 0) return;
		if (mask & DRUM_KICK) {
			this.#kickAttack = true;
			this.#sweep = 1;
		}
		if (mask & DRUM_SNARE) this.#snareAttack = true;
		if (mask & (DRUM_HAT | DRUM_OPEN_HAT)) {
			this.#hatAttack = true;
			this.#hatDecay = mask & DRUM_OPEN_HAT ? this.#openHatDecay : this.#closedHatDecay;
		}
	}

	/** Mixes samples `[from, to)` into `out`. */
	render(out: Float32Array, from: number, to: number): void {
		const kit = this.#kit;
		const dtScale = this.#dtScale;
		const attackStep = this.#attackStep;
		const kickDecay = this.#kickDecay;
		const sweepDecay = this.#sweepDecay;
		const snareDecay = this.#snareDecay;
		const bodyDecay = this.#bodyDecay;
		const hatDecay = this.#hatDecay;
		const snareLp = this.#snareLp;
		const hatLp = this.#hatLp;
		let seed = this.#seed;
		let kickLevel = this.#kickLevel;
		let kickAttack = this.#kickAttack;
		let kickPhase = this.#kickPhase;
		let sweep = this.#sweep;
		let snareLevel = this.#snareLevel;
		let snareAttack = this.#snareAttack;
		let bodyLevel = this.#bodyLevel;
		let bodyPhase = this.#bodyPhase;
		let snareState = this.#snareState;
		let hatLevel = this.#hatLevel;
		let hatAttack = this.#hatAttack;
		let hatState = this.#hatState;
		for (let i = from; i < to; i++) {
			seed ^= seed << 13;
			seed ^= seed >>> 17;
			seed ^= seed << 5;
			seed |= 0;
			const noise = seed / 2147483648;
			let y = 0;
			if (kickAttack) {
				kickLevel += attackStep;
				if (kickLevel >= 1) {
					kickLevel = 1;
					kickAttack = false;
				}
			} else {
				kickLevel *= kickDecay;
			}
			if (kickLevel > 1e-5) {
				kickPhase += (48 + 110 * sweep) * dtScale;
				if (kickPhase >= 1) kickPhase -= 1;
				sweep *= sweepDecay;
				y += Math.sin(TAU * kickPhase) * kickLevel * kit.kick;
			}
			if (snareAttack) {
				snareLevel += attackStep;
				bodyLevel += attackStep;
				if (snareLevel >= 1) {
					snareLevel = 1;
					bodyLevel = 1;
					snareAttack = false;
				}
			} else {
				snareLevel *= snareDecay;
				bodyLevel *= bodyDecay;
			}
			snareState += (noise - snareState) * snareLp;
			if (snareLevel > 1e-5) {
				bodyPhase += 185 * dtScale;
				if (bodyPhase >= 1) bodyPhase -= 1;
				y += (snareState * 1.6 * snareLevel + Math.sin(TAU * bodyPhase) * 0.6 * bodyLevel) * kit.snare;
			}
			if (hatAttack) {
				hatLevel += attackStep;
				if (hatLevel >= 1) {
					hatLevel = 1;
					hatAttack = false;
				}
			} else {
				hatLevel *= hatDecay;
			}
			hatState += (noise - hatState) * hatLp;
			if (hatLevel > 1e-5) y += (noise - hatState) * hatLevel * kit.hat;
			out[i] += y;
		}
		this.#seed = seed;
		this.#kickLevel = kickLevel;
		this.#kickAttack = kickAttack;
		this.#kickPhase = kickPhase;
		this.#sweep = sweep;
		this.#snareLevel = snareLevel;
		this.#snareAttack = snareAttack;
		this.#bodyLevel = bodyLevel;
		this.#bodyPhase = bodyPhase;
		this.#snareState = snareState;
		this.#hatLevel = hatLevel;
		this.#hatAttack = hatAttack;
		this.#hatState = hatState;
	}
}

type Voice = { kind: "tone"; voice: ToneVoice } | { kind: "drums"; voice: DrumVoice };

/** Master soft knee: linear below, asymptotic to the ceiling above. */
const LIMIT_KNEE = 0.72;
/** Absolute output ceiling. */
export const LIMIT_CEILING = 0.9;

/**
 * Streams a {@link Song}: the intro once, then the loop forever. Each
 * {@link render} call continues exactly where the previous one stopped.
 */
export class TrackerSynth {
	readonly #samplesPerTick: number;
	readonly #ticksPerRow: number;
	readonly #introRows: number;
	readonly #loopRows: number;
	readonly #channels: CompiledChannel[];
	readonly #voices: Voice[];
	readonly #dcPole: number;
	#tick = 0;
	#position = 0;
	#nextTickAt = 0;
	#dcIn = 0;
	#dcOut = 0;

	constructor(song: Song, sampleRate: number) {
		this.#ticksPerRow = song.ticksPerRow;
		const tickSeconds = 60 / (song.bpm * song.rowsPerBeat * song.ticksPerRow);
		this.#samplesPerTick = tickSeconds * sampleRate;
		const rowSamples = this.#samplesPerTick * song.ticksPerRow;
		this.#channels = [];
		this.#voices = [];
		let introRows = -1;
		let loopRows = -1;
		for (const channel of song.channels) {
			const intro = compileChannel(song, channel, channel.intro);
			const loop = compileChannel(song, channel, channel.loop);
			if (introRows === -1) {
				introRows = intro.notes.length;
				loopRows = loop.notes.length;
			} else if (intro.notes.length !== introRows || loop.notes.length !== loopRows) {
				throw new Error("Song channels differ in length");
			}
			this.#channels.push({
				notes: Int16Array.of(...intro.notes, ...loop.notes),
				arps: Uint8Array.of(...intro.arps, ...loop.arps),
				glides: Uint8Array.of(...intro.glides, ...loop.glides),
			});
			const inst = channel.instrument;
			this.#voices.push(
				inst.kind === "drums"
					? { kind: "drums", voice: new DrumVoice(inst, sampleRate) }
					: { kind: "tone", voice: new ToneVoice(inst, sampleRate, tickSeconds, rowSamples) },
			);
		}
		if (loopRows <= 0) throw new Error("Song loop is empty");
		this.#introRows = introRows;
		this.#loopRows = loopRows;
		this.#dcPole = 1 - (TAU * 15) / sampleRate;
	}

	/** Sample index where a song row starts (rows past the intro keep counting through loops). */
	rowStart(row: number): number {
		return Math.ceil(row * this.#ticksPerRow * this.#samplesPerTick);
	}

	/** Rows played once before the loop. */
	get introRows(): number {
		return this.#introRows;
	}

	/** Rows in one loop pass. */
	get loopRows(): number {
		return this.#loopRows;
	}

	/** Overwrites `out` with the next `out.length` samples. */
	render(out: Float32Array): void {
		out.fill(0);
		const length = out.length;
		let i = 0;
		while (i < length) {
			if (this.#position === this.#nextTickAt) {
				this.#processTick();
				this.#tick++;
				this.#nextTickAt = Math.ceil(this.#tick * this.#samplesPerTick);
			}
			const n = Math.min(length - i, this.#nextTickAt - this.#position);
			for (const { voice } of this.#voices) voice.render(out, i, i + n);
			i += n;
			this.#position += n;
		}
		this.#master(out);
	}

	#processTick(): void {
		const tick = this.#tick;
		const firstTick = tick % this.#ticksPerRow === 0;
		let row = Math.floor(tick / this.#ticksPerRow);
		if (row >= this.#introRows) row = this.#introRows + ((row - this.#introRows) % this.#loopRows);
		for (let c = 0; c < this.#voices.length; c++) {
			const entry = this.#voices[c];
			const channel = this.#channels[c];
			if (entry.kind === "drums") {
				if (firstTick) entry.voice.row(channel.notes[row]);
			} else {
				if (firstTick) entry.voice.row(channel.notes[row], channel.arps[row], channel.glides[row]);
				entry.voice.tick();
			}
		}
	}

	/** DC blocker then a soft knee that never exceeds {@link LIMIT_CEILING}. */
	#master(out: Float32Array): void {
		const pole = this.#dcPole;
		const span = LIMIT_CEILING - LIMIT_KNEE;
		let dcIn = this.#dcIn;
		let dcOut = this.#dcOut;
		for (let i = 0; i < out.length; i++) {
			const x = out[i];
			let y = x - dcIn + pole * dcOut;
			dcIn = x;
			dcOut = y;
			const magnitude = Math.abs(y);
			if (magnitude > LIMIT_KNEE) {
				const limited = LIMIT_KNEE + span * Math.tanh((magnitude - LIMIT_KNEE) / span);
				y = y < 0 ? -limited : limited;
			}
			out[i] = y;
		}
		this.#dcIn = dcIn;
		this.#dcOut = dcOut;
	}
}
