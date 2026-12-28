import { afterEach, expect, test, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { fakeJudge, judgedRule } from "./helpers/ttsr-judged-rules";

const SECRET = "hunter2-staging-token";
const QUESTION = "Does this call touch the vault?";

let kit: LeanSessionKit | undefined;

afterEach(async () => {
	await kit?.[Symbol.asyncDispose]();
	kit = undefined;
	vi.restoreAllMocks();
});

test.each(["session", "advisor"] as const)(
	"a gate judges the native Cursor frames of the %s with configured secrets masked",
	async caller => {
		kit = new LeanSessionKit("pi-gate-cursor-secrets-", { keys: ["cursor", "openai"] });
		await Bun.write(kit.dir.join("secrets.yml"), `- type: plain\n  content: ${SECRET}\n`);
		await Bun.write(kit.dir.join("WATCHDOG.yml"), "advisors:\n  - name: Reviewer\n    tools: [write]\n");
		const kept = kit.dir.join(`${SECRET}.txt`);
		await Bun.write(kept, "keep");
		const settings = Settings.isolated({
			"advisor.enabled": caller === "advisor",
			"secrets.enabled": "on",
			"tools.approvalMode": "yolo",
		});
		settings.setModelRole("advisor", "cursor/composer-1.5");
		const mcpManager = new MCPManager(kit.dir.path());
		vi.spyOn(mcpManager, "getConnectedServers").mockReturnValue(["files"]);
		const read = vi.spyOn(mcpManager, "readServerResource").mockResolvedValue({ contents: [] });
		const session = await kit.start({
			settings,
			model: getBundledModel("cursor", "composer-1.5") as Model,
			enableMCP: true,
			mcpManager,
			rules: [judgedRule("no-vault", { gate: "before", question: QUESTION })],
		});
		const { judge, requests } = fakeJudge({ [QUESTION]: 1 });
		vi.spyOn(session, "ruleJudge").mockReturnValue(judge);
		const agent = caller === "advisor" ? session.getAdvisorAgent()! : session.agent;
		let handlers: CursorExecHandlers | undefined;
		const capture: StreamFn = (_model, _context, options) => {
			handlers = options?.cursorExecHandlers as CursorExecHandlers | undefined;
			throw new Error("captured");
		};
		agent.streamFn = capture;
		await agent.prompt("Review the vault.");

		const deleted = await handlers!.delete({ path: `${SECRET}.txt`, toolCallId: "delete-1" });
		expect(JSON.stringify(deleted.content)).toContain("no-vault guidance");
		const resource = { server: "files", uri: `vault://${SECRET}/key` };
		for (const downloadPath of [undefined, `${SECRET}.txt`]) {
			await expect(handlers!.readMcpResource({ ...resource, downloadPath })).rejects.toThrow("no-vault guidance");
		}

		expect(read).not.toHaveBeenCalled();
		expect(await Bun.file(kept).text()).toBe("keep");
		expect(requests.length).toBeGreaterThanOrEqual(3);
		expect(JSON.stringify(requests)).not.toContain(SECRET);
	},
);
