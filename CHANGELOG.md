# Changelog

Notable changes are recorded here in [Keep a Changelog][format] style.

## [Unreleased]

## [0.4.0] - 2027-01-01

### Added

- A session in a linked worktree reads context files, layer context and rules from the base branch of each repository, except the files its own branch changed. `base` in `pi-layers.json` names the ref for a repository; the default is `origin/HEAD`. `/layers` shows the ref and commit used.
- The resolved event carries `rules`: the path and full text of each effective rule file.
- `layers_edit`, a tool that edits a project's or the user's instructions as a whole: `look` shows what every level says on a matter, `apply` takes the new wording with an answer for each entry. Checks in code and a fresh reader refuse repeats, contradictions, lost meaning, dead references and growth past a budget.
- Edits are committed to `agents/next`, one branch per repository, without touching a working tree or pushing; the target `branch` writes the current checkout instead.
- `sources` in `pi-layers.json` maps a generated user file to the files it is made from, and `budget` allows a level more always-loaded bytes.
- `pi-layers:check-stream-rule` asks a TTSR extension to run the samples of a new stream rule.
- `layers_edit` names a repository it may not read, and says that only the user can trust it, with `trusted` in `~/.pi/agent/pi-layers.json` and `/reload`.

### Changed

- `edit` and `write` are blocked on the instruction files `layers_edit` governs, while that tool is active.
- The first prompt waits up to one second for the base, then uses disk files until the next prompt after the read finishes.
  Background reads stop after ten seconds, on replacement or at shutdown.
- `/layers` explains skipped reads and invalid base configurations, which now affect only their own repository.
  Inline rules flag text that differs from disk.

### Fixed

- Disabling native context discovery preserves layer context and updates existing native entries, including in options retained for a forced prompt.
- Nested worktrees use the inner checkout’s instructions, and explicit context files load independently.
- Git reads ignore inherited repository variables, disable external helpers and no longer require the `--no-lazy-fetch` option.
- `log.diffMerges` in a Git configuration no longer runs a merge driver during a base read.
- When the branch changed an instruction file that the base moved, removed or no longer loads, the repository stays on disk with a notice. Its text no longer loads beside the base's copy under another name.
- Renames, links and changed lists are judged by what a session loads from each side, so an untouched branch follows them and a changed one keeps its text or says why. A change to another field of `layer.json` no longer hides the base's `rules` and `context`.
- CRLF line endings written by `core.autocrlf` no longer count as a change of the branch.
- A failed Git read names its repository and reason and leaves the others their base. `/layers` mentions a skipped base only in linked worktrees.

## [0.3.0] - 2026-12-30

### Added

- `/loads [word]` shows what this session has loaded: context files and rules with their state, rules left to other roles, rule files of other extensions, skills and tools. It shows names, paths and sizes, never contents.

## [0.2.0] - 2026-12-30

### Added

- Limit a rule to roles with `agents: [reviewer, worker]` in its frontmatter (`main` for a session that is no child). Rules without it apply to everyone, as before.
- Publish `ruleDirs`, the absolute trusted rule folders, on `pi-layers:resolved` and in the query.

### Changed

- Leave stream rules (`condition`, `ttsr_trigger`, `ttsrTrigger`) out of the prompt and of file touches; an extension that watches the stream applies them. `contributes.rules` lists only what this session gets.
- Show one line per rule in `/layers`, with its kind and roles, and warn there about an invalid `agents`.
- Parse `agents` with the `yaml` package, a new dependency.

## [0.1.4] - 2026-12-05

### Fixed

- Register servers with `pi-mcp-adapter` when installed, preserving its native fields while translating Pi’s disable, hidden tool, timeout and OAuth callback settings and rejecting legacy SSE.
- Add Pi’s hidden tools to the adapter’s exclusion list and reject invalid `exposure`, `toolExposure` or `enabled` settings rather than exposing tools.
- Resolve relative `requestHeadersCommand.command` paths from their layer root, leaving environment references and arguments for the adapter.
- Keep unchanged MCP registrations on refresh and close changed or removed connections in parallel under one five-second deadline, including on shutdown.

## [0.1.3] - 2026-12-04

### Added

- Warn once per startup or `/reload`, per trusted layer, about `skills`, `prompts`, `rules` and `context` paths its `layer.json` lists that do not exist, and show them as `missing` in `/layers` and the resolved event.

## [0.1.2] - 2026-12-04

### Fixed

- Refuse `layer.json` paths that leave the layer root through `\` separators or drive forms (`..\x`, `C:x`, `\x`) on every system.
- Read `layer.json` paths in the `/` form on every system, so `a\b` means the folder `a/b`.

## [0.1.1] - 2026-12-04

### Changed

- Stop each layer search at the user's home folder, inclusive, when the search starts inside home.
  Searches starting outside home still reach the drive or filesystem root.

### Fixed

- Give inner layers precedence over outer layers for skills and prompts with the same name.

## [0.1.0] - 2026-12-04

### Added

- Discover directory layers across Git submodules and linked worktrees, including nested checkouts.
- Load skills, prompt templates, instructions, and MCP servers from trusted layers.
- Load path-scoped Markdown rules from layers and use pi's project trust for the checkout's own rules.
- Show resolved layers, contributions, warnings, and trust with `/layers`.
- Expose layer lookup helpers and publish or query the running extension's resolution on pi's event bus.

[format]: https://keepachangelog.com/en/1.1.0/
[0.1.4]: https://github.com/wayne930242/pi-layers/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/wayne930242/pi-layers/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/wayne930242/pi-layers/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/wayne930242/pi-layers/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/wayne930242/pi-layers/releases/tag/v0.1.0
