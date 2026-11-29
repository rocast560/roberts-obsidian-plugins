# LinkPin

Link one piece of text to another with two right-clicks. Pin the words you want to link to, select some text anywhere in the vault, and turn it into a link. Opening the link jumps to the pinned paragraph and highlights the exact words you pinned.

I built it because Obsidian's own way takes too many steps: type `[[`, pick the note, type `#^`, search for the paragraph, add `|text`. With LinkPin it works like copy and paste, so notes actually get linked together.

## How to use it

1. **Pin.** Select the words you want to link to, right-click, and choose **Pin selection as link target**. The status bar shows what is pinned.
2. **Link.** Select the text that should become the link, right-click, and choose **Link selection to pinned text**. It becomes `[[Note#^a1b2c3|the text you selected]]`.
3. **Follow.** Click the link. Obsidian jumps to the paragraph, and LinkPin highlights the pinned words for a few seconds, in both editing view and reading view.

The pin stays until you pin something else, so one target can be linked from many places. With nothing selected, **Link** inserts a link that uses the pinned words as its text. Click the status bar item to jump to the pinned text or clear the pin.

Both actions are also commands. To give them hotkeys, go to Settings, Hotkeys, and search for "LinkPin".

## What it writes into your notes

An Obsidian link can point to a note, a heading, or one block (a paragraph, list item, table and so on), not to a few words. So LinkPin tags the paragraph with a block ID like `^a1b2c3`. That is the same tag Obsidian adds when you link to a block by hand.

- The tag shows in editing view and is hidden in reading view.
- Tables, code blocks, quotes and callouts get the tag on its own line after the block.
- Headings get no tag. The link points to the heading instead.
- If the block already has a tag, LinkPin reuses it.

The links are ordinary Obsidian links. They show in graph view and backlinks, follow renames, and keep working if LinkPin is turned off. Only the word highlight needs the plugin.

Every change goes through the editor, so Ctrl+Z undoes it.

## Limits

- One set of highlighted words per block. If you later pin different words in the same paragraph, older links to it highlight the newer words.
- No highlight in hover previews or embeds.
- Desktop only.

## Build

```
npm install
npm run build
npm test
```

Copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/linkpin/`, then turn LinkPin on under Settings, Community plugins.
