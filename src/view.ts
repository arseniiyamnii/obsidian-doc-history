import { Component, ItemView, MarkdownView, Notice, TFile, ViewStateResult, WorkspaceLeaf, setIcon } from "obsidian";
import { createTwoFilesPatch, diffLines } from "diff";
import { html as diffHtml } from "diff2html";
import { ColorSchemeType } from "diff2html/lib/types";
import type DocHistoryPlugin from "./main";
import type { LineAlgorithm } from "./main";
import { setInlineMode } from "./inline-diff";
import { renderMarkdownDiff } from "./md-diff";
import type { InlineMode } from "./inline-diff";
import { errText } from "./core";
import type { CommitInfo } from "./core";
import { homeIndex } from "./comments";
import type { DocComment } from "./comments";
import type { CommentSource, Entry } from "./comments-ui";

export const VIEW_TYPE = "doc-history-view";

const EMPTY = "__empty__";

const INLINE_MODES: [InlineMode, string][] = [
	["smart", "Подсветка: умная"],
	["words", "Подсветка: по словам"],
	["chars", "Подсветка: по буквам"],
	["none", "Подсветка: только строки"],
];

const LINE_ALGORITHMS: [LineAlgorithm, string][] = [
	["histogram", "Алгоритм: histogram"],
	["patience", "Алгоритм: patience"],
	["myers", "Алгоритм: myers"],
	["minimal", "Алгоритм: minimal"],
];

interface Stats {
	add: number;
	del: number;
}

export class DocHistoryView extends ItemView {
	filePath: string | null = null;
	follow = false;
	commits: CommitInfo[] = [];
	toHash: string | null = null;
	fromHash: string | null = null;
	fullFile = false;
	private format: "side-by-side" | "line-by-line";
	private lastHead: string | null = null;
	private contents = new Map<string, string>();
	private stats = new Map<string, Stats>();
	private renderSeq = 0;
	private mdComponent: Component | null = null;
	private cmtRoot: HTMLElement | null = null;
	private cmtMode: "md" | "d2h" = "md";
	private cmtText = "";
	private cmtEntries: Entry[] = [];

	private headerEl!: HTMLElement;
	private listEl!: HTMLElement;
	private barEl!: HTMLElement;
	private metaEl!: HTMLElement;
	private diffEl!: HTMLElement;

	constructor(
		leaf: WorkspaceLeaf,
		private plugin: DocHistoryPlugin,
	) {
		super(leaf);
		this.format = plugin.settings.outputFormat;
	}

	isShowingHead(): boolean {
		return !!this.toHash && this.toHash === this.lastHead;
	}

	getViewType(): string {
		return VIEW_TYPE;
	}

	commentSource(): CommentSource | null {
		if (!this.filePath || !this.toHash) return null;
		const n = this.versionNo(this.toHash);
		return {
			path: this.filePath,
			label: `v${n} · ${this.isShowingHead() ? "последняя версия" : "старая версия"}`,
			entries: () => this.cmtEntries,
			top: (e) => (e.el && e.el.isConnected && e.el.isShown() ? e.el.getBoundingClientRect().top : null),
			reveal: (c) => {
				const e = this.cmtEntries.find((x) => x.c.id === c.id);
				if (!e?.el?.isConnected) return false;
				e.el.scrollIntoView({ block: "center", behavior: "smooth" });
				e.el.addClass("dh-flash");
				window.setTimeout(() => e.el?.removeClass("dh-flash"), 1200);
				return true;
			},
		};
	}

	private decorateComments(): void {
		const ui = this.plugin.commentsUi;
		if (!ui || !this.cmtRoot || !this.filePath || !this.toHash || !this.cmtRoot.isConnected) this.cmtEntries = [];
		else
			this.cmtEntries = ui.decorateVersion(this.cmtRoot, this.filePath, this.cmtMode, this.cmtText, this.commits, this.toHash, (c) =>
				void this.showFull(c),
			);
		ui?.schedulePanel(true);
	}

	async showComment(c: DocComment): Promise<void> {
		if (this.filePath !== c.path) await this.setFile(c.path);
		const target = this.commits[homeIndex(c, this.commits)];
		if (!target) return;
		this.toHash = target.hash;
		this.fromHash = target.parent;
		this.renderList();
		this.renderBar();
		await this.renderDiff();
		void this.plugin.commentsUi?.focus(c.id);
	}

	private async showFull(c: DocComment): Promise<void> {
		this.fullFile = true;
		this.renderHeader();
		await this.renderDiff();
		void this.plugin.commentsUi?.focus(c.id);
	}

	getIcon(): string {
		return "history";
	}

