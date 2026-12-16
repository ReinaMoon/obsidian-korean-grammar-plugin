# MoonKata Korean Spellchecker

English | [한국어](README.ko.md)

Check Korean spelling and spacing in long-form notes, chapter by chapter. MoonKata splits long Markdown notes into chunks automatically, checks them in bulk, and shows the results with inline wavy underlines in the editor, a per-file summary for whole folders, punctuation unification, and automatic backups before bulk changes.

The interface is available in Korean, English, German, Japanese, and Simplified Chinese. By default it follows your Obsidian language, and you can change it in the plugin settings. The checker itself always checks Korean text.

☕ You can support this plugin on [Buy Me a Coffee](https://buymeacoffee.com/moonju). (Optional)

## Preview

### Inline wavy underlines in the editor
![Spellcheck with inline underlines](screenshots/screenshot-1.png)

### Folder check with per-file summary
![Folder check summary](screenshots/screenshot-2.png)

## Features

- **Check a note, a selection, or a whole folder**: Right-click a `.md` file to open it in the sidebar, or right-click a folder or multiple selected files to check them in bulk.
- **Per-file error summary**: Folder checks show error counts per file; click a file to jump straight to that note.
- **Inline wavy underlines**: Spelling (red), spacing (green), and context (orange) errors are underlined directly in the editor.
- **Apply or ignore fixes in place**: Applying or ignoring a fix keeps your scroll position in the sidebar list.
- **Exception dictionaries**: Keep a global dictionary for proper nouns and terms across your whole vault, and connect per-note dictionary files from the sidebar. Individual words can also be added from a result card.
- **Punctuation unification (optional)**: Normalize dialogue double quotes (`“ ”` / `"`), thought single quotes (`‘ ’` / `'`), and ellipses (`……` / `…` / `...`) in one pass.
- **Automatic backup**: Before "Apply all" or punctuation unification, the original note is saved to a backup folder in your vault.
- **Obsidian spellcheck toggle**: Switch Obsidian's built-in spellcheck on or off from the sidebar, independently of MoonKata's underlines.

## Exception dictionaries

Exception dictionaries are `.md` files by default: write one word or phrase per line, and Markdown formatting such as headings, list markers, bold, links, and code is ignored. `.txt`, `.csv`, and `.json` (an array of strings) files are also supported and are re-read when you run a check. A new dictionary is created next to an already-connected dictionary if there is one, otherwise in the current note's folder. Pressing "Add exception dictionary" again opens the connected file, or a combined list if several are connected. Edits to a connected dictionary take effect immediately. A dictionary word also matches when a Korean particle or ending follows it, so it does not need to match the whole flagged phrase exactly.

## Installation

### From Community plugins (recommended)

1. In Obsidian, open **Settings → Community plugins**. If restricted mode is on, turn it off.
2. Next to **Community plugins**, select **Browse**.
3. Search for `MoonKata Korean Spellchecker` and select it.
4. Select **Install**, then **Enable**.

### Manual installation

1. Put the `moonkata-speller` folder containing `manifest.json`, `main.js`, and `styles.css` into your vault at `.obsidian/plugins/moonkata-speller/`.
2. In Obsidian, go to **Settings → Community plugins**, turn off restricted mode, refresh, and enable **MoonKata Korean Spellchecker**.

### Build from source

```bash
npm install
npm run build
```

Copy the generated `main.js`, `manifest.json`, and `styles.css` into `.obsidian/plugins/moonkata-speller/` in your vault.

## External services and privacy

- When you run a check, the note, folder, or selected text being checked is sent in chunks to the Daum spellchecker (`dic.daum.net`), and the results are shown in Obsidian.
- Nothing is sent when you do not run a check.
- Settings and exception dictionaries are stored inside your vault, as are automatic backup files.
- The support link opens Buy Me a Coffee in your browser.

## License

MIT
