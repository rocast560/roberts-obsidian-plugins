# LinkPin Implementation Plan

**Goal:** An Obsidian plugin that pins selected text as a link target, turns other selected text into a block link to it, and highlights the exact pinned words when the link is opened.

**Architecture:** Pure, unit-tested modules do the text work: finding the block around a line and planning its `^id` tag (`blocks.ts`), cleaning link text, Markdown-to-plain and fuzzy search (`text.ts`), and the pin store (`store.ts`). `flash.ts` does the highlighting: a CodeMirror 6 decoration for editing view and the CSS Custom Highlight API for reading view. `main.ts` glues them to Obsidian: commands, the editor menu, the status bar, rename events, and a wrapper around `MarkdownView.prototype.setEphemeralState` to catch arrivals at `#^id` and `#Heading` subpaths.

**Tech Stack:** TypeScript 5, esbuild, vitest, Obsidian API 1.15.1 (desktop), `@codemirror/state` and `@codemirror/view` (external, supplied by Obsidian).

**Spec:** `LinkPin/docs/design.md`

## Global Constraints

- Plugin id `linkpin`, name `LinkPin`, folder `Desktop/ObsidianCustomPlugins/LinkPin`, `isDesktopOnly: true`, `minAppVersion: "1.4.0"`.
- Build, config and test layout copied from `FlowPath`: `src/*.ts`, `tests/*.test.ts`, `css/*.css` concatenated into `styles.css`, `npm run build` = `tsc --noEmit && node esbuild.config.mjs production`, `npm test` = `vitest run`.
- Block IDs: 6 characters from `a-z0-9`, unique within the note.
- Every note change goes through the open `Editor` (undoable). Never `vault.modify` a note.
- Links are built with `app.fileManager.generateMarkdownLink(file, sourcePath, subpath, alias)`.
- Highlight lasts about 4000 ms. CSS class `linkpin-flash`, highlight registry name `linkpin-flash`.
- Commands have no default hotkeys.

## Review Focus

1. Pinning a paragraph that already ends in `^someid` reuses that ID and adds nothing (test in Task 1).
2. A cursor on a nested list item tags that item's own line, not its parent and not its last child (test in Task 1).
3. Pinning twice in the same note within seconds, before Obsidian saves: block finding reads the editor text, not the metadata cache, so line numbers stay correct (by design in Task 1; checked end to end in Task 5).
4. Target selection containing `[[links]]`, `|`, `]` or line breaks still makes one valid link (test in Task 2).
5. Pinned words later bolded, re-wrapped or deleted: whitespace-insensitive match, otherwise no highlight and no error (test in Task 2).

---

### Task 1: Block finder and tag planner

**Files:**
- Create: `src/blocks.ts`
- Test: `tests/blocks.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type BlockKind = "paragraph" | "listItem" | "heading" | "code" | "math" | "table" | "quote" | "frontmatter";
  export interface Block { kind: BlockKind; startLine: number; endLine: number; headingText?: string }
  export interface TagEdit { line: number; ch: number; text: string } // insert `text` at (line, ch)
  export function findBlock(lines: string[], line: number): Block | null;
  export function existingBlockId(lines: string[], block: Block): string | null;
  export function planTag(lines: string[], block: Block, id: string): TagEdit;
  export function newBlockId(noteText: string, rand?: () => number): string;
  ```

Block rules for `findBlock` (scan from the top so fences and front matter are known):
- Front matter: line 0 is `---` and a later line is `---` → those lines are one `frontmatter` block.
- Fenced code: a line whose trimmed start is ```` ``` ```` or `~~~` opens a fence, closed by the same marker. The whole fence is one `code` block, also inside list items.
- `$$` lines open and close a `math` block.
- Blank line → `null`.
- `^#{1,6}\s` → one-line `heading`. `headingText` is the text after the hashes, trimmed, with trailing `#`s removed.
- Lines whose trimmed start is `|` → contiguous `table`.
- Lines matching `^\s{0,3}>` → contiguous `quote` (callouts included).
- A list marker line `^\s*([-*+]|\d+[.)])(\s|$)` starts a `listItem`. It extends over following non-blank lines that are not list marker lines or other block starts (lazy continuation). A continuation line belongs to the nearest marker line above it with no blank line in between.
- Anything else is a `paragraph`: contiguous non-blank lines, ended by a blank line or a heading, fence, `$$`, table, quote or list-marker line.

