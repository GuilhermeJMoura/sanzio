import { afterEach, describe, expect, test } from "bun:test";
import type { SanzioRun } from "$types/testing.ts";
import { openNotes, startEditing, type } from "./helpers/edit.ts";

let run: SanzioRun | undefined;
afterEach(() => run?.kill());

// each case opens a repo, lets claude write three trechos and switches the viewer: more than the 5 s a loaded Mac gives
const SLOW = 15_000;

const ROWS = Array.from({ length: 60 }, (_, i) => `row${i + 1}`);
// three trechos: lines 10, 30 and 50 rewritten
const CHANGED = ROWS.map((line, i) => ([9, 29, 49].includes(i) ? `CHANGED${i + 1}` : line));

/** notes.txt with 60 rows, claude's three trechos in it, the viewer in `mode` and the focus on the editor. */
async function openTrechos(mode: "diff" | "marked" | "split"): Promise<SanzioRun> {
	const r = await openNotes(`${ROWS.join("\n")}\n`);
	await r.claude({ op: "write", file: "notes.txt", content: `${CHANGED.join("\n")}\n` });
	await r.waitForScreen((s) => s.includes("CHANGED10"), "claude's trechos");
	await r.click("CHANGED10");
	await Bun.sleep(100);
	const presses = { diff: 0, marked: 1, split: 2 }[mode];
	const label = { diff: "v diff", marked: "v arquivo", split: "v lado a lado" }[mode];
	for (let i = 0; i < presses; i++) {
		r.write("v");
		await Bun.sleep(100);
	}
	await r.waitForScreen((s) => s.includes(label), label);
	return r;
}

/** Text of the first viewer row of each half, e.g. ["row27"] or ["row27", "row27"] side by side. */
function topRows(screen: string): string[] {
	const line = screen.split("\n").find((l) => /││\s+\d+ [ +−] \S/.test(l)) ?? "";
	return [...line.matchAll(/\s\d+ [ +−] (\S+)/g)].map((m) => m[1] ?? "");
}

async function jump(r: SanzioRun, key: "n" | "p", top: string, status: string): Promise<string> {
	r.write(key);
	return r.waitForScreen((s) => topRows(s)[0] === top && s.includes(status), `${key}: ${top} on top, ${status}`);
}

describe("AC1 n in the whole-file view scrolls to the next trecho, 3 lines under the top", () => {
	test(
		"from claude's first trecho, n puts line 30's trecho at the margin, then line 50's",
		async () => {
			run = await openTrechos("marked");
			await jump(run, "n", "row27", "trecho 2/3");
			run.write("n");
			// line 50's trecho sits near the end: the view stops at the last line, the trecho in sight
			await run.waitForScreen((s) => s.includes("trecho 3/3") && s.includes("CHANGED50"), "line 50's trecho");
		},
		SLOW,
	);
});

describe("AC2 p goes to the trecho before", () => {
	test(
		"from the second trecho, p comes back to the first",
		async () => {
			run = await openTrechos("marked");
			await jump(run, "n", "row27", "trecho 2/3");
			await jump(run, "p", "row7", "trecho 1/3");
		},
		SLOW,
	);
});

describe("AC3 n past the last trecho wraps to the first, p before the first to the last", () => {
	test(
		"n on the last trecho goes back to the first",
		async () => {
			run = await openTrechos("marked");
			run.write("nn");
			await run.waitForScreen((s) => s.includes("trecho 3/3") && s.includes("CHANGED50"), "the last trecho");
			await jump(run, "n", "row7", "trecho 1/3");
		},
		SLOW,
	);

	test(
		"p on the first trecho goes to the last",
		async () => {
			run = await openTrechos("marked");
			await jump(run, "p", "row7", "trecho 1/3");
			run.write("p");
			await run.waitForScreen((s) => s.includes("trecho 3/3") && s.includes("CHANGED50"), "the last trecho");
		},
		SLOW,
	);
});

