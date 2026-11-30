import type { CliRenderer, Renderable, SimpleHighlight, SyntaxStyle } from "@opentui/core";
import { BoxRenderable, CodeRenderable, LineNumberRenderable, pathToFiletype } from "@opentui/core";
import type { ViewerMode } from "$types/edit.ts";
import type { DiffOp, DiffRow } from "$types/observe.ts";
import type { DiffView, HunkPosition } from "$types/workspace.ts";
import { hunkStarts } from "../observe/diff.ts";
import { diffView, splitView } from "./diff-view.ts";
import { registerParsers } from "./parsers.ts";
import { theme } from "./theme.ts";

const d = theme;
registerParsers();
const JUST_TOP_MARGIN = 3;
const DOUBLE_CLICK_MS = 400;
const SHIFTED = { up: "left", down: "right", left: "up", right: "down" } as const;

function isWithin(node: Renderable | null, ancestor: Renderable): boolean {
	for (let at = node; at; at = at.parent) if (at === ancestor) return true;
	return false;
}

function createCodePane(renderer: CliRenderer, id: string, style: SyntaxStyle, width: `${number}%`) {
	let extra: SimpleHighlight[] = [];
	let view: DiffView | null = null;
	const code = new CodeRenderable(renderer, {
		id: `${id}-code`,
		content: "",
		syntaxStyle: style,
		width: "100%",
		height: "100%",
		wrapMode: "none",
		// the viewer shows the raw source: highlight colors only, never hidden markup (# of a heading, fences)
		conceal: false,
		fg: d.fg,
		onHighlight: (highlights) => [...highlights, ...extra],
	});
	const gutter = new LineNumberRenderable(renderer, { id, target: code, fg: d.faint, width, height: "100%" });
	gutter.setGutterLayout({ minWidth: 0, paddingLeft: 1, paddingRight: 1, minDigits: 3, minAfterWidth: 2 });
	return {
		gutter,
		code,
		/** Shows `next`; true when the text changed. */
		show(next: DiffView, path: string): boolean {
			view = next;
			extra = next.extraHighlights;
			gutter.setLineNumbers(next.lineNumbers);
			gutter.setHideLineNumbers(next.hideLineNumbers);
			gutter.setLineSigns(next.signs);
			gutter.setLineColors(next.colors);
			const filetype = pathToFiletype(path) ?? "text";
			if (code.content === next.content && code.filetype === filetype) return false;
			code.filetype = filetype;
			code.content = next.content;
			return true;
		},
		/** File line under a screen row, for a double click. */
		lineAt(y: number): number | null {
			if (!view) return null;
			const row = code.scrollY + (y - code.y);
			return view.targets[row] ?? view.targets.at(-1) ?? null;
		},
	};
}