`planTag`:
- For `paragraph` and `listItem`: `{ line: endLine, ch: lines[endLine].length, text: " ^" + id }`.
- For `code`, `math`, `table` and `quote`: insert at the end of `endLine` with text `"\n\n^" + id`, plus a trailing `"\n"` only when line `endLine + 1` exists and is non-blank.
- `planTag` is not called for `heading` or `frontmatter`.

`existingBlockId`:
- `paragraph` or `listItem`: the last line matches `/\s\^([A-Za-z0-9-]+)\s*$/`.
- Structured blocks: line `endLine + 1`, or `endLine + 2` when `endLine + 1` is blank, matches `/^\^([A-Za-z0-9-]+)\s*$/`.

- [ ] **Step 1: Write the failing tests** in `tests/blocks.test.ts`:
  - `findBlock(["Intro","","Line one","line two","","After"], 2)` → `{kind:"paragraph",startLine:2,endLine:3}`; `planTag(..., "abc123")` → `{line:3,ch:8,text:" ^abc123"}`.
  - `["- parent","  - child","- next"]`: line 0 → `listItem` 0..0; line 1 → `listItem` 1..1.
  - `["- item start","continues here","- next"]`: line 1 → `listItem` 0..1.
  - `["# Title","text"]` line 0 → `heading`, `headingText` `"Title"`; `["## Head ##"]` → `"Head"`.
  - `["para","","```js","x ^notid","```","after"]` line 3 → `code` 2..4; `planTag` → `{line:4,ch:3,text:"\n\n^abc123\n"}`; `existingBlockId` → `null`.
  - Same code block as the last line of the note → text `"\n\n^abc123"`.
  - `["| a | b |","|---|---|","| 1 | 2 |"]` line 2 → `table` 0..2.
  - `["> [!note] T","> body","","x"]` line 1 → `quote` 0..1; `planTag` → `{line:1,ch:6,text:"\n\n^abc123"}`.
  - `["---","tags: a","---","body"]`: line 1 → `frontmatter` 0..2; line 3 → `paragraph` 3..3.
  - `["$$","x^2","$$"]` line 1 → `math` 0..2.
  - `["- item","  ```","  code","  ```"]` line 2 → `code` 1..3.
  - Blank line → `null`.
  - `existingBlockId(["text here ^old123"], paragraph 0..0)` → `"old123"`; `["```","x","```","","^cid999"]` with code 0..2 → `"cid999"`.
  - `newBlockId("a ^aaaaaa b", rand)`, where `rand` would produce `aaaaaa` first, returns a different ID matching `/^[a-z0-9]{6}$/`.
