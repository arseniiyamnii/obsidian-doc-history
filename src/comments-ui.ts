import { StateEffect } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { App, ItemView, MarkdownView, Modal, Notice, TFile, WorkspaceLeaf, editorInfoField, setIcon } from "obsidian";
import type DocHistoryPlugin from "./main";
import { Margin, MarginActions, MarginItem } from "./margin";
import { CommentStore, DocComment, Range, lineAt, locateLoose, makeAnchor, renderedNeedle, resolveAnchor } from "./comments";

export const COMMENTS_VIEW = "doc-history-comments";
const refreshEffect = StateEffect.define<null>();
const DROP = "*_~=`[]|#>\\!^";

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
	lastPath: string | null = null;
	readonly margins = new Set<Margin>();
	private hostMargins = new WeakMap<HTMLElement, Margin>();
	private readingTimer: number | null = null;
	readonly marginActions: MarginActions = {
		reveal: (c) => void this.reveal(c),
		reply: (c) => void this.startReply(c),
		resolve: (c) => {
			this.store.reply(c.id, "", "", "user", true);
			this.changed();
		},
		hover: (id) => {
			document.querySelectorAll(".dh-cmt-hl-active").forEach((e) => e.removeClass("dh-cmt-hl-active"));
			if (id) document.querySelectorAll(`.dh-cmt-hl[data-dh-cmt="${id}"]`).forEach((e) => e.addClass("dh-cmt-hl-active"));
		},
	};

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
		p.addCommand({ id: "toggle-margin", name: "Комментарии сбоку: показать/скрыть", callback: () => this.toggleMargin() });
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
		p.registerEvent(this.app.workspace.on("layout-change", () => this.scheduleReading()));
		p.registerEvent(this.app.workspace.on("resize", () => this.scheduleReading()));
		p.registerEvent(this.app.workspace.on("file-open", () => this.trackActive()));
		p.registerDomEvent(document, "mouseup", (e) => window.setTimeout(() => this.onMouseUp(e), 10));
		p.registerDomEvent(document, "mousedown", (e) => {
			if (this.floating && !this.floating.contains(e.target as Node)) this.hideFloating();
		});
		p.registerInterval(window.setInterval(() => this.poll(), 1500));
		this.app.workspace.onLayoutReady(() => this.trackActive());
	}

	unload(): void {
		this.hideFloating();
		for (const m of this.margins) m.destroy();
		this.margins.clear();
	}

	marginOn(): boolean {
		return this.plugin.settings.commentsMargin !== false;
	}

	toggleMargin(): void {
		this.plugin.settings.commentsMargin = !this.marginOn();
		void this.plugin.saveSettings();
		for (const m of this.margins) {
			m.setEnabled(this.marginOn());
			m.layout();
		}
		this.changed();
	}

	marginFor(host: HTMLElement, reserveOn: HTMLElement = host): Margin {
		let m = this.hostMargins.get(host);
		if (m && !m.el.isConnected) {
			m.destroy();
			this.margins.delete(m);
			m = undefined;
		}
		if (!m) {
			host.addClass("dh-margin-host");
			m = new Margin(host, this.marginActions, reserveOn);
			m.setEnabled(this.marginOn());
			this.hostMargins.set(host, m);
			this.margins.add(m);
		}
		return m;
	}

	dropMargin(host: HTMLElement): void {
		const m = this.hostMargins.get(host);
		if (!m) return;
		m.destroy();
		this.margins.delete(m);
		this.hostMargins.delete(host);
	}

	domMargin(host: HTMLElement, path: string): void {
		const m = this.marginFor(host);
		const hostTop = host.getBoundingClientRect().top - host.scrollTop;
		const items: MarginItem[] = this.forPath(path, false).map((c) => {
			const hl = host.querySelector<HTMLElement>(`.dh-cmt-hl[data-dh-cmt="${c.id}"]`);
			return { c, top: hl ? hl.getBoundingClientRect().top - hostTop : null };
		});
		m.update(items);
	}

	private scheduleReading(): void {
		if (this.readingTimer) return;
		this.readingTimer = window.setTimeout(() => {
			this.readingTimer = null;
			this.layoutReading();
		}, 120);
	}

	private layoutReading(): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			const v = leaf.view;
			if (!(v instanceof MarkdownView) || !v.file) return;
			const host = v.previewMode.containerEl.querySelector<HTMLElement>(".markdown-preview-view");
			if (!host) return;
			if (v.getMode() !== "preview" || !this.plugin.tracked(v.file.path)) {
				this.dropMargin(host);
				return;
			}
			if (!this.hostMargins.has(host)) host.addEventListener("scroll", () => this.scheduleReading(), { passive: true });
			this.domMargin(host, v.file.path);
		});
	}

	private async startReply(c: DocComment): Promise<void> {
		const view = await this.openPanel(true);
		view?.startReply(c);
	}


	onChange(fn: (data: boolean) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private trackActive(): void {
		const leaf = this.app.workspace.getMostRecentLeaf();
		const view = leaf?.view as unknown as { getViewType(): string; file?: TFile | null; filePath?: string | null };
		let next: string | null = null;
		if (view instanceof MarkdownView) next = view.file?.path ?? null;
		else if (view && view.getViewType() === "doc-history-view") next = view.filePath ?? null;
		if (next && next !== this.lastPath) {
			this.lastPath = next;
			for (const fn of this.listeners) fn(false);
		}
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
		this.scheduleReading();
		for (const fn of this.listeners) fn(true);
	}

	changed(): void {
		this.poll(true);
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

	forPath(path: string, includeResolved: boolean): DocComment[] {
		return this.store.forPath(path).filter((c) => includeResolved || c.status === "open");
	}

	private editorExtension() {
		const ui = this;
		return ViewPlugin.fromClass(
			class {
				decorations: DecorationSet = Decoration.none;
				mapped = new Map<string, Range>();
				timer: number | null = null;
				margin: Margin | null = null;
				ranges: { c: DocComment; from: number }[] = [];

				constructor(readonly view: EditorView) {
					this.build(view);
					this.place(view);
				}

				place(view: EditorView): void {
					const top = view.dom.parentElement?.classList.contains("markdown-source-view");
					if (!top || (!this.ranges.length && !this.margin)) return;
					this.margin ??= ui.marginFor(view.scrollDOM);
					const ranges = this.ranges;
					view.requestMeasure({
						read: (v) => {
							const base = v.documentTop - v.scrollDOM.getBoundingClientRect().top + v.scrollDOM.scrollTop;
							const scrollTop = v.scrollDOM.getBoundingClientRect().top - v.scrollDOM.scrollTop;
							return ranges.map(({ c, from }) => {
								if (from > v.state.doc.length) return { c, top: null };
								const block = v.lineBlockAt(from);
								const line = v.state.doc.lineAt(from);
								if (block.from < line.from) {
									const row = tableRow(v, block.from, block.to, line.number - v.state.doc.lineAt(block.from).number);
									if (row) return { c, top: row.getBoundingClientRect().top - scrollTop };
								}
								return { c, top: block.top + base };
							});
						},
						write: (items) => this.margin?.update(items),
					});
				}

				path(view: EditorView): string | null {
					return view.state.field(editorInfoField, false)?.file?.path ?? null;
				}

				build(view: EditorView): void {
					const path = this.path(view);
					if (!path || !ui.plugin.history) {
						this.decorations = Decoration.none;
						return;
					}
					const text = view.state.doc.toString();
					const decos = [];
					this.ranges = [];
					for (const c of ui.forPath(path, false)) {
						const r = this.mapped.get(c.id) ?? resolveAnchor(text, c);
						if (!r || r.to <= r.from || r.to > text.length) continue;
						decos.push(Decoration.mark({ class: "dh-cmt-hl", attributes: { "data-dh-cmt": c.id } }).range(r.from, r.to));
						this.ranges.push({ c, from: r.from });
						if (c.quick) decos.push(Decoration.widget({ widget: new QuickNum(c.quick, c.id), side: 1 }).range(r.to));
					}
					this.decorations = Decoration.set(decos, true);
				}

				update(u: ViewUpdate): void {
					const refresh = u.transactions.some((t) => t.effects.some((e) => e.is(refreshEffect)));
					if (u.docChanged) {
						const path = this.path(u.view);
						if (path) {
							const before = u.startState.doc.toString();
							for (const c of ui.forPath(path, false)) {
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
					if (u.docChanged || refresh || u.geometryChanged || u.heightChanged) this.place(u.view);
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
					if (this.margin) ui.dropMargin(this.view.scrollDOM);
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
	}

	private decorateReading(el: HTMLElement, sourcePath: string, info: { text: string; lineStart: number; lineEnd: number } | null): void {
		if (!this.plugin.history || !sourcePath) return;
		this.scheduleReading();
		const list = this.forPath(sourcePath, false);
		if (!list.length) return;
		for (const c of list) {
			if (info) {
				const r = resolveAnchor(info.text, c);
				if (!r) continue;
				const line = lineAt(info.text, r.from);
				const endLine = lineAt(info.text, r.to);
				if (endLine < info.lineStart || line > info.lineEnd) continue;
			}
			this.highlightDom(el, c);
		}
	}

	decorateRendered(root: HTMLElement, path: string, scroller?: HTMLElement): void {
		for (const c of this.forPath(path, false)) this.highlightDom(root, c, "del");
		if (scroller) window.requestAnimationFrame(() => this.domMargin(scroller, path));
	}

	private highlightDom(root: HTMLElement, c: DocComment, skipTag?: string): void {
		const needle = renderedNeedle(c.quote);
		if (!needle || root.querySelector(`[data-dh-cmt="${c.id}"]`)) return;
		const nodes: Text[] = [];
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
			acceptNode: (n) =>
				skipTag && (n.parentElement?.closest(skipTag) || n.parentElement?.closest(".dh-md-del")) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
		});
		for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
		let flat = "";
		const map: { node: Text; off: number }[] = [];
		let lastSpace = true;
		for (const node of nodes) {
			const t = node.data;
			for (let i = 0; i < t.length; i++) {
				const ch = t[i];
				if (DROP.includes(ch)) continue;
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
			if (!lastSpace && node.parentElement && /^(P|LI|TD|TH|H\d|DIV)$/.test(node.parentElement.tagName)) {
				flat += " ";
				map.push({ node, off: t.length });
				lastSpace = true;
			}
		}
		const at = flat.indexOf(needle);
		if (at < 0) return;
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
		let last: HTMLElement | null = null;
		for (const s of segments) {
			let node = s.node;
			if (s.from > 0) node = node.splitText(s.from);
			if (s.to - s.from < node.data.length) node.splitText(s.to - s.from);
			const span = createSpan({ cls: "dh-cmt-hl", attr: { "data-dh-cmt": c.id } });
			node.parentNode!.insertBefore(span, node);
			span.appendChild(node);
			span.onclick = (e) => {
				e.preventDefault();
				void this.focus(c.id);
			};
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
	}

	private selectedRenderedText(): { text: string; container: HTMLElement } | null {
		const sel = window.getSelection();
		if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
		const range = sel.getRangeAt(0);
		const anchor = range.commonAncestorContainer instanceof HTMLElement ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
		const container = anchor?.closest<HTMLElement>(".dh-md, .markdown-reading-view");
		if (!container) return null;
		const frag = range.cloneContents();
		frag.querySelectorAll("del, .dh-md-del").forEach((n) => n.remove());
		const text = (frag.textContent ?? "").trim();
		return text ? { text, container } : null;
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
		if (rendered && path) return () => this.commentRendered(path, rendered.text, quick);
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
			this.hideFloating();
			return;
		}
		const rect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
		this.hideFloating();
		const bar = document.body.createDiv({ cls: "dh-cmt-float" });
		const add = (icon: string, label: string, quick: boolean) => {
			const btn = bar.createDiv({ cls: "dh-cmt-float-btn" });
			setIcon(btn.createSpan(), icon);
			btn.createSpan({ text: label });
			btn.onclick = () => {
				this.hideFloating();
				void this.commentRendered(path, rendered.text, quick);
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

	private async commentRendered(path: string, selected: string, quick = false): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		const text = await this.app.vault.read(file);
		const r = locateLoose(text, selected);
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
		if (quick) {
			const head = await this.plugin.history.head(file.path).catch(() => null);
			const n = this.store.nextQuick(file.path);
			const c = this.store.create(file.path, anchor, `Пометка ${n}`, author, "user", head ?? undefined, n);
			new Notice(`Пометка ${n}`);
			this.changed();
			await this.openPanel(false);
			void this.focus(c.id, false);
			return;
		}
		new CommentModal(this.app, anchor.quote, "Комментарий", "", async (body) => {
			const head = await this.plugin.history.head(file.path).catch(() => null);
			const c = this.store.create(file.path, anchor, body, author, "user", head ?? undefined);
			this.changed();
			await this.openPanel(false);
			void this.focus(c.id, false);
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

	async focus(id: string, revealPanel = true): Promise<void> {
		const c = this.store.get(id);
		if (!c) return;
		if (revealPanel) for (const m of this.margins) if (m.expand(id)) return;
		const view = await this.openPanel(revealPanel);
		if (view) {
			if (revealPanel) await this.app.workspace.revealLeaf(view.leaf);
			view.focusComment(c);
		}
	}

	async reveal(c: DocComment): Promise<void> {
		let done = false;
		this.app.workspace.iterateAllLeaves((leaf) => {
			const v = leaf.view as unknown as { filePath?: string | null; isShowingHead?: () => boolean; contentEl: HTMLElement };
			if (done || !v.isShowingHead || v.filePath !== c.path || !leaf.view.containerEl.isShown()) return;
			const hl = v.contentEl.querySelector(`[data-dh-cmt="${c.id}"]`);
			if (hl) {
				hl.scrollIntoView({ block: "center", behavior: "smooth" });
				flash(hl as HTMLElement);
				done = true;
			}
		});
		if (done) return;
		const file = this.app.vault.getAbstractFileByPath(c.path);
		if (!(file instanceof TFile)) return;
		let target: MarkdownView | null = null;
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
	private showResolved = false;
	private path: string | null = null;
	private off: (() => void) | null = null;
	private replying: string | null = null;
	private editing: string | null = null;
	private confirmDelete: string | null = null;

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
		this.off = this.ui.onChange(() => void this.render());
		await this.render();
	}

	async onClose(): Promise<void> {
		this.off?.();
	}

	private busy(): boolean {
		const a = document.activeElement;
		return !!a && this.contentEl.contains(a) && a.tagName === "TEXTAREA";
	}

	async render(force = false): Promise<void> {
		if (!force && this.busy() && this.path === this.ui.lastPath) return;
		this.path = this.ui.lastPath;
		const root = this.contentEl;
		root.empty();
		root.addClass("dh-cmt-panel");
		const head = root.createDiv({ cls: "dh-cmt-head" });
		if (!this.path) {
			head.createDiv({ cls: "dh-cmt-empty", text: "Открой документ, чтобы увидеть комментарии" });
			return;
		}
		const all = this.ui.forPath(this.path, true);
		const open = all.filter((c) => c.status === "open");
		head.createDiv({ cls: "dh-cmt-title", text: this.path.split("/").pop()!.replace(/\.md$/i, "") });
		const bar = head.createDiv({ cls: "dh-cmt-bar" });
		bar.createSpan({ cls: "dh-cmt-count", text: `открытых: ${open.length}${all.length > open.length ? ` · решённых: ${all.length - open.length}` : ""}` });
		const toggle = bar.createEl("button", { text: this.showResolved ? "Скрыть решённые" : "Показать решённые", cls: "dh-cmt-small" });
		toggle.onclick = () => {
			this.showResolved = !this.showResolved;
			void this.render(true);
		};
		const list = this.showResolved ? all : open;
		const file = this.app.vault.getAbstractFileByPath(this.path);
		const text = file instanceof TFile ? await this.app.vault.cachedRead(file) : "";
		const placed = list
			.map((c) => ({ c, r: resolveAnchor(text, c) }))
			.sort((a, b) => (a.r?.from ?? Infinity) - (b.r?.from ?? Infinity) || a.c.created - b.c.created);
		if (!placed.length) {
			root.createDiv({
				cls: "dh-cmt-empty",
				text: "Комментариев нет. Выдели текст и нажми «Комментировать» или «Быстрокоммент» (меню по правому клику в редакторе, кнопка у выделения в режиме чтения и в Markdown-diff, или команда).",
			});
			return;
		}
		const ul = root.createDiv({ cls: "dh-cmt-list" });
		for (const { c, r } of placed) this.card(ul, c, r ? lineAt(text, r.from) + 1 : null);
	}

	private card(parent: HTMLElement, c: DocComment, line: number | null): void {
		const card = parent.createDiv({ cls: `dh-cmt-card dh-cmt-${c.status}`, attr: { "data-id": c.id } });
		if (c.quick) card.createSpan({ cls: "dh-cmt-badge", text: `Пометка ${c.quick}` });
		const q = card.createDiv({ cls: "dh-cmt-quote", text: clip(c.quote, 200) });
		q.setAttr("aria-label", "Перейти к фрагменту");
		q.onclick = () => void this.ui.reveal(c);
		if (line === null) card.createDiv({ cls: "dh-cmt-orphan", text: "⚠ фрагмент изменён или удалён" });
		this.entry(card, c.author, c.who, c.created, c.text, line);
		for (const rp of c.replies) this.entry(card.createDiv({ cls: "dh-cmt-reply" }), rp.author, rp.who, rp.time, rp.text, null);

		if (this.editing === c.id) {
			this.editor(card, c.text, async (v) => {
				this.ui.store.update(c.id, { text: v });
				this.editing = null;
				this.ui.changed();
			});
		} else if (this.replying === c.id) {
			this.editor(card, "", async (v, resolve) => {
				this.ui.store.reply(c.id, v, this.ui.plugin.settings.manualAuthor || "Я", "user", resolve ? true : undefined);
				this.replying = null;
				this.ui.changed();
			});
		}
		const actions = card.createDiv({ cls: "dh-cmt-actions" });
		const btn = (label: string, fn: () => void, cls = "") => {
			const b = actions.createEl("button", { text: label, cls: `dh-cmt-small ${cls}` });
			b.onclick = (e) => {
				e.stopPropagation();
				fn();
			};
		};
		btn("Ответить", () => {
			this.replying = c.id;
			this.editing = null;
			void this.render(true);
		});
		if (c.status === "open")
			btn("Решено", () => {
				this.ui.store.reply(c.id, "", "", "user", true);
				this.ui.changed();
			});
		else
			btn("Открыть снова", () => {
				this.ui.store.reply(c.id, "", "", "user", false);
				this.ui.changed();
			});
		if (c.who === "user")
			btn("Изменить", () => {
				this.editing = c.id;
				this.replying = null;
				void this.render(true);
			});
		btn(this.confirmDelete === c.id ? "Точно удалить?" : "Удалить", () => {
			if (this.confirmDelete !== c.id) {
				this.confirmDelete = c.id;
				void this.render(true);
				return;
			}
			this.confirmDelete = null;
			this.ui.store.remove(c.id);
			this.ui.changed();
		}, "dh-cmt-danger");
	}

	private entry(parent: HTMLElement, author: string, who: string, time: number, text: string, line: number | null): void {
		const meta = parent.createDiv({ cls: "dh-cmt-meta" });
		meta.createSpan({ cls: `dh-cmt-author dh-cmt-${who}`, text: who === "claude" ? `🤖 ${author}` : author });
		meta.createSpan({ cls: "dh-cmt-time", text: fmt(time) + (line ? ` · строка ${line}` : "") });
		parent.createDiv({ cls: "dh-cmt-text", text });
	}

	private editor(parent: HTMLElement, initial: string, save: (v: string, resolve: boolean) => Promise<void>): void {
		const box = parent.createDiv({ cls: "dh-cmt-edit" });
		const ta = box.createEl("textarea", { cls: "dh-cmt-input", attr: { rows: "3", placeholder: "Ctrl+Enter — отправить" } });
		ta.value = initial;
		const row = box.createDiv({ cls: "dh-cmt-actions" });
		const go = (resolve: boolean) => {
			const v = ta.value.trim();
			if (!v) return;
			void save(v, resolve);
		};
		row.createEl("button", { text: "Отправить", cls: "mod-cta dh-cmt-small" }).onclick = () => go(false);
		if (!initial) row.createEl("button", { text: "Ответить и решить", cls: "dh-cmt-small" }).onclick = () => go(true);
		row.createEl("button", { text: "Отмена", cls: "dh-cmt-small" }).onclick = () => {
			this.replying = null;
			this.editing = null;
			void this.render(true);
		};
		ta.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				go(false);
			}
		});
		window.setTimeout(() => ta.focus(), 10);
	}

	startReply(c: DocComment): void {
		this.replying = c.id;
		this.editing = null;
		this.focusComment(c);
	}

	focusComment(c: DocComment): void {
		if (c.path !== this.path) this.ui.lastPath = c.path;
		if (c.status === "resolved") this.showResolved = true;
		void this.render(true).then(() => {
			const el = this.contentEl.querySelector<HTMLElement>(`.dh-cmt-card[data-id="${c.id}"]`);
			if (!el) return;
			el.scrollIntoView({ block: "nearest", behavior: "smooth" });
			flash(el);
		});
	}
}
