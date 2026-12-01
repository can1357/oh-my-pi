import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ActiveExposure,
	type ExposureConfig,
	parseBoreUrl,
	parseDevtunnelUrl,
	parseLocalhostRunUrl,
	parsePinggyUrl,
	parseZrokUrl,
	startExposure,
} from "../src/blob-broker/exposure";
import { writeFakeExecutable } from "./helpers/fake-executable";

const PORT = 43127;
const originalPath = process.env.PATH;
let fakeBinDir = "";
let invocationSequence = 0;
const activeExposures: ActiveExposure[] = [];

interface FakeInvocation {
	argsFile: string;
	runsFile: string;
	signalsFile: string;
}

function exposure(kind: ExposureConfig["kind"], overrides: Partial<ExposureConfig> = {}): ExposureConfig {
	return {
		kind,
		bindHost: "127.0.0.1",
		options: {},
		credentials: {},
		...overrides,
	} as ExposureConfig;
}

/**
 * Install fake tunnel binaries that record argv, runs, and caught signals. With
 * `restartPort`, the first run exits so the adapter restarts it, and the
 * restarted run connects to that loopback port to announce itself.
 */
function prepareFake(output: string, options: { exitCode?: number; restartPort?: number } = {}): FakeInvocation {
	const suffix = String(invocationSequence++);
	const invocationDir = path.join(fakeBinDir, suffix);
	fs.mkdirSync(invocationDir);
	const argsFile = path.join(invocationDir, "args.txt");
	const runsFile = path.join(invocationDir, "runs.txt");
	const signalsFile = path.join(invocationDir, "signals.txt");
	const restartMarker = path.join(invocationDir, "restart.txt");
	// Publish argv before printing anything, and atomically: every adapter
	// settles only after reading the fake's output or exit, so the file is
	// complete by then, and a restarted process replacing it mid-read never
	// exposes a partial file.
	const source = `import * as fs from "node:fs";
const config = ${JSON.stringify({ argsFile, runsFile, signalsFile, restartMarker, output, exitCode: options.exitCode, restartPort: options.restartPort })};
const tmp = \`\${config.argsFile}.\${process.pid}\`;
fs.writeFileSync(tmp, process.argv.slice(2).map(arg => \`\${arg}\\n\`).join(""));
fs.renameSync(tmp, config.argsFile);
fs.appendFileSync(config.runsFile, "run\\n");
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		fs.appendFileSync(config.signalsFile, \`\${signal}\\n\`);
		process.exit(0);
	});
}
fs.writeSync(1, \`\${config.output}\\n\`);
if (config.restartPort !== undefined) {
	if (!fs.existsSync(config.restartMarker)) {
		fs.writeFileSync(config.restartMarker, "first\\n");
		process.exit(23);
	}
	(await Bun.connect({ hostname: "127.0.0.1", port: config.restartPort, socket: { data() {} } })).end();
}
if (config.exitCode !== undefined) process.exit(config.exitCode);
// A live tunnel never exits on its own; the timer only keeps the stub alive
// until the adapter kills it (nothing here waits on wall-clock time).
setInterval(() => {}, 60_000);
`;
	for (const name of ["ssh", "devtunnel", "zrok", "bore", "cloudflared"]) {
		writeFakeExecutable(invocationDir, name, source);
	}
	process.env.PATH = invocationDir;
	return { argsFile, runsFile, signalsFile };
}

