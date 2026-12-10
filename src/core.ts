import { spawn } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { CommentStore, DocComment } from "./comments";

export const HISTORY_DIR = ".doc-history";
export const PLUGIN_ID = "doc-history";
export const DEFAULT_REF_PREFIX = "refs/heads/doc/";
const ZERO = "0000000000000000000000000000000000000000";

export type Kind = "base" | "manual" | "claude";

export interface CommitInfo {
	hash: string;
	parent: string | null;
	kind: Kind;
	author: string;
	time: number;
	subject: string;
	body: string;
	path: string;
	turn: string;
}

export interface HistoryOptions {
	manualAuthor: string;
	claudeAuthor: string;
	refPrefix: string;
	gitBinary: string;
}

export interface LockInfo {
	t: number;
	ttl: number;
	kind: "hook" | "session";
	turn: string;
	prompt: string;
}

export interface SnapshotOptions {
	message?: string;
	turn?: string;
}

export type SnapshotResult = "noop" | "commit" | "amend" | "revert";

export interface SyncReport {
	pushed: string[];
	pulled: string[];
	forced: string[];
	conflicts: string[];
	errors: string[];
	commentsPulled?: number;
	commentsPushed?: boolean;
}

export const DEFAULT_OPTIONS: HistoryOptions = {
	manualAuthor: "Я",
	claudeAuthor: "Claude",
	refPrefix: DEFAULT_REF_PREFIX,
	gitBinary: "git",
};

function pct(ch: string): string {
	return Array.from(Buffer.from(ch, "utf8"))
		.map((b) => "%" + b.toString(16).toUpperCase().padStart(2, "0"))
		.join("");
}

