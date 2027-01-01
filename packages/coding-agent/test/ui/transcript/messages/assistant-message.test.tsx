/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isSettled, type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { TSP_KINDS } from "@oh-my-pi/pi-wire";
import { SecretObfuscator } from "../../../../src/secrets/obfuscator";
import { SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "../../../../src/session/messages";
import { LIVE_DELEGATION_MESSAGE_TYPE } from "../../../../src/session/transcript/messages";
import { Transcript } from "../../../../src/ui/shell/transcript";
import { figureWorkSettled } from "../../../../src/ui/transcript/figures/svg";
import { AssistantMessageBlock } from "../../../../src/ui/transcript/messages/assistant-message";
import { CustomMessageBlock } from "../../../../src/ui/transcript/messages/frame";
import { nativeShell } from "../../../helpers/native-shell";
import { KITTY, single } from "./harness";

/** The 1×1 PNG the capture used (`"1x1 png"` in the inputs). */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type Content = AssistantMessage["content"][number];

const TS = 1_700_000_000_000;

function assistant(content: Content[], out: number, extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		usage: {
			input: 10,
			output: out,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10 + out,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		provider: "p",
		model: "m",
		api: "x",
		timestamp: TS,
		...extra,
	} as AssistantMessage;
}

test("a recovered turn shows a compact model and error reason without terminal formatting", () => {
	const message = assistant([], 0, {
		stopReason: "error",
		errorMessage: `503 \x1b[31mupstream\x1b[0m\r\n\tunavailable: ${"provider diagnostic ".repeat(8)}`,
		retryRecovery: {
			kind: "auto-retry",
			status: "recovered",
			attempt: 2,
			recoveredAt: new Date(TS).toISOString(),
			recovery: "model",
			note: "switched model; retried",
			supersededBy: { timestamp: TS + 1, provider: "anthropic", model: "claude-sonnet-4-5" },
		},
	});
	const transcript = new Transcript();
	const block = transcript.append(() => <AssistantMessageBlock model={{ message, finalized: true }} />);
	try {
		const { rows } = paintNode(staticEnvironment(loadThemeSync("dark")), block.node, 100);
		const row = rows.find(line => line.includes("503"));
		expect(row && stripEscapes(row).trim()).toMatch(
			/^503 upstream unavailable: .*… — recovered on anthropic\/claude-sonnet-4-5$/,
		);
		expect(row).not.toContain("\x1b[31m");
	} finally {
		transcript.clear();
	}
});

test("an aborted reply tells the host it was interrupted, an Esc interrupt drawing no label included", () => {
	const interrupted = (extra: Partial<AssistantMessage>) => {
		const node = single(
			<AssistantMessageBlock
				model={{ message: assistant([{ type: "text", text: "So the" }], 2, extra), finalized: true, now: () => 0 }}
			/>,
		);
		return (node.props() as { interrupted?: boolean }).interrupted;
	};
	expect(interrupted({ stopReason: "aborted", errorMessage: USER_INTERRUPT_LABEL })).toBe(true);
	expect(interrupted({ stopReason: "aborted" })).toBe(true);
	expect(interrupted({ stopReason: "aborted", errorMessage: SILENT_ABORT_MARKER })).toBeUndefined();
	expect(interrupted({})).toBeUndefined();
});

let transcript: Transcript | undefined;
afterEach(() => transcript?.clear());

/** Mounts one assistant block on a SIXEL terminal, 80 columns wide. */
function mountSixel(factory: () => JSXNode, { hyperlinks = true }: { hyperlinks?: boolean } = {}) {
	const caps = signal({ ...KITTY, images: "sixel" } satisfies typeof KITTY);
	const images = new TerminalImages({ capabilities: caps });
	const env = staticEnvironment(loadThemeSync("dark"), { images: driverImages(images, caps), hyperlinks });
	const shell = new Transcript();
	transcript = shell;
	const block = shell.append(factory);
	const frame = () => paintNode(env, block.node, 80);
	const paint = () => frame().rows.join("\n");
	return {
		block,
		images,
		frame,
		paint,
		settle: () => shell.settle(block),
		/** Paints, settles, waits for figure work and encoding, and returns the drawn rows. */
		async draw() {
			paint();
			shell.settle(block);
			await figureWorkSettled();
			paint();
			await images.whenEncoded();
			return paint();
		},
	};
}

const img = (alt: string, data = PNG_1X1) => `<img src="data:image/png;base64,${data}" alt="${alt}">`;

test("a text-only terminal keeps the prose around an SVG and points to its source instead of printing XML", () => {
	const text = "Before\n\n```svg\n<svg viewBox='0 0 180 48'>\n<rect width='178' height='46'/>\n</svg>\n```\n\nAfter";
	const message = assistant([{ type: "text", text }], 2);
	const renderSvg = signal(true);
	const node = single(
		<AssistantMessageBlock model={{ message, finalized: true, renderSvg, figureCell: () => undefined }} />,
	);
	const env = staticEnvironment(loadThemeSync("dark"));
	const paint = () => stripEscapes(paintNode(env, node, 80).rows.join("\n"));
	expect(paint()).not.toContain("viewBox");
	expect(paint()).toMatch(/Before[\s\S]*\/copy[\s\S]*After/);

	renderSvg.set(false);
	expect(paint()).toContain("viewBox");
});

test("a streaming reply on a text-only terminal holds an SVG fence out of scrollback and replaces it when settled", () => {
	const finalized = signal(false);
	const renderSvg = signal(true);
	const text = "Before\n\n```svg\n<svg viewBox='0 0 180 48'>\n<rect width='178' height='46'/>\n</svg>\n```\n\nAfter";
	const message = assistant([{ type: "text", text }], 2);
	const node = single(
		<AssistantMessageBlock model={{ message, transient: true, finalized, renderSvg, figureCell: () => undefined }} />,
	);
	const env = staticEnvironment(loadThemeSync("dark"));
	const streaming = paintNode(env, node, 80);
	expect(stripEscapes(streaming.rows.join("\n"))).toContain("viewBox");
	expect(stripEscapes(streaming.rows.slice(0, streaming.stable ?? 0).join("\n"))).not.toContain("viewBox");

	finalized.set(true);
	const settled = stripEscapes(paintNode(env, node, 80).rows.join("\n"));
	expect(settled).not.toContain("viewBox");
	expect(settled).toMatch(/Before[\s\S]*\/copy[\s\S]*After/);
});

test("a finished assistant SVG fence draws inline on SIXEL, not as XML", async () => {
	const finalized = signal(false);
	const renderSvg = signal(true);
	const text = "Before\n\n```svg\n<svg viewBox='0 0 80 32'><rect width='80' height='32'/></svg>\n```\n\nAfter";
	const message = assistant([{ type: "text", text }], 2);
	const view = mountSixel(() => <AssistantMessageBlock model={{ message, transient: true, finalized, renderSvg }} />);
	const streaming = view.frame();
	// The visible code is replaced at completion, so it cannot already be in scrollback.
	expect(streaming.rows.join("\n")).toContain("viewBox");
	expect(streaming.rows.slice(0, streaming.stable ?? 0).join("\n")).not.toContain("viewBox");
	finalized.set(true);
	view.settle();
	expect(isSettled(view.block.node)).toBe(false);
	await figureWorkSettled();
	expect(isSettled(view.block.node)).toBe(true);
	view.paint();
	await view.images.whenEncoded();
	const rows = view.paint();
	expect(rows).not.toContain("viewBox");
	expect(rows).toMatch(/Before[\s\S]*\x1bP[\d;]*q[\s\S]*After/);

	renderSvg.set(false);
	expect(view.paint()).toContain("viewBox");
});

test("live speech and delegations read as differently colored italic text in both renderers", async () => {
	await using ui = await nativeShell();
	const message = signal(assistant([{ type: "text", text: "I’ll check." }], 10));
	const spoken = () => <AssistantMessageBlock model={{ message, spoken: true, transient: true }} />;
	const delegated = () => (
		<CustomMessageBlock
			expanded={false}
			message={{ customType: LIVE_DELEGATION_MESSAGE_TYPE, content: "Check the last release." }}
		/>
	);
	ui.shell.transcript.append(spoken);
	ui.shell.transcript.append(delegated);
	expect(ui.node("text", "t0").p.spans).toEqual([{ t: "I’ll check.", s: "accent em" }]);
	expect(ui.node("text", "request").p.spans).toEqual([
		{ t: "Delegated to agent · ", s: "muted strong" },
		{ t: "Check the last release.", s: "muted em" },
	]);
	message.set(assistant([{ type: "text", text: "I’ll check *that*." }], 10));
	expect(ui.node("text", "t0").p.spans).toEqual([{ t: "I’ll check *that*.", s: "accent em" }]);
	const env = staticEnvironment(loadThemeSync("dark"));
	const speech = paintNode(env, single(spoken()), 80).rows.join("\n");
	const handoff = paintNode(env, single(delegated()), 80).rows.join("\n");
	expect(speech).toContain(env.theme().style("accent em", "I’ll check *that*."));
	expect(speech).not.toContain("gpt-live");
	expect(handoff).toContain(env.theme().style("muted em", "Check the last release."));
	expect(handoff).toContain("Delegated to agent");
});

test("assistant Markdown masks placeholders in prose and inline code in both renderers", async () => {
	const obfuscator = new SecretObfuscator([], "K".repeat(43));
	const named = obfuscator.registerNamedSecret("deploy-token", "never-shown-secret-value");
	const unknown = "$$C2FFEE7KQ4M2$$";
	const partial = "$$C2FFE$";
	const message = signal(
		assistant([{ type: "text", text: `Both \`echo ${named}\` and ${unknown}, then ${partial}` }], 10),
	);
	const ui = await nativeShell();
	await using _ = ui;
	const model = { message, transient: true, obfuscator: () => obfuscator };
	ui.shell.transcript.append(() => <AssistantMessageBlock model={model} />);

	const node = ui.node("md", "t0").p;
	expect(node.text).toContain("#deploy-token`");
	expect(node.text).not.toContain("C2FFE");
	expect(node.marks).toMatchObject([{ s: "warning strong" }, { s: "warning strong" }]);
	expect(JSON.stringify(node)).not.toContain(named);

	const env = staticEnvironment(loadThemeSync("dark"));
	const rows = paintNode(env, single(<AssistantMessageBlock model={model} />), 80).rows.join("\n");
	expect(stripEscapes(rows)).toContain("#deploy-token");
	expect(rows).not.toContain("C2FFE");
	expect(rows).not.toContain("never-shown-secret-value");
});

test.each(["answer", "tool call", "finalization"] as const)(
	"Tern shows only live progress for hidden thinking until %s",
	async end => {
		await using ui = await nativeShell();
		const thought: Content = { type: "thinking", thinking: "Private reasoning" };
		const message = signal(assistant([thought], 10));
		const hideThinking = signal(true);
		const finalized = signal(false);
		let now = 0;
		ui.shell.transcript.append(() => (
			<AssistantMessageBlock
				model={{ message, transient: true, finalized, hideThinking, thinkingRate: 12.5, now: () => now }}
			/>
		));
		const reply = ui.surface().main.find(node => node.p.role === "omp.assistant")!;
		const parts = () => ui.children(ui.get(reply.id));
		expect(parts()).toMatchObject([{ k: "row", p: { role: "omp.thinking.live" } }]);
		now = 1500;
		const codeOnly = "```ts\nconst privateReasoning = true;\n```";
		const reasoning: Content[] = [thought, { type: "thinking", thinking: codeOnly }];
		message.set(assistant(reasoning, 20));
		const progress = parts();
		expect(progress).toMatchObject([{ k: "row", p: { role: "omp.thinking.live" } }]);
		expect(ui.children(progress[0]!)).toMatchObject([
			{ k: "spinner" },
			{ k: "text", p: { spans: [{ t: "Thinking…" }] } },
			{ k: "elapsed", p: { age: 1500, format: "short" } },
			{ k: "rate", p: { value: 12.5, unit: "tok/s" } },
		]);
		const tree = JSON.stringify(ui.tree(reply.id));
		expect(tree).not.toContain(thought.thinking);
		expect(tree).not.toContain("privateReasoning");

		if (end === "answer") {
			hideThinking.set(false);
			expect(ui.node("md", "body").p.text).toContain(thought.thinking);
			hideThinking.set(true);
			expect(parts()).toMatchObject([{ k: "row", p: { role: "omp.thinking.live" } }]);
			message.set(assistant([...reasoning, { type: "text", text: "Visible answer" }], 25));
			expect(parts().map(node => node.p.text)).toEqual(["Visible answer"]);
		} else {
			if (end === "tool call")
				message.set(assistant([...reasoning, { type: "toolCall", id: "call_1", name: "read", arguments: {} }], 25));
			else finalized.set(true);
			expect(parts()).toEqual([]);
		}
	},
);

test("Tern appends consecutive reasoning summaries to one live timeline and settles their combined time", async () => {
	await using ui = await nativeShell();
	const first: Content = { type: "thinking", thinking: "**Designing the server**\n\n<!-- -->", itemId: "rs_1" };
	const second: Content = { type: "thinking", thinking: "**Choosing storage**", itemId: "rs_2" };
	const message = signal(assistant([first], 10));
	const finalized = signal(false);
	let now = 0;
	ui.shell.transcript.append(() => (
		<AssistantMessageBlock model={{ message, transient: true, finalized, now: () => now }} />
	));
	const section = ui.node("section");
	const body = ui.node("md", "body");
	const sections = () => ui.children(ui.get(section.parent!)).filter(child => child.k === "section");
	now = 1200;
	const prefix: Content[] = [
		{ ...first, duration: 1200 },
		{ type: "text", text: " " },
		{ type: "thinking", thinking: "<!-- -->" },
	];
	message.set(assistant(prefix, 15));
	expect(sections().map(node => node.p.role)).toEqual(["omp.thinking.live"]);
	message.set(assistant([...prefix, second], 22));
	expect(sections().map(node => node.id)).toEqual([section.id]);
	expect(ui.get(section.id).p).toMatchObject({ role: "omp.thinking.live", collapsed: false });
	expect(ui.get(body.id).p).toMatchObject({ text: "**Designing the server**\n\n**Choosing storage**", stream: true });

	ui.send({ ev: "toggle", sf: ui.sf, id: section.id, collapsed: true });
	message.set(assistant([...prefix, { ...second, duration: 850 }], 30));
	expect(ui.get(section.id).p.collapsed).toBe(true);
	finalized.set(true);
	expect(sections().map(node => node.id)).toEqual([section.id]);
	expect(ui.get(section.id).p).toMatchObject({ role: "omp.thinking", collapsed: true, took: 2050 });
	expect(ui.get(body.id).p.stream).toBeFalsy();
});

test("replayed thinking joins across item boundaries but stops at answers, tools and images", async () => {
	await using ui = await nativeShell();
	const thought = (thinking: string): Content => ({ type: "thinking", thinking, duration: 500 });
	const message = assistant(
		[
			thought("One"),
			thought("Two"),
			{ type: "text", text: "Progress" },
			thought("Three"),
			{ type: "toolCall", id: "call_1", name: "read", arguments: {} },
			thought("Four"),
			{ type: "image", data: PNG_1X1, mimeType: "image/png" },
			thought("Five"),
		],
		50,
	);
	ui.shell.transcript.append(() => <AssistantMessageBlock model={{ message, finalized: true }} />);
	const sections = ui.children(ui.get(ui.node("section").parent!)).filter(node => node.k === "section");
	expect(sections.map(node => [ui.children(node).find(child => child.k === "md")?.p.text, node.p.took])).toEqual([
		["One\n\nTwo", 1000],
		["Three", 500],
		["Four", 500],
		["Five", 500],
	]);
});

test("in Tern a finished reply keeps its SVG fence in its Markdown, for Tern to draw as it streamed", async () => {
	const ui = await nativeShell();
	await using _ = ui;
	const text = "Before\n\n```svg\n<svg viewBox='0 0 80 32'><rect width='80' height='32'/></svg>\n```\n\nAfter";
	const message = assistant([{ type: "text", text }], 2);
	ui.shell.transcript.append(() => (
		<AssistantMessageBlock model={{ message, finalized: true, renderSvg: true, now: () => 0 }} />
	));
	expect(String(ui.node("md", "t0").p.text)).toBe(text);
});

test("in Tern a streaming reply lifts its pictures as their tags close, side by side, into the nodes they settle in", async () => {
	const ui = await nativeShell();
	await using _ = ui;
	const finalized = signal(false);
	const reply = (text: string) => assistant([{ type: "text", text }], 2);
	const message = signal(reply(`Look:\n\n${img("a")}\n\n<img src="data:image/png`));
	ui.shell.transcript.append(() => (
		<AssistantMessageBlock model={{ message, transient: true, finalized, renderEmbeds: true, now: () => 0 }} />
	));
	const gallery = ui.node("col", "embeds:t0.1");
	expect(gallery.p.role).toBe("omp.embeds");
	expect(ui.children(gallery).map(n => n.p.alt)).toEqual(["a"]);
	// The tag still arriving shows nothing yet, not its source.
	const shown = ui.children(ui.get(gallery.parent!)).map(n => n.id.slice(n.id.lastIndexOf("/") + 1));
	expect(shown).toEqual(["t0", "embeds:t0.1"]);

	message.set(reply(`Look:\n\n${img("a")}\n\n${img("b")}\n\nAft`));
	expect(ui.node("md", "t0.2").p).toMatchObject({ text: "Aft", stream: true });
	message.set(reply(`Look:\n\n${img("a")}\n\n${img("b")}\n\nAfter`));
	const grown = ui.node("col", "embeds:t0.1");
	expect(grown.id).toBe(gallery.id);
	expect(ui.children(grown).map(n => [n.k, n.p.role, n.p.alt])).toEqual([
		["image", "omp.embed", "a"],
		["image", "omp.embed", "b"],
	]);
	const streamed = [...grown.c];
	finalized.set(true);
	const settled = ui.node("col", "embeds:t0.1");
	expect(settled.id).toBe(gallery.id);
	expect(settled.c).toEqual(streamed);
	expect(ui.node("md", "t0").p.text).toBe("Look:");
	expect(ui.node("md", "t0.2").p).toMatchObject({ text: "After" });
	expect(ui.node("md", "t0.2").p.stream).toBeFalsy();
});

test("a streaming reply plays a local video in Tern only when the embed is complete and images are enabled", async () => {
	const ui = await nativeShell();
	await using _ = ui;
	const showImages = signal(true);
	const finalized = signal(false);
	const reply = (text: string) => assistant([{ type: "text", text }], 2);
	const start = 'Before\n<video src="clips/A &amp; B.MP4" title="Demo">';
	const message = signal(reply(start));
	const embedHost = { cwd: () => import.meta.dir };
	ui.shell.transcript.append(() => (
		<AssistantMessageBlock
			model={{ message, transient: true, finalized, showImages, renderEmbeds: true, embedHost }}
		/>
	));
	expect(ui.node("md", "t0").p.text).toBe("Before");
	message.set(reply(`${start}</video>\nAfter`));
	const player = ui.node("media", "embed:t0.1");
	const clip = new URL("clips/A%20&%20B.MP4", import.meta.url);
	expect(player.p.path).toBe(Bun.fileURLToPath(clip));
	expect(ui.node("md", "t0.2").p.text).toBe("After");
	finalized.set(true);
	expect(ui.node("media").id).toBe(player.id);
	showImages.set(false);
	const hidden = ui.children(ui.get(player.parent!));
	expect(hidden.map(node => node.k)).toEqual(["md", "text", "md"]);
	expect(hidden[1]?.p.spans).toEqual([{ t: "Demo", href: clip.href }]);
});

test("a video title containing src= does not choose the player path", async () => {
	const ui = await nativeShell();
	await using _ = ui;
	const text = '<video title="Example src=sample.mp4" src="clip.mp4"></video>';
	const message = assistant([{ type: "text", text }], 2);
	const embedHost = { cwd: () => import.meta.dir };
	ui.shell.transcript.append(() => (
		<AssistantMessageBlock model={{ message, finalized: true, renderEmbeds: true, embedHost }} />
	));
	expect(ui.node("media").p.path).toBe(Bun.fileURLToPath(new URL("clip.mp4", import.meta.url)));
});

test("a video title can contain > while streaming and after settlement", async () => {
	const ui = await nativeShell();
	await using _ = ui;
	const finalized = signal(false);
	const text = '<video src="clip.mp4" title="A > B"></video>';
	const message = assistant([{ type: "text", text }], 2);
	const embedHost = { cwd: () => import.meta.dir };
	ui.shell.transcript.append(() => (
		<AssistantMessageBlock model={{ message, transient: true, finalized, renderEmbeds: true, embedHost }} />
	));
	const clip = Bun.fileURLToPath(new URL("clip.mp4", import.meta.url));
	expect(ui.node("media").p.path).toBe(clip);
	finalized.set(true);
	expect(ui.node("media").p.path).toBe(clip);
});

test("a video fallback strips control characters from the title without changing the destination", async () => {
	const ui = await nativeShell(undefined, { kinds: TSP_KINDS.filter(kind => kind !== "media") });
	await using _ = ui;
	const clip = new URL("clip.mp4", import.meta.url);
	const text = `<video src="${clip.href}" title="De\u0007mo"></video>`;
	const message = assistant([{ type: "text", text }], 2);
	ui.shell.transcript.append(() => <AssistantMessageBlock model={{ message, finalized: true, renderEmbeds: true }} />);
	expect(ui.node("text", "embed:t0").p.spans).toEqual([{ t: "Demo", href: clip.href }]);
});

test("a terminal without hyperlinks prints the titled video's destination", async () => {
	const text = '<video src="clip.mp4" title="Demo"></video>';
	const message = assistant([{ type: "text", text }], 2);
	const view = mountSixel(() => <AssistantMessageBlock model={{ message, finalized: true, renderEmbeds: true }} />, {
		hyperlinks: false,
	});
	const rows = await view.draw();
	expect(stripEscapes(rows)).toContain("clip.mp4 (Demo)");
	expect(rows).not.toContain("\x1b]8;");
});

test("streaming fenced video examples keep the incomplete tag on their last line", async () => {
	const ui = await nativeShell();
	await using _ = ui;
	const reply = (text: string) => assistant([{ type: "text", text }], 2);
	const tag = '<video src="clip.mp4">';
	const message = signal(reply(`\`\`\`html\n${tag}`));
	ui.shell.transcript.append(() => (
		<AssistantMessageBlock model={{ message, transient: true, finalized: false, renderEmbeds: true }} />
	));
	expect(ui.node("md", "t0").p.text).toContain(tag);
	message.set(reply(`- Example:\n  \`\`\`html\n  ${tag}`));
	expect(ui.node("md", "t0").p.text).toContain(tag);
	message.set(reply(`~~~html\n${tag}`));
	expect(ui.node("md", "t0").p.text).toContain(tag);
	message.set(reply(`~~~html\n${tag}\n~~~\n${tag}`));
	expect(String(ui.node("md", "t0").p.text).trimEnd()).toBe(`~~~html\n${tag}\n~~~`);
});

test("a video stays a link in a terminal and a code example stays literal", async () => {
	const text = '<video src="clip.mp4" title="Demo"></video>\n\n`<video src="example.mp4"></video>`';
	const message = assistant([{ type: "text", text }], 2);
	const view = mountSixel(() => <AssistantMessageBlock model={{ message, finalized: true, renderEmbeds: true }} />);
	const rows = await view.draw();
	expect(rows).toMatch(/\x1b\]8;;[^\x1b]*\/clip\.mp4\x1b\\/);
	const visible = stripEscapes(rows);
	expect(visible).toContain("▣ Demo");
	expect(visible).not.toContain("clip.mp4");
	expect(visible).toContain('<video src="example.mp4"></video>');
});

