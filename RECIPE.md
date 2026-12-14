# Launchpad

A Herdr panel that lists the shown space's projects having a `.vscode/launch.json` and runs the chosen VS Code launch configuration in a Herdr terminal — preLaunchTask first, then the program — exactly the way VS Code's Run & Debug does, but in a split terminal.

![Launchpad](preview.png)

## What you see

A side panel (docked right on install, 280 px; in the author's layout it is the **Run** tab next to Files and Changes in the tab bar, with a ▶ icon):

- Header row: `LAUNCHPAD` in 11 px semibold muted caps, a `deep` / `deep ✓` toggle, and a `↻` rescan button.
- One card per project (folder with a `.vscode/launch.json`): 8 px dot (theme `working` color when its launch terminal is alive, `border` color otherwise), the folder name in 13 px semibold, a **▶ Run & Debug** solid button (12 px, dimmed while the json is still loading), and a config dropdown button showing the selected configuration name with a ▾.
- Clicking ▾ expands an inline list of the launch configuration names; clicking one selects it (kept in localStorage).
- States: `Scanning…` while the folder is being listed; each row appears immediately with `loading…` until its launch.json is parsed; `launch.json could not be parsed` / `no configurations in launch.json` in `blocked` color on error; `No .vscode/launch.json in <root> or its sub-directories.` when empty (deep mode: `anywhere under <root>`).

## How it behaves

- The scan root is the shown space's **live folder** (its first terminal's cwd, else the space's folder; on a remote machine, scanned there). Default: the root itself and its first-level sub-directories. The `deep` toggle scans recursively, skipping `.git` and `node_modules`.
- On a space/root change the panel clears at once, rows appear as soon as the `find` returns, and each launch.json is parsed right after (render is the event: live data re-renders the view; local roots also get a `watchFolder`, remote roots poll every 4 s).
- launch.json / tasks.json are parsed as **JSONC** (comments, trailing commas, BOM tolerated). `${workspaceFolder}`, `${workspaceFolderBasename}` are substituted; `${env:NAME}` becomes `${NAME}` for the shell.
- **Run & Debug** composes one shell line: `cd <cwd>` + `export` for each `env` + the `preLaunchTask`'s command line (from `.vscode/tasks.json`, unquoted — it is a shell line; `args` tokens quoted) + `program` + quoted `args`, joined with `&&` so a failed build aborts the launch, like VS Code.
- One terminal is tracked per sub-project (core label `launchpad.sub=<encodeURIComponent(path)>`). If that terminal is alive and has a pane, Run & Debug reuses it: `pane.focus`, then `hc keys <t> ctrl+c`, a 300 ms pause, then `hc send <t> <line>`. Otherwise a new terminal opens with `terminal.open {folder, place}`: `right` of the focused pane when no launch terminal is tracked, `down` (below) the most-recently-used tracked launch terminal when another sub-project's is alive. The new terminal is labeled, then the line is sent.
- Launch terminals are core-kept (`keep: true`), so they **survive the app closing** and are reused again on the next start.

## Built from

- One mod, `mods/launchpad/`: `main.js` (the whole panel), `mod.json` (`place: "right"`, `size: 280`, title "Launchpad"), `run.svg` (▶ tab icon, `currentColor`).
- Herdr API: `spaces()`, `panes()`, `terminals()`, `focused()` (live data; render re-runs on change), `run("terminal.open" | "pane.focus")`, `exec("sh", ["-c", find…], {on})`, `hc(["label"|"keys"|"send"])`, `readTextFile(path, {on})`, `watchFolder()`, `theme()`, `notify()`, `checking()`, `shared()`/`setShared()` (adds `"launchpad"` to `workspace.panels` so a tab bar that reads it can show a Run button), `localStorage` (deep toggle, per-project selected config, terminal order).
- UI: gpui-kit `View`/`div`/`h_flex`/`v_flex`, theme colors only (`background`, `surface`, `raised`, `border`, `solid`, `accent`, `working`, `blocked`, `muted`, `dim`, …).
- Optional **Run tab** (as in the preview): clone `sheet-tabs` (`herdr-app do mod.clone '{"name":"sheet-tabs","as":"sheet-tabs-run"}'`), add a `panelButton("launchpad", "Run", "mods/launchpad/run.svg")` line plus its width in `panelWidths`/`iconWidths`, point a cloned layout's `tabs` block at the clone, and add a `launchpad` block to the `panel-body` stack with `props: {"bare": true}`. The mod adds itself to `workspace.panels` on start.

## Watch out

- The mod runs programs (`sh -c find`, `hc …`) and reads `.vscode/launch.json`/`tasks.json` **outside its own folder** — inside the shown space's folder. No network access.
- Debugger-type configurations (cppdbg, lldb, …) cannot attach a real debugger in Herdr: the config's `program` + `args` run in the terminal instead.
- The scan uses `sh`/`find`: fine locally and on remote Unix machines; a Windows machine would need a different listing command.
- The interrupt must go through the core (`hc keys <t> ctrl+c`) before `hc send`; `terminal.send_key` races the paste and cancels the new command.
- The root's own `.vscode/launch.json` counts as a project (shown under the root folder's name).

## Done when

- `herdr-app check ~/.config/herdr-app/mods/launchpad` passes.
- After copying `mods/launchpad/` into `~/.config/herdr-app/mods/`, the panel docks on the right (or appears under the Run tab with the cloned layout); `herdr-app status` shows no errors.
- In a space whose folder (or a sub-directory) has a `.vscode/launch.json`, the project row appears with its configuration names in the dropdown.
- Run & Debug opens a split terminal in the config's `cwd` and runs the preLaunchTask then the program; a second Run & Debug reuses the same terminal (Ctrl+C first), and the terminal is still there after closing and reopening the app.
