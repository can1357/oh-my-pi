/**
 * Images attached during compaction survive the compaction queue:
 * `queueCompactionMessage` carries them (consuming the pending-image state) and
 * `flushCompactionQueue` forwards them on delivery. Restoring queued
 * image-messages into a draft that already holds images keeps the merged
 * `[Image #N]` markers aligned with the merged `pendingImages` order (#2531).
 */
import { beforeAll, describe, expect, test, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { Composer } from "../src/ui/composer/composer";
import { initTheme } from "../src/ui/theme/service";
import { pngImage as img } from "./helpers/tcodingagen16";

beforeAll(() => {
	initTheme();
});

function makeCtx(
	queue: CompactionQueuedMessage[] = [],
	sessionQueue: RestoredQueuedMessage[][] = [[], []],
	draft?: { text: string; images: ImageContent[] },
) {
	const composer = new Composer({ text: draft?.text ?? "" });
	composer.pendingImages.push(...(draft?.images ?? []));
	composer.pendingImageLinks.push(...(draft?.images ?? []).map(() => undefined));
	const session = {
		isStreaming: false,
		isCompacting: false,
		extensionRunner: undefined,
		customCommands: [],
		getQueuedMessages: () => ({ steering: [], followUp: [] }),
		clearQueue: () => ({ steering: sessionQueue[0], followUp: sessionQueue[1] }),
		dropQueuedMessages: () => {},
		prompt: vi.fn(
			async (_text: string, _options?: { images?: ImageContent[]; richText?: readonly RichTextPart[] }) => {},
		),
		followUp: vi.fn(async (_text: string, _images?: ImageContent[]) => {}),
	};
	const ctx = {
		session,
		compactionQueuedMessages: [...queue],
		composer,
		fileSlashCommands: new Set<string>(),
		locallySubmittedUserSignatures: new Set<string>(),
		isKnownSlashCommand: (text: string) => text.startsWith("/"),
		recordLocalSubmission: () => () => {},
		withLocalSubmission: async <T>(_text: string, run: () => Promise<T>) => run(),
		updatePendingMessagesDisplay: () => {},
		showError: () => {},
		showStatus: () => {},
	} as unknown as InteractiveModeContext;
	const restore = () => new InputController(ctx).restoreQueuedMessagesToEditor();
	return { ctx, session, composer, restore };
}

describe("compaction queue image forwarding", () => {
	test("queueCompactionMessage stores images, consumes pending-image state, and normalizes [] to undefined", () => {
		const image = img("aGVsbG8=");
		const { ctx, composer } = makeCtx();
		composer.pendingImages.push(image);
		composer.pendingImageLinks.push("clipboard");
		const helpers = new UiHelpers(ctx);
		helpers.queueCompactionMessage("look at this screenshot", "steer", [image]);
		helpers.queueCompactionMessage("no images here", "followUp", []);

		expect(ctx.compactionQueuedMessages).toEqual([
			{ text: "look at this screenshot", mode: "steer", images: [image] },
			{ text: "no images here", mode: "followUp", images: undefined },
		]);
		// Pending state is consumed so the next message does not resend the image.
		expect(composer.pendingImages).toEqual([]);
		expect(composer.pendingImageLinks).toEqual([]);
	});

	test("queues safe text and still delivers an anonymous secret atom after compaction", async () => {
		const { ctx, session } = makeCtx();
		const richText = ["use ", { type: "secret", id: "", ref: "opaque-token" }] as const;
		const helpers = new UiHelpers(ctx);
		helpers.queueCompactionMessage("use $$opaque-token$$", "steer", undefined, { richText });

		expect(ctx.compactionQueuedMessages[0]?.text).toBe("use ");
		await helpers.flushCompactionQueue();
		expect(session.prompt.mock.calls[0]?.[0]).toBe("use ");
		expect(session.prompt.mock.calls[0]?.[1]?.richText).toEqual(richText);
	});

	test("flush forwards images via session.prompt, or session.followUp on a willRetry flush", async () => {
		const image = img("d29ybGQ=");
		const first = makeCtx([{ text: "describe this", mode: "steer", images: [image] }]);
		await new UiHelpers(first.ctx).flushCompactionQueue({ willRetry: false });
		await Promise.resolve();
		await Promise.resolve();
		expect(first.session.prompt).toHaveBeenCalledTimes(1);
		expect(first.session.prompt.mock.calls[0]?.[0]).toBe("describe this");
		expect(first.session.prompt.mock.calls[0]?.[1]?.images).toEqual([image]);

		const retry = makeCtx([{ text: "and this one", mode: "followUp", images: [image] }]);
		await new UiHelpers(retry.ctx).flushCompactionQueue({ willRetry: true });
		expect(retry.session.followUp.mock.calls.map(call => call.slice(0, 2))).toEqual([["and this one", [image]]]);
	});
});

describe("compaction queue Alt+Up restore", () => {
	test("drains a compaction-queued skill and returns its images to the pending buffer", () => {
		const image = img("YmF6");
		const t = makeCtx([
			{ text: "/skill:foo bar", mode: "followUp", images: undefined },
			{ text: "look", mode: "steer", images: [image] },
		]);
		expect(t.restore()).toBe(2);
		expect(t.composer.expandedText()).toBe("look\n\n/skill:foo bar");
		expect(t.composer.pendingImages).toEqual([image]);
		expect(t.ctx.compactionQueuedMessages).toEqual([]);
	});

	test("session and compaction queues restore in pending-bar order", () => {
		const t = makeCtx(
			[
				{ text: "compaction steer", mode: "steer", images: undefined },
				{ text: "compaction followup", mode: "followUp", images: undefined },
			],
			[[{ text: "session steer" }], [{ text: "session followup" }]],
		);
		expect(t.restore()).toBe(4);
		expect(t.composer.expandedText()).toBe(
			"session steer\n\ncompaction steer\n\nsession followup\n\ncompaction followup",
		);
	});
});

describe("restoreQueuedMessagesToEditor image marker alignment", () => {
	const draftImg = img("ZHJhZnQ=");
	const restoreOver = (draftText: string, draftImages: ImageContent[], queued: RestoredQueuedMessage[]) => {
		const t = makeCtx([], [queued, []], { text: draftText, images: draftImages });
		t.restore();
		return t.composer;
	};

	test("renumbers queued markers past the draft's pending images, keeping WxH metadata", () => {
		const queuedImg = img("cXVldWVk");
		const composer = restoreOver(
			"[Image #1, 100x100] draft",
			[draftImg],
			[{ text: "look [Image #1, 800x600] now", images: [queuedImg] }],
		);
		// The draft image keeps slot 0; the queued image is appended at slot 1, so its marker becomes #2.
		expect(composer.expandedText()).toBe('look <IMG id="2" size="800x600"/> now\n\n[Image #1, 100x100] draft');
		expect(composer.pendingImages).toEqual([draftImg, queuedImg]);
	});

	test("accumulates the offset across multiple queued image-messages", () => {
		const [q1, q2a, q2b] = [img("cTE="), img("cTJh"), img("cTJi")];
		const composer = restoreOver(
			"see [Image #1]",
			[draftImg],
			[
				{ text: "first [Image #1]", images: [q1] },
				{ text: "second [Image #1] and [Image #2]", images: [q2a, q2b] },
			],
		);
		expect(composer.expandedText()).toBe(
			'first <IMG id="2"/>\n\nsecond <IMG id="3"/> and <IMG id="4"/>\n\nsee [Image #1]',
		);
		expect(composer.pendingImages).toEqual([draftImg, q1, q2a, q2b]);
	});

	test("leaves the queued text untouched when the draft has no pending images", () => {
		const queuedImg = img("cXVldWVk");
		const composer = restoreOver("", [], [{ text: "[Image #1] queued", images: [queuedImg] }]);
		expect(composer.expandedText()).toBe('<IMG id="1"/> queued');
		expect(composer.pendingImages).toEqual([queuedImg]);
	});
});
