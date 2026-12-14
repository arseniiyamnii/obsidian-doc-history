import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export type Who = "user" | "claude";

export interface Reply {
	id: string;
	author: string;
	who: Who;
	text: string;
	time: number;
}

export interface DocComment {
	id: string;
	path: string;
	quote: string;
	prefix: string;
	suffix: string;
	line: number;
	commit?: string;
	author: string;
	who: Who;
	text: string;
	created: number;
	updated: number;
	status: "open" | "resolved";
	replies: Reply[];
	deleted?: boolean;
	quick?: number;
	base?: Anchor;
}

export interface Anchor {
	quote: string;
	prefix: string;
	suffix: string;
	line: number;
}

export interface Range {
	from: number;
	to: number;
}

const CONTEXT = 32;

export function newId(): string {
	return crypto.randomBytes(4).toString("hex");
}

export class CommentStore {
	readonly dir: string;
	private cache = new Map<string, { mtime: number; c: DocComment }>();

	constructor(gitDir: string) {
		this.dir = path.join(gitDir, "comments");
	}

	version(): number {
		try {
			return fs.statSync(this.dir).mtimeMs;
		} catch {
			return 0;
		}
	}

	all(includeDeleted = false): DocComment[] {
		let names: string[] = [];
		try {
			names = fs.readdirSync(this.dir).filter((n) => n.endsWith(".json"));
		} catch {
			return [];
		}
		const seen = new Set<string>();
		const out: DocComment[] = [];
		for (const n of names) {
			const file = path.join(this.dir, n);
			seen.add(file);
			try {
				const mtime = fs.statSync(file).mtimeMs;
				let hit = this.cache.get(file);
				if (!hit || hit.mtime !== mtime) {
					hit = { mtime, c: JSON.parse(fs.readFileSync(file, "utf8")) as DocComment };
					this.cache.set(file, hit);
				}
				if (includeDeleted || !hit.c.deleted) out.push(hit.c);
			} catch {
				continue;
			}
		}
		for (const k of this.cache.keys()) if (!seen.has(k)) this.cache.delete(k);
		return out;
	}

	forPath(relPath: string): DocComment[] {
		return this.all().filter((c) => c.path === relPath);
	}

	get(id: string): DocComment | null {
		try {
			return JSON.parse(fs.readFileSync(this.file(id), "utf8")) as DocComment;
		} catch {
			return null;
		}
	}

	nextQuick(relPath: string): number {
		return this.all(true).reduce((n, c) => (c.path === relPath && c.quick ? Math.max(n, c.quick) : n), 0) + 1;
	}

	find(relPath: string, idPrefix: string): DocComment | null {
		const num = idPrefix.match(/^(?:п|p|n)?(\d{1,4})$/i);
		if (num) {
			const q = this.forPath(relPath).find((c) => c.quick === Number(num[1]));
			if (q) return q;
		}
		const hits = this.forPath(relPath).filter((c) => c.id.startsWith(idPrefix));
		return hits.length === 1 ? hits[0] : null;
	}

	private file(id: string): string {
		return path.join(this.dir, `${id}.json`);
	}

	write(c: DocComment, touch = true): DocComment {
		if (touch) c.updated = Date.now();
		fs.mkdirSync(this.dir, { recursive: true });
		const tmp = path.join(this.dir, `.${c.id}.${process.pid}.tmp`);
		fs.writeFileSync(tmp, JSON.stringify(c, null, 1));
		fs.renameSync(tmp, this.file(c.id));
		return c;
	}

	writeRaw(id: string, raw: string): void {
		fs.mkdirSync(this.dir, { recursive: true });
		const tmp = path.join(this.dir, `.${id}.${process.pid}.tmp`);
		fs.writeFileSync(tmp, raw);
		fs.renameSync(tmp, this.file(id));
	}

	create(relPath: string, anchor: Anchor, text: string, author: string, who: Who, commit?: string, quick?: number): DocComment {
		const now = Date.now();
		return this.write({
			...(quick ? { quick } : {}),
			id: newId(),
			path: relPath,
			...anchor,
			commit,
			author,
			who,
			text,
			created: now,
			updated: now,
			status: "open",
			replies: [],
		});
	}

	reply(id: string, text: string, author: string, who: Who, resolve?: boolean): DocComment | null {
		const c = this.get(id);
		if (!c) return null;
		if (text.trim()) c.replies.push({ id: newId(), author, who, text, time: Date.now() });
		if (resolve !== undefined) c.status = resolve ? "resolved" : "open";
		return this.write(c);
	}

	update(id: string, patch: Partial<DocComment>): DocComment | null {
		const c = this.get(id);
		if (!c) return null;
		if (patch.quote !== undefined && !c.base) c.base = { quote: c.quote, prefix: c.prefix, suffix: c.suffix, line: c.line };
		return this.write({ ...c, ...patch });
	}

	remove(id: string): void {
		const c = this.get(id);
		if (c) this.write({ ...c, deleted: true, text: "", replies: [], quote: "", prefix: "", suffix: "" });
	}

	rename(oldPath: string, newPath: string): void {
		for (const c of this.all()) if (c.path === oldPath) this.write({ ...c, path: newPath });
	}
}

export function lineAt(text: string, pos: number): number {
	let n = 0;
	for (let i = text.indexOf("\n"); i >= 0 && i < pos; i = text.indexOf("\n", i + 1)) n++;
	return n;
}

