# bb-plugin-file-browser

Adds a **Files** button to bb's left navigation. It opens a folder tree for the
bb server machine:

- Tap a folder to expand or collapse it. Folders load one level at a time.
- Tap a file to open it in the plugin's own editor in bb's file panel, with
  two modes (the choice is remembered per device):
  - **Code**: Monaco with syntax highlighting in bb's current code theme
    (follows palette and light/dark changes). It loads the Monaco build that
    ships with bb's built-in File Editor, so it follows bb upgrades. If that
    build isn't found, it falls back to Plain; drop a copy (`editor.js`,
    `editor.css`, `editor.worker.js`) in `vendor/monaco/` to pin one.
  - **Plain**: a textarea, easier with a phone keyboard.

  Both have Save / Ctrl/Cmd+S, a line-wrap toggle, reload, and a button that
  switches to bb's normal preview (handy for Markdown). Saves
  are compare-and-swap: if the file changed on disk since you opened it,
  you choose "Overwrite with mine" or "Load theirs". Binary files and files
  over 2 MB fall back to bb's read-only preview.

  bb's built-in File Editor (Monaco) can't save these files: it looks up
  machine paths through a thread environment, and the Files page has none.
- Toolbar: Home, parent folder, a path box (type an absolute path and press
  Enter), show/hide dotfiles, refresh.
- The search icon on a folder row makes that folder the tree's root.

The root, expanded folders and the hidden-files toggle are saved per browser
or device in localStorage.

`server.ts` lists directories with Node's `fs.readdir` on the bb server, so it
only browses that machine. `bb.sdk.files.listPaths` is recursive and
depth-first, so it can't list a big folder's direct children.

```
bb plugin install .   # once
bb plugin build && bb plugin reload file-browser   # after edits
```
