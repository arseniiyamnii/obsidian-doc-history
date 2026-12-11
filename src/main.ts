import { FileSystemAdapter, Notice, Plugin, PluginSettingTab, Setting, TAbstractFile, TFile, App } from "obsidian";
import * as fs from "fs";
import * as path from "path";
import { DEFAULT_OPTIONS, DocHistory, HISTORY_DIR, SyncReport, errText } from "./core";
import { isTracked } from "./tracked";
import { DocHistoryView, VIEW_TYPE } from "./view";
import { CommentsUi } from "./comments-ui";
import type { InlineMode } from "./inline-diff";

export interface DocHistorySettings {
	manualAuthor: string;
	includePaths: string;
	debounceMs: number;
	remoteUrl: string;
	autoSyncMinutes: number;
	outputFormat: "side-by-side" | "line-by-line";
	inlineMode: InlineMode;
	lineAlgorithm: LineAlgorithm;
	renderMarkdown: boolean;
	gitBinary: string;
}

export type LineAlgorithm = "myers" | "minimal" | "patience" | "histogram";

const DEFAULT_SETTINGS: DocHistorySettings = {
	manualAuthor: "Я",
	includePaths: "",
	debounceMs: 3000,
	remoteUrl: "",
	autoSyncMinutes: 0,
	outputFormat: "side-by-side",
	inlineMode: "smart",
	lineAlgorithm: "histogram",
	renderMarkdown: false,
	gitBinary: "git",
};

export default class DocHistoryPlugin extends Plugin {
	settings!: DocHistorySettings;
	history!: DocHistory;
	commentsUi!: CommentsUi;
	private timers = new Map<string, number>();
	private syncTimer: number | null = null;
	private listeners = new Set<(relPath: string) => void>();

	async onload(): Promise<void> {
		await this.loadSettings();
		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			new Notice("Doc History работает только в десктопной версии");
			return;
		}
		this.history = this.makeHistory();
		try {
			await this.history.init();
			this.ensureGitignore(adapter.getBasePath());
			if (this.settings.remoteUrl) await this.history.setRemote(this.settings.remoteUrl);
		} catch (e) {
			new Notice(`Doc History: не удалось инициализировать ${HISTORY_DIR}: ${errText(e)}`);
			return;
		}

