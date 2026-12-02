/** Shared setup for the composer tests under test/ui/composer. */
import { afterAll, beforeAll } from "bun:test";
import { createRoot, type JSXNode } from "@oh-my-pi/pi-tui";
import { createTestTerminal, type TestTerminal, type TestTerminalOptions } from "@oh-my-pi/pi-tui/testing/terminal";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { KeybindingsConfig } from "../../src/config/keybindings/config-file";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../src/config/keybindings/keybindings";
import type { Composer } from "../../src/ui/composer";
import { initTheme } from "../../src/ui/theme/service";
import { key, sendKey } from "../ui/composer/harness";

/** Pin a truecolor dark theme for the file (assertions read truecolor SGR), restoring the previous one after. */
export function useTruecolorTheme(): void {
	const restore = currentTheme();
	beforeAll(() => {
		initTheme({
			capabilities: {
				truecolor: true,
				colors: 16_777_216,
				dark: true,
				emoji: CONSERVATIVE_EMOJI,
				styledUnderlines: false,
				italics: true,
			},
		});
	});
	afterAll(() => setCurrentTheme(restore));
}

/** Feed keys to the composer: multi-char plain strings are typed char by char, escapes and Enter go whole. */
export function typeKeys(composer: Composer, ...keys: string[]): void {
	for (const k of keys) {
		const chars = k.length > 1 && !k.startsWith("\x1b") && k !== "\r" ? [...k] : [k];
		for (const ch of chars) sendKey(composer.node, composer.field, key(ch));
	}
}

/** Run `fn` with in-memory keybinding overrides, restoring the previous bindings after. */
export async function withKeybindings(overrides: KeybindingsConfig, fn: () => unknown): Promise<void> {
	const previous = getKeybindings();
	setKeybindings(KeybindingsManager.inMemory(overrides));
	try {
		await fn();
	} finally {
		setKeybindings(previous);
	}
}

export type MountComposer = (
	composer: Composer,
	options?: TestTerminalOptions & { readonly main?: JSXNode[] },
) => TestTerminal;

/** Run `body` in a reactive root; it mounts composers on focused 60×8 test terminals, all disposed after. */
export async function inTerminal(body: (mount: MountComposer) => unknown): Promise<void> {
	const terms: TestTerminal[] = [];
	await createRoot(async dispose => {
		try {
			await body((composer, { main = [composer.node], ...options } = {}) => {
				const term = createTestTerminal(() => ({ main }), {
					columns: 60,
					rows: 8,
					theme: currentTheme(),
					...options,
				});
				term.focus(composer.field);
				terms.push(term);
				return term;
			});
		} finally {
			for (const term of terms) term.dispose();
			dispose();
		}
	});
}
