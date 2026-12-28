/**
 * A request the main loop sent mounts its reply view before the provider
 * answers (most providers emit the reply's `message_start` only then), so the
 * connection line has a place in the transcript from the first second.
 */
import { describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { AssistantView } from "@oh-my-pi/pi-coding-agent/modes/types";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

async function fixture() {
	const requests = new RequestMonitor();
	const ctx = createInteractiveModeContext({ session: { requests } });
	const controller = new EventController(ctx);
	controller.watchRequests(ctx.session);
	const views: AssistantView[] = [];
	const present = ctx.presentAssistant;
	ctx.presentAssistant = vi.fn((...args: Parameters<typeof present>) => {
		const view = present(...args);
		views.push(view);
		return view;
	});
	const remove = vi.spyOn(ctx.shell.transcript, "remove");
	/** Let the queued request-start handler run. */
	const settle = () => controller.runSerialized(async () => {});
	return { requests, ctx, controller, views, remove, settle };
}

describe("EventController pending replies", () => {
	it("mounts the reply of a sent request, and the reply's message_start adopts it", async () => {
		const { requests, ctx, controller, views, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		expect(views).toHaveLength(1);
		expect(views[0]!.request.peek()).toBe(trace);

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
		expect(views).toHaveLength(1);
		expect(ctx.streaming).toBe(views[0]);
	});

	it("removes the reply of a request whose loop ended without one", async () => {
		const { requests, controller, views, remove, settle } = await fixture();
		requests.begin(model);
		await settle();
		requests.release();
		await controller.handleEvent({ type: "agent_pause", messages: [], yielded: false, awaiting: false });

		expect(remove).toHaveBeenCalledWith(views[0]!.block);
	});

	it("restores the reply of a request in flight when the view's transcript is rebuilt, and none once it ended", async () => {
		const { requests, ctx, controller, views, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		// A focus rebuild: the providers held message_start, so only the trace can bring the reply back.
		controller.resetTranscriptAnchors();
		controller.restorePendingReply(ctx.session);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);

		requests.release();
		controller.resetTranscriptAnchors();
		controller.restorePendingReply(ctx.session);
		expect(views).toHaveLength(2);
	});

	it("keeps a pending reply below a prompt whose event arrived after the request went out", async () => {
		const { requests, controller, views, remove, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "go" }], attribution: "user", timestamp: Date.now() },
		});

		expect(remove).toHaveBeenCalledWith(views[0]!.block);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);
	});

	it("keeps a pending reply below a displayed custom message whose event arrived after the request went out", async () => {
		const { requests, ctx, controller, views, remove, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "custom",
				customType: "voice-prompt",
				content: "go",
				display: true,
				attribution: "user",
				timestamp: Date.now(),
			},
		});

		expect(remove).toHaveBeenCalledWith(views[0]!.block);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
		expect(views).toHaveLength(2);
		expect(ctx.streaming).toBe(views[1]);
	});

	it("keeps a pending reply below a reconciled optimistic /skill: card (#22861)", async () => {
		const { requests, ctx, controller, views, remove, settle } = await fixture();
		ctx.optimisticSkillMessagePending = true;
		const trace = requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "run the skill",
				display: true,
				attribution: "user",
				timestamp: Date.now(),
			},
		});

		expect(ctx.reconcileOptimisticSkillMessage).toHaveBeenCalledTimes(1);
		expect(remove).toHaveBeenCalledWith(views[0]!.block);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
		expect(views).toHaveLength(2);
		expect(ctx.streaming).toBe(views[1]);
	});

	it("does not remount a pending reply for a hidden custom message", async () => {
		const { requests, controller, views, remove, settle } = await fixture();
		requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "custom",
				customType: "hidden-note",
				content: "quiet",
				display: false,
				timestamp: Date.now(),
			},
		});

		expect(remove).not.toHaveBeenCalled();
		expect(views).toHaveLength(1);
	});

	it("keeps a pending reply below a fileMention whose event arrived after the request went out", async () => {
		const { requests, controller, views, remove, settle } = await fixture();
		const trace = requests.begin(model);
		await settle();
		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "fileMention",
				files: [{ path: "foo.ts", content: "export {};" }],
				timestamp: Date.now(),
			},
		});

		expect(remove).toHaveBeenCalledWith(views[0]!.block);
		expect(views).toHaveLength(2);
		expect(views[1]!.request.peek()).toBe(trace);
	});
});
