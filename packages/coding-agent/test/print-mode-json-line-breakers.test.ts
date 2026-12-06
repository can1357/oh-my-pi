/**
 * `--mode json` emits one event per line. NEL, LINE SEPARATOR and PARAGRAPH SEPARATOR are
 * line breaks for `str.splitlines()` readers (httpx `iter_lines`), so a tool result carrying
 * them raw split an event and the consumer's `json.loads` failed on half a record.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { fakePrintSession } from "./helpers/ucodingagen17";

/** Python `str.splitlines()` boundaries. */
const SPLITLINES = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;

afterEach(() => {
	vi.restoreAllMocks();
});

describe("print-mode JSON line breakers", () => {
	it("keeps a tool result with U+0085/U+2028/U+2029 on one line that round-trips", async () => {
		const output = `N:"\u0085",L:"\u2028",P:"\u2029",slash:\\\u0085`;
		const writes: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
			const chunk = args[0];
			writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString());
			const cb = args[args.length - 1];
			if (typeof cb === "function") (cb as (err?: Error | null) => void)(null);
			return true;
		});
		let subscriber: ((event: AgentSessionEvent) => void) | undefined;
		const session = fakePrintSession({
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				subscriber = listener;
				return () => {};
			},
			prompt: async () => {
				subscriber?.({
					type: "tool_execution_end",
					toolCallId: "call-1",
					toolName: "bash",
					result: { content: [{ type: "text", text: output }] },
					isError: false,
				} as unknown as AgentSessionEvent);
				return true;
			},
		});

		expect(await runPrintMode(session, { mode: "json", initialMessage: "hello" })).toBe(0);

		const lines = writes
			.join("")
			.split(SPLITLINES)
			.filter(line => line.length > 0);
		const events = lines.map(line => JSON.parse(line) as { type: string; result?: { content: { text: string }[] } });
		const toolEnd = events.find(event => event.type === "tool_execution_end");
		expect(toolEnd?.result?.content[0]?.text).toBe(output);
	});
});
