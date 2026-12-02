import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { type SSHHost, sshCapability } from "@oh-my-pi/pi-coding-agent/capability/ssh";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

describe("ssh-config discovery", () => {
	let home: TempDir;
	let cwd: TempDir;

	beforeEach(() => {
		home = TempDir.createSync("@omp-ssh-config-home-");
		cwd = TempDir.createSync("@omp-ssh-config-cwd-");
		vi.spyOn(os, "homedir").mockReturnValue(home.path());
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all([home.remove(), cwd.remove()]);
	});

	it("lists concrete Host aliases in config order, following Include", async () => {
		await writeFiles(home.path(), {
			".ssh/config": [
				"# personal hosts",
				"Host web1 web2 *.corp !bastion",
				"  HostName 10.0.0.1",
				"Include config.d/*",
				"Match host foo exec true",
				"  User nobody",
				'Host=eq "quoted alias" # trailing comment',
				"HOST db?\r",
				"host upper\r",
				"Host *",
				"  ServerAliveInterval 30",
			].join("\n"),
			".ssh/config.d/b": "Host from-b\n",
			".ssh/config.d/a": "Host from-a web1\nInclude ~/.ssh/config\n",
			"dotfiles-host": "Host linked\n",
		});
		await fs.symlink(home.join("dotfiles-host"), home.join(".ssh", "config.d", "c"));

		const result = await loadCapability<SSHHost>(sshCapability.id, { cwd: cwd.path(), providers: ["ssh-config"] });
		// The machine's /etc/ssh/ssh_config may add its own hosts.
		const hosts = result.items.filter(host => host._source.path.startsWith(home.path()));

		const names = hosts.map(host => host.name);
		expect(names).toEqual(["web1", "web2", "from-a", "from-b", "linked", "eq", "quoted alias", "upper"]);
		// Only the alias is carried; OpenSSH resolves HostName/User/Port itself.
		expect(hosts[0]).toMatchObject({ name: "web1", host: "web1" });
		expect(hosts[0]?.username).toBeUndefined();
		expect(hosts.find(host => host.name === "from-a")?._source.path).toBe(home.join(".ssh", "config.d", "a"));
	});

	it("lets an ssh.json entry shadow the same-named ~/.ssh/config alias", async () => {
		await writeFiles(home.path(), { ".ssh/config": "Host prod staging\n" });
		await writeFiles(cwd.path(), { "ssh.json": JSON.stringify({ hosts: { prod: { host: "10.0.0.9" } } }) });

		const result = await loadCapability<SSHHost>(sshCapability.id, {
			cwd: cwd.path(),
			providers: ["ssh-json", "ssh-config"],
		});

		expect(result.items.find(host => host.name === "prod")).toMatchObject({ host: "10.0.0.9" });
		expect(result.items.find(host => host.name === "staging")).toMatchObject({ host: "staging" });
	});
});