- [ ] **Step 2:** `npx vitest run tests/blocks.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement `src/blocks.ts` to the rules above.
- [ ] **Step 4:** `npx vitest run tests/blocks.test.ts` → PASS.

### Task 2: Text helpers and pin store

**Files:**
- Create: `src/text.ts`, `src/store.ts`
- Test: `tests/text.test.ts`, `tests/store.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // text.ts
  export function cleanLinkText(s: string): string;
  export function toPlainText(md: string): string;
  export function findSnippet(haystack: string, needle: string): { start: number; end: number } | null;
  export function shortLabel(s: string, max?: number): string; // default max 40
  // store.ts
  export interface Pin { path: string; subpath: string; words: string; label: string }
  export interface LinkPinData { pin: Pin | null; words: Record<string, Record<string, string>> } // path -> subpath -> words
  export class PinStore {
    constructor(data: Partial<LinkPinData> | null, save: (d: LinkPinData) => Promise<void>);
    get pin(): Pin | null;
    setPin(pin: Pin): Promise<void>;   // also stores words[path][subpath] when pin.words is non-empty
    clearPin(): Promise<void>;
    wordsFor(path: string, subpath: string): string | undefined; // exact subpath, then case-insensitive
    renamePath(oldPath: string, newPath: string): Promise<void>; // the file itself and anything under oldPath + "/"
  }
  ```

- [ ] **Step 1: Write the failing tests:**
  - `cleanLinkText("see [[Note|Shown]] and [[Other]] and [t](http://x)")` → `"see Shown and Other and t"`.
  - `cleanLinkText("a\nb | c ]d[ ^abc123")` → `"a b c d"`.
  - `toPlainText("**bold** and *it* and __u__ and _i_ ==m== ~~s~~ `c`")` → `"bold and it and u and i m s c"`.
  - `toPlainText("- [ ] task [[N|Shown]] ![[img.png]] ^abc123")` → `"task Shown"`; `toPlainText("> quoted")` → `"quoted"`; `toPlainText("## Head")` → `"Head"`.
  - `findSnippet("one two three", "two")` → `{start:4,end:7}`.
  - `findSnippet("one two\n  three", "two three")` → `{start:4,end:15}` (whitespace runs in the needle match zero or more whitespace characters).
  - `findSnippet("abc", "zzz")` → `null`; `findSnippet("a.b", "a.b")` matches literally; `findSnippet("axb", "a.b")` → `null`.
  - `shortLabel("word ".repeat(20))` is at most 41 characters and ends with `…`; `shortLabel("short")` → `"short"`.
  - `PinStore`: `setPin({path:"A.md",subpath:"#^x1",words:"hi",label:"hi"})` calls `save` with the pin and `words["A.md"]["#^x1"] === "hi"`; empty `words` does not overwrite stored words.
  - `wordsFor("A.md", "#my head")` finds a stored `"#My Head"`.
  - `renamePath("A.md","B.md")` moves the words and updates `pin.path`; `renamePath("dir","new")` moves `"dir/C.md"` to `"new/C.md"` and leaves `"dir2/D.md"` alone.
  - The constructor with `null` gives `pin === null`.
- [ ] **Step 2:** `npx vitest run tests/text.test.ts tests/store.test.ts` → FAIL.
- [ ] **Step 3:** Implement. For `findSnippet`, try an exact `indexOf` first. Otherwise split the needle on `/\s+/`, regex-escape each part, join with `\s*`, and return the first match.
- [ ] **Step 4:** Same command → PASS.

### Task 3: Highlighting

**Files:**
- Create: `src/flash.ts`, `css/linkpin.css`
- Test: `tests/flash.test.ts`

**Interfaces:**
- Consumes: `findSnippet` from `src/text.ts` (Task 2).
- Produces:
  ```ts
  export const flashField: StateField<DecorationSet>;            // register via plugin.registerEditorExtension
  export const setFlash: StateEffectType<{ from: number; to: number } | null>; // null clears
  export function flashEditorRange(cm: EditorView, from: number, to: number, ms?: number): void; // default 4000
  export function flashTextInElement(root: HTMLElement, plain: string, ms?: number): boolean; // reading view; false if not found or CSS.highlights missing
  ```

- [ ] **Step 1: Write the failing test** `tests/flash.test.ts`, using `EditorState` from `@codemirror/state` with `extensions: [flashField]`:
  - After `setFlash.of({from:0,to:3})`, the field holds one range 0..3.
  - After `setFlash.of(null)`, it holds none.
  - A transaction with `changes` (doc edit) clears it.
- [ ] **Step 2:** `npx vitest run tests/flash.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
  - `flashField` builds `Decoration.mark({ class: "linkpin-flash" })` and provides `EditorView.decorations`.
  - `flashEditorRange` dispatches `setFlash`, then clears after `ms` in a `setTimeout` (try/catch in case the view was destroyed).
  - `flashTextInElement` walks text nodes with a `TreeWalker`, joins them while recording node start offsets, uses `findSnippet`, builds a `Range`, sets `CSS.highlights.set("linkpin-flash", new Highlight(range))`, and deletes it after `ms`.
  - CSS:
    - `.linkpin-flash` uses `var(--text-highlight-bg)` with a 4 s keyframe fade (solid until about 60%, then transparent).
    - `::highlight(linkpin-flash) { background-color: var(--text-highlight-bg); }`
    - `.linkpin-status { cursor: pointer; }`
- [ ] **Step 4:** Same command → PASS.

### Task 4: Plugin wiring

**Files:**
- Create: `src/main.ts`

**Interfaces:**
- Consumes: everything above. From `obsidian`: `Plugin`, `MarkdownView`, `Editor`, `Menu`, `Notice`, `TFile`, `setIcon`, `resolveSubpath`, `stripHeadingForLink`.

Behaviour:
- **onload.** `new PinStore(await this.loadData(), (d) => this.saveData(d))`. Then:
  - `registerEditorExtension([flashField])`.
  - Status bar item with class `linkpin-status`.
  - Commands `pin-selection` ("Pin selection as link target") and `link-to-pin` ("Link selection to pinned text"), both `editorCallback`.
  - `editor-menu` items with the same titles. Pin always shows; link shows only when a pin exists. Icons `pin` and `link`.
  - `vault.on("rename")` → `store.renamePath` and refresh the status bar.
  - The setEphemeralState wrapper.
