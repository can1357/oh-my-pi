import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { PowerShellTool } from "@oh-my-pi/pi-coding-agent/tools/powershell";
import { TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { resultText, toolSession } from "./helpers/Ucodingagen5";

const SERVICE_NAME = "psvc";
const SESSION_ID = "powershell-service-test";

describe.skipIf(process.platform !== "win32")("PowerShell managed services", () => {
	let tempDir: TempDir;
	let daemon: IsolatedDaemon | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("omp-powershell-service-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		daemon = await IsolatedDaemon.running();
	});

	afterEach(async () => {
		await daemon?.dispose();
		daemon = undefined;
		resetSettingsForTest();
		tempDir.removeSync();
	});

	it("starts, supervises, and stops a named PowerShell service through proc://", async () => {
		const session = toolSession(tempDir.path(), {
			getAgentId: () => SESSION_ID,
			getSessionId: () => SESSION_ID,
			settings: Settings.isolated({ "launch.enabled": true, "launch.persist": false }),
		});
		const tool = new PowerShellTool(session);
		const protocol = new ProcProtocolHandler();
		const serviceUrl = parseInternalUrl(`proc://${SERVICE_NAME}`);
		const committedValue = `committed-${crypto.randomUUID()}`;
		const command = [
			`if ($env:PI_SESSION_ID -ne '${SESSION_ID}') { throw 'missing session environment' }`,
			`Set-OmpEnvironment -Name OMP_PSVC_JOURNAL_TEST -Value '${committedValue}'`,
			"[Console]::Out.WriteLine('powershell-service-ready')",
			"while ($true) { Start-Sleep -Milliseconds 100 }",
		].join("\n");
		let stopped = false;

		try {
			const started = await tool.execute("start-service", {
				command,
				name: SERVICE_NAME,
				ready: { log: "powershell-service-ready", timeout: 10 },
			});

			const pid = started.details?.service?.pid;
			expect(pid).toBeNumber();
			daemon?.track(pid!);
			expect(started.details?.service).toMatchObject({
				name: SERVICE_NAME,
				ready: true,
				timedOut: false,
			});
			const state = started.details?.service?.state;
			if (!state) throw new Error("The launch did not report a service state");
			expect(["ready", "running"]).toContain(state);
			const startedText = resultText(started);
			expect(startedText).toContain(`${SERVICE_NAME}:`);
			expect(startedText).toContain(`proc://${SERVICE_NAME}`);
			expect(startedText).toContain("powershell-service-ready");

			const foreground = await tool.execute("read-service-environment", {
				command: "[Console]::Out.WriteLine($env:OMP_PSVC_JOURNAL_TEST)",
				timeout: 10,
			});
			expect(resultText(foreground)).toContain(committedValue);

			const supervised = await protocol.resolve(serviceUrl, { session });
			expect(supervised.content).toContain(`${SERVICE_NAME} [service]`);
			expect(supervised.content).toContain("ready=true");
			expect(supervised.content).toContain("powershell-service-ready");

			const stop = await protocol.write(parseInternalUrl(`proc://${SERVICE_NAME}/kill`), "", { session });
			stopped = true;
			expect(stop.details?.proc).toMatchObject({
				action: "stop",
				daemon: { key: SERVICE_NAME, state: "exited", exitReason: "stopped" },
			});

			const ended = await protocol.resolve(serviceUrl, { session });
			expect(ended.content).toContain(`${SERVICE_NAME} [service]`);
			expect(ended.content).toContain("exited");
			expect(ended.details?.proc?.daemon).toMatchObject({ state: "exited", exitReason: "stopped" });
		} finally {
			if (!stopped)
				await protocol
					.write(parseInternalUrl(`proc://${SERVICE_NAME}/kill`), "", { session })
					.catch(() => undefined);
		}
	}, 30_000);
});
