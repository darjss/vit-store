// Fails when an AGENTS.md or SKILL.md names, in backticks, a repo path or root bun/vp script
// that does not exist. Keeps agent instructions aligned with the codebase.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as v from "valibot";

const root = process.cwd();

const packageJsonSchema = v.object({
	name: v.optional(v.string()),
	scripts: v.optional(v.record(v.string(), v.string()), {}),
});

const BUN_BUILTINS = new Set([
	"add",
	"audit",
	"build",
	"create",
	"exec",
	"i",
	"init",
	"install",
	"link",
	"outdated",
	"patch",
	"pm",
	"remove",
	"repl",
	"rm",
	"run",
	"test",
	"unlink",
	"update",
	"upgrade",
	"x",
]);

function gitFiles(): Array<string> {
	const raw = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
		cwd: root,
		encoding: "utf8",
	});
	return raw.split("\n").filter((file) => file.length > 0 && existsSync(join(root, file)));
}

function loadPackages(files: Array<string>): Map<string, Record<string, string>> {
	const dirs = [".", ...files.filter((file) => file.endsWith("/package.json")).map(dirname)];
	const result = new Map<string, Record<string, string>>();
	for (const dir of dirs) {
		const raw = readFileSync(join(root, dir, "package.json"), "utf8");
		const parsed = v.parse(packageJsonSchema, JSON.parse(raw));
		result.set(dir, parsed.scripts);
	}
	return result;
}

function isIgnored(path: string): boolean {
	try {
		execFileSync("git", ["check-ignore", "-q", "--no-index", path], {
			cwd: root,
			stdio: "ignore",
		});
		return true;
	} catch {
		return false;
	}
}

function checkScriptToken(token: string, rootScripts: Record<string, string>): string | undefined {
	const match = /^bun\s+run\s+(?!-)(\S+)/.exec(token);
	if (!match?.[1]) {
		return undefined;
	}
	const script = match[1];
	if (script.includes("/") || script.endsWith(".ts") || BUN_BUILTINS.has(script)) {
		return undefined;
	}
	return script in rootScripts ? undefined : `no root script "${script}" in package.json`;
}

const SKIP_PATH_RE = /^(?:\/|\.\.\/|~\/|http|@)|[*<{ :]/;

function checkPathToken(
	token: string,
	doc: string,
	packageDirs: Array<string>,
): string | undefined {
	if (!token.includes("/") || SKIP_PATH_RE.test(token)) {
		return undefined;
	}
	const clean = token.replace(/\/$/, "");
	const first = clean.split("/")[0] ?? "";
	const docDir = dirname(doc);
	const owning = packageDirs.filter((dir) => dir === "." || doc.startsWith(`${dir}/`));
	const bases = [docDir, ...owning, ...owning.map((dir) => join(dir, "src"))];

	if (!bases.some((base) => first.length > 0 && existsSync(join(root, base, first)))) {
		return undefined;
	}
	if (bases.some((base) => existsSync(join(root, base, clean)))) {
		return undefined;
	}
	return isIgnored(clean) ? undefined : `no file or folder "${clean}"`;
}

function stripFencedBlocks(markdown: string): string {
	return markdown.replaceAll(/```[\s\S]*?```/g, "");
}

function checkDoc(
	doc: string,
	rootScripts: Record<string, string>,
	packageDirs: Array<string>,
): Array<string> {
	const content = stripFencedBlocks(readFileSync(join(root, doc), "utf8"));
	const problems: Array<string> = [];
	for (const match of content.matchAll(/`([^`\n]+)`/g)) {
		const token = (match[1] ?? "").trim();
		if (token.length === 0) {
			continue;
		}
		const scriptErr = checkScriptToken(token, rootScripts);
		if (scriptErr) {
			problems.push(`${doc}: \`${token}\` — ${scriptErr}`);
			continue;
		}
		const pathErr = checkPathToken(token, doc, packageDirs);
		if (pathErr) {
			problems.push(`${doc}: \`${token}\` — ${pathErr}`);
		}
	}
	return problems;
}

const files = gitFiles();
const packages = loadPackages(files);
const rootScripts = packages.get(".") ?? {};
const packageDirs = [...packages.keys()];
const docs = files.filter((file) => /(?:^|\/)(?:AGENTS|SKILL)\.md$/.test(file));

const problems = docs.flatMap((doc) => checkDoc(doc, rootScripts, packageDirs));

for (const problem of problems) {
	process.stderr.write(`${problem}\n`);
}

if (problems.length > 0) {
	process.stderr.write(`check-docs: ${problems.length} stale doc reference(s).\n`);
	process.exitCode = 1;
} else {
	process.stdout.write(`check-docs: ok (${docs.length} docs checked)\n`);
}
