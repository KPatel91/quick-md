use crate::{menu, recents, render, tree, watcher, AppState};
use file_id::{get_file_id, FileId};
use serde::Serialize;
use std::sync::atomic::Ordering;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")] // the front-end reads `openFile`
pub struct Folder {
    pub root: PathBuf,
    pub tree: Vec<tree::Node>,
    /// A specific document to show first (set when a file was opened directly).
    pub open_file: Option<PathBuf>,
}

#[derive(Serialize)]
pub struct Hit {
    pub path: PathBuf,
    pub line: usize,
    pub text: String,
}

#[derive(Serialize)]
pub struct Doc {
    pub html: String,
    pub title: String,
    /// Prose word count, for the reading-time estimate.
    pub words: usize,
}

/// Identity of the document that was read most recently, kept so a file that
/// disappears (rename/move) can be found again under its new name.
#[derive(Clone)]
pub struct DocMeta {
    pub path: PathBuf,
    /// Volume and file number (device and inode on macOS, file index on
    /// Windows): a rename or move within a volume keeps both.
    pub id: FileId,
    /// Size and content hash, to confirm a candidate is really the same file.
    pub size: u64,
    pub hash: u64,
}

/// FNV-1a over the document's bytes, stable across processes.
pub fn content_hash(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// Canonicalise `path`. Windows returns `\\?\C:\…` and `\\?\UNC\server\…`,
/// which Explorer rejects and which don't match the paths the watcher and the
/// drag-and-drop events report, so those are turned back into the usual form
/// where that is safe.
fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    let abs = dunce::canonicalize(path)?;
    #[cfg(windows)]
    if let Some(rest) = abs.to_str().and_then(|s| s.strip_prefix(r"\\?\UNC\")) {
        // Longer than MAX_PATH: only the verbatim form works.
        if rest.len() < 250 {
            return Ok(PathBuf::from(format!(r"\\{rest}")));
        }
    }
    Ok(abs)
}

/// Set `path` as the active root: scope the asset protocol to it, start
/// watching it, remember it, and return its tree.
fn activate(app: &AppHandle, state: &AppState, path: PathBuf) -> Result<Folder, String> {
    let root = canonical(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !root.is_dir() {
        return Err(format!("{} is not a folder", root.display()));
    }
    app.asset_protocol_scope()
        .allow_directory(&root, true)
        .map_err(|e| e.to_string())?;

    let handle = watcher::watch(app.clone(), &root)?;
    *state.watcher.lock().unwrap() = Some(handle);
    *state.root.lock().unwrap() = Some(root.clone());
    recents::remember(app, &root);
    menu::refresh(app);

    let tree = tree::build(&root);
    *state.tree_cache.lock().unwrap() = Some(tree.clone());
    Ok(Folder { root, tree, open_file: None })
}

/// Open a folder, or a Markdown file via its parent folder with the file selected.
fn open_target(app: &AppHandle, state: &AppState, target: PathBuf) -> Result<Folder, String> {
    if target.is_file() && tree::is_markdown(&target) {
        let file = canonical(&target).map_err(|e| format!("{}: {e}", target.display()))?;
        let parent = file.parent().ok_or("file has no parent folder")?.to_path_buf();
        let mut folder = activate(app, state, parent)?;
        folder.open_file = Some(file);
        Ok(folder)
    } else if target.is_dir() {
        activate(app, state, target)
    } else {
        Err(format!("{} is not a folder or Markdown file", target.display()))
    }
}

/// macOS "open" events: files or folders dropped on the Dock icon, or opened
/// from Finder. If the page is already running, tell it; otherwise park the
/// result for `startup` to pick up.
#[cfg(target_os = "macos")]
pub fn handle_opened(app: &AppHandle, urls: Vec<tauri::Url>) {
    use tauri::Emitter;
    let state = app.state::<AppState>();
    let Some(path) = urls.iter().find_map(|u| u.to_file_path().ok()) else { return };
    match open_target(app, &state, path) {
        Ok(folder) => {
            if state.ready.load(Ordering::SeqCst) {
                let _ = app.emit("open-external", &folder);
            } else {
                *state.launch.lock().unwrap() = Some(folder);
            }
        }
        Err(e) => {
            let _ = app.emit("open-error", e);
        }
    }
}

/// Called once by the front-end on load. Shows whatever the app was launched
/// with (Dock drop, Finder, command line), else the last folder used.
#[tauri::command]
pub fn startup(app: AppHandle, state: State<'_, AppState>) -> Result<Option<Folder>, String> {
    state.ready.store(true, Ordering::SeqCst);
    if let Some(folder) = state.launch.lock().unwrap().take() {
        return Ok(Some(folder));
    }
    let from_args = std::env::args_os().nth(1).map(PathBuf::from);
    if let Some(target) = from_args.filter(|p| p.is_dir() || tree::is_markdown(p)) {
        return open_target(&app, &state, target).map(Some);
    }
    match recents::last(&app) {
        Some(root) => activate(&app, &state, root).map(Some),
        None => Ok(None),
    }
}

#[tauri::command]
pub fn open_folder(app: AppHandle, state: State<'_, AppState>, path: PathBuf) -> Result<Folder, String> {
    let result = activate(&app, &state, path.clone());
    if result.is_err() {
        // A recent folder that was moved or deleted: drop it from the menu.
        recents::forget(&app, &path);
        menu::refresh(&app);
    }
    result
}

#[tauri::command]
pub fn get_tree(state: State<'_, AppState>) -> Result<Vec<tree::Node>, String> {
    cached_tree(&state)
}

#[tauri::command]
pub fn read_doc(state: State<'_, AppState>, path: PathBuf) -> Result<Doc, String> {
    let root = state.root.lock().unwrap().clone().ok_or("no folder open")?;
    let abs = canonical(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    // Compared in the raw canonical form: `canonical` may shorten one of the
    // two and not the other when a path is very long.
    let raw = |p: &Path| fs::canonicalize(p).map_err(|e| format!("{}: {e}", p.display()));
    if !raw(&abs)?.starts_with(raw(&root)?) {
        return Err("path is outside the open folder".into());
    }
    let source = fs::read_to_string(&abs).map_err(|e| e.to_string())?;

    // Remember the file's identity so it can be found again if it is renamed
    // or moved (see `find_renamed`).
    if let Ok(meta) = doc_meta(&abs, &source) {
        *state.doc_meta.lock().unwrap() = Some(meta);
    }

    let dir = abs.parent().unwrap_or(&root);
    let title = render::first_h1(&source)
        .or_else(|| abs.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_default();
    Ok(Doc { html: render::to_html(&source, dir), title, words: render::count_words(&source) })
}

const MAX_HITS: usize = 400;
const MAX_HITS_PER_FILE: usize = 40;
const SNIPPET_LEN: usize = 160;

fn doc_meta(path: &Path, source: &str) -> std::io::Result<DocMeta> {
    Ok(DocMeta {
        path: path.to_path_buf(),
        id: get_file_id(path)?,
        size: fs::metadata(path)?.len(),
        hash: content_hash(source),
    })
}

/// The open folder's tree, walked once and reused until the watcher reports a
/// change (which clears it).
fn cached_tree(state: &AppState) -> Result<Vec<tree::Node>, String> {
    let root = state.root.lock().unwrap().clone().ok_or("no folder open")?;
    let mut guard = state.tree_cache.lock().unwrap();
    let tree = guard.get_or_insert_with(|| tree::build(&root));
    Ok(tree.clone())
}

/// Every Markdown file in the open folder, in tree order.
fn cached_files(state: &AppState) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    tree::flatten_files(&cached_tree(state)?, &mut files);
    Ok(files)
}

/// Case-insensitive substring search across every Markdown file in the open
/// folder. Returns one hit per matching line, in tree order. Runs off the main
/// thread so a big folder never blocks the UI.
#[tauri::command]
pub async fn search(state: State<'_, AppState>, query: String) -> Result<Vec<Hit>, String> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let files = cached_files(&state)?;

    let mut hits = Vec::new();
    'files: for path in files {
        let Ok(source) = fs::read_to_string(&path) else { continue };
        let mut in_file = 0;
        for (i, line) in source.lines().enumerate() {
            let lower = line.to_lowercase();
            if let Some(pos) = lower.find(&needle) {
                hits.push(Hit { path: path.clone(), line: i + 1, text: snippet(line, pos, needle.len()) });
                in_file += 1;
                if hits.len() >= MAX_HITS {
                    break 'files;
                }
                if in_file >= MAX_HITS_PER_FILE {
                    break;
                }
            }
        }
    }
    Ok(hits)
}

/// A window of the line around the match, trimmed and char-boundary safe.
fn snippet(line: &str, byte_pos: usize, needle_len: usize) -> String {
    let trimmed = line.trim();
    if trimmed.chars().count() <= SNIPPET_LEN {
        return trimmed.to_string();
    }
    let lead = line.len() - line.trim_start().len();
    let pos = byte_pos.saturating_sub(lead);
    let chars: Vec<char> = trimmed.chars().collect();
    let char_pos = trimmed[..pos.min(trimmed.len())].chars().count();
    let start = char_pos.saturating_sub(SNIPPET_LEN / 3);
    let end = (start + SNIPPET_LEN).min(chars.len());
    let mut out = String::new();
    if start > 0 { out.push('…'); }
    out.extend(&chars[start..end]);
    if end < chars.len() { out.push('…'); }
    let _ = needle_len;
    out
}

/// Find where a vanished document went, if it was renamed or moved: the file
/// in the tree with the same file ID as the one last read. A rename or move
/// within a volume keeps the ID, so this is exact and costs a metadata call
/// per file; a deleted file is never confused with a copy of it.
///
/// File IDs can be reused after a delete, so a match is confirmed against
/// size and content. Hard links give one ID several paths; that is
/// inconclusive, so nothing is reported.
fn find_successor(expected: &DocMeta, files: &[PathBuf]) -> Option<PathBuf> {
    let mut found: Option<PathBuf> = None;
    for file in files {
        if *file == expected.path {
            continue;
        }
        let Ok(meta) = fs::metadata(file) else { continue };
        if meta.len() != expected.size || get_file_id(file).ok().as_ref() != Some(&expected.id) {
            continue;
        }
        let Ok(source) = fs::read_to_string(file) else { continue };
        if content_hash(&source) != expected.hash {
            continue;
        }
        if found.is_some() {
            return None;
        }
        found = Some(file.clone());
    }
    found
}

/// Ask where the open document went after it vanished from the tree. Returns
/// the new path when a confident match exists.
#[tauri::command]
pub async fn find_renamed(
    state: State<'_, AppState>,
    path: PathBuf,
) -> Result<Option<PathBuf>, String> {
    // Still there? Then this wasn't a rename after all.
    if fs::metadata(&path).map(|m| m.is_file()).unwrap_or(false) {
        return Ok(None);
    }
    let expected = state
        .doc_meta
        .lock()
        .unwrap()
        .clone()
        .filter(|meta| meta.path == path);
    match expected {
        Some(meta) => Ok(find_successor(&meta, &cached_files(&state)?)),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_serializes_open_file_in_camel_case() {
        let folder = Folder { root: "/r".into(), tree: vec![], open_file: Some("/r/a.md".into()) };
        let v = serde_json::to_value(&folder).unwrap();
        assert_eq!(v["openFile"], "/r/a.md");
        assert!(v.get("open_file").is_none());
    }

    #[test]
    fn canonical_paths_have_no_verbatim_prefix() {
        let dir = tmp_dir("canonical");
        write(dir.join("a.md"), "x").unwrap();
        let file = canonical(&dir.join("a.md")).unwrap();
        assert!(!file.to_string_lossy().starts_with(r"\\?\"), "{}", file.display());
        assert!(file.starts_with(canonical(&dir).unwrap()));
    }

    #[test]
    fn finds_renamed_and_moved_files_by_identity() {
        let dir = tmp_dir("rename-ok");
        write(dir.join("notes.md"), "The original content.\n").unwrap();
        let meta = meta_of(&dir.join("notes.md"));

        // A move keeps the inode, so the file is found under any name anywhere.
        create_dir_all(dir.join("a b c")).unwrap();
        let moved = dir.join("a b c/anywhere.md");
        fs::rename(dir.join("notes.md"), &moved).unwrap();
        assert_eq!(find_successor(&meta, &[moved.clone()]), Some(moved.clone()));

        // Renaming in place works the same way, with the name unknown to us.
        let meta = meta_of(&moved);
        let renamed = dir.join("better-name.md");
        fs::rename(&moved, &renamed).unwrap();
        assert_eq!(find_successor(&meta, &[renamed.clone()]), Some(renamed));
    }

    #[test]
    fn deleted_copies_and_edited_or_linked_files_have_no_successor() {
        let dir = tmp_dir("rename-none");
        let twin = "twin content\n";
        write(dir.join("a.md"), twin).unwrap();
        let meta = meta_of(&dir.join("a.md"));

        // A byte-identical copy elsewhere is a different file: deleting the
        // open one must not "follow" it to the copy.
        let copy = dir.join("copy.md");
        write(&copy, twin).unwrap();
        fs::remove_file(dir.join("a.md")).unwrap();
        assert_eq!(find_successor(&meta, &[copy.clone()]), None);

        // Same inode but changed content (a reused inode, or an edit in the
        // rename window) is not trusted.
        write(dir.join("a.md"), twin).unwrap();
        let meta = meta_of(&dir.join("a.md"));
        let renamed = dir.join("b.md");
        fs::rename(dir.join("a.md"), &renamed).unwrap();
        write(&renamed, "twin content!\n").unwrap();
        assert_eq!(find_successor(&meta, &[renamed.clone()]), None);

        // Hard links: one inode, two surviving paths, so the answer is a guess.
        write(dir.join("a.md"), twin).unwrap();
        let meta = meta_of(&dir.join("a.md"));
        let l1 = dir.join("link1.md");
        let l2 = dir.join("link2.md");
        fs::hard_link(dir.join("a.md"), &l1).unwrap();
        fs::hard_link(dir.join("a.md"), &l2).unwrap();
        fs::remove_file(dir.join("a.md")).unwrap();
        assert_eq!(find_successor(&meta, &[l1.clone(), l2.clone()]), None);
        // ...but a single surviving link is unambiguous.
        fs::remove_file(&l2).unwrap();
        assert_eq!(find_successor(&meta, &[l1.clone()]), Some(l1));
    }

    // ---- fixtures ----------------------------------------------------------
    use std::fs::{create_dir_all, write};

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("quickmd-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        create_dir_all(&dir).unwrap();
        dir
    }

    fn meta_of(path: &PathBuf) -> DocMeta {
        let source = fs::read_to_string(path).unwrap();
        doc_meta(path, &source).unwrap()
    }
}
