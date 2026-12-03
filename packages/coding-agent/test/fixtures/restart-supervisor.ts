import { superviseRestarts } from "../../src/cli/restart-supervisor";
import {
	captureProgramResumePrefix,
	captureProgramResumeToken,
	programResumeChildEnv,
} from "../../src/utils/program-resume-token";

// Exercise the Windows launcher/worker handoff in a real PTY on POSIX too, capturing as cli.ts does.
captureProgramResumeToken();
captureProgramResumePrefix();
process.exitCode = await superviseRestarts([process.execPath, ...process.argv.slice(2)], programResumeChildEnv());
