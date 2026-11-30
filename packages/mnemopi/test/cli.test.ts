import { describe, expect, it } from "bun:test";
import { cmdRemember, runCli, withMemory } from "@oh-my-pi/pi-mnemopi/cli";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { TempDir } from "@oh-my-pi/pi-utils";
import { capture, owned } from "./helpers/Umnemopi1";

describe("CLI command handlers", () => {
	it("stores, recalls and manages scratchpad and banks in the configured directory", async () => {
		using temp = TempDir.createSync();
		for (const [args, output] of [
			[["store", "Project Alpha prefers terse answers", "cli", "0.7"], "Stored:"],
			[["recall", "Alpha", "5"], "Project Alpha prefers terse answers"],
			[["scratchpad", "write", "portable note"], "Scratchpad stored:"],
			[["scratchpad", "read"], "portable note"],
			[["bank", "create", "project_a"], "Created bank: project_a"],
			[["bank", "list"], "project_a"],
			[["bank", "delete", "project_a"], "Deleted bank: project_a"],
		] as const) {
			const io = capture({ dataDir: temp.path() });
			expect(await runCli(args, io.context)).toBe(0);
			expect(io.stdout).toContain(output);
			expect(io.stderr).toBe("");
		}
	});

	it("awaits the MCP server until stdin closes", async () => {
		const originalStream = Bun.stdin.stream;
		const ready = Promise.withResolvers<void>();
		let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
		let closed = false;
		const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
			start(streamController) {
				controller = streamController;
				ready.resolve();
			},
		});
		Bun.stdin.stream = () => input;
		try {
			let resolved = false;
			const cliPromise = runCli(["mcp"]).then(code => {
				resolved = true;
				return code;
			});
			await ready.promise;
			await Promise.resolve();
			expect(resolved).toBe(false);
			const activeController = controller;
			if (activeController === undefined) throw new Error("expected stdin stream controller");
			activeController.close();
			closed = true;
			expect(await cliPromise).toBe(0);
			expect(resolved).toBe(true);
		} finally {
			Bun.stdin.stream = originalStream;
			if (!closed) controller?.close();
		}
	});

	it.each(["store", "throw"] as const)("drains pending embeddings on %s before closing the bank", async mode => {
		using temp = TempDir.createSync();
		const dbPath = temp.join("mnemopi.db");
		const content = "alpha checklist for a short-lived CLI owner";
		const provider = {
			async *embed(texts: readonly string[]) {
				yield texts.map(text => [text.length]);
			},
		};
		await withMnemopiRuntimeOptions({ embeddings: { provider } }, async () => {
			if (mode === "store") expect(await cmdRemember([content, "cli"], capture({ dbPath }).context)).toBe(0);
			else
				await expect(
					withMemory({ dbPath }, async memory => {
						memory.remember(content, { source: "cli" });
						throw new Error("simulated CLI handler failure");
					}),
				).rejects.toThrow("simulated CLI handler failure");
		});
		using fresh = owned(new BeamMemory({ dbPath }));
		expect(fresh.db.query("SELECT embedding_json FROM memory_embeddings").all()).toEqual([
			{ embedding_json: `[${content.length}]` },
		]);
	});
});
