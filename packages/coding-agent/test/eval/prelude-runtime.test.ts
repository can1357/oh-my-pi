import { afterAll, describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Message } from "@oh-my-pi/pi-ai";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import {
	callPythonTool,
	describePythonTools,
	disposeAllKernelSessions,
	executePython,
} from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { normalizeModelContextMessages } from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const IMAGE_DATA = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");

function definition(
	version: string,
	calls: unknown[],
	images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: IMAGE_DATA }],
): EvalPreludeDefinition {
	return {
		name: "fixture",
		documentation: `fixture ${version}`,
		javascript: `{
			globalThis.fixture = {
				version: ${JSON.stringify(version)},
				invoke: parameters => __omp_prelude__("fixture", parameters),
			};
		}`,
		python: `class _FixturePrelude:
    version = ${JSON.stringify(version)}

    async def invoke(self, **parameters):
        return await _omp_prelude("fixture", parameters)

fixture = _FixturePrelude()
del _FixturePrelude`,
		exports: ["fixture"],
		async invoke(parameters, context) {
			calls.push({
				parameters,
				session: context.session,
				toolCallId: context.toolCallId,
				cellTimeoutMs: context.cellTimeoutMs,
			});
			return {
				content: [{ type: "text", text: `host-${version}` }, ...images],
				details: { version },
			};
		},
	};
}

function session(getPreludes: () => readonly EvalPreludeDefinition[]): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getEvalPreludes: getPreludes,
	};
}

