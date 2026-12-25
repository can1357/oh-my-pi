import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { searchBrave } from "@oh-my-pi/pi-coding-agent/web/search/providers/brave";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const openAuthStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const authStorage of openAuthStorages.splice(0)) authStorage.close();
});

function captureQuery(): { fetch: FetchImpl; seen: { q?: string } } {
	const seen: { q?: string } = {};
	const fetch: FetchImpl = async (input, _init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		seen.q = new URL(url).searchParams.get("q") ?? undefined;
		return Response.json({ web: { results: [] } });
	};
	return { fetch, seen };
}

async function querySentToBrave(query: string): Promise<string> {
	const storage = createInMemoryAuthStorage();
	openAuthStorages.push(storage);
	storage.keys.setRuntime("brave", "brave-test-key");
	const { fetch, seen } = captureQuery();
	await searchBrave({ query, fetch, authStorage: storage });
	if (!seen.q) throw new Error("Brave fetch was not called");
	return seen.q;
}

describe("Brave site: query shaping", () => {
	it("strips the path from a path-scoped site: directive before querying Brave", async () => {
		const q = await querySentToBrave("site:huggingface.co/zai-org/GLM-5 GLM-5");
		expect(q).toContain("site:huggingface.co");
		expect(q).not.toContain("zai-org");
		expect(q).toContain("GLM-5");
	});

	it("leaves a domain-only site: directive unchanged", async () => {
		const q = await querySentToBrave("GLM-5 site:huggingface.co");
		expect(q).toContain("site:huggingface.co");
		expect(q).toContain("GLM-5");
		expect(q).not.toContain("/");
	});

	it("does not widen a path-scoped exclusion on the included host to a whole-domain exclusion", async () => {
		const q = await querySentToBrave("site:huggingface.co -site:huggingface.co/zai-org/GLM-5 GLM-5");
		expect(q).toContain("site:huggingface.co");
		expect(q).not.toContain("-site:");
		expect(q).not.toContain("zai-org");
		expect(q).toContain("GLM-5");
	});

	it("keeps a host-only exclusion in the Brave query", async () => {
		const q = await querySentToBrave("-site:example.com GLM-5");
		expect(q).toContain("-site:example.com");
		expect(q).toContain("GLM-5");
	});
});
