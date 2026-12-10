import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DEFAULT_OPTIONS, DocHistory, Kind, PLUGIN_ID } from "./core";
import { isTracked } from "./tracked";

interface HookInput {
	session_id?: string;
	hook_event_name?: string;
	prompt?: string;
	tool_name?: string;
	tool_input?: { file_path?: string; command?: string };
}

interface TurnState {
	prompt: string;
	turn: string;
}

const stateDir = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), "doc-history");

function readStdin(): Promise<string> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		process.stdin.on("data", (c: Buffer) => chunks.push(c));
		process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
	});
}

function pluginSettings(vaultRoot: string): { includePaths?: string; manualAuthor?: string } {
	try {
		return JSON.parse(fs.readFileSync(path.join(vaultRoot, ".obsidian", "plugins", PLUGIN_ID, "data.json"), "utf8"));
	} catch {
		return {};
	}
}

function resolveDoc(filePath: string | undefined): { history: DocHistory; rel: string } | null {
	if (!filePath) return null;
	const abs = path.resolve(filePath);
	const root = DocHistory.findVaultRoot(abs);
	if (!root) return null;
	const rel = path.relative(root, abs).split(path.sep).join("/");
	if (rel.startsWith("..") || rel.startsWith(".")) return null;
	const settings = pluginSettings(root);
	if (!isTracked(rel, settings.includePaths)) return null;
	const history = new DocHistory(root, { ...DEFAULT_OPTIONS, manualAuthor: settings.manualAuthor || DEFAULT_OPTIONS.manualAuthor });
	return { history, rel };
}

function turnFile(sessionId: string): string {
	return path.join(stateDir, `${sessionId.replace(/[^\w.-]/g, "_")}.json`);
}

function loadTurn(sessionId: string | undefined): TurnState {
	if (sessionId) {
		try {
			return JSON.parse(fs.readFileSync(turnFile(sessionId), "utf8"));
		} catch {
			/* fall through */
		}
	}
	return { prompt: "", turn: sessionId || "" };
}

const pendingFile = () => path.join(stateDir, "pending-bash");

function latestTurn(): TurnState {
	try {
		const p = JSON.parse(fs.readFileSync(pendingFile(), "utf8"));
		if (Date.now() - p.t < 60000 && p.session_id) {
			const t = loadTurn(p.session_id);
			if (t.prompt || t.turn) return t;
		}
	} catch {
		/* no pending bash */
	}
	try {
		const files = fs
			.readdirSync(stateDir)
			.filter((f) => f.endsWith(".json"))
			.map((f) => ({ f, m: fs.statSync(path.join(stateDir, f)).mtimeMs }))
			.sort((a, b) => b.m - a.m);
		if (files.length) return JSON.parse(fs.readFileSync(path.join(stateDir, files[0].f), "utf8"));
	} catch {
		/* no state */
	}
	return { prompt: "", turn: `manual-session:${Date.now()}` };
}

function commitMessage(prompt: string): string {
	if (!prompt.trim()) return "";
	const summary = summarize(prompt);
	return summary === prompt.trim() ? summary : `${summary}\n\n${prompt.slice(0, 4000)}`;
}

function summarize(prompt: string): string {
	const flat = prompt.replace(/\s+/g, " ").trim();
	if (!flat) return "Правка Claude";
	return flat.length > 90 ? flat.slice(0, 89) + "…" : flat;
}

async function hook(event: string): Promise<void> {
	const input: HookInput = JSON.parse((await readStdin()) || "{}");
	const ev = event || input.hook_event_name || "";

	if (ev === "UserPromptSubmit") {
		if (!input.session_id) return;
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const state: TurnState = { prompt: input.prompt || "", turn: `${input.session_id}:${Date.now()}` };
		fs.writeFileSync(turnFile(input.session_id), JSON.stringify(state), { mode: 0o600 });
		return;
	}

	if (input.tool_name === "Bash") {
		if (ev === "PreToolUse" && input.session_id && /doc-history/.test(input.tool_input?.command ?? "")) {
			fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
			fs.writeFileSync(pendingFile(), JSON.stringify({ session_id: input.session_id, t: Date.now() }), { mode: 0o600 });
		}
		return;
	}

	const doc = resolveDoc(input.tool_input?.file_path);
	if (!doc) return;
	const abs = path.join(doc.history.vaultRoot, doc.rel);

	if (doc.history.readLock(doc.rel)?.kind === "session") return;

	if (ev === "PreToolUse") {
		doc.history.acquireLock(doc.rel);
		if (!fs.existsSync(abs)) return;
		const content = fs.readFileSync(abs, "utf8");
		const kind: Kind = (await doc.history.head(doc.rel)) ? "manual" : "base";
		await doc.history.snapshot(doc.rel, content, kind);
		return;
	}

	if (ev === "PostToolUse") {
		try {
			if (!fs.existsSync(abs)) return;
			const t = loadTurn(input.session_id);
			const content = fs.readFileSync(abs, "utf8");
			await doc.history.snapshot(doc.rel, content, "claude", { message: commitMessage(t.prompt), turn: t.turn });
		} finally {
			doc.history.releaseLock(doc.rel);
		}
	}
}

interface SessionArgs {
	files: string[];
	message: string;
	command: string[];
}

