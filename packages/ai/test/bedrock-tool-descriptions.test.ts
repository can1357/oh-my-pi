// AWS permits an omitted description but rejects a pruned empty string.
import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { bedrockTestModel, BEDROCK_TEST_CONTEXT } from "./helpers/bedrock-stream";
import { bedrockRequest } from "./helpers/uai4";

interface SentToolSpec {
	name: string;
	description?: string;
	inputSchema: { json: { type?: string; properties?: Record<string, unknown> } };
}

interface SentBody {
	toolConfig: { tools: Array<{ toolSpec: SentToolSpec }> };
}

it('omits a pruned empty description instead of sending description: ""', async () => {
	const parameters = type({ path: "string" });
	const body = await bedrockRequest<SentBody>(bedrockTestModel(), {
		...BEDROCK_TEST_CONTEXT,
		tools: [
			{ name: "read", description: "", parameters },
			{ name: "write", description: "Write a file", parameters },
		],
	});
	const [pruned, described] = body.toolConfig.tools.map(tool => tool.toolSpec);
	expect(pruned).not.toHaveProperty("description");
	expect(pruned).toMatchObject({ name: "read", inputSchema: { json: { type: "object", properties: { path: {} } } } });
	expect(described.description).toBe("Write a file");
});
