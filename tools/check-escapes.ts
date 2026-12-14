// Run outside oxlint so a file-level disable cannot silence the check that rejects it.
// Fails on any new lint-disable or @ts-* suppression directive.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();

const ESCAPE_RE =
	/(?:oxlint|eslint)-(?:disable|enable)|@ts-(?:ignore|expect-error|nocheck)|(?:oxfmt|prettier|biome)-ignore/;

const EXCLUDED_PREFIXES = [
	"tools/check-escapes.ts",
	"tools/oxlint/anti-slop/",
	"apps/storev2/src/components/starwind/",
];

const EXCLUDED_SEGMENTS = ["/components/ui/", "/dist/", "/.scratch/", "routeTree.gen.ts"];

// Frozen legacy complexity disables (AGENTS.md ponytail policy). Shrink this set; never grow it.
const LEGACY_COMPLEXITY_ALLOWLIST = new Map<string, number>([
	["apps/admin/src/components/brands/brand-form.tsx", 1],
	["apps/admin/src/components/data-pagination.tsx", 1],
	["apps/admin/src/components/order/order-card.tsx", 1],
	["apps/admin/src/components/order/order-form.tsx", 1],
	["apps/admin/src/components/order/orders-list.tsx", 1],
	["apps/admin/src/components/product/product-card.tsx", 1],
	["apps/admin/src/components/purchase/purchase-form.tsx", 1],
	["apps/admin/src/routes/_dash/analytics.tsx", 1],
	["apps/admin/src/routes/_dash/orders.$id.tsx", 1],
	["apps/admin/src/routes/_dash/products.index.tsx", 1],
	["apps/admin/src/routes/_dash/products.add.tsx", 1],
	["apps/admin/src/routes/_dash/purchases.add.tsx", 1],
	["apps/storev2/src/components/order-tracking-form.tsx", 1],
	["apps/storev2/src/components/product/restock-notify-sheet.tsx", 1],
]);

function gitFiles(): Array<string> {
	const raw = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
		cwd: root,
		encoding: "utf8",
	});
	return raw.split("\n").filter((file) => file.length > 0 && existsSync(join(root, file)));
}

function isCheckedSource(file: string): boolean {
	if (!/\.[cm]?[jt]sx?$/.test(file) && !file.endsWith(".astro")) {
		return false;
	}
	if (EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix))) {
		return false;
	}
	return !EXCLUDED_SEGMENTS.some((seg) => file.includes(seg));
}

function scanFile(file: string): Array<string> {
	const lines = readFileSync(join(root, file), "utf8").split("\n");
	const allowedComplexity = LEGACY_COMPLEXITY_ALLOWLIST.get(file) ?? 0;
	let usedLegacy = 0;
	const hits: Array<string> = [];

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		if (!ESCAPE_RE.test(line)) {
			continue;
		}
		const isLegacyComplexity =
			/^\s*\/\/\s*oxlint-disable-next-line\s+complexity(?:\s+--\s+\S.*)?\s*$/.test(line) &&
			usedLegacy < allowedComplexity;
		if (isLegacyComplexity) {
			usedLegacy += 1;
			continue;
		}
		hits.push(`${file}:${i + 1}: ${line.trim()}`);
	}

	return hits;
}

const problems = gitFiles().filter(isCheckedSource).flatMap(scanFile);

for (const problem of problems) {
	process.stderr.write(`${problem}\n`);
}

if (problems.length > 0) {
	process.stderr.write(
		`check-escapes: ${problems.length} forbidden lint/type suppression(s). Fix the code instead of silencing a check.\n`,
	);
	process.exitCode = 1;
} else {
	process.stdout.write("check-escapes: ok\n");
}
