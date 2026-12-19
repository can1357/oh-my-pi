export interface RecordedFormPart {
	name: string;
	value: string;
	filename?: string;
}

export interface RecordedCogneeRequest {
	method: string;
	path: string;
	search: string;
	headers: Record<string, string>;
	json?: unknown;
	form?: RecordedFormPart[];
}

export type CogneeRouteHandler = (request: RecordedCogneeRequest, raw: Request) => Response | Promise<Response>;

export interface FakeCognee {
	readonly url: string;
	readonly requests: RecordedCogneeRequest[];
	respond(route: string, handler: CogneeRouteHandler): void;
	close(): void;
}

export function startFakeCognee(): FakeCognee {
	const requests: RecordedCogneeRequest[] = [];
	const handlers = new Map<string, CogneeRouteHandler>();
	const datasets = new Map<string, { id: string; name: string }>();
	let entryCount = 0;

	const ensureDataset = (name: string) => {
		const existing = datasets.get(name);
		if (existing) return existing;
		const created = { id: `ds-${name}`, name };
		datasets.set(name, created);
		return created;
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(raw) {
			const parsedUrl = new URL(raw.url);
			const headers: Record<string, string> = {};
			for (const [key, value] of raw.headers.entries()) {
				headers[key.toLowerCase()] = value;
			}

			const recorded: RecordedCogneeRequest = {
				method: raw.method,
				path: parsedUrl.pathname,
				search: parsedUrl.search,
				headers,
			};

			const contentType = headers["content-type"] ?? "";
			if (contentType.includes("application/json")) {
				const text = await raw.text();
				if (text) recorded.json = JSON.parse(text);
			} else if (contentType.includes("multipart/form-data")) {
				const fd = await raw.formData();
				const parts: RecordedFormPart[] = [];
				for (const [name, value] of fd.entries()) {
					if (typeof value === "string") {
						parts.push({ name, value });
					} else {
						parts.push({ name, value: await value.text(), filename: value.name });
					}
				}
				recorded.form = parts;
			}

			requests.push(recorded);

			const key = `${raw.method} ${parsedUrl.pathname}`;
			const override = handlers.get(key);
			if (override) {
				return await override(recorded, raw);
			}

			if (key === "GET /health") {
				return Response.json({ status: "ready", health: "healthy", version: "1.6.12-test" });
			}
			if (key === "GET /api/v1/datasets") {
				return Response.json([...datasets.values()]);
			}
			if (key === "POST /api/v1/datasets") {
				const body = recorded.json as { name?: unknown } | undefined;
				const name = typeof body?.name === "string" ? body.name : "unnamed";
				return Response.json(ensureDataset(name));
			}
			if (key === "POST /api/v1/recall") {
				return Response.json([]);
			}
			if (key === "POST /api/v1/remember") {
				const datasetName = recorded.form?.find(part => part.name === "datasetName")?.value ?? "unnamed";
				const ds = ensureDataset(datasetName);
				return Response.json({
					status: "running",
					dataset_name: ds.name,
					dataset_id: ds.id,
					pipeline_run_id: "run-1",
				});
			}
			if (key === "POST /api/v1/remember/entry") {
				entryCount++;
				return Response.json({
					status: "session_stored",
					entry_type: "qa",
					entry_id: `qa-${entryCount}`,
				});
			}
			if (key === "POST /api/v1/improve") {
				return Response.json({ stages: [] });
			}
			if (key === "GET /api/v1/datasets/status/memory") {
				return Response.json({});
			}
			return Response.json({ detail: "Not Found" }, { status: 404 });
		},
	});

	return {
		url: server.url.origin,
		requests,
		respond(route: string, handler: CogneeRouteHandler) {
			handlers.set(route, handler);
		},
		close() {
			server.stop(true);
		},
	};
}
