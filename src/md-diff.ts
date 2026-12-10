import { App, Component, MarkdownRenderer } from "obsidian";
import { diffArrays } from "diff";
import { diffWordsWithSpace, getInlineMode } from "./inline-diff";

type Kind = "text" | "table" | "code" | "front";

interface Block {
	text: string;
	kind: Kind;
}

type Piece =
	| { type: "same"; block: Block }
	| { type: "del" | "ins"; block: Block }
	| { type: "mod"; md: string };

const SPECIAL = /[*_`[\]|<>~=$\\!#^%]/;
const FENCE = /^\s*(```|~~~)/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
const PREFIX = /^(\s*(?:>\s?)*(?:#{1,6}\s+|[-*+]\s+(?:\[.\]\s+)?|\d+[.)]\s+(?:\[.\]\s+)?)?)(.*)$/;

export function splitBlocks(src: string): Block[] {
	const lines = src.replace(/\r\n/g, "\n").split("\n");
	const out: Block[] = [];
	let cur: string[] = [];
	const push = (kind?: Kind) => {
		if (!cur.length) return;
		out.push({ text: cur.join("\n"), kind: kind ?? kindOf(cur) });
		cur = [];
	};
	let i = 0;
	if (lines[0] === "---") {
		const end = lines.indexOf("---", 1);
		if (end > 0) {
			cur = lines.slice(0, end + 1);
			push("front");
			i = end + 1;
		}
	}
	for (; i < lines.length; i++) {
		const line = lines[i];
		const fence = line.match(FENCE);
		if (fence) {
			push();
			const block = [line];
			for (i++; i < lines.length; i++) {
				block.push(lines[i]);
				if (lines[i].trim().startsWith(fence[1])) break;
			}
			cur = block;
			push("code");
			continue;
		}
		if (line.trim() === "") push();
		else cur.push(line);
	}
	push();
	return out;
}

function kindOf(lines: string[]): Kind {
	if (lines[0].trim() === "$$") return "code";
	if (lines.length >= 2 && lines.every((l) => l.trim().startsWith("|")) && TABLE_SEP.test(lines[1])) return "table";
	return "text";
}

function words(s: string): string[] {
	return s.match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function similarity(a: string, b: string): number {
	const wa = words(a);
	const wb = words(b);
	if (!wa.length && !wb.length) return a.trim() === b.trim() ? 1 : 0;
	let kept = 0;
	for (const p of diffArrays(wa, wb)) if (!p.added && !p.removed) kept += p.value.length;
	return kept / Math.max(wa.length, wb.length);
}

function wrap(tag: "del" | "ins", s: string): string {
	if (!s.trim()) return s;
	const lead = s.match(/^\s*/)![0];
	const trail = s.match(/\s*$/)![0];
	return `${lead}<${tag}>${s.trim()}</${tag}>${trail}`;
}

function inlineDiff(a: string, b: string): string {
	if (a === b) return a;
	const parts = getInlineMode() === "none" ? [] : (diffWordsWithSpace(a, b) ?? []);
	const changedSpecial = parts.some((p) => (p.added || p.removed) && SPECIAL.test(p.value));
	if (!parts.length || changedSpecial) return [wrap("del", a), wrap("ins", b)].filter((s) => s.trim()).join(" ");
	return parts.map((p) => (p.removed ? wrap("del", p.value) : p.added ? wrap("ins", p.value) : p.value)).join("");
}

function splitLine(line: string): [string, string] {
	const m = line.match(PREFIX)!;
	return [m[1], m[2]];
}

type Paired<T, R> = { del: T } | { ins: T } | { mod: R };

function pairRuns<T, R>(dels: T[], inss: T[], match: (d: T, i: T) => R | null): Paired<T, R>[] {
	const out: Paired<T, R>[] = [];
	let pending: T[] = [];
	let di = 0;
	for (const ins of inss) {
		let merged: R | null = null;
		let at = di;
		for (; at < dels.length; at++) {
			merged = match(dels[at], ins);
			if (merged !== null) break;
		}
		if (merged === null) {
			pending.push(ins);
			continue;
		}
		for (; di < at; di++) out.push({ del: dels[di] });
		for (const p of pending) out.push({ ins: p });
		pending = [];
		di++;
		out.push({ mod: merged });
	}
	for (; di < dels.length; di++) out.push({ del: dels[di] });
	for (const p of pending) out.push({ ins: p });
	return out;
}

function walk<T, R>(parts: { value: T[]; added?: boolean; removed?: boolean }[], same: (v: T) => void, match: (d: T, i: T) => R | null, emit: (p: Paired<T, R>) => void): void {
	for (let i = 0; i < parts.length; i++) {
		const p = parts[i];
		if (!p.added && !p.removed) {
			p.value.forEach(same);
			continue;
		}
		const dels = p.removed ? p.value : [];
		const next = parts[i + 1];
		const inss = p.added ? p.value : next?.added ? next.value : [];
		if (p.removed && next?.added) i++;
		pairRuns(dels, inss, match).forEach(emit);
	}
}

function diffLinesMd(
	oldText: string,
	newText: string,
	onPair: (a: string, b: string) => string | null,
	onOne: (tag: "del" | "ins", l: string) => string,
): string[] {
	const out: string[] = [];
	walk(
		diffArrays(oldText.split("\n"), newText.split("\n")),
		(l) => out.push(l),
		onPair,
		(p) => out.push("mod" in p ? p.mod : "del" in p ? onOne("del", p.del) : onOne("ins", p.ins)),
	);
	return out;
}

function textLinePair(a: string, b: string): string | null {
	if (similarity(a, b) < 0.3) return null;
	const [pa, ca] = splitLine(a);
	const [pb, cb] = splitLine(b);
	if (pa === pb) return pb + inlineDiff(ca, cb);
	if (ca === cb) return pb + cb;
	return pb + [wrap("del", ca), wrap("ins", cb)].filter((s) => s.trim()).join(" ");
}

function textLineOne(tag: "del" | "ins", l: string): string {
	const [p, c] = splitLine(l);
	return p + wrap(tag, c);
}

function cells(row: string): string[] {
	let s = row.trim();
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
	return s.split(/(?<!\\)\|/).map((c) => c.trim());
}

function row(cs: string[]): string {
	return `| ${cs.join(" | ")} |`;
}

function tableDiff(a: string, b: string): string | null {
	const la = a.split("\n");
	const lb = b.split("\n");
	const width = cells(lb[0]).length;
	if (cells(la[0]).length !== width) return null;
	const fit = (cs: string[]) => (cs.length === width ? cs : null);
	return diffLinesMd(
		a,
		b,
		(x, y) => {
			if (TABLE_SEP.test(x) && TABLE_SEP.test(y)) return y;
			const cx = fit(cells(x));
			const cy = fit(cells(y));
			if (!cx || !cy) return null;
			if (cx[0] !== cy[0] && similarity(x, y) < 0.4) return null;
			return row(cy.map((c, k) => inlineDiff(cx[k], c)));
		},
		(tag, l) => (TABLE_SEP.test(l) ? "" : row(cells(l).map((c) => wrap(tag, c)))),
	)
		.filter((l) => l !== "")
		.join("\n");
}

function mergeBlocks(a: Block, b: Block): string | null {
	if (a.kind !== b.kind || a.kind === "code" || a.kind === "front") return null;
	if (similarity(a.text, b.text) < 0.25) return null;
	if (a.kind === "table") return tableDiff(a.text, b.text);
	return diffLinesMd(a.text, b.text, textLinePair, textLineOne).join("\n");
}

export function buildPieces(oldSrc: string, newSrc: string): Piece[] {
	const out: Piece[] = [];
	walk(
		diffArrays(splitBlocks(oldSrc), splitBlocks(newSrc), { comparator: (x, y) => x.text === y.text }),
		(block) => out.push({ type: "same", block }),
		mergeBlocks,
		(p) => out.push("mod" in p ? { type: "mod", md: p.mod } : "del" in p ? { type: "del", block: p.del } : { type: "ins", block: p.ins }),
	);
	return out;
}

export async function renderMarkdownDiff(
	app: App,
	component: Component,
	el: HTMLElement,
	oldSrc: string,
	newSrc: string,
	sourcePath: string,
	full: boolean,
	onExpand: () => void,
): Promise<void> {
	const pieces = buildPieces(oldSrc, newSrc);
	const near = new Set<number>();
	pieces.forEach((p, i) => {
		if (p.type !== "same") for (const j of [i - 1, i, i + 1]) near.add(j);
	});
	const root = el.createDiv({ cls: "dh-md markdown-rendered" });
	let hidden = 0;
	const flushGap = () => {
		if (!hidden) return;
		const gap = root.createDiv({ cls: "dh-md-gap", text: `⋯ ещё ${hidden} без изменений — показать весь файл` });
		gap.onclick = onExpand;
		hidden = 0;
	};
	for (let i = 0; i < pieces.length; i++) {
		const p = pieces[i];
		if (p.type === "same" && !full && !near.has(i)) {
			hidden++;
			continue;
		}
		flushGap();
		const box = root.createDiv({ cls: `dh-md-block dh-md-${p.type}` });
		const md = p.type === "mod" ? p.md : p.block.text;
		await MarkdownRenderer.render(app, md, box, sourcePath, component);
		if (p.type === "mod") markWhole(box);
	}
	flushGap();
}

function markWhole(box: HTMLElement): void {
	box.querySelectorAll("tr, li, p, h1, h2, h3, h4, h5, h6").forEach((node) => {
		const own = (node.textContent ?? "").replace(/\s/g, "");
		if (!own) return;
		for (const tag of ["del", "ins"] as const) {
			const marked = [...node.querySelectorAll(tag)].map((e) => e.textContent ?? "").join("").replace(/\s/g, "");
			if (marked === own) node.addClass(`dh-whole-${tag}`);
		}
	});
}
