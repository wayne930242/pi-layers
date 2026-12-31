# One set of instructions per project

Status: reviewed twice, 2026-12-30; both parts are built. Two parts that ship separately: reading (part A) and editing (part B).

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

Keys are compared with the logical path, so a worktree of a submodule matches too. Without an entry the base is `origin/HEAD`. That guess can be wrong: in two of the three repositories measured, `origin/HEAD` says `main` while work goes to `develop`. `/layers` shows the base in use and where it came from. With neither, or without a merge base (a shallow clone), the files on disk are used and `/layers` says so. pi-layers never fetches; it uses the ref as last fetched.

### Which sessions

Sessions in a linked worktree, and in a submodule inside one. For them the rule applies to each repository on the way up: the worktree's own files come from its base, and every layer above comes from the base of the repository that holds it. An umbrella's main checkout can be far behind, so a statement placed there would otherwise not arrive.

Sessions in any other checkout read the disk, as today, and start no `git`.

Of two layers with the same logical root only the inner one loads. Today a worktree inside its own main checkout gets both.

### What is read from where

| What | Source |
| --- | --- |
| pi's context file in each folder, layer context files, rule files, `rules` and `context` in `.pi/layer.json` | base, unless the branch changed them, see below |
| `name`, `skills`, `prompts` and `mcpServers` in `.pi/layer.json` | disk; they point at files and programs of the checkout |
| Files inside a submodule | disk; the base tree holds only a commit id for them |
| Skills and prompts | disk in this version; their scripts run from their folder, and pi keeps the first skill of a name, which is the worktree's own |

**Three sides, compared by what loads.** pi-layers compares the merge base of `HEAD` and the base (the fork), the base, and the checkout: for each folder the file pi picks, each context file and each rule file, with the file its links lead to and the text. How a file came to load does not matter, be it a rename or a link, so none of these has to be recognised.

- What is the same on the branch as on the fork is taken from the base, whatever the base made of it.
- What the branch added, removed or changed wins. Uncommitted, untracked and ignored files count. Line endings alone are no change, since Git may write CRLF to disk (`core.autocrlf`).
- What the branch has and the base had after the fork has landed, in the text and in every link that leads to it. It does not count, so a change that was squash-merged and later improved on the base is read from the base. A branch that restores a version from before the fork has changed the file.
- The name and the text are decided apart. A file the branch wrote keeps its text under every name it loads by; a file the branch only links to or lists has the base's text.
- `rules` and `context` are lists, merged on their own: entries each side added or removed since the fork are both applied. Files are compared wherever any side lists them, so a folder one side lists brings the files of both. A change to another field of `layer.json` does not touch the lists.

**Changed here, moved there.** The whole repository is read from disk, and the notice and `/layers` name the file and say to update the branch, when

- the branch changed something that the base moved, removed, replaced by a link, or stopped listing; this holds too when the base used the name again for another text, and when the branch put another file of the folder before the moved one; or
- something the fork loaded is gone on both sides and the branch wrote any instruction, which may now hold its text.

Which file of the base succeeds which file of the branch could only be guessed from their likeness, and a wrong guess loads two contradicting versions or loses one. Renames the branch has no part in need no guess. A rule the branch only deleted and the base renamed loads under its new name: the base still wants it, and the branch says so again by deleting that one.

Not noticed, for the same reason: the base moves a file, edits it and uses the old name again, all in one commit; or it splits a section out into a new file. A branch that edited that file then loads its own version beside the base's new one until it is updated.