	getDisplayText(): string {
		return this.filePath ? `История: ${basename(this.filePath)}` : "История документа";
	}

	getState(): Record<string, unknown> {
		return { file: this.filePath, follow: this.follow };
	}

	async setState(state: { file?: string | null; follow?: boolean }, result: ViewStateResult): Promise<void> {
		if (typeof state?.follow === "boolean") this.follow = state.follow;
		if (state?.file !== undefined) await this.setFile(state.file ?? null);
		await super.setState(state, result);
	}

	async onOpen(): Promise<void> {
		const root = this.contentEl;
		root.empty();
		root.addClass("dh-root");
		this.headerEl = root.createDiv({ cls: "dh-header" });
		const body = root.createDiv({ cls: "dh-body" });
		this.listEl = body.createDiv({ cls: "dh-list" });
		const main = body.createDiv({ cls: "dh-main" });
		this.barEl = main.createDiv({ cls: "dh-bar" });
		this.metaEl = main.createDiv({ cls: "dh-meta" });
		this.diffEl = main.createDiv({ cls: "dh-diff" });

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				if (!this.follow || !leaf || !(leaf.view instanceof MarkdownView)) return;
				const f = leaf.view.file;
				if (f && f.path !== this.filePath && this.plugin.tracked(f.path)) void this.setFile(f.path);
			}),
		);
		this.registerEvent(this.app.vault.on("rename", (f, old) => old === this.filePath && void this.setFile(f.path)));
		this.register(this.plugin.onHistoryChange((p) => p === this.filePath && void this.reload(false)));
		this.registerInterval(window.setInterval(() => void this.poll(), 2000));
		const offComments = this.plugin.commentsUi?.onChange((data) => {
			const sel = document.getSelection();
			if (data && !(sel && !sel.isCollapsed && this.diffEl.contains(sel.anchorNode))) this.decorateComments();
		});
		if (offComments) this.register(offComments);
		this.registerDomEvent(this.containerEl, "keydown", (e) => {
			if ((e.target as HTMLElement).tagName === "SELECT") return;
			if (e.key === "ArrowLeft") this.step(1);
			else if (e.key === "ArrowRight") this.step(-1);
			else return;
			e.preventDefault();
		});
		this.containerEl.tabIndex = 0;
		const ro = new ResizeObserver(() => root.toggleClass("dh-narrow", root.clientWidth < 820));
		ro.observe(root);
		this.register(() => ro.disconnect());
		this.renderHeader();
		if (!this.filePath) {
			const f = this.app.workspace.getActiveFile();
			if (f) await this.setFile(f.path);
			else this.renderAll();
		}
	}

	async setFile(path: string | null): Promise<void> {
		if (path === this.filePath && this.commits.length) return;
		this.filePath = path;
		this.toHash = null;
		this.fromHash = null;
		this.commits = [];
		(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
		await this.reload(true);
	}

	private async poll(): Promise<void> {
		if (!this.filePath || !this.plugin.history) return;
		const head = await this.plugin.history.head(this.filePath);
		if (head !== this.lastHead) await this.reload(false);
	}

	async reload(resetSelection: boolean): Promise<void> {
		if (!this.filePath || !this.plugin.history) {
			this.renderAll();
			return;
		}
		const prevHead = this.lastHead;
		const followHead = resetSelection || !this.toHash || this.toHash === prevHead;
		try {
			this.commits = await this.plugin.history.log(this.filePath);
		} catch (e) {
			this.commits = [];
			new Notice(`Doc History: ${errText(e)}`);
		}
		this.lastHead = this.commits[0]?.hash ?? null;
		if (followHead || !this.commits.some((c) => c.hash === this.toHash)) {
			this.toHash = this.lastHead;
			this.fromHash = this.commits[0]?.parent ?? null;
		}
		this.renderAll();
	}

	private renderAll(): void {
		this.renderHeader();
		this.renderList();
		this.renderBar();
		void this.renderDiff();
	}

	private renderHeader(): void {
		if (!this.headerEl) return;
		const h = this.headerEl;
		h.empty();
		const title = h.createDiv({ cls: "dh-title" });
		setIcon(title.createSpan({ cls: "dh-title-icon" }), "history");
		title.createSpan({ text: this.filePath ? basename(this.filePath) : "Нет документа" });
		if (this.commits.length) title.createSpan({ cls: "dh-count", text: plural(this.commits.length, ["версия", "версии", "версий"]) });

		const ctrl = h.createDiv({ cls: "dh-controls" });
		const settings = this.plugin.settings;
		const md = ctrl.createEl("button", { text: "Markdown", cls: settings.renderMarkdown ? "is-active" : "" });
		md.setAttr("aria-label", "Показывать diff отрендеренным markdown");
		md.onclick = async () => {
			settings.renderMarkdown = !settings.renderMarkdown;
			await this.plugin.saveSettings();
			this.renderHeader();
			void this.renderDiff();
		};
		const seg = ctrl.createDiv({ cls: "dh-seg" });
		if (settings.renderMarkdown) seg.hide();
		for (const [fmt, label] of [
			["side-by-side", "Side-by-side"],
			["line-by-line", "Inline"],
		] as const) {
			const b = seg.createEl("button", { text: label, cls: this.format === fmt ? "is-active" : "" });
			b.onclick = () => {
				this.format = fmt;
				this.renderHeader();
				void this.renderDiff();
			};
		}
		const inlineSel = ctrl.createEl("select", { cls: "dropdown dh-select" });
		inlineSel.setAttr("aria-label", "Подсветка изменений внутри строки");
		for (const [v, label] of INLINE_MODES) inlineSel.createEl("option", { value: v, text: label });
		inlineSel.value = settings.inlineMode;
		inlineSel.onchange = async () => {
			settings.inlineMode = inlineSel.value as InlineMode;
			await this.plugin.saveSettings();
			void this.renderDiff();
		};
		const algoSel = ctrl.createEl("select", { cls: "dropdown dh-select" });
		algoSel.setAttr("aria-label", "Алгоритм сравнения строк (git diff --diff-algorithm)");
		for (const [v, label] of LINE_ALGORITHMS) algoSel.createEl("option", { value: v, text: label });
		algoSel.value = settings.lineAlgorithm;
		if (settings.renderMarkdown) algoSel.hide();
		algoSel.onchange = async () => {
			settings.lineAlgorithm = algoSel.value as LineAlgorithm;
			await this.plugin.saveSettings();
			void this.renderDiff();
		};
		const full = ctrl.createEl("button", { text: "Весь файл", cls: this.fullFile ? "is-active" : "" });
		full.onclick = () => {
			this.fullFile = !this.fullFile;
			this.renderHeader();
			void this.renderDiff();
		};
		const pin = ctrl.createEl("button", { cls: "clickable-icon" + (this.follow ? "" : " is-active") });
		setIcon(pin, this.follow ? "link" : "pin");
		pin.setAttr("aria-label", this.follow ? "Следует за активным документом" : "Закреплено на документе");
		pin.onclick = () => {
			this.follow = !this.follow;
			this.renderHeader();
		};
		if (this.plugin.settings.remoteUrl) {
			const sync = ctrl.createEl("button", { cls: "clickable-icon" });
			setIcon(sync, "refresh-cw");
			sync.setAttr("aria-label", "Синхронизировать с remote");
			sync.onclick = async () => {
				sync.addClass("dh-spin");
				await this.plugin.syncNow(true);
				sync.removeClass("dh-spin");
				await this.reload(false);
			};
		}
	}

	private versionNo(hash: string | null): number {
		if (!hash) return 0;
		const i = this.commits.findIndex((c) => c.hash === hash);
		return i < 0 ? 0 : this.commits.length - i;
	}

	private renderList(): void {
		const el = this.listEl;
		if (!el) return;
		el.empty();
		if (!this.filePath) {
			el.createDiv({ cls: "dh-empty", text: "Открой документ, чтобы увидеть историю" });
			return;
		}
		if (!this.commits.length) {
			el.createDiv({ cls: "dh-empty", text: "Истории пока нет" });
			return;
		}
		el.createDiv({ cls: "dh-hint", text: "Клик — показать версию. Ctrl+клик — выбрать базу для сравнения." });
		for (const c of this.commits) {
			const item = el.createDiv({ cls: `dh-item dh-kind-${c.kind}` });
			if (c.hash === this.toHash) item.addClass("is-to");
			if (c.hash === this.fromHash) item.addClass("is-from");
			const top = item.createDiv({ cls: "dh-item-top" });
			top.createSpan({ cls: "dh-badge", text: kindLabel(c.kind) });
			top.createSpan({ cls: "dh-ver", text: `v${this.versionNo(c.hash)}` });
			if (c.hash === this.fromHash) top.createSpan({ cls: "dh-tag dh-tag-from", text: "база" });
			if (c.hash === this.toHash) top.createSpan({ cls: "dh-tag dh-tag-to", text: "показана" });
			top.createSpan({ cls: "dh-time", text: fmtTime(c.time) });
			item.createDiv({ cls: "dh-subject", text: c.subject });
			const st = item.createDiv({ cls: "dh-stats" });
			void this.fillStats(c, st);
			item.onclick = (e) => {
				if (e.ctrlKey || e.metaKey) this.pickBase(c.hash);
				else this.select(c.hash, c.parent);
			};
		}
	}

	private async fillStats(c: CommitInfo, el: HTMLElement): Promise<void> {
		let s = this.stats.get(c.hash);
		if (!s) {
			const [a, b] = await Promise.all([this.content(c.parent), this.content(c.hash)]);
			s = countLines(a, b);
			this.stats.set(c.hash, s);
		}
		el.empty();
		el.createSpan({ cls: "dh-add", text: `+${s.add}` });
		el.createSpan({ cls: "dh-del", text: `−${s.del}` });
	}

	private select(to: string, from: string | null): void {
		this.toHash = to;
		this.fromHash = from;
		this.renderList();
		this.renderBar();
		void this.renderDiff();
	}

	private pickBase(hash: string): void {
		if (hash === this.toHash) return;
		if (this.versionNo(hash) > this.versionNo(this.toHash)) this.select(hash, this.toHash);
		else this.select(this.toHash!, hash);
	}

	private step(dir: 1 | -1): void {
		const i = this.commits.findIndex((c) => c.hash === this.toHash);
		const next = this.commits[i + dir];
		if (i < 0 || !next) return;
		this.select(next.hash, next.parent);
	}

	private renderBar(): void {
		const el = this.barEl;
		if (!el) return;
		el.empty();
		if (!this.commits.length) return;

		const nav = el.createDiv({ cls: "dh-nav" });
		const older = nav.createEl("button", { cls: "clickable-icon" });
		setIcon(older, "chevron-left");
		older.setAttr("aria-label", "Предыдущая версия (←)");
		older.onclick = () => this.step(1);
		const newer = nav.createEl("button", { cls: "clickable-icon" });
		setIcon(newer, "chevron-right");
		newer.setAttr("aria-label", "Следующая версия (→)");
		newer.onclick = () => this.step(-1);
		const idx = this.commits.findIndex((c) => c.hash === this.toHash);
		older.disabled = idx >= this.commits.length - 1;
		newer.disabled = idx <= 0;

		const cmp = el.createDiv({ cls: "dh-compare" });
		cmp.createSpan({ text: "Сравнить" });
		const fromSel = cmp.createEl("select", { cls: "dropdown" });
		fromSel.createEl("option", { value: EMPTY, text: "пустой документ" });
		for (const c of this.commits) fromSel.createEl("option", { value: c.hash, text: this.optionText(c) });
		fromSel.value = this.fromHash ?? EMPTY;
		cmp.createSpan({ text: "→" });
		const toSel = cmp.createEl("select", { cls: "dropdown" });
		for (const c of this.commits) toSel.createEl("option", { value: c.hash, text: this.optionText(c) });
		toSel.value = this.toHash ?? "";
		fromSel.onchange = () => this.select(this.toHash!, fromSel.value === EMPTY ? null : fromSel.value);
		toSel.onchange = () => this.select(toSel.value, this.fromHash);

		const restore = el.createEl("button", { text: "Восстановить показанную версию", cls: "dh-restore" });
		restore.disabled = this.toHash === this.lastHead;
		restore.onclick = () => void this.restore();
	}

	private optionText(c: CommitInfo): string {
		const s = c.subject.length > 50 ? c.subject.slice(0, 49) + "…" : c.subject;
		return `v${this.versionNo(c.hash)} · ${kindLabel(c.kind)} · ${s}`;
	}

	private async content(hash: string | null): Promise<string> {
		if (!hash) return "";
		const cached = this.contents.get(hash);
		if (cached !== undefined) return cached;
		const text = await this.plugin.history.contentAt(hash);
		this.contents.set(hash, text);
		return text;
	}

	private async renderDiff(): Promise<void> {
		if (!this.diffEl) return;
		const seq = ++this.renderSeq;
		this.metaEl.empty();
		this.cmtRoot = null;
		if (!this.toHash) {
			this.diffEl.empty();
			this.decorateComments();
			return;
		}
		const to = this.commits.find((c) => c.hash === this.toHash);
		const from = this.commits.find((c) => c.hash === this.fromHash);
		const [a, b] = await Promise.all([this.content(this.fromHash), this.content(this.toHash)]);
		const { inlineMode, lineAlgorithm } = this.plugin.settings;
		const context = this.fullFile ? 1e6 : 3;
		let hunks: string | null = null;
		if (this.fromHash && lineAlgorithm !== "myers" && a !== b && !this.plugin.settings.renderMarkdown) {
			try {
				hunks = await this.plugin.history.diffCommits(this.fromHash, this.toHash, lineAlgorithm, context);
			} catch (e) {
				console.warn("doc-history: git diff failed", errText(e));
			}
		}
		if (seq !== this.renderSeq) return;

		if (to) {
			const m = this.metaEl;
			const head = m.createDiv({ cls: "dh-meta-head" });
			head.createSpan({ cls: `dh-badge dh-kind-${to.kind}`, text: kindLabel(to.kind) });
			head.createSpan({ cls: "dh-meta-subject", text: to.subject });
			const info = m.createDiv({ cls: "dh-meta-info" });
			info.setText(
				`${to.author} · ${fmtTime(to.time)} · ${to.hash.slice(0, 8)}` +
					(from ? ` · сравнение с v${this.versionNo(from.hash)}` : this.fromHash ? "" : " · сравнение с пустым документом"),
			);
			if (to.body) {
				const det = m.createEl("details", { cls: "dh-meta-body" });
				det.createEl("summary", { text: to.kind === "claude" ? "Запрос к Claude" : "Описание" });
				det.createEl("pre", { text: to.body });
			}
		}

		const name = this.filePath ?? "doc.md";
		const fromLabel = this.fromHash ? `v${this.versionNo(this.fromHash)}` : "пусто";
		const toLabel = `v${this.versionNo(this.toHash)}`;
		this.diffEl.empty();
		this.cmtText = b;
		if (a === b) {
			this.diffEl.createDiv({ cls: "dh-empty", text: "Нет изменений между выбранными версиями" });
			this.decorateComments();
			return;
		}
		setInlineMode(inlineMode);
		if (this.plugin.settings.renderMarkdown) {
			if (this.mdComponent) this.removeChild(this.mdComponent);
			const comp = new Component();
			this.addChild(comp);
			this.mdComponent = comp;
			const holder = createDiv();
			await renderMarkdownDiff(this.app, comp, holder, a, b, name, this.fullFile, () => {
				this.fullFile = true;
				this.renderHeader();
				void this.renderDiff();
			});
			if (seq !== this.renderSeq) return;
			this.diffEl.empty();
			this.diffEl.appendChild(holder);
			this.cmtRoot = holder;
			this.cmtMode = "md";
			this.decorateComments();
			return;
		}
		const patch = hunks
			? `--- ${name}\t${fromLabel}\n+++ ${name}\t${toLabel}\n${hunks}`
			: createTwoFilesPatch(name, name, a, b, fromLabel, toLabel, { context });
		const dark = document.body.classList.contains("theme-dark");
		this.diffEl.innerHTML = diffHtml(patch, {
			outputFormat: this.format,
			drawFileList: false,
			matching: "lines",
			diffStyle: "word",
			matchWordsThreshold: 0.35,
			maxLineLengthHighlight: inlineMode === "none" ? 0 : 20000,
			colorScheme: dark ? ColorSchemeType.DARK : ColorSchemeType.LIGHT,
		});
		this.cmtRoot = this.diffEl;
		this.cmtMode = "d2h";
		if (this.isShowingHead() && this.filePath) this.plugin.commentsUi?.bindLineComments(this.diffEl, this.filePath);
		this.decorateComments();
	}

	private async restore(): Promise<void> {
		if (!this.filePath || !this.toHash) return;
		const file = this.app.vault.getAbstractFileByPath(this.filePath);
		if (!(file instanceof TFile)) return;
		const v = this.versionNo(this.toHash);
		await this.app.vault.modify(file, await this.content(this.toHash));
		new Notice(`Восстановлена версия v${v} — будет записана как ручная правка`);
	}
}

function kindLabel(kind: string): string {
	if (kind === "claude") return "🤖 Claude";
	if (kind === "base") return "📄 Исходная";
	return "✍️ Вручную";
}

function basename(p: string): string {
	return p.split("/").pop()!.replace(/\.md$/i, "");
}

function fmtTime(ms: number): string {
	return new Date(ms).toLocaleString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

function countLines(a: string, b: string): Stats {
	const s: Stats = { add: 0, del: 0 };
	for (const part of diffLines(a, b)) {
		if (part.added) s.add += part.count ?? 0;
		else if (part.removed) s.del += part.count ?? 0;
	}
	return s;
}

function plural(n: number, forms: [string, string, string]): string {
	const m10 = n % 10;
	const m100 = n % 100;
	const f = m10 === 1 && m100 !== 11 ? forms[0] : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? forms[1] : forms[2];
	return `${n} ${f}`;
}
