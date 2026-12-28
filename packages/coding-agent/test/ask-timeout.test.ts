import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AskToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/ask";
import { Settings } from "../src/config/settings";
import type { ExtensionUIDialogOptions, ExtensionUISelectItem } from "../src/extensibility/extensions";
import type { ToolSession } from "../src/tools";
import { AskTool } from "../src/tools/ask";
import { HookSelector } from "../src/ui/overlays/pickers/hook-selector";
import { mountLayer } from "./helpers/layer-terminal";

type AskExecutionResult = AgentToolResult<AskToolDetails>;
type AskSelect = (
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<string | undefined>;

const DB_FORM = `<form>
  <p>Which database?</p>
  <label><input type="radio" name="db" value="sqlite"> SQLite</label>
  <label><input type="radio" name="db" value="postgres" checked> Postgres</label>
</form>`;

async function drainMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

function createAskTool(): AskTool {
	return new AskTool({
		hasUI: true,
		settings: Settings.isolated({
			"ask.timeout": 0.01,
			"ask.notify": "off",
			"speech.enabled": false,
		}),
		getPlanModeState: () => ({ enabled: false }),
	} as unknown as ToolSession);
}

function selectContext(select: AskSelect, extra: Record<string, unknown> = {}) {
	const abort = vi.fn();
	const context = {
		hasUI: true,
		ui: { select, input: vi.fn(), editor: vi.fn(), ...extra },
		abort,
	} as unknown as AgentToolContext;
	return { context, abort };
}

/** `settled` resolves once the ask settles either way; awaiting it never depends on how many microtasks that takes. */
function runAsk(html: string, context: AgentToolContext) {
	const outcome: { result?: AskExecutionResult; rejection?: unknown; settled?: Promise<void> } = {};
	outcome.settled = createAskTool()
		.execute("ask-timeout", { html }, undefined, undefined, context)
		.then(
			value => {
				outcome.result = value;
			},
			error => {
				outcome.rejection = error;
			},
		);
	return outcome;
}

describe("AskTool timeout", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	beforeEach(() => vi.useFakeTimers());

	it.each(["automatic", "reset", "queued"] as const)("submits the fallback from a %s countdown", async mode => {
		let controls: ExtensionUIDialogOptions | undefined;
		const presented = Promise.withResolvers<void>();
		const { context, abort } = selectContext(
			(_title, _options, options) => {
				controls = options;
				if (mode === "reset") options?.onTimeoutStart?.();
				presented.resolve();
				return Promise.withResolvers<string | undefined>().promise;
			},
			{ timeoutStartsOnPresentation: mode === "queued" },
		);
		const outcome = runAsk(DB_FORM, context);
		await presented.promise;
		if (mode === "reset") {
			vi.advanceTimersByTime(9);
			controls?.onTimeoutReset?.();
			vi.advanceTimersByTime(9);
		} else if (mode === "queued") {
			vi.advanceTimersByTime(10);
		}
		await drainMicrotasks();
		expect(outcome.result).toBeUndefined();
		if (mode === "queued") controls?.onTimeoutStart?.();
		vi.advanceTimersByTime(mode === "reset" ? 1 : 10);
		await outcome.settled;
		expect(outcome.rejection).toBeUndefined();
		expect(outcome.result?.details).toMatchObject({
			answers: [{ name: "db", question: "Which database?", answer: "Postgres" }],
			timedOut: true,
		});
		expect(abort).not.toHaveBeenCalled();
	});

	it("keeps answered fields and defaults the rest when a later field times out", async () => {
		const countdownStarted = Promise.withResolvers<void>();
		const select = vi.fn<AskSelect>(async (title, _options, dialogOptions) => {
			if (title === "Which database?") return "SQLite";
			dialogOptions?.onTimeoutStart?.();
			countdownStarted.resolve();
			return Promise.withResolvers<string | undefined>().promise;
		});
		const { context, abort } = selectContext(select);
		const tail = `<p>Which auth?</p>
  <label><input type="radio" name="auth" value="jwt" checked> JWT</label>
  <label>Notes <textarea name="notes">none</textarea></label>`;
		const outcome = runAsk(DB_FORM.replace("</form>", `${tail}</form>`), context);

		await countdownStarted.promise;
		vi.advanceTimersByTime(10);
		await outcome.settled;

		expect(outcome.rejection).toBeUndefined();
		expect(select).toHaveBeenCalledTimes(2);
		expect(outcome.result?.content[0]).toEqual({
			type: "text",
			text: `No answer before the timeout; submitted the form's current values:\n${JSON.stringify(
				{ db: "sqlite", auth: "jwt", notes: "none" },
				null,
				2,
			)}`,
		});
		expect(outcome.result?.details?.timedOut).toBe(true);
		expect(abort).not.toHaveBeenCalled();
	});

	it("notifies callers when the selector countdown starts and resets", () => {
		const onTimeoutStart = vi.fn();
		const onTimeoutReset = vi.fn();
		const selector = mountLayer(() =>
			HookSelector({
				title: "Pick one",
				options: ["SQLite", "Postgres"],
				onSelect: vi.fn(),
				onCancel: vi.fn(),
				timeout: 10,
				onTimeoutStart,
				onTimeoutReset,
			}),
		);

		selector.handleInput("j");

		expect(onTimeoutStart).toHaveBeenCalledTimes(1);
		expect(onTimeoutReset).toHaveBeenCalledTimes(1);
		selector.dispose();
	});
});
