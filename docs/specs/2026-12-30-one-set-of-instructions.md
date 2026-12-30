# One set of instructions per project

Status: draft for review, 2026-12-30. Two parts that ship separately: reading (part A) and editing (part B).

## Problem

A project's lasting instructions live in `AGENTS.md`, rule folders and the files a layer adds. Two things go wrong today.

- Linked worktrees read their own old copy. On one Mac, `AGENTS.md` differed from the main checkout in 51 of 94 worktrees of one repository, 87 of 138 of a second and 72 of 118 of a third.
- Agents add lines. Nobody sees all levels at once, so the same matter ends up in several places, says different things, and every session pays for all of it.

## What the owner decided

1. Editing a project's instructions belongs in pi-layers. It looks from the working folder up to the user level and picks the level that fits.
2. Every edit is integrated and free of contradictions, and the context must not grow out of hand.
3. A linked worktree reads the base branch's latest version. A file the branch changed itself is read from the branch. No symlinks.

Only lasting statements that everyone on the project needs come here. Temporary rules and personal preferences live elsewhere, for example in pi-straw-boss.

## Part A: worktrees read the base branch

### Which base

`base` in `<agent dir>/pi-layers.json` maps a repository to a ref:

```json
{ "trusted": ["~/projects/umbrella"], "base": { "~/projects/umbrella/apps/web": "origin/develop" } }
```

Without an entry the base is `origin/HEAD`. That guess can be wrong: in two of the three repositories measured, `origin/HEAD` says `main` while work goes to `develop`. `/layers` therefore shows the base in use and where it came from. With neither, the worktree reads its own files, as today. pi-layers never fetches; it uses the ref as last fetched.

### What is read from where

This applies to linked worktrees only. Other checkouts read their disk, as today.

| File | Source |
| --- | --- |
| `AGENTS.md` or `CLAUDE.md` inside the checkout | base, unless the branch changed it |
| `.pi/layer.json` and the context files it lists | base, unless the branch changed them |
| `.agents/rules` and the rule folders of a layer | per file: base, unless the branch changed it |
| Files inside a submodule | the worktree's disk; the base tree holds only a commit id for them |
| Skills and prompts | the worktree's disk, see below |

The branch changed a file when it differs between the merge base of `HEAD` and the base, and the working tree. Uncommitted and untracked files count. A file the base deleted is gone and one the base added is there, unless the branch touched it.

Skills stay on the branch in this version. They carry scripts that run from their folder, and pi keeps the first skill of a name it finds, which is the worktree's own.

### How it reaches the session

