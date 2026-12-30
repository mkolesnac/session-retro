---
name: retro
description: "Use when the owner asks where this session's tokens or wall time went, whether its cost was avoidable, or which of its mistakes a mechanical check could have caught: profiles the session from its transcripts and proposes harness changes (a shared script, a hook, a checker, a brief rule) under a quality guard. Sets the project up on the first run. Takes no arguments."
---

# /session-retro:retro

Profile **this session** from its transcripts and propose two kinds of harness
change:

- **Cost.** Where the tokens and the time went, and what change would
  make the next session like it cheaper or faster **without lowering the
  quality of what it produces**.
- **Prevention.** Which mistakes the session made that a mechanical check
  could have caught, and the check that would catch them next time. The
  evidence is a mistake that reached the user, or one that a late gate
  caught after the work was built on it.

Harness means anything outside the product: a source-fetching script, a hook, a
command's orchestration and subagent briefs, a checker or ratchet test under the
project's script folders or beside the code it guards. The project's own
harness is named in its retro instructions file (Step 0); where that file is
silent, find the project's equivalent and say what you found.

**Tokens and time count the same.** A change that takes a tenth off the run time is
worth as much as one that takes a tenth off the tokens, and neither needs the other.
So the retro looks for each in its own pass (Step 2 for the tokens, Step 2a for the
time) and ranks what it finds in one list (Step 4).

This is not the project's knowledge command. That one asks *what knowledge should
be written down* and routes prose into the project's instruction files. This one
asks *what tooling change removes a cost or catches a mistake*. A mistake that
needs judgement to spot (a design choice, a misread requirement, a wrong
product call) is knowledge, not a check: name it in one line for the knowledge
command (instructions, Harness → **Knowledge command**) and do not propose it
here. The same goes for any domain or design learning found along the way.

The owner runs this to find out whether the session's cost was avoidable, so
the skill profiles the session it runs in. It takes no arguments. Started first
thing in a fresh session (after `/clear`, the cheap way to look at a long
session), it is about the session before: Step 1's profile takes that one.

**One kind of waste is invisible inside a single session: the script every
session writes again.** A screenshot loop, an image crop or a PDF fetcher
costs a few turns each time, so no single session's retro ever proposes the
shared tool, while the transcripts show the same kind of script written in
thirty sessions. The profile therefore also compares the throwaway scripts
this session wrote with every other session's of the last 30 days, and with
the project's committed scripts. Judged against that history, a cheap repeat
is not cheap.

**Your memory of the session is not the evidence.** After hours of work,
compaction has dropped the session's early history, and you only ever saw your
subagents' final reports, not their work. The transcripts on disk hold both,
and the profiler reads them. Your memory is still useful for one thing: you
know what the run was *trying* to do, which helps you judge whether a repeat
was accidental. Confirm that judgement in the transcript, not from recall.

**Keep the retro itself lean.** Every turn here re-reads this session's whole
context. In a session that has grown to 400k tokens, each turn costs about
40k input-token equivalents. Read the report, drill in with targeted
queries, and do not re-read large files you already know.

**Try nothing out in the project's folder.** Until the owner approves a proposal, no command
of yours changes a project file, not even one it puts back. To run a draft (a changed script,
a regrouped list), copy what it needs to a new folder outside the project and change the copy.
The call that makes the copy begins with this line, on its own:

```
T=$(mktemp -d "${TMPDIR:-/tmp}/draft.XXXXXX") && cp -R <what the draft needs> "$T"/ && cd "$T" || exit 1
```

Every later call that works in the copy begins with `cd <the copy's full path> || exit 1`, on
its own line. Where the copy could not be made or entered, `|| exit 1` ends the call; without
it, the rest of the script writes to the project's own files. `set -e` does not end it: the
Bash tool runs a command where the shell ignores `set -e`.

**One name to call.** The plugin's files are reached only through the
`session-retro` command: `session-retro <command>` runs a command, and
`session-retro docs path <name>` prints the path of one of the plugin's docs.
Never write or guess a path into the plugin, and never run a plugin file
directly. One exception: where the shell answers `session-retro: command not found`,
run `"${CLAUDE_PLUGIN_ROOT}/cli/session-retro" <command>` in its place, in every call.

---

## Step 0: Settings and instructions