**Context files go by folder.** pi loads the first of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD` in a folder. Each side makes its own pick, and the picks are compared: an override file the branch added wins the folder. pi's entry is replaced, inserted in folder order, or removed. An entry from the main checkout of the same repository is removed. Nothing is inserted when pi's context files are switched off.

**Links** in the base tree (mode 120000) are followed inside that tree, for files and folders. A link that leaves the tree is read from disk; where its target is missing, the checkout's own file stands in.

### How it reaches the session

- **Context files.** In `before_agent_start` pi-layers edits `systemPromptOptions.contextFiles` in place. An entry read from a base whose copy on disk differs gets one line: `Version of origin/develop at 1a2b3c4; the copy on disk differs.` An agent that opens the file on disk then knows why. A probe on pi 1.12.0 confirmed that the rendered prompt then holds the new text and none of the old. An older pi that does not render from the options keeps the disk's files, and `/layers` says so.
- **Path rules.** The pointer to a rule read from a base names no path to open. It says that the text arrives with the first matching file.
- **Stream rules (TTSR).** Other extensions load these from `ruleDirs` on disk. The resolved event therefore also carries the path and text of every effective rule. The event is sent again when the base versions are ready. The TTSR extension has to read those. Until it does, stream rules come from the disk and `/layers` says so.
- **`/loads`** reports the files of the last prompt.

The base commits are resolved at session start and again after a compaction, and are fixed in between. The prompt stays byte for byte the same during a conversation, so the provider's prompt cache holds.

### Cost

Each repository on the way up needs a few `git` calls: resolve the refs, list the fork and the changes for these paths, read the blobs through one `git cat-file --batch`. Single calls measured 0.03 to 0.09 s on a loaded Mac. Repositories run in parallel, in the background from session start, and are awaited before the first prompt for one second at most. On a timeout or an error the session uses the disk's files, shows one warning, and stays that way until the next compaction.

`git` runs only in trusted projects and layers, with `core.fsmonitor=false`, `--no-ext-diff` and `--no-textconv`, because a repository's own configuration can name programs to start.

### Accepted price

An old branch can read a rule that names a script it does not have yet. The owner chose this over reading old rules.

## Part B: integrated edits

One tool, `layers_edit`, with the actions `look` and `apply`. Its description stays under 300 characters, because every session carries it.

pi-layers blocks `edit` and `write` on the files the tool governs and names the tool. Governed files are, in a repository with a base: the root's context file, the rule folders, the context files a layer lists, and any nested context file this session has loaded. The user-level context file and every file in `sources` are governed too, with or without a base. The block applies only where `layers_edit` is active and the file is not in an unresolved merge. `bash` is not covered.

### Where an edit goes

- **`next`**, the default: a commit on `agents/next`, a branch from the base, one per repository. This is for a statement that holds from now on.
- **`branch`**: the working tree of the current checkout, left uncommitted. This is for a change that belongs to the branch's own work, such as documenting a command the branch adds.

For `branch`, `look`, the checks and the reader use the version this session reads. The file is written as that version plus the edit, so a file the branch had not changed starts from the base's text and loses none of its newer statements. The checkout is the one the level lies in, else the session's; `look` and the report name it. Files in its submodules are not part of it: they are changed through `next`.

Both take the same checks. Without a base, `next` refuses and says which `base` entry to add.

### `look`

Input: the statement, the target, a few search words in every language the files use and, once known, the level. Output, for each level from the working folder to the user level:

- the always-loaded bytes at this level and its budget;
- the entries that hold any of the words, each with an id, file, line and full text;
- removals still owed, see below;
- the commit it read and the repositories it searched.

An entry is one list item with its children, one paragraph, or any other block such as a table or a code block. Its id is made from the file, a hash of its text and its number among equal ones.

When the chosen level lies above the checkout, `look` also searches the repositories below that level and returns their matching entries: the submodules of an umbrella, and for the user level the repositories named in `base` and `trusted`. One that is not trusted is named and never read, also when the level itself lies in it. Without this, a statement moved up could repeat or contradict one in a project nobody looked at.

`look` returns at most 8 KB. Beyond that it gives counts per file and asks for narrower words. For the target `next` it reads `agents/next` where that is open, local and remote, else the base.

### `apply`

Input: the edit as a whole.

- `text`, `level`, `form` and target of the new wording.
- One answer for every entry `look` returned: `keep`, `merge`, `replace` or `remove`. The last three take a reason. A missing answer refuses the edit and names the entry.

There is no action that only appends.

**Form.** Cheapest first: a check in the tool concerned or a stream rule, a rule with `paths`, a skill, and last a sentence in an always-loaded file.

**Level.** The lowest level that covers every place the statement holds. It moves up when a second project needs the same, and the lower copies go.

### Checks in code

They judge the final state of the whole edit, all repositories together.

1. **Nothing moved.** If the tip changed since `look`, `apply` repeats the search and refuses when an entry has no answer or another text. The tip the checks ran on is the expected old value when writing.
2. **Budget.** Each level has a budget in always-loaded bytes: the larger of 2 KB and its size when the tool first saw it. Pointers to path rules and skill descriptions count. An edit that would pass it takes as much out of the same level. When nothing there can go, the user decides.
3. **No repeat.** No sentence stands twice in what one session loads.
4. **No dead reference.** Files and links the text names exist in the version it lands on, or the repository ignores them. A name the replaced entry had already passes, and so does a relative name at the user level, where each project has its own files.
5. **Samples.** The TTSR extension runs a stream rule's `blocks` and `allows` samples. Without that extension a stream rule is refused.

### Check by a fresh reader

One call to the session's model, without the conversation. It reads the always-loaded text as a session would see it after the edit, all levels together, plus the rules on the same matter and the entries before the edit. An edit above the checkout gets one such view for each repository with a match. The reader reports only contradictions, repeats and lost meaning, each with the two passages. A finding, and a repeat found in code, blocks only when one of its passages is text the edit adds or changes; others are listed. This also catches an entry that `look` missed because it used other words.

A finding sends the edit back. The writer cannot wave it through. After the third refusal the edit and the open findings go to the user, or from a child to the session above it, and edits of that level rest until the next message or answer. A passage the reader did not quote word for word counts as the edit's. When the call itself fails, nothing is written.

**Statements of the owner that contradict each other.** The later one wins when both speak of the same case. When that is not clear, the agent asks him with both passages.

### Writing to `agents/next`

- The commit is built with git's plumbing and a temporary index: `read-tree`, `update-index`, `write-tree`, `commit-tree`, then `update-ref` with the expected old value. No checkout is made and no working tree changes. A link is followed and its target edited.
- `apply` refuses while a worktree has `agents/next` checked out, and names it. Moving the branch under a checkout would leave the reverse of the edit staged there. Delivery works from a detached checkout or a branch of another name.
- **Landed** means that merging `agents/next` into the base gave the base's own tree, at the base's tip or at any base commit since the merge base. This also holds after a squash merge. The next edit then continues `agents/next` with a commit that has the base's tree and two parents, the old tip and the base. It pushes as a fast-forward, and an entry the base has deleted since does not come back.
- **Base moved** while the branch has not landed. The base is merged in with `git merge-tree --write-tree` and a commit with two parents. The branch is never rebased and never needs a forced push. On a conflict, `look` shows the open edits against the new base and the agent settles them in one edit.
- When the local and the remote `agents/next` have diverged, `apply` refuses and says so.
- The tool does not push. The agent delivers the branch the way the project delivers any change, so the project's own hooks, checks and reviews apply.
- The commit message gives the reason and the date in neutral words, never a quote from the conversation or a path of this computer: others can read the repository.

**Several repositories.** One commit each. The new wording lands first and the old copies go after it has landed, so nothing is missing in between. The first commit lists what is owed as trailers, `Removes: <repository> <file> <entry id> <file>#<hash>...`: the copy, and each statement it waits for. `look` reads them in the history of `agents/next`, local and remote, since a squash merge drops them from the base. What the files say now decides, however it got there:

