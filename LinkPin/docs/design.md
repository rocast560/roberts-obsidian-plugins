# LinkPin design

Date: 2026-11-28. Status: approved.

## Why

Linking one piece of text to another in Obsidian takes too many steps: type `[[`, pick the note, type `#^`, search for the paragraph, add `|text`. LinkPin makes it work like copy and paste, so notes get linked together more often and the links show up in graph view and backlinks.

## What it does

1. **Pin.** Select text, right-click, choose **Pin as link target** (also a command). LinkPin tags the paragraph that holds the selection with a block ID (`^a1b2c3`), or reuses the tag it already has, and remembers the note, the ID and the exact words. The status bar shows the first few pinned words.
2. **Link.** Select text anywhere, right-click, choose **Link to pinned text** (also a command). The selection becomes a normal Obsidian link to the pinned paragraph, with the selected words as the link text: `[[Note#^a1b2c3|selected words]]`. With nothing selected, the link is inserted at the cursor using the pinned words as its text. The pin stays, so one target can be linked from many places.
3. **Arrive.** Opening one of these links jumps to the paragraph, as Obsidian always does, and LinkPin also highlights the exact pinned words for a few seconds, in both editing view and reading view.

## Goals

- The three steps above, from the editor right-click menu and the command palette.
- Links are plain Obsidian links. Graph view, backlinks, hover preview and rename updates work, and links keep working with the plugin turned off.
- Exact pinned words are highlighted on arrival.

## Non-goals

- Links to an exact character range. Obsidian's link format can't target one, so the link points at the paragraph and the plugin adds the word highlight.
- Highlighting inside hover previews and embeds.
- Mobile.

## Anti-goals

- Links that only work while the plugin is on.
- Losing text. Every change goes through the open editor, so Ctrl+Z undoes it. LinkPin never rewrites a note that isn't open.

## Approaches considered

1. **Block links plus a highlight from the plugin (chosen by the user).** Uses Obsidian's own paragraph links, so they show in the graph and survive without the plugin. Cost: the target paragraph gets a visible `^id` tag in editing view (hidden in reading view).
2. **Heading links.** No tag needed, but it lands on a whole section, too coarse.
3. **Custom link syntax or `obsidian://` links carrying the exact words.** Precise, but not in graph view or backlinks, and dead when the plugin is off. Rejected because it works against the reason for building this.

## Decided by the user

- The pin, link and arrive flow above.
- A visible `^id` tag on the target paragraph is acceptable.
- Highlight the exact pinned words on arrival.

## Calls made while writing this up

- Name **LinkPin**, plugin id `linkpin`, folder `ObsidianCustomPlugins/LinkPin`, TypeScript and esbuild like FlowPath. Installed by copying `main.js`, `manifest.json` and `styles.css` to `SyncedMain/.obsidian/plugins/linkpin`.
- **Which block.** The block that holds the start of the selection, found through the metadata cache (`sections`, `listItems`, `blocks`, `headings`).
  - Paragraph or list item: ` ^id` at the end of its last line.
  - Heading: no tag; link to the heading (`#Heading text`).
  - Code block, table, quote, callout or math block: `^id` on its own line after the block, with a blank line before it.
  - An existing `^id` on the block is reused.
- **Selection across several blocks.** The target is the first block, and the remembered words are the part of the selection inside it.
- **Pin with no selection.** Pins the block under the cursor, with no word highlight.
- **IDs.** 6 characters from `a-z0-9`, unique within the note.
- **Link text.** Built with `app.fileManager.generateMarkdownLink`, so the vault's link settings apply. Newlines become spaces, link syntax inside the selection is reduced to its visible text, and `|`, `[` and `]` are removed.
- **Stored data (`data.json`).** The current pin (path, subpath, words) and a map of `path + subpath` to words for highlighting. Note renames update the map. A later pin inside the same paragraph replaces that paragraph's words, so older links to it highlight the newer words.
- **Highlight.**
  - Hook navigation by wrapping `MarkdownView.prototype.setEphemeralState`, restored when the plugin unloads, and act when the subpath is in the map.
  - Search the block's text for the words: exact match first, then a whitespace-insensitive match.
  - Editing view: a CodeMirror mark decoration (class `linkpin-flash`) that fades out after about 4 seconds and goes away early on an edit.
  - Reading view: the CSS Custom Highlight API over the rendered block, using a plain-text copy of the words with Markdown syntax removed, cleared after about 4 seconds.
  - No match: do nothing extra. Obsidian's own paragraph flash still happens.
- **Status bar.** A link icon and the pinned words, shortened. A click opens a menu with Go to pinned text and Clear pin. Hidden when nothing is pinned.
- **Hotkeys.** Commands have no default hotkeys; they can be set under Settings, Hotkeys.

## Left to the builder

Module layout, CSS details, exact fade timing, and which pure functions get unit tests. At minimum, test block-tag placement, ID uniqueness, link-text cleanup, the word search and the Markdown-to-plain-text step. Check the end-to-end flow in a real test Obsidian with real mouse clicks.
