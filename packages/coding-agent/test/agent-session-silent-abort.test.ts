/**
 * `#handleAgentEvent` stamps `SILENT_ABORT_MARKER` on an aborted assistant `message_end` only while the
 * plan-internal abort flag is armed, consuming the flag; the stamp lands before the obfuscator's display copy.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, TextContent } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SILENT_ABORT_MARKER } from "@oh-my-pi/pi-coding-agent/session/messages";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

function expectMarked(message: AssistantMessage): void {
	expect(message.errorMessage).toBe(SILENT_ABORT_MARKER);
	expect(AIError.is(message.errorId, AIError.Flag.SilentAbort)).toBe(true);
}

async function flush(): Promise<void> {
	for (let i = 0; i < 3; i++) await Promise.resolve();
}

describe("AgentSession silent-abort marker stamping", () => {
	const harness = useSessionHarness();

	it.each([
		{ armed: true, stopReason: "aborted", marked: true, armedAfter: false },
		{ armed: false, stopReason: "aborted", marked: false, armedAfter: false },
		{ armed: true, stopReason: "stop", marked: false, armedAfter: true },
		{ armed: true, stopReason: "error", marked: false, armedAfter: true },
	] as const)("armed=$armed, $stopReason message_end: marked=$marked, armed after=$armedAfter", async c => {
		const { session } = harness.create();
		if (c.armed) session.markPlanInternalAbortPending();
		const message = assistantMessage("partial draft", { stopReason: c.stopReason });
		session.agent.emitExternalEvent({ type: "message_end", message });
		await flush();

		if (c.marked) expectMarked(message);
		else expect(message.errorMessage).toBeUndefined();
		expect(session.isPlanInternalAbortPending).toBe(c.armedAfter);
	});

	it("stamps before the obfuscator's display copy so the emitted event carries the marker", async () => {
		// Deobfuscating a placeholder yields new content, which forces the display-event spread copy.
		const obfuscator = new SecretObfuscator([{ type: "plain", content: "SECRET_VALUE" }]);
		const { session } = harness.create({ config: { obfuscator } });
		const seen: AgentSessionEvent[] = [];
		session.subscribe(event => seen.push(event));
		session.markPlanInternalAbortPending();

		const message = assistantMessage(obfuscator.obfuscate("hello SECRET_VALUE world"), { stopReason: "aborted" });
		session.agent.emitExternalEvent({ type: "message_end", message });
		await flush();

		expectMarked(message);
		const emitted = seen.find(event => event.type === "message_end")?.message;
		if (emitted?.role !== "assistant") throw new Error("expected an assistant message_end");
		expect(emitted).not.toBe(message);
		expect((emitted.content[0] as TextContent).text).toBe("hello SECRET_VALUE world");
		expectMarked(emitted);
		expect(session.isPlanInternalAbortPending).toBe(false);
	});
});
