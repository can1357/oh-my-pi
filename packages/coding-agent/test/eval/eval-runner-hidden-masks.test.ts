/**
 * Hidden Python cells share the session kernel, so a value one hidden cell assigned can be
 * printed by a later plain cell. That cell's output and record must stay masked by the
 * earlier cell's masking too.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { HiddenExecution } from "@oh-my-pi/pi-coding-agent/secrets/local-command";
import type { PythonExecutionMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EvalRunner } from "@oh-my-pi/pi-coding-agent/session/eval-runner";
import { TempDir } from "@oh-my-pi/pi-utils";

const ALPHA = "synthetic-alpha-value-7731";
const BETA = "synthetic-beta-value-9042";

/** A hidden run whose masking replaces `value` with `replacement`. */
function hiddenRun(recorded: string, value: string, replacement: string): HiddenExecution {
	return { recorded, mask: text => text.replaceAll(value, replacement), holdback: text => text.length };
}

describe("EvalRunner hidden masking", () => {
	let dir: TempDir | undefined;
	let runner: EvalRunner | undefined;

	afterEach(async () => {
		try {
			await runner?.disposeKernels();
		} finally {
			await dir?.remove();
			dir = undefined;
			runner = undefined;
		}
	});

	test("a later plain cell masks a value an earlier hidden cell assigned", async () => {
		dir = await TempDir.create("omp-eval-hidden-masks-");
		const cwd = dir.path();
		const messages: PythonExecutionMessage[] = [];
		const model = createMockModel({ handler: { content: ["ok"] } });
		runner = new EvalRunner(
			{
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.create(cwd, dir.join("sessions")),
				settings: Settings.isolated(),
				extensionRunner: () => undefined,
				isStreaming: () => false,
				appendSessionMessage: message => {
					messages.push(message);
				},
			},
			{ kernelOwnerId: "omp-test-eval-hidden-masks" },
		);

		await runner.executePython(`alpha = "${ALPHA}"`, undefined, {
			hidden: hiddenRun("alpha = <hidden>", ALPHA, "[alpha]"),
		});
		await runner.executePython(`beta = "${BETA}"`, undefined, {
			hidden: hiddenRun("beta = <hidden>", BETA, "[beta]"),
		});
		const plain = await runner.executePython("print(alpha)");

		expect(plain.output).toContain("[alpha]");
		expect(plain.output).not.toContain(ALPHA);
		expect(messages.at(-1)?.output).not.toContain(ALPHA);
	}, 120_000);
});
