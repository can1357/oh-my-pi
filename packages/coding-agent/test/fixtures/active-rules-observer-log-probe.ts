import { logger } from "@oh-my-pi/pi-utils";
import { onActiveRulesChange, setActiveRules } from "../../src/capability/rule";

// Publishes rules while an observer throws an error whose `cause` is a BigInt, logging to the given directory.
const [logDir] = process.argv.slice(2);
if (!logDir) throw new Error("Expected a log directory");
logger.setTransports({ file: logDir });
onActiveRulesChange(() => {
	throw new Error("observer failed", { cause: 1n });
});
setActiveRules([], {});
logger.flush();
