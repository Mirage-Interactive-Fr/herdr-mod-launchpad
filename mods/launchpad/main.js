// Launchpad: the shown space's sub-projects that have a .vscode/launch.json,
// each with a Run & Debug that plays the chosen VS Code configuration in a Herdr
// terminal — the preLaunchTask from .vscode/tasks.json first, then program +
// args + env. One terminal is tracked per sub-project (core label
// launchpad.sub): while it lives, Run & Debug reuses it (Ctrl+C, then the new
// command); otherwise a new terminal splits right of the focused pane, or below
// another sub-project's live tracked terminal. Tracked terminals are kept by
// the core, so they survive the app closing and are reused again next start.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  spaces, panes, terminals, focused, run, exec, hc, readTextFile,
  theme, notify, checking, watchFolder, shared, setShared,
} from "herdr";

const LABEL = "launchpad.sub";
const enc = encodeURIComponent;
const base = (p) => p.replace(/\/+$/, "").split("/").pop();

// Double-quoted so $ stays expandable: ${env:NAME} becomes ${NAME} for the shell.
const dq = (s) => '"' + String(s).replace(/([\\`"])/g, "\\$1") + '"';

// VS Code's launch.json variables; ${env:NAME} is left for the shell as ${NAME}.
function subst(s, folder) {
  return String(s)
    .replaceAll("${workspaceFolderBasename}", base(folder))
    .replaceAll("${workspaceFolder}", folder)
    .replace(/\$\{env:([^}]+)\}/g, (_m, n) => "${" + n + "}");
}

// The shown space, and where its work is now: its first terminal's live folder.
function spaceRoot() {
  const f = focused();
  const s = spaces().find((sp) => sp.id === f?.space);
  if (!s) return null;
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  const cwd = panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd;
  return { space: s, root: cwd || s.folder, machine: s.machine };
}

// App addresses of remote terminals carry a "machine/" prefix.
const sameMachine = (address, machine) => {
  const a = String(address);
  const i = a.indexOf("/");
  return machine ? i > 0 && a.slice(0, i) === machine : i === -1;
};

// Live launch terminals (label set, on this machine, with a pane).
function launchTerminals(machine) {
  const ps = panes();
  return terminals().filter(
    (t) => t.labels?.[LABEL] && sameMachine(t.address, machine) && ps.some((p) => p.terminal === t.address),
  );
}

// VS Code's launch.json/tasks.json are JSONC: // and /* */ comments and trailing
// commas are allowed. One pass strips comments outside strings and drops a comma
// whose next non-space character closes a bracket.
function parseJsonc(text) {
  const s = String(text).replace(/^\uFEFF/, "");
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < s.length) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (c === "\\") { out += s[i + 1] ?? ""; i += 2; continue; }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && s[i + 1] === "/") { while (i < s.length && s[i] !== "\n") i++; continue; }
    if (c === "/" && s[i + 1] === "*") { i += 2; while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++; i += 2; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") { i++; continue; }
    }
    out += c;
    i++;
  }
  return JSON.parse(out);
}

// The space root and its sub-directories holding .vscode/launch.json.
async function findLaunchPaths(root, machine, deep) {
  const script = deep
    ? 'find "$1" \\( -name .git -o -name node_modules \\) -prune -o -type f -path "*/.vscode/launch.json" -print 2>/dev/null'
    : 'find "$1" -mindepth 2 -maxdepth 3 -type f -path "*/.vscode/launch.json" -print 2>/dev/null';
  const r = await exec("sh", ["-c", script, "sh", root], { on: machine, timeout: 20000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `find exited with code ${r.code}`);
  return r.stdout.split("\n").filter(Boolean);
}

// One launch.json, parsed: configurations, or the error to show.
async function loadConfigs(machine, launchPath) {
  const text = await readTextFile(launchPath, { on: machine });
  try {
    const doc = parseJsonc(text ?? "null");
    const configs = (doc?.configurations ?? []).filter((c) => c && c.name);
    return { configs, error: configs.length ? null : "no configurations in launch.json" };
  } catch {
    return { configs: null, error: "launch.json could not be parsed" };
  }
}

// VS Code's run order as one shell line: cd, env, preLaunchTask, then program.
async function buildCommand(machine, proj, config) {
  const folder = proj.sub;
  const cwd = config.cwd ? subst(config.cwd, folder) : folder;
  const parts = [`cd ${dq(cwd)}`];
  for (const [k, v] of Object.entries(config.env ?? {})) {
    parts.push(`export ${k}=${dq(subst(v, folder))}`);
  }
  if (config.preLaunchTask) {
    const text = await readTextFile(`${folder}/.vscode/tasks.json`, { on: machine });
    let task = null;
    try {
      task = (parseJsonc(text ?? "null")?.tasks ?? []).find((t) => t.label === config.preLaunchTask) ?? null;
    } catch {
      task = null;
    }
    if (!task) throw new Error(`preLaunchTask "${config.preLaunchTask}" not found in ${folder}/.vscode/tasks.json`);
    const dir = task.options?.cwd ? subst(task.options.cwd, folder) : folder;
    // A shell task's command is a shell line (may carry its own args), so it goes
    // in unquoted; only the separate args tokens are quoted.
    const args = (task.args ?? []).map((a) => dq(subst(a, folder)));
    const taskLine = `${subst(task.command ?? "", folder)}${args.length ? " " + args.join(" ") : ""}`;
    parts.push(dir === cwd ? taskLine : `cd ${dq(dir)} && ${taskLine}`);
  }
  if (config.program) {
    const args = (config.args ?? []).map((a) => dq(subst(a, folder)));
    parts.push(`${dq(subst(config.program, folder))}${args.length ? " " + args.join(" ") : ""}`);
  } else if (!config.preLaunchTask) {
    throw new Error(`"${config.name}" has neither a program nor a preLaunchTask`);
  }
  return { cwd, line: parts.join(" && ") };
}

export default class Launchpad extends View {
  init(_props, cx) {
    this.projects = null; // null: not scanned yet
    this.sig = null;
    this.gen = 0;
    this.openMenu = null;
    this.deep = localStorage.getItem("launchpad.deep") === "1";
    if (checking()) return;
    // The tab bar lists the panels in shared("workspace.panels"); add ours like Files/Changes.
    const panels = shared("workspace.panels") ?? ["files", "changes"];
    if (Array.isArray(panels) && !panels.includes("launchpad")) setShared("workspace.panels", [...panels, "launchpad"]);
    this.armedKey = null;
    this.wantKey = null;
    this.watch = null;
    cx.spawn(async (cx) => { await this.drive(cx); });
  }

  // Called from render (cheap, no cx): note the shown root for the driver task.
  // Render re-runs whenever live data changes, so a space switch is noted at once.
  noteRoot() {
    if (checking()) return;
    const ctx = spaceRoot();
    if (ctx) this.wantKey = `${ctx.machine ?? ""}\n${ctx.root}`;
  }

  // The one scan driver: arms the noted root, scans it, then watches it (local)
  // or polls it (remote) until render notes another root. It runs in a single
  // task started from init — never spawned from render, whose cx cannot start
  // tasks, which is how scans used to get lost on a space switch.
  async drive(cx) {
    for (;;) {
      const want = this.wantKey;
      if (want && want !== this.armedKey) {
        const ctx = spaceRoot();
        const key = ctx ? `${ctx.machine ?? ""}\n${ctx.root}` : "";
        if (ctx && key && key !== this.armedKey) {
          this.armedKey = key;
          // Phase 0: a new space/root clears the panel at once, before the find answers.
          if (this.projects !== null || this.scanError) {
            this.projects = null;
            this.sig = null;
            this.scanError = null;
            cx.notify();
          }
          if (this.watch) { this.watch.cancel(); this.watch = null; }
          await this.rescan(cx, ctx, key);
          if (ctx.machine || !ctx.root) {
            // Remote (or no) root: poll every 4 s, reacting to a switch within 500 ms.
            while (this.wantKey === key) {
              for (let i = 0; i < 8 && this.wantKey === key; i++) await cx.sleep(500);
              if (this.wantKey !== key) break;
              await this.rescan(cx, ctx, key);
            }
          } else {
            // Local root: rescan on every folder change. The 500 ms race keeps the
            // loop responsive to a space switch even while no change is pending —
            // the watch promise alone would park here until the folder changes.
            let w = null;
            for (;;) {
              if (this.wantKey !== key) break;
              if (!w) {
                try { w = watchFolder(ctx.root); this.watch = w; } catch { w = null; }
              }
              if (w) {
                const changed = await Promise.race([w.catch(() => true), cx.sleep(500).then(() => false)]);
                if (!changed) continue;
                if (this.watch !== w) break;
                this.watch = null;
                w = null;
                await this.rescan(cx, ctx, key);
              } else {
                await cx.sleep(4000);
                if (this.wantKey !== key) break;
                await this.rescan(cx, ctx, key);
              }
            }
          }
        }
      }
      await cx.sleep(100);
    }
  }

  async rescan(cx, ctx = spaceRoot(), key = ctx ? `${ctx.machine ?? ""}\n${ctx.root}` : "") {
    if (!ctx || !key) return;
    // Only the armed root is scanned; a scan for any other root returns at once,
    // without stamping, so it can never invalidate the armed root's in-flight scan.
    if (key !== this.armedKey) return;
    // Every scan of the armed root is stamped; only the latest may paint, so
    // overlapping scans (refresh, watch events) can never leave a stale panel.
    const gen = (this.gen = (this.gen ?? 0) + 1);
    const fresh = () => gen === this.gen && key === this.armedKey;
    try {
      // Phase 1: the find alone paints the rows at once; configs load right after.
      const paths = await findLaunchPaths(ctx.root, ctx.machine, this.deep);
      if (!fresh()) return;
      const prev = new Map((this.projects ?? []).map((p) => [p.launchPath, p]));
      const projects = paths.map((launchPath) => {
        const sub = launchPath.replace(/\/\.vscode\/launch\.json$/, "");
        const old = prev.get(launchPath);
        return { sub, name: base(sub), launchPath, configs: old?.configs ?? null, error: old?.error ?? null };
      });
      projects.sort((a, b) => a.sub.localeCompare(b.sub));
      const sig = JSON.stringify(projects.map((p) => [p.sub, p.error, (p.configs ?? []).map((c) => c.name)]));
      if (sig !== this.sig) {
        this.sig = sig;
        this.projects = projects;
        cx.notify();
      }
      // Phase 2: read and parse each launch.json, then refresh what changed.
      let changed = false;
      for (const p of projects) {
        const old = prev.get(p.launchPath);
        const { configs, error } = await loadConfigs(ctx.machine, p.launchPath);
        if (!fresh()) return;
        if (JSON.stringify([error, (configs ?? []).map((c) => c.name)])
            !== JSON.stringify([old?.error ?? null, (old?.configs ?? []).map((c) => c.name)])) {
          p.configs = configs;
          p.error = error;
          changed = true;
        }
      }
      if (changed) cx.notify();
    } catch (e) {
      if (fresh() && this.projects === null) {
        this.projects = [];
        this.scanError = String(e?.message ?? e);
        cx.notify();
      }
    }
  }

  order() {
    try {
      const o = JSON.parse(localStorage.getItem("launchpad.order") ?? "[]");
      return Array.isArray(o) ? o : [];
    } catch {
      return [];
    }
  }

  bumpOrder(address) {
    const o = [address, ...this.order().filter((a) => a !== address)].slice(0, 50);
    localStorage.setItem("launchpad.order", JSON.stringify(o));
  }

  selectedFor(proj) {
    return localStorage.getItem(`launchpad.sel:${enc(proj.sub)}`) ?? proj.configs?.[0]?.name ?? null;
  }

  async runDebug(cx, proj) {
    const ctx = spaceRoot();
    if (!ctx || !proj.configs?.length) return;
    const config = proj.configs.find((c) => c.name === this.selectedFor(proj)) ?? proj.configs[0];
    let built;
    try {
      built = await buildCommand(ctx.machine, proj, config);
    } catch (e) {
      notify({ title: `Cannot run "${config.name}"`, body: String(e?.message ?? e), level: "error" });
      return;
    }
    const mine = enc(proj.sub);
    const live = launchTerminals(ctx.machine);
    const existing = live.find((t) => t.labels[LABEL] === mine);
    if (existing) {
      // Reuse this sub-project's terminal: interrupt whatever runs there, then send the
      // line. Both go through the core (hc keys / hc send), so the ^C is delivered
      // before the pasted command — terminal.send_key would race it via the view.
      run("pane.focus", { terminal: existing.address });
      await hc(["keys", existing.address, "ctrl+c"]);
      await cx.sleep(300);
      await hc(["send", existing.address, built.line]);
      this.bumpOrder(existing.address);
      cx.notify();
      return;
    }
    // No tracked terminal for this sub-project: split right of the focused pane,
    // or below another sub-project's live tracked terminal (horizontal split).
    const others = live.filter((t) => t.labels[LABEL] !== mine);
    let place = "right";
    if (others.length) {
      const byOrder = this.order().map((a) => others.find((t) => t.address === a)).find(Boolean);
      const anchor = byOrder ?? others[0];
      run("pane.focus", { terminal: anchor.address });
      place = "down";
      this.bumpOrder(anchor.address);
    }
    const before = new Set(terminals().map((t) => t.address));
    run("terminal.open", { folder: built.cwd, place });
    let address = null;
    for (let i = 0; i < 50 && !address; i++) {
      const f = focused();
      if (f?.terminal && !before.has(f.terminal)) address = f.terminal;
      else {
        const fresh = terminals().find((t) => !before.has(t.address));
        if (fresh) address = fresh.address;
      }
      if (!address) await cx.sleep(100);
    }
    if (!address) {
      notify({ title: `Cannot run "${config.name}"`, body: "the new terminal did not appear", level: "error" });
      return;
    }
    await hc(["label", address, `${LABEL}=${mine}`]);
    await hc(["send", address, built.line]);
    this.bumpOrder(address);
    cx.notify();
  }

  projectEl(cx, p, t, liveSubs) {
    const selected = this.selectedFor(p);
    const pending = p.configs === null && !p.error; // found by the find, json not parsed yet
    const isLive = liveSubs.has(enc(p.sub));
    return v_flex().p(8).gap(6).rounded(6).bg(t.surface).border(1).border_color(t.border)
      .child(h_flex().items_center().gap(6)
        .child(div().w(8).h(8).rounded(4).flex_none().bg(isLive ? t.working : t.border))
        .child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).truncate().child(p.name)))
      .child(h_flex().gap(6).items_center()
        .child(div().id(`lp-run-${enc(p.sub)}`).flex_none().px(8).p(3).rounded(4).cursor_pointer()
          .bg(t.solid).text_color(t.solid_foreground).text_size(12)
          .when(pending, (el) => el.opacity(0.5))
          .hover((s) => s.bg(t.accent))
          .on_click((_e, cx2) => { cx2.spawn(async (cx3) => { await this.runDebug(cx3, p); }); })
          .child("▶ Run & Debug"))
        .child(div().id(`lp-cfg-${enc(p.sub)}`).flex_1().px(6).p(3).rounded(4).cursor_pointer()
          .bg(t.raised).border(1).border_color(t.border).text_size(12).text_color(t.foreground)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx2) => { this.openMenu = this.openMenu === p.sub ? null : p.sub; cx2.notify(); })
          .child(h_flex().items_center().justify_between()
            .child(div().truncate().child(selected ?? (pending ? "loading…" : "select…")))
            .child(div().text_color(t.dim).child("▾")))))
      .when(this.openMenu === p.sub && (p.configs?.length ?? 0) > 0, (el) =>
        el.child(v_flex().rounded(4).border(1).border_color(t.border).bg(t.raised).children(
          p.configs.map((c) =>
            div().id(`lp-opt-${enc(p.sub)}-${enc(c.name)}`).px(6).p(3).text_size(12).cursor_pointer()
              .text_color(c.name === selected ? t.accent : t.foreground)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx2) => {
                localStorage.setItem(`launchpad.sel:${enc(p.sub)}`, c.name);
                this.openMenu = null;
                cx2.notify();
              })
              .child(c.name),
          ),
        )))
      .when(!!p.error, (el) => el.child(div().text_size(11).text_color(t.blocked).child(p.error)));
  }

  render(cx) {
    this.noteRoot();
    const t = theme();
    const ctx = spaceRoot();
    const projects = this.projects;
    const liveSubs = new Set(ctx ? launchTerminals(ctx.machine).map((tm) => tm.labels[LABEL]) : []);
    return v_flex().id("launchpad").size_full().bg(t.background)
      .child(h_flex().px(10).p(6).flex_none().items_center().justify_between()
        .child(div().text_size(11).font_semibold().text_color(t.muted).child("LAUNCHPAD"))
        .child(h_flex().gap(4).items_center()
          .child(div().id("lp-deep").px(6).p(2).rounded(4).text_size(11).cursor_pointer()
            .bg(this.deep ? t.selected : t.raised).text_color(this.deep ? t.foreground : t.muted)
            .on_click((_e, cx2) => {
              this.deep = !this.deep;
              localStorage.setItem("launchpad.deep", this.deep ? "1" : "0");
              this.sig = null;
              cx2.spawn(async (cx3) => { await this.rescan(cx3); });
            })
            .child(this.deep ? "deep ✓" : "deep"))
          .child(div().id("lp-refresh").px(6).p(2).rounded(4).text_size(11).cursor_pointer()
            .bg(t.raised).text_color(t.muted)
            .on_click((_e, cx2) => { this.sig = null; cx2.spawn(async (cx3) => { await this.rescan(cx3); }); })
            .child("↻"))))
      .child(v_flex().id("lp-list").flex_1().overflow_y_scroll().px(6).p(4).gap(6).children(
        !ctx
          ? [div().p(6).text_size(12).text_color(t.dim).child("No space is shown.")]
          : projects === null
            ? [div().p(6).text_size(12).text_color(t.dim).child("Scanning…")]
            : projects.length === 0
              ? [div().p(6).text_size(12).text_color(t.dim).child(
                  this.scanError ?? (this.deep
                    ? `No .vscode/launch.json anywhere under ${ctx.root}.`
                    : `No .vscode/launch.json in ${ctx.root} or its sub-directories.`))]
              : projects.map((p) => this.projectEl(cx, p, t, liveSubs)),
      ));
  }
}
