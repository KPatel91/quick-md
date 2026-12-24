# Quick MD

A fast, minimalist Markdown reader for macOS and Windows. Point it at a folder and read.

- **Tiny and quick.** Rust backend, the system web view for rendering, no bundled browser. The app is a few megabytes and opens instantly.
- **Reads, doesn't edit.** No toolbar, no modes. Just your notes, typeset.
- **Folder-aware.** A collapsible sidebar lists every `.md` file in the folder tree. Files update live when they change on disk.
- **Rename-aware.** Rename or move the file you're reading and the app follows it to its new name and location.
- **Open Recent.** File → Open Recent remembers your last ten folders.
- **Right-click in the sidebar** to reveal any file or folder in Finder or File Explorer.
- **Sortable sidebar.** Toggle the sidebar between name order and newest-modified first. Folders always stay on top.
- **Folder search.** ⌘F searches every file in the folder. The results open with a count of matches and files; pick a hit and it opens the file at that exact line with the match highlighted. The folder listing is cached until something on disk changes, so repeat searches stay fast.
- **Section bar.** A small bar at the top of the reading column shows where you are: the chain of open headings down to the section currently in view. Click it to expand the document's full outline and jump to any section; ⌘⇧O does the same from the keyboard. Esc or a click elsewhere closes it.
- **Picks up where you left off.** Each document's scroll position is remembered per folder, so reopening lands you mid-read, not at the top.
- **GitHub-flavoured Markdown.** Tables, task lists, footnotes, strikethrough, alerts, autolinks, front matter.
- **Code and diagrams.** Syntax highlighting is done in Rust at render time. Mermaid diagrams render in place.
- **Light and dark.** Follows the system appearance.
- **Reading progress.** A small pill in the corner shows how far through the document you are, plus an estimate of the minutes left (prose words at about 220 a minute; hover the pill for the exact word count).

## Build and run

You need Xcode (or just the Command Line Tools), Rust, and Node.

```bash
# one-time
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
npm install

# run in development
npm run dev

# build the .app
npm run build
```

The built app lands in `src-tauri/target/release/bundle/macos/Quick MD.app`. Drag it to Applications.

No Apple developer account is needed to build and run it on your own Mac. If you share the built app with someone else, they will need to right-click it and choose Open the first time, because it isn't notarised.

### Windows

The Windows version is a portable `Quick MD.exe`: no installer, just unzip and run. The [Windows build](.github/workflows/windows.yml) workflow builds it on GitHub; open a run and download `quick-md-windows-portable` from its artifacts. To build it on a Windows PC instead, install Rust, Node and the Visual Studio C++ build tools, then:

```bash
npm ci
npm run build -- --no-bundle
```

That leaves `quick-md.exe` in `src-tauri/target/release`.

- It needs the WebView2 runtime, which comes with Windows 11 and most Windows 10 PCs.
- It isn't signed, so SmartScreen may warn the first time. Choose More info, then Run anyway.
- To open `.md` files with it, use Open with in File Explorer and pick the exe.
- The recent folders list and preferences are kept in your Windows profile, not beside the exe.

## Using it

On Windows, use Ctrl for ⌘, Shift for ⇧ and Alt for ⌥.

| Action | Shortcut |
|---|---|
| Open folder | ⌘ O (or File → Open Recent) |
| Search the whole folder | ⌘ F |
| Open the document outline | ⌘ ⇧ O |
| Toggle sidebar | ⌘ ⇧ L |
| Next / previous file | ⌥ ↓ / ⌥ ↑ |
| Zoom in / out / reset | ⌘ + / ⌘ − / ⌘ 0 |
| Reload | ⌘ R |
| Clear search highlights, close the outline | Esc |

Drag the sidebar's right edge to resize it; double-click the edge to reset. You can also drop a folder or a `.md` file onto the window, or launch it from the terminal:

```bash
open -a "Quick MD" --args ~/notes
```

The last folder you opened reopens on launch.

## How it works

```
ui/            static HTML, CSS and JS (no framework, no bundler)
src-tauri/     Rust: folder walking, Markdown rendering, file watching,
               folder search and rename recovery
sample/        fixtures that exercise every supported feature
```

Markdown is parsed by [comrak](https://github.com/kivikakk/comrak) and code is highlighted by [syntect](https://github.com/trishume/syntect), both in Rust. The webview only receives finished HTML. [Mermaid](https://mermaid.js.org) is the one bundled JavaScript library and is loaded only when a document contains a diagram.

To debug the renderer without opening a window:

```bash
./src-tauri/target/debug/quick-md --render sample/guides/code.md
```

## Licence

MIT
