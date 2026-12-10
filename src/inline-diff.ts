import * as jsdiff from "diff";
import type { ChangeObject } from "diff";

export * from "diff";

export type InlineMode = "smart" | "words" | "chars" | "none";

let mode: InlineMode = "smart";

export function setInlineMode(m: InlineMode): void {
	mode = m;
}

export function getInlineMode(): InlineMode {
	return mode;
}

const TOKEN = /[\p{L}\p{M}\p{N}_]+|\r?\n|[^\S\r\n]+|./gsu;

function tokenize(s: string): string[] {
	return s.match(TOKEN) ?? [];
}

type Opts = { maxEditLength?: number };
type Part = ChangeObject<string>;

export function diffChars(a: string, b: string, opts?: Opts): Part[] | undefined {
	return jsdiff.diffChars(a, b, opts as never) as Part[] | undefined;
}

export function diffWordsWithSpace(a: string, b: string, opts?: Opts): Part[] | undefined {
	if (mode === "chars") return diffChars(a, b, opts);
	const arr = jsdiff.diffArrays(tokenize(a), tokenize(b), opts as never) as ChangeObject<string[]>[] | undefined;
	if (!arr) return undefined;
	const parts: Part[] = arr.map((p) => ({ value: p.value.join(""), added: p.added, removed: p.removed, count: p.value.length }));
	if (mode !== "smart") return parts;
	return smarten(parts, a, b);
}

function isLight(s: string): boolean {
	return /^[\s\p{P}\p{S}]*$/u.test(s) || (s.trim().length <= 2 && !/\s/.test(s.trim()));
}

function smarten(parts: Part[], a: string, b: string): Part[] {
	const meaningful = (s: string) => s.replace(/[\s\p{P}\p{S}]/gu, "").length;
	const kept = parts.filter((p) => !p.added && !p.removed).reduce((n, p) => n + meaningful(p.value), 0);
	const total = Math.max(meaningful(a), meaningful(b), 1);
	if (kept / total < 0.3) return whole(a, b);

	const out: Part[] = [];
	let del = "";
	let ins = "";
	const flush = () => {
		if (del) out.push({ value: del, removed: true, added: false, count: 1 });
		if (ins) out.push({ value: ins, added: true, removed: false, count: 1 });
		del = "";
		ins = "";
	};
	for (let i = 0; i < parts.length; i++) {
		const p = parts[i];
		if (p.added) ins += p.value;
		else if (p.removed) del += p.value;
		else {
			const changeBefore = del !== "" || ins !== "";
			const next = parts[i + 1];
			const changeAfter = next && (next.added || next.removed);
			if (changeBefore && changeAfter && isLight(p.value)) {
				del += p.value;
				ins += p.value;
				continue;
			}
			flush();
			out.push(p);
		}
	}
	flush();
	return out;
}

function whole(a: string, b: string): Part[] {
	const out: Part[] = [];
	if (a) out.push({ value: a, removed: true, added: false, count: 1 });
	if (b) out.push({ value: b, added: true, removed: false, count: 1 });
	return out;
}