pi loads the worktree's `AGENTS.md` itself. In `before_agent_start` pi-layers replaces the `content` of that entry in `systemPromptOptions.contextFiles`, keeps its place, and adds one line: `Version of origin/develop at 1a2b3c4; this worktree's copy is older.` An agent that opens the file on disk then knows why it differs. A probe on pi 1.12.0 confirmed it: after the replacement the rendered prompt held the new text and none of the old.

An older pi that does not render the prompt from the options cannot have an entry replaced. There the branch's copy stays and `/layers` says so. Appending the base version beside it would load two versions of one file.

The base commit is resolved at session start and again after a compaction, and is fixed in between. The prompt stays byte for byte the same during a conversation, so the provider's prompt cache holds.

### Cost

pi-layers reads the disk without starting `git` today. In a linked worktree, part A starts it a few times: resolve the refs, list the branch's changes for these paths, read the blobs through one `git cat-file --batch`. Single calls measured 0.03 to 0.09 s on a loaded Mac. They run in the background from session start and are awaited before the first prompt, for one second at most. On a timeout or an error the session uses the branch's files and `/layers` names the reason.

### Accepted price

An old branch can read a rule that names a script it does not have yet. The owner chose this over reading old rules.

## Part B: integrated edits

One tool, `layers_edit`, with two actions. Its description stays under 300 characters, because every session carries it.

### `look`

Input: the statement and a few search words, in every language the files use. Output, for each level from the working folder to the user level:

- the always-loaded bytes at this level and its budget;
- the entries that hold any of the words, each with an id, file, line and full text.

An entry is one list item with its children, or one paragraph under a heading. Its id is made from the file and a hash of its text. `look` reads the base branch, never the disk of a worktree. It returns entries only, not whole files.

### `apply`

Input: the edit as a whole.

- `text`, `level` and `form` of the new wording.
- One answer for every entry `look` returned: `keep`, `merge`, `replace` or `remove`, each with a reason. A missing answer refuses the edit and names the entry.

There is no action that only appends.

**Choosing the form.** Cheapest first: a check in the tool concerned or a stream rule (TTSR), a rule with `paths`, a skill, and last a sentence in an always-loaded file. The tool asks why the cheaper forms do not fit when the last one is chosen.

**Choosing the level.** The lowest level that covers every place the statement holds. It moves up when a second project needs the same, and the lower copies go.

### Checks in code

1. Every entry still has the hash `look` saw. Otherwise the agent looks again.
2. No always-loaded file set grows. An edit that adds bytes to a level takes at least as many out of it. A repository with no instructions yet may start with up to 2 KB.
3. No sentence stands twice in what one session loads.
4. Files and links the text names exist on the base.
5. A stream rule passes its own `blocks` and `allows` samples.

### Check by a fresh reader

One model call without the conversation reads the always-loaded text as a session would see it after the edit, all levels together, plus the rules on the same matter and the entries before the edit. It reports only contradictions, repeats and lost meaning, each with the two passages. This also catches an entry that `look` missed because it used other words.

A finding sends the edit back. The writer cannot wave it through. After the third refusal the edit and the open findings go to the user. When the call itself fails, nothing is written.

The model is `reader` in `pi-layers.json`, else the session's own model.

**Statements of the owner that contradict each other.** The later one wins when both speak of the same case. When that is not clear, the agent asks him with both passages.

### Writing

- The commit is built from the base with git's plumbing and a temporary index: `read-tree`, `update-index`, `write-tree`, `commit-tree`, then `update-ref` with the expected old value. No checkout is made and no working tree changes.
- It goes to one branch per repository, `agents/next`, made from the base. While that branch is unmerged, `look` reads it instead of the base and later edits stack on it, so two edits cannot contradict each other unseen. When the base has moved, the branch is rebased first; a conflict refuses the edit.
- The agent delivers that branch the way the project delivers any change. `"deliver": "push"` for a repository in `pi-layers.json` pushes to the base instead, as a fast-forward only. It is off by default, and refused where the repository has commit hooks, since plumbing does not run them.
- The commit message carries the owner's words and the date. The file does not.
- An edit across repositories is several commits. The new wording lands first and the old copies are removed after it has landed, so nothing is missing in between. `look` lists removals still owed.

### User level

`~/.pi/agent/AGENTS.md` can be generated, and an edit there is lost at the next install. `sources` in `pi-layers.json` maps a generated file to its source files, in order of preference. New text goes to the first. A later source changes only when an entry that stands there is merged, replaced or removed. The first one should be a private repository. Without a mapping the file itself is edited and `look` says so.

## Not included

- Skills from the base branch.
- Reading the base in checkouts that are not linked worktrees.
- Moving old notes into projects. That is a user of part B, under the same budget.

## Tests

Generated repositories only.

Part A: an old worktree gets the base text; a committed, uncommitted and untracked change of the branch each win; a file the base added or deleted; a submodule's worktree; `develop` configured against `origin/HEAD` on `main`; no remote; a timeout; the prompt stays identical when the base moves during a conversation, and changes after a compaction; the main checkout starts no `git`. Start time before and after, in a main checkout and in a linked worktree.

Part B: a missing answer, a changed entry, a growing level, a repeated sentence, a dead link and a failing sample are each refused; a reader's finding and a failed reader call write nothing; two edits in a row stack; a moved base; a conflict; an edit across two repositories; a generated user file; no working tree changes in any case.

Acceptance: a fact recorded from a worktree lands once, at the right level, and a new session in another old worktree of that project reads it without a rebase. A branch that changed its instructions still reads its own.
