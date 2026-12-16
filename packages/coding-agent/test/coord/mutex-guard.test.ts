/**
 * `mutex.guards` seen from the command line: which segments of a bash line a
 * rule matches, the refusal for a `mutex` line that cannot be taken apart, and
 * the guard on a tool run as a command inside `bash`. The room's unit runs in
 * this process (see test/fixtures/coord-room.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import { mutexGuardRefusal } from "../../src/coord/guard";
import { CoordLink, setCoordLinkForTests } from "../../src/coord/link";
import { createToolCommandHandler } from "../../src/exec/tool-command-host";
import type { ToolSession } from "../../src/tools";
import { resolveToolCommand, type ToolCommandState } from "../../src/tools/tool-commands";
import { LocalCoordRoom } from "../fixtures/coord-room";

let room: LocalCoordRoom;
const links: CoordLink[] = [];

async function session(pid: number): Promise<CoordLink> {
	const link = new CoordLink({ connect: async () => room.as(pid), pid, replyMs: 200 });
	links.push(link);
	link.announce({ title: `session ${pid}` });
	await link.ready();
	return link;
}

beforeEach(() => {
	room = new LocalCoordRoom();
});

afterEach(() => {
	setCoordLinkForTests(undefined);
	for (const link of links.splice(0)) link.stop();
});

describe("mutex guards on a command line", () => {
	const rules = [{ mutex: "server-reboot", pattern: "\\b(reboot|poweroff)\\b" }];
	const refuse = (link: CoordLink, toolName: string, args: unknown, guards: typeof rules = rules) =>
		mutexGuardRefusal({ rules: guards, toolName, args, agent: "Main", link, registry: { get: () => undefined } });

	it("leaves the mutex command itself alone, and still guards what is chained behind it", async () => {
		const link = await session(100);
		for (const command of [
			'mutex acquire --name server-reboot --reason "restart the host"',
			"mutex release --name server-reboot",
		]) {
			expect(await refuse(link, "bash", { command })).toBeUndefined();
		}
		const everything = [{ ...rules[0]!, tool: "*" }];
		expect(
			await refuse(link, "mutex", { op: "acquire", name: "server-reboot", reason: "reboot" }, everything),
		).toBeUndefined();
		// The reboot itself, alone or chained behind a mutex command, still needs the mutex.
		expect(await refuse(link, "bash", { command: "ssh box reboot" })).toContain("server-reboot");
		expect(await refuse(link, "bash", { command: "mutex release --name x; ssh box reboot" })).toContain(
			"server-reboot",
		);
	});

	it("sends an agent without the mutex tool to its parent or the operator", async () => {
		const link = await session(100);
		const call = { rules, toolName: "bash", args: { command: "ssh box reboot" }, agent: "Worker", link };
		const registry = { get: () => undefined };
		const withTool = await mutexGuardRefusal({ ...call, registry });
		expect(withTool).toContain("mutex acquire --name server-reboot");
		const without = await mutexGuardRefusal({ ...call, registry, canAcquire: false });
		expect(without).toContain("server-reboot");
		expect(without).not.toContain("mutex acquire");
		expect(without).toMatch(/parent|operator/);
	});

	it("says how to write a mutex command it could not take apart, and accepts it single-quoted", async () => {
		const link = await session(100);
		const risky = { command: 'mutex acquire --name server-reboot --reason "restart $(hostname)"' };
		const refusal = await refuse(link, "bash", risky);
		expect(refusal).toBeDefined();
		// Unlike a call that only lacks the mutex, this refusal tells how to write the command.
		expect(refusal).not.toBe(await refuse(link, "bash", { command: "ssh box reboot" }));
		const quoted = { command: "mutex acquire --name server-reboot --reason 'restart $(hostname)'" };
		expect(await refuse(link, "bash", quoted)).toBeUndefined();
	});

	it("holds a tool run as a bash command to the guards naming that tool", async () => {
		const link = await session(100);
		setCoordLinkForTests(link);
		const executed: unknown[] = [];
		const deploySchema = type({ target: "string" });
		const deploy: AgentTool<typeof deploySchema> = {
			name: "deploy",
			label: "Deploy",
			description: "Fixture tool command.",
			parameters: deploySchema,
			async execute(_id, args) {
				executed.push(args);
				return { content: [{ type: "text", text: "deployed" }] };
			},
		};
		const toolCommands: ToolCommandState = {
			tools: new Map([["deploy", deploy]]),
			mountedNames: new Set(["deploy"]),
			builtInNames: new Set(),
			isActive: () => false,
			resolve: name => resolveToolCommand(toolCommands, name),
		};
		const handler = createToolCommandHandler({
			session: {
				cwd: os.tmpdir(),
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({
					"mutex.enabled": true,
					"mutex.guards": [{ mutex: "prod", tool: "deploy", pattern: "prod" }],
				}),
				getAgentId: () => "Main",
				toolCommands,
				isToolActive: (name: string) => name === "bash",
			} as unknown as ToolSession,
			toolCallId: "call",
		});
		const run = () => handler({ name: "deploy", argv: ["--target", "prod"], cwd: os.tmpdir(), stdin: "" });

		const refused = await run();
		expect(refused.exitCode).toBe(1);
		expect(refused.stderr).toContain("needs mutex `prod`");
		expect(executed).toEqual([]);

		await link.acquire("prod", "Main");
		expect((await run()).exitCode).toBe(0);
		expect(executed).toEqual([{ target: "prod" }]);
	});
});