test("a Tern without media support gets a file link, and disabling embeds restores Markdown", async () => {
	const ui = await nativeShell(undefined, { kinds: TSP_KINDS.filter(kind => kind !== "media") });
	await using _ = ui;
	const renderEmbeds = signal(true);
	const clip = new URL("clip.mp4", import.meta.url);
	const text = `<video src="${clip.href}" />`;
	const message = assistant([{ type: "text", text }], 2);
	ui.shell.transcript.append(() => <AssistantMessageBlock model={{ message, finalized: true, renderEmbeds }} />);
	expect(ui.node("text", "embed:t0").p.spans).toEqual([{ t: clip.href, href: clip.href }]);
	renderEmbeds.set(false);
	expect(ui.node("md").p.text).toBe(text);
});

test("Tern leaves remote videos and unsupported containers out of the player", async () => {
	const ui = await nativeShell();
	await using _ = ui;
	const url = "https://example.org/clip.mp4";
	const sources = [url, "clip.mkv", "//host/share/clip.mp4", "file://host/share/clip.mp4"];
	const text = sources.map(src => `<video src="${src}" title="Demo"></video>`).join("\n");
	const message = assistant([{ type: "text", text }], 2);
	const embedHost = { cwd: () => import.meta.dir };
	ui.shell.transcript.append(() => (
		<AssistantMessageBlock model={{ message, finalized: true, renderEmbeds: true, embedHost }} />
	));
	const first = ui.node("text", "embed:t0");
	const notes = ui.children(ui.get(first.parent!));
	expect(notes.map(node => node.k)).toEqual(["text", "text", "text", "text"]);
	expect(notes.map(node => node.p.spans)).toEqual([
		[{ t: "Demo", href: url }],
		[{ t: "Demo", href: new URL("clip.mkv", import.meta.url).href }],
		[{ t: "//host/share/clip.mp4 (Demo)" }],
		[{ t: "file://host/share/clip.mp4 (Demo)" }],
	]);
});

