/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { setNativeRenderingForTest, signal } from "@oh-my-pi/pi-tui";
import "../../../../src/ui/styles/messages";
import { replaysPromptMarks } from "@oh-my-pi/pi-tui/driver/caps/identity";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { createSurface, settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { type MemoryTerminalInit, memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspMarkdownProps } from "@oh-my-pi/pi-wire";
import { UserMessage, type UserMessageModel } from "../../../../src/ui/transcript/messages/user-message";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const ED3 = "\x1b[3J";

const zones = (text: string) =>
	Array.from(text.matchAll(/\x1b]133;A\x07\x1b]133;B\x07(.*?)\x1b]133;C\x07\x1b]133;D;0\x07/g), match =>
		Bun.stripANSI(match[1]!).trim(),
	);

/**
 * A transcript on a terminal kept in memory, rendered the way the host renders it. Its first prompt
 * can retire, and a rebuild remounts it next to an unmarked prompt and a new one.
 */
async function zoneSession(init: MemoryTerminalInit) {
	const term = memoryTerminal(init);
	const driver = createTerminalDriver(term.options);
	const rebuilt = signal(false);
	const dock = signal<readonly string[]>([]);
	const first = { richText: ["first prompt"], promptZoneKey: {} };
	const surface = createSurface(() => ({
		main: () =>
			rebuilt() ? (
				[
					<UserMessage key="rebuilt" model={first} />,
					<UserMessage key="suppressed" model={{ richText: ["unmarked prompt"], promptZones: false }} />,
					<UserMessage key="new" model={{ richText: ["next prompt"] }} />,
				]
			) : (
				<UserMessage key="original" model={first} />
			),
		dock: <rows lines={dock} />,
	}));
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => PLAIN_THEME,
		replayHistoryMarks: () => replaysPromptMarks(driver.identity),
	});
	await driver.start();
	backend.start();
	const output = () => term.output.join("");
	return {
		term,
		backend,
		dock,
		rebuilt,
		output,
		/** What the terminal holds now: a replay clears history before writing it again. */
		sinceClear: () => output().slice(Math.max(0, output().lastIndexOf(ED3))),
		reset: () => {
			driver.resetDisplay();
			backend.renderNow();
		},
		/** Moves the top two rows of the first bubble into history; its bottom padding stays live. */
		retireFirst: () => {
			settle(surface.main()[0]!);
			dock.set(["1", "2", "3", "4", "5", "6", "7"]);
			backend.renderNow();
		},
		async dispose() {
			backend.stop();
			await driver.stop();
			surface.dispose();
		},
	};
}

test("emits one OSC 133 zone per prompt in terminal history, and marks it again when history is replayed", async () => {
	const session = await zoneSession({ columns: 40, rows: 8 });
	const { output, sinceClear, reset } = session;
	try {
		for (let i = 0; i < 5; i++) reset();
		expect(output()).toContain("first prompt");
		expect(output()).not.toContain("\x1b]133;");

		session.retireFirst();
		expect(zones(output())).toEqual(["first prompt"]);
		session.dock.set(["1", "2", "3", "4", "5", "6", "7", "8"]);
		session.backend.renderNow(); // A viewport repaint leaves the zone already in history alone.
		expect(zones(output())).toEqual(["first prompt"]);

		reset(); // Clears history and writes the first bubble again.
		expect(zones(sinceClear())).toEqual(["first prompt"]);
		session.rebuilt.set(true); // A transcript rebuild can also remount the same message.
		reset();
		session.backend.flush();
		const held = sinceClear();
		expect(held).toContain("unmarked prompt");
		expect(zones(held)).toEqual(["first prompt", "next prompt"]);
		expect(held.match(/\x1b]133;[ABCD]/g)).toHaveLength(8);
	} finally {
		await session.dispose();
	}
});

test("never marks replayed prompts again in VS Code, which keeps the commands a clear erased", async () => {
	const session = await zoneSession({ columns: 40, rows: 8, env: { TERM_PROGRAM: "vscode" } });
	const { output, sinceClear, reset } = session;
	try {
		session.retireFirst();
		expect(zones(output())).toEqual(["first prompt"]);
		reset();
		expect(sinceClear()).toContain("first prompt");
		expect(zones(sinceClear())).toEqual([]);
		session.rebuilt.set(true);
		reset();
		session.backend.flush();
		expect(zones(sinceClear())).toEqual(["next prompt"]);
		expect(zones(output())).toEqual(["first prompt", "next prompt"]);
	} finally {
		await session.dispose();
	}
});

test("marks the copy an append-mode width change writes below the kept history once", async () => {
	const session = await zoneSession({
		columns: 40,
		rows: 8,
		driver: { resizeScrollback: "append", resizeSettleMs: 1 },
	});
	const { output } = session;
	try {
		session.retireFirst();
		expect(zones(output())).toEqual(["first prompt"]);
		const before = output().length;
		session.term.resize(30, 8);
		await Bun.sleep(20);
		session.backend.renderNow();
		const appended = output().slice(before);
		expect(appended).not.toContain(ED3);
		expect(zones(appended)).toEqual(["first prompt"]);

		const settled = output().length;
		session.dock.set(["1", "2", "3", "4", "5", "6", "7", "8"]);
		session.backend.renderNow();
		expect(output().slice(settled)).not.toContain("\x1b]133;");
	} finally {
		await session.dispose();
	}
});

