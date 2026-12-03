import { superviseRestarts } from "../../src/cli/restart-supervisor";
import { captureProgramResumeToken } from "../../src/utils/program-resume-token";

// Exercise the Windows launcher/worker handoff in a real PTY on POSIX too.
process.exitCode = await superviseRestarts([process.execPath, ...process.argv.slice(2)], captureProgramResumeToken());
