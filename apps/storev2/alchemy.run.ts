import path from "node:path";
import alchemy from "alchemy";
import { Astro, WorkerRef } from "alchemy/cloudflare";
import { CloudflareStateStore } from "alchemy/state";
import { config } from "dotenv";
import { createStoreAlchemyEnv } from "../../env";

const app = await alchemy("storev2", {
	stateStore: process.env.CI ? (scope) => new CloudflareStateStore(scope) : undefined,
});
const stage = app.stage;

// const images = Images({
// 	dev: {
// 		remote:true
// 	}
// });

config({
	path: path.join(import.meta.dirname, "..", "..", `.env.${stage}`),
});

const env = createStoreAlchemyEnv(process.env);

type StoreBindings = {
	PUBLIC_API_URL: string;
	server: ReturnType<typeof WorkerRef>;
};

console.log("stage", stage, env.PUBLIC_API_URL);

export const storev2 = await Astro<StoreBindings>("front", {
	// The Cloudflare adapter generates a Pages-style _routes.json. This app is
	// deployed as a Worker with static assets via Alchemy, where assets are
	// already served before the Worker. Keeping _routes.json has caused
	// prerendered clean-slash routes like /, /login/, and /cart/ to be routed
	// to Astro's stripped prerender modules and hang with no bytes.
	build: {
		command: "bun run build && rm -f dist/_routes.json",
	},
	// Wrap the official Astro handler to expose a private cache-purge RPC method;
	// the wrapper imports dist/server/entry.mjs after the build completes.
	adopt: true,
	// The shop is closed: every request hits worker.mjs first so prerendered
	// pages can't slip past the closed page.
	assets: { directory: "dist/client", run_worker_first: true },
	bindings: {
		// Reference the already-deployed server Worker by physical service name.
		// Importing server/alchemy here causes store deploys to evaluate/deploy the
		// server app first, which can hang when Cloudflare's API is degraded.
		PUBLIC_API_URL: env.PUBLIC_API_URL,
		server: WorkerRef({ service: `server-api-${stage}` }),
	},
	cache: { enabled: true },
	domains:
		stage === "prod"
			? ["amerikvitamin.mn"]
			: stage === "staging"
				? ["staging.amerikvitamin.mn"]
				: undefined,
	entrypoint: "worker.mjs",
	observability: {
		enabled: false,
		logs: {
			enabled: true,
			persist: true,
		},
		traces: {
			enabled: true,
			persist: true,
		},
	},
});

console.log({
	url: storev2.url,
});

await app.finalize();
