import { expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

it("calls no mounted command removed when a Cursor session resumes with a warm cache", async () => {
	await using kit = new LeanSessionKit("pi-cursor-head-", { keys: ["cursor"] });
	const model = getBundledModel("cursor", "composer-1.5");
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const start = async () => {
		const session = await kit.start({
			sessionManager,
			model,
			settings: Settings.isolated({ "compaction.enabled": false, "astGrep.enabled": true }),
		});
		const mock = createMockModel({
			provider: model.provider,
			id: model.id,
			handler: { content: ["ok"], usage: { input: 10, cacheWrite: 40_000 } },
		});
		session.agent.streamFn = mock.stream;
		return { session, mock };
	};
	const live = await start();
	expect(live.session.getMountedToolCommandNames()).toContain("ast_grep");
	await live.session.prompt("first");
	const sent = live.mock.calls[0]!.context;
	expect(sent.tools?.map(tool => tool.name)).toContain("ast_grep");

	const resumed = await start();
	await resumed.session.prompt("second");

	expect(resumed.mock.calls[0]!.context.tools).toEqual(sent.tools);
	expect(
		resumed.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		),
	).toEqual([]);
});
