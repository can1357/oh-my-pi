import { afterEach, describe, expect, test } from "bun:test";
import { type PackageSpec, waitUntilServed } from "./ci-release-publish.ts";

const leaf: PackageSpec = { name: "@oh-my-pi/pi-natives-darwin-arm64", version: "19.4.7" };

interface FakeRegistry {
	url: string;
	/** Metadata requests served so far. */
	polls: () => number;
}

let stopServer: (() => void) | undefined;

afterEach(() => {
	stopServer?.();
	stopServer = undefined;
});

/** A registry that lists `leaf` from the `listedFromPoll`-th metadata request on. */
function fakeRegistry(listedFromPoll: number, { tarballStatus = 200 } = {}): FakeRegistry {
	let polls = 0;
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.endsWith(".tgz")) return new Response(null, { status: tarballStatus });
			expect(decodeURIComponent(url.pathname)).toBe(`/${leaf.name}`);
			polls++;
			const versions =
				polls >= listedFromPoll ? { [leaf.version]: { dist: { tarball: `${url.origin}/leaf-19.4.7.tgz` } } } : {};
			return Response.json({ name: leaf.name, versions });
		},
	});
	stopServer = () => server.stop(true);
	return { url: server.url.origin, polls: () => polls };
}

describe("waitUntilServed", () => {
	test("holds until the registry lists the leaf version", async () => {
		const registry = fakeRegistry(3);
		const lines: string[] = [];
		await waitUntilServed([leaf], line => lines.push(line), { registry: registry.url, pollMs: 1, timeoutMs: 5_000 });
		expect(registry.polls()).toBe(3);
		expect(lines).toEqual([`Waiting for the registry to serve ${leaf.name}@${leaf.version}…`]);
	});

	test("fails naming a listed leaf whose tarball does not download", async () => {
		const registry = fakeRegistry(1, { tarballStatus: 404 });
		await expect(
			waitUntilServed([leaf], () => {}, { registry: registry.url, pollMs: 1, timeoutMs: 20 }),
		).rejects.toThrow(`registry does not serve ${leaf.name}@${leaf.version} yet`);
	});
});
