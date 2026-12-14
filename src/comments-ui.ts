import { StateEffect } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { App, ItemView, MarkdownView, Modal, Notice, Scope, TFile, WorkspaceLeaf, editorInfoField, setIcon } from "obsidian";
import type DocHistoryPlugin from "./main";
import { Track, TrackItem } from "./margin";
import {
	CommentStore,
	DocComment,
	Context,
	Range,
	contextScore,
	homeIndex,
	lineAt,
	locateLoose,
	makeAnchor,
	rawNeedle,
	renderedNeedle,
	resolveAnchor,
	resolveInVersion,
} from "./comments";

export const COMMENTS_VIEW = "doc-history-comments";
const HISTORY_VIEW = "doc-history-view";
const refreshEffect = StateEffect.define<null>();
const DROP = "*_~=`[]|#>\\!^";
const BLOCKS = "p,li,td,th,h1,h2,h3,h4,h5,h6,div,pre,blockquote,tr";
function around(text: string, r: Range): Context {
	return { before: text.slice(Math.max(0, r.from - 80), r.from), after: text.slice(r.to, r.to + 80) };
}

function pickOccurrence(flat: string, needle: string, ctx?: Context): number {
	let at = flat.indexOf(needle);
	if (at < 0 || !ctx) return at;
	let best = at;
	let bestScore = -1;
	for (; at >= 0; at = flat.indexOf(needle, at + 1)) {
		const score = contextScore(ctx, flat.slice(Math.max(0, at - 200), at), flat.slice(at + needle.length, at + needle.length + 200));
		if (score > bestScore) {
			bestScore = score;
			best = at;
		}
	}
	return best;
}

const SEL_DROP = "del, .dh-md-del, .d2h-del, .d2h-info, .d2h-code-linenumber, .d2h-code-side-linenumber, .d2h-code-line-prefix";

function fragText(frag: DocumentFragment): string {
	frag.querySelectorAll(SEL_DROP).forEach((n) => n.remove());
	const lines = Array.from(frag.querySelectorAll(".d2h-code-line-ctn")).map((n) => n.textContent ?? "");
	return lines.length ? lines.join("\n") : (frag.textContent ?? "");
}

export const MD_SKIP = "del, .dh-md-del, .dh-md-gap";
export const D2H_SKIP =
	"del, .d2h-del, .d2h-info, .d2h-code-linenumber, .d2h-code-side-linenumber, .d2h-code-line-prefix, .d2h-file-header, .d2h-emptyplaceholder, .d2h-files-diff > .d2h-file-side-diff:first-child";

export type EntryState = "placed" | "outdated" | "offdiff";

export interface Entry {
	c: DocComment;
	state: EntryState;
	el?: HTMLElement | null;
	note?: string;
	action?: { label: string; run: () => void };
}

export interface CommentSource {
	path: string;
	label: string;
	entries(): Entry[];
	top(e: Entry): number | null;
	reveal(c: DocComment): boolean;
}

interface EditorState {
	ranges: Map<string, number>;
}

class QuickNum extends WidgetType {
	constructor(
		readonly n: number,
		readonly id: string,
	) {
		super();
	}

	eq(o: QuickNum): boolean {
		return o.n === this.n && o.id === this.id;
	}

	toDOM(): HTMLElement {
		return createSpan({ cls: "dh-cmt-num", text: String(this.n), attr: { "data-dh-cmt": this.id } });
	}

	ignoreEvent(): boolean {
		return false;
	}
}

export class CommentsUi {
	private version = -1;
	private stamps = new Map<string, number>();
	private floating: HTMLElement | null = null;
	private listeners = new Set<(data: boolean) => void>();
	private activeLeaf: WorkspaceLeaf | null = null;
	private panelRaf = 0;
	private panelFull = false;
	private cmPlugin: ViewPlugin<EditorState> | null = null;
	showResolved = false;
	lastPath: string | null = null;

	constructor(readonly plugin: DocHistoryPlugin) {}

	get app(): App {
		return this.plugin.app;
	}

	get store(): CommentStore {
		return this.plugin.history.comments();
	}

