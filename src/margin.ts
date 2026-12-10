import { setIcon } from "obsidian";
import type { DocComment } from "./comments";

export const MARGIN_WIDTH = 270;
const MIN_HOST = 720;
const GAP = 6;
const ROW = 26;

export interface MarginItem {
	c: DocComment;
	top: number | null;
}

export interface MarginActions {
	reveal(c: DocComment): void;
	reply(c: DocComment): void;
	resolve(c: DocComment): void;
	hover(id: string | null): void;
}

interface Slot {
	el: HTMLElement;
	key: string;
	full: number;
}

export class Margin {
	readonly el: HTMLElement;
	private slots = new Map<string, Slot>();
	private open: string | null = null;
	private items: MarginItem[] = [];
	private enabled = true;
	private onDoc: (e: MouseEvent) => void;

	constructor(
		private host: HTMLElement,
		private actions: MarginActions,
		private reserveOn: HTMLElement = host,
	) {
		this.el = host.createDiv({ cls: "dh-margin" });
		this.onDoc = (e) => {
			if (this.open && !this.el.contains(e.target as Node)) {
				this.open = null;
				this.layout();
			}
		};
		document.addEventListener("mousedown", this.onDoc, true);
	}

	destroy(): void {
		document.removeEventListener("mousedown", this.onDoc, true);
		this.el.remove();
		this.reserveOn.removeClass("dh-with-margin");
	}

	setEnabled(on: boolean): void {
		this.enabled = on;
	}

	isShowing(id: string): boolean {
		return this.el.isShown() && this.slots.has(id) && this.reserveOn.hasClass("dh-with-margin");
	}

	update(items: MarginItem[]): void {
		this.items = items;
		const keep = new Set<string>();
		for (const { c } of items) {
			keep.add(c.id);
			const key = `${c.updated}:${c.status}:${c.text.length}:${c.replies.length}`;
			const slot = this.slots.get(c.id);
			if (slot && slot.key === key) continue;
			slot?.el.remove();
			this.slots.set(c.id, { el: this.card(c), key, full: 0 });
		}
		for (const [id, s] of this.slots) {
			if (!keep.has(id)) {
				s.el.remove();
				this.slots.delete(id);
			}
		}
		this.layout();
	}

	layout(): void {
		const visible = this.enabled && this.items.length > 0 && this.host.clientWidth >= MIN_HOST;
		this.reserveOn.toggleClass("dh-with-margin", visible);
		this.el.toggle(visible);
		if (!visible) return;
		const placed = this.items.filter((i) => i.top !== null).sort((a, b) => a.top! - b.top!);
		for (const i of this.items) if (i.top === null) this.slots.get(i.c.id)?.el.hide();
		for (const { c } of placed) {
			const s = this.slots.get(c.id)!;
			s.el.show();
			s.el.removeClass("is-collapsed", "is-open");
			s.full = s.el.offsetHeight;
		}
		const collapsed = new Set<string>();
		for (let k = 0; k + 1 < placed.length; k++) {
			const a = placed[k];
			const b = placed[k + 1];
			if (a.top! + this.slots.get(a.c.id)!.full + GAP > b.top!) {
				collapsed.add(a.c.id);
				collapsed.add(b.c.id);
			}
		}
		let bottom = -Infinity;
		for (const { c, top } of placed) {
			const s = this.slots.get(c.id)!;
			const isCollapsed = collapsed.has(c.id);
			const y = Math.max(top!, bottom);
			s.el.toggleClass("is-collapsed", isCollapsed);
			s.el.toggleClass("is-open", isCollapsed && this.open === c.id);
			s.el.style.top = `${y}px`;
			bottom = y + (isCollapsed ? ROW : s.full) + GAP;
		}
	}

	expand(id: string): boolean {
		const s = this.slots.get(id);
		if (!s || !this.isShowing(id)) return false;
		if (s.el.hasClass("is-collapsed")) this.open = id;
		this.layout();
		s.el.addClass("dh-flash");
		window.setTimeout(() => s.el.removeClass("dh-flash"), 1200);
		return true;
	}

	private card(c: DocComment): HTMLElement {
		const el = this.el.createDiv({ cls: `dh-mc dh-mc-${c.who}`, attr: { "data-id": c.id } });
		el.onmouseenter = () => this.actions.hover(c.id);
		el.onmouseleave = () => this.actions.hover(null);

		const row = el.createDiv({ cls: "dh-mc-row" });
		const chev = row.createSpan({ cls: "dh-mc-chev" });
		setIcon(chev, "chevron-right");
		if (c.quick) row.createSpan({ cls: "dh-cmt-num", text: String(c.quick) });
		row.createSpan({ cls: "dh-mc-row-text", text: `${c.author}: ${c.text.replace(/\s+/g, " ")}` });
		if (c.replies.length) row.createSpan({ cls: "dh-mc-count", text: `+${c.replies.length}` });
		row.onclick = (e) => {
			e.stopPropagation();
			this.open = this.open === c.id ? null : c.id;
			this.layout();
		};

		const full = el.createDiv({ cls: "dh-mc-full" });
		const head = full.createDiv({ cls: "dh-mc-head" });
		if (c.quick) head.createSpan({ cls: "dh-cmt-num", text: String(c.quick) });
		head.createSpan({ cls: `dh-cmt-author dh-cmt-${c.who}`, text: c.who === "claude" ? `🤖 ${c.author}` : c.author });
		head.createSpan({ cls: "dh-cmt-time", text: fmt(c.created) });
		const body = full.createDiv({ cls: "dh-mc-text", text: c.text });
		body.onclick = () => this.actions.reveal(c);
		for (const r of c.replies) {
			const rp = full.createDiv({ cls: "dh-mc-reply" });
			rp.createSpan({ cls: `dh-cmt-author dh-cmt-${r.who}`, text: r.who === "claude" ? `🤖 ${r.author}` : r.author });
			rp.createSpan({ text: " " + r.text });
		}
		const act = full.createDiv({ cls: "dh-mc-actions" });
		const btn = (icon: string, label: string, fn: () => void) => {
			const b = act.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
			setIcon(b, icon);
			b.onclick = (e) => {
				e.stopPropagation();
				fn();
			};
		};
		btn("reply", "Ответить", () => this.actions.reply(c));
		btn("check", "Решено", () => this.actions.resolve(c));
		btn("crosshair", "Показать в тексте", () => this.actions.reveal(c));
		return el;
	}
}

function fmt(ms: number): string {
	return new Date(ms).toLocaleString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}