// A sent recording used to show only its chip; a host that shows `media` (Tern) plays it in the bubble.
test("UserMessage plays attached recordings where the host shows media, and leaves terminal rows to the chip", () => {
	const model: UserMessageModel = {
		richText: [{ type: "audio", n: 1, duration: 20 }, " whats this"],
		audioFiles: ["/tmp/song.mp3"],
	};
	const players = () => {
		const surface = createSurface(() => ({ main: <UserMessage model={model} /> }));
		try {
			return surface
				.main()[0]!
				.children()
				.flatMap(node => (node.kind === "row" ? node.children().filter(child => child.kind === "media") : []))
				.map(media => media.props());
		} finally {
			surface.dispose();
		}
	};
	expect(players()).toEqual([]);
	setNativeRenderingForTest(true);
	try {
		expect(players()).toEqual([expect.objectContaining({ role: "omp.user.audio", path: "/tmp/song.mp3" })]);
	} finally {
		setNativeRenderingForTest(false);
	}
});

// A sent video showed only its contact sheet; a host that shows `media` (Tern) plays the file in its place.
test("UserMessage plays an attached video in its contact sheet's place where the host shows media", () => {
	const model: UserMessageModel = {
		richText: [{ type: "video", n: 1, dims: { w: 960, h: 468 }, link: "/tmp/clip.mp4" }, " whats this video"],
		images: [{ type: "image", mimeType: "image/png", data: PNG_1X1 }],
	};
	const pictures = () => {
		const surface = createSurface(() => ({ main: <UserMessage model={model} /> }));
		try {
			return surface
				.main()[0]!
				.children()
				.flatMap(node => (node.kind === "row" ? node.children() : []))
				.map(node => {
					const props = node.props();
					return { kind: node.kind, path: "path" in props ? props.path : undefined };
				});
		} finally {
			surface.dispose();
		}
	};
	expect(pictures()).toEqual([{ kind: "image", path: undefined }]);
	setNativeRenderingForTest(true);
	try {
		expect(pictures()).toEqual([{ kind: "media", path: "/tmp/clip.mp4" }]);
	} finally {
		setNativeRenderingForTest(false);
	}
});

test("sent model chips keep their fallback text and distinguish identically named models by lineage", () => {
	const model: UserMessageModel = {
		richText: [
			{ type: "model", selector: "openai-codex/gpt-6.3-astra:high", name: "Astra", agent: "m1" },
			" ",
			{ type: "model", selector: "stencil/anthropic/claude-opus-5-6", name: "Opus", agent: "m2" },
			" ",
			{ type: "model", selector: "stencil/custom", name: "Opus", agent: "m3" },
			" ",
			{ type: "model", selector: "openrouter/moonshotai/kimi-k3", name: "Kimi", agent: "m4" },
		],
	};
	const surface = createSurface(() => ({ main: <UserMessage model={model} /> }));
	try {
		const md = surface
			.main()[0]!
			.children()
			.find(node => node.kind === "md")!;
		const { text, marks } = md.props() as TspMarkdownProps;
		const glyph = currentTheme().symbols.symbol("mention.model");
		expect(text).toBe(`${glyph} Astra ${glyph} Opus ${glyph} Opus ${glyph} Kimi`);
		expect(marks?.map(mark => mark.leadingIcon)).toEqual([
			"provider:openai",
			"provider:anthropic",
			undefined,
			"provider:moonshot",
		]);
		for (const mark of marks!) expect(text!.slice(mark.from, mark.to)).toBe(mark.t);
	} finally {
		surface.dispose();
	}
});

test("UserMessage expands temporary unwrapped pastes inline while keeping wrapped attachments as hovercard chips", () => {
	const surface = createSurface(() => ({
		main: (
			<UserMessage
				model={{
					richText: [
						{ type: "paste", n: 1, content: "pasted inline text" },
						" hi ",
						{ type: "paste", n: 2, ref: 1, wrapped: true, content: "attached payload" },
					],
				}}
			/>
		),
	}));
	try {
		const card = surface.main()[0]!;
		const md = card.children().find(node => node.kind === "md")!;
		const props = md.props() as { text?: string; marks?: readonly { t: string; hovercard?: unknown }[] };
		expect(props.text).toContain("pasted inline text hi ");
		const marks = props.marks ?? [];
		expect(marks).toHaveLength(1);
		expect(marks[0]?.t).toContain("#1");
		expect(marks[0]?.hovercard).toMatchObject({ k: "col", c: [{ k: "text" }, { k: "text" }] });
	} finally {
		surface.dispose();
	}
});
