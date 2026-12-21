import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, getConfigDirName, getPythonGatewayDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { saveEnv } from "./helpers/Uutils2";

it("uses shared XDG state only for the default agent directory", async () => {
	if (process.platform === "win32") return;
	const originalAgentDir = getAgentDir();
	const restore = saveEnv("PI_CONFIG_DIR", "XDG_STATE_HOME");
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-python-gateway-"));
	try {
		process.env.PI_CONFIG_DIR = `.omp-test-${Snowflake.next()}`;
		process.env.XDG_STATE_HOME = path.join(root, "state");
		const app = path.join(root, "state", "omp");
		await fs.mkdir(app, { recursive: true });
		setAgentDir(path.join(os.homedir(), getConfigDirName(), "agent"));
		expect(getPythonGatewayDir()).toBe(path.join(app, "python-gateway"));
		const custom = path.join(root, "custom-agent");
		setAgentDir(custom);
		expect(getPythonGatewayDir()).toBe(path.join(custom, "python-gateway"));
	} finally {
		restore();
		setAgentDir(originalAgentDir);
		await fs.rm(root, { recursive: true, force: true });
	}
});