1. Run `session-retro config show --json`. Its `settingsFound` says whether the
   project has a settings file (`session-retro.json` at the main tree's root),
   and `settings` and `isDefault` say what the retro will use. Every key is
   described in `session-retro docs path settings`.
2. **No settings file: set the project up now.** Run `session-retro setup --json`.
   It writes nothing and returns what it detected, with an `unsure` list of
   `{ key, candidates, why }` items. Ask the owner with `AskUserQuestion` about
   **the `unsure` items only** (one question per item, detection's first
   candidate as the recommended option, an option to leave it out), because
   everything else the code and the repository already answer. Then run
   `session-retro setup` again with the answers as flags: `--script-dir <folder>`
   for an accepted script folder, `--run-manifest <glob>` for an accepted run
   manifest glob, `--instructions <path>` for a chosen instructions file. It
   writes `session-retro.json` and prints what it detected. Say in one line
   what was written. Never write the settings file by hand.
3. **A settings file exists:** use it as it is. A file that is not valid stops
   every command with the key at fault named: tell the owner, run
   `session-retro setup` to replace it, and go on.
4. **Read the instructions file** (settings → `instructions`, shown by
   `session-retro config show`) if it exists. Its format is in
   `session-retro docs path instructions`. Its `## Harness` bullets say where the
   project keeps what Steps 2 to 5 reach for. A `## Step <n>` section (1 to 5)
   binds that step of this run (`## Step 2` binds Steps 2, 2a and 2b), and any other
   `##` section is a project note that binds the whole run. If the file does not
   exist, the run goes on without it. The Closing offers to write one.
5. If `CLAUDE_CODE_SESSION_ID` is not set (the skill was started somewhere Claude
   Code does not set it), `session-retro profile` says so: report that and stop.

## Step 1: Profile from the transcripts, not from memory

```
session-retro profile
```

The command finds the session through `CLAUDE_CODE_SESSION_ID`, which every Bash
call inherits, and reads this project's transcripts, subagents included. When the
session belongs to a multi-session run (a run manifest matched by settings →
`runManifests` lists it), the profile includes the run's other sessions too: their
main threads appear as `main@<id>`, and the report line "run <manifest> spans N
sessions" says so. A run's agents may carry names that identify their stage or
item (the instructions' Harness → **Agent naming** says how this project does it),
so compare stages and items, not one agent against another. The report runs to a
few hundred lines. The last line is the path of the full JSON profile.
`session-retro profile --help` prints the flags and where the transcripts live.

A session that did nothing before the retro began has nothing of its own to
profile, so the profile is of the session before it, and the report's second
line, "previous session, profiled because...", says which and how it was found.
That session is the one this run is about. Where that line also names sessions
that ended close before it, ask the owner which one they meant
(`AskUserQuestion`) and profile it with `--session <id>`.

Then, once:

```
session-retro lint --json
```

It reads the texts the project gives every session (each `CLAUDE.md` and its imports, the
commands, skills and agents under `.claude/`, the hooks, the instructions file) and lists each
name in them that points at nothing, with `certain` true where the history renamed or deleted
it, the package file has no such script, or an import or a hook script is missing. It calls no
model. A session need not have failed on a name for it to be listed.

**Never `cat` a raw transcript.** A session with a hundred subagents holds
hundreds of megabytes. To drill in, query the JSON profile with `node -e` or `jq`
(every agent's calls with input, result size, duration and error text). Or open
one subagent's file with `grep`.

The `run time` line near the top gives the wall time without the time in which nothing ran
and the session waited on the user. The **run time** is to the time what the total cost is to
the tokens.

Two tables then stand side by side. "Agents by cost" says where the tokens went. "The run's
longest chain" says where the time went: back from the run's end, the agent that ended last,
then the one that ended last before that one started, over every level and parent. Each row
has the agent's share of the run time, the gap before it, and what it read of what the agent
before it made. An agent that is not on the chain ran beside it, so the run did not wait on
it, however long it ran. The JSON profile's `chain` and `time` hold every row. That section is
the evidence for Step 2a.

After them, "Model calls outside the transcripts" appears when commands printed what
model calls of their own cost. A command that starts a model itself (a `claude -p` process, a
request to an API) leaves nothing of it in this session's transcripts, so that cost is in no
other figure of the report. The section gives it by program: the commands that printed a cost, their total, their time, and the
printed line of the cheapest and the dearest. The amounts are the ones printed, so check in the
calls that a program spent them and did not only repeat an earlier command's. A tool that
prints no cost is not listed. The JSON profile's `outside` holds every row.

After the slowest calls, "Cache rewritten after a wait" lists each call at which an
agent wrote its whole context to the cache again because it had waited longer than its
cache keeps it: the cost beyond a warm read, the tokens written, the wait, the cache's
lifetime (`life`, read from the agent's own writes; in the transcripts so far a
subagent's is 5 minutes and the main thread's an hour), the agent's depth, and what it
waited on (its own agents, a slow tool, the user's reply, a notice). The cost follows
the size of the context, not the length of the wait, and it sits in the cache-write
column among ordinary growth, so no other section shows it. The JSON profile's
`agents[].cacheRewrites` holds every row.

After the subagents started more than once, "Checks run again" lists each brief one agent
started again: for each run after the first, its report against the run before's (the same, or
how its count of "fail" words moved), what that agent edited in between, under the heading each
edit falls in, and whether the run's report names that edit (its section, its file, or no). A
run that returned the report of the run before is in no other section as such. The JSON
profile's `rechecks` holds every row.

After the friction, "Failed on a name that does not exist, named in a text the session was
given" lists each call that failed because the command, subcommand or script it ran does not
exist, when an instruction file, a skill's text or a slash command's text the session loaded
names it: where it is named, and the earlier sessions where a call failed on the same name.
Each session fails once and finds the name again, so it looks like a slip; the earlier count
shows the text sends every session into it. The JSON profile holds `calls[].failedName` and
`namedIn`, and `scripts.failedNames`.

Near the end, the report lists the throwaway scripts this session wrote
(scratchpad and `/tmp` files, long `node -e` bodies, interpreter heredocs)
that earlier sessions also wrote. For each kind it gives what the scripts do
(their distinctive calls, tools, hosts and repository areas), how many earlier
sessions wrote one and when, and any committed script that already covers
most of it. The JSON profile's `scripts.groups` gives each earlier session's
id, agent and transcript path. That section is the evidence for the
cross-session rows in Step 2.

Before it, "Committed scripts by wall time" ranks the committed tools (a tracked
script under settings → `scriptDirs`, or an installed plugin's tool) that every
session of the last 30 days waited on: calls, sessions, total, median, longest,
and this session's share. A slow tool costs minutes and almost no tokens, so the
token ranking never surfaces it, and one session's share looks small. Read it
beside "Slowest calls": a tool high in both is the slow-tool row in Step 2.
Totals add up parallel agents' waits, so they measure waiting, not elapsed time.
The JSON profile's `scripts.timeTable` holds every row.

After it, "The same outside input fetched again" lists each committed script
pointed at the same outside page or service (a non-local URL, or `--base` with
`--pages`) in three or more sessions of the last 30 days: sessions, calls, wall
time, the first and last day, and this session's calls. Each such run makes
afresh what an earlier one already made, and nothing else in the report can show
it: inside one session it happens once, and the tool is the shared one. The JSON
profile's `scripts.externalRepeats` holds every row. That section is the
evidence for the outside-input row in Step 2.

After it, "Listed skills the model never invoked" counts the skills the skill listing
gave every agent in the sessions of the last 30 days, the ones the model invoked with the
Skill tool, and lists the rest that three or more sessions listed: each one's characters in
the listing, the sessions that listed it, how often the user typed it as a slash command,
and where its file is (`home`: the project, the user's own folder, or a plugin or Claude
Code itself; the project's are listed first). Every listed skill's name and description are in every call of every agent, the
skill used or not, and one session cannot tell an idle skill from one another session
needs. The JSON profile's `scripts.skills` holds every row.

Then "Messages typed after the first, by what a fresh session would have saved" takes
each message the user typed after the first (a notice from a background task is not one)
with the main thread's calls it led to, up to the next one: their number, their cost, the
context the session had built before it (`carried in`, sent again on each of those calls),
and `fresh`, what the same calls would have saved in a fresh session given only the
message. The figure is an upper bound: a fresh session saves it only where the calls needed
nothing of the session that a line handed over cannot say. Where the retro runs in the
session it profiles, the profile's second line says what each of the retro's own calls
sends again.

The report ends with what the user said after the first message, with each
message's time into the session, and their answers to the questions the model asked
(`answer:`). That list is the starting point for the
prevention pass (Step 2b), and the JSON profile holds each message in full
(`agents[0].prompts`).

What the numbers mean, and what they do not (`session-retro docs path cost-model`
has the full model):

- **Cost is in input-token equivalents** (cache read 0.1×, cache write 1.25–2×,
  output 5×). Use it to rank things against each other. It is not a bill.
- **In a long agentic run, cost ≈ Σ over agents of turns × mean context**, and
  cache reads are almost all of it. So a change saves in proportion to the
  agent-turns it removes, or to the context it keeps out of every later turn
  of that agent. A 60k-character file read on turn 3 of a 150-turn agent is
  paid about 150 times. The same read in the agent's last turn is paid once.
- **A duration is wall time until the result arrived**, which includes waiting.
  `AskUserQuestion` hours are the user, not the harness. An `Edit` that took
  13 minutes was waiting on a permission classifier or on contention, not
  editing. Name the waiting, not the tool.
- **A repeat is not waste until you have read why it repeated.** The profile
  finds the same call made twice. It cannot tell an overlap from an
  adversarial re-verification the project requires on purpose, or from two
  agents reading different sections of one file.
- **A reason given for a load is a claim to check.** Where a command, a script
  or the instructions say why an agent loads more than its task uses, compare
  what it loaded with what its calls and its result used. What it could have
  reached but never opened, cited or acted on was not needed.

If a `## Step 1` section of the instructions adds to this, follow it.

## Step 2: Turn signals into candidate causes

Work down the report from the largest cost in tokens (Step 2a does the same for the
time). For each signal, open the agents it names and confirm the cause in their briefs
and calls before you go on.

**A cause is a claim about events, so establish it from all of them.**
- **Classify every event a proposal counts.** "16 refusals, every one a file
  write" needs all 16 read, with their full error text, from the JSON profile,
  not the first few per agent. A sample shows that a cause *exists*, never that
  it covers the count. Report the split ("14 heredoc writes, 2 runtime paths"),
  and give the remainder its own line rather than folding it into the main one.
- **Read the accepted calls too.** A rule about what a guard refuses ("every
  git command in its own call") must be checked against the calls of the same
  shape that ran. Otherwise it forbids things that work and costs the next run
  turns.
- **A mechanism you read is not one you observed.** A harness behaviour stated
  in a doc (a project doc, a skill, a command) or remembered from earlier
  in the session is a hypothesis, exactly like memory. Confirm it in this
  session's calls, or test it, before it goes into a proposal's Evidence line
  or into any text you write into the harness. If you can do neither, mark it
  `unverified` in Evidence. A retro once built a proposal on a documented
  refusal of which the profile held zero, and a two-minute test showed the call
  ran.

In the table, "the project's source tools", "hooks", "checkers" and "gate
runners" mean what the instructions list under Harness → **Source tools**,
**Hooks**, **Checkers** and **Gate runners**. Where they are silent, find the
equivalent (package scripts, a pre-commit hook, CI configuration) and say what you
found.

| Signal in the profile | Usual cause | Remedy family |
|---|---|---|
| The same URL, search or source-script call in several agents, or sibling briefs whose *task* paragraphs overlap (not just shared boilerplate) | The orchestrating command split work by document or section, but the facts underneath (a provision, a reference page) cut across that split, so each agent verified them again | Split by fact, not by document. Or add one verification stage whose output, a verified-facts file in the run's scratchpad, later stages read instead of re-fetching |
| A large file read by most agents (the command itself, a whole reference document) | Every brief says "read X" when the agent needs one section of it | The brief passes the section (line range, or an extract the orchestrator writes once). Or the file is split so a stage loads only its part |
| A row in "Read before the work began" with 8 or more reading calls, where a text of the harness orders the reading (a command, a skill, a doc or brief either hands the agent) | The text names its docs one by one, or "one after another", or names a file too large for one read, so the agent opens them a call at a time. Each call waits for the model and sends again all that was read before it, on every run | First ask of each file whether the agent needs it at all, and by which step (the question below the table: `carried` is what it cost to keep). For what it must read first, change that text so that it is read together: the files in one list, with the line ranges of a file too large for one read, and the words "read these in one message". Every file is still read, whole where the text said whole, before the work that rests on it. The saving is `resent` and most of the row's `time` on every run: give both for one run, and count the runs in "Sessions opened by the same command". Where no text orders the reading (the agent looked for what it needed, each read led to by the one before), it is the agent's pace: nothing to say |
| One external source reached through many WebFetch / curl / pdftotext / ad-hoc parsing calls, or a source script run with hand-tuned flags over and over | No tool answers the question directly, so agents rebuild the lookup each time | A script among the project's source tools (Harness → **Source tools**), modelled on the ones there: the source's facts in the header, a cache, retries that never turn a failure into "nothing found", exit codes that tell found, not found and inconclusive apart, a pure lib with a test. Then the command or skill that should call it |
| A row in "Failed on a name that does not exist, named in a text the session was given" | The text names a command or script by a name it no longer has (renamed, moved), so every session that follows it fails once and finds the name again: the text's cost, not the session's slip | Correct the name in that text, cited with the earlier sessions' count. A text in an installed plugin: "A cause in an installed plugin" (Step 3) says where the fix goes |
| A broken name with `certain` true in `session-retro lint`, whether or not any session failed on it | The text names a file, script, import, hook or command that the project renamed or deleted, or a package script its package file does not have, so the next session that follows the line fails on it | Correct the name in that text: to the new name the lint gives, or to the one the project uses now, read in the file the lint names (the closest scripts it lists are candidates, not answers). The lint's evidence is the history or the file itself, so no failed call is needed, and the saving is every session that follows the line. A name with `certain` false is not a finding: a run may write that file. The standing load is sizes, not a finding |
| One subagent description spawned more than once | A rerun after a failure: the concurrency cap, the auto-mode classifier giving no verdict, a crashed agent. Or a check run again on each change: the next row | Find the failure in the Friction section. Fix the orchestration (respect the concurrency cap, resume rather than respawn), not the agent |
| A row in "Checks run again" whose runs return the report of the run before, after edits their reports do not name | The command runs a check again on any change to what the check reads (a file's hash, every stage on every round), not on a change to what its findings rest on | Run each item of the check again only when what it rests on changed: record what each item cites, have the check cite all of it, and compare those. A duty that needs everything read goes to the stage that already performs it on every change, or to one stage. Every item whose cited parts changed is still checked afresh, by a new agent where the command asks for one |
| The same refusal across many agents (an isolation guard, a code-reference guard), or "No such tool" | The briefs do not tell agents a rule the harness enforces, or name a tool they lack | Put the rule into the brief. Change a hook (Harness → **Hooks**) only when its refusal is a false positive, and say which |
| High mean context with few tool calls, or a large `report` column | Oversized briefs, or subagents returning essays to a parent that keeps them for the rest of the run | A cap on report length, and findings written to a file that the parent reads selectively |
| Many turns per unit of work (hundreds of calls for one batch) | The agent does by hand what one script could do: a mechanical sweep, a checker run after every edit | A script, or a batching instruction ("run the checker once at the end") |
| `sleep` loops, repeated typecheck or test runs | Polling instead of waiting for a notification, or reruns under contention | Background tasks and Monitor, and the project's own one-run-at-a-time rules (its instruction files or the instructions' notes) |
| A throwaway script kind with **earlier sessions** in the cross-session section, and a **committed** lookalike | The shared tool exists, but nothing on the session's path pointed at it when it reached for a script | Point at it from the brief, command, skill or instruction line the session was reading at that moment (find that line in the transcript). First read the committed script and confirm it really does the job. A lookalike only shares calls, and if it falls short, the proposal is to extend it |
| A throwaway script kind with earlier sessions and **no** committed lookalike | No shared tool exists, so each session writes the same thing by hand | A script under one of settings → `scriptDirs`, with a pure lib and a test, built from the best of the earlier copies, plus the usage line in the command or skill that should call it |
| A row in "The same outside input fetched again": one script pointed at one outside target in many sessions | Every run makes again what an earlier run already made (captures of a reference site, a registry page, a document), because nothing keeps the output between sessions. The command may even say to make it each run. Its saving shows only summed over the sessions | A store for that output, shared by every worktree and reused within a bounded age, with a way for a run to take a target afresh when it has reason to: the run copies what the store holds into its own scratchpad, takes only what is missing or old, and saves it back. Then the command's text that said to make it each run. First read why the runs repeated it, in at least three of the sessions' transcripts: a target whose content changes between runs, or one the command must read fresh, is not a candidate |
| A row in "Cache rewritten after a wait" whose wait was on the agent's own agents, at depth ≥ 1 | A subagent coordinates: it reads a lot, then starts agents and waits on them longer than its cache lives. When they report, its whole context is written again at the write price, on every run of the command | Have the main thread start those agents, since its cache outlives the wait (its `life` in the section says so), and give it what the coordinator did after they reported. Or have the coordinator start them before it reads, so the context that waits is small. The same agents do the same work. A wait on a slow tool is the slow-tool row; a wait on the user's reply is the owner's pause: give its cost in the overview, propose nothing |
| A row high in "Messages typed after the first" (`fresh` a large share of the session's cost): a message typed once the work was done, most often after a break longer than the cache lives | A step the owner asked for at the end (commit, merge a branch, open a pull request, a retro, apply a retro's proposal) ran in the session's whole context: each of its calls sent again all the session had built, and the first after the break wrote it all to the cache again | Read what the message's calls used. Where they needed only what one line can hand over (a branch name, a proposal's text, the files to commit), the overview gives what the message cost, what a fresh session would have cost, and the line to type there after `/clear`, every check of the step kept (the tests before a merge). How the owner works is theirs, not the harness's: no proposal, no edit. Where the calls used what the session read or decided (a correction of the work, a question about it), the context was the work's: nothing to say. An answer to the model's question is read warm while the cache lives, so it is never a finding on its own; a later one is the reply row of "Cache rewritten after a wait" |
| Rows in "Listed skills the model never invoked" whose `home` is `project`: the project's skills, listed to every agent for a month, that the model never invoked | The skill is one the user starts by typing it, or one nobody uses, but its description is in the context of every agent's every call | `disable-model-invocation: true` in each such project skill's frontmatter (under `.claude/skills/` or `.claude/commands/`): Claude Code then leaves its description out of the context, and the user can still type it. What is lost is Claude starting the skill unasked, which the month shows it did not do: the proposal's quality line says so. Never a skill the model invoked, never a plugin's skill (whether the field hides those is not documented), never a deletion |
| A committed script high in "Committed scripts by wall time" (hours in total across many sessions, or minutes of median per call) and among this session's slowest calls | The tool itself is slow on every run: fixed waits, a page behaviour that stalls the browser, one page load per call where one would serve all. Its time is waiting, so the token ranking never shows it | Time the script's phases once, in the browser or the process it drives, and find where the time goes. Fix the slow phase, never by cutting what the output shows, and prove the output unchanged: capture before and after and compare pixel for pixel (or byte for byte), and run the old script twice first, since some outputs differ run to run on their own. A worked case: a capture script's page held every scroll for about 400 ms through smooth scrolling, so three captures took 193 s, and take 27 s with it off |

**Confirm a cross-session kind before proposing from it.** The match is
mechanical (shared calls, weighted by rarity), so open at least three of the
earlier sessions' scripts. Use their transcript paths from the JSON profile
and `grep` for the file name; never `cat` a transcript. Check that they do
the same job, not merely use the same API. Report the count you confirmed,
not the count the profile printed.

The table is a starting point. A cost driver that fits no row is still a
candidate, held to the same bar. A `## Step 2` section of the instructions adds
rows or rules.

**Then ask of each agent that holds a large share of the cost: what of its
context did its later turns still need?** The rest was sent again on every turn
all the same, and an agent that starts fresh would not have carried it. Whether
fresh agents would have cost less is a figure: work it out from the profile
before you propose them or set them aside. The sum, and how to tell whether
later work needed the earlier, is in the cost model
(`session-retro docs path cost-model`, "Sizing long agent runs"): read it before
you settle this either way. Judge it beside any other saving in the same agent,
not instead of it. A proposal for fresh agents also says whether they run one after
another or side by side, with what each does to the time and to the tokens (Step 2a).

**And ask of agents that each take a group of units under one load (a set, a batch, a
shard): which units is each part of the load there for?** A part that serves only a few
units of a group, while another group already loads it, is paid by every agent of the
first group for those few. Moving those units to the group that already loads it takes
that part out of the first group's load, and every unit is still worked with all it
needs. Work out the load before and after from the profile, counting what the receiving
group must add.

**And ask of each program under "Model calls outside the transcripts": does what one
call costs fit what goes into it and what comes out?** Read in the tool's code what it
gives the model, and in a result what the model answered, and size that
(`session-retro docs path cost-model`, "Model calls outside the transcripts"). A call
that costs several times as much carries something its work does not use, and every run
pays for it again. That the call is a check that has to stay does not answer the
question: the check stays as it is, and only what it carries beside its work goes. The
printed cost is observed even where its cause is not. Then the proposal is to find the
cause and remove it: have the tool print the tokens each call is sent and answers, measure
one call with and without the suspected load, and keep the change that removes it. Mark
the suspected cause `unverified`; its saving is the part of the cost the work does not
explain.

**And ask of each check run again: what could this run find that the run before had not?** Only
what changed since, and only where its work goes through the change. Find where it goes in its
report and its transcript, and the change in the edits between the runs. A run that returned
the report of the run before, after edits outside its work, was started by what it reads, not
by what it checks. A reason given for running it again on any change (a duty over everything it
reads) is a claim to check like any other: find the stage that already performs that duty on
the same input.

## Step 2a: Find where the run could have been shorter

This step is for a run someone waited on: **where the run time is under 15 minutes, and so is
the command's usual run, skip it.** The run is as long as its longest chain, so only a change to what is on the chain makes
it shorter. **Take every agent and every gap on the chain that holds 5 % of the run time or
more, largest first, and settle for each: could it have been shorter, or have run beside
something else?** Where the chain is empty, take the main thread's own stretches: its slow
calls, and the units it worked through. Skip only a wait on the user. For each, ask:

- **Is it one agent that took several units in turn** (pages, screens, files, messages)?
  Units that need nothing of each other can each have an agent, all started together. They
  then take as long as the longest unit.
- **Did it need the agent before it to end?** It did only when it used something that agent
  made or decided. Then ask whether it needed all of it, or could have started once a
  first part was there.
- **Did it wait on something it never used**, or that only a later step uses? Then that runs
  beside it.
- **Did it check or review something that had nothing to find yet** (an empty starter, a copy
  nobody had changed), when the same check runs again on the finished work? Then the first
  one goes.
- **Was it slow inside**: a tool with fixed waits, or a wait longer than what it waited for?

**What ties two pieces of work is what one uses of the other, not the order they ran in.**
Read it in the briefs, the files each read, the reports each was handed and the scripts
they ran. These are not ties:
- **The project's text gives the order** ("one after another", "never two at the same
  time", "once the one before has reported"). That text is what the proposal changes. A reason it gives is a claim to
  check, as in Step 1.
- **Both edit the same file.** Read what each adds. Where each adds a part of its own,
  each writes that part to a file of its own, and the first step's frame or a short last step
  joins them. An edit one makes to the other's part goes to that last step.
- **It read the report of the one before.** A report that lists what was done, and changes
  nothing the reader does, is no tie.
- **They share one working tree, or it is a design choice of the command's.** Say how the change
  keeps them apart, and propose it. The owner decides by approving, so it does not go under
  "Needs judgement".

These are ties: one uses the other's result, a decision made in it, or a thing only one can
hold at a time (one database, one port, one lock). Where you find one, name it.

**Work out both figures for each change**, from the profile. Time: the stretch as it ran, less
the longest of the pieces that now run together and any step that joins them. Agents that
ran beside the stretch may now be the longest chain, so count only down to them. Tokens: the
same work split among more agents loads its starting context once for each
(`session-retro docs path cost-model`, "Trading tokens for time"). More tokens is not a
reason to drop a change: Step 4 weighs the two.

Every check stays, after the work it checks and before the work that relies on it.

## Step 2b: Find mistakes a check would have caught

Work through three sources:
- **What the user said.** A correction, a "that's wrong", a revert, or a
  question that exposes a mistake ("why is this in English?", "where did the
  heading go?").
- **Late failures.** A test, typecheck or commit gate that went red after
  the faulty work had already been built on or reported done. A failure
  caught by the next call is the harness working, not a gap.
- **Self-corrections.** An edit that undoes an earlier edit, or a file
  rewritten after a check the session ran itself.

For each one, find in the transcript the call that introduced the mistake,
and state the mistake as a pattern in the code or the call, not as a story.
"A `date` column parsed with `new Date(` and compared to `Date.now()`" is a
pattern. "The overdue badge was wrong" is not.

Then ask whether a check could recognise that pattern **without judgement**,
from the diff, the file or the call alone:
- **Yes, in the code:** a ratchet test or a checker among the project's checkers
  (Harness → **Checkers**), run by its gate runners (Harness → **Gate runners**,
  Harness → **Commit**, Harness → **Landing**). Model it on the project's example
  check (Harness → **Example check**). Where none is named, model it on this
  shape: a test in the project's test runner that scans the tree, carries a
  burn-down baseline where the pattern already exists, and fails with a message
  naming the fix.
- **Yes, in a call:** a hook (Harness → **Hooks**) that refuses the call or
  warns after it, with a reason the agent can act on.
- **Only with a brief:** a subagent made the mistake because its brief
  lacked a rule the main thread knew. Put the rule into the brief.
- **No:** it needs judgement. That is the knowledge command's (Harness →
  **Knowledge command**), or nobody's. With no knowledge command named, list it
  in one line under "Needs judgement" in the output.
  A mistake caused by two texts the session was given that contradict each other
  (a command against an instruction file, two briefs, an installed plugin's skill
  against the project's instructions) is this kind, even where
  the user's correction took one side: a correction settles one run, not the
  rule. Name both texts with their lines, and each way to settle it as equal
  options. Do not lead with one, show a diff for it, or offer to apply it.

Before proposing a check, grep the tree for the pattern. The count tells you
whether the check needs a baseline, and whether it would fire on correct code.
A pattern that also matches correct code is not a check yet. Narrow it until
every hit in the tree is a real defect or an explained exception.

## Step 3: Check against the current harness

The session ran against the harness as it was then. Before proposing
anything, cost or prevention, read the **current** command, hook, checker or
script you would change, and run `git log --since=<session start> -- <file>`.
Long sessions often fix their own harness on the way (a session that audits a
command often edits that command). Drop a finding that a later commit already
fixed. Revise one it fixed only in part. For a prevention finding, also check
whether an existing check *should* have caught the mistake and didn't. Then the
proposal is to fix that check, not to add a second one beside it.

**A cause in an installed plugin** (a stale step, a slow tool, a hook's refusal; a
step that contradicts the project's own text is Step 2b's judgement, not this) lives
in the folder the plugin runs from: a plugin skill's text in the transcript starts with
"Base directory for this skill:" and that folder. Name the plugin and the file. Where
the fix goes depends on whether an edit there lasts:
- **Under Claude Code's plugin folder** (`~/.claude/plugins/`, or `plugins/` in the
  folder `CLAUDE_CONFIG_DIR` names): Claude Code's copy, which the plugin's next update
  replaces. The proposal's target is a file the project owns: a line in its instruction
  file that corrects or overrides the plugin's step for this project, or the plugin
  turned off for the project (`enabledPlugins` in its `.claude/settings.json`) when the
  project does not need it. Below it, draft the fix for the plugin's own repository (an
  issue, or the patch to its file) for the owner to send. Never propose editing the
  installed copy, and never offer the draft alone: until the plugin ships the fix,
  every session pays again.
- **Anywhere else:** a clone of the plugin's repository that Claude Code runs in place
  (a marketplace that is a local folder), which no update replaces. The proposal's
  target is the plugin's file in that clone, a change committed in the plugin's
  repository, not the project's. Read the file there first (Step 3) where it can be read.

## Step 4: The bar

### Cost proposals: what a change is worth

A change is worth two shares: the tokens it saves, of the session's cost, and the minutes it
saves, of the run time. **Add them up.** What it costs more of counts against it. A change that
takes 30 % off the run time and adds 8 % to the tokens is worth 22 %, and stands above one that
saves 15 % of the tokens and no time. Rank by that sum, and recommend a change whose sum is
well above zero and whose quality holds, whichever of the two it saves. Where it saves one
and spends the other, the proposal says so in its first sentence, and the owner decides.
A change in a command that runs again is judged over its usual run, not only this one.

**Minutes count from five up.** A change that takes less than that off a run is worth nothing
for its time, whatever share it is: a large share of a short run is still a short wait. Judge
it by its tokens alone. The one exception is the opening reading a command's text orders: it is the same wait
on every run and costs nothing to remove, so its minutes count summed over the command's runs.

### Cost proposals: the quality guard

A proposal may cut cost, in tokens or in time, only in these ways:
- remove duplicated work
- partition work so each fact is established once
- check again only what a change reached
- regroup units so each group loads what its own units use
- share and cache verified facts, and keep an outside input's output between
  sessions within a bounded age
- replace recall or hand-parsing with a script that reads the source
- narrow what an agent, or a model call a tool makes, loads
- shrink briefs and reports
- keep a large context from waiting longer than its cache lives
- give work that needs nothing from the work before it a fresh context
- run at the same time work that needs nothing of each other
- start a step as soon as what it uses is there
- make a slow tool faster, with the same output
- remove friction

**Never propose:**
- dropping or thinning a verification step, an adversarial re-check, a gate, a
  test or a required skill read. The overlap that matters is two agents
  establishing *the same fact by the same method*. A second agent attacking
  the first one's conclusion is the design. A duty two stages each perform on
  the same input is that overlap: keeping it at one stage and removing it from
  the other removes duplicated work, not a check, and the proposal names the
  stage that keeps it. Not checking again what no change reached is not
  thinning either, while everything a change reached is checked afresh.
- reading less of the source: sampling instead of a full sweep, fewer
  provisions, skipping the one-hop cross-references a command requires. Loading
  what the work uses, with the rest opened when a step leads to it, is not
  reading less. Reusing a capture or a fetch of an outside source from an
  earlier session is not reading less either, provided the source changes slowly
  against the age bound, a run can still take it afresh, and every step of the
  run reads the same copy.
- moving a judging stage to a weaker model.
- loosening a guard over isolation, shared state, credentials or deployment: the
  ones the instructions list under Harness → **Safety guards**, and any hook whose
  message says it guards one. Teach the brief instead.

If you cannot say why quality stays the same, the proposal fails the bar.

**No proposal is a valid result.** Most of a session's cost is the work
itself. So is the pace at which an agent works through it: two reads or edits that could have
shared a turn, a test run before the full one, a call that could have been joined to the next.
Those are not avoidable cost, and a line that tells the next session to batch its calls is not
a proposal. Leave them out of the reply altogether, also as an aside. (Hundreds of calls that one script
would replace are the table's row, not this. So is a row of "Read before the work began" that a
text of the harness orders: that is the text's cost, on every run, not the agent's pace.) A large audit is expensive because it is large. A cost driver earns a
proposal only when the profile shows avoidable work: a repeat whose reason you
read, a refusal, a re-spawn, a load the agent did not need, a script kind
that earlier sessions also wrote by hand, a text naming what the project no longer has
(`session-retro lint`'s certain names), or time on the longest chain spent on work that could
have run beside other work or not at all. When nothing
clears that bar, say so and stop. Never stretch a weak signal to have
something to report. A proposal whose evidence is mostly `unverified` (a cost you
observed whose cause you would first measure is not), or
that is worth under ~2 % and would not recur in the next run
of the same command, goes on the skip list, not the recommended one. A script
kind that the cross-session section shows in earlier sessions *has* recurred,
so has a row of "The same outside input fetched again", and so does the opening reading a
command orders, so judge each by its saving summed over those sessions, not by its share of
this one.

### Prevention proposals

A prevention proposal clears the bar only when all four hold:
- **Observed.** The mistake happened in this session, at a call you can
  name. Never propose a check for a mistake that could happen.
- **Mechanical.** The check recognises the pattern from the diff, file or
  call alone, and its grep over the current tree shows no false positives,
  or only ones it can name and exempt.
- **Recurring.** Another session doing ordinary work could plausibly make
  the same mistake. A one-off slip from a session ignoring a tool it had
  goes on the skip list.
- **Cheap to run.** It adds seconds, not a slow pass, to the gate or call it
  runs in. A hook on every `Edit` must stay fast.

**Never propose** loosening an existing guard to make room for a new one,
or a check that asks for judgement through a regex. A check that fires on
correct code teaches every session to work around it, which is worse than
having no check.

**No proposal is a valid result here too.** Most mistakes need judgement, and
most mistakes a check could catch were caught by an existing one. Say so in
one line and move on.

### Execution-only or not

An instructions `## Step 4` section may name commands whose changes must be
classified (for example an audit whose rules carry a version that a change to
*what* it looks for must bump, and a change to *how* it runs must not). When it
does, say for each proposal that touches one which kind it is, and follow the
section. When it names none, this section adds nothing.

## Step 5: Output

Lead with a four-line overview: total cost (with what model calls outside the
transcripts cost beside it, where the profile lists any) with the share held by the top three
drivers, the run time with the share held by the three longest stretches of the chain, the
time spent waiting on the user, and the
number of mistakes Step 2b found with how many a check could have caught.

If no cost driver cleared the bar in Step 4, add one line to the overview
saying that tokens and time were proportional to the work and no harness change would cut
either without lowering quality. Name the largest driver of each that you looked at and why it
is necessary. Where only one of the two has a proposal, say the same of the other: for the
time, the longest stretch and the tie that kept it where it was. If no mistake cleared the prevention bar, add one line saying
so, naming the mistakes you looked at and why each needs judgement or is
already guarded. When neither kind has a proposal, end the retro there: no
template, no second pass, no question (the Closing still applies).

Otherwise, list the cost proposals, for tokens and for time alike, under `## Cost`, ranked by
what each is worth (Step 4):

```
### C-<n> · <what changes for the next session, in plain words> — target: [<file>](<path>)
Evidence: <numbers from the profile, agent ids; for a cause claimed over N events, the classification of all N; each mechanism marked observed (with the call) or unverified; for a script kind, the earlier sessions you confirmed out of those listed, and their date range>
Tokens: <≈ input-eq tokens and % of this session, saved or added, or "about the same"; for a script kind, the turns per copy × sessions per month> — <how estimated>
Time: <minutes and % of the run time, saved or added, or "about the same"> — <how estimated>
Change: <what the script / hook / brief does differently>
Quality: <why the output is unchanged>
Check next run: <which profile number should move, and to roughly what>
```

Then the prevention proposals under `## Prevention`, ranked by how likely the
mistake is to recur:

```
### P-<n> · <what the check stops, in plain words> — target: [<file>](<path>)
Mistake: <what went wrong, the call that introduced it (agent id, time), and how it surfaced (user message, late gate, self-correction)>
Pattern: <what the check matches, stated precisely enough to implement>
Tree today: <grep count over the current tree: real defects / correct code it would hit / exemptions>
Kind: <ratchet test | checker run by the gate runners | PreToolUse hook | PostToolUse hook | brief rule>
Cost of running: <where it runs and roughly how long it adds>
```

Findings that need judgement go in one line each under `## Needs judgement`,
for the knowledge command.

The owner approves from the screen alone, so write every heading and field
in plain sentences, with no shorthand they were not there for (an agent's
nickname, "the second fan-out"). When a proposal edits existing text (a
command brief, a skill, an instruction file's rule, a hook's config), show the
edit below its fields: one block per location headed "Change N of M" with a
clickable `file:line` link and its section, the current text as `-` lines
and the replacement as `+` lines in a `diff` block, and a "Words changed:"
line when only a few words of a long sentence move. A new script or hook
shows its usage line or its `settings.json` entry as `+` lines.

Then **an adversarial second pass**. For each cost proposal, ask:
- Is the repeat really accidental?
- Would the saving survive a run of a different size?
- Does the change move cost elsewhere, for example into a bigger orchestrator
  context?
- Does the time saved come off the longest chain, or off work that ran beside it?
- For each change set aside, was it for a tie you read in the work, or only for the
  order, a shared file or the extra tokens? Only the first is a reason.
- Is it already fixed?
- Is the stated cause observed in this session's calls, or inherited from a
  doc or from memory? An inherited cause is tested or dropped before the
  proposal is applied.
- Does the proposed rule also hold for the calls that succeeded, or would it
  forbid shapes that ran?

For each prevention proposal, ask:
- Would the check have fired on the call that introduced the mistake? Run
  the pattern against that call's input or that diff. Do not just read it.
- What does it hit in the tree today, and is every hit a real defect?
- Is the mistake a pattern, or one slip that the pattern was written to fit?
- Does an existing check already cover it, or nearly cover it?

Recommend which to apply and which to skip, by ID and heading, one line of
reason each. Then ask which to apply, and **do not edit anything until the
owner approves**.

Apply the approved ones.
- **A new script** ships with a test on its pure half, under one of settings →
  `scriptDirs`, runs green (the project's test runner on that one file), and
  its usage line is added to the command or skill that should call it.
- **A new checker** is wired into every gate runner the instructions name
  (Harness → **Gate runners**), or it runs nowhere. If none is named, it goes
  where the project's checks already run (its pre-commit hook, its test
  command, its CI configuration), and you say where.
- **A new ratchet test with a baseline** fixes the existing hits it can fix
  inside the session's scope and lists the rest in the baseline.
- **A new hook** goes into `.claude/settings.json`, and you show it refusing a
  call of the mistake's shape and letting a correct one through.

**Record each applied fix that later sessions will call**, once its file is in
place, so that `session-retro savings` can estimate what it saves from now on:
- a script that takes over a kind of throwaway script:
  `session-retro savings add --tool <script> --kind <n> --sessions <id,id,...>`,
  with the kind's number in the profile and the earlier sessions you confirmed
  (for a past session's retro, also `--session <its id>`);
- a script that takes over a page several agents each fetched:
  `session-retro savings add --tool <script> --fetch <url>`;
- a hook: `session-retro savings add --hook <script>`.

A change to a text alone, a test and a checker are not recorded: no later call
shows what they saved.

Close with the baseline numbers each applied cost proposal should move, and
for each prevention proposal the mistake it should now catch, so the next retro
can confirm it worked. A `## Step 5` section of the instructions adds to the
output or the apply rules.

## Closing: what this run learned about the project

When the run had to discover a harness fact the instructions lack (where the
gates run, which command holds the project's knowledge, a safety guard, how its
agents are named), offer **once** with `AskUserQuestion` to write it into the
instructions file, naming the fact and the bullet it would join. On yes, add it
under the matching Harness lead-in. If the file does not exist, create it from
the skeleton in `session-retro docs path instructions`, then add the fact, and
set settings → `instructions` through `session-retro setup --instructions <path>`
when the file is not at the default path. A fact the owner declines is not
offered again in the same run. Never write a project fact anywhere else.