- **pin(editor, view).**
  - `lines = editor.getValue().split("\n")`. `from`/`to` = the ordered `editor.listSelections()[0]`. `block = findBlock(lines, from.line)`.
  - `null` → Notice "Put the cursor in a paragraph to pin it". `frontmatter` → Notice "Properties can't be pinned".
  - Heading: `subpath = "#" + stripHeadingForLink(block.headingText)`.
  - Otherwise: `id = existingBlockId(...) ?? newBlockId(editor.getValue())`. For a new ID, insert `planTag` with `editor.replaceRange`, then restore the original selection with `editor.setSelection`. `subpath = "#^" + id`.
  - `words` = the selection clipped to the end of `block.endLine`, trimmed (empty when nothing is selected).
  - `label = shortLabel(toPlainText(words || lines.slice(block.startLine, block.endLine + 1).join(" ")))`.
  - `store.setPin`, refresh the status bar, Notice `Pinned “<label>”`.
- **link(editor, view).**
  - No pin → Notice "Nothing pinned yet".
  - Look up the pinned file with `vault.getAbstractFileByPath`. If missing → Notice "The pinned note no longer exists", then `clearPin`.
  - `alias = cleanLinkText(editor.getSelection()) || cleanLinkText(pin.words) || pin.label`.
  - `editor.replaceSelection(app.fileManager.generateMarkdownLink(file, view.file.path, pin.subpath, alias))`.
- **Status bar.** Hidden with no pin. Otherwise a `link` icon and `“<label>”`, tooltip `Pinned link target in <basename>`. A click opens a `Menu` with "Go to pinned text" (`workspace.openLinkText(pin.path + pin.subpath, "")`) and "Clear pin".
- **Arrival.**
  - Save `const orig = MarkdownView.prototype.setEphemeralState`. Replace it with a function that calls `orig.call(this, state)`, then in try/catch calls `plugin.onArrive(this, state.subpath)` when `state?.subpath` and `this.file` are set. Restore it in `this.register(...)`.
  - `onArrive`: `words = store.wordsFor(view.file.path, subpath)`; none → return. After `setTimeout(150)`:
    - **Source mode** (`view.getMode() === "source"`): `res = resolveSubpath(metadataCache.getFileCache(file), subpath)`; null → return. The window is lines `res.start.line` to `res.end?.line ?? res.start.line`, read from `view.editor`. `findSnippet(windowText, words)`, convert to offsets with `editor.posToOffset` from the window's first line, then `flashEditorRange((view.editor as any).cm, from, to)`.
    - **Preview mode:** `root = view.previewMode.containerEl`. `flashTextInElement(root.querySelector(".is-flashing") ?? root, toPlainText(words))`. If that fails and a `.is-flashing` element was used, retry on `root`.

- [ ] **Step 1:** Write `src/main.ts`.
- [ ] **Step 2:** `npm run build` → no TypeScript errors; `main.js` and `styles.css` produced.

### Task 5: End-to-end check, docs, install

**Files:**
- Create: `README.md`, `logo.svg`
- Modify: `../README.md` (add the LinkPin row, alphabetical)

- [ ] **Step 1:** Run every test with `npm test` → all pass.
- [ ] **Step 2:** In a throwaway vault in a second test Obsidian (own `--user-data-dir`, debug port 9333, copied 1.15.1 asar), check with real CDP mouse events:
  - Pin words in a paragraph via the right-click menu, then link from another note. The link text is right, and `metadataCache` resolves `#^id`.
  - Clicking the link in Live Preview highlights the words (a `.linkpin-flash` element exists), and in reading view `CSS.highlights.has("linkpin-flash")`.
  - Pinning a table, a code block and a heading each gives a link that resolves.
  - Pinning twice quickly in one note puts both tags on the right lines.
  - Renaming the note keeps the highlight working.
- [ ] **Step 3:** Write the plugin README (what it does, the three steps, the `^id` note, setting hotkeys) and a simple `logo.svg` in the style of the other plugin logos. Add the row to the root README.
- [ ] **Step 4:** Copy `main.js`, `manifest.json` and `styles.css` to `Documents/SyncedMain/.obsidian/plugins/linkpin/`.
- [ ] **Step 5:** Commit on `main` (`LinkPin 0.1.0: pin text and link to it`) and push. Check the message with `git log -1 --format=%B`.
