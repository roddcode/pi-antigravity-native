// Full-screen settings/picker panel for /agy-native, modelled on pi-advisor's settings overlay so the extension set
// shares one keyboard model: ↑↓ move · ←→ pane · Tab section · / search · Enter select · Esc back/close.
// Two panes (sections | items) at ≥70 columns, one pane below that, a compact card below 40×16.

import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, truncateToWidth, visibleWidth, type Component, type Keybinding, type KeyId } from "@earendil-works/pi-tui";

export type ItemTone = "normal" | "ok" | "warn" | "error" | "muted" | "caution";

export interface PanelItem {
	id: string;
	label: string;
	description: string;
	/** Right-aligned value (state, count, provider). */
	value?: string;
	group: string;
	/** Extra words matched by search. */
	search?: string;
	tone?: ItemTone;
	/** Shown as a non-selectable heading line inside the item pane. */
	heading?: boolean;
}

export interface PanelView {
	title: string;
	subtitle: string;
	groups: readonly string[];
	items: readonly PanelItem[];
	activeGroup?: string;
	currentId?: string;
	/** Extra detail lines for the highlighted item (shown above the footer). */
	detail?: (item: PanelItem) => string[];
	/** Override of the key hint line. */
	footer?: string;
}

/** Labels may come from config or agy output; never let them drive the terminal. */
export function clean(text: string): string {
	return stripVTControlCharacters(text)
		.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function fit(text: string, width: number): string {
	if (width <= 0) return "";
	const clipped = truncateToWidth(text, width, "…");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

type PanelTheme = Pick<Theme, "fg" | "bg" | "bold">;
type PanelKeybindings = Pick<KeybindingsManager, "matches">;

const DETAIL_ROWS = 3;

export class SettingsPanel implements Component {
	focused = true;
	private readonly search = new Input();
	private query = "";
	private groupIndex: number;
	private itemIndex = 0;
	private groupScroll = 0;
	private itemScroll = 0;
	private pane: "groups" | "items" = "items";
	private searchMode = false;
	private height = 24;
	private width = 80;
	private renderVersion = 0;
	private cachedKey: string | undefined;
	private cachedLines: string[] | undefined;
	private readonly view: PanelView;
	private readonly theme: PanelTheme;
	private readonly requestRender: () => void;
	private readonly done: (id: string | null) => void;
	private readonly keybindings: PanelKeybindings | undefined;

	constructor(
		view: PanelView,
		theme: PanelTheme,
		requestRender: () => void,
		done: (id: string | null) => void,
		keybindings?: PanelKeybindings,
	) {
		this.view = view;
		this.theme = theme;
		this.requestRender = requestRender;
		this.done = done;
		this.keybindings = keybindings && typeof keybindings.matches === "function" ? keybindings : undefined;
		this.groupIndex = Math.max(0, view.groups.indexOf(view.activeGroup ?? ""));
		const initial = view.items.filter((item) => item.group === view.groups[this.groupIndex]);
		this.itemIndex = Math.max(0, initial.findIndex((item) => item.id === view.currentId));
		this.skipHeading(1);
	}

	private invalidateCache(): void {
		this.renderVersion += 1;
		this.cachedKey = undefined;
		this.cachedLines = undefined;
	}

	private matchSelect(data: string, binding: Keybinding, fallback: KeyId): boolean {
		return this.keybindings ? this.keybindings.matches(data, binding) : matchesKey(data, fallback);
	}

	setTerminalSize(width: number, height: number): void {
		if (width === this.width && height === this.height) return;
		this.width = width;
		this.height = height;
		this.invalidateCache();
	}

	private get matches(): PanelItem[] {
		const query = this.query.trim().toLowerCase();
		if (!query) return this.view.items.filter((item) => item.group === this.view.groups[this.groupIndex]);
		const seen = new Set<string>();
		return this.view.items.filter((item) => {
			if (item.heading) return false;
			const fields = [item.label, item.description, item.value ?? "", item.search ?? "", item.group];
			if (!fields.some((field) => field.toLowerCase().includes(query))) return false;
			if (seen.has(item.id)) return false;
			seen.add(item.id);
			return true;
		});
	}

	get selected(): PanelItem | undefined {
		const item = this.matches[this.itemIndex];
		return item?.heading ? undefined : item;
	}

	private get bodyHeight(): number {
		return Math.max(2, this.height - 11 - DETAIL_ROWS);
	}

	/** Never rest on a heading row: step past it in the direction of travel. */
	private skipHeading(direction: 1 | -1): void {
		const items = this.matches;
		if (items.length === 0 || items.every((item) => item.heading)) return;
		let guard = items.length;
		while (items[this.itemIndex]?.heading && guard-- > 0) {
			this.itemIndex = (this.itemIndex + direction + items.length) % items.length;
		}
	}

	private move(delta: number, wrap = true): void {
		if (this.pane === "groups" && this.width >= 70) {
			const size = this.view.groups.length;
			if (size === 0) return;
			this.groupIndex = wrap
				? (((this.groupIndex + delta) % size) + size) % size
				: Math.max(0, Math.min(size - 1, this.groupIndex + delta));
			this.itemIndex = 0;
			this.itemScroll = 0;
			this.clearQuery();
			this.skipHeading(1);
		} else {
			const size = this.matches.length;
			if (size === 0) return;
			this.itemIndex = wrap
				? (((this.itemIndex + delta) % size) + size) % size
				: Math.max(0, Math.min(size - 1, this.itemIndex + delta));
			this.skipHeading(delta < 0 ? -1 : 1);
		}
		this.invalidateCache();
		this.requestRender();
	}

	private clearQuery(): void {
		this.query = "";
		this.search.setValue("");
	}

	private changeGroup(delta: number): void {
		const count = this.view.groups.length;
		if (count === 0) return;
		this.groupIndex = (this.groupIndex + delta + count) % count;
		this.itemIndex = 0;
		this.itemScroll = 0;
		this.groupScroll = Math.min(this.groupScroll, this.groupIndex);
		this.clearQuery();
		this.skipHeading(1);
		this.invalidateCache();
		this.requestRender();
	}

	handleInput(data: string): void {
		if (matchesKey(data, "ctrl+c")) {
			this.done(null);
			return;
		}
		const isCancel = this.matchSelect(data, "tui.select.cancel", "escape");
		if (isCancel && this.searchMode) {
			this.searchMode = false;
			this.invalidateCache();
			this.requestRender();
			return;
		}
		if (isCancel) {
			if (this.query) {
				this.clearQuery();
				this.itemIndex = 0;
				this.itemScroll = 0;
				this.skipHeading(1);
			} else if (this.pane === "items" && this.width >= 70 && this.view.groups.length > 1) this.pane = "groups";
			else {
				this.done(null);
				return;
			}
		} else if (matchesKey(data, "tab")) this.changeGroup(1);
		else if (matchesKey(data, "shift+tab")) this.changeGroup(-1);
		else if (this.matchSelect(data, "tui.select.up", "up")) this.move(-1);
		else if (this.matchSelect(data, "tui.select.down", "down")) this.move(1);
		else if (this.matchSelect(data, "tui.select.pageUp", "pageUp")) this.move(-Math.max(1, this.bodyHeight - 1), false);
		else if (this.matchSelect(data, "tui.select.pageDown", "pageDown")) this.move(Math.max(1, this.bodyHeight - 1), false);
		else if (matchesKey(data, "home")) this.move(-Number.MAX_SAFE_INTEGER, false);
		else if (matchesKey(data, "end")) this.move(Number.MAX_SAFE_INTEGER, false);
		else if (matchesKey(data, "left") && this.width >= 70) this.pane = "groups";
		else if (matchesKey(data, "right")) this.pane = "items";
		else if (this.matchSelect(data, "tui.select.confirm", "return")) {
			if (this.pane === "groups" && this.width >= 70) this.pane = "items";
			else if (this.selected) {
				this.done(this.selected.id);
				return;
			}
		} else {
			if (!this.searchMode && matchesKey(data, "/")) {
				this.searchMode = true;
				this.invalidateCache();
				this.requestRender();
				return;
			}
			const before = this.search.getValue();
			this.search.handleInput(data);
			if (before !== this.search.getValue()) {
				this.query = this.search.getValue();
				this.itemIndex = 0;
				this.itemScroll = 0;
				this.pane = "items";
				this.skipHeading(1);
			}
		}
		this.invalidateCache();
		this.requestRender();
	}

	private row(content: string, width: number): string {
		return this.theme.fg("border", "│ ") + fit(content, Math.max(0, width - 4)) + this.theme.fg("border", " │");
	}

	private rule(width: number, left: string, right: string): string {
		return this.theme.fg("border", left + "─".repeat(Math.max(0, width - 2)) + right);
	}

	private footerHint(): string {
		if (this.view.footer) return this.view.footer;
		if (this.searchMode) return "type to search all sections · Esc leave search · Enter select";
		return "↑↓ move · ←→ pane · Tab section · / search · Enter select · Esc back/close";
	}

	private visibleGroups(rows: number): string[] {
		if (this.groupIndex < this.groupScroll) this.groupScroll = this.groupIndex;
		if (this.groupIndex >= this.groupScroll + rows) this.groupScroll = this.groupIndex - rows + 1;
		return this.view.groups.slice(this.groupScroll, this.groupScroll + rows);
	}

	private visibleItems(rows: number): PanelItem[] {
		const count = this.matches.length;
		this.itemIndex = Math.max(0, Math.min(this.itemIndex, count - 1));
		if (this.itemIndex < this.itemScroll) this.itemScroll = this.itemIndex;
		if (this.itemIndex >= this.itemScroll + rows) this.itemScroll = this.itemIndex - rows + 1;
		return this.matches.slice(this.itemScroll, this.itemScroll + rows);
	}

	private toned(item: PanelItem, text: string): string {
		switch (item.tone) {
			case "ok":
				return this.theme.fg("success", text);
			case "warn":
			case "caution":
				return this.theme.fg("warning", text);
			case "error":
				return this.theme.fg("error", text);
			case "muted":
				return this.theme.fg("muted", text);
			default:
				return text;
		}
	}

	private itemLine(item: PanelItem, index: number, width: number): string {
		if (item.heading) return this.theme.fg("dim", fit(`  ${clean(item.label)}`, width));
		const selected = this.itemIndex === index;
		const marker = selected ? "❯ " : item.id === this.view.currentId ? "● " : "  ";
		const value = item.value ? `  ${clean(item.value)}` : "";
		const left = fit(`${marker}${clean(item.label)}`, Math.max(1, width - visibleWidth(value)));
		if (selected) return this.theme.bg("selectedBg", this.theme.fg("text", fit(left + value, width)));
		const valueText = value ? this.toned(item, value) : "";
		return item.id === this.view.currentId ? this.theme.fg("accent", left) + valueText : left + valueText;
	}

	private compact(width: number): string[] {
		const item = this.selected;
		return [
			this.rule(width, "╭", "╮"),
			this.row(this.theme.fg("accent", clean(this.view.title)), width),
			this.row(this.theme.fg("muted", `${clean(this.view.groups[this.groupIndex] ?? "")} · ⌕ ${clean(this.query)}`), width),
			this.row(item ? `❯ ${clean(item.label)}${item.value ? `  ${clean(item.value)}` : ""}` : "No matching entries", width),
			this.row("↑↓ choose · Tab page · Enter · Esc", width),
			this.rule(width, "╰", "╯"),
		].map((line) => truncateToWidth(line, width, "…", true));
	}

	render(width: number): string[] {
		const w = Math.max(1, Math.floor(width));
		if (this.width !== w) {
			this.width = w;
			this.invalidateCache();
		}
		const cacheKey = `${w}:${this.height}:${this.focused ? 1 : 0}:${this.renderVersion}`;
		if (this.cachedLines && this.cachedKey === cacheKey) return this.cachedLines;
		if (w < 40 || this.height < 16) {
			const rendered = this.compact(w);
			this.cachedKey = cacheKey;
			this.cachedLines = rendered;
			return rendered;
		}
		const body = this.bodyHeight;
		const twoPane = w >= 70 && this.view.groups.length > 1;
		const inner = w - 4;
		const leftWidth = twoPane ? Math.max(18, Math.min(28, Math.floor(inner * 0.31))) : 0;
		const rightWidth = twoPane ? inner - leftWidth - 3 : inner;
		const items = this.matches;
		const groups = this.visibleGroups(body);
		const rows = this.visibleItems(body);
		const lines: string[] = [];
		const realCount = items.filter((item) => !item.heading).length;
		const heading = this.theme.fg("accent", this.theme.bold(` ${clean(this.view.title)} `));
		const range = items.length > body ? ` · ${this.itemScroll + 1}–${Math.min(items.length, this.itemScroll + body)}` : "";
		const count = this.theme.fg("dim", ` ${realCount} entries${range} `);
		lines.push(this.theme.fg("border", "╭─") + fit(heading, Math.max(0, w - 3 - visibleWidth(count))) + count + this.theme.fg("border", "╮"));
		lines.push(this.row(this.theme.fg("muted", clean(this.view.subtitle)), w));
		this.search.focused = this.focused;
		const search = this.search.render(Math.max(4, inner - 14))[0] ?? "";
		lines.push(this.row(`${this.theme.fg("accent", "⌕")} ${search} ${this.theme.fg("dim", `${realCount} found`)}`, w));
		const group = clean(this.view.groups[this.groupIndex] ?? "");
		lines.push(
			this.row(
				this.theme.fg("accent", `● ${this.query ? "Search results" : group}`) +
					this.theme.fg("dim", this.view.groups.length > 1 ? "  · Tab changes section · / searches all" : "  · / searches"),
				w,
			),
		);
		lines.push(this.rule(w, "├", "┤"));
		for (let i = 0; i < body; i++) {
			const item = rows[i];
			const itemIndex = this.itemScroll + i;
			const right = item
				? this.itemLine(item, itemIndex, rightWidth)
				: i === 0 && items.length === 0
					? this.theme.fg("muted", "No matches · try another search or section")
					: "";
			if (!twoPane) {
				lines.push(this.row(right, w));
				continue;
			}
			const name = groups[i];
			const index = this.groupScroll + i;
			const tally = name ? this.view.items.filter((entry) => entry.group === name && !entry.heading).length : 0;
			const prefix = this.pane === "groups" && index === this.groupIndex ? "❯ " : index === this.groupIndex ? "● " : "  ";
			const label = name ? fit(`${prefix}${clean(name)}`, Math.max(1, leftWidth - 4)) + fit(String(tally), 4) : "";
			const left = index === this.groupIndex ? this.theme.fg("accent", label) : label;
			lines.push(this.row(fit(left, leftWidth) + this.theme.fg("border", " │ ") + fit(right, rightWidth), w));
		}
		lines.push(this.rule(w, "├", "┤"));
		const selected = this.selected;
		lines.push(this.row(selected ? this.theme.fg("accent", clean(selected.label)) : this.theme.fg("muted", "Choose an entry"), w));
		lines.push(this.row(this.theme.fg("muted", clean(selected?.description ?? "Type / to search all sections")), w));
		const detail = selected && this.view.detail ? this.view.detail(selected).map(clean) : [];
		for (let i = 0; i < DETAIL_ROWS; i++) lines.push(this.row(this.theme.fg("dim", detail[i] ?? ""), w));
		lines.push(this.row(this.theme.fg("dim", clean(this.footerHint())), w));
		lines.push(this.rule(w, "╰", "╯"));
		const rendered = lines.map((line) => truncateToWidth(line, w, "…", true));
		this.cachedKey = cacheKey;
		this.cachedLines = rendered;
		return rendered;
	}

	invalidate(): void {
		this.invalidateCache();
		this.search.invalidate();
	}
}

/** Every opening gets a fresh component; completion disposes its overlay. */
export async function showPanel(custom: ExtensionContext["ui"]["custom"], view: PanelView): Promise<string | null> {
	let panel: SettingsPanel | undefined;
	return await custom<string | null>(
		(tui, theme, keys, done) => {
			panel = new SettingsPanel(view, theme, () => tui.requestRender(), done, keys);
			return panel;
		},
		{
			overlay: true,
			overlayOptions: {
				anchor: "top-left",
				width: "100%",
				maxHeight: "100%",
				margin: 0,
				visible: (termWidth, termHeight) => {
					panel?.setTerminalSize(termWidth, termHeight);
					return true;
				},
			},
			blocked: { kind: "question", message: clean(view.title) || "pi-antigravity-native" },
			onHandle: (handle) => handle.focus(),
		},
	);
}