/** The read-only viewer: folded diff, whole file marked, or side by side; a double click asks to edit that line. */
export function createViewer(renderer: CliRenderer, style: SyntaxStyle, onEditAt: (line: number) => void) {
	const box = new BoxRenderable(renderer, { id: "editor-viewer", width: "100%", flexGrow: 1, flexDirection: "row" });
	const single = createCodePane(renderer, "editor-diff", style, "100%");
	const left = createCodePane(renderer, "editor-split-old", style, "50%");
	const right = createCodePane(renderer, "editor-split-new", style, "50%");
	for (const pane of [single, left, right]) box.add(pane.gutter);
	const panes = () => (single.gutter.visible ? [single] : [left, right]);

	// one column for every visible pane, clamped to the longest line of any of them: OpenTUI clamps each half to its
	// own lines, so the column is never read back from a pane
	let column = 0;
	const scrollSideways = (columns: number) => {
		const all = panes();
		const max = Math.max(...all.map((pane) => pane.code.maxScrollX));
		column = Math.max(0, Math.min(max, Math.min(column, max) + columns));
		for (const pane of all) pane.code.scrollX = column;
	};

	// OpenTUI scrolls the text under the wheel (shift turns it sideways) but the line numbers swallow it: a wheel there
	// moves the text up or down here, and every sideways wheel drives the shared column
	box.onMouseScroll = (event) => {
		const pane = panes().find((p) => isWithin(event.target, p.gutter));
		if (!pane || !event.scroll) return;
		const { direction, delta } = event.scroll;
		const turned = event.modifiers.shift ? SHIFTED[direction] : direction;
		if (turned === "left" || turned === "right") scrollSideways(turned === "left" ? -delta : delta);
		else if (event.target !== pane.code) pane.code.scrollY += turned === "up" ? -delta : delta;
	};

	let lastClick = { at: 0, y: -1 };
	for (const pane of [single, left, right]) {
		pane.code.onMouseDown = (event) => {
			const at = Date.now();
			if (at - lastClick.at < DOUBLE_CLICK_MS && lastClick.y === event.y) {
				const line = pane.lineAt(event.y);
				if (line !== null) onEditAt(line);
				lastClick = { at: 0, y: -1 };
				return;
			}
			lastClick = { at, y: event.y };
		};
	}

	let shown = { path: null as string | null, mode: "diff" as ViewerMode, justLines: [] as number[] };
	// rows where the shown trechos start, and the trecho the last n / p left at the top (with that top row)
	let hunks: number[] = [];
	let landed: { index: number; top: number } | null = null;
	return {
		box,
		update(model: { path: string; rows: DiffRow[]; ops: DiffOp[]; justLines: number[]; mode: ViewerMode }) {
			const split = model.mode === "split";
			single.gutter.visible = !split;
			left.gutter.visible = split;
			right.gutter.visible = split;
			let changed: boolean;
			let firstJust: number;
			const before = hunks;
			if (split) {
				const view = splitView(model.ops, model.justLines);
				changed = left.show(view.left, model.path);
				changed = right.show(view.right, model.path) || changed;
				firstJust = view.firstJust;
				hunks = view.hunks;
			} else {
				const rows = model.mode === "marked" ? model.ops : model.rows;
				const view = diffView(rows, model.justLines);
				changed = single.show(view, model.path);
				firstJust = view.firstJust;
				hunks = hunkStarts(rows);
			}
			const reset = shown.path !== model.path || shown.mode !== model.mode;
			// a new trecho list (another file, layout or edit) leaves no trecho to count from
			if (reset || hunks.join() !== before.join()) landed = null;
			// each new edit (a new justLines list) jumps to what claude just wrote, even at the same row as the last one;
			// the user's scroll stays when only the age or the gutter changed
			const newEdit = model.justLines.length > 0 && model.justLines !== shown.justLines;
			if ((changed || reset) && firstJust >= 0 && (newEdit || reset)) {
				for (const pane of panes()) pane.code.scrollY = Math.max(0, firstJust - JUST_TOP_MARGIN);
			} else if (reset) {
				for (const pane of panes()) pane.code.scrollY = 0;
			}
			if (reset || (changed && newEdit)) {
				column = 0;
				for (const pane of panes()) pane.code.scrollX = 0;
			}
			if (changed || reset) shown = { path: model.path, mode: model.mode, justLines: model.justLines };
		},
		/** Shows plain diff rows (claude's change while I keep my text), not tied to the open file's state. */
		showRows(path: string, rows: DiffRow[]) {
			single.gutter.visible = true;
			left.gutter.visible = false;
			right.gutter.visible = false;
			single.show(diffView(rows, []), path);
			shown = { path: null, mode: "diff", justLines: [] };
			hunks = [];
			landed = null;
		},
		scroll(lines: number) {
			for (const pane of panes()) {
				pane.code.scrollY = Math.max(0, Math.min(pane.code.maxScrollY, pane.code.scrollY + lines));
			}
		},
		scrollSideways,
		/**
		 * `n` / `p`: every visible pane to the next / previous trecho after the top row, its first row under the same
		 * margin as claude's edits; wraps around. Null when the file has no trechos.
		 */
		jumpHunk(direction: 1 | -1): HunkPosition | null {
			const all = panes();
			const top = all[0]?.code.scrollY ?? 0;
			const max = all[0]?.code.maxScrollY ?? 0;
			const targets = hunks.map((row) => Math.max(0, row - JUST_TOP_MARGIN));
			const total = targets.length;
			if (total === 0) return null;
			// near the top or the end of the file several trechos clamp to one scroll: each is still a stop, so a
			// trecho counts as ahead unless it sits right at the margin of the view
			const ahead = (i: number) => {
				const at = Math.min(max, targets[i] ?? 0);
				return at > top || (at === top && (hunks[i] ?? 0) !== top + JUST_TOP_MARGIN);
			};
			const indices = targets.map((_, i) => i);
			let index: number;
			if (landed && landed.top === top) index = (landed.index + direction + total) % total;
			else if (direction > 0) index = Math.max(0, indices.findIndex(ahead));
			else index = indices.findLastIndex((i) => Math.min(max, targets[i] ?? 0) < top);
			if (index < 0) index = total - 1;
			const target = targets[index] ?? 0;
			for (const pane of all) pane.code.scrollY = Math.min(pane.code.maxScrollY, target);
			landed = { index, top: all[0]?.code.scrollY ?? 0 };
			return { index: index + 1, total };
		},
		/** File line at the top of the view, where `i` puts the cursor. */
		topLine(): number {
			const pane = panes().at(-1);
			return pane?.lineAt(pane.code.y) ?? 1;
		},
	};
}
