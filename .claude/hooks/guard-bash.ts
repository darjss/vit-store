// PreToolUse hook for Bash. Exit 2 blocks the command and shows stderr to the agent.
// Edits go through the Edit/Write tool or ast-grep, so a diff shows what changed.
// Gates run unpiped (or with `set -o pipefail`), so exit codes never turn false-green.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const payload = JSON.parse(readFileSync(0, "utf8")) as {
	cwd?: string;
	tool_input?: { command?: unknown };
};

const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
const rawCommand = typeof payload.tool_input?.command === "string" ? payload.tool_input.command : "";

// Strip heredoc bodies and replace quoted strings with placeholders so shell operators
// inside quotes are ignored while quoted redirect/tee/cd targets are still checked.
const quotes = new Map<string, string>();
const withoutHeredocs = rawCommand.replaceAll(
	/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\2(?=\n|$)/gu,
	"<<$2$3",
);
const command = withoutHeredocs.replaceAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/gu, (_m, dq, sq) => {
	const key = `__Q${quotes.size}__`;
	const value = typeof dq === "string" ? dq.replaceAll(/\\(["\\$`])/gu, "$1") : (sq ?? "");
	quotes.set(key, value);
	return key;
});
const repo = process.env.CLAUDE_PROJECT_DIR ?? cwd;

const expandHome = (p: string) => p.replace(/^~(?=\/|$)/u, process.env.HOME ?? "~");
const unquoteToken = (token: string) =>
	token.replaceAll(/__Q\d+__/gu, (key) => quotes.get(key) ?? "");

const GATE_RE =
	/\b(?:vp\s+(?:check|lint|fmt|test|run\s+(?:check|test|build))|bun\s+(?:test|run\s+(?:check|check-types|lint|fmt|build|test))|tsc|astro\s+check)\b/u;

let dir = cwd;
let pipefailEnabled = false;
let unguardedGatePipe = false;

const segments = command.split(/&&|\|\||[;\n]/u);
const writeTargets = segments.flatMap((segment) => {
	if (/\bset\b[^;|&]*-o\s+pipefail\b/u.test(segment)) {
		pipefailEnabled = true;
	}
	if (/\bset\b[^;|&]*\+o\s+pipefail\b/u.test(segment)) {
		pipefailEnabled = false;
	}
	if (GATE_RE.test(segment) && /(?<!\|)\|(?!\|)/u.test(segment) && !pipefailEnabled) {
		unguardedGatePipe = true;
	}

	const cd = /^\s*cd\s+(\S+)\s*$/u.exec(segment);
	if (cd !== null) {
		dir = resolve(dir, expandHome(unquoteToken(cd[1] ?? "")));
		return [];
	}

	const redirectTargets = [...segment.matchAll(/(?<![<>])>{1,2}\s*(?!&)([^\s|&;<>]+)/gu)];
	const teeTargets = [...segment.matchAll(/(?:^|\|)\s*tee\s+(?:-[ai]+\s+)*([^\s|&;<>]+)/gu)];
	return [...redirectTargets, ...teeTargets]
		.map((match) => unquoteToken(match[1] ?? ""))
		.filter((raw) => raw.length > 0 && !raw.startsWith("-"))
		.map((raw) => resolve(dir, expandHome(raw)));
});

const insideRepo = (p: string) => p === repo || p.startsWith(`${repo}/`);

const block = (reason: string): never => {
	process.stderr.write(`Blocked: ${reason}\n`);
	process.exit(2);
};

if (/\bpython3?\s+-(?:\s|$)/u.test(command)) {
	block("no `python3 -` scripts. Edit files with the Edit tool or ast-grep.");
}

if (/\bsed\b[^|;&]*?\s(?:-[a-zA-Z]*i|--in-place)/u.test(command)) {
	block("no `sed -i`. Edit files with the Edit tool or ast-grep.");
}

const target = writeTargets.find(insideRepo);
if (target !== undefined) {
	block(`no shell redirect/tee into ${target}. Write repo files with the Write or Edit tool.`);
}

if (unguardedGatePipe) {
	block("run check/lint/build gates unpiped (or set -o pipefail before the pipe) so the exit code is the verdict.");
}