	load(): void {
		const p = this.plugin;
		p.registerView(COMMENTS_VIEW, (leaf) => new CommentsView(leaf, this));
		p.registerEditorExtension(this.editorExtension());
		p.registerMarkdownPostProcessor((el, ctx) => this.decorateReading(el, ctx.sourcePath, ctx.getSectionInfo(el)));
		p.addRibbonIcon("message-square", "Комментарии к документу", () => void this.openPanel());
		p.addCommand({ id: "open-comments", name: "Открыть панель комментариев", callback: () => void this.openPanel() });
		p.addCommand({
			id: "comment-selection",
			name: "Комментировать выделение",
			checkCallback: (checking) => {
				const target = this.selectionTarget(false);
				if (!target) return false;
				if (!checking) void target();
				return true;
			},
		});
		p.addCommand({
			id: "quick-comment",
			name: "Быстрокоммент (пометка с номером)",
			checkCallback: (checking) => {
				const target = this.selectionTarget(true);
				if (!target) return false;
				if (!checking) void target();
				return true;
			},
		});
		p.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, info) => {
				const file = info.file;
				if (!file || !p.tracked(file.path)) return;
				const run = (quick: boolean) =>
					void this.commentEditor(file, editor.getValue(), editor.posToOffset(editor.getCursor("from")), editor.posToOffset(editor.getCursor("to")), quick);
				menu.addItem((item) => item.setTitle("Комментировать").setIcon("message-square-plus").onClick(() => run(false)));
				menu.addItem((item) => item.setTitle("Быстрокоммент").setIcon("hash").onClick(() => run(true)));
			}),
		);
		p.registerEvent(this.app.workspace.on("active-leaf-change", () => this.trackActive()));
		p.registerEvent(this.app.workspace.on("layout-change", () => this.trackActive()));
		p.registerEvent(this.app.workspace.on("resize", () => this.schedulePanel(true)));
		p.registerEvent(this.app.workspace.on("file-open", () => this.trackActive()));
		p.registerDomEvent(document, "scroll", () => this.schedulePanel(), { capture: true, passive: true });
		p.registerDomEvent(document, "mouseup", (e) => window.setTimeout(() => this.onMouseUp(e), 10));
		p.registerDomEvent(document, "mousedown", (e) => {
			if (this.floating && !this.floating.contains(e.target as Node)) this.hideFloating();
		});
		p.registerInterval(window.setInterval(() => this.poll(), 1500));
		this.app.workspace.onLayoutReady(() => this.trackActive());
	}

	unload(): void {
		this.hideFloating();
		if (this.panelRaf) window.cancelAnimationFrame(this.panelRaf);
	}

	onChange(fn: (data: boolean) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	schedulePanel(full = false): void {
		this.panelFull ||= full;
		if (this.panelRaf) return;
		this.panelRaf = window.requestAnimationFrame(() => {
			this.panelRaf = 0;
			const all = this.panelFull;
			this.panelFull = false;
			for (const leaf of this.app.workspace.getLeavesOfType(COMMENTS_VIEW)) {
				const v = leaf.view;
				if (!(v instanceof CommentsView)) continue;
				if (all) v.refresh();
				else v.position();
			}
		});
	}

	private trackActive(): void {
		const leaf = this.app.workspace.getMostRecentLeaf();
		const view = leaf?.view as unknown as { getViewType(): string; file?: TFile | null; filePath?: string | null } | undefined;
		let next: string | null = null;
		if (leaf && view instanceof MarkdownView) next = view.file?.path ?? null;
		else if (leaf && view && view.getViewType() === HISTORY_VIEW) next = view.filePath ?? null;
		if (leaf && next) this.activeLeaf = leaf;
		if (next && next !== this.lastPath) {
			this.lastPath = next;
			for (const fn of this.listeners) fn(false);
		}
		this.schedulePanel(true);
	}

	poll(force = false): void {
		if (!this.plugin.history) return;
		const v = this.store.version();
		if (!force && v === this.version) return;
		this.version = v;
		const changed = new Set<string>();
		const now = new Map<string, number>();
		for (const c of this.store.all(true)) {
			now.set(c.id, c.updated);
			if (this.stamps.get(c.id) !== c.updated) changed.add(c.path);
		}
		const first = this.stamps.size === 0 && !force;
		this.stamps = now;
		this.refreshEditors();
		if (!first) this.rerenderReading(changed);
		for (const fn of this.listeners) fn(true);
		this.schedulePanel(true);
	}

	changed(): void {
		this.poll(true);
	}

	toggleResolved(): void {
		this.showResolved = !this.showResolved;
		const all = new Set(this.store.all().map((c) => c.path));
		this.refreshEditors();
		this.rerenderReading(all);
		for (const fn of this.listeners) fn(true);
		this.schedulePanel(true);
	}

	private refreshEditors(): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!(leaf.view instanceof MarkdownView)) return;
			const cm = (leaf.view.editor as unknown as { cm?: EditorView }).cm;
			cm?.dispatch({ effects: refreshEffect.of(null) });
		});
	}

	private rerenderReading(paths: Set<string>): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			const v = leaf.view;
			if (v instanceof MarkdownView && v.getMode() === "preview" && v.file && paths.has(v.file.path)) v.previewMode.rerender(true);
		});
	}

	forPath(path: string, includeResolved = this.showResolved): DocComment[] {
		return this.store.forPath(path).filter((c) => includeResolved || c.status === "open");
	}

	hover(id: string | null): void {
		document.querySelectorAll(".dh-cmt-hl-active").forEach((e) => e.removeClass("dh-cmt-hl-active"));
		if (id) document.querySelectorAll(`.dh-cmt-hl[data-dh-cmt="${id}"]`).forEach((e) => e.addClass("dh-cmt-hl-active"));
	}

	source(): CommentSource | null {
		const leaf = this.activeLeaf;
		if (!leaf || !leaf.view?.containerEl.isConnected) return null;
		const v = leaf.view;
		if (v instanceof MarkdownView) {
			if (!v.file || !this.plugin.tracked(v.file.path)) return null;
			return v.getMode() === "source" ? this.editorSource(v, v.file.path) : this.previewSource(v, v.file.path);
		}
		const h = v as unknown as { commentSource?: () => CommentSource | null };
		return h.commentSource?.() ?? null;
	}

	private outdated(c: DocComment): Entry {
		return {
			c,
			state: "outdated",
			note: "Фрагмент изменён или удалён — комментарий остался в своей версии",
			action: { label: "Открыть версию", run: () => void this.openVersion(c) },
		};
	}

	private editorSource(md: MarkdownView, path: string): CommentSource {
		const cm = (md.editor as unknown as { cm?: EditorView }).cm;
		const state = cm && this.cmPlugin ? cm.plugin(this.cmPlugin) : null;
		return {
			path,
			label: "Документ",
			entries: () => this.forPath(path).map((c) => (state?.ranges.has(c.id) ? { c, state: "placed" } : this.outdated(c))),
			top: (e) => {
				const from = state?.ranges.get(e.c.id);
				if (!cm || from === undefined || from > cm.state.doc.length || !cm.dom.isShown()) return null;
				const block = cm.lineBlockAt(from);
				const line = cm.state.doc.lineAt(from);
				if (block.from < line.from) {
					const row = tableRow(cm, block.from, block.to, line.number - cm.state.doc.lineAt(block.from).number);
					if (row) return row.getBoundingClientRect().top;
				}
				return block.top + cm.documentTop;
			},
			reveal: () => false,
		};
	}

	private previewSource(md: MarkdownView, path: string): CommentSource {
		const root = md.previewMode.containerEl;
		const find = (id: string) => root.querySelector<HTMLElement>(`.dh-cmt-hl[data-dh-cmt="${id}"]`);
		return {
			path,
			label: "Документ · чтение",
			entries: () => {
				const text = md.data;
				return this.forPath(path).map((c) => (find(c.id) || resolveAnchor(text, c) ? { c, state: "placed" } : this.outdated(c)));
			},
			top: (e) => {
				const hl = find(e.c.id);
				return hl && hl.isShown() ? hl.getBoundingClientRect().top : null;
			},
			reveal: () => false,
		};
	}

	decorateVersion(
		root: HTMLElement,
		path: string,
		mode: "md" | "d2h",
		text: string,
		commits: { hash: string; time: number }[],
		toHash: string,
		showVersion: (c: DocComment) => void,
	): Entry[] {
		clearHighlights(root);
		const v = Math.max(0, commits.findIndex((x) => x.hash === toHash));
		const out: Entry[] = [];
		for (const c of this.forPath(path)) {
			const home = homeIndex(c, commits);
			if (home < v) continue;
			const r = resolveInVersion(text, c, home === v);
			if (!r) {
				if (home === v) out.push({ c, state: "outdated", note: "Фрагмент не найден в тексте этой версии" });
				continue;
			}
			const slice = text.slice(r.from, r.to);
			const el =
				mode === "md"
					? this.highlightDom(root, c, renderedNeedle(slice), false, MD_SKIP, around(text, r))
					: this.highlightDom(root, c, rawNeedle(slice), true, D2H_SKIP, around(text, r));
			if (el) out.push({ c, state: "placed", el });
			else
				out.push({
					c,
					state: "offdiff",
					note: "Строка не попала в показанный фрагмент diff",
					action: { label: "Весь файл", run: () => showVersion(c) },
				});
		}
		return out;
	}

	bindLineComments(root: HTMLElement, path: string): void {
		const sbs = root.querySelector(".d2h-files-diff");
		const rows = sbs ? root.querySelectorAll(".d2h-files-diff > .d2h-file-side-diff:last-child tr") : root.querySelectorAll(".d2h-diff-tbody tr");
		rows.forEach((row) => {
			const num = row.querySelector<HTMLElement>(".d2h-code-linenumber, .d2h-code-side-linenumber");
			if (!num || num.matches(".d2h-del, .d2h-info, .d2h-emptyplaceholder, .d2h-code-side-emptyplaceholder")) return;
			const lineNo = Number((sbs ? num.textContent : num.querySelector(".line-num2")?.textContent)?.trim() || 0);
			const ctn = row.querySelector(".d2h-code-line-ctn");
			const text = ctn?.textContent ?? "";
			if (!lineNo || !text.trim()) return;
			num.addClass("dh-line-c");
			num.setAttr("aria-label", "Комментировать строку");
			num.onclick = (e) => {
				e.stopPropagation();
				this.showFloating(num.getBoundingClientRect(), (quick) => void this.commentLine(path, text, lineNo, quick));
			};
		});
	}

	private async commentLine(path: string, lineText: string, lineNo: number, quick: boolean): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		const text = await this.app.vault.read(file);
		const lines = text.split("\n");
		let best = -1;
		for (let i = 0; i < lines.length; i++) if (lines[i] === lineText && (best < 0 || Math.abs(i - lineNo + 1) < Math.abs(best - lineNo + 1))) best = i;
		let r: Range | null = null;
		if (best >= 0) {
			const from = lines.slice(0, best).reduce((n, l) => n + l.length + 1, 0);
			r = { from, to: from + lineText.length };
		} else r = locateLoose(text, lineText);
		if (!r) {
			new Notice("Строка не найдена в текущем тексте документа");
			return;
		}
		await this.commentEditor(file, text, r.from, r.to, quick);
	}

	private editorExtension() {
		const ui = this;
		const plugin = ViewPlugin.fromClass(
			class implements EditorState {
				decorations: DecorationSet = Decoration.none;
				mapped = new Map<string, Range>();
				ranges = new Map<string, number>();
				timer: number | null = null;

				constructor(readonly view: EditorView) {
					this.build(view);
				}

				path(view: EditorView): string | null {
					return view.state.field(editorInfoField, false)?.file?.path ?? null;
				}

				build(view: EditorView): void {
					const path = this.path(view);
					this.ranges = new Map();
					if (!path || !ui.plugin.history) {
						this.decorations = Decoration.none;
						return;
					}
					const text = view.state.doc.toString();
					const decos = [];
					for (const c of ui.forPath(path)) {
						const r = this.mapped.get(c.id) ?? resolveAnchor(text, c);
						if (!r || r.to <= r.from || r.to > text.length) continue;
						const cls = c.status === "resolved" ? "dh-cmt-hl dh-cmt-hl-resolved" : "dh-cmt-hl";
						decos.push(Decoration.mark({ class: cls, attributes: { "data-dh-cmt": c.id } }).range(r.from, r.to));
						this.ranges.set(c.id, r.from);
						if (c.quick) decos.push(Decoration.widget({ widget: new QuickNum(c.quick, c.id), side: 1 }).range(r.to));
					}
					this.decorations = Decoration.set(decos, true);
					ui.schedulePanel(true);
				}

				update(u: ViewUpdate): void {
					const refresh = u.transactions.some((t) => t.effects.some((e) => e.is(refreshEffect)));
					if (u.docChanged) {
						const path = this.path(u.view);
						if (path) {
							const before = u.startState.doc.toString();
							for (const c of ui.forPath(path)) {
								const r = this.mapped.get(c.id) ?? resolveAnchor(before, c);
								if (!r) continue;
								const from = u.changes.mapPos(r.from, 1);
								const to = u.changes.mapPos(r.to, -1);
								if (to > from) this.mapped.set(c.id, { from, to });
								else this.mapped.delete(c.id);
							}
							this.scheduleSave(u.view, path);
						}
					}
					if (refresh && !this.timer) this.mapped.clear();
					if (u.docChanged || refresh) this.build(u.view);
					else if (u.geometryChanged || u.heightChanged || u.viewportChanged) ui.schedulePanel();
				}

				scheduleSave(view: EditorView, path: string): void {
					if (this.timer) window.clearTimeout(this.timer);
					this.timer = window.setTimeout(() => {
						this.timer = null;
						const text = view.state.doc.toString();
						for (const [id, r] of this.mapped) {
							const c = ui.store.get(id);
							if (!c || c.path !== path) continue;
							const now = resolveAnchor(text, c);
							if (!now || now.from !== r.from || now.to !== r.to) ui.store.update(id, makeAnchor(text, r.from, r.to));
						}
						this.mapped.clear();
						ui.changed();
					}, 1200);
				}

				destroy(): void {
					if (this.timer) window.clearTimeout(this.timer);
				}
			},
			{
				decorations: (v) => v.decorations,
				eventHandlers: {
					click(e) {
						const el = (e.target as HTMLElement).closest?.("[data-dh-cmt]");
						if (el && (e.ctrlKey || e.metaKey || e.altKey)) return false;
						if (el) void ui.focus(el.getAttribute("data-dh-cmt")!);
						return false;
					},
				},
			},
		);
		this.cmPlugin = plugin as unknown as ViewPlugin<EditorState>;
		return plugin;
	}

	private decorateReading(el: HTMLElement, sourcePath: string, info: { text: string; lineStart: number; lineEnd: number } | null): void {
		if (!this.plugin.history || !sourcePath) return;
		this.schedulePanel(true);
		const list = this.forPath(sourcePath);
		if (!list.length) return;
		for (const c of list) {
			if (info) {
				const r = resolveAnchor(info.text, c);
				if (!r) continue;
				const line = lineAt(info.text, r.from);
				const endLine = lineAt(info.text, r.to);
				if (endLine < info.lineStart || line > info.lineEnd) continue;
			}
			if (el.querySelector(`[data-dh-cmt="${c.id}"]`)) continue;
			this.highlightDom(el, c, renderedNeedle(c.quote), false, null, { before: c.prefix, after: c.suffix });
		}
	}

	highlightDom(
		root: HTMLElement,
		c: DocComment,
		needle: string,
		raw: boolean,
		skip: string | null,
		ctx?: Context,
	): HTMLElement | null {
		if (!needle) return null;
		const nodes: Text[] = [];
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
			acceptNode: (n) => (skip && n.parentElement?.closest(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
		});
		for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
		let flat = "";
		const map: { node: Text; off: number }[] = [];
		let lastSpace = true;
		let prevBlock: Element | null = null;
		let prevNode: Text | null = null;
		for (const node of nodes) {
			const block = node.parentElement?.closest(BLOCKS) ?? null;
			if (prevNode && block !== prevBlock && !lastSpace) {
				flat += " ";
				map.push({ node: prevNode, off: prevNode.data.length });
				lastSpace = true;
			}
			prevBlock = block;
			prevNode = node;
			const t = node.data;
			for (let i = 0; i < t.length; i++) {
				const ch = t[i];
				if (!raw && DROP.includes(ch)) continue;
				if (/\s/.test(ch)) {
					if (lastSpace) continue;
					flat += " ";
					lastSpace = true;
				} else {
					flat += ch.toLowerCase();
					lastSpace = false;
				}
				map.push({ node, off: i });
			}
		}
		const at = pickOccurrence(flat, needle, ctx);
		if (at < 0) return null;
		const start = map[at];
		const end = map[at + needle.length - 1];
		const segments: { node: Text; from: number; to: number }[] = [];
		const si = nodes.indexOf(start.node);
		const ei = nodes.indexOf(end.node);
		for (let k = si; k <= ei; k++) {
			const node = nodes[k];
			const from = k === si ? start.off : 0;
			const to = k === ei ? Math.min(end.off + 1, node.data.length) : node.data.length;
			if (to > from && node.data.slice(from, to).trim()) segments.push({ node, from, to });
		}
		let first: HTMLElement | null = null;
		let last: HTMLElement | null = null;
		const cls = c.status === "resolved" ? "dh-cmt-hl dh-cmt-hl-resolved" : "dh-cmt-hl";
		for (const s of segments) {
			let node = s.node;
			if (s.from > 0) node = node.splitText(s.from);
			if (s.to - s.from < node.data.length) node.splitText(s.to - s.from);
			const span = createSpan({ cls, attr: { "data-dh-cmt": c.id } });
			node.parentNode!.insertBefore(span, node);
			span.appendChild(node);
			span.onclick = (e) => {
				e.preventDefault();
				e.stopPropagation();
				void this.focus(c.id);
			};
			first ??= span;
			last = span;
		}
		if (last && c.quick) {
			const num = createSpan({ cls: "dh-cmt-num", text: String(c.quick), attr: { "data-dh-cmt": c.id } });
			last.after(num);
			num.onclick = (e) => {
				e.preventDefault();
				void this.focus(c.id);
			};
		}
		return first;
	}

	private selectedRenderedText(): { text: string; container: HTMLElement; ctx: Context } | null {
		const sel = window.getSelection();
		if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
		const range = sel.getRangeAt(0);
		const anchor = range.commonAncestorContainer instanceof HTMLElement ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
		const container = anchor?.closest<HTMLElement>(".dh-md, .markdown-reading-view, .d2h-wrapper");
		if (!container) return null;
		const startEl = range.startContainer instanceof HTMLElement ? range.startContainer : range.startContainer.parentElement;
		if (container.hasClass("d2h-wrapper") && startEl?.closest(".d2h-files-diff > .d2h-file-side-diff:first-child")) return null;
		const text = fragText(range.cloneContents()).trim();
		if (!text) return null;
		const pre = document.createRange();
		pre.setStart(container, 0);
		pre.setEnd(range.startContainer, range.startOffset);
		const post = document.createRange();
		post.setStart(range.endContainer, range.endOffset);
		post.setEnd(container, container.childNodes.length);
		const ctx = { before: fragText(pre.cloneContents()).slice(-200), after: fragText(post.cloneContents()).slice(0, 200) };
		return { text, container, ctx };
	}

	private selectionTarget(quick: boolean): (() => Promise<void>) | null {
		const md = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (md?.file && md.getMode() === "source") {
			const e = md.editor;
			const file = md.file;
			return () => this.commentEditor(file, e.getValue(), e.posToOffset(e.getCursor("from")), e.posToOffset(e.getCursor("to")), quick);
		}
		const rendered = this.selectedRenderedText();
		const path = rendered ? this.pathForContainer(rendered.container) : null;
		if (rendered && path) return () => this.commentRendered(path, rendered.text, quick, rendered.ctx);
		return null;
	}

	private pathForContainer(el: HTMLElement): string | null {
		let found: string | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (found || !leaf.view.containerEl.contains(el)) return;
			const v = leaf.view as unknown as { file?: TFile | null; filePath?: string | null; isShowingHead?: () => boolean };
			if (leaf.view instanceof MarkdownView) found = v.file?.path ?? null;
			else if (v.isShowingHead) found = v.isShowingHead() ? (v.filePath ?? null) : null;
		});
		return found;
	}

	private onMouseUp(e: MouseEvent): void {
		if (this.floating?.contains(e.target as Node)) return;
		const rendered = this.selectedRenderedText();
		const path = rendered ? this.pathForContainer(rendered.container) : null;
		if (!rendered || !path || !this.plugin.tracked(path)) {
			if (!(e.target as HTMLElement).closest?.(".dh-line-c")) this.hideFloating();
			return;
		}
		const rect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
		this.showFloating(rect, (quick) => void this.commentRendered(path, rendered.text, quick, rendered.ctx));
	}

	private showFloating(rect: DOMRect, pick: (quick: boolean) => void): void {
		this.hideFloating();
		const bar = document.body.createDiv({ cls: "dh-cmt-float" });
		const add = (icon: string, label: string, quick: boolean) => {
			const btn = bar.createDiv({ cls: "dh-cmt-float-btn" });
			setIcon(btn.createSpan(), icon);
			btn.createSpan({ text: label });
			btn.onclick = () => {
				this.hideFloating();
				pick(quick);
			};
		};
		add("message-square-plus", "Комментировать", false);
		add("hash", "Быстрокоммент", true);
		bar.style.top = `${rect.bottom + 6}px`;
		bar.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 320))}px`;
		this.floating = bar;
	}

	private hideFloating(): void {
		this.floating?.remove();
		this.floating = null;
	}

	private async commentRendered(path: string, selected: string, quick = false, ctx?: Context): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		const text = await this.app.vault.read(file);
		const r = locateLoose(text, selected, undefined, ctx);
		if (!r) {
			new Notice("Не удалось найти выделенный фрагмент в текущей версии документа");
			return;
		}
		await this.commentEditor(file, text, r.from, r.to, quick);
	}

	async commentEditor(file: TFile, text: string, from: number, to: number, quick = false): Promise<void> {
		if (from === to) {
			const ls = text.lastIndexOf("\n", from - 1) + 1;
			const le = text.indexOf("\n", from);
			from = ls;
			to = le < 0 ? text.length : le;
		}
		if (!text.slice(from, to).trim()) {
			new Notice("Выдели текст или поставь курсор на непустую строку");
			return;
		}
		const anchor = makeAnchor(text, from, to);
		const author = this.plugin.settings.manualAuthor || "Я";
		const head = async () => {
			await this.plugin.flushManual(file.path).catch(() => undefined);
			return (await this.plugin.history.head(file.path).catch(() => null)) ?? undefined;
		};
		if (quick) {
			const n = this.store.nextQuick(file.path);
			const c = this.store.create(file.path, anchor, `Пометка ${n}`, author, "user", await head(), n);
			new Notice(`Пометка ${n}`);
			this.changed();
			void this.focus(c.id);
			return;
		}
		new CommentModal(this.app, anchor.quote, "Комментарий", "", async (body) => {
			const c = this.store.create(file.path, anchor, body, author, "user", await head());
			this.changed();
			void this.focus(c.id);
		}).open();
	}

	async openPanel(reveal = true): Promise<CommentsView | null> {
		let leaf: WorkspaceLeaf | null = this.app.workspace.getLeavesOfType(COMMENTS_VIEW)[0] ?? null;
		if (!leaf) {
			leaf = this.app.workspace.getRightLeaf(false);
			if (!leaf) return null;
			await leaf.setViewState({ type: COMMENTS_VIEW, active: false });
		}
		if (reveal) await this.app.workspace.revealLeaf(leaf);
		return leaf.view instanceof CommentsView ? leaf.view : null;
	}

	async focus(id: string): Promise<void> {
		const view = await this.openPanel(true);
		if (!view) return;
		window.setTimeout(() => {
			view.refresh();
			view.focusComment(id);
		}, 60);
	}

	async startReply(c: DocComment): Promise<void> {
		const view = await this.openPanel(true);
		view?.startReply(c);
	}

	async openVersion(c: DocComment): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(c.path);
		if (!(file instanceof TFile)) return;
		const v = await this.plugin.openView(file);
		await v?.showComment(c);
	}

	async reveal(c: DocComment): Promise<void> {
		if (this.source()?.reveal(c)) return;
		const file = this.app.vault.getAbstractFileByPath(c.path);
		if (!(file instanceof TFile)) return;
		let target: MarkdownView | null = null;
		const preferred = this.activeLeaf?.view;
		if (preferred instanceof MarkdownView && preferred.file?.path === c.path) target = preferred;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!target && leaf.view instanceof MarkdownView && leaf.view.file?.path === c.path) target = leaf.view;
		});
		if (!target) {
			const leaf = this.app.workspace.getLeaf(false);
			await leaf.openFile(file);
			target = leaf.view instanceof MarkdownView ? leaf.view : null;
		}
		const md = target as MarkdownView | null;
		if (!md) return;
		await this.app.workspace.revealLeaf(md.leaf);
		const text = md.getMode() === "source" ? md.editor.getValue() : await this.app.vault.read(file);
		const r = resolveAnchor(text, c);
		if (!r) {
			new Notice("Фрагмент не найден в текущем тексте");
			return;
		}
		if (md.getMode() === "source") {
			const from = md.editor.offsetToPos(r.from);
			const to = md.editor.offsetToPos(r.to);
			md.editor.setSelection(from, to);
			md.editor.scrollIntoView({ from, to }, true);
		} else {
			md.setEphemeralState({ line: lineAt(text, r.from) });
			window.setTimeout(() => {
				const hl = md.contentEl.querySelector(`[data-dh-cmt="${c.id}"]`);
				if (hl) flash(hl as HTMLElement);
			}, 300);
		}
	}
}

export function clearHighlights(root: HTMLElement): void {
	root.querySelectorAll(".dh-cmt-num").forEach((e) => e.remove());
	const parents = new Set<Node>();
	root.querySelectorAll("span.dh-cmt-hl").forEach((s) => {
		if (s.parentNode) parents.add(s.parentNode);
		s.replaceWith(...Array.from(s.childNodes));
	});
	for (const p of parents) p.normalize();
}

function tableRow(v: EditorView, blockFrom: number, blockTo: number, lineIdx: number): HTMLElement | null {
	for (const child of Array.from(v.contentDOM.children)) {
		const table = child.querySelector("table");
		if (!table) continue;
		let pos = -1;
		try {
			pos = v.posAtDOM(child);
		} catch {
			continue;
		}
		if (pos < blockFrom || pos > blockTo) continue;
		const rows = table.querySelectorAll("tr");
		return (rows[lineIdx === 0 ? 0 : lineIdx - 1] as HTMLElement) ?? null;
	}
	return null;
}

function flash(el: HTMLElement): void {
	el.addClass("dh-flash");
	window.setTimeout(() => el.removeClass("dh-flash"), 1200);
}

export class CommentModal extends Modal {
	constructor(
		app: App,
		private quote: string,
		private heading: string,
		private initial: string,
		private onSubmit: (text: string) => Promise<void> | void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.addClass("dh-cmt-modal");
		this.setTitle(this.heading);
		if (this.quote) contentEl.createDiv({ cls: "dh-cmt-quote", text: clip(this.quote, 400) });
		const ta = contentEl.createEl("textarea", { cls: "dh-cmt-input", attr: { rows: "5", placeholder: "Текст комментария… (Ctrl+Enter — сохранить)" } });
		ta.value = this.initial;
		const row = contentEl.createDiv({ cls: "dh-cmt-actions" });
		const ok = row.createEl("button", { text: "Сохранить", cls: "mod-cta" });
		const cancel = row.createEl("button", { text: "Отмена" });
		const submit = async () => {
			const v = ta.value.trim();
			if (!v) return;
			this.close();
			await this.onSubmit(v);
		};
		ok.onclick = submit;
		cancel.onclick = () => this.close();
		ta.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				void submit();
			}
		});
		window.setTimeout(() => ta.focus(), 10);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

function clip(s: string, n: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function fmt(ms: number): string {
	return new Date(ms).toLocaleString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

export class CommentsView extends ItemView {
	private headEl!: HTMLElement;
	private trackEl!: HTMLElement;
	private upEl!: HTMLElement;
	private downEl!: HTMLElement;
	private footEl!: HTMLElement;
	private track: Track | null = null;
	private src: CommentSource | null = null;
	private entries: Entry[] = [];
	private replying: string | null = null;
	private editing: string | null = null;
	private confirmDelete: string | null = null;
	private footOpen = false;
	private footKey = "";
	private width = 0;
	private submits = new WeakMap<Element, () => void>();

	constructor(
		leaf: WorkspaceLeaf,
		private ui: CommentsUi,
	) {
		super(leaf);
	}

	getViewType(): string {
		return COMMENTS_VIEW;
	}

	getDisplayText(): string {
		return "Комментарии";
	}

	getIcon(): string {
		return "message-square";
	}

	async onOpen(): Promise<void> {
		const root = this.contentEl;
		root.empty();
		root.addClass("dh-cmt-panel");
		this.scope = new Scope(this.app.scope);
		this.scope.register(["Mod"], "Enter", () => {
			const a = document.activeElement;
			const fn = a ? this.submits.get(a) : undefined;
			if (!fn) return true;
			fn();
			return false;
		});
		this.headEl = root.createDiv({ cls: "dh-cmt-head" });
		const wrap = root.createDiv({ cls: "dh-cmt-trackwrap" });
		this.trackEl = wrap.createDiv({ cls: "dh-cmt-track" });
		this.upEl = wrap.createDiv({ cls: "dh-cmt-more dh-cmt-up" });
		this.downEl = wrap.createDiv({ cls: "dh-cmt-more dh-cmt-down" });
		this.footEl = root.createDiv({ cls: "dh-cmt-foot" });
		this.track = new Track(
			this.trackEl,
			(c, el) => this.fill(c, el, null),
			(c) => this.key(c),
			(id) => this.ui.hover(id),
		);
		const ro = new ResizeObserver(() => {
			const w = this.trackEl.clientWidth;
			if (w !== this.width) {
				this.width = w;
				this.track?.remeasure();
			}
			this.position();
		});
		ro.observe(this.trackEl);
		this.register(() => ro.disconnect());
		this.refresh();
	}

	async onClose(): Promise<void> {
		this.track?.destroy();
		this.track = null;
	}

	refresh(): void {
		if (!this.track) return;
		this.src = this.ui.source();
		this.entries = this.src?.entries() ?? [];
		this.renderHead();
		this.track.pin(this.replying ?? this.editing);
		this.track.sync(this.entries.filter((e) => e.state === "placed").map((e) => e.c));
		this.renderFoot();
		this.position();
	}

	position(): void {
		if (!this.track || !this.src || !this.contentEl.isShown()) return;
		const box = this.trackEl.getBoundingClientRect();
		if (!box.height) return;
		const items: TrackItem[] = [];
		let up: Entry | null = null;
		let down: Entry | null = null;
		let nUp = 0;
		let nDown = 0;
		let upTop = -Infinity;
		let downTop = Infinity;
		for (const e of this.entries) {
			if (e.state !== "placed") continue;
			const y = this.src.top(e);
			if (y === null) continue;
			const top = y - box.top;
			items.push({ c: e.c, top });
			if (top < -8) {
				nUp++;
				if (top > upTop) {
					upTop = top;
					up = e;
				}
			} else if (top > box.height - 16) {
				nDown++;
				if (top < downTop) {
					downTop = top;
					down = e;
				}
			}
		}
		this.track.place(items);
		this.more(this.upEl, nUp, "arrow-up", up);
		this.more(this.downEl, nDown, "arrow-down", down);
	}

	private more(el: HTMLElement, n: number, icon: string, e: Entry | null): void {
		el.toggle(n > 0);
		if (!n) return;
		el.empty();
		setIcon(el.createSpan(), icon);
		el.createSpan({ text: ` ещё ${n}` });
		el.onclick = () => e && void this.ui.reveal(e.c);
	}

	private renderHead(): void {
		const h = this.headEl;
		h.empty();
		const src = this.src;
		if (!src) {
			h.createDiv({ cls: "dh-cmt-empty", text: "Открой документ или его историю — комментарии встанут напротив строк" });
			return;
		}
		const title = h.createDiv({ cls: "dh-cmt-title" });
		title.createSpan({ text: src.path.split("/").pop()!.replace(/\.md$/i, "") });
		title.createSpan({ cls: "dh-cmt-where", text: src.label });
		const all = this.ui.store.forPath(src.path);
		const open = all.filter((c) => c.status === "open").length;
		const bar = h.createDiv({ cls: "dh-cmt-bar" });
		bar.createSpan({ cls: "dh-cmt-count", text: `открытых: ${open}${all.length > open ? ` · решённых: ${all.length - open}` : ""}` });
		const toggle = bar.createEl("button", { text: this.ui.showResolved ? "Скрыть решённые" : "Показать решённые", cls: "dh-cmt-small" });
		toggle.onclick = () => this.ui.toggleResolved();
		if (!this.entries.length)
			h.createDiv({
				cls: "dh-cmt-empty",
				text: "Здесь комментариев нет. Выдели текст и нажми «Комментировать» или «Быстрокоммент»; в diff можно кликнуть по номеру строки.",
			});
	}

	private renderFoot(): void {
		const extra = this.entries.filter((e) => e.state !== "placed");
		const key = [this.footOpen, this.replying, this.editing, this.confirmDelete, ...extra.map((e) => `${e.c.id}:${e.c.updated}:${e.state}`)].join("|");
		const active = document.activeElement;
		if (key === this.footKey || (active && active.tagName === "TEXTAREA" && this.footEl.contains(active))) return;
		this.footKey = key;
		const f = this.footEl;
		f.empty();
		f.toggle(extra.length > 0);
		if (!extra.length) return;
		const head = f.createDiv({ cls: "dh-cmt-foot-head" });
		setIcon(head.createSpan({ cls: "dh-mc-chev" + (this.footOpen ? " is-open" : "") }), "chevron-right");
		head.createSpan({ text: `Не привязаны к показанному тексту: ${extra.length}` });
		head.onclick = () => {
			this.footOpen = !this.footOpen;
			this.renderFoot();
			this.position();
		};
		if (!this.footOpen) return;
		const list = f.createDiv({ cls: "dh-cmt-foot-list" });
		for (const e of extra) this.fill(e.c, list.createDiv({ cls: `dh-cmt-card dh-cmt-${e.c.status}`, attr: { "data-id": e.c.id } }), e);
	}

	private key(c: DocComment): string {
		return `${c.updated}|${c.status}|${this.replying === c.id}|${this.editing === c.id}|${this.confirmDelete === c.id}`;
	}

	private fill(c: DocComment, el: HTMLElement, entry: Entry | null): void {
		const head = el.createDiv({ cls: "dh-mc-head" });
		if (c.quick) head.createSpan({ cls: "dh-cmt-num", text: String(c.quick) });
		head.createSpan({ cls: `dh-cmt-author dh-cmt-${c.who}`, text: c.who === "claude" ? `🤖 ${c.author}` : c.author });
		if (c.status === "resolved") head.createSpan({ cls: "dh-mc-status", text: "решён" });
		head.createSpan({ cls: "dh-cmt-time", text: fmt(c.created) });
		if (entry) {
			el.createDiv({ cls: "dh-cmt-quote", text: clip(c.quote || c.base?.quote || "", 200) });
			if (entry.note) el.createDiv({ cls: "dh-cmt-orphan", text: entry.note });
			if (entry.action) {
				const a = entry.action;
				const b = el.createEl("button", { text: a.label, cls: "dh-cmt-small" });
				b.onclick = (e) => {
					e.stopPropagation();
					a.run();
				};
			}
		}
		const body = el.createDiv({ cls: "dh-mc-text", text: c.text });
		if (!entry) body.onclick = () => void this.ui.reveal(c);
		for (const r of c.replies) {
			const rp = el.createDiv({ cls: "dh-mc-reply" });
			const meta = rp.createDiv({ cls: "dh-mc-reply-meta" });
			meta.createSpan({ cls: `dh-cmt-author dh-cmt-${r.who}`, text: r.who === "claude" ? `🤖 ${r.author}` : r.author });
			meta.createSpan({ cls: "dh-cmt-time", text: fmt(r.time) });
			rp.createDiv({ cls: "dh-mc-reply-text", text: r.text });
		}
		const author = this.ui.plugin.settings.manualAuthor || "Я";
		if (this.editing === c.id) {
			this.editor(el, c.text, (v) => {
				this.ui.store.update(c.id, { text: v });
				this.editing = null;
				this.ui.changed();
			});
		} else if (this.replying === c.id) {
			this.editor(el, "", (v, resolve) => {
				this.ui.store.reply(c.id, v, author, "user", resolve ? true : undefined);
				this.replying = null;
				this.ui.changed();
			});
		}
		const act = el.createDiv({ cls: "dh-mc-actions" });
		const btn = (icon: string, label: string, fn: () => void, cls = "") => {
			const b = act.createEl("button", { cls: `clickable-icon ${cls}`, attr: { "aria-label": label } });
			setIcon(b, icon);
			b.onclick = (e) => {
				e.stopPropagation();
				fn();
			};
		};
		btn("reply", "Ответить", () => this.startReply(c));
		if (c.status === "open")
			btn("check", "Решено", () => {
				this.ui.store.reply(c.id, "", "", "user", true);
				this.ui.changed();
			});
		else
			btn("rotate-ccw", "Открыть снова", () => {
				this.ui.store.reply(c.id, "", "", "user", false);
				this.ui.changed();
			});
		if (c.who === "user")
			btn("pencil", "Изменить", () => {
				this.editing = c.id;
				this.replying = null;
				this.refresh();
			});
		if (!entry) btn("crosshair", "Показать в тексте", () => void this.ui.reveal(c));
		if (this.confirmDelete === c.id) {
			const b = act.createEl("button", { text: "Удалить?", cls: "dh-cmt-small dh-cmt-danger" });
			b.onclick = (e) => {
				e.stopPropagation();
				this.confirmDelete = null;
				this.ui.store.remove(c.id);
				this.ui.changed();
			};
		} else
			btn(
				"trash-2",
				"Удалить",
				() => {
					this.confirmDelete = c.id;
					this.refresh();
				},
				"dh-cmt-danger",
			);
	}

	private editor(parent: HTMLElement, initial: string, save: (v: string, resolve: boolean) => void): void {
		const box = parent.createDiv({ cls: "dh-cmt-edit" });
		const ta = box.createEl("textarea", { cls: "dh-cmt-input", attr: { rows: "3", placeholder: "Ctrl+Enter — отправить, Esc — отмена" } });
		ta.value = initial;
		const row = box.createDiv({ cls: "dh-cmt-actions" });
		const go = (resolve: boolean) => {
			const v = ta.value.trim();
			if (!v) return;
			save(v, resolve);
		};
		const cancel = () => {
			this.replying = null;
			this.editing = null;
			this.refresh();
		};
		row.createEl("button", { text: "Отправить", cls: "mod-cta dh-cmt-small" }).onclick = () => go(false);
		if (!initial) row.createEl("button", { text: "И решить", cls: "dh-cmt-small" }).onclick = () => go(true);
		row.createEl("button", { text: "Отмена", cls: "dh-cmt-small" }).onclick = cancel;
		this.submits.set(ta, () => go(false));
		ta.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				go(false);
			} else if (e.key === "Escape") {
				e.preventDefault();
				cancel();
			}
		});
		ta.addEventListener("input", () => {
			this.track?.remeasure();
			this.position();
		});
		window.setTimeout(() => ta.focus(), 10);
	}

	startReply(c: DocComment): void {
		this.replying = c.id;
		this.editing = null;
		this.refresh();
		this.focusComment(c.id);
	}

	focusComment(id: string): void {
		if (this.track?.expand(id)) return;
		const e = this.entries.find((x) => x.c.id === id);
		if (!e || e.state === "placed") return;
		this.footOpen = true;
		this.footKey = "";
		this.renderFoot();
		const el = this.footEl.querySelector<HTMLElement>(`.dh-cmt-card[data-id="${id}"]`);
		if (!el) return;
		el.scrollIntoView({ block: "nearest", behavior: "smooth" });
		flash(el);
	}
}
