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

// Match shell words only: heredoc bodies and quoted strings (commit messages,
// file contents) are data.
const command = rawCommand
	.replaceAll(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\2(?=\n|$)/gu, "<<$2$3")
	.replaceAll(/"(?:[^"\\]|\\.)*"|'[^']*'/gu, '""');
const repo = process.env.CLAUDE_PROJECT_DIR ?? cwd;

const expandHome = (p: string) => p.replace(/^~(?=\/|$)/u, process.env.HOME ?? "~");

let dir = cwd;
const writeTargets = command.split(/&&|\|\||[;\n]/u).flatMap((segment) => {
	const cd = /^\s*cd\s+(\S+)\s*$/u.exec(segment);
	if (cd !== null) {
		dir = resolve(dir, expandHome(cd[1] ?? ""));
		return [];
	}

	return [
		...segment.matchAll(/\bcat\b[^|]*?>{1,2}\s*([^\s"'|<>]+)/gu),
		...segment.matchAll(/(?:^|\|)\s*tee\s+(?:-a\s+)?([^\s"'|<>]+)/gu),
	].map((match) => resolve(dir, expandHome(match[1] ?? "")));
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
	block(`no cat/tee into ${target}. Write repo files with the Write or Edit tool.`);
}

if (
	/\b(?:vp\s+(?:check|lint|fmt|test|run\s+(?:check|test|build))|bun\s+run\s+(?:check|check-types|lint|build))\b(?:[^;&|]|>&)*\|\s*(?:tail|head|grep|rg)\b/u.test(
		command,
	) &&
	!command.includes("pipefail")
) {
	block("run check/lint/build gates unpiped (or set -o pipefail) so the exit code is the verdict.");
}