export function encodeSegment(seg: string): string {
	let out = "";
	for (const ch of seg) {
		const code = ch.codePointAt(0)!;
		if (ch === " ") out += "_";
		else if (code < 0x20 || code === 0x7f || "_~^:?*[\\%".includes(ch)) out += pct(ch);
		else out += ch;
	}
	out = out.replace(/\.\./g, ".%2E").replace(/@\{/g, "@%7B");
	if (out.startsWith(".")) out = "%2E" + out.slice(1);
	if (out.endsWith(".")) out = out.slice(0, -1) + "%2E";
	if (out.endsWith(".lock")) out = out.slice(0, -5) + "%2Elock";
	return out;
}

export function lockName(relPath: string): string {
	return createHash("sha1").update(relPath).digest("hex");
}

export class GitError extends Error {
	args0?: string;
	constructor(
		message: string,
		public code: number | null,
		public stderr: string,
	) {
		super(message);
	}
}

export class DocHistory {
	readonly gitDir: string;
	private queue: Promise<unknown> = Promise.resolve();

	constructor(
		readonly vaultRoot: string,
		readonly opts: HistoryOptions = DEFAULT_OPTIONS,
	) {
		this.gitDir = path.join(vaultRoot, HISTORY_DIR);
	}

	static findVaultRoot(filePath: string): string | null {
		let dir = path.dirname(path.resolve(filePath));
		for (;;) {
			if (fs.existsSync(path.join(dir, HISTORY_DIR, "HEAD"))) return dir;
			const parent = path.dirname(dir);
			if (parent === dir) return null;
			dir = parent;
		}
	}

	isInitialized(): boolean {
		return fs.existsSync(path.join(this.gitDir, "HEAD"));
	}

	git(args: string[], input?: string, extraEnv: Record<string, string> = {}): Promise<string> {
		return new Promise((resolve, reject) => {
			const child = spawn(this.opts.gitBinary, args, {
				cwd: this.vaultRoot,
				env: { ...process.env, GIT_DIR: this.gitDir, LC_ALL: "C.UTF-8", ...extraEnv },
			});
			const out: Buffer[] = [];
			const err: Buffer[] = [];
			child.stdout.on("data", (d: Buffer) => out.push(d));
			child.stderr.on("data", (d: Buffer) => err.push(d));
			child.on("error", reject);
			child.on("close", (code) => {
				const stdout = Buffer.concat(out).toString("utf8");
				const stderr = Buffer.concat(err).toString("utf8");
				if (code === 0) resolve(stdout);
				else reject(new GitError(`git ${args[0]} failed (${code}): ${stderr.trim()}`, code, stderr));
			});
			if (input !== undefined) child.stdin.end(input, "utf8");
			else child.stdin.end();
		});
	}

	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.queue.then(fn, fn);
		this.queue = run.catch(() => undefined);
		return run;
	}

	async init(): Promise<void> {
		if (!this.isInitialized()) {
			await new Promise<void>((resolve, reject) => {
				const child = spawn(this.opts.gitBinary, ["init", "--bare", "-q", this.gitDir], { cwd: this.vaultRoot });
				child.on("error", reject);
				child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git init failed: ${code}`))));
			});
		}
		await this.git(["config", "core.quotePath", "false"]);
		await this.git(["config", "core.logAllRefUpdates", "always"]);
		await this.git(["config", "gc.reflogExpire", "never"]);
		await this.git(["config", "gc.reflogExpireUnreachable", "never"]);
		fs.mkdirSync(path.join(this.gitDir, "locks"), { recursive: true });
	}

	private async seenLocally(ref: string, hash: string): Promise<boolean> {
		try {
			const raw = await this.git(["reflog", "show", "--format=%H", ref, "--"]);
			return raw.split("\n").includes(hash);
		} catch {
			return false;
		}
	}

	refFor(relPath: string): string {
		return this.opts.refPrefix + relPath.split("/").map(encodeSegment).join("/");
	}

	async head(relPath: string): Promise<string | null> {
		try {
			return (await this.git(["rev-parse", "--verify", "-q", this.refFor(relPath) + "^{commit}"])).trim() || null;
		} catch {
			return null;
		}
	}

	private static readonly LOG_FORMAT = [
		"%H",
		"%P",
		"%an",
		"%ct",
		"%s",
		"%(trailers:key=Doc-Kind,valueonly,separator=%x2C)",
		"%(trailers:key=Doc-Path,valueonly,separator=%x2C)",
		"%(trailers:key=Doc-Turn,valueonly,separator=%x2C)",
		"%b",
	].join("%x00") + "%x1e";

	private parseLog(raw: string): CommitInfo[] {
		return raw
			.split("\x1e")
			.map((r) => r.replace(/^\n/, ""))
			.filter((r) => r.length > 0)
			.map((r) => {
				const [hash, parents, author, ct, subject, kind, docPath, turn, body] = r.split("\x00");
				return {
					hash,
					parent: parents.split(" ")[0] || null,
					author,
					time: Number(ct) * 1000,
					subject,
					kind: (kind.trim() || "manual") as Kind,
					path: docPath.trim(),
					turn: turn.trim(),
					body: (body || "")
						.split("\n")
						.filter((l) => !/^Doc-(Kind|Path|Turn):/.test(l))
						.join("\n")
						.trim(),
				};
			});
	}

	async readCommit(hash: string): Promise<CommitInfo> {
		return this.parseLog(await this.git(["log", "-1", `--format=${DocHistory.LOG_FORMAT}`, hash, "--"]))[0];
	}

	async log(relPath: string): Promise<CommitInfo[]> {
		const head = await this.head(relPath);
		if (!head) return [];
		return this.parseLog(await this.git(["log", `--format=${DocHistory.LOG_FORMAT}`, head, "--"]));
	}

	async blobOf(commit: string): Promise<string | null> {
		const raw = await this.git(["ls-tree", "-r", "-z", commit]);
		const entry = raw.split("\x00").find((e) => e.includes(" blob "));
		return entry ? entry.split(/\s+/)[2] : null;
	}

	async diffCommits(from: string, to: string, algorithm: string, context: number): Promise<string | null> {
		const [a, b] = await Promise.all([this.blobOf(from), this.blobOf(to)]);
		if (!a || !b) return null;
		const out = await this.git(["diff", "--no-color", "--no-ext-diff", "--text", `--diff-algorithm=${algorithm}`, `-U${context}`, a, b]);
		const at = out.indexOf("\n@@");
		return at < 0 ? "" : out.slice(at + 1).replace(/^(@@ [^@\n]+ @@).*$/gm, "$1");
	}

	async contentAt(commit: string): Promise<string> {
		const blob = await this.blobOf(commit);
		return blob ? this.git(["cat-file", "blob", blob]) : "";
	}

	private async writeTree(relPath: string, blob: string): Promise<string> {
		const indexFile = path.join(this.gitDir, `tmp-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		try {
			const env = { GIT_INDEX_FILE: indexFile };
			await this.git(["update-index", "--add", "--cacheinfo", `100644,${blob},${relPath}`], undefined, env);
			return (await this.git(["write-tree"], undefined, env)).trim();
		} finally {
			fs.rmSync(indexFile, { force: true });
		}
	}

	private async commitTree(
		tree: string,
		parent: string | null,
		kind: Kind,
		relPath: string,
		subject: string,
		body: string,
		turn: string,
		authorTime?: number,
	): Promise<string> {
		const name = kind === "claude" ? this.opts.claudeAuthor : this.opts.manualAuthor;
		const email = kind === "claude" ? "claude@doc-history.local" : "me@doc-history.local";
		const trailers = [`Doc-Kind: ${kind}`, `Doc-Path: ${relPath}`];
		if (turn) trailers.push(`Doc-Turn: ${turn}`);
		const message = [subject, body, trailers.join("\n")].filter((p) => p.trim()).join("\n\n") + "\n";
		const env: Record<string, string> = {
			GIT_AUTHOR_NAME: name,
			GIT_AUTHOR_EMAIL: email,
			GIT_COMMITTER_NAME: name,
			GIT_COMMITTER_EMAIL: email,
		};
		if (authorTime) env.GIT_AUTHOR_DATE = `@${Math.floor(authorTime / 1000)} +0000`;
		const args = ["commit-tree", tree];
		if (parent) args.push("-p", parent);
		return (await this.git(args, message, env)).trim();
	}

	private async updateRef(ref: string, next: string, prev: string | null): Promise<void> {
		await this.git(["update-ref", "-m", "doc-history", ref, next, prev ?? ZERO]);
	}

	snapshot(relPath: string, content: string, kind: Kind, o: SnapshotOptions = {}): Promise<SnapshotResult> {
		return this.serial(async () => {
			let lastErr: unknown;
			for (let attempt = 0; attempt < 4; attempt++) {
				try {
					return await this.snapshotOnce(relPath, content, kind, o);
				} catch (e) {
					lastErr = e;
					if (!(e instanceof GitError) || e.args0 !== "update-ref") throw e;
				}
			}
			throw lastErr;
		});
	}

	private async snapshotOnce(relPath: string, content: string, kind: Kind, o: SnapshotOptions): Promise<SnapshotResult> {
		const ref = this.refFor(relPath);
		const blob = (await this.git(["hash-object", "-w", "--stdin"], content)).trim();
		const head = await this.head(relPath);
		const turn = o.turn ?? "";

		if (!head) {
			const tree = await this.writeTree(relPath, blob);
			const subject = o.message?.split("\n")[0] || defaultSubject(kind);
			const commit = await this.commitTree(tree, null, kind, relPath, subject, restOf(o.message), turn);
			await this.casUpdate(ref, commit, null);
			return "commit";
		}

		const hc = await this.readCommit(head);
		const headBlob = await this.blobOf(head);
		if (headBlob === blob && hc.path === relPath) return "noop";

		const amend =
			(kind === "manual" && hc.kind === "manual") || (kind === "claude" && hc.kind === "claude" && turn !== "" && hc.turn === turn);

		if (amend) {
			if (hc.parent && (await this.blobOf(hc.parent)) === blob) {
				const pc = await this.readCommit(hc.parent);
				if (pc.path === relPath) {
					await this.casUpdate(ref, hc.parent, head);
					return "revert";
				}
			}
			const tree = await this.writeTree(relPath, blob);
			const subject = o.message?.split("\n")[0] || hc.subject;
			const body = o.message ? restOf(o.message) : hc.body;
			const commit = await this.commitTree(tree, hc.parent, kind, relPath, subject, body, turn, hc.time);
			await this.casUpdate(ref, commit, head);
			return "amend";
		}

		const tree = await this.writeTree(relPath, blob);
		const subject = o.message?.split("\n")[0] || defaultSubject(kind);
		const commit = await this.commitTree(tree, head, kind, relPath, subject, restOf(o.message), turn);
		await this.casUpdate(ref, commit, head);
		return "commit";
	}

	private async casUpdate(ref: string, next: string, prev: string | null): Promise<void> {
		try {
			await this.updateRef(ref, next, prev);
		} catch (e) {
			if (e instanceof GitError) e.args0 = "update-ref";
			throw e;
		}
	}

	rename(oldPath: string, newPath: string): Promise<void> {
		return this.serial(async () => {
			const head = await this.head(oldPath);
			if (!head || (await this.head(newPath))) return;
			await this.updateRef(this.refFor(newPath), head, null);
			await this.git(["update-ref", "-d", this.refFor(oldPath), head]);
			const name = this.refFor(oldPath).slice(this.opts.refPrefix.length);
			fs.appendFileSync(this.tombstonesFile, `${name}\t${head}\n`);
		}).finally(() => this.comments().rename(oldPath, newPath));
	}

	comments(): CommentStore {
		return new CommentStore(this.gitDir);
	}

	private async syncComments(report: SyncReport): Promise<void> {
		const ref = "refs/meta/comments";
		const tracking = "refs/doc-remote-meta/comments";
		const store = this.comments();
		await this.git(["fetch", "-q", "origin", `+${ref}:${tracking}`]).catch(async () => {
			await this.git(["update-ref", "-d", tracking]).catch(() => undefined);
		});
		const remote = (await this.git(["rev-parse", "--verify", "-q", `${tracking}^{commit}`]).catch(() => "")).trim() || null;
		let pulled = 0;
		if (remote) {
			const ls = await this.git(["ls-tree", "-z", remote]);
			for (const entry of ls.split("\0").filter(Boolean)) {
				const [meta, name] = entry.split("\t");
				if (!name.endsWith(".json")) continue;
				const raw = await this.git(["cat-file", "blob", meta.split(" ")[2]]);
				const rc = JSON.parse(raw) as DocComment;
				const lc = store.get(rc.id);
				if (!lc || lc.updated < rc.updated) {
					store.writeRaw(rc.id, raw);
					pulled++;
				}
			}
		}
		report.commentsPulled = pulled;
		let names: string[] = [];
		try {
			names = fs.readdirSync(store.dir).filter((n) => n.endsWith(".json"));
		} catch {
			names = [];
		}
		if (!names.length && !remote) return;
		const shas = names.length
			? (await this.git(["hash-object", "-w", "--", ...names.map((n) => path.join(store.dir, n))])).trim().split("\n")
			: [];
		const indexFile = path.join(this.gitDir, `tmp-index-comments-${process.pid}-${Date.now()}`);
		let tree: string;
		try {
			const env = { GIT_INDEX_FILE: indexFile };
			const info = names.map((n, i) => `100644 ${shas[i]}\t${n}\n`).join("");
			if (info) await this.git(["update-index", "--add", "--index-info"], info, env);
			tree = (await this.git(["write-tree"], undefined, env)).trim();
		} finally {
			fs.rmSync(indexFile, { force: true });
		}
		const remoteTree = remote ? (await this.git(["rev-parse", `${remote}^{tree}`])).trim() : null;
		if (tree === remoteTree) {
			await this.git(["update-ref", ref, remote!]);
			return;
		}
		const env = {
			GIT_AUTHOR_NAME: this.opts.manualAuthor,
			GIT_AUTHOR_EMAIL: "me@doc-history.local",
			GIT_COMMITTER_NAME: this.opts.manualAuthor,
			GIT_COMMITTER_EMAIL: "me@doc-history.local",
		};
		const args = ["commit-tree", tree];
		if (remote) args.push("-p", remote);
		const commit = (await this.git(args, "comments\n", env)).trim();
		await this.git(["update-ref", ref, commit]);
		await this.git(["push", "-q", "origin", `${ref}:${ref}`]);
		await this.git(["update-ref", tracking, commit]);
		report.commentsPushed = true;
	}

	private get tombstonesFile(): string {
		return path.join(this.gitDir, "doc-tombstones");
	}

	private readTombstones(): Map<string, string> {
		const map = new Map<string, string>();
		if (!fs.existsSync(this.tombstonesFile)) return map;
		for (const line of fs.readFileSync(this.tombstonesFile, "utf8").split("\n").filter(Boolean)) {
			const [name, hash] = line.split("\t");
			map.set(name, hash);
		}
		return map;
	}

	private writeTombstones(map: Map<string, string>): void {
		if (!map.size) fs.rmSync(this.tombstonesFile, { force: true });
		else fs.writeFileSync(this.tombstonesFile, [...map].map(([n, h]) => `${n}\t${h}\n`).join(""));
	}

	lockPath(relPath: string): string {
		return path.join(this.gitDir, "locks", lockName(relPath));
	}

	acquireLock(relPath: string, info: Partial<LockInfo> = {}): void {
		fs.mkdirSync(path.join(this.gitDir, "locks"), { recursive: true });
		const lock: LockInfo = { t: Date.now(), ttl: 30000, kind: "hook", turn: "", prompt: "", ...info };
		fs.writeFileSync(this.lockPath(relPath), JSON.stringify(lock));
	}

	releaseLock(relPath: string): void {
		fs.rmSync(this.lockPath(relPath), { force: true });
	}

	readLock(relPath: string): LockInfo | null {
		try {
			const raw = fs.readFileSync(this.lockPath(relPath), "utf8");
			const lock: LockInfo = raw.trim().startsWith("{")
				? JSON.parse(raw)
				: { t: Number(raw), ttl: 30000, kind: "hook", turn: "", prompt: "" };
			return Date.now() - lock.t < lock.ttl ? lock : null;
		} catch {
			return null;
		}
	}

	isLocked(relPath: string): boolean {
		return this.readLock(relPath) !== null;
	}

	async setRemote(url: string): Promise<void> {
		let current = "";
		try {
			current = (await this.git(["remote", "get-url", "origin"])).trim();
		} catch {
			current = "";
		}
		if (!url) {
			if (current) await this.git(["remote", "remove", "origin"]);
			return;
		}
		if (!current) await this.git(["remote", "add", "origin", url]);
		else if (current !== url) await this.git(["remote", "set-url", "origin", url]);
	}

	private async refsUnder(prefix: string): Promise<Map<string, string>> {
		const raw = await this.git(["for-each-ref", "--format=%(objectname) %(refname)", prefix]);
		const map = new Map<string, string>();
		for (const line of raw.split("\n").filter(Boolean)) {
			const [hash, name] = line.split(" ");
			map.set(name.slice(prefix.length), hash);
		}
		return map;
	}

	private async isAncestor(a: string, b: string): Promise<boolean> {
		try {
			await this.git(["merge-base", "--is-ancestor", a, b]);
			return true;
		} catch {
			return false;
		}
	}

	sync(): Promise<SyncReport> {
		return this.serial(async () => {
			const report: SyncReport = { pushed: [], pulled: [], forced: [], conflicts: [], errors: [] };
			const local = this.opts.refPrefix;
			const tracking = "refs/doc-remote/";
			await this.git(["fetch", "-q", "--prune", "origin", `+${local}*:${tracking}*`]);
			const L = await this.refsUnder(local);
			const R = await this.refsUnder(tracking);
			const toPush: string[] = [];
			const tombs = this.readTombstones();
			const deleted: string[] = [];

			for (const [name, gone] of tombs) {
				const r = R.get(name);
				if (!r || L.has(name)) {
					tombs.delete(name);
				} else if (r === gone || (await this.isAncestor(r, gone))) {
					toPush.push(`--force-with-lease=${local}${name}:${r}`, `:${local}${name}`);
					deleted.push(name);
					R.delete(name);
				} else {
					tombs.delete(name);
				}
			}

			for (const [name, r] of R) {
				const l = L.get(name);
				if (!l) {
					await this.updateRef(local + name, r, null);
					report.pulled.push(name);
				} else if (l === r) {
					continue;
				} else if (await this.isAncestor(l, r)) {
					await this.updateRef(local + name, r, l);
					report.pulled.push(name);
				} else if (await this.isAncestor(r, l)) {
					toPush.push(`${local}${name}:${local}${name}`);
					report.pushed.push(name);
				} else {
					if (await this.seenLocally(local + name, r)) {
						toPush.push(`--force-with-lease=${local}${name}:${r}`, `+${local}${name}:${local}${name}`);
						report.forced.push(name);
					} else {
						report.conflicts.push(name);
					}
				}
			}
			for (const name of L.keys()) {
				if (!R.has(name)) {
					toPush.push(`${local}${name}:${local}${name}`);
					report.pushed.push(name);
				}
			}

			const leases = toPush.filter((a) => a.startsWith("--"));
			const specs = toPush.filter((a) => !a.startsWith("--"));
			if (specs.length) {
				try {
					await this.git(["push", "-q", "--porcelain", ...leases, "origin", ...specs]);
					for (const n of deleted) tombs.delete(n);
				} catch (e) {
					report.errors.push(e instanceof Error ? e.message : String(e));
				}
				await this.git(["fetch", "-q", "--prune", "origin", `+${local}*:${tracking}*`]).catch(() => undefined);
			}
			this.writeTombstones(tombs);
			try {
				await this.syncComments(report);
			} catch (e) {
				report.errors.push(`comments: ${errText(e)}`);
			}
			return report;
		});
	}
}

function defaultSubject(kind: Kind): string {
	if (kind === "base") return "Исходная версия";
	if (kind === "claude") return "Правка Claude";
	return "Ручные правки";
}

function restOf(message?: string): string {
	if (!message) return "";
	return message.split("\n").slice(1).join("\n").trim();
}

export function decodeRefName(name: string): string {
	return name
		.split("/")
		.map((seg) => decodeURIComponent(seg.replace(/_/g, " ")))
		.join("/");
}

export function errText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
