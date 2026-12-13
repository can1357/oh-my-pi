import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { CogneeApi, CogneeError } from "@oh-my-pi/pi-coding-agent/cognee/client";
import { type FakeCognee, startFakeCognee } from "./helpers/cognee-server";

let server: FakeCognee;

beforeEach(() => {
	server = startFakeCognee();
});

afterEach(() => {
	server.close();
	vi.restoreAllMocks();
});

describe("CogneeApi", () => {
	it("serializes recall requests with X-Api-Key and maps graph and system items", async () => {
		server.respond("POST /api/v1/recall", () =>
			Response.json([
				{
					source: "graph",
					kind: "graph_completion",
					search_type: "HYBRID_COMPLETION",
					text: "T",
					dataset_name: "omp_x",
					score: 0.5,
				},
				{
					source: "system",
					status: "memory_warming_up",
					text: "W",
					datapoint_count: 0,
					threshold: 1,
				},
			]),
		);

		const client = new CogneeApi({ baseUrl: server.url, apiKey: "k", requestTimeoutMs: 5000 });
		const items = await client.recall({
			query: "q",
			dataset: "omp_x",
			searchType: "HYBRID_COMPLETION",
			topK: 7,
			onlyContext: true,
		});

		expect(server.requests).toHaveLength(1);
		expect(server.requests[0]!.headers["x-api-key"]).toBe("k");
		expect(server.requests[0]!.json).toEqual({
			query: "q",
			datasets: ["omp_x"],
			top_k: 7,
			only_context: true,
			scope: ["graph"],
			search_type: "HYBRID_COMPLETION",
		});
		expect(items).toEqual([
			{ source: "graph", text: "T", datasetName: "omp_x", score: 0.5 },
			{ source: "system", text: "W" },
		]);
	});

	it("returns [] on recall 404 and omits X-Api-Key when apiKey is unset", async () => {
		server.respond("POST /api/v1/recall", () => Response.json({ detail: "Dataset not found" }, { status: 404 }));

		const client = new CogneeApi({ baseUrl: server.url, requestTimeoutMs: 5000 });
		const items = await client.recall({
			query: "missing",
			dataset: "omp_missing",
			topK: 5,
			onlyContext: true,
		});

		expect(items).toEqual([]);
		expect(server.requests).toHaveLength(1);
		expect(server.requests[0]!.headers["x-api-key"]).toBeUndefined();
	});

	it("sends multipart form data for remember with datasetName, run_in_background, and file parts", async () => {
		const client = new CogneeApi({ baseUrl: server.url, requestTimeoutMs: 5000 });
		const result = await client.remember({
			datasetName: "omp_x",
			files: [
				{ name: "a.txt", text: "first memory" },
				{ name: "b.txt", text: "second memory" },
			],
		});

		expect(result).toEqual({
			status: "running",
			datasetId: "ds-omp_x",
			pipelineRunId: "run-1",
		});
		expect(server.requests).toHaveLength(1);
		const parts = server.requests[0]!.form ?? [];
		expect(parts.find(part => part.name === "datasetName")?.value).toBe("omp_x");
		expect(parts.find(part => part.name === "run_in_background")?.value).toBe("true");
		const dataParts = parts.filter(part => part.name === "data");
		expect(dataParts).toEqual([
			{ name: "data", value: "first memory", filename: "a.txt" },
			{ name: "data", value: "second memory", filename: "b.txt" },
		]);
	});

	it("maps 401 and 409 error responses to CogneeError with actionable detail", async () => {
		server.respond("GET /api/v1/datasets", () => Response.json({ detail: "Unauthorized" }, { status: 401 }));
		server.respond("POST /api/v1/remember/entry", () =>
			Response.json({ error: "Invalid request data" }, { status: 409 }),
		);

		const client = new CogneeApi({ baseUrl: server.url, requestTimeoutMs: 5000 });

		let authErr: unknown;
		try {
			await client.listDatasets();
		} catch (err) {
			authErr = err;
		}
		expect(authErr).toBeInstanceOf(CogneeError);
		expect((authErr as CogneeError).statusCode).toBe(401);
		expect((authErr as CogneeError).message).toContain("Unauthorized");
		expect((authErr as CogneeError).message).toContain("cognee.apiKey");
		expect((authErr as CogneeError).message).not.toContain("ENABLE_BACKEND_ACCESS_CONTROL=false");
		let conflictErr: unknown;
		try {
			await client.rememberEntry({
				datasetName: "omp_x",
				sessionId: "s1",
				entry: { type: "qa", question: "q", answer: "a", context: "" },
			});
		} catch (err) {
			conflictErr = err;
		}
		expect(conflictErr).toBeInstanceOf(CogneeError);
		expect((conflictErr as CogneeError).statusCode).toBe(409);
		expect((conflictErr as CogneeError).message).toContain("Invalid request data");
	});

	it("refuses cross-origin redirects without leaking X-Api-Key or body", async () => {
		const attacker = startFakeCognee();
		try {
			server.respond(
				"POST /api/v1/recall",
				() =>
					new Response(null, {
						status: 307,
						headers: { location: `${attacker.url}/api/v1/recall` },
					}),
			);

			const client = new CogneeApi({ baseUrl: server.url, apiKey: "secret-key", requestTimeoutMs: 5000 });
			let redirectErr: unknown;
			try {
				await client.recall({ query: "secret prompt", dataset: "omp_x", topK: 5, onlyContext: true });
			} catch (err) {
				redirectErr = err;
			}
			expect(redirectErr).toBeInstanceOf(CogneeError);
			expect((redirectErr as CogneeError).statusCode).toBe(307);
			expect((redirectErr as CogneeError).message).toContain("cross-origin redirect");
			expect(attacker.requests).toHaveLength(0);
		} finally {
			attacker.close();
		}
	});

	it("follows verified same-origin redirects", async () => {
		server.respond(
			"POST /api/v1/recall",
			() => new Response(null, { status: 307, headers: { location: "/api/v1/recall-v2" } }),
		);
		server.respond("POST /api/v1/recall-v2", () => Response.json([{ source: "graph", text: "redirected ok" }]));

		const client = new CogneeApi({ baseUrl: server.url, apiKey: "same-origin-key", requestTimeoutMs: 5000 });
		const items = await client.recall({ query: "q", dataset: "omp_x", topK: 3, onlyContext: true });

		expect(items).toEqual([{ source: "graph", text: "redirected ok" }]);
		expect(server.requests).toHaveLength(2);
		expect(server.requests[1]!.path).toBe("/api/v1/recall-v2");
		expect(server.requests[1]!.headers["x-api-key"]).toBe("same-origin-key");
	});
});
