import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	available,
	embed,
	resetEmbeddingProviderForTests,
	setEmbeddingProviderForTests,
	setLocalModelInitializerForTests,
} from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { logger } from "@oh-my-pi/pi-utils";
import { environment, LOCAL_EMBEDDING_ENV } from "./helpers/Umnemopi1";

const EMBED_FAILED = "mnemopi: embedding provider failed";
const LOAD_FAILED = "mnemopi: local embedding model failed to load";

async function* failingEmbed(): AsyncGenerator<number[][]> {
	yield* [];
	throw new Error("provider exploded");
}

afterEach(resetEmbeddingProviderForTests);

describe("embedding failure logging (#2322)", () => {
	it.each([
		["local load", false, "debug"],
		["local load", true, "warn"],
		["runtime provider", false, "debug"],
		["runtime provider", true, "warn"],
		["globally installed provider", false, "debug"],
	] as const)("logs %s failure with debug=%s at %s", async (failure, debug, level) => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		resetEmbeddingProviderForTests();
		const logged = spyOn(logger, level).mockImplementation(() => {});
		const other = spyOn(logger, level === "debug" ? "warn" : "debug").mockImplementation(() => {});
		try {
			const local = failure === "local load";
			if (local)
				setLocalModelInitializerForTests(async () => {
					throw new Error("onnx init blew up");
				});
			if (failure === "globally installed provider") setEmbeddingProviderForTests({ embed: failingEmbed });
			const embeddings = failure === "runtime provider" ? { provider: { embed: failingEmbed } } : undefined;
			expect(await withMnemopiRuntimeOptions({ debug, embeddings }, () => embed(["one", "two"]))).toBeNull();
			const message = local ? LOAD_FAILED : EMBED_FAILED;
			expect(logged).toHaveBeenCalledWith(
				message,
				expect.objectContaining(
					local
						? { model: expect.any(String), error: expect.stringContaining("onnx init blew up") }
						: { textCount: 2, error: expect.stringContaining("provider exploded") },
				),
			);
			expect(other).not.toHaveBeenCalledWith(message, expect.anything());
		} finally {
			logged.mockRestore();
			other.mockRestore();
		}
	});

	it("logs a throwing availability probe and reports the provider unavailable", async () => {
		using _settings = environment({ MNEMOPI_NO_EMBEDDINGS: undefined });
		const debug = spyOn(logger, "debug").mockImplementation(() => {});
		try {
			setEmbeddingProviderForTests({
				embed: failingEmbed,
				available: () => {
					throw new Error("availability probe exploded");
				},
			});
			expect(await available()).toBe(false);
			expect(debug).toHaveBeenCalledWith(
				"mnemopi: embedding provider availability check failed",
				expect.objectContaining({ error: expect.stringContaining("availability probe exploded") }),
			);
		} finally {
			debug.mockRestore();
		}
	});
});