describe("AC4 diff and side by side jump the same way", () => {
	test(
		"diff mode: n skips the folded lines to the next trecho",
		async () => {
			run = await openTrechos("diff");
			await jump(run, "n", "row27", "trecho 2/3");
			await jump(run, "p", "row7", "trecho 1/3");
		},
		SLOW,
	);

	test(
		"side by side: both halves land on the trecho together",
		async () => {
			run = await openTrechos("split");
			const screen = await jump(run, "n", "row27", "trecho 2/3");
			expect(topRows(screen)).toEqual(["row27", "row27"]);
			const back = await jump(run, "p", "row7", "trecho 1/3");
			expect(topRows(back)).toEqual(["row7", "row7"]);
		},
		SLOW,
	);
});

describe("AC5 the trecho hint goes when another file opens", () => {
	test(
		"trecho 2/3, then another file: no trecho on the status line",
		async () => {
			run = await openTrechos("marked");
			await jump(run, "n", "row27", "trecho 2/3");
			await run.click(/\.gitignore/);
			await run.waitForScreen((s) => s.includes("╭─ .gitignore") && !s.includes("trecho"), "no trecho hint");
		},
		SLOW,
	);
});

describe("AC6 n / p only jump in the viewer, with trechos", () => {
	test(
		"a file without trechos: n and p do not scroll",
		async () => {
			run = await openNotes(`${ROWS.join("\n")}\n`);
			await run.click("row3");
			await Bun.sleep(100);
			run.write("np");
			await Bun.sleep(300);
			const screen = await run.screen();
			expect(topRows(screen)[0]).toBe("row1");
			expect(screen).not.toContain("trecho");
		},
		SLOW,
	);

	test(
		"in edit mode n and p are typed into the text",
		async () => {
			run = await openNotes();
			await startEditing(run);
			await type(run, "np");
			await run.waitForScreen((s) => /npgamma|gammanp|np/.test(s) && s.includes("EDITANDO ●"), "np typed");
			expect(await run.screen()).not.toContain("trecho");
		},
		SLOW,
	);

	test(
		"with the focus on claude, n and p go to claude",
		async () => {
			run = await openTrechos("marked");
			await run.click("fake claude ready");
			await Bun.sleep(150);
			run.write("np");
			await run.waitFor(() => run?.inputs().includes("np") ?? false, "claude got np");
			const screen = await run.screen();
			expect(topRows(screen)[0]).toBe("row8");
			expect(screen).not.toContain("trecho");
		},
		SLOW,
	);
});

describe("fix: a new claude edit in the open file drops the old trecho i/n", () => {
	test(
		"trecho 2/3, then claude writes a 4th trecho: the hint goes, the next n counts four",
		async () => {
			run = await openTrechos("marked");
			await jump(run, "n", "row27", "trecho 2/3");
			await run.claude({ op: "edit", file: "notes.txt", old: "row40\n", new: "CHANGED40\n" });
			await run.waitForScreen((s) => s.includes("CHANGED40") && !s.includes("claude em"), "claude done");
			// claude's activity text takes the room while it works: read the hint once it is idle again
			await Bun.sleep(300);
			expect(await run.screen()).not.toContain("trecho 2/3");
			run.write("n");
			await run.waitForScreen((s) => /trecho \d\/4/.test(s), "trecho i/4");
		},
		SLOW,
	);
});

describe("fix: trechos near the top of the file, clamped to the same scroll, are each a stop for n", () => {
	test(
		"lines 1 and 3 changed: n goes to the first, then the second, then line 40's",
		async () => {
			run = await openNotes(`${ROWS.join("\n")}\n`);
			const near = ROWS.map((line, i) => ([0, 2, 39].includes(i) ? `CHANGED${i + 1}` : line));
			await run.claude({ op: "write", file: "notes.txt", content: `${near.join("\n")}\n` });
			await run.waitForScreen((s) => s.includes("CHANGED1 "), "claude's trechos");
			await run.click("CHANGED1 ");
			await Bun.sleep(100);
			run.write("v");
			await run.waitForScreen((s) => s.includes("v arquivo"), "whole file");
			await jump(run, "n", "row1", "trecho 1/3");
			await jump(run, "n", "row1", "trecho 2/3");
			await jump(run, "n", "row37", "trecho 3/3");
		},
		SLOW,
	);
});