test("assistant embeds draw their image and page still, but do not load when images are turned off", async () => {
	const showImages = signal(false);
	const capture = Promise.withResolvers<Uint8Array>();
	const calls: string[] = [];
	const png = Buffer.from(PNG_1X1, "base64");
	const text = [img("Image fixture"), "", '<iframe src="page.html" title="Page fixture"></iframe>', "", "After"];
	const message = assistant([{ type: "text", text: ["Before", ...text].join("\n") }], 2);
	const embedHost = {
		cwd: () => import.meta.dir,
		capturePage: (url: string) => {
			calls.push(url);
			return capture.promise;
		},
	};
	const view = mountSixel(() => (
		<AssistantMessageBlock model={{ message, finalized: true, showImages, renderEmbeds: true, embedHost }} />
	));
	try {
		expect(view.paint()).toMatch(/Image fixture[\s\S]*Page fixture/);
		expect(calls).toEqual([]);
		showImages.set(true);
		view.paint();
		view.settle();
		expect(isSettled(view.block.node)).toBe(false);
		expect(calls).toEqual([new URL("page.html", import.meta.url).href]);
		capture.resolve(png);
		await figureWorkSettled();
		expect(isSettled(view.block.node)).toBe(true);
		view.paint();
		await view.images.whenEncoded();
		const rows = view.paint();
		expect(rows.match(/\x1bP[\d;]*q/g)).toHaveLength(2);
		expect(rows).toMatch(/Before[\s\S]*Page fixture[\s\S]*\[Visit\][\s\S]*After/);
	} finally {
		capture.resolve(png);
	}
});

