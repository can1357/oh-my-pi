import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

// A redirected endpoint's rows merge with `"described"` authority (DESCRIBED_ENDPOINT_ROWS). A row
// that trusts only its own thinking takes its own reasoning ahead of that rule; any other row keeps
// the catalog's reasoning unless its endpoint stated none.
const catalogRow: ModelSpec<"openai-completions"> = {
	id: "order-model",
	name: "Order model",
	provider: "custom",
	api: "openai-completions",
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768,
	maxTokens: 8192,
	thinking: { mode: "effort", efforts: [Effort.High] },
};

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "described-reasoning-order-"));
});

afterEach(async () => {
	await fs.rm(tempDir, { recursive: true, force: true });
});

async function merged(live: ModelSpec<"openai-completions">) {
	const { models } = await resolveProviderModels(
		{
			providerId: "custom",
			staticModels: [catalogRow],
			fetchDynamicModels: async () => [live],
			cacheDbPath: path.join(tempDir, "models.db"),
			dynamicInputAuthoritative: "described",
			dynamicReasoningAuthoritative: "described",
		},
		"online",
	);
	return models[0];
}

test("a described row whose every effort its endpoint does not list does not reason", async () => {
	const model = await merged({ ...catalogRow, reasoning: false, thinking: undefined, effortsUnlisted: true });
	expect(model?.reasoning).toBe(false);
	expect(model?.thinking).toBeUndefined();
});

test("a described row that states nothing of reasoning keeps the catalog's", async () => {
	const model = await merged({ ...catalogRow, reasoning: false, thinking: undefined });
	expect(model?.reasoning).toBe(true);
});

test("a described row whose endpoint states no reasoning does not reason", async () => {
	const model = await merged({
		...catalogRow,
		reasoning: false,
		thinking: undefined,
		endpointDescription: { reasoning: false },
	});
	expect(model?.reasoning).toBe(false);
});
