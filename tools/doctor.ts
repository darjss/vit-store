// Checks this machine can run vit-store: Bun version, Docker, free disk,
// prod env/cf config presence, and local dev ports. One line per problem, with the fix.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";

const MIN_FREE_GB = 5;
const DEV_PORTS: ReadonlyArray<{ name: string; port: number }> = [
	{ name: "postgres", port: 5432 },
	{ name: "server", port: 3006 },
	{ name: "admin", port: 3005 },
	{ name: "storev2", port: 4321 },
];

const pkgSchema = v.object({
	packageManager: v.optional(v.string()),
});

function runOutput(command: string, args: Array<string>): string | undefined {
	try {
		return execFileSync(command, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return undefined;
	}
}

function isPortFree(port: number): Promise<boolean> {
	return new Promise((done) => {
		const server = createServer()
			.once("error", () => done(false))
			.listen(port, "127.0.0.1", () => server.close(() => done(true)));
	});
}

function checkBun(): Array<string> {
	const raw = readFileSync(join(process.cwd(), "package.json"), "utf8");
	const expected = v.parse(pkgSchema, JSON.parse(raw)).packageManager?.replace(/^bun@/, "");
	const actual = runOutput("bun", ["--version"]);
	if (!actual) {
		return ["Bun: missing. Install Bun matching packageManager in package.json."];
	}
	if (
		expected &&
		actual.split(".").slice(0, 2).join(".") !== expected.split(".").slice(0, 2).join(".")
	) {
		return [`Bun ${actual} differs from packageManager bun@${expected}. Run: bun upgrade`];
	}
	return [];
}

function checkDocker(): Array<string> {
	return runOutput("docker", ["info", "--format", "{{.ServerVersion}}"])
		? []
		: ["Docker: daemon unreachable. Start Docker or add $USER to the docker group."];
}

function checkDisk(): Array<string> {
	const { bavail, bsize } = statfsSync(process.cwd());
	const freeGb = (bavail * bsize) / 1024 ** 3;
	return freeGb >= MIN_FREE_GB
		? []
		: [`Disk: ${freeGb.toFixed(1)} GB free (need ${MIN_FREE_GB} GB). Prune old worktrees/caches.`];
}

function checkLocalOpsFiles(): Array<string> {
	const home = homedir();
	const notes: Array<string> = [];
	const envProd = join(home, "dev", "vit-store", ".env.prod");
	if (!existsSync(envProd)) {
		notes.push(`Env: ${envProd} missing (needed for --env-file prod read/ops scripts).`);
	}
	const cfDir = join(home, ".config", "cf");
	if (!existsSync(cfDir)) {
		notes.push(`Cloudflare: ${cfDir} missing (needed for local wrangler/cf CLI commands).`);
	}
	return notes;
}

async function checkPorts(): Promise<Array<string>> {
	const results = await Promise.all(
		DEV_PORTS.map(async (entry) => ({
			...entry,
			free: await isPortFree(entry.port),
		})),
	);
	return results
		.filter((entry) => !entry.free)
		.map(
			(entry) =>
				`Port ${entry.port} (${entry.name}) is in use. Check with: ss -ltnp 'sport = :${entry.port}'`,
		);
}

const problems = [
	...checkBun(),
	...checkDocker(),
	...checkDisk(),
	...checkLocalOpsFiles(),
	...(await checkPorts()),
];

for (const problem of problems) {
	process.stdout.write(`${problem}\n`);
}

process.stdout.write(
	problems.length > 0 ? `doctor: ${problems.length} issue(s)\n` : "doctor: all good\n",
);
process.exitCode = problems.length > 0 ? 1 : 0;
