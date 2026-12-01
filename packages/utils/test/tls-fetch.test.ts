import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import { __resetExtraCaCache, type FetchImpl, PemPathError, wrapFetchForExtraCa } from "@oh-my-pi/pi-utils/tls-fetch";

const SAMPLE_PEM =
	"-----BEGIN CERTIFICATE-----\nMIIBkTCCATegAwIBAgIUF/sample/extra/ca/for/tests/1234567=\n-----END CERTIFICATE-----\n";
const SECONDARY_PEM =
	"-----BEGIN CERTIFICATE-----\nMIIBkTCCATegAwIBAgIUF/sample/extra/ca/for/tests/SECOND=\n-----END CERTIFICATE-----\n";

type TlsInit = RequestInit & { tls?: { ca?: string | string[] } };
const endpoint = "https://corp.example/v1";

describe("wrapFetchForExtraCa", () => {
	let tmpDir: string;
	let originalEnv: string | undefined;

	beforeEach(async () => {
		__resetExtraCaCache();
		originalEnv = Bun.env.NODE_EXTRA_CA_CERTS;
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-extra-ca-"));
	});

	afterEach(async () => {
		__resetExtraCaCache();
		if (originalEnv === undefined) delete Bun.env.NODE_EXTRA_CA_CERTS;
		else Bun.env.NODE_EXTRA_CA_CERTS = originalEnv;
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	async function bundle(name = "corp.pem") {
		const file = path.join(tmpDir, name);
		await Bun.write(file, SAMPLE_PEM);
		Bun.env.NODE_EXTRA_CA_CERTS = file;
		return file;
	}

	function recordingFetch() {
		let ca: string | string[] | undefined;
		const original: FetchImpl = async (_url, init?: TlsInit) => {
			ca = init?.tls?.ca;
			return new Response("ok");
		};
		const wrapped = wrapFetchForExtraCa(original);
		return {
			original,
			wrapped,
			async call(init?: TlsInit) {
				await wrapped(endpoint, init);
				return ca;
			},
		};
	}

	it("does not wrap fetch when the environment variable is unset", () => {
		delete Bun.env.NODE_EXTRA_CA_CERTS;
		const { wrapped, original } = recordingFetch();
		expect(wrapped).toBe(original);
	});

	it.each(["corp.pem", "corp-ca"])("appends a configured %s bundle to system roots", async name => {
		await bundle(name);
		const { call, wrapped } = recordingFetch();
		expect(await call()).toEqual([...tls.getCACertificates("default"), SAMPLE_PEM]);
		expect(wrapFetchForExtraCa(wrapped)).toBe(wrapped);
	});

	it("expands inline escaped newlines and appends to the caller's curated roots", async () => {
		Bun.env.NODE_EXTRA_CA_CERTS = SAMPLE_PEM.replace(/\n/g, "\\n");
		expect(await recordingFetch().call({ tls: { ca: [SECONDARY_PEM] } })).toEqual([SECONDARY_PEM, SAMPLE_PEM]);
	});

	it("invalidates the cache after a bundle rewrite changes its mtime", async () => {
		const file = await bundle();
		const { call } = recordingFetch();
		expect(await call()).toContain(SAMPLE_PEM);
		await Bun.write(file, SECONDARY_PEM);
		const future = new Date(Date.now() + 5_000);
		await fs.utimes(file, future, future);
		const ca = await call();
		expect(ca).toContain(SECONDARY_PEM);
		expect(ca).not.toContain(SAMPLE_PEM);
	});

	it("reports a missing configured bundle as PemPathError", async () => {
		Bun.env.NODE_EXTRA_CA_CERTS = path.join(tmpDir, "missing.pem");
		await expect(recordingFetch().call()).rejects.toBeInstanceOf(PemPathError);
	});

	it("reports a missing extensionless bundle name as PemPathError", async () => {
		// Node reads a value with no PEM header as a path, extension or not.
		Bun.env.NODE_EXTRA_CA_CERTS = "corp-ca-bundle";
		await expect(recordingFetch().call()).rejects.toBeInstanceOf(PemPathError);
	});
});
