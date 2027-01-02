import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ShellFsFileType } from "@oh-my-pi/pi-natives";
import * as capability from "../../src/capability";
import type { SSHHost } from "../../src/capability/ssh";
import type { CapabilityResult, SourceMeta } from "../../src/capability/types";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { SshProtocolHandler } from "../../src/internal-urls/ssh-protocol";
import type { ResolveContext } from "../../src/internal-urls/types";
import * as fileTransfer from "../../src/ssh/file-transfer";

const SOURCE: SourceMeta = {
	provider: "ssh-json",
	providerName: "SSH Config",
	path: "/test/ssh.json",
	level: "user",
};

function mockHosts(hosts: SSHHost[] = []): void {
	const result: CapabilityResult<SSHHost> = {
		items: hosts,
		all: hosts,
		warnings: [],
		providers: hosts.length ? ["ssh-json"] : [],
	};
	vi.spyOn(capability, "loadCapability").mockResolvedValue(result as CapabilityResult<unknown>);
}

function mockReadBytes(text: string, truncated = false) {
	vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("file");
	return vi
		.spyOn(fileTransfer, "readRemoteFile")
		.mockResolvedValue({ bytes: new TextEncoder().encode(text), truncated });
}

describe("SshProtocolHandler", () => {
	const handler = new SshProtocolHandler();
	const resolve = (url: string, context?: ResolveContext) => handler.resolve(parseInternalUrl(url), context);

	beforeEach(() => mockHosts());

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("resolves a remote text file byte-exact with no sourcePath", async () => {
		mockReadBytes("127.0.0.1 a\n");
		const resource = await resolve("ssh://icaro/etc/hosts");
		expect(resource.content).toBe("127.0.0.1 a\n");
		expect(resource.contentType).toBe("text/plain");
		// No sourcePath keeps search on the virtual-resource path (stays `ssh://…`).
		expect(resource.sourcePath).toBeUndefined();
	});

	it.each([
		["readme.md", "text/markdown"],
		["data.json", "application/json"],
	])("derives content type for %s", async (file, type) => {
		mockReadBytes("payload\n");
		expect((await resolve(`ssh://icaro/tmp/${file}`)).contentType).toBe(type);
	});

	it("rejects user/port overrides on a configured host", async () => {
		mockHosts([{ _source: SOURCE, name: "icaro", host: "10.0.0.1" }]);
		mockReadBytes("x");
		await expect(resolve("ssh://user@icaro:22/x")).rejects.toThrow(/user\/port overrides/);
	});

	it("passes user/port overrides through for a ~/.ssh/config alias", async () => {
		mockHosts([{ _source: { ...SOURCE, provider: "ssh-config" }, name: "prod", host: "prod" }]);
		const spy = mockReadBytes("x");
		await resolve("ssh://root@prod:2222/x");
		expect(spy.mock.calls[0]?.[0]).toMatchObject({
			name: "root@prod:2222",
			host: "prod",
			username: "root",
			port: 2222,
		});
	});

	it("treats an unconfigured authority as an opaque OpenSSH destination", async () => {
		const spy = mockReadBytes("data\n");
		await resolve("ssh://bob@h1:2222/x");
		expect(spy.mock.calls[0]?.[0]).toMatchObject({ name: "bob@h1:2222", host: "h1", username: "bob", port: 2222 });
	});

	it.each([
		["alice%40prod", "10.0.0.9"],
		["alice@prod", "prod"],
	])("resolves authority %s without confusing an encoded alias and literal userinfo", async (authority, host) => {
		mockHosts([{ _source: SOURCE, name: "alice@prod", host: "10.0.0.9", username: "alice" }]);
		const spy = mockReadBytes("ok\n");
		await resolve(`ssh://${authority}/etc/hostname`);
		expect(spy.mock.calls[0]?.[0]).toMatchObject({ name: "alice@prod", host, username: "alice" });
	});

	it("rejects a binary / non-UTF-8 file instead of returning a resource", async () => {
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("file");
		vi.spyOn(fileTransfer, "readRemoteFile").mockResolvedValue({
			bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]),
			truncated: false,
		});
		await expect(resolve("ssh://icaro/bin/true")).rejects.toThrow(
			/binary or non-UTF-8.*use `bash` with a remote SSH command or an `sshfs` mount/,
		);
	});

	it("rejects a file whose first invalid byte falls past the old 8 KiB sniff window", async () => {
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("file");
		const bytes = new Uint8Array(9001);
		bytes.fill(0x61); // 9000 'a' bytes — valid UTF-8 within the former 8 KiB window
		bytes[9000] = 0xff; // lone invalid UTF-8 byte the old prefix sniff never inspected
		vi.spyOn(fileTransfer, "readRemoteFile").mockResolvedValue({ bytes, truncated: false });
		await expect(resolve("ssh://icaro/var/log/app.log")).rejects.toThrow(/binary or non-UTF-8/);
	});

	it("rejects a file that exceeds the size cap", async () => {
		mockReadBytes("partial", true);
		await expect(resolve("ssh://icaro/big.log")).rejects.toThrow(/exceeds the 1 MiB limit/);
	});

	it("writes content byte-exact through writeRemoteFile", async () => {
		const spy = vi.spyOn(fileTransfer, "writeRemoteFile").mockResolvedValue(undefined);
		await handler.write(parseInternalUrl("ssh://icaro/tmp/x"), "hi\n\t!\n");
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0]?.[2]).toEqual(new TextEncoder().encode("hi\n\t!\n"));
	});

	it.each([
		["/", "etc/", [{ name: "etc", fileType: ShellFsFileType.Dir }]],
		[
			"/etc",
			"conf.d/\nhosts",
			[
				{ name: "conf.d", fileType: ShellFsFileType.Dir },
				{ name: "hosts", fileType: ShellFsFileType.File },
			],
		],
		["/empty", "(empty directory)", []],
	] as const)("lists directory %s using its resolved remote path", async (remotePath, content, entries) => {
		vi.spyOn(fileTransfer, "readRemoteFile").mockRejectedValue(new Error("Is a directory"));
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("directory");
		const list = vi.spyOn(fileTransfer, "listRemoteDir").mockResolvedValue([...entries]);
		const resource = await resolve(`ssh://icaro${remotePath}`);
		expect(resource).toMatchObject({ content, isDirectory: true, immutable: true });
		expect(resource.sourcePath).toBeUndefined();
		expect(list.mock.calls[0]?.[1]).toBe(remotePath);
	});

	it("rethrows the original read error when the path is missing, not a directory", async () => {
		vi.spyOn(fileTransfer, "readRemoteFile").mockRejectedValue(
			new Error("head: cannot open '/nope': No such file or directory"),
		);
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("missing");
		await expect(resolve("ssh://icaro/nope")).rejects.toThrow(/No such file or directory/);
	});

	it("propagates a canceled stat without starting a remote read", async () => {
		mockHosts();
		const controller = new AbortController();
		const cancellation = new Error("Operation cancelled: Idle for 30s");
		vi.spyOn(fileTransfer, "statRemotePath").mockImplementation(async () => {
			controller.abort(cancellation);
			throw cancellation;
		});
		const readSpy = vi
			.spyOn(fileTransfer, "readRemoteFile")
			.mockRejectedValue(new Error("second remote read rejected"));
		await expect(
			handler.resolve(parseInternalUrl("ssh://icaro/etc/hosts"), { signal: controller.signal }),
		).rejects.toBe(cancellation);
		expect(readSpy).not.toHaveBeenCalled();
	});

	it("falls through to the remote read when stat fails without cancellation", async () => {
		mockHosts();
		vi.spyOn(fileTransfer, "statRemotePath").mockRejectedValue(new Error("stat failed"));
		const readSpy = vi
			.spyOn(fileTransfer, "readRemoteFile")
			.mockResolvedValue({ bytes: new TextEncoder().encode("hello"), truncated: false });
		const resource = await handler.resolve(parseInternalUrl("ssh://icaro/etc/hosts"), {
			signal: new AbortController().signal,
		});
		expect(resource.content).toBe("hello");
		expect(readSpy).toHaveBeenCalledTimes(1);
	});

	it("rejects a remote special file (FIFO/device) without reading it", async () => {
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("other");
		const readSpy = vi
			.spyOn(fileTransfer, "readRemoteFile")
			.mockResolvedValue({ bytes: new Uint8Array(), truncated: false });
		await expect(resolve("ssh://icaro/dev/zero")).rejects.toThrow(
			/not a regular file.*use `bash` with a remote SSH command/,
		);
		expect(readSpy).not.toHaveBeenCalled();
	});

	it("autocompletes configured hosts and threads cwd to the capability load", async () => {
		const spy = vi.spyOn(capability, "loadCapability").mockResolvedValue({
			items: [
				{ name: "web1", host: "10.0.0.1", username: "deploy", _source: SOURCE },
				{ name: "db", host: "db.internal", _source: SOURCE },
			],
			all: [],
			warnings: [],
			providers: [],
		} as CapabilityResult<SSHHost>);
		const candidates = await handler.complete("", { cwd: "/tmp/proj" });
		expect(candidates.map(c => c.value).sort()).toEqual(["db", "web1"]);
		expect(candidates.find(c => c.value === "web1")?.description).toContain("deploy@10.0.0.1");
		expect(spy.mock.calls[0]?.[1]).toEqual({ cwd: "/tmp/proj" });
	});

	it("lists configured hosts for a bare ssh:// read using the context cwd", async () => {
		const spy = vi.spyOn(capability, "loadCapability").mockResolvedValue({
			items: [{ name: "web1", host: "10.0.0.1", _source: SOURCE }],
			all: [],
			warnings: [],
			providers: [],
		} as CapabilityResult<SSHHost>);
		const res = await resolve("ssh://", { cwd: "/tmp/proj" });
		expect(res.immutable).toBe(true);
		expect(res.sourcePath).toBeUndefined();
		expect(res.content).toContain("[web1](ssh://web1/)");
		expect(spy.mock.calls[0]?.[1]).toEqual({ cwd: "/tmp/proj" });
	});

	it("shows a helpful message when no hosts are configured", async () => {
		const res = await resolve("ssh://");
		expect(res.content).toMatch(/No SSH hosts are configured/);
	});

	it("rejects a host-less ssh:// URL that carries a path", async () => {
		await expect(resolve("ssh:///etc/hosts")).rejects.toThrow(/requires a host/);
	});

	it("rejects an explicit ssh:// port 0 before connecting", async () => {
		await expect(resolve("ssh://icaro:0/etc/hostname")).rejects.toThrow(/port 0/);
	});

	it("strips IPv6 URL brackets before building the ssh target", async () => {
		const spy = mockReadBytes("ok\n");
		await resolve("ssh://[::1]/etc/hostname");
		expect(spy.mock.calls[0]?.[0]?.host).toBe("::1");
	});

	it("matches a configured bracketed-colon alias instead of stripping it as IPv6", async () => {
		mockHosts([{ name: "[prod:2222]", host: "prod.internal", _source: SOURCE }]);
		const spy = mockReadBytes("ok\n");
		await resolve("ssh://%5Bprod%3A2222%5D/etc/hostname");
		expect(spy.mock.calls[0]?.[0]?.host).toBe("prod.internal");
	});

	it.each([
		["prod:abc/etc", /invalid host or port/],
		["prod:65536/etc", /invalid host or port/],
		["prod:/etc/hosts", /empty port/],
		["user@prod:/etc/hosts", /empty port/],
		["[::1]:/etc/hosts", /empty port/],
		["prod%2Dblue:/etc/hosts", /empty port/],
		["u%2Dname@prod:/etc/hosts", /empty port/],
		["user:pass@prod/etc/hosts", /password/],
		[":pw@prod/etc/hosts", /password/],
		["@prod/etc/hosts", /empty username/],
		["@prod:22/etc/hosts", /empty username/],
		["user:@prod/etc/hosts", /malformed authority/],
		[":@prod/etc/hosts", /malformed authority/],
		["prod%ZZ/etc/hosts", /percent-escape/i],
		["user%ZZ@prod/etc/hosts", /percent-escape/i],
	] as const)("rejects a malformed SSH authority: %s", async (suffix, error) => {
		mockHosts([{ name: "prod", host: "10.0.0.5", _source: SOURCE }]);
		await expect(resolve(`ssh://${suffix}`)).rejects.toThrow(error);
	});

	it("matches a configured colon-suffixed alias via %3A instead of treating it as an empty port", async () => {
		mockHosts([{ name: "prod:", host: "prod.internal", _source: SOURCE }]);
		const spy = mockReadBytes("ok\n");
		await resolve("ssh://prod%3A/etc/hostname");
		expect(spy.mock.calls[0]?.[0]?.host).toBe("prod.internal");
	});

	it("decodes the percent-encoded username and host of an override target", async () => {
		const spy = mockReadBytes("ok\n");
		await resolve("ssh://user%40corp@prod%2Dblue/etc/hostname");
		const target = spy.mock.calls[0]?.[0];
		expect(target?.username).toBe("user@corp");
		expect(target?.host).toBe("prod-blue");
		expect(target?.name).toBe("user@corp@prod-blue");
	});

	it("rejects a user/port override on an encoded configured alias", async () => {
		mockHosts([{ name: "alice@prod", host: "alice.prod.internal", _source: SOURCE }]);
		await expect(resolve("ssh://bob@alice%40prod/tmp/x")).rejects.toThrow(/user\/port overrides/);
		await expect(resolve("ssh://alice%40prod:22/tmp/x")).rejects.toThrow(/user\/port overrides/);
	});

	it("skips the remote directory listing when skipDirectoryListing is set", async () => {
		vi.spyOn(fileTransfer, "readRemoteFile").mockRejectedValue(new Error("Is a directory"));
		vi.spyOn(fileTransfer, "statRemotePath").mockResolvedValue("directory");
		const listSpy = vi.spyOn(fileTransfer, "listRemoteDir").mockResolvedValue([]);

		const res = await resolve("ssh://h/etc", { skipDirectoryListing: true });
		expect(res.isDirectory).toBe(true);
		expect(listSpy).not.toHaveBeenCalled();

		await resolve("ssh://h/etc");
		expect(listSpy).toHaveBeenCalledTimes(1);
	});

	it("rejects ssh:// URL queries and fragments instead of operating on the truncated path", async () => {
		// `?`/`#` are URL delimiters, so the query/fragment is stripped from the path;
		// `ssh://h/tmp/a?draft` would otherwise read/write `/tmp/a`, the wrong file.
		await expect(resolve("ssh://h/tmp/a?draft")).rejects.toThrow(/quer/i);
		await expect(resolve("ssh://h/tmp/a#draft")).rejects.toThrow(/fragment/i);
		// A literal `?` in a filename must be percent-encoded (`%3F`) and is then accepted.
		const spy = mockReadBytes("ok\n");
		await resolve("ssh://h/tmp/a%3Fdraft");
		expect(spy.mock.calls[0]?.[1]).toBe("/tmp/a?draft");
	});
});
