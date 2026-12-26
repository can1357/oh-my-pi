/**
 * #11338: standalone image questions need a model registry to reach the provider.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { withReadProject } from "./helpers/Ucodingagen24";

// 1x1 PNG so the read tool's image loader accepts the file.
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// Custom vision provider with a real (dummy) inline key so it counts as
// available; its baseUrl points at a dead local port, so the completion attempt
// gets no answer and ends at the image question's timeout (200 ms, set below) —
// never the registry guard, and never a real network call.
const MODELS_YML = `providers:
  testvision:
    api: openai-completions
    baseUrl: http://127.0.0.1:1/v1
    apiKey: "test-key"
    models:
      - id: vmodel
        name: Vision Test
        input:
          - text
          - image
        contextWindow: 128000
        maxTokens: 4096
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
`;

it("omp read resolves a vision model for image questions", async () => {
	await withReadProject(async ({ projectDir, agentDir, read }) => {
		await Bun.write(
			path.join(projectDir, ".omp", "config.yml"),
			"images:\n  questionTimeoutMs: 200\n  fallbackRouting: auto\n",
		);
		await Bun.write(path.join(agentDir, "models.yml"), MODELS_YML);
		const png = path.join(projectDir, "test.png");
		await Bun.write(png, Buffer.from(PNG_1X1, "base64"));
		const { exitCode, output, error } = await read(`${png}?q=describe this image`);
		expect(exitCode).not.toBe(0);
		expect(`${output}\n${error}`).toContain("Image question timed out after 0.2s.");
	});
}, 60_000);
