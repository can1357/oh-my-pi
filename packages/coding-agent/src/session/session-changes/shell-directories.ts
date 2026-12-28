import { sshDirectories as readDirectories, type SshDirectory } from "@oh-my-pi/pi-natives";

const DESTINATION = /^(?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9_][\w.-]*(?::\d{1,5})?$/;

/** Whether `destination` names a plain host, safe to hand to ssh. */
export function isPlainSshDestination(destination: string): boolean {
	return DESTINATION.test(destination);
}

/** Every directory `command` worked in on a plainly named SSH host. Nothing is evaluated. */
export function sshDirectories(command: string): SshDirectory[] {
	return command.includes("ssh") ? readDirectories(command).filter(({ host }) => isPlainSshDestination(host)) : [];
}