function parseSessionArgs(args: string[]): SessionArgs {
	const out: SessionArgs = { files: [], message: "", command: [] };
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") {
			out.command = args.slice(i + 1);
			break;
		}
		if (a === "-m" || a === "--message") out.message = args[++i] ?? "";
		else out.files.push(a);
	}
	return out;
}

async function begin(files: string[], message: string): Promise<number> {
	const t = latestTurn();
	const prompt = message || t.prompt;
	let n = 0;
	for (const f of files) {
		const doc = resolveDoc(f);
		if (!doc) {
			console.error(`doc-history: skip (not tracked): ${f}`);
			continue;
		}
		const abs = path.join(doc.history.vaultRoot, doc.rel);
		if (fs.existsSync(abs)) {
			const kind: Kind = (await doc.history.head(doc.rel)) ? "manual" : "base";
			await doc.history.snapshot(doc.rel, fs.readFileSync(abs, "utf8"), kind);
		}
		doc.history.acquireLock(doc.rel, { kind: "session", ttl: 30 * 60 * 1000, turn: t.turn, prompt });
		console.error(`doc-history: editing ${doc.rel}`);
		n++;
	}
	return n;
}

async function end(files: string[]): Promise<void> {
	for (const f of files) {
		const doc = resolveDoc(f);
		if (!doc) continue;
		const lock = doc.history.readLock(doc.rel);
		const abs = path.join(doc.history.vaultRoot, doc.rel);
		try {
			if (!fs.existsSync(abs)) continue;
			const t = lock?.kind === "session" ? { turn: lock.turn, prompt: lock.prompt } : latestTurn();
			const res = await doc.history.snapshot(doc.rel, fs.readFileSync(abs, "utf8"), "claude", {
				message: commitMessage(t.prompt),
				turn: t.turn,
			});
			console.error(`doc-history: ${doc.rel}: ${res}`);
		} finally {
			doc.history.releaseLock(doc.rel);
		}
	}
}

async function main(): Promise<void> {
	const [cmd, ...rest] = process.argv.slice(2);
	if (cmd === "hook") {
		try {
			await hook(rest[0] || "");
		} catch (e) {
			process.stderr.write(`doc-history: ${e instanceof Error ? e.message : String(e)}\n`);
		}
		process.exit(0);
	}
	if (cmd === "log") {
		const doc = resolveDoc(rest[0]);
		if (!doc) throw new Error("not a tracked document");
		for (const c of await doc.history.log(doc.rel)) {
			console.log(`${c.hash.slice(0, 8)} ${c.kind.padEnd(6)} ${new Date(c.time).toISOString()} ${c.subject}`);
		}
		return;
	}
	if (cmd === "snapshot") {
		const doc = resolveDoc(rest[0]);
		if (!doc) throw new Error("not a tracked document");
		const kind = (rest[1] || "manual") as Kind;
		const abs = path.join(doc.history.vaultRoot, doc.rel);
		console.log(await doc.history.snapshot(doc.rel, fs.readFileSync(abs, "utf8"), kind, { message: rest[2], turn: rest[3] }));
		return;
	}
	if (cmd === "begin") {
		const a = parseSessionArgs(rest);
		await begin(a.files, a.message);
		return;
	}
	if (cmd === "end") {
		await end(parseSessionArgs(rest).files);
		return;
	}
	if (cmd === "edit") {
		const a = parseSessionArgs(rest);
		if (!a.command.length) throw new Error("usage: doc-history edit <file...> [-m msg] -- <command...>");
		await begin(a.files, a.message);
		const r = spawnSync(a.command[0], a.command.slice(1), { stdio: "inherit" });
		await end(a.files);
		process.exit(r.status ?? 1);
	}
	if (cmd === "mv") {
		const [from, to] = rest;
		const doc = resolveDoc(from);
		const abs = path.resolve(to ?? "");
		if (!from || !to) throw new Error("usage: doc-history mv <old> <new>");
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		if (doc) {
			const rel = path.relative(doc.history.vaultRoot, abs).split(path.sep).join("/");
			await doc.history.rename(doc.rel, rel);
		}
		fs.renameSync(path.resolve(from), abs);
		return;
	}
	if (cmd === "status") {
		const doc = resolveDoc(rest[0]);
		if (!doc) {
			console.log("not tracked");
			return;
		}
		const lock = doc.history.readLock(doc.rel);
		console.log(lock ? `locked (${lock.kind}) since ${new Date(lock.t).toISOString()}` : "free");
		return;
	}
	if (cmd === "sync") {
		const root = DocHistory.findVaultRoot(path.join(path.resolve(rest[0] || "."), "x"));
		if (!root) throw new Error("no .doc-history found");
		console.log(JSON.stringify(await new DocHistory(root).sync(), null, 2));
		return;
	}
	console.error(
		[
			"usage:",
			"  doc-history begin <file...> [-m msg]        начать правку (любой способ: sed, скрипты)",
			"  doc-history end <file...>                   закончить правку, записать коммит Claude",
			"  doc-history edit <file...> [-m msg] -- cmd  begin + команда + end",
			"  doc-history mv <old> <new>                  переименовать с сохранением истории",
			"  doc-history status <file> | log <file> | sync [vault]",
			"  doc-history snapshot <file> [kind] [message] [turn]",
			"  doc-history hook <Event>                     (для хуков Claude Code)",
		].join("\n"),
	);
	process.exit(2);
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : String(e));
	process.exit(1);
});
