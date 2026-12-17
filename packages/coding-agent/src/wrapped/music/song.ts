import type { Song } from "./tracker";

/**
 * Original keygen-style tune in A minor at 136 BPM: a 4-bar intro, then a
 * 32-bar loop (~56 s) of A (Am F C G | Am F G E), B (Dm G C F | Dm Em F E),
 * a breakdown with sparse lead and bright held arps, and A' with busier drums.
 * One track is one bar of 16 rows; order lists put one 8-bar section per line,
 * and an entry's transpose shifts its notes (arp/bass tracks are written on A).
 */
export const KEYGEN_SONG: Song = {
	bpm: 136,
	rowsPerBeat: 4,
	ticksPerRow: 6,
	tracks: {
		la1: "A-4 . . C-5 . . E-5 . A-5 . . G-5 . . E-5 .",
		la2: "F-5 . . E-5 . . C-5 . A-4 . . C-5 . D-5 . .",
		la3: "E-5 . . G-5 . . C-6 . B-5 . . G-5 . . E-5 .",
		la4: "D-5 . . . . . B-4 . D-5 . . G-5p3 . . . -",
		la5: "A-4 . . C-5 . . E-5 . A-5 . . B-5 . . C-6 .",
		la6: "A-5 . . G-5 . . F-5 . E-5 . . F-5 . E-5 . .",
		la7: "D-5 . . B-4 . . G-4 . B-4 . . D-5 . G-5 . .",
		la8: "G#5 . . . . . E-5 . B-4 . . D-5 . . . -",
		lb1: "F-5 . . . . . . . A-5 . . . . . D-6p2 .",
		lb2: "D-6 . . . . . B-5 . . . G-5 . . . . .",
		lb3: "E-5 . . G-5 . . C-6 . . . . . . . B-5 .",
		lb4: "A-5 . . . . . . . . . . . C-6 . A-5 .",
		lb5: "F-5 . . . . . . . A-5 . . . . . C-6 .",
		lb6: "B-5 . . . . . G-5 . . . E-5 . . . . .",
		lb7: "F-5 . . A-5 . . C-6 . . . A-5 . F-5 . . .",
		lb8: "G#5 . . . . . . . B-5 . . . . . . -",
		lc2: "A-5 . . E-5 . . C-5 . . . . . . . . .",
		lc4: "F-5 . . C-5 . . A-4 . . . . . . . . .",
		lc6: "D-5 . . F-5 . . A-5 . . . . . . . . .",
		lc7: "G#5 . . . . . . . . . . . . . . .",
		lc8: "B-5 . . . . . . . . . . . E-5p4 . . -",
		rest: "- . . . . . . . . . . . . . . .",
		arpMin: "A-4a37 . . A-4a37 . . A-4a37 . A-5a37 . . A-4a37 . . A-4a37 .",
		arpMaj: "A-4a47 . . A-4a47 . . A-4a47 . A-5a47 . . A-4a47 . . A-4a47 .",
		holdMin: "A-4a37 . . . . . . . A-4a37 . . . . . . .",
		holdMaj: "A-4a47 . . . . . . . A-4a47 . . . . . . .",
		bass: "A-2 . A-3 . A-2 . A-3 . A-2 . A-3 . A-2 A-3 A-2 A-3",
		bassHalf: "A-2 . . . . . . . A-2 . . . A-3 . . .",
		hats: "h . h . h . h . h . h . h . h .",
		kickHat: "kh . h . h . h . kh . h . h . h .",
		beat: "kh . h . sh . h . kh . h k sh . o .",
		beat2: "kh . h k sh . h . kh . kh . sh . o h",
		fill: "kh . h . sh . h s kh . s . s s s s",
		break: "k . . . . . h . k . . . . . h .",
		build: "k . s . k . s . k s k s s s s s",
	},
	channels: [
		{
			instrument: {
				kind: "pulse",
				volume: 0.15,
				envelope: { attack: 0.004, decay: 0.3, sustain: 0.7, release: 0.08 },
				duty: 0.36,
				pwm: { depth: 0.12, rate: 0.35 },
				vibrato: { delay: 0.16, depth: 0.3, rate: 5.8 },
				cutoff: 6000,
				echo: { rows: 3, feedback: 0.35, mix: 0.4 },
			},
			intro: "rest rest rest rest",
			loop: `
				la1  la2 la3  la4 la5  la6 la7 la8
				lb1  lb2 lb3  lb4 lb5  lb6 lb7 lb8
				rest lc2 rest lc4 rest lc6 lc7 lc8
				la1  la2 la3  la4 la5  la6 la7 la8`,
		},
		{
			instrument: {
				kind: "pulse",
				volume: 0.08,
				envelope: { attack: 0.002, decay: 0.12, sustain: 0.45, release: 0.05 },
				duty: 0.25,
				cutoff: 5000,
			},
			intro: "arpMin arpMaj-4 arpMaj-2 arpMaj-5",
			loop: `
				arpMin     arpMaj-4   arpMaj-9  arpMaj-2  arpMin    arpMaj-4  arpMaj-2  arpMaj-5
				arpMin-7   arpMaj-2   arpMaj-9  arpMaj-4  arpMin-7  arpMin-5  arpMaj-4  arpMaj-5
				holdMin+12 holdMin+12 holdMaj+8 holdMaj+8 holdMin+5 holdMin+5 holdMaj+7 holdMaj+7
				arpMin     arpMaj-4   arpMaj-9  arpMaj-2  arpMin    arpMaj-4  arpMaj-2  arpMaj-5`,
		},
		{
			instrument: {
				kind: "triangle",
				volume: 0.26,
				envelope: { attack: 0.003, decay: 0.15, sustain: 0.6, release: 0.04 },
			},
			intro: "bassHalf bassHalf-4 bass-2 bass-5",
			loop: `
				bass     bass-4   bass+3     bass-2     bass       bass-4     bass-2 bass-5
				bass-7   bass-2   bass+3     bass-4     bass-7     bass-5     bass-4 bass-5
				bassHalf bassHalf bassHalf-4 bassHalf-4 bassHalf-7 bassHalf-7 bass-5 bass-5
				bass     bass-4   bass+3     bass-2     bass       bass-4     bass-2 bass-5`,
		},
		{
			instrument: { kind: "drums", kick: 0.32, snare: 0.18, hat: 0.07 },
			intro: "hats hats kickHat fill",
			loop: `
				beat  beat  beat  beat  beat  beat  beat    fill
				beat  beat  beat  beat  beat  beat  beat    fill
				break break break break break break kickHat build
				beat2 beat2 beat2 beat2 beat2 beat2 beat2   fill`,
		},
	],
};
