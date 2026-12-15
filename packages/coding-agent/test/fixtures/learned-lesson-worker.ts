import { saveLearnedLesson } from "../../src/memories";

const [agentDir, cwd, name, count] = process.argv.slice(2);
if (!agentDir || !cwd || !name || !count) throw new Error("Expected agent dir, cwd, writer name and lesson count");

// Wait for the test to release every writer at once, so their writes overlap.
process.stdout.write("ready\n");
await Bun.stdin.stream().getReader().read();
for (let i = 0; i < Number(count); i++) await saveLearnedLesson(agentDir, cwd, { content: `${name} lesson ${i}` });
process.stdout.write("success\n");
