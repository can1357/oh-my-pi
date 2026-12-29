#!/usr/bin/env bun
/* Builds omp.sh and deploys it to Cloudflare Pages (`bun run deploy`).
   The account id is non-secret and pinned here because the Pages config
   schema rejects `account_id` and the scoped CF token can't enumerate
   accounts. A CF API token in the env is forwarded under the modern
   CLOUDFLARE_API_TOKEN name (accepting legacy CF_API_TOKEN) so wrangler
   stops riding its deprecated var path; absent one, wrangler falls back to
   its own `wrangler login` session. `deploy:pages` pins `--branch main`
   (the Pages production branch): without it wrangler tags the deployment
   with the local git branch, which CF serves as a preview and never
   promotes to omp.sh. */
import { resolve } from "node:path";

const ACCOUNT_ID = "d4c085d38fe197a3f20bbeb20222b8b3";

const env: Record<string, string | undefined> = { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID };
const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
if (token) env.CLOUDFLARE_API_TOKEN = token;

const proc = Bun.spawn(["bun", "run", "deploy:pages"], {
	cwd: resolve(import.meta.dir, ".."),
	env,
	stdio: ["inherit", "inherit", "inherit"],
});
process.exit(await proc.exited);
