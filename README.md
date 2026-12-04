# pi-layers

Directory layers for [pi](https://pi.dev). A folder that holds `.pi/layer.json` becomes a layer: its skills, prompt templates, instructions, path-scoped rules and MCP servers reach every pi session inside it. That includes git submodules and linked worktrees that live somewhere else on disk.

## Why

pi reads `.pi/settings.json`, `.pi/extensions`, `.pi/skills` and `.pi/mcp.json` from the working folder only, `.agents/skills` from the working folder up to its repository root, and `AGENTS.md` from the working folder and every parent. An umbrella folder that groups several repositories therefore loses its resources in two places:

- a session inside one of its git submodules does not see the umbrella's skills, prompts or MCP servers;
- a linked worktree of the umbrella, or of one of its submodules, that lives outside the tree (for example `~/worktrees/svc/feature`) sees neither the umbrella's skills nor its `AGENTS.md`.

Installing those resources globally leaks them into unrelated projects. pi-layers scopes them to the folders they belong to.

## Install

```bash
pi install npm:pi-layers
```

To try it without installing:

```bash
pi -e npm:pi-layers
```

## Define a layer

Put `.pi/layer.json` in the umbrella folder:

```json
{
  "name": "acme",
  "skills": ["skills", "plugins/x/skills"],
  "prompts": ["prompts"],
  "rules": [".agents/rules"],
  "context": ["AGENTS.md"],
  "mcpServers": { "hq": { "command": "./scripts/hq-mcp", "args": [] } }
}
```

Every field is optional. Paths are relative to the layer root and may not leave it.

| Field | Default | Meaning |
|---|---|---|
| `name` | the folder's name | What `/layers`, notices and `inLayer()` call the layer |
| `skills` | none | Skill folders, given to pi through `resources_discover` |
| `prompts` | none | Prompt template folders, likewise |
| `rules` | `[".agents/rules"]` | Rule folders (see Rules) |
| `context` | `["AGENTS.md"]` | Instruction files added to the system prompt when pi has not loaded them itself |
| `mcpServers` | none | Servers in the shape of an `mcpServers` entry in pi's `mcp.json` |

A file that is not valid JSON, has a field of the wrong type, or has a path that is absolute or leaves the layer root is skipped as a whole, and pi shows a warning that names it. An unknown top-level field is ignored with a warning that names the field, so a `layer.json` written for a newer pi-layers still loads.

## Trust

A layer can start processes and add text to the system prompt, so nothing of a layer loads until you trust it. List trusted roots in `~/.pi/agent/pi-layers.json` (or in `$PI_CODING_AGENT_DIR/pi-layers.json`):

```json
{ "trusted": ["/Users/me/work/acme"] }
```

A layer is trusted when its root is at or below a listed path. A layer read from a linked worktree is also trusted when the folder it stands for in the main checkout is, so trusting `~/work/acme` covers its worktrees too. When pi-layers finds an untrusted layer it shows one notice per session with the exact line to add. After you edit the file, run `/reload`.

## How layers are found

For a working folder, pi-layers looks for `.pi/layer.json` in:

1. every ancestor of the folder, with symlinks resolved;
2. when the folder is in a linked worktree, the ancestors of the path the worktree stands for, but only those above the worktree's own repository. A worktree of the submodule `~/work/acme/apps/svc` that lives at `~/worktrees/svc/feature` stands for `~/work/acme/apps/svc`, so it finds the layer at `~/work/acme`. A worktree of `~/work/acme` itself stands for `~/work/acme` and uses its own committed copy of the layer. The walk repeats through every enclosing checkout: a submodule of a superproject worktree that lives outside `~/work`, and any worktree of that submodule, still reach layers above `~/work/acme`, while the superproject's layer is read from the superproject worktree's own copy.

Both walks stop at your home folder (`os.homedir()`): for a folder inside it, home is the last folder checked, so a stray `.pi/layer.json` above home never applies. A folder outside home (another drive, `/srv`, `/tmp`) is walked up to its drive or filesystem root as before, so layouts such as `/srv/work/<umbrella>` keep working. The stop applies to each chain on its own: a worktree in `/tmp` of a repository inside home walks its own folders up to `/`, and the folders it stands for up to home. On Windows the comparison ignores letter case (drive letter included) and treats `\` and `/` alike, so `C:\Users\me` and `c:/users/me` are the same folder; elsewhere it is exact. `resolveLayers(cwd, { home })` takes another home folder.

Inside the worktree's own repository the worktree's files are always used. The main checkout may be on another branch, so its copy is never read.

The git layout is read straight from disk: the `.git` file, the worktree's admin folder and its back-pointer (the shared git folder is taken as the folder two levels above `.git/worktrees/<id>`, not from `commondir`), `core.worktree` in the module's config, and the claimed repository's own `.git`, which has to point at the same git folder before a worktree counts as standing for it. This also covers a superproject that is itself a linked worktree (`.git/worktrees/<id>/modules/...`). `git` is never started. Results are cached and checked against every path they looked at (existence and type, or mtime and size for files that were read), so a repeated lookup costs a few `stat` calls.

Layers are ordered outermost first. With two chains (where the worktree lives and where it belongs), the order is: folders both chains share, folders above the worktree, folders of the umbrella it belongs to, then the worktree itself.

## What a trusted layer contributes

- **Skills and prompts**: their folders, returned from `resources_discover`, inner layer first. Folders that pi already scans for the session (`.pi/skills`, and `.agents/skills` up to the repository root) are left out, so skills do not collide.
- **Same-name skills and prompts**: pi keeps the first skill (or prompt) of a name it meets and drops the later ones, recording each as a `collision` diagnostic with the winner and loser paths (pi 1.8.0: `dist/core/skills.js` `loadSkills`, `addSkills`; prompts in `dist/core/resource-loader.js` `dedupePrompts`). Extension folders are appended after pi's own (`ResourceLoader.extendResources`, `mergePaths`), so a skill from your user or project folders beats any layer's. Among layers, pi-layers passes the inner layer's folders first, so the inner layer wins, as for MCP servers; within one layer the order of its `skills` and `prompts` lists decides. Interactive pi shows the dropped ones at startup and after `/reload` under `[Skill warnings]` and `[Prompt conflicts]`.
- **Context**: each `context` file that pi has not loaded itself is added as a context file titled `Layer <name> instructions (<path>)`. A layer that is a physical ancestor of the working folder already has its `AGENTS.md` loaded by pi, so it is not added twice. A layer reached through a worktree's logical location gets its `AGENTS.md` added.
- **Rules**: see below.
- **MCP servers**: registered with `pi.registerMcpServer()` when the session starts. A stdio server runs in its layer root unless it names a `cwd`; a relative `cwd` is resolved against the layer root. When two layers name the same server, the inner one wins. A server in `mcp.json` with the same name takes precedence, as for any registered server. The built-in MCP support, or another MCP extension, has to be loaded to connect them.

## Rules

Each `*.md` file under a layer's rule folders is a rule. The format matches the rules of [pi-code](https://github.com/ilovepixelart/pi-code)'s `claude-rules`:

```markdown
---
paths:
  - apps/svc/**/*.ts
  - "docs/*.md"
---
Use the service's error type for every thrown error.
```

- A rule without `paths` applies always; it is added to the system prompt as a context file.
- A rule with `paths` is listed upfront as a pointer (file and globs). When a `read`, `edit` or `write` touches a matching file, the rule's text is appended to that tool's result, once per rule. After compaction or `/tree` navigation the rules are armed again.
- Globs are relative to the layer root. `*` stays within a folder, `**` crosses folders, and `{ts,tsx}` and `[abc]` work. A file in a linked worktree also matches by the path it stands for, so an umbrella rule for `apps/svc/**` covers the same files in a worktree of `apps/svc` elsewhere.
- Whole-line HTML comments are dropped from rule text, except inside fenced code.
- Rules apply outer layer first, then the working folder's own repository.

The working folder's own repository counts as an implicit layer for rules: its `.agents/rules` loads without a `layer.json`, so per-repository rules need no configuration. In a linked worktree, the worktree's copy is read. These rules are the repository's own files, so they follow pi's project trust (`ctx.isProjectTrusted()`) rather than `pi-layers.json`. When the checkout root is itself a layer that is not trusted, its rules stay out too.

## `/layers`

Shows the resolved layers for the session's folder, whether each is trusted, what each contributed, any skipped `layer.json`, and the trust file in use. The context it lists comes from the same function that adds context files to the prompt, so it names only existing files that pi did not load itself. Before the first prompt, which files pi loaded is estimated from the `AGENTS.md` (else `CLAUDE.md`) in the folder and its parents; after it, the prompt's own list is used.

## For other extensions

```ts
import { inLayer, resolveLayers } from "pi-layers";

if (inLayer("acme", ctx.cwd)) {
  // only inside a trusted "acme" layer
}
```

- `resolveLayers(cwd, { home? })` returns `{ location, layers, app, warnings }`, outermost layer first. It reads the disk only and ignores trust. `home` defaults to `os.homedir()` (see How layers are found).
- `inLayer(name, cwd?)` is true when `cwd` (default: the process's) is inside a trusted layer of that name. It computes from disk on each call, so it does not depend on extension load order or on the pi-layers extension running.

The running extension also publishes the resolution on pi's event bus:

```ts
pi.events.on("pi-layers:resolved", (resolution) => { /* after every session start or folder change */ });
pi.events.emit("pi-layers:query", { reply: (resolution) => { /* the current resolution */ } });
```

A `pi-layers:query` without a `reply` function makes the extension emit `pi-layers:resolved` again. A query sent before the extension's first session start is answered once that resolution is ready: a `reply` is called then, and a bare query is covered by the `pi-layers:resolved` event the session start emits.

## Non-goals

pi-layers does not load other extensions' code and does not inherit settings or packages from a layer. It writes no files and reads only `pi-layers.json` from your agent folder.

## Credits

- The rule format and behaviour (frontmatter parsing, glob matching, comment stripping, pointer list, lazy attach on file tools) are ported from [pi-code](https://github.com/ilovepixelart/pi-code) v1.10.2, `extensions/claude-rules.ts`, `extensions/internal/path-rules.ts` and `extensions/internal/strip-comments.ts`, MIT, © 2025 Mario Zechner, © 2026 ilovepixelart.
- The checkout resolver (linked worktree and submodule detection, `core.worktree` parsing) is ported from [pi-straw-boss](https://github.com/wayne930242/pi-straw-boss) at `5be26978942f1b74413c6de9f169bdd384f71a1e`, `src/procs/worktree.ts` and `src/procs/gitconfig.ts`, MIT.

## License

MIT
