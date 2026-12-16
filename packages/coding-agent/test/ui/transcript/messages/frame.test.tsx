/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import {
	CustomMessageBlock,
	type FramedMessage,
	type FrameRenderer,
	HookMessageBlock,
	MessageFrame,
	SpokenTurnBlock,
} from "../../../../src/ui/transcript/messages/frame";
import { region, screenSuite, single } from "./harness";

test("wrapped user speech is left-aligned inside a right-aligned bubble", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const block = single(<SpokenTurnBlock text={"Hello\nA long utterance needs to wrap."} />);
	const rows = paintNode(env, block, 22).rows;
	const text = rows.map(stripEscapes);
	expect(text.map(row => row.trim())).toEqual(["Hello", "A long utterance", "needs to wrap."]);
	expect(new Set(text.map(row => row.search(/\S/))).size).toBe(1);
	expect(rows.map(visibleWidth)).toEqual([21, 21, 21]);
	const theme = env.theme();
	const [ink] = theme.style("customMessageLabel em", "Hello").split("Hello");
	const [fill] = theme.bg("userMessageBg", "text").split("text");
	expect(rows[0]).toContain(`${ink}Hello`);
	for (const row of rows) expect(row).toContain(fill);
});

interface FrameInputs {
	message: FramedMessage;
	role: string;
	collapseAfterLines?: number;
	icon?: string;
	borderColor?: string;
	customRenderer?: string;
}

/** The capture's renderers, by how the inputs describe them. */
function renderer(doc: string | undefined): FrameRenderer | undefined {
	if (!doc || doc.startsWith("returns undefined")) return undefined;
	if (doc.startsWith("throws")) {
		return () => {
			throw new Error("boom");
		};
	}
	if (doc.startsWith("always")) {
		const same = <text spans={[{ t: "custom same" }]} wrap="word" />;
		return () => same;
	}
	const flip = doc.startsWith("undefined while collapsed");
	return expanded =>
		flip && !expanded ? undefined : (
			<text spans={[{ t: `custom ${expanded ? "expanded" : "collapsed"}`, s: "accent" }]} wrap="word" />
		);
}

/** Stage labels of the frame cases. */
function frameStage(expanded: { set(value: boolean): void }, label: string): void {
	if (label === "expanded") expanded.set(true);
	else if (label === "native toggle collapsed") expanded.set(false);
	else throw new Error(`unknown stage ${label}`);
}

screenSuite("message-frame", corpusCase => {
	const inputs = corpusCase.inputs as FrameInputs;
	const expanded = signal(false);
	const icon = inputs.icon === "<icon.package>" ? { icon: "icon.package" } : inputs.icon ? { glyph: inputs.icon } : {};
	return {
		node: region(
			<MessageFrame
				message={inputs.message}
				role={inputs.role}
				{...icon}
				borderColor={inputs.borderColor}
				collapseAfterLines={inputs.collapseAfterLines}
				renderer={renderer(inputs.customRenderer)}
				expanded={expanded}
				onToggle={open => expanded.set(open)}
			/>,
		),
		apply: label => frameStage(expanded, label),
	};
});

screenSuite("custom-message", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: FramedMessage & { role: string };
	};
	const expanded = signal(false);
	return {
		node: region(<CustomMessageBlock message={inputs.message} expanded={expanded} />),
		apply: label => frameStage(expanded, label),
	};
});

screenSuite("hook-message", corpusCase => {
	const inputs = corpusCase.inputs as { message: FramedMessage };
	const expanded = signal(false);
	return {
		node: region(<HookMessageBlock message={inputs.message} expanded={expanded} />),
		apply: label => frameStage(expanded, label),
	};
});
