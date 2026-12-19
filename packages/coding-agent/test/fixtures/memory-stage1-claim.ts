import { claimStage1Jobs, closeMemoryDb, openMemoryDb } from "../../src/memories/storage";

const [dbPath, params] = process.argv.slice(2);
if (!dbPath || !params) throw new Error("Expected the memory store path and the claim parameters as JSON");
const db = openMemoryDb(dbPath);
process.stdout.write("ready\n");
const claims = claimStage1Jobs(db, JSON.parse(params));
process.stdout.write(`${JSON.stringify(claims.map(claim => claim.threadId))}\n`);
closeMemoryDb(db);