- all of the wording stands in the base: `look` offers the removal, until the copy is gone;
- a part of it stands on `agents/next` only: the removal waits;
- a part of it stands on neither, because it was taken back or worded anew by hand: nothing is owed, and the copy is an entry like any other.

The hash covers a statement with the header of its file and the headings it stands under, since they say what it is about. Of several edits that moved a copy, one whose wording still waits is enough to wait. A copy whose wording is itself owed, as after a move up and back down, is not offered.

The trailers only remind and hold back; they never free a removal. Every removal without a new wording in its place is checked by itself: each entry of the same `look` that stays in another repository has to stand in its base, whatever else the edit does. An open edit counts too, since the tool cannot tell what it is about; it is settled first.

An edit that words waiting wording anew hands its removals on to the new wording. A wrong guess leaves a copy too many, never one too few. The ids are made from the path in the repository, so every checkout finds the entry.

### User level

`~/.pi/agent/AGENTS.md` can be generated, and an edit there is lost at the next install. `sources` in `pi-layers.json` maps a generated file to its source files, in order of preference. `look` then reads the sources. New text goes to the first, which should be a private repository. A later source changes only when an entry that stands there is merged, replaced or removed.

Without a mapping the file itself is edited: under a lock, with the hash compared again, and replaced by a rename.

## Not included

- Skills from the base branch.
- Reading the base in sessions outside linked worktrees.
- Rule folders that other extensions read from disk themselves, `.claude/rules` and `.pi/rules`. `/layers` says that these come from the disk.
- Pushing, or merging `agents/next`.
- Moving old notes into projects. That is a user of part B, under the same budget.

## Tests

Generated repositories only.

**Part A.** An old worktree gets the base text. A committed, an uncommitted and an ignored change of the branch each win; one that landed by squash does not, and a revert to an older version does. A rule file renamed on the base and changed on the branch loads once. A file the base added, deleted or renamed between `AGENTS.md` and `CLAUDE.md`; an override file. A linked file and a linked rule folder. A worktree inside its main checkout gets one version. An umbrella whose main checkout is behind; a submodule inside a linked umbrella worktree. The base's `layer.json` moves `skills/` and the worktree keeps its skills. `develop` configured against `origin/HEAD` on `main`; no remote; no merge base; a timeout. The prompt stays identical when the base moves during a conversation and changes after a compaction. Sessions elsewhere start no `git`. Start time before and after.

**Part B.** Refused: a missing answer, a changed or new entry since `look`, a passed budget, a repeated sentence, a dead reference, a failing sample, a checked-out or diverged `agents/next`, a plain `edit` of a governed file, the user-level file included. A reader's finding and a failed reader call write nothing. Two edits in a row stack. A squash-merged `agents/next` goes on as a fast-forward, an entry deleted on the base stays deleted, and the owed removal is still listed. Target `branch` on an unchanged old file keeps the base's newer statements. An old repeat elsewhere does not block an edit. A moved base, with and without a conflict. A move upwards from one of two repositories shows the other's copy, and the owed removal is listed until it is done. A generated user file and a plain one. No working tree changes except for the target `branch`.

**Acceptance.** A fact recorded from a worktree lands once, at the right level, and a new session in another old worktree of that project reads it without a rebase, also when it was placed in the umbrella. A branch that changed its instructions still reads its own.