function recordedArgs(invocation: FakeInvocation): string[] {
	const text = fs.readFileSync(invocation.argsFile, "utf8");
	return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

async function stopAndObserve(exposure: ActiveExposure, invocation: FakeInvocation): Promise<void> {
	exposure.stop();
	// stop() escalates to SIGKILL, so the tunnel always ends.
	await exposure.exited;
	// Windows kill() is TerminateProcess: there is no catchable SIGTERM for
	// the fake to record, so only observe that the tunnel process ended.
	if (process.platform === "win32") return;
	// The fake records SIGTERM before it exits, so the record is complete now;
	// a missing file means the tunnel died without handling SIGTERM.
	expect(fs.readFileSync(invocation.signalsFile, "utf8")).toContain("SIGTERM");
}

beforeAll(() => {
	fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-tunnels-"));
});

afterAll(async () => {
	for (const active of activeExposures) active.stop();
	await Promise.all(activeExposures.map(active => active.exited));
	if (originalPath === undefined) delete process.env.PATH;
	else process.env.PATH = originalPath;
	fs.rmSync(fakeBinDir, { recursive: true, force: true });
});

describe("tunnel URL parsers", () => {
	it.each([
		[parseLocalhostRunUrl, '{"type":"registered","domain":"quiet-owl.lhr.life"}', "https://quiet-owl.lhr.life"],
		[
			parseLocalhostRunUrl,
			"Connect to https://quiet-owl.localhost.run for TLS termination",
			"https://quiet-owl.localhost.run",
		],
		[parseLocalhostRunUrl, '{"type":"registered","domain":17}', null],
		[parseLocalhostRunUrl, "To set up and manage custom domains go to https://admin.localhost.run/", null],
		[
			parseDevtunnelUrl,
			"Hosting port 43127 at https://blue-43127.use2.devtunnels.ms/",
			"https://blue-43127.use2.devtunnels.ms",
		],
		[parseDevtunnelUrl, "https://blue.example.invalid", null],
		[parseZrokUrl, "[INFO]: frontend endpoint: https://violet.share.zrok.io", "https://violet.share.zrok.io"],
		[parseZrokUrl, "frontend endpoint unavailable", null],
		[parseBoreUrl, "INFO bore_cli::client: listening at bore.pub:38912", "http://bore.pub:38912"],
		[parseBoreUrl, "listening at bore.pub:not-a-port", null],
	] as const)("parses banner %s %s", (parse, banner, expected) => expect(parse(banner)).toBe(expected));

	it("finds the tunnel origin in a captured localhost.run --output json session", () => {
		const lines = [
			"===============================================================================",
			"Welcome to localhost.run!",
			"To set up and manage custom domains go to https://admin.localhost.run/",
			"===============================================================================",
			'{"specversion":"1.0","type":"run.localhost.tunnel.registered","source":"localhost.run","data":{"address":"39847a4a58db87.app.lhr.life","message":"39847a4a58db87.app.lhr.life tunneled with tls termination, https://39847a4a58db87.app.lhr.life, manage at https://admin.localhost.run","port":80,"requested_address":""}}',
			'{"specversion":"1.0","type":"run.localhost.tunnel.notice","source":"localhost.run","data":{"message":"The free tier is busy, so 39847a4a58db87.app.lhr.life is being slowed, upgrade at https://admin.localhost.run","stage":"capped"}}',
		];
		expect(lines.map(parseLocalhostRunUrl).find(Boolean)).toBe("https://39847a4a58db87.app.lhr.life");
	});

	it("accepts Pinggy public HTTPS domains and a configured bore host", () => {
		for (const domain of ["a.pinggy.link", "free.pinggy.link", "pinggy.link", "pinggy.online"]) {
			const url = `https://fox.${domain}`;
			expect(parsePinggyUrl(`Tunnel: ${url}`)).toBe(url);
		}
		expect(parsePinggyUrl("http://fox.a.pinggy.link")).toBeNull();
		expect(parseBoreUrl("INFO listening at 41321", "bore.internal")).toBe("http://bore.internal:41321");
	});
});

const sshOptions = [
	"-o",
	"BatchMode=yes",
	"-o",
	"StrictHostKeyChecking=accept-new",
	"-o",
	"ServerAliveInterval=30",
	"-o",
	"ServerAliveCountMax=3",
	"-o",
	"ExitOnForwardFailure=yes",
];

describe("startExposure tunnel adapters", () => {
	it.each(["tailscale", "ssh"] satisfies ExposureConfig["kind"][])(
		"keeps failed %s launches from opening a Windows console",
		async kind => {
			const dir = fs.mkdtempSync(path.join(fakeBinDir, "hidden-"));
			writeFakeExecutable(dir, kind, "process.exit(1);");
			const spawn = spyOn(Bun, "spawn");
			try {
				await expect(
					startExposure(
						exposure(kind, {
							publicBaseUrl: "https://blobs.example.test",
							sshTarget: "localhost",
							spawn: { cwd: dir, env: { ...process.env, PATH: dir, HOME: dir } },
						}),
						PORT,
					),
				).rejects.toThrow("exited with code 1");
				expect(spawn).toHaveBeenCalledWith(
					expect.arrayContaining([kind === "tailscale" ? "funnel" : "-R"]),
					expect.objectContaining({ windowsHide: true }),
				);
			} finally {
				spawn.mockRestore();
			}
		},
	);

	const adapters: { config: ExposureConfig; banner: string; url: string; args: string[] }[] = [
		{
			config: exposure("localhost-run"),
			banner: '{"type":"run.localhost.tunnel.registered","data":{"address":"quiet-owl.app.lhr.life","port":80}}',
			url: "https://quiet-owl.app.lhr.life",
			args: [...sshOptions, "-R", `80:127.0.0.1:${PORT}`, "nokey@localhost.run", "--", "--output", "json"],
		},
		{
			config: exposure("devtunnel"),
			banner: `Hosting port ${PORT} at https://blue-${PORT}.use2.devtunnels.ms/`,
			url: `https://blue-${PORT}.use2.devtunnels.ms`,
			args: ["host", "-p", String(PORT), "--allow-anonymous", "--protocol", "http"],
		},
		{
			config: exposure("zrok"),
			banner: "[INFO]: frontend endpoint: https://violet.share.zrok.io",
			url: "https://violet.share.zrok.io",
			args: ["share", "public", `http://127.0.0.1:${PORT}`, "--headless", "--backend-mode", "proxy"],
		},
		{
			config: exposure("bore", {
				options: { server: "tunnel.example.test" },
				credentials: { secret: "fake-bore-secret" },
			}),
			banner: "INFO bore_cli::client: listening at tunnel.example.test:38912",
			url: "http://tunnel.example.test:38912",
			args: ["local", String(PORT), "--to", "tunnel.example.test", "--secret", "fake-bore-secret"],
		},
		{
			config: exposure("named-cloudflared", {
				publicBaseUrl: "https://blobs.example.test/",
				credentials: { tunnelToken: "super-secret-token" },
			}),
			banner: "Registered tunnel connection connIndex=0 location=sjc",
			url: "https://blobs.example.test",
			args: ["tunnel", "--no-autoupdate", "run", "--token", "super-secret-token"],
		},
		{
			config: exposure("named-cloudflared", {
				publicBaseUrl: "https://config.example.test",
				options: { configFile: "/tmp/cloudflared.yml", tunnelName: "blob-tunnel" },
			}),
			banner: "Connection abc123 registered with protocol quic",
			url: "https://config.example.test",
			args: ["tunnel", "--no-autoupdate", "--config", "/tmp/cloudflared.yml", "run", "blob-tunnel"],
		},
	];
	it.each(adapters)(
		"publishes $url after registration and owns the adapter process",
		async ({ config, banner, args, url }) => {
			const invocation = prepareFake(banner);
			const active = await startExposure(config, PORT);
			activeExposures.push(active);
			expect(active.baseUrl).toBe(url);
			expect(recordedArgs(invocation)).toEqual(args);
			await stopAndObserve(active, invocation);
		},
	);

	it("never reconnects a free Pinggy tunnel behind a different published hostname", async () => {
		const invocation = prepareFake("Tunnel established at https://random-one.a.pinggy.link", { exitCode: 23 });
		const active = await startExposure(exposure("pinggy"), PORT);
		activeExposures.push(active);
		expect(active.baseUrl).toBe("https://random-one.a.pinggy.link");
		expect(recordedArgs(invocation)).toEqual([
			"-p",
			"443",
			...sshOptions,
			"-R",
			`0:127.0.0.1:${PORT}`,
			"free.pinggy.io",
		]);
		await active.exited;
		expect(fs.readFileSync(invocation.runsFile, "utf8")).toBe("run\n");
	});

	it("uses a configured stable Pinggy base with authenticated SSH", async () => {
		// The adapter exposes no restart event, so the restarted fake reports in.
		const restarted = Promise.withResolvers<void>();
		const restartListener = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: { open: () => restarted.resolve(), data() {} },
		});
		try {
			const invocation = prepareFake("Tunnel established at https://different-random.a.pinggy.link", {
				restartPort: restartListener.port,
			});
			const active = await startExposure(
				exposure("pinggy", {
					publicBaseUrl: "https://stable.example.test/",
					credentials: { token: "fake-pinggy-token" },
				}),
				PORT,
			);
			activeExposures.push(active);
			expect(active.baseUrl).toBe("https://stable.example.test");
			expect(recordedArgs(invocation)).toContain("fake-pinggy-token@pro.pinggy.io");
			// A restart that fails ends the exposure, so this wait is bounded.
			const outcome = await Promise.race([
				restarted.promise.then(() => "restarted"),
				active.exited!.then(() => "ended"),
			]);
			expect(outcome).toBe("restarted");
			expect(fs.readFileSync(invocation.runsFile, "utf8")).toBe("run\nrun\n");
			expect(active.baseUrl).toBe("https://stable.example.test");
			await stopAndObserve(active, invocation);
		} finally {
			restartListener.stop(true);
		}
	});

	it.each([
		[exposure("bore", { options: { server: 17 } }), "Destination option server must be a string"],
		[exposure("named-cloudflared"), "publicBaseUrl"],
		[
			exposure("named-cloudflared", { publicBaseUrl: "https://blobs.example.test" }),
			"credentials.tunnelToken or options.configFile and options.tunnelName",
		],
		[
			exposure("named-cloudflared", {
				publicBaseUrl: "https://blobs.example.test",
				options: { configFile: "/tmp/cloudflared.yml" },
			}),
			"options.configFile and options.tunnelName",
		],
	] as const)("rejects invalid tunnel options: %s", async (config, error) => {
		await expect(startExposure(config, PORT)).rejects.toThrow(error);
	});

	it("does not echo a failed tunnel's token", async () => {
		const invocation = prepareFake("cloudflared failed internally", { exitCode: 19 });
		const secret = "must-not-appear-in-errors";
		let failure = "";
		try {
			await startExposure(
				exposure("named-cloudflared", {
					publicBaseUrl: "https://blobs.example.test",
					credentials: { tunnelToken: secret },
				}),
				PORT,
			);
		} catch (error) {
			failure = String(error);
		}
		expect(failure).toContain("exited with code 19");
		expect(failure).not.toContain(secret);
		expect(recordedArgs(invocation)).toContain(secret);
	});

	it("reports absent adapter binaries without invoking the network", async () => {
		const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "omp-no-tunnel-bin-"));
		const fakePath = process.env.PATH;
		process.env.PATH = emptyPath;
		try {
			const cases: Array<[ExposureConfig, string]> = [
				[exposure("localhost-run"), "ssh binary"],
				[exposure("pinggy"), "ssh binary"],
				[exposure("devtunnel"), "devtunnel binary"],
				[exposure("zrok"), "zrok binary"],
				[exposure("bore"), "bore binary"],
				[
					exposure("named-cloudflared", {
						publicBaseUrl: "https://blobs.example.test",
						credentials: { tunnelToken: "not-logged" },
					}),
					"cloudflared binary",
				],
			];
			for (const [config, message] of cases) {
				await expect(startExposure(config, PORT)).rejects.toThrow(message);
			}
		} finally {
			process.env.PATH = fakePath;
			fs.rmSync(emptyPath, { recursive: true, force: true });
		}
	});
});