export function makeAnchor(text: string, from: number, to: number): Anchor {
	return {
		quote: text.slice(from, to),
		prefix: text.slice(Math.max(0, from - CONTEXT), from),
		suffix: text.slice(to, to + CONTEXT),
		line: lineAt(text, from),
	};
}

function commonSuffix(a: string, b: string): number {
	let n = 0;
	while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
	return n;
}

function commonPrefix(a: string, b: string): number {
	let n = 0;
	while (n < a.length && n < b.length && a[n] === b[n]) n++;
	return n;
}

export function resolveAnchor(text: string, a: Anchor): Range | null {
	if (!a.quote) return null;
	let best: Range | null = null;
	let bestScore = -Infinity;
	for (let at = text.indexOf(a.quote); at >= 0; at = text.indexOf(a.quote, at + 1)) {
		const end = at + a.quote.length;
		const score =
			commonSuffix(text.slice(Math.max(0, at - CONTEXT), at), a.prefix) +
			commonPrefix(text.slice(end, end + CONTEXT), a.suffix) -
			Math.min(Math.abs(lineAt(text, at) - a.line), 50) * 0.5;
		if (score > bestScore) {
			bestScore = score;
			best = { from: at, to: end };
		}
	}
	if (best) return best;
	const loose = locateLoose(text, a.quote);
	return loose;
}

interface Stripped {
	text: string;
	map: number[];
}

export function stripMarkdown(src: string): Stripped {
	const out: string[] = [];
	const map: number[] = [];
	let lineStart = true;
	let lastSpace = true;
	const emit = (ch: string, at: number) => {
		if (/\s/.test(ch)) {
			if (lastSpace) return;
			out.push(" ");
			map.push(at);
			lastSpace = true;
			return;
		}
		out.push(ch.toLowerCase());
		map.push(at);
		lastSpace = false;
	};
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (lineStart) {
			const m = src.slice(i).match(/^[ \t]*(?:(?:>[ \t]?)+)?(?:#{1,6}[ \t]+|[-*+][ \t]+(?:\[.\][ \t]+)?|\d+[.)][ \t]+(?:\[.\][ \t]+)?)?/);
			if (m && m[0].length) {
				i += m[0].length - 1;
				lineStart = false;
				continue;
			}
			lineStart = false;
		}
		if (ch === "\n") {
			lineStart = true;
			emit(" ", i);
			continue;
		}
		if (ch === "]" && src[i + 1] === "(") {
			const close = src.indexOf(")", i + 2);
			if (close > 0) {
				i = close;
				continue;
			}
		}
		if (ch === "[" && src[i + 1] === "[") {
			const close = src.indexOf("]]", i + 2);
			const bar = src.indexOf("|", i + 2);
			if (close > 0 && bar > 0 && bar < close) {
				i = bar;
				continue;
			}
		}
		if ("*_~=`[]|#>\\!^".includes(ch)) continue;
		emit(ch, i);
	}
	return { text: out.join(""), map };
}

function normalizeQuote(q: string): string {
	return stripMarkdown(q).text.trim();
}

export type Context = { before: string; after: string };

export function squash(s: string): string {
	let out = "";
	for (const ch of s.toLowerCase()) if (!/\s/.test(ch) && !"*_~=`[]|#>\\!^".includes(ch)) out += ch;
	return out;
}

export function contextScore(ctx: Context, before: string, after: string): number {
	const a = squash(ctx.before);
	const b = squash(before);
	let score = 0;
	while (score < a.length && score < b.length && a[a.length - 1 - score] === b[b.length - 1 - score]) score++;
	const c = squash(ctx.after);
	const d = squash(after);
	let k = 0;
	while (k < c.length && k < d.length && c[k] === d[k]) k++;
	return score + k;
}

export function locateLoose(src: string, quote: string, near?: number, ctx?: Context): Range | null {
	const needle = normalizeQuote(quote);
	if (!needle) return null;
	const s = stripMarkdown(src);
	let best: Range | null = null;
	let bestDist = Infinity;
	for (let at = s.text.indexOf(needle); at >= 0; at = s.text.indexOf(needle, at + 1)) {
		const from = s.map[at];
		const to = s.map[at + needle.length - 1] + 1;
		const dist = ctx
			? -contextScore(ctx, s.text.slice(Math.max(0, at - 200), at), s.text.slice(at + needle.length, at + needle.length + 200))
			: near === undefined
				? 0
				: Math.abs(from - near);
		if (dist < bestDist) {
			bestDist = dist;
			best = { from, to };
		}
		if (near === undefined && !ctx) break;
	}
	return best;
}

export function renderedNeedle(quote: string): string {
	return normalizeQuote(quote);
}

export function rawNeedle(quote: string): string {
	return quote.replace(/\s+/g, " ").trim().toLowerCase();
}

export function homeIndex(c: DocComment, commits: { hash: string; time: number }[]): number {
	if (!commits.length) return 0;
	const i = c.commit ? commits.findIndex((x) => x.hash === c.commit) : -1;
	if (i >= 0) return i;
	for (let k = commits.length - 1; k >= 0; k--) if (commits[k].time >= c.created - 1000) return k;
	return 0;
}

export function resolveInVersion(text: string, c: DocComment, home: boolean): Range | null {
	const base = c.base ? { ...c, ...c.base } : null;
	if (home && base) return resolveAnchor(text, base) ?? resolveAnchor(text, c);
	return resolveAnchor(text, c) ?? (base ? resolveAnchor(text, base) : null);
}
