import type { FramePlan, TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { Vt, type VtOptions } from "../driver-output/vt";

export function wrapAt(text: string, width: number): string[] {
	const rows: string[] = [];
	for (let at = 0; at < text.length; at += width) rows.push(text.slice(at, at + width));
	return rows;
}

/** Retire a ledger once and service replay requests at the emulator's current width. */
export function resizeLedger(options: VtOptions, entries: string[], inline: FramePlan) {
	let id = 0;
	let replay = false;
	const acks: number[] = [];
	const vt = new Vt({
		...options,
		canReplay: () => true,
		onInvalidate: request => {
			if (request === "replay") replay = true;
		},
	});
	const ledger = () => entries.flatMap(line => wrapAt(line, vt.term.columns));
	const frame = (history?: FramePlan["history"]): FramePlan => (history ? { ...inline, history } : inline);
	const present = (plan: FramePlan) => {
		const ack = vt.present(plan);
		if (ack !== undefined) acks.push(ack);
		return ack;
	};
	const render = () => {
		if (!replay) return present(frame());
		const ack = present(frame({ id: ++id, rows: ledger(), kind: "replay" }));
		if (ack === id) replay = false;
		return ack;
	};
	present(frame({ id: ++id, rows: ledger() }));
	return {
		vt,
		acks,
		frame,
		ledger,
		present,
		render,
		drag(steps: readonly (readonly [number, number])[]) {
			for (const [columns, rows] of steps) {
				vt.resize(columns, rows);
				render();
			}
		},
		async resize(columns: number, rows: number) {
			vt.resize(columns, rows);
			render();
			await vt.settle();
			render();
		},
	};
}

export const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

export function terminalCapabilities(overrides: Partial<TerminalCapabilities> = {}): TerminalCapabilities {
	return {
		truecolor: true,
		colors: 16_777_216,
		synchronizedOutput: true,
		hyperlinks: true,
		images: null,
		kittyKeyboard: false,
		bracketedPaste: true,
		background: null,
		dark: true,
		cell: null,
		cellAspect: null,
		multiplexer: null,
		textSizing: false,
		tsp: false,
		emoji: { vs16Wide: false, bareFits: false },
		styledUnderlines: false,
		italics: true,
		glyphs: false,
		...overrides,
	};
}
