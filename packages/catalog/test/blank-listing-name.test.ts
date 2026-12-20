/**
 * An empty or whitespace name in a listing is no name, in every mapper that reads one
 * (`listingName`): the row takes the name the mapper gives an unnamed row, never a blank one,
 * and a blank name does not hide a later name field.
 */
import { describe, expect, test } from "bun:test";
import { ollamaCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/ollama";
import {
	kimiCodeModelManagerOptions,
	novitaModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const GATEWAY = "https://gateway.example/v1";

async function names(fetchDynamicModels: (() => Promise<readonly ModelSpec[] | null>) | undefined) {
	const rows = (await fetchDynamicModels?.()) ?? [];
	return Object.fromEntries(rows.map(row => [row.id, row.name]));
}

describe("a blank listing name is no name", () => {
	test.each(["", "   "])("Kimi Code's display_name %p falls back to the listing's id", async blank => {
		const fetch: FetchImpl = async () => Response.json({ data: [{ id: "kimi-blank-9", display_name: blank }] });
		const options = kimiCodeModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch });
		expect(await names(options.fetchDynamicModels)).toEqual({ "kimi-blank-9": "kimi-blank-9" });
	});

	test.each(["", "   "])("Novita's display_name %p does not hide its title", async blank => {
		const fetch: FetchImpl = async () =>
			Response.json({
				data: [
					{
						id: "review/novita-blank-9",
						display_name: blank,
						title: "Novita Title",
						endpoints: ["chat/completions"],
						max_output_tokens: 8_192,
					},
				],
			});
		const options = novitaModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch });
		expect(await names(options.fetchDynamicModels)).toEqual({ "review/novita-blank-9": "Novita Title" });
	});

	test.each(["", "   "])("an Ollama Cloud tag named %p takes its model id", async blank => {
		const fetch: FetchImpl = async input =>
			String(input).endsWith("/api/tags")
				? Response.json({ models: [{ model: "ollama-blank-9", name: blank }] })
				: Response.json({ capabilities: ["completion"] });
		const options = ollamaCloudModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch });
		expect(await names(options.fetchDynamicModels)).toEqual({ "ollama-blank-9": "ollama-blank-9" });
	});
});