describe("eval prelude runtime", () => {
	afterAll(async () => {
		await Promise.all([disposeAllVmContexts(), disposeAllKernelSessions()]);
	});

	for (const language of ["js", "py"] as const) {
		it(`reports isError only on failed nested edits in ${language}`, async () => {
			await using dir = await TempDir.create("eval-nested-edit-");
			const file = dir.join("note.txt");
			await Bun.write(file, "before\n");
			const toolSession = { ...session(() => []), cwd: dir.path() };
			const edit = new EditTool(toolSession, "apply_patch") as AgentTool;
			toolSession.getToolByName = name => (name === edit.name ? edit : undefined);
			// Re-applying the same patch fails because the first call changed its old line.
			const input = JSON.stringify(
				"*** Begin Patch\n*** Update File: note.txt\n@@\n-before\n+after\n*** End Patch\n",
			);
			const code =
				language === "js"
					? `const args = { input: ${input} };
const success = await tool.edit(args);
const failure = await tool.edit(args);
print(JSON.stringify([Object.hasOwn(success, "isError"), failure.isError]));`
					: `import json
args = {"input": ${input}}
success = await tool.edit(args)
failure = await tool.edit(args)
print(json.dumps([success.isError, failure["isError"], failure.isError]))`;
			const options = { sessionId: `nested-edit-result-${language}`, cwd: toolSession.cwd };
			const result =
				language === "js"
					? await executeJs(code, { ...options, session: toolSession })
					: await executePython(code, { ...options, toolSession });
			expect(result.output.trim()).toBe(language === "js" ? "[false,true]" : "[false, true, true]");
			expect(result.exitCode).toBe(0);
			expect(await Bun.file(file).text()).toBe("after\n");
		});
	}

	it("lets a Python task that outlived its cell write(), and says why it cannot call a tool", async () => {
		await using dir = await TempDir.create("eval-leftover-task-");
		const toolSession = { ...session(() => []), cwd: dir.path() };
		const options = { sessionId: "leftover-task", cwd: dir.path(), toolSession };
		await executePython(
			`import asyncio
gate = asyncio.Event()
async def late_write():
    await gate.wait()
    write("late.txt", "late")
async def late_call():
    await gate.wait()
    await tool.read(path="late.txt")
writing = asyncio.create_task(late_write())
calling = asyncio.create_task(late_call())`,
			options,
		);
		const settled = await executePython(
			`gate.set()
await writing
try:
    await calling
except RuntimeError as error:
    print(error)`,
			options,
		);
		expect(settled.exitCode).toBe(0);
		expect(settled.output).toContain("a task left running after its cell cannot call tools");
		expect(await Bun.file(dir.join("late.txt")).text()).toBe("late");
	});

	for (const language of ["js", "py"] satisfies ("js" | "py")[]) {
		it(`preserves native frame pixels through ${language} bridge, print, Eval and provider normalization`, async () => {
			const seed = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
				"base64",
			);
			const pixels = await new Bun.Image(seed).resize(3840, 2160, { filter: "nearest" }).png().bytes();
			const original: ImageContent = {
				type: "image",
				mimeType: "image/png",
				data: Buffer.from(pixels).toBase64(),
				detail: "original",
				url: "https://images.example/frame.png",
				providerFile: { provider: "google", uri: "gs://frames/native.png" },
			};
			const ordinary: ImageContent = { ...original, detail: "high" };
			const calls: unknown[] = [];
			const prelude = definition("frames", calls, [original, ordinary]);
			const toolSession = session(() => [prelude]);
			toolSession.getEvalSessionId = () => `frame-fidelity-${language}`;
			const tool = new EvalTool(toolSession);
			const printImages = [original, ordinary].map(image =>
				language === "js"
					? `print(${JSON.stringify(image)});`
					: `print(json.loads(${JSON.stringify(JSON.stringify(image))}))`,
			);
			const code =
				language === "js"
					? `await fixture.invoke({});\n${printImages.join("\n")}`
					: `import json\nawait fixture.invoke()\n${printImages.join("\n")}`;
			const result = await tool.execute(`frame-fidelity-${language}`, { language, code, timeout: 45 });
			expect(result.details?.cells?.[0]?.status).toBe("complete");
			expect(calls).toHaveLength(1);
			// The cell's timeout reaches the prelude, which sizes calls that set no timeout from it.
			expect(calls[0]).toMatchObject({ cellTimeoutMs: 45_000 });
			const model = getBundledModels("openai")[0];
			if (!model) throw new Error("Missing bundled OpenAI model");
			const messages: Message[] = [
				{
					role: "toolResult",
					toolCallId: `frame-fidelity-${language}`,
					toolName: "eval",
					content: result.content,
					isError: false,
					timestamp: 1,
				},
			];
			const normalized = await normalizeModelContextMessages(messages, model, true);
			const message = normalized[0];
			if (!message || message.role !== "toolResult") throw new Error("Missing provider-bound Eval result");
			const images = message.content.filter((part): part is ImageContent => part.type === "image");
			expect(images).toHaveLength(4);
			for (const [index, image] of images.entries()) {
				const metadata = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
				if (index % 2 === 0) {
					expect([metadata.width, metadata.height]).toEqual([3840, 2160]);
					expect(image.detail).toBe("original");
					expect(image.url).toBe(original.url);
					expect(image.providerFile).toEqual(original.providerFile);
					expect(Buffer.from(image.data, "base64")).toEqual(Buffer.from(pixels));
				} else {
					expect([metadata.width, metadata.height]).toEqual([1568, 882]);
					expect(image.detail).toBe("high");
					expect(image.data).not.toBe(original.data);
					expect(image.url).toBeUndefined();
					expect(image.providerFile).toBeUndefined();
				}
			}
		}, 60_000);
	}

	const v1 = "{ text: 'host-v1', details: { version: 'v1' }, images: '(1 image displayed)' }";
	const v2 = "{ text: 'host-v2', details: { version: 'v2' }, images: '(1 image displayed)' }";
	const disabled = 'Eval prelude "fixture" is not enabled';
	const missing = 'Eval prelude "missing" is not enabled';
	/** Cells run in order; `swap` replaces the enabled preludes first; `calls` is the host invoke count after. */
	const SYNC_STEPS: Record<
		"js" | "py",
		({ swap?: "v2" | "none"; code: string; calls: number } & ({ out: string } | { error: string }))[]
	> = {
		js: [
			{
				code: "globalThis.savedFixtureInvoke = fixture.invoke; await fixture.invoke({ value: 1 })",
				out: v1,
				calls: 1,
			},
			{ code: "fixture.invoke === globalThis.savedFixtureInvoke", out: "true", calls: 1 },
			{ swap: "v2", code: "fixture.version", out: "v2", calls: 1 },
			{ code: "await fixture.invoke({ value: 3 })", out: v2, calls: 2 },
			{ swap: "none", code: "typeof fixture", out: "undefined", calls: 2 },
			{ code: "await globalThis.savedFixtureInvoke({ value: 2 })", error: disabled, calls: 2 },
			{ code: "await __omp_prelude__('missing', {})", error: missing, calls: 2 },
		],
		py: [
			{
				code: "saved_fixture = fixture\nsaved_fixture_invoke = fixture.invoke\nvalue = await fixture.invoke(value=1)\nprint(value['details']['version'])",
				out: "v1",
				calls: 1,
			},
			{ code: "print(fixture is saved_fixture)", out: "True", calls: 1 },
			{
				swap: "v2",
				code: "value = await fixture.invoke(value=3)\nprint(fixture.version, value['details']['version'])",
				out: "v2 v2",
				calls: 2,
			},
			{
				swap: "none",
				code: "print('fixture' in globals(), callable(saved_fixture_invoke))",
				out: "False True",
				calls: 2,
			},
			{ code: "await saved_fixture_invoke(value=2)", error: disabled, calls: 2 },
			{ code: "await _omp_prelude('missing', {})", error: missing, calls: 2 },
		],
	};

	for (const language of ["js", "py"] as const) {
		it(`synchronizes ${language} definitions, preserves cell state, and gates captured handles`, async () => {
			const calls: unknown[] = [];
			let current: readonly EvalPreludeDefinition[] = [definition("v1", calls)];
			const toolSession = session(() => current);
			const sessionId = `prelude-runtime-${language}`;
			const exec = (code: string) =>
				language === "js"
					? executeJs(code, { sessionId, session: toolSession, cwd: process.cwd() })
					: executePython(code, { sessionId, toolSession, cwd: process.cwd() });
			for (const [index, step] of SYNC_STEPS[language].entries()) {
				if (step.swap) current = step.swap === "none" ? [] : [definition(step.swap, calls)];
				const result = await exec(step.code);
				if ("error" in step) {
					expect(result.exitCode).toBe(1);
					expect(result.output).toContain(step.error);
				} else {
					expect(result.output.trim()).toBe(step.out);
					expect(result.exitCode).toBe(0);
				}
				if (index === 0) {
					expect(result.displayOutputs).toContainEqual({ type: "image", mimeType: "image/png", data: IMAGE_DATA });
					// A cell without a timeout says so with 0.
					expect(calls[0]).toMatchObject({ cellTimeoutMs: 0 });
				}
				expect(calls).toHaveLength(step.calls);
			}
		});
	}

	it("restores helpers and current capability preludes on Python %reset while clearing user state and tools", async () => {
		await using dir = await TempDir.create("eval-python-reset-");
		const cwd = dir.path();
		await Bun.write(dir.join("note.txt"), "from-disk");
		const sessionId = "prelude-runtime-python-reset";
		const pyPrelude = (name: string, python: string, exports: string[]): EvalPreludeDefinition => ({
			name,
			documentation: name,
			javascript: "",
			python,
			exports,
		});
		let preludes: readonly EvalPreludeDefinition[] = [
			pyPrelude(
				"alpha",
				"import asyncio\nshared_cap = await asyncio.sleep(0, result='alpha-v1')\nalpha_old = 'old-only'\n",
				["shared_cap", "alpha_old"],
			),
			pyPrelude("beta", "beta_value = 7\n", ["beta_value"]),
		];
		const toolSession: ToolSession = { ...session(() => preludes), cwd, getSessionId: () => sessionId };
		const options = { sessionId, cwd, toolSession, timeoutMs: 15_000 };

		const initial = await executePython("print('INIT', shared_cap, alpha_old, beta_value)", options);
		expect(initial.exitCode).toBe(0);
		expect(initial.output).toContain("INIT alpha-v1 old-only 7");

		// Replace `alpha` (with a top-level-await source and fewer exports) and remove `beta`.
		preludes = [
			pyPrelude("alpha", "import asyncio\nshared_cap = await asyncio.sleep(0, result='alpha-v2')\n", ["shared_cap"]),
		];
		const replaced = await executePython(
			"async def sh(command):\n    return 'custom'\nuser_flag = 1\n@tool\ndef user_ping() -> str:\n    return 'pong'\nprint('BEFORE', shared_cap, 'alpha_old' in globals(), 'beta_value' in globals(), await sh('x'))",
			options,
		);
		expect(replaced.exitCode).toBe(0);
		expect(replaced.output).toContain("BEFORE alpha-v2 False False custom");
		expect(await callPythonTool("user_ping", {}, options)).toEqual({ ok: true, value: "pong" });

		const sameCell = await executePython(
			[
				"%reset",
				"print('READ1', read('note.txt'))",
				"print('SH1', await sh('printf shell-ok'))",
				"print('CLEAN1', 'user_flag' in globals(), 'alpha_old' in globals(), 'beta_value' in globals(), tool.defined())",
				"print('CAP1', shared_cap)",
			].join("\n"),
			options,
		);
		expect(sameCell.exitCode).toBe(0);
		expect(sameCell.output).toContain("READ1 from-disk");
		expect(sameCell.output).toContain("SH1 shell-ok");
		expect(sameCell.output).toContain("CLEAN1 False False False []");
		expect(sameCell.output).toContain("CAP1 alpha-v2");

		const nextCell = await executePython(
			[
				"print('READ2', read('note.txt'))",
				"print('SH2', await sh('printf next-ok'))",
				"print('CLEAN2', 'user_flag' in globals(), tool.defined(), shared_cap)",
			].join("\n"),
			options,
		);
		expect(nextCell.exitCode).toBe(0);
		expect(nextCell.output).toContain("READ2 from-disk");
		expect(nextCell.output).toContain("SH2 next-ok");
		expect(nextCell.output).toContain("CLEAN2 False [] alpha-v2");
		expect(await callPythonTool("user_ping", {}, options)).toMatchObject({ ok: false });
		expect(await describePythonTools(["user_ping"], options)).toEqual({ tools: [], missing: ["user_ping"] });
	}, 60_000);
});
