import { describe, expect, it } from "bun:test";
import { agyCredentialEnv } from "../src/providers/antigravity-cli/credentials";

describe("agy credential environment", () => {
	it("forces file-token storage so agy writes the isolated credential file", () => {
		// Regression: agy 1.5.16+ completes `acp --login` against the unified
		// token store unless file storage is forced, so the login succeeds in
		// agy but the export step fails with "did not write its isolated
		// credential file". The flag makes agy write the file omp reads.
		expect(agyCredentialEnv()["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"]).toBe("1");
	});

	it("keeps the headless file-auth marker for older agy builds", () => {
		expect(agyCredentialEnv()["SSH_TTY"]).toBe("omp-agy-file-auth");
	});
});