		this.registerView(VIEW_TYPE, (leaf) => new DocHistoryView(leaf, this));
		this.addRibbonIcon("history", "История документа", () => this.openView());
		this.addCommand({
			id: "open-history",
			name: "Открыть историю текущего документа",
			callback: () => this.openView(),
		});
		this.addCommand({
			id: "sync-history",
			name: "Синхронизировать историю с remote",
			callback: () => this.syncNow(true),
		});

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile) || !this.tracked(file.path)) return;
				menu.addItem((item) =>
					item
						.setTitle("История изменений")
						.setIcon("history")
						.onClick(() => this.openView(file)),
				);
			}),
		);
		this.registerEvent(this.app.vault.on("modify", (f) => this.onModify(f)));
		this.registerEvent(this.app.vault.on("rename", (f, old) => this.onRename(f, old)));
		this.registerEvent(this.app.workspace.on("file-open", (f) => f && this.ensureBase(f)));
		this.app.workspace.onLayoutReady(() => {
			const f = this.app.workspace.getActiveFile();
			if (f) this.ensureBase(f);
		});
		this.addSettingTab(new DocHistorySettingTab(this.app, this));
		this.commentsUi = new CommentsUi(this);
		this.commentsUi.load();
		this.scheduleAutoSync();
	}

	onunload(): void {
		this.commentsUi?.unload();
		for (const t of this.timers.values()) window.clearTimeout(t);
		if (this.syncTimer) window.clearInterval(this.syncTimer);
	}

	makeHistory(): DocHistory {
		const base = (this.app.vault.adapter as FileSystemAdapter).getBasePath();
		return new DocHistory(base, {
			...DEFAULT_OPTIONS,
			manualAuthor: this.settings.manualAuthor || DEFAULT_OPTIONS.manualAuthor,
			gitBinary: this.settings.gitBinary || "git",
		});
	}

	tracked(relPath: string): boolean {
		return isTracked(relPath, this.settings.includePaths);
	}

	onHistoryChange(fn: (relPath: string) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	notify(relPath: string): void {
		for (const fn of this.listeners) fn(relPath);
	}

	private ensureGitignore(base: string): void {
		if (!fs.existsSync(path.join(base, ".git"))) return;
		const gi = path.join(base, ".gitignore");
		const current = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
		if (current.split("\n").some((l) => l.trim().replace(/\/$/, "") === HISTORY_DIR)) return;
		fs.writeFileSync(gi, current + (current && !current.endsWith("\n") ? "\n" : "") + HISTORY_DIR + "/\n");
	}

	private async ensureBase(file: TFile): Promise<void> {
		if (!this.history || !this.tracked(file.path)) return;
		try {
			if (await this.history.head(file.path)) return;
			const content = await this.app.vault.read(file);
			if (!content.trim()) return;
			await this.history.snapshot(file.path, content, "base");
			this.notify(file.path);
		} catch (e) {
			console.error("doc-history: base snapshot failed", e);
		}
	}

	private onModify(f: TAbstractFile): void {
		if (!(f instanceof TFile) || !this.tracked(f.path)) return;
		this.schedule(f.path, this.settings.debounceMs);
	}

	private schedule(relPath: string, delay: number): void {
		const prev = this.timers.get(relPath);
		if (prev) window.clearTimeout(prev);
		this.timers.set(
			relPath,
			window.setTimeout(() => {
				this.timers.delete(relPath);
				void this.snapshotManual(relPath);
			}, delay),
		);
	}

	async flushManual(relPath: string): Promise<void> {
		const t = this.timers.get(relPath);
		if (!t) return;
		window.clearTimeout(t);
		this.timers.delete(relPath);
		await this.snapshotManual(relPath);
	}

	private async snapshotManual(relPath: string): Promise<void> {
		if (this.history.isLocked(relPath)) {
			this.schedule(relPath, 1500);
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(relPath);
		if (!(file instanceof TFile)) return;
		try {
			const content = await this.app.vault.read(file);
			const kind = (await this.history.head(relPath)) ? "manual" : "base";
			const res = await this.history.snapshot(relPath, content, kind);
			if (res !== "noop") this.notify(relPath);
		} catch (e) {
			console.error("doc-history: manual snapshot failed", e);
		}
	}

	private async onRename(f: TAbstractFile, oldPath: string): Promise<void> {
		if (!(f instanceof TFile)) return;
		try {
			await this.history.rename(oldPath, f.path);
			this.notify(f.path);
		} catch (e) {
			console.error("doc-history: rename failed", e);
		}
	}

	async openView(file?: TFile | null): Promise<DocHistoryView | null> {
		const ws = this.app.workspace;
		const current = ws.getActiveViewOfType(DocHistoryView);
		const target = file ?? ws.getActiveFile();
		if (!target && current) return current;
		const path = target?.path ?? null;
		let leaf = ws.getLeavesOfType(VIEW_TYPE).find((l) => (l.view instanceof DocHistoryView ? !l.view.follow && l.view.filePath === path : l.getViewState().state?.file === path)) ?? null;
		if (!leaf) {
			leaf = ws.getLeaf("tab");
			await leaf.setViewState({ type: VIEW_TYPE, active: true, state: { file: path, follow: false } });
		}
		await ws.revealLeaf(leaf);
		ws.setActiveLeaf(leaf, { focus: true });
		return leaf.view instanceof DocHistoryView ? leaf.view : null;
	}

	scheduleAutoSync(): void {
		if (this.syncTimer) window.clearInterval(this.syncTimer);
		this.syncTimer = null;
		if (this.settings.remoteUrl && this.settings.autoSyncMinutes > 0) {
			this.syncTimer = window.setInterval(() => this.syncNow(false), this.settings.autoSyncMinutes * 60000);
			this.registerInterval(this.syncTimer);
		}
	}

	async syncNow(verbose: boolean): Promise<SyncReport | null> {
		if (!this.settings.remoteUrl) {
			if (verbose) new Notice("Doc History: remote не настроен (Настройки → Doc History)");
			return null;
		}
		try {
			await this.history.setRemote(this.settings.remoteUrl);
			const r = await this.history.sync();
			const parts = [
				r.pushed.length && `отправлено: ${r.pushed.length}`,
				r.pulled.length && `получено: ${r.pulled.length}`,
				r.forced.length && `перезаписано (amend): ${r.forced.length}`,
				r.conflicts.length && `конфликтов: ${r.conflicts.length}`,
				r.commentsPulled && `комментариев получено: ${r.commentsPulled}`,
			].filter(Boolean);
			if (r.conflicts.length || r.errors.length) {
				new Notice(`Doc History sync: ${parts.join(", ")}${r.errors.length ? "\n" + r.errors.join("\n") : ""}`, 10000);
			} else if (verbose) {
				new Notice(`Doc History sync: ${parts.join(", ") || "всё актуально"}`);
			}
			for (const n of [...r.pulled, ...r.forced]) this.notify(n);
			if (r.commentsPulled) this.commentsUi?.changed();
			return r;
		} catch (e) {
			new Notice(`Doc History sync: ${errText(e)}`, 10000);
			return null;
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		if (this.history) {
			this.history = this.makeHistory();
			await this.history.setRemote(this.settings.remoteUrl).catch((e) => new Notice(`Doc History: ${errText(e)}`));
		}
		this.scheduleAutoSync();
	}
}

class DocHistorySettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private plugin: DocHistoryPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();

		new Setting(containerEl)
			.setName("Отслеживаемые папки")
			.setDesc("Через запятую, относительно корня vault. Пусто — все .md файлы.")
			.addTextArea((t) =>
				t
					.setPlaceholder("Claude docs, Work")
					.setValue(s.includePaths)
					.onChange(async (v) => {
						s.includePaths = v;
						await save();
					}),
			);
		new Setting(containerEl)
			.setName("Имя автора ручных правок")
			.addText((t) =>
				t.setValue(s.manualAuthor).onChange(async (v) => {
					s.manualAuthor = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Задержка фиксации ручных правок, мс")
			.setDesc("Ручные правки копятся в одном коммите, пока не придёт правка Claude.")
			.addText((t) =>
				t.setValue(String(s.debounceMs)).onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n) && n >= 500) {
						s.debounceMs = n;
						await save();
					}
				}),
			);
		new Setting(containerEl)
			.setName("Вид diff по умолчанию")
			.addDropdown((d) =>
				d
					.addOption("side-by-side", "Side-by-side")
					.addOption("line-by-line", "Inline")
					.setValue(s.outputFormat)
					.onChange(async (v) => {
						s.outputFormat = v as DocHistorySettings["outputFormat"];
						await save();
					}),
			);

		containerEl.createEl("h3", { text: "Синхронизация" });
		new Setting(containerEl)
			.setName("Git remote")
			.setDesc("URL репозитория (ssh или https). История каждого документа — ветка doc/<путь>.")
			.addText((t) =>
				t
					.setPlaceholder("git@gitlab.com:me/doc-history.git")
					.setValue(s.remoteUrl)
					.onChange(async (v) => {
						s.remoteUrl = v.trim();
						await save();
					}),
			);
		new Setting(containerEl)
			.setName("Автосинхронизация, минут")
			.setDesc("0 — только вручную (команда «Синхронизировать историю»).")
			.addText((t) =>
				t.setValue(String(s.autoSyncMinutes)).onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n) && n >= 0) {
						s.autoSyncMinutes = n;
						await save();
					}
				}),
			)
			.addButton((b) => b.setButtonText("Синхронизировать сейчас").onClick(() => this.plugin.syncNow(true)));
		new Setting(containerEl)
			.setName("Путь к git")
			.addText((t) =>
				t.setValue(s.gitBinary).onChange(async (v) => {
					s.gitBinary = v.trim() || "git";
					await save();
				}),
			);
	}
}
