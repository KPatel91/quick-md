// Quick MD front-end. No framework, no bundler: Tauri injects window.__TAURI__.
(() => {
  const { core, event, dialog, opener } = window.__TAURI__;
  const invoke = core.invoke;
  const win = window.__TAURI__.window.getCurrentWindow();

  const $ = (id) => document.getElementById(id);
  const isWindows = /Windows/.test(navigator.userAgent);
  const els = {
    body: document.body,
    tree: $("tree"),
    folderName: $("folder-name"),
    reader: $("reader"),
    content: $("content"),
    empty: $("empty"),
    progress: $("progress"),
    sectionBar: $("section-bar"),
    sectionPill: $("section-pill"),
    sectionLabel: $("section-label"),
    outline: $("outline"),
  };

  const state = {
    root: null,          // absolute path of the open folder
    tree: [],            // nested nodes from Rust
    files: [],           // flattened file paths in display order
    current: null,       // absolute path of the open document
    collapsed: new Set(),// dir paths that are collapsed
    mermaidReady: null,  // Promise once mermaid.min.js is loaded
    sort: "name",        // "name" (A–Z) or "modified" (newest first)
    docTitle: "",        // title of the open document
    docWords: 0,         // prose word count, for the reading-time estimate
  };

  // Back/forward history of opened documents (per folder). Scroll position is
  // not stored here: the resume-reading memory restores it when a doc reopens.
  const nav = { stack: [], index: -1 };

  const prefs = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} },
  };

  // ---------- helpers ----------
  // Paths stay in the platform's own form throughout, so they compare equal to
  // the ones Rust sends.
  const SEP = isWindows ? "\\" : "/";
  const basename = (p) => p.slice(p.lastIndexOf(SEP) + 1);
  function dirname(p) {
    const dir = p.slice(0, Math.max(0, p.lastIndexOf(SEP)));
    return isWindows && /^[a-z]:$/i.test(dir) ? dir + SEP : dir; // "C:" alone isn't the drive's root
  }
  // `dir` with exactly one trailing separator (a drive root already has one).
  const asPrefix = (dir) => (dir.endsWith(SEP) ? dir : dir + SEP);
  const isInside = (p, dir) => p.startsWith(asPrefix(dir));
  const isMarkdown = (p) => /\.(md|markdown|mdown|mkd)$/i.test(p);

  // Resolve a link written in a document. On Windows either slash separates,
  // and the drive or \\server\share part is kept aside so ".." can't remove it.
  function resolvePath(base, rel) {
    let volume = "";
    const rooted = isWindows ? /^[/\\]/.test(rel) : rel.startsWith("/");
    let path = rooted ? rel : base + SEP + rel;
    if (isWindows) {
      const VOLUME = /^(?:[a-z]:|\\\\[^\\]+\\[^\\]+)/i;
      if (/^[a-z]:[/\\]/i.test(rel)) path = rel;
      volume = (VOLUME.exec(path) || VOLUME.exec(base) || [""])[0];
      if (path.startsWith(volume)) path = path.slice(volume.length);
    }
    const parts = path.split(isWindows ? /[/\\]/ : "/");
    const out = [];
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    return volume + SEP + out.join(SEP);
  }

  let toastTimer;
  function toast(msg) {
    let t = $("toast");
    if (!t) { t = document.createElement("div"); t.id = "toast"; document.body.appendChild(t); }
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
  }

  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const isDark = () => darkQuery.matches;

  // ---------- sidebar tree ----------
  function flatten(nodes, out = []) {
    for (const n of nodes) {
      if (n.kind === "dir") flatten(n.children, out);
      else out.push(n.path);
    }
    return out;
  }

  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

  // Folders stay above files. Within each group: A–Z, or newest-modified first
  // (a folder's date is the newest file inside it).
  function sortNodes(nodes) {
    const cmp = state.sort === "modified"
      ? (a, b) => (b.modified - a.modified) || byName(a, b)
      : byName;
    return nodes
      .map((n) => (n.kind === "dir" ? { ...n, children: sortNodes(n.children) } : n))
      .sort((a, b) => (a.kind === "dir" ? 0 : 1) - (b.kind === "dir" ? 0 : 1) || cmp(a, b));
  }

  function renderTree() {
    const sorted = sortNodes(state.tree);
    els.tree.innerHTML = "";
    els.tree.appendChild(buildList(sorted, 0));
    state.files = flatten(sorted);
    highlightCurrent();
  }

  const sortToggle = $("sort-toggle");
  function updateSortButton() {
    const byDate = state.sort === "modified";
    sortToggle.textContent = byDate ? "Newest" : "Name";
    sortToggle.title = byDate
      ? "Sorted by date modified, newest first. Click to sort by name."
      : "Sorted by name. Click to sort by date modified.";
  }
  sortToggle.addEventListener("click", () => {
    state.sort = state.sort === "modified" ? "name" : "modified";
    prefs.set("sort", state.sort);
    updateSortButton();
    renderTree();
  });

  function buildList(nodes, depth) {
    const ul = document.createElement("ul");
    for (const n of nodes) {
      const li = document.createElement("li");
      const row = document.createElement("div");
      row.className = "row " + n.kind;
      row.style.setProperty("--depth", depth);
      row.dataset.path = n.path;
      if (n.kind === "dir") {
        row.innerHTML = `<svg class="chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5l3 3 3-3"/></svg>`;
        if (state.collapsed.has(n.path)) li.classList.add("collapsed");
        row.addEventListener("click", () => {
          li.classList.toggle("collapsed");
          if (li.classList.contains("collapsed")) state.collapsed.add(n.path);
          else state.collapsed.delete(n.path);
          prefs.set("collapsed:" + state.root, [...state.collapsed]);
        });
      } else {
        row.addEventListener("click", () => openDoc(n.path));
      }
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = n.kind === "file" ? n.name.replace(/\.(md|markdown|mdown|mkd)$/i, "") : n.name;
      label.title = n.name;
      row.appendChild(label);
      li.appendChild(row);
      if (n.kind === "dir") li.appendChild(buildList(n.children, depth + 1));
      ul.appendChild(li);
    }
    return ul;
  }

  function highlightCurrent() {
    for (const r of els.tree.querySelectorAll(".row.selected")) r.classList.remove("selected");
    if (!state.current) return;
    const row = els.tree.querySelector(`.row.file[data-path="${CSS.escape(state.current)}"]`);
    if (row) {
      row.classList.add("selected");
      // expand ancestors
      let li = row.closest("li");
      while (li) {
        li.classList.remove("collapsed");
        li = li.parentElement?.closest("li");
      }
      row.scrollIntoView({ block: "nearest" });
    }
  }

  // ---------- folder ----------
  function setFolder(folder) {
    saveScroll();
    if (state.root !== folder.root) { nav.stack = []; nav.index = -1; updateNavButtons(); }
    state.root = folder.root;
    state.tree = folder.tree;
    state.collapsed = new Set(prefs.get("collapsed:" + state.root, []));
    els.folderName.textContent = basename(folder.root) || folder.root;
    els.folderName.title = folder.root;
    renderTree();
    prefs.set("lastRoot", state.root);
  }

  // Show a folder returned by Rust; if a specific file was opened, go to it.
  async function showFolder(folder) {
    setFolder(folder);
    if (folder.openFile) await openDoc(folder.openFile);
    else await openInitialDoc();
  }

  async function openFolderPath(path) {
    try {
      const folder = await invoke("open_folder", { path });
      setFolder(folder);
      await openInitialDoc();
    } catch (e) {
      toast(String(e));
    }
  }

  // ⌘O can arrive from both the native menu and the keydown handler; only
  // let one dialog open at a time.
  let picking = false;
  async function pickFolder() {
    if (picking) return;
    picking = true;
    try {
      const dir = await dialog.open({ directory: true, multiple: false, title: "Open Folder" });
      if (dir) await openFolderPath(dir);
    } finally {
      picking = false;
    }
  }

  async function refreshTree() {
    if (!state.root) return;
    try {
      state.tree = await invoke("get_tree");
      renderTree();
    } catch (e) {
      console.error(e);
    }
  }

  async function openInitialDoc() {
    if (!state.files.length) { showEmptyDoc("No Markdown files in this folder."); return; }
    const remembered = prefs.get("lastDoc:" + state.root, null);
    const preferred =
      (remembered && state.files.includes(remembered) && remembered) ||
      state.files.find((p) => /^(readme|index)\.(md|markdown)$/i.test(basename(p)) && dirname(p) === state.root) ||
      state.files[0];
    await openDoc(preferred);
  }

  // ---------- document ----------
  function showEmptyDoc(message) {
    saveScroll();
    state.current = null;
    state.docTitle = "";
    state.docWords = 0;
    els.content.hidden = true;
    els.empty.hidden = false;
    els.sectionBar.hidden = true;
    closeOutline();
    els.empty.querySelector("p").textContent = message || "Open a folder of Markdown files to start reading.";
    highlightCurrent();
    scheduleProgress();
  }

  // Returns true if the document was opened. `history: false` is used by
  // back/forward, which move through the history instead of adding to it.
  async function openDoc(path, { keepScroll = false, anchor = null, line = null, query = null, history = true } = {}) {
    saveScroll();
    pendingRestore = null;
    const scrollTop = els.reader.scrollTop;
    let doc;
    try {
      doc = await invoke("read_doc", { path });
    } catch (e) {
      toast(String(e));
      return false;
    }
    const changed = state.current !== path;
    state.current = path;
    if (history && nav.stack[nav.index] !== path) {
      nav.stack.splice(nav.index + 1); // opening something new drops the forward trail
      nav.stack.push(path);
      nav.index = nav.stack.length - 1;
    }
    updateNavButtons();
    prefs.set("lastDoc:" + state.root, path);
    els.empty.hidden = true;
    els.content.hidden = false;
    els.content.innerHTML = doc.html;
    state.docTitle = doc.title || basename(path);
    state.docWords = doc.words || 0;
    els.progress.title = state.docWords ? `${state.docWords.toLocaleString()} words` : "";
    win.setTitle(state.docTitle).catch(() => {});
    highlightCurrent();
    collectOutline();
    renderMermaid();

    if (line) {
      jumpToLine(line, query);
    } else if (anchor) {
      scrollToAnchor(anchor);
    } else if (keepScroll && !changed) {
      els.reader.scrollTop = scrollTop;
    } else if (changed) {
      restoreScroll(path); // resume where you left off, or start at the top
    } else {
      els.reader.scrollTop = scrollTop;
    }
    scheduleProgress();
    return true;
  }

  // ---------- back / forward ----------
  const backBtn = $("nav-back"), forwardBtn = $("nav-forward");
  function updateNavButtons() {
    backBtn.disabled = nav.index <= 0;
    forwardBtn.disabled = nav.index >= nav.stack.length - 1;
  }

  async function goHistory(delta) {
    let target = nav.index + delta;
    while (target >= 0 && target < nav.stack.length) {
      // History entries open without adding to it; the reader resumes where
      // you left off in that document.
      if (await openDoc(nav.stack[target], { history: false })) { nav.index = target; updateNavButtons(); return; }
      // File is gone: drop the entry and try the next one in that direction.
      nav.stack.splice(target, 1);
      if (delta < 0) { target--; nav.index--; }
    }
    updateNavButtons();
  }
  backBtn.addEventListener("click", () => goHistory(-1));
  forwardBtn.addEventListener("click", () => goHistory(1));
  // Mouse back/forward buttons.
  window.addEventListener("mouseup", (e) => {
    if (e.button === 3) { e.preventDefault(); goHistory(-1); }
    else if (e.button === 4) { e.preventDefault(); goHistory(1); }
  });

  function scrollToAnchor(id) {
    const target = document.getElementById(id) || document.getElementById(decodeURIComponent(id));
    if (target) {
      const top = target.getBoundingClientRect().top - els.reader.getBoundingClientRect().top + els.reader.scrollTop - 64;
      els.reader.scrollTo({ top, behavior: "smooth" });
    }
  }

  function stepDoc(delta) {
    if (!state.files.length) return;
    const i = state.files.indexOf(state.current);
    const next = i === -1 ? 0 : Math.min(state.files.length - 1, Math.max(0, i + delta));
    if (state.files[next] !== state.current) openDoc(state.files[next]);
  }

  // ---------- mermaid ----------
  function loadMermaid() {
    if (!state.mermaidReady) {
      state.mermaidReady = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = "vendor/mermaid.min.js";
        s.onload = () => resolve(window.mermaid);
        s.onerror = () => reject(new Error("Failed to load Mermaid"));
        document.head.appendChild(s);
      });
    }
    return state.mermaidReady;
  }

  async function renderMermaid() {
    const nodes = els.content.querySelectorAll("pre.mermaid");
    if (!nodes.length) return;
    try {
      const mermaid = await loadMermaid();
      mermaid.initialize({
        startOnLoad: false,
        theme: isDark() ? "dark" : "neutral",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif",
      });
      await mermaid.run({ nodes: [...nodes] });
    } catch (e) {
      console.error(e);
    }
  }

  darkQuery.addEventListener("change", () => {
    if (state.current && els.content.querySelector("pre.mermaid")) {
      openDoc(state.current, { keepScroll: true });
    }
  });

  // ---------- section bar (current section + expandable outline) ----------
  const SECTION_SCROLL_OFFSET = 100; // a heading is "current" once it passes this
  const outline = { items: [], tops: [], measured: -1, current: -1 };
  let outlineOpen = false;

  function collectOutline() {
    outline.items = [...els.content.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((h) => ({
      el: h, level: +h.tagName[1], text: h.textContent.trim(), id: h.id,
    }));
    outline.tops = [];
    outline.measured = -1;
    outline.current = -1;
    closeOutline();
    rebuildSectionBar();
    updateOutline();
  }

  // Cache each heading's offset within the document. Re-done whenever the
  // content height changes (images and diagrams loading shift everything).
  function measureOutline() {
    const base = els.reader.getBoundingClientRect().top;
    outline.tops = outline.items.map(({ el }) =>
      el.getBoundingClientRect().top - base + els.reader.scrollTop);
    outline.measured = els.content.scrollHeight;
  }

  function updateOutline() {
    if (!state.current || !outline.items.length) { rebuildSectionBar(); return; }
    if (els.content.scrollHeight !== outline.measured) measureOutline();
    const top = els.reader.scrollTop + SECTION_SCROLL_OFFSET;
    let current = -1;
    for (let i = 0; i < outline.tops.length; i++) {
      if (outline.tops[i] <= top) current = i; else break;
    }
    if (current !== outline.current) {
      outline.current = current;
      rebuildSectionBar();
      if (outlineOpen) markOutlineRows();
    }
  }

  // The pill shows the chain of open headings down to the one in view (or the
  // document title before the first heading scrolls past).
  function rebuildSectionBar() {
    if (!state.current || !outline.items.length) { els.sectionBar.hidden = true; return; }
    els.sectionBar.hidden = false;
    const parts = [];
    if (outline.current === -1) {
      parts.push(state.docTitle || basename(state.current));
    } else {
      const stack = [];
      for (let i = 0; i <= outline.current; i++) {
        const h = outline.items[i];
        while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
        stack.push(h);
      }
      stack.forEach((h) => parts.push(h.text));
    }
    const joined = parts.join("\u203a");
    if (joined === els.sectionLabel.dataset.joined) return;
    els.sectionLabel.dataset.joined = joined;
    const seg = (cls, text) => {
      const s = document.createElement("span");
      s.className = cls;
      s.textContent = text;
      return s;
    };
    els.sectionLabel.replaceChildren(...parts.flatMap((text, i) =>
      i ? [seg("sb-sep", "›"), seg("sb-seg", text)] : [seg("sb-seg", text)]));
    els.sectionPill.title = parts.join(" › ");
  }

  function toggleOutline(open) {
    const want = open === undefined ? !outlineOpen : !!open;
    if (want && !outline.items.length) return;
    outlineOpen = want;
    els.outline.hidden = !outlineOpen;
    els.sectionPill.classList.toggle("open", outlineOpen);
    if (outlineOpen) renderOutlineRows();
  }

  function closeOutline() {
    toggleOutline(false);
  }

  function markOutlineRows() {
    els.outline.querySelectorAll(".o-row").forEach((row, i) =>
      row.classList.toggle("active", i === outline.current));
  }

  function renderOutlineRows() {
    els.outline.replaceChildren();
    outline.items.forEach((h, i) => {
      const row = document.createElement("div");
      row.className = "o-row" + (i === outline.current ? " active" : "");
      row.style.paddingLeft = 12 + (h.level - 1) * 13 + "px";
      row.textContent = h.text;
      row.title = h.text;
      row.addEventListener("click", () => {
        closeOutline();
        jumpToHeading(h.el);
      });
      els.outline.appendChild(row);
    });
    els.outline.querySelector(".o-row.active")?.scrollIntoView({ block: "nearest" });
  }

  function jumpToHeading(el) {
    const top = el.getBoundingClientRect().top
      - els.reader.getBoundingClientRect().top + els.reader.scrollTop - 64;
    els.reader.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }

  els.sectionPill.addEventListener("click", () => toggleOutline());
  document.addEventListener("mousedown", (e) => {
    if (outlineOpen && !els.sectionBar.contains(e.target)) closeOutline();
  });

  // ---------- links ----------
  els.content.addEventListener("click", (e) => {
    const a = e.target.closest("a[href]");
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href) return;
    e.preventDefault();

    if (href.startsWith("#")) { scrollToAnchor(href.slice(1)); return; }
    if (/^(https?:|mailto:|tel:)/i.test(href)) { opener.openUrl(href).catch((err) => toast(String(err))); return; }
    const isDrivePath = isWindows && /^[a-z]:(?:[/\\]|%5C)/i.test(href);
    if (!isDrivePath && /^[a-z][a-z0-9+.-]*:/i.test(href)) return; // other schemes: ignore

    const hashAt = href.indexOf("#");
    const anchor = hashAt === -1 ? null : href.slice(hashAt + 1);
    let pathPart = (hashAt === -1 ? href : href.slice(0, hashAt)).split("?")[0];
    try { pathPart = decodeURIComponent(pathPart); } catch { /* keep it as written */ }
    if (!pathPart) return;
    // Editor-style "file.md:42" / "file.cs:42:7" suffix: strip it, keep the line.
    let line = null;
    const lineSuffix = /^(.*?):(\d+)(?::\d+)?$/.exec(pathPart);
    if (lineSuffix) { pathPart = lineSuffix[1]; line = +lineSuffix[2]; }
    const target = resolvePath(dirname(state.current || state.root), pathPart);
    if (isMarkdown(target)) {
      if (state.root && target !== state.root && !isInside(target, state.root)) {
        toast("That link points outside the open folder");
        return;
      }
      openDoc(target, { anchor: anchor || null, line });
    } else {
      // Not Markdown (source files, images, …): show it in Finder/Explorer rather than
      // launching it, which is safer and needs no broad open permission.
      opener.revealItemInDir(target).catch(() => toast("Can't find " + basename(target)));
    }
  });

  // ---------- zoom ----------
  function setZoom(z) {
    z = Math.min(2, Math.max(0.7, Math.round(z * 20) / 20));
    document.documentElement.style.setProperty("--zoom", z);
    prefs.set("zoom", z);
  }
  const getZoom = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--zoom")) || 1;

  // ---------- sidebar toggle ----------
  function setSidebar(visible) {
    els.body.classList.toggle("sidebar-hidden", !visible);
    prefs.set("sidebar", visible);
  }

  // ---------- sidebar context menu ----------
  const ctx = { el: $("ctx"), path: null, row: null };

  function closeContextMenu() {
    ctx.el.hidden = true;
    ctx.row?.classList.remove("ctx");
    ctx.row = null;
    ctx.path = null;
  }

  els.tree.addEventListener("contextmenu", (e) => {
    const row = e.target.closest(".row");
    if (!row) return;
    e.preventDefault();
    closeContextMenu();
    ctx.row = row;
    ctx.path = row.dataset.path;
    row.classList.add("ctx");
    ctx.el.hidden = false;
    const { offsetWidth: w, offsetHeight: h } = ctx.el;
    ctx.el.style.left = Math.max(4, Math.min(e.clientX, window.innerWidth - w - 4)) + "px";
    ctx.el.style.top = Math.max(4, Math.min(e.clientY, window.innerHeight - h - 4)) + "px";
  });

  $("ctx-reveal").addEventListener("click", async () => {
    const path = ctx.path;
    closeContextMenu();
    if (!path) return;
    try { await opener.revealItemInDir(path); }
    catch (err) { toast(String(err)); }
  });

  window.addEventListener("mousedown", (e) => { if (!ctx.el.hidden && !ctx.el.contains(e.target)) closeContextMenu(); }, true);
  window.addEventListener("blur", closeContextMenu);
  els.tree.addEventListener("scroll", closeContextMenu, { passive: true });
  window.addEventListener("keydown", (e) => { if (e.key === "Escape" && !ctx.el.hidden) { e.stopPropagation(); closeContextMenu(); } }, true);

  // ---------- search highlights ----------
  function clearHighlights() {
    for (const m of els.content.querySelectorAll("mark.hit")) {
      const parent = m.parentNode;
      parent.replaceChild(document.createTextNode(m.textContent), m);
      parent.normalize();
    }
  }

  // Wrap every case-insensitive occurrence of `query` inside `scope` in <mark class="hit">.
  function highlightMatches(scope, query) {
    if (!query) return [];
    const needle = query.toLowerCase();
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const p = n.parentElement;
        if (!p || p.closest("pre.mermaid, svg, mark.hit, script, style")) return NodeFilter.FILTER_REJECT;
        return n.nodeValue.toLowerCase().includes(needle) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const marks = [];
    for (const node of nodes) {
      const text = node.nodeValue;
      const lower = text.toLowerCase();
      const frag = document.createDocumentFragment();
      let last = 0, idx;
      while ((idx = lower.indexOf(needle, last)) !== -1) {
        frag.appendChild(document.createTextNode(text.slice(last, idx)));
        const mark = document.createElement("mark");
        mark.className = "hit";
        mark.textContent = text.slice(idx, idx + needle.length);
        frag.appendChild(mark);
        marks.push(mark);
        last = idx + needle.length;
      }
      frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
    return marks;
  }

  // Find the innermost rendered element whose source range covers `line`
  // (comrak emits data-sourcepos="startLine:startCol-endLine:endCol").
  function elementAtLine(line) {
    let best = null, bestSpan = Infinity;
    for (const el of els.content.querySelectorAll("[data-sourcepos]")) {
      const m = /^(\d+):\d+-(\d+):\d+$/.exec(el.dataset.sourcepos);
      if (!m) continue;
      const start = +m[1], end = +m[2];
      if (line >= start && line <= end && end - start < bestSpan) {
        best = el; bestSpan = end - start;
      }
    }
    return best;
  }

  function jumpToLine(line, query) {
    const block = elementAtLine(line);
    const marks = highlightMatches(els.content, query);
    let target = block;
    if (block) {
      const inBlock = marks.find((m) => block.contains(m));
      if (inBlock) { inBlock.classList.add("hit-current"); target = inBlock; }
    } else if (marks.length) {
      marks[0].classList.add("hit-current");
      target = marks[0];
    }
    if (!target) return;
    const top = target.getBoundingClientRect().top - els.reader.getBoundingClientRect().top + els.reader.scrollTop;
    els.reader.scrollTo({ top: Math.max(0, top - els.reader.clientHeight * 0.3) });
  }

  // ---------- folder search (⌘F) ----------
  const search = {
    el: $("search"),
    input: $("search-input"),
    results: $("search-results"),
    hits: [],
    active: -1,
    timer: null,
    seq: 0,
  };

  function openSearch() {
    if (!state.root) { toast("Open a folder first"); return; }
    search.el.hidden = false;
    search.input.focus();
    search.input.select();
    if (search.input.value) runSearch();
  }

  function closeSearch() {
    search.el.hidden = true;
    search.input.blur();
  }

  function runSearch() {
    clearTimeout(search.timer);
    search.timer = setTimeout(async () => {
      const q = search.input.value.trim();
      const seq = ++search.seq;
      if (q.length < 2) { search.hits = []; search.results.innerHTML = ""; return; }
      search.results.innerHTML = `<div class="sr-status">Searching…</div>`;
      let hits;
      try { hits = await invoke("search", { query: q }); }
      catch (e) { search.results.innerHTML = `<div class="sr-empty">${escapeHtml(String(e))}</div>`; return; }
      if (seq !== search.seq) return; // a newer query superseded this one
      search.hits = hits;
      search.active = hits.length ? 0 : -1;
      renderResults(q);
    }, 120);
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function markSnippet(text, q) {
    const lower = text.toLowerCase(), needle = q.toLowerCase();
    let out = "", last = 0, idx;
    while ((idx = lower.indexOf(needle, last)) !== -1) {
      out += escapeHtml(text.slice(last, idx)) + "<b>" + escapeHtml(text.slice(idx, idx + needle.length)) + "</b>";
      last = idx + needle.length;
    }
    return out + escapeHtml(text.slice(last));
  }

  function renderResults(q) {
    const box = search.results;
    box.innerHTML = "";
    if (!search.hits.length) {
      box.innerHTML = `<div class="sr-empty">No matches for “${escapeHtml(q)}”</div>`;
      return;
    }
    // A summary line first: how many matches, across how many files.
    // (SEARCH_HIT_CAP mirrors MAX_HITS in Rust: at the cap the report says "+".)
    const SEARCH_HIT_CAP = 400;
    const files = new Set();
    for (const hit of search.hits) files.add(hit.path);
    const summary = document.createElement("div");
    summary.className = "sr-summary";
    const n = search.hits.length;
    summary.textContent =
      `${n >= SEARCH_HIT_CAP ? "400+" : n} match${n === 1 ? "" : "es"} in ${files.size} file${files.size === 1 ? "" : "s"}`;
    box.appendChild(summary);
    let lastFile = null;
    search.hits.forEach((hit, i) => {
      if (hit.path !== lastFile) {
        const head = document.createElement("div");
        head.className = "sr-file";
        head.textContent = isInside(hit.path, state.root) ? hit.path.slice(asPrefix(state.root).length) : hit.path;
        box.appendChild(head);
        lastFile = hit.path;
      }
      const row = document.createElement("div");
      row.className = "sr-hit" + (i === search.active ? " active" : "");
      row.dataset.index = i;
      row.innerHTML = `<span class="sr-line">${hit.line}</span><span class="sr-text">${markSnippet(hit.text, q)}</span>`;
      row.addEventListener("click", () => goToHit(i));
      row.addEventListener("mousemove", () => setActive(i));
      box.appendChild(row);
    });
  }

  function setActive(i) {
    if (i === search.active) return;
    search.active = i;
    for (const r of search.results.querySelectorAll(".sr-hit")) r.classList.toggle("active", +r.dataset.index === i);
    search.results.querySelector(".sr-hit.active")?.scrollIntoView({ block: "nearest" });
  }

  async function goToHit(i) {
    const hit = search.hits[i];
    if (!hit) return;
    const q = search.input.value.trim();
    closeSearch();
    await openDoc(hit.path, { line: hit.line, query: q });
  }

  search.input.addEventListener("input", runSearch);
  search.input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (search.hits.length) setActive(Math.min(search.hits.length - 1, search.active + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (search.hits.length) setActive(Math.max(0, search.active - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); if (search.active >= 0) goToHit(search.active); }
    else if (e.key === "Escape") { e.preventDefault(); closeSearch(); }
  });
  search.el.addEventListener("mousedown", (e) => { if (e.target === search.el) closeSearch(); });

  // ---------- reading progress ----------
  let progressRaf = 0;
  function updateProgress() {
    progressRaf = 0;
    applyPendingRestore();
    updateOutline();
    const r = els.reader;
    const scrollable = r.scrollHeight - r.clientHeight;
    if (!state.current || scrollable < 40) { els.progress.hidden = true; return; }
    const pct = Math.min(100, Math.max(0, Math.round((r.scrollTop / scrollable) * 100)));
    // Reading time left at about 220 words a minute; hidden under a minute.
    const minutes = Math.round((state.docWords * (1 - pct / 100)) / 220);
    els.progress.textContent = (pct < 100 && minutes >= 1 ? `${minutes} min · ` : "") + pct + "%";
    els.progress.hidden = false;
  }
  function scheduleProgress() {
    if (!progressRaf) progressRaf = requestAnimationFrame(updateProgress);
  }
  els.reader.addEventListener("scroll", scheduleProgress, { passive: true });
  window.addEventListener("resize", scheduleProgress);
  new ResizeObserver(scheduleProgress).observe(els.content);

  // ---------- resume-reading scroll memory ----------
  const SCROLL_SAVE_MAX_ENTRIES = 80;  // per folder
  const SCROLL_SAVE_DELAY = 500;       // ms after the last scroll event
  const SCROLL_RESTORE_WINDOW = 3000;  // ms to keep applying a remembered offset
  let scrollSaveTimer = 0;
  let pendingRestore = null; // { path, top, until } while a remembered offset is being applied

  function rememberedScroll(path) {
    return Number(prefs.get("scroll:" + state.root, {})[path]) || 0;
  }

  function rememberScroll(path, top) {
    const map = prefs.get("scroll:" + state.root, {});
    delete map[path]; // re-insert so the key moves to the end of the map
    if (top > 0) map[path] = Math.round(top);
    const excess = Object.keys(map).length - SCROLL_SAVE_MAX_ENTRIES;
    if (excess > 0) {
      for (const key of Object.keys(map).slice(0, excess)) delete map[key];
    }
    prefs.set("scroll:" + state.root, map);
  }

  // Persist the open document's offset. Called when leaving a document or the
  // window, and shortly after scrolling stops. Skipped while a restore is still
  // in flight: the offset may be clamped by content that has not laid out yet,
  // and saving it would lose the reader's place.
  function saveScroll() {
    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = 0;
    if (!state.current || !state.root || pendingRestore) return;
    rememberScroll(state.current, els.reader.scrollTop);
  }
  function scheduleSaveScroll() {
    if (!scrollSaveTimer) scrollSaveTimer = setTimeout(saveScroll, SCROLL_SAVE_DELAY);
  }
  els.reader.addEventListener("scroll", scheduleSaveScroll, { passive: true });
  document.addEventListener("visibilitychange", () => { if (document.hidden) saveScroll(); });
  window.addEventListener("pagehide", saveScroll);

  // Scroll to a document's remembered offset. Images and diagrams arrive after
  // the first layout, so the offset is re-applied as the content grows (from
  // updateProgress, via the ResizeObserver) until it fits or the window ends.
  function restoreScroll(path) {
    const top = rememberedScroll(path);
    pendingRestore = top > 0 ? { path, top, until: performance.now() + SCROLL_RESTORE_WINDOW } : null;
    els.reader.scrollTop = top;
    applyPendingRestore();
  }
  function applyPendingRestore() {
    if (!pendingRestore) return;
    if (pendingRestore.path !== state.current || performance.now() > pendingRestore.until) {
      pendingRestore = null;
      return;
    }
    // Only retry when the content has grown; plain scroll events must not
    // fight the reader's own scrolling.
    const height = els.content.scrollHeight;
    if (height === pendingRestore.height) return;
    pendingRestore.height = height;
    els.reader.scrollTop = pendingRestore.top;
    if (els.reader.scrollTop >= pendingRestore.top - 1) pendingRestore = null; // it fit
  }
  // The reader taking over cancels a pending restore.
  els.reader.addEventListener("wheel", () => { pendingRestore = null; }, { passive: true });

  // ---------- sidebar resize ----------
  const SIDEBAR_DEFAULT = 260, SIDEBAR_MIN = 180, SIDEBAR_MAX = 560;
  function setSidebarWidth(w) {
    w = Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)));
    document.documentElement.style.setProperty("--sidebar-w", w + "px");
    return w;
  }
  (() => {
    const handle = $("sidebar-resizer");
    let startX = 0, startW = 0, width = prefs.get("sidebarWidth", SIDEBAR_DEFAULT);
    setSidebarWidth(width);
    handle.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      startX = e.clientX;
      startW = width;
      els.body.classList.add("resizing");
      const move = (ev) => { width = setSidebarWidth(startW + ev.clientX - startX); };
      const up = () => {
        els.body.classList.remove("resizing");
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        prefs.set("sidebarWidth", width);
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
    handle.addEventListener("dblclick", () => { width = setSidebarWidth(SIDEBAR_DEFAULT); prefs.set("sidebarWidth", width); });
  })();

  // ---------- keyboard ----------
  window.addEventListener("keydown", (e) => {
    // AltGr arrives as Ctrl+Alt on Windows; it types characters such as "[".
    const mod = isWindows ? e.ctrlKey && !e.altKey : e.metaKey;
    if (mod && e.key.toLowerCase() === "f") { e.preventDefault(); openSearch(); }
    else if (e.key === "Escape") {
      if (outlineOpen) { closeOutline(); }
      else if (search.el.hidden) { clearHighlights(); }
    }
    else if (mod && e.shiftKey && e.key.toLowerCase() === "o") { e.preventDefault(); toggleOutline(); }
    else if (mod && e.key.toLowerCase() === "o") { e.preventDefault(); pickFolder(); }
    else if (mod && e.shiftKey && e.key.toLowerCase() === "l") { e.preventDefault(); setSidebar(els.body.classList.contains("sidebar-hidden")); }
    else if (mod && (e.key === "=" || e.key === "+")) { e.preventDefault(); setZoom(getZoom() + 0.1); }
    else if (mod && e.key === "-") { e.preventDefault(); setZoom(getZoom() - 0.1); }
    else if (mod && e.key === "0") { e.preventDefault(); setZoom(1); }
    else if (mod && e.key === "[") { e.preventDefault(); goHistory(-1); }
    else if (mod && e.key === "]") { e.preventDefault(); goHistory(1); }
    else if (e.altKey && e.key === "ArrowDown") { e.preventDefault(); stepDoc(1); }
    else if (e.altKey && e.key === "ArrowUp") { e.preventDefault(); stepDoc(-1); }
    else if (mod && e.key.toLowerCase() === "r") { e.preventDefault(); if (state.current) openDoc(state.current, { keepScroll: true }); refreshTree(); }
  });

  // Block default browser-ish behaviours (context menu stays for text selection).
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", (e) => e.preventDefault());

  // ---------- buttons ----------
  $("toggle-sidebar").addEventListener("click", () => setSidebar(els.body.classList.contains("sidebar-hidden")));
  $("open-folder").addEventListener("click", pickFolder);
  $("empty-open").addEventListener("click", pickFolder);

  // ---------- file watcher ----------
  let recovering = false;

  // The open document vanished from the tree. If it was renamed or moved, Rust
  // can find it again by content; otherwise show the empty doc.
  async function recoverMissingDoc() {
    if (!state.current || recovering) return;
    recovering = true;
    const oldPath = state.current;
    try {
      const moved = await invoke("find_renamed", { path: oldPath });
      if (!moved) { showEmptyDoc("This file was removed."); return; }
      // The reader is still showing the document, so carry its live offset
      // over to the new name.
      const top = els.reader.scrollTop;
      if (top > 0) rememberScroll(moved, top);
      toast(dirname(moved) === dirname(oldPath)
        ? `Renamed to ${basename(moved)}`
        : `Moved to ${basename(moved)}`);
      nav.stack = nav.stack.map((p) => (p === oldPath ? moved : p));
      await openDoc(moved);
      rememberScroll(oldPath, 0);
    } catch (e) {
      toast(String(e));
      showEmptyDoc("This file was removed.");
    } finally {
      recovering = false;
    }
  }

  event.listen("fs-changed", ({ payload }) => {
    const paths = payload?.paths || [];
    const touchesCurrent = state.current && paths.includes(state.current);
    // Any structural change (new/removed files or dirs) warrants a tree refresh.
    const structural = paths.some((p) => p !== state.current);
    if (!structural && !touchesCurrent) return;
    // Refresh the tree first: a rename reports the old path too, and reloading
    // that would only fail. Reload the open document if it is still there,
    // otherwise find out where it went.
    refreshTree().then(() => {
      if (!state.current) return;
      if (!state.files.includes(state.current)) recoverMissingDoc();
      else if (touchesCurrent) openDoc(state.current, { keepScroll: true });
    });
  });

  // File menu: Open Folder… and Open Recent.
  event.listen("menu-open-folder", () => pickFolder());
  event.listen("menu-open-recent", ({ payload }) => { if (payload) openFolderPath(payload); });

  // Files or folders dropped on the Dock icon, or opened from Finder.
  event.listen("open-external", ({ payload }) => { if (payload) showFolder(payload); });
  event.listen("open-error", ({ payload }) => toast(String(payload)));

  // Drag-and-drop a folder onto the window.
  event.listen("tauri://drag-drop", async ({ payload }) => {
    const p = payload?.paths?.[0];
    if (!p) return;
    try {
      const folder = await invoke("open_folder", { path: isMarkdown(p) ? dirname(p) : p });
      setFolder(folder);
      // Rust canonicalised the root, so address the file under it: the tree,
      // read_doc and rename recovery all use that form of the path.
      if (isMarkdown(p)) await openDoc(asPrefix(folder.root) + basename(p)); else await openInitialDoc();
    } catch (e) { toast(String(e)); }
  });

  // ---------- Windows look and labels ----------
  if (isWindows) {
    document.documentElement.classList.add("windows");
    // Windows draws its own title bar, so ours is only a row of buttons.
    for (const el of document.querySelectorAll("[data-tauri-drag-region]")) el.removeAttribute("data-tauri-drag-region");
    const keys = (s) => s.replace("⌘", "Ctrl+").replace("⇧", "Shift+");
    for (const el of document.querySelectorAll(".tb-btn")) el.title = keys(el.title);
    const hint = document.querySelector("#empty .hint");
    hint.textContent = keys(hint.textContent);
    $("ctx-reveal").textContent = "Show in File Explorer";
  }

  // ---------- startup ----------
  (async () => {
    state.sort = prefs.get("sort", "name") === "modified" ? "modified" : "name";
    updateSortButton();
    setZoom(prefs.get("zoom", 1));
    setSidebar(prefs.get("sidebar", true));
    try {
      const folder = await invoke("startup");
      if (folder) await showFolder(folder);
    } catch (e) {
      toast(String(e));
    }
  })();
})();
