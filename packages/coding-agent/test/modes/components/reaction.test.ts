import { afterAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AssistantView, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { splitReaction } from "@oh-my-pi/pi-coding-agent/session/transcript/reaction";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { blockText } from "../../helpers/transcript-text";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { assistantMessage } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const W = 60;

const msg = (text: string) => assistantMessage([{ type: "text", text }], { model: "m" });
const user = (text: string) => ({ role: "user", content: text, timestamp: 0 }) as AgentMessage;

/** A transcript over a fixture context: messages drawn by the real presenter. */
function transcript(settings = Settings.isolated()): {
	ctx: InteractiveModeContext;
	rows(): string[];
	/** The user bubble's top padding row (where the badge lands). */
	bubbleTop(): string;
	reply(view: AssistantView): string;
} {
	const ctx = createInteractiveModeContext({ settings });
	const rows = () => renderTranscript(ctx, W);
	return {
		ctx,
		rows,
		bubbleTop: () => rows()[0] ?? "",
		reply: view => blockText(view.block, W).trim(),
	};
}

it.each([
	// An opening emoji lifts out, consuming the whitespace after it.
	["👍\nSure.", { emoji: "👍", body: "Sure.", pending: false }],
	["👍   Sure.", { emoji: "👍", body: "Sure.", pending: false }],
	["👍Sure.", { emoji: "👍", body: "Sure.", pending: false }],
	["👨‍👩‍👧‍👦 \n\nok", { emoji: "👨‍👩‍👧‍👦", body: "\nok", pending: false }],
	["👍🏽", { emoji: "👍🏽", body: "", pending: false }],
	["👍 done\nmore", { emoji: "👍", body: "done\nmore", pending: false }],
	["🙂🙂\n", { emoji: "🙂", body: "🙂\n", pending: false }],
	// Nothing decided yet: empty, blank, or an incomplete sequence.
	["", { body: "", pending: true }],
	["   ", { body: "   ", pending: true }],
	["🇺", { body: "🇺", pending: true }],
	["👨\u200D", { body: "👨\u200D", pending: true }],
	// Non-emoji text is prose.
	["Hello", { body: "Hello", pending: false }],
	["1. First", { body: "1. First", pending: false }],
])("splitReaction(%p)", (text, expected) => {
	expect(splitReaction(text)).toEqual(expected);
});

describe("agent reactions in the transcript", () => {
	it("badges the user bubble on the opening emoji and strips it from the reply", () => {
		const t = transcript();
		t.ctx.presentMessage(user("ship it?"));
		const reply = t.ctx.presentAssistant();
		reply.transient.set(true);

		reply.message.set(msg("🚀"));
		expect(t.reply(reply)).toBe("");
		expect(t.bubbleTop()).toEndWith("🚀");

		reply.message.set(msg("🚀 Shipping now."));
		expect(t.reply(reply)).toBe("Shipping now.");
		expect(t.bubbleTop()).toEndWith("🚀");

		reply.transient.set(false);
		reply.finalized.set(true);
		expect(t.reply(reply)).toBe("Shipping now.");
		expect(t.bubbleTop()).toEndWith("🚀");
	});

	it("withholds incomplete emoji sequences while streaming", () => {
		const t = transcript();
		t.ctx.presentMessage(user("hi"));
		const reply = t.ctx.presentAssistant();
		reply.transient.set(true);

		reply.message.set(msg("🇺"));
		expect(t.reply(reply)).toBe("");
		expect(t.bubbleTop()).not.toContain("🇺");

		reply.message.set(msg("🇺🇸 sounds good"));
		expect(t.reply(reply)).toBe("sounds good");
		expect(t.bubbleTop()).toEndWith("🇺🇸");
	});

	it("badges a finalized lone emoji with no newline and strips it from the reply", () => {
		const t = transcript();
		t.ctx.presentMessage(user("hi"));
		const reply = t.ctx.presentAssistant(msg("👍"));
		expect(t.reply(reply)).toBe("");
		expect(t.bubbleTop()).toEndWith("👍");
	});

	it("rebuilds the badge from persisted text and looks past turn attachments to the bubble", () => {
		const t = transcript();
		t.ctx.presentMessage(user("see @file"));
		t.ctx.present(() => jsx("text", { text: "file mention block" }));
		const reply = t.ctx.presentAssistant(msg("✅ Done."));
		expect(t.bubbleTop()).toEndWith("✅");
		expect(t.reply(reply)).toBe("Done.");
	});

	it("never reacts past an earlier reply: a post-tool continuation keeps its emoji verbatim", () => {
		const t = transcript();
		t.ctx.presentMessage(user("run tests"));
		t.ctx.presentAssistant(msg("Running."));
		t.ctx.present(() => jsx("text", { text: "tool card" }));
		const continuation = t.ctx.presentAssistant(msg("🎉 All green."));
		expect(t.bubbleTop()).not.toContain("🎉");
		expect(t.reply(continuation)).toBe("🎉 All green.");
	});

	it("keeps the opening emoji in the reply while it streams and after, when tui.reactions is off", () => {
		const t = transcript(Settings.isolated({ "tui.reactions": false }));
		t.ctx.presentMessage(user("ship it?"));
		const reply = t.ctx.presentAssistant();
		reply.transient.set(true);

		reply.message.set(msg("🚀"));
		expect(t.reply(reply)).toBe("🚀");
		expect(t.bubbleTop()).not.toContain("🚀");

		reply.message.set(msg("🚀 Shipping now."));
		reply.transient.set(false);
		reply.finalized.set(true);
		expect(t.reply(reply)).toBe("🚀 Shipping now.");
		expect(t.bubbleTop()).not.toContain("🚀");
	});

	it("rebuilds a persisted reply with its opening emoji and no badge when tui.reactions is off", () => {
		const t = transcript(Settings.isolated({ "tui.reactions": false }));
		const helpers = new UiHelpers(t.ctx);
		t.ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		t.ctx.sessionManager.appendMessage({ role: "user", content: "see @file", timestamp: 0 });
		t.ctx.sessionManager.appendMessage(msg("✅ Done."));
		const context = t.ctx.sessionManager.buildSessionContext({ transcript: true });

		helpers.renderSessionContext(context);

		const reply = t.ctx.transcriptBlocks.get(context.messages[1]!)!;
		expect(blockText(reply, W).trim()).toBe("✅ Done.");
		expect(t.bubbleTop()).not.toContain("✅");
	});
});
