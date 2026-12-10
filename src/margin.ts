import { setIcon } from "obsidian";
import type { DocComment } from "./comments";

const GAP = 6;
const ROW = 26;

export interface TrackItem {
	c: DocComment;
	top: number;
}

interface Slot {
	el: HTMLElement;
	key: string;
	full: number;
}

export class Track {
	private slots = new Map<string, Slot>();
	private open: string | null = null;
	private pinned: string | null = null;
	private items: TrackItem[] = [];
	private onDoc: (e: MouseEvent) => void;

	constructor(
		readonly el: HTMLElement,
		private fill: (c: DocComment, body: HTMLElement) => void,
		private keyOf: (c: DocComment) => string,
		private hover: (id: string | null) => void,
	) {
		this.onDoc = (e) => {
			if (this.open && this.open !== this.pinned && !this.el.contains(e.target as Node)) {
				this.open = null;
				this.layout();
			}
		};
		document.addEventListener("mousedown", this.onDoc, true);
	}

	destroy(): void {
		document.removeEventListener("mousedown", this.onDoc, true);
		this.el.empty();
		this.slots.clear();
	}

	sync(list: DocComment[]): void {
		const keep = new Set<string>();
		const active = document.activeElement;
		for (const c of list) {
			keep.add(c.id);
			const key = this.keyOf(c);
			const slot = this.slots.get(c.id);
			if (slot && slot.key === key) continue;
			if (slot && active && active.tagName === "TEXTAREA" && slot.el.contains(active)) continue;
			const el = this.card(c);
			if (slot) slot.el.replaceWith(el);
			this.slots.set(c.id, { el, key, full: 0 });
		}
		for (const [id, s] of this.slots) {
			if (!keep.has(id)) {
				s.el.remove();
				this.slots.delete(id);
			}
		}
		if (this.open && !this.slots.has(this.open)) this.open = null;
	}

	remeasure(): void {
		for (const s of this.slots.values()) s.full = 0;
	}

	pin(id: string | null): void {
		this.pinned = id;
		if (id) this.open = id;
	}

	place(items: TrackItem[]): void {
		this.items = items;
		this.layout();
	}

	expand(id: string): boolean {
		const s = this.slots.get(id);
		if (!s || !this.items.some((i) => i.c.id === id)) return false;
		this.open = id;
		this.layout();
		s.el.addClass("dh-flash");
		window.setTimeout(() => s.el.removeClass("dh-flash"), 1200);
		return true;
	}

	private layout(): void {
		const shown = new Set(this.items.map((i) => i.c.id));
		for (const [id, s] of this.slots) if (!shown.has(id)) s.el.hide();
		const placed = this.items.filter((i) => this.slots.has(i.c.id)).sort((a, b) => a.top - b.top);
		for (const { c } of placed) {
			const s = this.slots.get(c.id)!;
			s.el.show();
			if (!s.full) {
				s.el.removeClass("is-collapsed", "is-open");
				s.full = s.el.offsetHeight;
			}
		}
		const collapsed = new Set<string>();
		for (const { c } of placed) if (c.status === "resolved") collapsed.add(c.id);
		const height = (id: string) => (collapsed.has(id) ? ROW : this.slots.get(id)!.full);
		for (let k = 0; k + 1 < placed.length; k++) {
			const a = placed[k];
			const b = placed[k + 1];
			if (a.top + height(a.c.id) + GAP > b.top) {
				collapsed.add(a.c.id);
				collapsed.add(b.c.id);
			}
		}
		let bottom = -Infinity;
		for (const { c, top } of placed) {
			const s = this.slots.get(c.id)!;
			const isCollapsed = collapsed.has(c.id);
			const isOpen = isCollapsed && (this.open === c.id || this.pinned === c.id);
			const y = Math.max(top, bottom);
			s.el.toggleClass("is-collapsed", isCollapsed);
			s.el.toggleClass("is-open", isOpen);
			s.el.style.top = `${Math.round(y)}px`;
			bottom = y + (isCollapsed ? ROW : s.full) + GAP;
		}
	}

	private card(c: DocComment): HTMLElement {
		const el = this.el.createDiv({ cls: `dh-mc dh-mc-${c.who} dh-mc-${c.status}`, attr: { "data-id": c.id } });
		el.onmouseenter = () => this.hover(c.id);
		el.onmouseleave = () => this.hover(null);
		const row = el.createDiv({ cls: "dh-mc-row" });
		setIcon(row.createSpan({ cls: "dh-mc-chev" }), "chevron-right");
		if (c.quick) row.createSpan({ cls: "dh-cmt-num", text: String(c.quick) });
		if (c.status === "resolved") setIcon(row.createSpan({ cls: "dh-mc-done" }), "check");
		row.createSpan({ cls: "dh-mc-row-text", text: `${c.author}: ${c.text.replace(/\s+/g, " ")}` });
		if (c.replies.length) row.createSpan({ cls: "dh-mc-count", text: `+${c.replies.length}` });
		row.onclick = (e) => {
			e.stopPropagation();
			this.open = this.open === c.id ? null : c.id;
			this.layout();
		};
		this.fill(c, el.createDiv({ cls: "dh-mc-full" }));
		return el;
	}
}
