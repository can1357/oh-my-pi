import { expect, it } from "bun:test";
import { callToolJson, handleJsonRpc, runStdio } from "@oh-my-pi/pi-mnemopi/mcp-server";
import { handleToolCall } from "@oh-my-pi/pi-mnemopi/mcp-tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { environment as env } from "./helpers/Umnemopi1";

function toolEnv(root: TempDir, bank?: string): Disposable {
	return env({ MNEMOPI_DATA_DIR: root.path(), MNEMOPI_NO_EMBEDDINGS: "1", MNEMOPI_MCP_BANK: bank });
}

it("stdio skips notifications, emits parse errors, and serves the next request", async () => {
	const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
	const listing = { jsonrpc: "2.0", method: "tools/list" };
	const input = [
		JSON.stringify(notification),
		'{"jsonrpc":"2.0",bad}',
		JSON.stringify({ ...listing, id: 8 }),
		// The transport closed without committing this last request with LF.
		JSON.stringify({ ...listing, id: 9 }),
	].join("\n");
	let output = "";
	await runStdio(new Blob([input]).stream(), {
		write: chunk => {
			output += chunk;
		},
	});
	const responses: unknown[] = output
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	expect(responses).toEqual([
		expect.objectContaining({ id: null, error: expect.objectContaining({ code: -32700 }) }),
		expect.objectContaining({
			id: 8,
			result: { tools: expect.arrayContaining([expect.objectContaining({ name: "mnemopi_stats" })]) },
		}),
	]);
	expect(await handleJsonRpc(listing)).toBeNull();
});

it("uses the default bank override and wraps the result as MCP text", async () => {
	using root = TempDir.createSync();
	using _settings = toolEnv(root, "env-bank");
	const remembered = await handleToolCall("mnemopi_remember", { content: "env bank memory" });
	expect(remembered.bank).toBe("env-bank");
	const response = await callToolJson("mnemopi_stats", {});
	expect(response.isError).toBeUndefined();
	expect(response.content[0]?.type).toBe("text");
	expect(JSON.parse(response.content[0]?.text ?? "{}")).toMatchObject({ status: "ok", bank: "env-bank" });
});

it("validates banks and uses canonical database paths", async () => {
	using root = TempDir.createSync();
	using _settings = toolEnv(root);
	for (const [bank, path] of [
		[undefined, root.join("mnemopi.db")],
		["work", root.join("banks", "work", "mnemopi.db")],
	] as const) {
		expect((await handleToolCall("mnemopi_diagnose", { bank })).db_path).toBe(path);
	}
	await expect(handleToolCall("mnemopi_diagnose", { bank: "../escape" })).rejects.toThrow();
});

it("links graph edges and queries related memories through the MCP tools", async () => {
	using root = TempDir.createSync();
	using _settings = toolEnv(root);
	const bank = "graph";
	const remember = async (content: string) => (await handleToolCall("mnemopi_remember", { content, bank })).memory_id;
	const source = await remember("Graph source memory about Ada");
	const target = await remember("Graph target memory about Ada");
	const link = await handleToolCall("mnemopi_graph_link", {
		source_id: source,
		target_id: target,
		relationship: "supports",
		weight: 0.75,
		bank,
	});
	expect(link).toMatchObject({ status: "linked", bank });
	const query = await handleToolCall("mnemopi_graph_query", {
		seed_memory_id: source,
		edge_type: "supports",
		min_weight: 0.7,
		max_hops: 1,
		bank,
	});
	expect(query).toMatchObject({
		status: "ok",
		count: 1,
		related_memories: [{ memoryId: target, edgeType: "supports", weight: 0.75, depth: 1 }],
	});
});
