import { expect, it } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-ai";
import type { RpcCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";

/** Runs `commands` in order over real RPC mode, after `task` has run, and returns the level the session ends at. */
async function finalLevel(commands: RpcCommand[], task?: string): Promise<unknown> {
	using dir = TempDir.createSync("omp-rpc-set-model-effort-");
	const child = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "..", "fixtures", "model-effort-rpc-agent.ts")],
		{
			cwd: dir.path(),
			env: { ...Bun.env, PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		},
	);
	try {
		const send = async (batch: RpcCommand[]): Promise<void> => {
			for (const command of batch) child.stdin.write(`${JSON.stringify(command)}\n`);
			await child.stdin.flush();
		};
		const rest: RpcCommand[] = [...commands, { id: "state", type: "get_state" }];
		await send(task === undefined ? rest : [{ type: "prompt", message: task }]);
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (!isRecord(frame)) continue;
			if (task !== undefined && frame.type === "agent_end") await send(rest);
			if (frame.type !== "response") continue;
			if (frame.success !== true) throw new Error(`RPC command failed: ${JSON.stringify(frame)}`);
			if (frame.id === "state" && isRecord(frame.data)) return frame.data.configuredThinkingLevel;
		}
		throw new Error("RPC agent exited before answering get_state");
	} finally {
		child.kill();
		await child.exited;
	}
}

it("returns to the effort picked over RPC after a quick role with its own level", async () => {
	const level = await finalLevel([
		{ type: "set_thinking_level", level: Effort.XHigh },
		{ type: "set_model", provider: "openai", modelId: "gpt-5.6", role: "smol", thinkingLevel: Effort.Low },
		{ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-6" },
	]);
	expect(level).toBe(Effort.XHigh);
}, 30_000);

const gpt = { type: "set_model", provider: "openai", modelId: "gpt-5.6" } as const;
const opus = { type: "set_model", provider: "anthropic", modelId: "claude-opus-5-6" } as const;

it("set_model applies a quick role's level without replacing the user's choice for the model", async () => {
	const pickRole: RpcCommand[] = [
		{ ...gpt, thinkingLevel: Effort.High },
		opus,
		{ ...gpt, role: "smol", thinkingLevel: Effort.Low },
	];
	expect(await finalLevel(pickRole)).toBe("low");
	expect(await finalLevel([...pickRole, opus, gpt])).toBe("high");
}, 30_000);

it("a quick role does not carry its model's remembered effort to a third model", async () => {
	const level = await finalLevel([
		{ ...gpt, thinkingLevel: Effort.High },
		{ ...opus, thinkingLevel: Effort.Medium },
		{ ...gpt, role: "smol", thinkingLevel: Effort.Low },
		{ type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-6" },
	]);
	expect(level).toBe(Effort.Medium);
}, 30_000);

it("set_model remembers a level that is not the role's own", async () => {
	expect(
		await finalLevel([
			{ ...gpt, role: "smol", thinkingLevel: Effort.XHigh },
			{ ...opus, thinkingLevel: Effort.Medium },
			gpt,
		]),
	).toBe("xhigh");
}, 30_000);

it("set_model does not remember a role's level the model cannot run", async () => {
	const sonnet = { type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-6" } as const;
	expect(
		await finalLevel([
			{ ...sonnet, thinkingLevel: Effort.Low },
			opus,
			{ ...sonnet, role: "slow", thinkingLevel: Effort.Max },
			opus,
			sonnet,
		]),
	).toBe("low");
}, 30_000);

it("set_model with inherit starts at the remembered level", async () => {
	expect(
		await finalLevel([
			{ ...opus, thinkingLevel: Effort.Medium },
			{ ...gpt, thinkingLevel: Effort.High },
			{ ...opus, thinkingLevel: "inherit" },
		]),
	).toBe("medium");
}, 30_000);

it.each([
	{ level: "a quick role's own", role: "slow", thinkingLevel: Effort.Max, runs: "low" },
	{ level: "a chosen", role: undefined, thinkingLevel: Effort.High, runs: "high" },
])(
	"set_model with $level level runs at $runs in a task that said chillax",
	async ({ role, thinkingLevel, runs }) => {
		const sonnet = { type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-6" } as const;
		expect(await finalLevel([{ ...sonnet, role, thinkingLevel }], "chillax, wrap it up")).toBe(runs);
	},
	30_000,
);
