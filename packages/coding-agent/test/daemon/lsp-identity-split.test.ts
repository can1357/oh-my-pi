import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { ModuleClient, ModuleContext } from "../../src/daemon/module";
import { lspModule } from "../../src/daemon/modules/lsp";
import {
	LSP_ACQUIRE_METHOD,
	type LspAcquireResult,
	type LspServerParams,
	muxServerKey,
} from "../../src/lsp/mux/protocol";

/** No units yet: every instance key is free unless reserved. */
const CONTEXT = { unit: () => undefined } as unknown as ModuleContext;
const CLIENT: ModuleClient = { connectionId: crypto.randomUUID(), pid: 0, build: "" };

function acquire(server: LspServerParams): Promise<LspAcquireResult> {
	return lspModule.call!(CONTEXT, LSP_ACQUIRE_METHOD, server, CLIENT, undefined) as Promise<LspAcquireResult>;
}

afterEach(async () => {
	await lspModule.dispose?.();
});

describe("lsp acquire identity split", () => {
	it("names the inputs that split a server from a reserved one of the same command, never their values", async () => {
		const running: LspServerParams = {
			command: "fake-language-server",
			args: [],
			cwd: os.tmpdir(),
			env: { API_TOKEN: "secret-a" },
			initializationOptions: { shared: true, tsserver: { maxTsServerMemory: 4096 } },
		};
		expect((await acquire(running)).identitySplit).toBeUndefined();

		const split = await acquire({
			...running,
			env: { API_TOKEN: "secret-b" },
			initializationOptions: { shared: true, tsserver: { maxTsServerMemory: 8192 } },
		});
		expect(split.identitySplit).toEqual({
			differsFrom: muxServerKey(running),
			fields: ["env", "initializationOptions"],
			keys: ["env.API_TOKEN", "initializationOptions.tsserver.maxTsServerMemory"],
		});
		// Another command in the project is not a split of this one.
		expect((await acquire({ ...running, command: "other-language-server" })).identitySplit).toBeUndefined();
	});
});
