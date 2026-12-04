/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { createSurface, settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { legacyTextToRichText } from "../../../../src/atoms";
import { UserMessage, type UserMessageModel } from "../../../../src/ui/transcript/messages/user-message";
import { screenSuite, single } from "./harness";

interface UserInputs {
	text: string;
	options: {
		images?: { type: "image"; mimeType: string; data: string }[];
		imageLinks?: string[];
		timestamp?: number;
		liveSteered?: boolean;
		synthetic?: boolean;
		skillPath?: Record<string, string>;
	};
	transcriptActions: boolean;
}

/** The 1×1 PNG the capture attached (`"1x1 png"` in the inputs). */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

screenSuite("user-message", corpusCase => {
	const inputs = corpusCase.inputs as UserInputs;
	const o = inputs.options;
	const reaction = signal<string | undefined>(undefined);
	const zones = signal(true);
	const height = signal<number | undefined>(undefined);
	const model: UserMessageModel = {
		richText: legacyTextToRichText(inputs.text, { skillPath: name => o.skillPath?.[name] }),
		images: o.images?.map(image => ({
			...image,
			data: image.data === "1x1 png" ? PNG_1X1 : image.data,
		})),
		imageLinks: o.imageLinks,
		timestamp: o.timestamp,
		liveSteered: o.liveSteered,
		synthetic: o.synthetic,
		reaction,
		actions: inputs.transcriptActions,
		promptZones: zones,
	};
	return {
		node: single(<UserMessage model={model} />),
		height: height,
		apply(label) {
			if (label.startsWith("reaction ")) reaction.set(label.slice("reaction ".length));
			else if (label === "allocation 1 row") height.set(1);
			else if (label === "allocation 2 rows") height.set(2);
			else if (label === "allocation unlimited") height.set(undefined);
			else if (label === "prompt zones off") zones.set(false);
			else if (label === "prompt zones on") zones.set(true);
			else throw new Error(`unknown stage ${label}`);
		},
	};
});

test("emits one OSC 133 zone per prompt in terminal history, and marks it again when history is replayed", async () => {
	const term = memoryTerminal({ columns: 40, rows: 8 });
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
	const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME });
	const output = () => term.output.join("");
	// What the terminal holds now: a replay clears history before writing it again.
	const sinceClear = () => {
		const all = output();
		return all.slice(Math.max(0, all.lastIndexOf("\x1b[3J")));
	};
	const reset = () => {
		driver.resetDisplay();
		backend.renderNow();
	};
	try {
		await driver.start();
		backend.start();
		for (let i = 0; i < 5; i++) reset();
		expect(output()).toContain("first prompt");
		expect(output()).not.toContain("\x1b]133;");

		// The top two rows enter history; the bubble's bottom padding is still live.
		settle(surface.main()[0]!);
		dock.set(["1", "2", "3", "4", "5", "6", "7"]);
		backend.renderNow();
		const zones = (text: string) =>
			Array.from(text.matchAll(/\x1b]133;A\x07\x1b]133;B\x07(.*?)\x1b]133;C\x07\x1b]133;D;0\x07/g), match =>
				Bun.stripANSI(match[1]!).trim(),
			);
		expect(zones(output())).toEqual(["first prompt"]);
		dock.set(["1", "2", "3", "4", "5", "6", "7", "8"]);
		backend.renderNow(); // A viewport repaint leaves the zone already in history alone.
		expect(zones(output())).toEqual(["first prompt"]);

		reset(); // Clears history and writes the first bubble again.
		expect(zones(sinceClear())).toEqual(["first prompt"]);
		rebuilt.set(true); // A transcript rebuild can also remount the same message.
		reset();
		backend.flush();
		const held = sinceClear();
		expect(held).toContain("unmarked prompt");
		expect(zones(held)).toEqual(["first prompt", "next prompt"]);
		expect(held.match(/\x1b]133;[ABCD]/g)).toHaveLength(8);
	} finally {
		backend.stop();
		await driver.stop();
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
