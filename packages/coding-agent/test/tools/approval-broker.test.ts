import { describe, expect, it, vi } from "bun:test";
import type { ExtensionApprovalAnswer } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ApprovalBroker, type ApprovalRequestSubject } from "@oh-my-pi/pi-coding-agent/tools/approval";

const prompt = { full: "Allow tool: probe", compact: "Allow tool: probe", session: "Approve probe for this session" };
const buildPrompt = async () => prompt;
const subject = (approvalId: string): ApprovalRequestSubject => ({
	sessionId: "session",
	approvalId,
	toolCallId: `call-${approvalId}`,
	toolName: "probe",
	approvalMode: "always-ask",
	safetyChecks: false,
});
/** A broker reporting to no handlers and a throwaway journal. */
const newBroker = () => {
	const journal = SessionManager.inMemory();
	return new ApprovalBroker({ hasHandlers: () => false, emit: async () => {}, records: () => journal });
};

/** A dialog the test answers, recording the signal it was opened with. */
function dialog() {
	const opened = Promise.withResolvers<AbortSignal | undefined>();
	const answer = Promise.withResolvers<ExtensionApprovalAnswer>();
	const ui = {
		select: vi.fn(async () => undefined),
		approve: vi.fn(async (_prompt: unknown, options?: { signal?: AbortSignal }) => {
			opened.resolve(options?.signal);
			return answer.promise;
		}),
		notify: vi.fn(),
	};
	return { ui, opened: opened.promise, answer };
}

describe("ApprovalBroker", () => {
	it("settles once on the dialog's answer: a later extension answer is refused, not accepted and dropped", async () => {
		const broker = newBroker();
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("a"), answerable: true });
		await opened;
		answer.resolve("deny");
		expect(await outcome).toEqual({ answer: "deny", by: "local" });
		expect(broker.resolve("a", "once")).toBe(false);
		expect(broker.list()).toEqual([]);
		expect(ui.notify).not.toHaveBeenCalled();
	});

	it("an extension answer racing the dialog's is applied exactly when it was accepted", async () => {
		const broker = newBroker();
		const { ui, opened, answer } = dialog();
		const outcome = broker.request(ui, buildPrompt, { subject: subject("b"), answerable: true });
		const dialogSignal = await opened;
		answer.resolve("deny");
		const accepted = broker.resolve("b", "session");
		expect(accepted).toBe(true);
		expect(await outcome).toEqual({ answer: "session", by: "extension" });
		expect(dialogSignal?.aborted).toBe(true);
		expect(ui.notify).toHaveBeenCalledWith("Approval for probe answered by extension", "info");
	});

	it("aborting rejects the request, closes the dialog and turns a late answer away", async () => {
		const broker = newBroker();
		const { ui, opened } = dialog();
		const turn = new AbortController();
		const outcome = broker.request(ui, buildPrompt, {
			subject: subject("c"),
			answerable: true,
			signal: turn.signal,
		});
		const dialogSignal = await opened;
		expect(broker.list().map(open => open.approvalId)).toEqual(["c"]);
		turn.abort();
		await expect(outcome).rejects.toThrow(/Aborted/);
		expect(dialogSignal?.aborted).toBe(true);
		expect(broker.resolve("c", "once")).toBe(false);
		expect(broker.list()).toEqual([]);
	});
});