test("embeds at a reply's edges keep their image rows in the transcript block", async () => {
	const text = [img("Lead"), "", "Between", "", img("Tail")].join("\n");
	const view = mountSixel(() => (
		<AssistantMessageBlock
			model={{ message: assistant([{ type: "text", text }], 2), finalized: true, renderEmbeds: true }}
		/>
	));
	expect(await view.draw()).toMatch(/^\x1bP[\d;]*q[^\n]*\n\n[^\n]*Between[^\n]*\n\n\x1bP[\d;]*q[^\n]*$/);
});

test("an embedded picture taller than the figure room is fitted within its rows, following the room", async () => {
	const tall = await new Bun.Image(Buffer.from(PNG_1X1, "base64")).resize(16, 320).png().toBase64();
	const figureRows = signal(5);
	const message = assistant([{ type: "text", text: img("Tall", tall) }], 2);
	const view = mountSixel(() => (
		<AssistantMessageBlock model={{ message, finalized: true, renderEmbeds: true, figureRows }} />
	));
	// 16×320 px is 20 rows of 8×16 cells at its natural size.
	expect(await view.draw()).toMatch(/^\x1b7\x1b\[4A\x1bP[\d;]*q/m);
	figureRows.set(10);
	view.paint();
	await view.images.whenEncoded();
	expect(view.paint()).toMatch(/^\x1b7\x1b\[9A\x1bP[\d;]*q/m);
});

test("a leading assistant image keeps all its rows while encoding and after drawing", async () => {
	const data = await new Bun.Image(Buffer.from(PNG_1X1, "base64")).resize(48, 48).png().toBase64();
	const message = assistant([{ type: "image", mimeType: "image/png", data }], 2);
	const view = mountSixel(() => <AssistantMessageBlock model={{ message, finalized: true }} />);
	expect(view.frame().rows).toHaveLength(3);
	await view.images.whenEncoded();
	const { rows } = view.frame();
	expect(rows).toHaveLength(3);
	expect(rows[2]).toMatch(/\x1b7\x1b\[2A\x1bP[\d;]*q/);
});
