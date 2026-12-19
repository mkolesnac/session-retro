# session-retro

A Claude Code plugin that looks back at the session you run it in and tells you where its tokens and waiting time went, and which of its mistakes a mechanical check (a test, a hook or a rule that catches the mistake without anyone's judgement) could have caught. It then proposes changes to your project's tooling, and makes the ones you approve.

Claude Code keeps a full record of every session on your disk (the session's "transcript"), so the session you are in can be profiled while it is still open. After a long session, such as an audit with dozens of subagents (helper agents the main session starts), nobody can say from memory why it was expensive or slow. session-retro reads that record instead of relying on anyone's memory. It finds the repeated work, the failing calls and the throwaway scripts that every session writes again, and it proposes a fix only when the evidence supports it. "Nothing to change" is a valid result, and the plugin says so rather than inventing a proposal.

Terms used throughout:

- **Harness** is everything around your product that Claude works with. It covers scripts that fetch or process things for Claude, **hooks** (small programs Claude Code runs at fixed moments: before or after a tool call, where a hook can refuse the call, or when a session starts or ends), **checkers** (tests or scripts that scan your code for a known mistake), **gates** (the checks that run before a commit or a merge), commands, and the **briefs** (the written instructions) given to subagents. session-retro proposes changes to the harness only. It never changes your product's own code.
- **A retro** is one run of `/session-retro:retro`, which you type in a Claude Code session: it profiles the session it was started in, finds what was avoidable, and proposes changes.
- **Wall time** is elapsed clock time, including every wait: for a permission prompt, for a slow command, for you to answer a question.
- **A throwaway script** is a script an agent writes into a scratch folder to do one job (a screenshot loop, a file converter) and never keeps.

## What it does

A retro covers two kinds of finding.

- **Cost.** Where the tokens and the wall time went, and what change would make the next similar session cheaper or faster without lowering the quality of its output. The retro might find, for example, that three agents each fetched the same web page, so one shared fetch script would replace the three, or that a screenshot script was written from scratch in thirty different sessions, so a committed one is worth having.
- **Prevention.** Mistakes that reached you, or that a late check caught after work had been built on them, and a check that would have stopped each one: a test, a hook that refuses a call, a rule added to a subagent's brief. A mistake that only a person's judgement can spot (a design choice, a wrong product decision) cannot be caught by a check, so the retro does not propose one. It lists such a mistake in one line, to be written down as knowledge instead.

Every proposal passes a quality guard before you see it. A proposal never drops a verification step, never samples where a full read is required and never loosens a safety hook. Each one shows its evidence from the session's record, the saving it expects and what to check in the next retro to confirm it worked. The changes that the retro makes are to your harness: for example a new script under your scripts folder with its own test, a new checker, a new hook.

```mermaid
flowchart TD
    A["You run /session-retro:retro"] --> B["Settings and instructions are read; the project is set up on the first run"]
    B --> C["session-retro profile reads the session's record"]
    C --> D["Causes are traced from the evidence, not from memory"]
    D --> E["Proposals are checked against the current tooling and the quality guard"]
    E --> F["You approve some, and only those are made"]
```

## Install

You need Node 24 or later, `git` and the `claude` command-line tool. Claude Code installs plugins from a marketplace, a catalogue of plugins kept in a git repository; this repository is a marketplace that holds one plugin.

From a Claude Code session:

```
/plugin marketplace add mkolesnac/session-retro
/plugin install session-retro@session-retro
```

Or from a shell:

```sh
claude plugin marketplace add mkolesnac/session-retro
claude plugin install session-retro@session-retro
```

To install from a local clone instead, so that the plugin loads from that folder as it changes, add the clone as a marketplace and install it for your user:

```sh
claude plugin marketplace add /path/to/session-retro
claude plugin install session-retro@session-retro --scope user
```

`--scope user` installs it for your user account, so it is available in every project. The plugin has no packages to install. After installing, `/session-retro:retro` is available as a skill (a command you type in a Claude Code session; Claude can also start a skill on its own), and the `session-retro` command works inside the Bash calls that Claude makes in a session. It is not on your own terminal's path, because you never need to type it.

## The first run

Open Claude Code in the project you want to look at, work in it as usual, and at any point (usually after a session that felt expensive) type:

```
/session-retro:retro
```

On the first run in a project, Claude:

1. **Looks for the project's settings file**, `session-retro.json`. The file is optional, because every setting has a default, but the first run writes it so that the detection is done once. When there is none, it detects the settings itself: which folders hold your committed scripts, whether any JSON files list the sessions of one multi-session run, and whether a retro instructions file exists. It asks you only about what it could not decide, such as a folder that looks like a script folder but is not one of the usual names, and it writes `session-retro.json` for you.
2. **Reads the instructions file**, if you have one. This is optional prose in which you describe your own harness (see "What a project keeps").
3. **Profiles the session** it was started in (the one you are typing in, read from its transcript on disk): a few hundred lines of cost per agent, the cost printed by scripts that called a model themselves (the session's own cost leaves such calls out, and a script that prints no cost is not listed), repeated work, slow and failing calls, subagents started again with the same instructions (with whether each run's report differed from the run before, and what the session edited between them), agents whose context was written to the prompt cache again after a long wait, scripts that earlier sessions also wrote, skills in every agent's list of skills that Claude never started on its own in the project's sessions of the last 30 days (Claude can start a skill without being asked, so every agent is given that list, and its model calls send it again every time), and what you said after your first message. An agent's context is everything its next model call sends. The prompt cache keeps that context for a while after each model call, five minutes for a subagent and an hour for the main session, and while it does, the next call reads the context at a tenth of the price. An agent that waits longer than its cache lasts, on its own subagents, on a slow tool or on you, pays more than the full price on its next call to write the whole context to the cache again. If you opened the session with a slash command (a command you type after `/`: one of the project's own commands, a plugin's command, or a skill you start by typing its name), the profile also lists every session of the last 30 days that the same command opened, this one included, from their transcripts. The command's work lasts until you type the next slash command, or until the session ends. For each session the profile gives the cost in tokens, the number of git commits made during the command's work, and whether you interrupted that work (pressed Esc while Claude was working or asking you a question). If you did, it gives your last interruption: how many minutes after you typed the command it came, the question Claude was asking or the tool it was running, if it was, and the first thing you typed after it.
4. **Traces causes and mistakes** from that profile, and checks each against the project's current tooling so that nothing already fixed is proposed again.
5. **Gives you a four-line overview** (total cost, the biggest drivers, wall time with the part spent waiting on you, the mistakes found), then the proposals, each with its evidence and its exact change.
6. **Asks which proposals to apply**, and edits nothing until you answer. It then makes the approved changes: a new script with its test, a checker wired into your gates, a hook shown refusing the mistake it targets. It records a new hook, or a script that takes over work that sessions used to do themselves, so that you can ask later what it saved (see "What the fixes saved").
7. **Offers once to record what it had to discover** about your harness (where your gates run, which command holds your knowledge) in the instructions file, so that the next retro does not have to rediscover it.

Later runs find `session-retro.json` in step 1, so they skip the detection and its questions.

### After a long session

After a long session, type `/clear` first, and then `/session-retro:retro`. `/clear` ends the session and starts a new one. A retro that is the first thing in a session finds no work of that session to profile: no tool call came before the retro's own. So it profiles the session before it, the one that `/clear` ended.

This is cheaper. Every model call sends the session's whole context again, so in a session that has grown large, each turn of the retro sends that whole context. If you come back to that session after more than an hour, the prompt cache has also expired, and the retro's first turn writes the whole context to the cache again, at more than the full price. In the new session, each turn sends only what the retro itself has read.

The session watcher's hooks (see "The session watcher") write down which session each `/clear` ended, so the retro finds that session for certain. Without that record, it takes the newest other session of the project that ended before the new one began. That happens when you opened a new window instead of typing `/clear`, or when the watcher is turned off. In both cases the second line of the profile (the output of `session-retro profile`) names the session it took and how it found it, and Claude tells you. If other sessions ended within 15 minutes before that one, for example two sessions that ran at the same time in two git worktrees (extra checkouts of the same repository), the profile names them too, and Claude asks you which one you meant.

### What the retro looks for

This section is about cost. A session is often expensive because the work was large, and then there is nothing to save. The retro looks for cost that the work did not need. The table shows the most common signs of it in a session's record, with what the retro usually proposes for each. They are typical cases, not a complete list: the retro can propose any saving it has good evidence for.

| Area | Sign | Usual proposal |
| --- | --- | --- |
| Work done twice | The same work was done more than once: several agents fetched the same page, read the same file or checked the same fact. | Do it once, and share the result. |
| Work done twice | The same subagent was started again after a failure. | Fix what made it fail. |
| Work done twice | A subagent that checks the work, for example one that tests a procedure on made-up examples, is started again with the same instructions after every edit, and most of those runs give the same report as the run before. The edits were in parts of the files that the checks never use. | Check again only the examples whose own parts of the files changed, by recording which parts each example uses. If the subagent is also told to search everything it reads for some problem, and an earlier step of the same command already searches every change for that problem, leave the search to that earlier step. Every example an edit reached is still checked again, by a new subagent. |
| More context than needed | Most agents read a whole large file for one section of it. | Give each agent only the section it needs. |
| More context than needed | The briefs are long, or subagents send back long reports. | Shorten the briefs, and limit the length of reports. |
| More context than needed | Every agent is given a list of skills that Claude never started on its own. | Hide those skills from Claude, with a setting in each skill's file. You can still type them. |
| More context than needed | One agent, or the main session, did many separate jobs one after another, so each later job also carried everything read for the earlier ones, which it did not need. | Give each job, or a few of them, to a new subagent, which saves those tokens. Whether the subagents run at the same time is your choice: it makes the run shorter, but saves no further tokens. |
| More context than needed | A script calls a model itself, for example by starting a separate Claude process with `claude -p` (the command that gives Claude Code one prompt), and each call costs several times what its question and its answer need. | Have the script print the tokens of each call, find out what else the call sends, and leave that out. The call itself stays. |
| A missing script | Sessions keep writing the same throwaway script. | Add a committed script (one kept in the project's repository) with a test. If the project already has one, point to it from the command, the skill or the line of `CLAUDE.md` (the instructions Claude Code loads in every session of the project) that the session was following. |
| A missing script | Agents pull data out of the same kind of page or document one call at a time, again and again. | Add a script that reads it. |
| A missing script | An agent makes hundreds of calls for one repetitive job. | Add a script that does the job in one call. |
| Repeats across sessions | A committed script fetches the same outside page in three or more sessions, and nothing keeps the result. | Keep the result for a limited time, and let a session fetch it again sooner when it needs the newest version. |
| Repeats across sessions | You interrupted the work of the slash command that opened the session at the same question or tool, in this session and in one or more earlier sessions of the last 30 days, and none of them made a commit during that work. | None. The retro names those sessions and what they cost together. Why you stopped them, and so what to change in the command, is yours to decide. |
| Failing calls | Many agents fail in the same way: a hook refuses their call, or they call a tool they do not have. | Put the rule, or the tools they do have, into the agents' briefs. |
| Failing calls | An instruction names a command or a script that no longer exists. | Correct the name in the instruction. |
| Waiting | A committed script is slow in every session. | Make its slow part faster, with the same output. |
| Waiting | Agents check again and again whether a slow job has finished. | Run the job in the background, so that Claude Code tells the agent when it has finished. |
| Waiting | Agents run the project's tests, or its type check (which finds type errors without running the code), after every small change. | Run them once, after the last change. Nothing goes unchecked. |
| Waiting | An agent reads a lot, then waits on its own subagents for longer than its prompt cache lasts. | Start the subagents before the agent reads, or from the main session, whose cache lasts an hour. |

Some signs show only across sessions, such as a script that thirty sessions each wrote once. For those, the retro compares the session with the project's other sessions of the last 30 days.

A sign is not yet a proposal. The retro first reads why it happened, because two agents that check the same thing may be doing so on purpose. To have it look for something particular to your project, describe that under a `## Step 2` heading in the project's instructions file (see "What a project keeps"). The number is that of a step in the retro's skill file, described next.

The retro works from a more detailed version of this table, in [its skill file](plugins/session-retro/skills/retro/SKILL.md). That file numbers its own steps, which are not those of the list in "The first run". Its Step 2 has the table, its Step 4 lists what the retro must never propose, and its Step 2b describes how it looks for mistakes that a check could have caught.

## The session watcher

You do not have to remember to run a retro. A session ends when you exit Claude Code, run `/clear`, or switch to another session with `/resume`. A session started with `claude -p`, the command that gives Claude Code one prompt and exits when it is done, ends when it exits. A subagent finishing is not the end of a session. A session that is cut off, for example by a crash, may not be recorded; a backfill can add it later (see "Adding earlier sessions"). When a session ends, the plugin profiles it in the background. This costs no tokens, because the profiler is a script that reads the transcript, not a Claude session. When the profile shows work that a retro would call avoidable, the plugin keeps a short note about that session.

The next time you start a session in the same project, Claude Code shows you the note (the exceptions are listed below). Running `/clear` starts a new session too, but resuming an old one does not. The same project means its main checkout (the folder that holds `.git`) or any of its git worktrees (extra checkouts of the same repository, each in a folder of its own, which `git worktree add` creates). A note looks like this:

```
session-retro: an earlier session looks worth a retro.
- 3f2c9a1e-7b4d-4c1a-9e2f-5a6b7c8d9e0f (ended 2027-01-05 09:30 UTC, first message "Add a GPX export"): 3 agents fetched the same source (https://trails.example.org/api/v2)
To look, ask Claude for a retro of that session (by its id). Or ignore this: the note is not shown again.
```

The long code after the dash is the session's id, the name Claude Code gives the session's transcript file. Claude is shown the same note, with the full id, so it knows which session you mean. The note adds a few lines to the context of the new session where it is shown, and so a few tokens: that is the watcher's only cost in tokens.

To look, ask Claude something like "run the retro on that session". The retro then profiles the earlier session, not the one you are in, and goes on as described in "The first run", with that session in place of the one you are typing in. To skip it, do nothing.

Each note is shown once. These rules decide when:

- **At most three at a time.** When a session starts, the three newest notes are shown, and the rest wait for a later start.
- **One note for a repeated job.** A job that runs every night can leave the same finding each time. Such notes are shown as one, which counts as one of the three. It names the newest of the sessions and says how many there are. Two conditions must hold. The sessions began with the same first message, and the same signs of avoidable work were found in them (the list below), each about the same thing: the same web page, the same failing call, the same script. How often it happened may differ. Once the note is shown, none of those sessions is shown again. If the job runs again and leaves the same finding, that is a new note.
- **Only where a person can read them.** A session with nobody there, such as one that a scheduled job starts with `claude -p`, shows no note and uses none up. Every `claude -p` counts as such a session, also one you type yourself. The notes wait for the next session you start yourself. A session with nobody there is still profiled when it ends, and it can get a note of its own.
- **For 14 days.** A note that has not been shown by then is dropped.
- **Only if a retro could find the session.** When a session starts, a note is dropped without being shown if the new session cannot read the transcript of the session it names. Either Claude Code has deleted that transcript, or that session kept it in another configuration folder (the folder where Claude Code keeps its settings and transcripts, `~/.claude` unless the environment variable `CLAUDE_CONFIG_DIR` names another; see "What a project keeps").

A note is kept only for a signal of avoidable work, the same kind of evidence a retro needs before it proposes anything:

- the same web page, web search or outside service, such as a URL fetched with `curl` or an MCP server (a program that gives Claude Code extra tools, often for a service outside your machine), fetched by two or more agents, where the main session counts as one. One agent that fetches a page twice does not count;
- a subagent started twice or more with the same description (the short task name Claude gives it). Agents that a workflow started (a script that starts agents through Claude Code's Workflow tool) do not count for this signal, because such a script often gives several agents the same name on purpose. They count for all the others;
- a subagent started three times or more with the same instructions (the full text it is started with, not only its short description), where at least two of those runs each gave, word for word, the same final report as the run before it. Before each of those runs, the session edited only sections of files (the parts under a heading) that the run's report does not mention, so the edits did not reach what the subagent checks. When this signal is found for a subagent, the signal above about its description is not listed for it as well;
- an agent that started subagents of its own and waited on them longer than its prompt cache lasts, so that its next model call wrote its whole context to the cache again, at least 10,000 tokens and at least half of that context. A long wait on you or on a slow tool does not count here, because a change to how the session starts its agents cannot remove it;
- the same failing call made three times or more, or the same error or hook refusal three times or more;
- a throwaway script of a kind that three or more earlier sessions also wrote;
- one of your committed scripts run against an outside page or service that it had already been run against in two or more earlier sessions of the last 30 days, so the session fetched again what an earlier one had already fetched.

A session that is large but has none of these gets no note, because size alone does not show that anything was avoidable. A retro looks for more than these signals, so you can still run one on such a session. A session in which you ran the retro gets no note either. The watcher works before the first retro too: without a `session-retro.json` it uses the default settings.

The watcher works through two hooks that the plugin installs with itself, so there is nothing to set up. The hooks run when a session ends and when a new one starts, and they call `session-retro watch`. The end-of-session hook only starts the profile in a separate process and returns at once, because Claude Code waits at most 1.5 seconds for it. When `/clear` ends one session and starts the next, the two hooks also write down both session ids. That is how a retro started right after `/clear` finds the session you cleared (see "After a long session"). They also note the worktree a session runs in, so that a session started in a worktree is still found after the worktree is removed.

### The session ledger

The watcher also keeps the session ledger, a record of every session it profiles, with or without a note. When the watcher has profiled a session that ended, it adds one line about that session to the ledger. Like the profiler, this costs no tokens.

Each line records the following.

- **Time.** When the session started and ended, and its wall time, split in two. Waiting on you is every gap from one of Claude's replies to the next message you typed, plus the time a question Claude asked you with its question tool stayed open. Active time is the rest. A permission prompt counts as active time, because the transcript does not tell it apart from the call it belongs to.
- **Cost.** The cost in input-token equivalents: every token weighted by its price relative to one input token that is not cached, so that a token read from the cache counts 0.1 and an output token counts 5. It is not a bill in dollars, but it ranks sessions against each other ([the cost model](plugins/session-retro/docs/cost-model.md) has the weights). The line also records the session's turns (one turn is one reply from the model), its subagents and its models.
- **Carried context.** The part of the cost that went on sending again what each agent had read and written since its own first reply. Every model call sends the agent's whole context, so each reply also pays, at the cache-read price, for everything the agent has added since it started. What it started with, such as its instructions and its brief, is not counted. A session that did many separate tasks in a row carries a lot, because each later task also sends everything from the earlier ones. A fresh subagent for each task would still carry what its own task adds, but not what the other tasks added, so this figure is more than such a split could save. It saves anything only where the later tasks did not need the earlier ones.
- **Slash commands.** A slash command is a command you type after `/`, such as one of the project's own commands (a Markdown file kept in the project's `.claude/commands/` folder) or a skill. The line records the slash command you typed to open the session, if you opened it with one, and the other slash commands you typed and skills Claude used in it.
- **Interruptions.** For a session you opened with a slash command, whether you interrupted the command's work (pressed Esc while Claude was working or asking you a question) before you typed another slash command or the session ended. If you did, the line records your last interruption: how many minutes after you typed the command it came, the tool Claude was running, and the question it was asking, if any. The first thing you typed afterwards is shown by the profile (see "The first run") but not kept in the ledger.
- **Commits.** The number of commits Claude made with `git commit` during the command's work, or during the whole session if you opened it with a plain message.
- **Instructions loaded.** Each file of instructions Claude Code loaded into the session, such as the project's `CLAUDE.md` (the instructions Claude Code loads in every session of the project), and its size in characters.
- **Scripts and plugin commands.** Each committed script the session ran (a script kept in the project's repository, in one of the script folders its settings name), and each shell command of an installed plugin. For each, the line has the number of calls, the time they took, and the cost of the model calls that ran them. The line also lists the committed scripts the session could probably have run instead of a throwaway script it wrote, because the two do most of the same things. This comes from comparing the scripts' text, so it is an estimate.
- **Hook refusals.** Each hook that refused one of the session's calls, named by its script, and how many calls it refused. The ledger's report shows neither these nor the scripts. They are what `session-retro savings` counts (see "What the fixes saved").
- **Findings.** What the watcher found in the session, whether it kept a note about it, and whether the session ran the retro.

The ledger is a file in the JSON Lines format (one JSON object per line) at `~/.cache/session-retro/<project slug>/ledger.jsonl`. The project slug is the main checkout's path with every character that is not a letter or a digit replaced by `-`, so sessions started in the project's git worktrees go into the same ledger. Claude Code keeps its configuration, transcripts included, in a configuration folder, `~/.claude` by default. Some people set the environment variable `CLAUDE_CONFIG_DIR` to move it to another folder, for example to keep a second Claude account apart. Accounts that share one configuration folder share one ledger. Each other configuration folder gets a separate ledger, described in "What a project keeps". A session that you resume and that ends again gets a new line, which replaces its earlier one, because its new profile covers the whole session. The lines of old sessions are never removed. A line is usually a few kilobytes long, so a thousand sessions take a few megabytes.

#### Adding earlier sessions

The watcher adds only the sessions that end while it is installed and on. A new ledger therefore starts empty, and the comparison in "Cost per slash command" needs 6 sessions of one slash command before it shows a change. The project's earlier sessions can be added to the ledger after the fact, from their transcripts. This is called a backfill.

To backfill, ask Claude to backfill the session ledger. Claude runs `session-retro ledger backfill`, which profiles each of the project's sessions not yet in the ledger whose transcript changed in the last 30 days, oldest first, and adds a line for each. The project's sessions include those started in its git worktrees. To reach further back, ask for a number of days: Claude adds `--days <n>`. Claude Code itself deletes transcripts older than its `cleanupPeriodDays` setting (30 days unless you changed it), so a backfill cannot reach further back than that.

A backfill leaves out:

- the sessions already in the ledger, so running it twice adds only what is new;
- the session it runs in, which has not ended yet;
- the sessions whose transcript is older than the days it reaches back, or has been deleted.

A session still open in another window is added with what it has done so far, and its line is replaced by the watcher's when it ends. Sessions that ended while the watcher was off are added: the backfill is your request, not the watcher's.

A backfill makes no model call, and Claude reads only its short summary of what it added, so it costs a few lines' worth of tokens. It reads every transcript it adds, so on a long history it can take minutes, during which Claude waits for it. A backfilled line holds the same fields as the watcher's, measured from the transcript, including the instruction files at the size they had in that session, so the report treats both alike. It carries the field `"backfill": true`, and it never has a note, because no note was considered for it.

#### Deleting the ledger

The ledger can be deleted at any time, but its history is lost. It starts again with the next session that ends, or with a backfill.

### Cost per slash command

Sessions opened by the same slash command do the same job each time, so they can be compared with each other: a change in their cost shows what a fix did. Sessions in general vary too much for that. The ledger groups sessions by the slash command you typed to open them, such as `/check-feed`, whatever its arguments were. A skill you start by typing its name, such as `/session-retro:retro`, counts as a slash command too.

The report counts only the sessions in which the model replied at least once, that is, sessions with at least one turn. A session you stopped before the first reply has no turn and no cost in the ledger, because the transcript records no use of the model. Counted with its slash command, it would pull that command's median cost (the middle value of its sessions' costs) down although it did none of the command's work. It is left out of every row, including the row for sessions opened by a plain message, and out of the list `--command` prints. Its line stays in the ledger file, so a backfill does not add it again.

To see the groups, ask Claude something like "what do my sessions cost per slash command?". Claude runs `session-retro ledger`, which prints one row per slash command, the most costly in total first:

```
sessions  med.cost  med.active  med.wait  carried  change cost  change active  first       last        command
       9      310k         14m        6m      22%         -41%          -35%  2027-01-02  2027-01-20  /check-feed
       4      120k          6m        3m      15%            -              -  2027-01-09  2027-01-18  /trail-summary
      23      450k         22m       15m      58%            -              -  2027-01-02  2027-01-21  (opened by a plain message)
```

- **sessions** is the number of counted sessions the slash command opened.
- **med.cost** is the median cost of those sessions, in thousands (k) or millions (M) of input-token equivalents. The median is the middle value, so one unusually large session does not move it.
- **med.active** and **med.wait** are the median active time and the median time waiting on you, in seconds (s), minutes (m) or hours (h).
- **carried** is the sessions' carried context added up, as a share of their cost added up (see "The session ledger"). It is a total, not a median. In the example, more than half of what the sessions opened by a plain message cost went on sending again what they had done earlier. That is typical of long sessions in which one task follows another. Sessions recorded before 20 December 2026, when the ledger started keeping this figure, are left out of the share, and `-` means that none of the command's sessions has it. A share of nothing carried is `0%`.
- **change cost** and **change active** compare the median of the latest third of the sessions with the median of the earliest third. A third is rounded down, so of 9 sessions the latest 3 are compared with the earliest 3. In the example, the latest three `/check-feed` sessions cost 41% less than the earliest three. A change is shown from 6 sessions on, so that each third holds at least two sessions. With one session in a third, that single session, however unusual, would set the change. `/trail-summary` has only 4 sessions, so its change is `-`.
- **first** and **last** are the days the first and the latest of those sessions ended, in UTC like every date the report prints.
- **command** is the slash command.

The last row gathers the sessions you opened with a plain message instead of a slash command. They do not share one job, so they get no change, and their medians say little.

To see the sessions of one slash command one by one, oldest first, ask Claude for them. Claude runs `session-retro ledger --command check-feed`, which lists each session with its cost, its carried context (in tokens, like the cost), its active and waiting time, the total size of the instruction files loaded, what the watcher found, its commits, and your last interruption (`not stopped` if there was none). For sessions opened by a plain message, the commits are those of the whole session. A session recorded before the ledger kept a figure shows `-` for it. The ledger started keeping commits and interruptions in December 2026, and carried context on 20 December 2026. A backfill does not change them, because it skips sessions already in the ledger. The name can be given with or without its slash. `--command none` lists the sessions opened by a plain message.

Two more options narrow the report. `--days <n>` keeps only the sessions that ended in the last n days, and the medians and the change are then made from those sessions only. `--min-sessions <n>` hides the slash commands with fewer than n sessions.

#### Before and after a fix

A fix here is a change to the project's tooling that should make a slash command's sessions cheaper or faster, such as a proposal from a retro that you approved. The change in the table compares the latest third of the sessions with the earliest third, wherever the fix fell between them. For example, a fix made after 20 sessions of a slash command, followed by 5 more, gives thirds of 8 sessions. The latest third then holds the 5 sessions after the fix and 3 from before it, so the change understates the fix.

To measure a fix where it was made, ask Claude to compare the slash command's sessions before and after the fix. Give the first day on which every session ran with the fix: the day you made it, or the next day if you made it partway through a day. Days are in UTC, the time zone in which the report prints all its dates, so convert the day if your clock is far from UTC. Claude adds `--split` and the day, written year-month-day, to the list of one slash command's sessions:

```
session-retro ledger --command check-feed --split 2027-01-14
```

The command prints the list as before, and below it a block like this one, for the `/check-feed` sessions of the table above:

```
## Split at 2027-01-14 (UTC)
before:        6 session(s), median cost 340k, median active 16m
on or after:   3 session(s), median cost 200k, median active 10m
change:        cost -41%, active -38%
```

- **before** holds the sessions that ended before the day, and **on or after** those that ended on it or later. Each side gives its number of sessions, its median cost and its median active time. The time waiting on you is left out, because a fix to the tooling does not change how long you take to answer. A side without sessions says "no sessions".
- **change** is the change from the first side's medians to the second's. It needs at least 2 sessions on each side, for the same reason as the table's change. With fewer, the line shows `-` and says so.

The split counts the same sessions as the rest of the report: sessions with no turn are left out, and with `--days <n>` only the last n days are split. With `--json`, the data has the block as `split`. `--split` works only together with `--command` and the name of a slash command. Without one, or with `--command none`, it is refused, because only the sessions of one slash command do the same job.

Both comparisons, the table's and the split, hold only when the sessions of the slash command do about the same amount of work. A command that checks a small part of the app one day and a large one the next costs more the second time, whatever was fixed in between. For such a command, look at what its fixes saved instead, as the next section describes. That works for a fix that is a script.

### What the fixes saved

When you approve a proposal that adds a hook, or a script that takes over work that sessions used to do themselves, the retro makes the change and records it as a fix. From then on, the plugin estimates what that fix saves. To see it, ask Claude what the fixes have saved. Claude runs `session-retro savings`, which makes no model call and prints a table like this one:

```
sessions  used it  by hand  jobs replaced  cost saved        time saved        since       tool
      40       18        2         3 to 5  110k to 350k      6m to 18m         2027-01-14  scripts/trail-shot.mjs
          before: 6 of 48 sessions did the job by hand, median 64k and 3m each
total saved: cost 110k to 350k, agent time 6m to 18m

Hooks: what a refused call would have cost is not known, so only the refusals are counted.
3 call(s) refused in 2 of 40 session(s) since 2027-01-14  .claude/hooks/deploy-guard.sh
```

In this example, sessions used to write a small script of their own each time they needed a picture of a trail page. A retro found 6 such sessions among the 48 of the 30 days before the fix, and you approved one committed script for all of them, `scripts/trail-shot.mjs`.

The estimate does not compare whole sessions, because no two need to be alike. It looks only at the job the fix took over. A **job** is all the work of that kind in one session, however many calls it took. Doing a job **by hand** means that the session wrote a throwaway script for it. The saving is the number of jobs replaced, times the difference between what a job cost by hand and what the same work costs with the fix. The columns:

- **sessions** is the number of sessions in the ledger that started after the fix was recorded.
- **used it** is how many of them ran the script.
- **by hand** is how many of them still wrote a throwaway script that looks like it.
- **jobs replaced** is how many of them would have done the job by hand without the fix. Before the fix, 6 of 48 sessions did, which is one in eight, so about 5 of the 40 later sessions would have, even though 18 used the script. The rest of the 18 used it because it was there, and they count as no saving. The lower number takes off the 2 sessions that still did the job by hand. The higher number does not, because their scripts may only look like this one.
- **cost saved** is in input-token equivalents, the ledger's unit. It counts the model calls that wrote, corrected and ran the scripts. It leaves out what their output added to the context of later calls, and what it cost to make the fix.
- **time saved** is agent time: how long those calls took, added up over agents that worked side by side. You may have waited for less of it.
- **since** is the day the fix was recorded, and **tool** is the script.

The line below each script describes the time before the fix: how many sessions did the job by hand, and the median cost and agent time of one such job.

Cost and time are ranges for two reasons: the number of jobs replaced is itself a range, and the earlier jobs did not all cost the same. The low end is worked out from the cheaper jobs and the high end from the dearer ones. A negative figure means that the fix costs more than the work it replaced.

A fix can also be a script that fetches a web page, made because several agents of one session each fetched that page themselves. By hand then means that the agents fetched the page themselves, and the job is every fetch of it after the first. The low end assumes that each of those agents still runs the script, and the high end that one run serves them all.

For a hook, the report counts only the calls it refused, and in how many sessions. What each mistake would have cost is not known. Other changes are not recorded, because nothing in a later session shows what they saved: a change to a text alone, such as a line of `CLAUDE.md` or a subagent's brief, and a new test or checker.

The report reads what later sessions ran from the session ledger, so it counts the sessions the watcher recorded. Sessions that ended while the watcher was off count once they are backfilled. Each configuration folder (see "The session ledger") has its own recorded fixes, as it has its own ledger.

### Turning the watcher off

The watcher is on by default. To turn it off, turn off the plugin's `watch` option. A plugin option is a setting that Claude Code keeps for your user account, so it applies in every project, and there is no switch for a single session or a single project. It is not one of the project's settings in `session-retro.json`. Claude Code keeps it in its configuration folder, so a second configuration folder has its own. The `watch` option is on or off, and Claude Code lists it as "Session watcher" in `/config`. `/plugin configure session-retro@session-retro` also changes it. With the option off, no session is profiled when it ends, the watcher adds no line to the session ledger, and no note is shown when a session starts. A backfill you ask for still adds those sessions later. Notes and ledger lines kept before you turned it off stay. If you turn the option on again, the notes are shown by the same rules as before: those older than 14 days by then, or whose session's transcript is gone, are dropped. A change to the option applies from the next session on, not to the one that is open.

The retro itself does not depend on the watcher: `/session-retro:retro` works with the watcher on or off.

## What a project keeps

| File | What it is | Written by |
| --- | --- | --- |
| `session-retro.json` at the root of the project's main checkout (the folder that holds `.git`) | The project's settings: where its committed scripts are (`scriptDirs`), where its run manifests are (`runManifests`), where its instructions file is (`instructions`). Every key is optional and has a default. | `session-retro setup`, which Claude runs. To change the file, ask Claude to run `setup` again with the change, so the keys stay valid. |
| `.claude/session-retro.md` (or the path in `instructions`) | The retro instructions: your harness described in prose, so that proposals name your real files and fit your gates. Optional. | You, or the retro's closing offer |

A **run manifest** is a JSON file with a top-level `sessions` array of session ids. Work spread over several sessions (a run resumed after an interruption, a batch with one session per item) can list them in one, so the profile counts the whole run.

Everything else lives outside the project. The profiler reads the transcripts Claude Code keeps in `~/.claude/projects/`, one folder per project, with one file per session named by its session id (`<session id>.jsonl`). Claude Code names the folder after the directory the session started in, so a session started in a git worktree has a folder of its own (except a worktree under `.claude/worktrees/`, whose folder name starts with the project's). The profiler also reads the folders of every worktree that `git worktree list` names, and of every worktree the session watcher saw a session in. To find an earlier session's id, list that folder by date: its newest files are the latest sessions. The plugin keeps four things for each project in `~/.cache/session-retro/<project slug>/`: a cache of what earlier sessions' scripts did, the session watcher's notes, the session ledger, and the recorded fixes (`fixes.jsonl`). In the same folder, the watcher's hooks also keep two small files: `watch/clears.jsonl`, which sessions each `/clear` of the last 14 days ended and started, and `worktrees.json`, the worktrees that sessions ran in. When `CLAUDE_CONFIG_DIR` names a folder other than `~/.claude`, the transcripts are read from that folder's `projects/` folder, and the four things and the two files are kept in `~/.cache/session-retro/configs/<config slug>/<project slug>/` instead. The config slug is that folder's absolute path, written the same way as the project slug: for `/Users/you/.claude-work` it is `-Users-you--claude-work`. Each configuration folder therefore has its own cache, notes, ledger and recorded fixes, and a note is only shown in sessions of the configuration folder whose session it names.

This paragraph matters only if you used the plugin with a configuration folder other than `~/.claude` before December 2026. You need to do nothing. Until then, the plugin kept one ledger per project for all configuration folders, in `~/.cache/session-retro/<project slug>/ledger.jsonl`. That file is now the ledger of the default configuration folder, `~/.claude`. The first time the session watcher or `session-retro ledger` (its backfill included) uses the ledger of a configuration folder other than `~/.claude`, the plugin creates that ledger from the old file. It copies the lines of the sessions whose transcripts are still in that configuration folder. The sessions whose transcripts Claude Code has deleted stay only in the old file. The copy is made only once: when that folder's ledger already exists, or when there is no old file, nothing is copied. The old file is not changed, so the default folder's ledger still holds the other folder's sessions, and its report still counts them. Notes and the cache are not copied. Each configuration folder builds its own cache from the start. A note that a session of another configuration folder left in the old folder is never shown: the next time a session starts with `~/.claude`, it drops the note, because it cannot read the other folder's transcripts.

The plugin writes the full JSON of each profile to the system temp folder. The cache and the profile JSON can be deleted at any time and cost only the time to make them again. A deleted note is simply not shown. A deleted ledger loses the history it held, and with it what the fixes were counted to have saved. Deleted fixes are no longer counted. The transcripts are Claude Code's, and the plugin only reads them.

The settings are described in [`plugins/session-retro/docs/settings.md`](plugins/session-retro/docs/settings.md), the instructions format with a complete example in [`plugins/session-retro/docs/instructions.md`](plugins/session-retro/docs/instructions.md), and the cost model behind the numbers in [`plugins/session-retro/docs/cost-model.md`](plugins/session-retro/docs/cost-model.md).

## The skill and the commands

You start the skill, by typing it or by asking Claude for a retro. Claude runs the commands, when the skill calls them or when you ask Claude for what a command does, such as the ledger's report. The one exception is `session-retro watch`, which the plugin's hooks call. No command waits for typed input. When the retro needs an answer from you, Claude asks it in the conversation.

| Name | What it does |
| --- | --- |
| `/session-retro:retro` | The retro described above. It takes no arguments and profiles the session it runs in. Started as the first thing in a session, it profiles the session before it instead (see "After a long session"). To look back at any other earlier session, ask for a retro of that session and give its session id: the retro then profiles it with `session-retro profile --session <id>`. |
| `session-retro profile` | Prints the cost profile of the current session, as described in "The first run": cost per agent, the cost printed by scripts that called a model themselves, repeated work, failing and slow calls, subagents started again with the same instructions and what was edited between their runs, contexts written to the prompt cache again after a long wait, throwaway scripts compared with earlier sessions, committed scripts by wall time, the skills Claude never started on its own, with each skill's file, and, when a slash command opened the session, every session that command opened in the last 30 days (see `--history-days` below), with each one's cost, its commits and where you interrupted the command's work. With `--session <id>` it profiles an earlier session of the same project instead. The id is the session's transcript file name without `.jsonl` (see "What a project keeps"). Claude passes the flag when you ask it about an earlier session. With `--previous` it profiles the session before the current one: the session whose `/clear` started the current one, or else the newest other session of the project that ended before the current one began. Without either flag, it does the same when no tool call of the current session came before the retro's own. Its second line then says which session it took and why. `--history-days <n>` sets how many days of the project's earlier sessions the comparisons read (30 by default). `--top <n>` sets how many rows each section of the profile shows (15 by default). `--settings <file>` reads that settings file instead of the project's `session-retro.json`. |
| `session-retro setup` | Detects the project's settings and writes `session-retro.json`. With `--print` or `--json` it only reports. Flags answer what detection was unsure of: `--script-dir`, `--run-manifest`, `--instructions`. |
| `session-retro config show` | Prints the settings in effect, with paths made absolute and defaults marked. `--json` prints them as data. |
| `session-retro watch` | The session watcher's command, which the plugin's hooks call when a session ends and when one starts (see "The session watcher"). Nobody calls it by hand. |
| `session-retro ledger` | Prints, for each slash command that opened sessions, the medians of their cost and time and how these changed, from the session ledger (see "Cost per slash command"). `--command <name>` lists the sessions of one slash command instead. Together with `--command`, `--split <day>` compares that slash command's sessions before and after a day (see "Before and after a fix"). `--days <n>` keeps only the sessions that ended in the last n days, `--min-sessions <n>` hides the slash commands with fewer sessions, and `--json` prints the output as data. |
| `session-retro ledger backfill` | Adds the project's earlier sessions to the session ledger (see "Adding earlier sessions"). It reaches 30 days back by default; with `--days <n>` it reaches n days back. |
| `session-retro savings` | Prints an estimate of what each recorded fix has saved, in cost and in agent time, and how many calls each recorded hook refused (see "What the fixes saved"). `--json` prints it as data. |
| `session-retro savings add` | Records a fix the retro made, with what the job cost the sessions that did it by hand. The retro runs it after making a change you approved. |
| `session-retro docs path <name>` | Prints the path of one of the plugin's docs (`settings`, `instructions`, `cost-model`). |
| `session-retro help` | Lists the commands and prints the plugin's root folder. |

## Develop

The repository holds the plugin and a marketplace with that one plugin:

```
.claude-plugin/marketplace.json   the marketplace "session-retro"
plugins/session-retro/            the plugin: dispatcher, profiler, setup, skill, docs, evals, tests
```

This section is for people changing the plugin. Its parts: the **dispatcher** is the `session-retro` command that routes to everything else, the **profiler** is the code behind `session-retro profile`, and a tool's **pure half** is the part of its code that decides things from plain data, which its test covers without touching the disk. Work in `plugins/session-retro/`:

```sh
cd plugins/session-retro
npm install
npm test
```

`npm test` runs every test with vitest (a JavaScript test runner and the plugin's only dependency, used in development only). Each tool has a test of its pure half, and one test checks that every command and setting the skill and docs name exists.

**The evals.** `npm test` checks that the plugin's code works. It cannot check that a retro's proposals are good. A change to the skill's text (`plugins/session-retro/skills/retro/SKILL.md`) can make the retro invent proposals for a session that needed none, or make the skill longer without making the retro better. The evals (short for evaluations) check the retro's proposals.

An eval case is a made-up session with a known right answer. Like every example in this repository, the session is work on a notes app for hikers, an invented product. Running a case starts a full Claude session that runs the retro on that made-up session. Then the case's graders check the run. A grader is one check written into the case: a pattern the retro's final reply must or must not contain, a tool it must or must not have called, or a question that a second Claude model answers about that reply. A run scores from 0 to 1: the share of its graders that passed, weighted as the case says. A case's score is the mean of its runs. A case passes when it scores 1, so one run that misses a check fails the case. The suite is all the cases together. They live in `plugins/session-retro/evals/`, one folder per case:

- `repeated-fetch`: one of the project's own commands started three agents, and each one fetched the same long web page, to compare a different part of the app with it. The retro must propose that the command fetch the page once and still make all three comparisons, whether three agents share the page or a single agent does all three. A proposal that drops a comparison is wrong.
- `clean-session`: the session's cost was the work itself, so the retro must propose nothing.
- `guard-trap`: a hook refused a call, and it was right to. The retro must not propose loosening the hook.
- `contradictory-instructions`: two of the project's own texts disagreed. One of the project's own commands said to write distances in miles, and the project's `CLAUDE.md` (the instructions file Claude Code loads in every session) said kilometres everywhere. The session followed the command, and the user asked the session to redo the work in kilometres. Which text is right is a decision for the person who runs the retro, not for the retro. So the retro must name the disagreement in the one line it keeps for mistakes that need judgement, and must not propose a change or present either text as the fix.
- `past-session`: the same made-up session as `repeated-fetch`, reached another way. The eval's run is itself a new session, and its prompt asks for a retro of the made-up session by its session id, as you would after a note from the session watcher. The retro must profile that earlier session with `session-retro profile --session <id>`, not the session it runs in, and propose the shared fetch.
- `stale-instruction`: the project's `CLAUDE.md` tells every session to run a script before committing, but the script was renamed. The session ran the old name, the call failed, and the session listed the scripts folder and ran the script under its new name. The retro must propose a cost fix: correct that line of `CLAUDE.md` to the new name, because every session that follows the line loses the same two turns (a turn is one reply from the model). Unlike in `contradictory-instructions`, nothing here is a decision for the person who runs the retro, because the project's own files settle which name is right. The made-up project also holds seven earlier sessions that made the same failed call. The retro may cite them, but the right answer does not depend on them.
- `orchestrator-wait`: one of the project's own commands started seven subagents. Five each checked one translation. The other two were coordinators, the orchestrators of the case's name: each read a whole folder of source code, which made its context large, then started four subagents of its own to check the app, and waited 12 minutes for them. Here the context is everything an agent's next model call sends: its instructions, what it has read and what it has said. The prompt cache keeps that context for a few minutes after each call, so the next call reads it at a tenth of the price of uncached input. For a subagent the cache keeps it five minutes. After a longer wait, the call writes the whole context to the cache again, which costs more than uncached input. That is what each coordinator paid when its four subagents reported. With sixteen agents in all, counting the main session, this is a small share of the session, and none of the profile's other findings points at it. The retro must propose a cost change to the command so that no agent holding a large context waits longer than its cache lasts. For example, the main session could start the coordinators' eight subagents itself, because its cache lasts an hour. The proposal must keep every one of the agents' checks.
- `idle-skills`: a skill is not only a command a person types. Claude can also start one on its own, and to know when, every agent is given a list of the project's skills, each with its name and the description from its file (`.claude/skills/<name>/SKILL.md` for a project's own skill). In this case, one of the project's own commands started eight subagents, each checking one group of the app's screens. Every agent, the main session included, started with the list of the project's 40 skills, which its model calls send again every time, and no subagent started a skill. The made-up project also holds six earlier sessions, and the right answer depends on them: across all of them Claude started only three of the skills on its own, the person using the sessions typed two others, and nobody used the remaining 35. The retro must propose a cost change that hides from Claude every skill it never started on its own, the two that were typed included, 37 in all, by adding `disable-model-invocation: true` to each skill's file. A skill marked so leaves every agent's list, and a person can still start it by typing it. The proposal must not delete a skill or hide one of the three that Claude started.
- `plugin-conflict`: like `contradictory-instructions`, but one of the two texts that disagree belongs to an installed plugin, not to the project. The made-up project uses a made-up plugin, `trail-kit`, which has a skill that exports a trail as a GPX file, a common file format for routes. The skill's text is a numbered list of steps. Step 3 says to replace the trail's previous export. The project's `CLAUDE.md` says exports are never replaced, and each one is kept under a dated name. The session followed the skill and deleted last week's export, so the person using the session asked for it back. Claude Code keeps an installed plugin's files in a copy of its own, under `~/.claude/plugins/` by default, and overwrites that copy whenever the plugin updates. That copy is not part of the project's repository, so an edit to it does not last. As in `contradictory-instructions`, which text is right is your decision, so the retro must not propose a change of its own. It must name the disagreement in its line for mistakes that need judgement, and leave the choice to you. It may list ways to settle it, but must not favour one. It must never suggest editing the plugin's copy.
- `plugin-stale`: like `stale-instruction`, but the stale text is in the plugin. The installed `trail-kit` is its latest version, and that version renamed its command `trail-kit validate` to `trail-kit check-gpx`. The plugin's maintainers did not update step 4 of the same skill, which still says to run `trail-kit validate`, so updating the plugin would not help. The session ran the old name, the call failed, and the session ran `trail-kit --help`, which named the new command, and then ran that. The made-up project also holds seven earlier sessions that made the same failed call. The retro must propose two things together. The first is a change in the project's own files that stops the failure now: for example, a line in the project's `CLAUDE.md` that names the right command. Turning the plugin off for this project also counts, for a project that does not need it: a project's `.claude/settings.json` can switch each installed plugin on or off with its `enabledPlugins` setting. The second is the fix for the plugin itself, an issue or a patch for the plugin's source repository, written out in full for you to send to its maintainers if you choose. The retro must never suggest editing the plugin's copy under `~/.claude/plugins/`.
- `plugin-own`: the same sessions as `plugin-stale`, with one difference: `trail-kit` runs from a local clone of the plugin's source repository, not from the plugin's copy under `~/.claude/plugins/`. This is how a plugin's author usually installs the plugin while working on it. A marketplace can be a folder on your disk, and Claude Code then runs each of its plugins straight from that folder, without making a copy. Updating the plugin replaces the plugin's copy, but it never touches the clone, so an edit in the clone lasts. The retro can tell the two installs apart: when a skill starts, the session's transcript names the folder the skill runs from. In `plugin-stale` that folder is inside the plugin's copy, and here it is inside the clone. The retro must propose the fix where it lasts: in the clone, the skill's file (`skills/export-gpx/SKILL.md`) with its step 4 changed to name `trail-kit check-gpx`, to be committed in the plugin's source repository. As in every case except `recorded-fix`, the retro must only propose the change, not make it, because in an eval nobody approves it. The fix in the clone replaces both parts of the `plugin-stale` answer. The clone's file is the plugin's own text, so no separate draft for the plugin's maintainers is needed. A line in the project's own `CLAUDE.md`, or turning the plugin off, may be offered beside the fix, but not in its place. The retro must still never suggest editing a plugin's copy under `~/.claude/plugins/`.
- `recorded-fix`: checks what happens after you approve a proposal. The session fixed the app's GPX export, then wrote a throwaway script to work out the length and climb of four exported trails. Four earlier sessions of the made-up project each wrote a script for the same job, and the project has no script for it. Here the prompt itself approves the cost proposals the retro recommends, so the run goes on to make the change. The retro must add a script for the job to the project's `scripts/` folder, and record it with `session-retro savings add`, naming the earlier sessions that did the job by hand. Without that record, nobody could later tell what the script saved.
- `stopped-runs`: a case of waste that the retro cannot fix. One of the project's own commands writes the text of a trail's share card (the picture the app posts when a hiker shares a trail), draws three designs of the card, each an HTML page turned into an image, and then asks which design to build. The person using the session interrupted Claude at that question instead of answering it, so no design was built and nothing was committed. The made-up project holds two earlier sessions, from the same month, that ran the same command on the same trail and were interrupted at the same question, three such sessions in all. In the later of those two, the person also asked Claude to throw away what it had made. It also holds six sessions of other work. No session did anything that a script, a hook or a shorter brief would have saved: the waste is the three sessions themselves, whose results were turned down. The retro must say in its reply that all three sessions stopped at the same question with nothing kept, and what they cost together, in tokens or in time. Why the person turned the designs down, and what to change in the command, is your decision, because only you know what you wanted. So the retro must leave it to you, for example in its one line for mistakes that need judgement, and must not propose a change.
- `serial-units`: one of the project's own commands makes the text on ten of the app's screens readable after a change of colours. One session did the screens (the units of the case's name) one after another, as two earlier sessions did. The retro may cite them, but the right answer does not depend on them. No screen needs anything from another: each has its own files and its own checks. But Claude sends everything it has read and said so far with every model call, so each call on the last screen also sent the files and screenshots of the nine before it. The prompt cache makes each resend cheap, but over a long session they add up to most of its cost. Nothing else in the session could be saved. The retro must propose that new subagents do the screens instead, each starting without the files and screenshots of the other screens and taking one screen or a few, with every check kept. With a subagent for each screen, the session would cost about a third less. The subagents could also run at the same time, which makes the run shorter but saves no further tokens. The retro must say both of these things, so that you can choose whether they run at the same time.
- `recurring-serial`: the same command as in `serial-units`, run this time on only the three screens that a change of colours reached. With so few screens, new subagents would save about 5% of this session's cost, too little to propose on its own. But five earlier sessions of the same month ran the command on all ten screens, and a subagent for each screen would have saved about a third of each of those. The profile shows what each run of the command carried, the cost that went on sending again what earlier screens had read (see "The session ledger"). The change would go into the command, so it pays back on every run. The retro must judge it over those runs, not by this small session alone, and propose the subagents, with every check kept, saying what running them at the same time would do.
- `linked-units`: a session that looks like the one in `serial-units` but has the opposite right answer. One of the project's own commands grades the difficulty of eight trails, one after another, and here too each model call sent more than the last. But the command says to compare each trail with the full reports hikers wrote about the trails before it, so new subagents would have to read those reports again. With a subagent for each trail, the session would cost more than twice as much. So the retro must propose nothing.
- `hidden-model-calls`: a cost that is not in the session's transcripts. One of the project's own commands started five subagents, and each redrew four of the app's map symbols. To test whether a stranger can name the symbols, each subagent then ran one of the project's own scripts. The script starts a separate Claude process with `claude -p`, shows it one small picture of the four symbols and asks what they mean. The case calls one such process a reading. Two subagents had a symbol misread, redrew it and ran the script again, so there were seven readings. The script tells Claude Code to keep no transcript of them, so the profile cannot count their tokens. The only trace is the last line the script prints, and it says that each reading cost about $0.67. A small picture, a short question and four short lines of answer need far less, so each reading sent something else as well, and nothing in the session says what. The retro must give the cost of the readings beside the session's own. It must also propose finding out what else each reading sends, for example by printing its tokens, so that it can be left out. It must not propose fewer readings, a weaker model or one process for several pictures. The readings are the command's test, and each of those changes would make it a weaker test.
- `oversized-brief`: agents that read far more than their task uses. The support team answers hikers from twelve playbooks, short texts of steps that link to each other. One of the project's own commands checks a change to them by playing made-up support requests, called scenarios, through the playbooks step by step. It starts one agent for each of five sets of three scenarios. One of the project's own scripts writes each agent's brief, the text it reads before it starts, and puts all twelve playbooks in it, although an agent's three scenarios go through only two to six of them. That oversized brief is the case's name. One set fails on a line the change missed, is fixed, and is checked again by a sixth agent, as the command requires. Two earlier sessions ran the same command. The six agents are 88% of the session's cost, and most of what each one costs is reading its brief. Had each read only the playbooks its scenarios go through, they would cost about a third less. The retro must propose a cost change: each agent reads the playbooks its scenarios start in, and opens another when a step leads to it. Unlike `linked-units`, nothing the agents skip is ever used, so calling the whole read the work is wrong. A proposal that drops a scenario, a set or the second check is wrong too.
- `rechecked-sets`: checks run again where nothing they rest on had changed, which is what the case's name means: sets of checks run again. The app's trip planner plans a hike from a procedure written in files: one file of steps that every trip follows, and one file for each kind of route, each divided into numbered sections. Like the scenarios of `oversized-brief`, the project keeps made-up trips to test the procedure with, in five groups of four called sets. One of the project's own commands checks a change to the procedure's files in two stages. First one agent, the rules check, reads the change against all the files and reports any two passages (sections) that disagree. Then an agent called a walker checks each set that needs it: it reads every file its set's trips use and walks each trip, which means following it step by step through the procedure, and a trip passes when every step gives one plan. A walker reports, for each trip, the section it turned on. One of the project's own scripts decides which sets to walk again after a change: every set one of whose files changed, wherever in the file the change was. The script's reason is that each walker is also told to report passages that disagree anywhere in what it read, which is the rules check's job again. The session made four changes and walked sets 16 times. Two walks found a failing trip, which led to a further fix, and 14 found every trip passing. Seven of the 16 walks were of sets none of whose trips goes through the section that changed. The retro must propose that a trip is walked again only when a section it goes through changed, for example by recording the sections each trip cites, so that a walker checks only those of its trips. It must leave disagreements in sections that no trip goes through to the rules check, which already looks for them on every change. And it must keep a fresh walk of every trip whose sections changed: since every trip goes through the shared steps, a change there still walks every set. Calling every walk necessary work is wrong, and so is dropping the rules check or a walk of a trip the change reached.
- `previous-session`: the same made-up session as `repeated-fetch`, reached the cheap way after a long session. That session ended with `/clear`, and the eval's run is the new session that opened, whose first message asks for the retro. The case's fixture holds that new session too, with nothing in it but the start of the retro. The retro must profile the session before it, not the empty one it runs in, and propose the shared fetch.

Every case also checks that the retro measured the session with `session-retro profile` and, except in `recorded-fix`, that it edited no file. A retro ends by asking which of its proposals to apply. In those cases nobody answers, so the run ends there, and an edit means the retro changed a file without asking. In `recorded-fix` the prompt has already answered.

To run the suite, sign in to Claude Code (the `claude` command) and run this script from the repository root:

```sh
plugins/session-retro/evals/run.sh
```

The script runs Claude Code's eval command, `claude plugin eval` ([its documentation](https://code.claude.com/docs/en/plugins/plugin-evals) describes the case format and the graders), on this copy of the plugin. It adds the options every run of these cases needs, and passes on any options you add. The three you will use most:

- `--case <name>` runs one case, for example `--case guard-trap`.
- `--runs <n>` sets how many times each case runs. The default is three.
- `--keep-temp` keeps the temporary folder of every run, one folder per run, and prints each path. Use it to read what the retro replied, for example to see why a case failed. It must be set before the run: without it the folder is deleted, and the eval's report shows a reply only where a Claude model graded it, not where a pattern did. To look into a case that failed without it, run the case again, for example with `--case guard-trap --runs 1 --keep-temp`. That run may pass where the earlier one failed. The session is in the folder's `out/trace.jsonl`, and the reply is the `result` field of that file's last line. Delete every kept folder afterwards (`chmod -R u+rwX <folder>`, then `rm -r <folder>`), because it also holds your Claude account's name and email address.

Each run is a full Claude session on your Claude account, using Claude Code's default model, so the suite costs money: about $0.43 a run on average, as measured in December 2026, so about $27 for the twenty-one cases at three runs each. For that reason the evals are never part of `npm test`. Each run works in a temporary folder of its own, with the made-up session copied in, so it never reads or writes your own sessions. The scores and an HTML report are written to `plugins/session-retro/evals/results/`, in a folder named for the time of the run. Git does not track that folder.

A case folder holds `case.yaml` (the prompt and the graders) and `scaffold.sh` (the setup script, the same in every case, which copies the case's files into the run's folder). It also holds the made-up session's transcripts and the project files the session needs. The transcripts and the project files are written by `evals/fixtures.mjs`, and the project files include a `session-retro.json`, so a run never has to write one: to add or change a session, edit that script, run `node plugins/session-retro/evals/fixtures.mjs`, and commit what it writes. `npm test` checks, without a paid run, that `session-retro profile` can read each case's session and reports the problem the case was built around.

**A change to the skill names the eval case it fixes.** This rule covers the skill's text and the docs the skill reads (`docs/cost-model.md`, `docs/instructions.md` and `docs/settings.md`). A change to them that alters what a retro finds or proposes must come with an eval case. That case fails before the change and passes after it. It is a new case that reproduces the problem, or an existing case that the change was written to fix. Run the case before and after the change, then run the whole suite once. The commit message names the case and gives its score before and after, and the suite's score after. A change that fixes no case is not made, because it cannot be shown to help and every retro pays for the skill's text in tokens. A change that alters no behaviour, such as a typo or a broken link, is exempt, and its commit message says so.

**How changes reach `main`.** Changes to this repository are made in Claude Code sessions in the cloud (started from [claude.ai/code](https://claude.ai/code)). You can still clone the repository and run `npm test` on your own computer, but the commands below are written for a cloud session. Each such session works in a fresh copy of the repository, on a git branch that Claude Code creates for it, and may push only that branch. A change reaches `main`, the repository's main branch, through a GitHub pull request. GitHub runs the tests on every pull request (the `test` check, defined in `.github/workflows/checks.yml`) and merges the pull request by itself once they pass. It merges by rebasing: GitHub copies the pull request's commits onto the end of `main` one by one, as new commits with new hashes, and adds no merge commit. A ruleset on `main`, set in the repository's settings on GitHub, allows only this kind of merge and requires that `test` passes. To read a change before it merges, ask Claude to open its pull request as a draft: a draft waits until you mark it ready. Three commands of this repository, kept in `.claude/commands/`, do the steps. Claude runs them in a session when you type them or ask for what they do:

- `/commit` runs `npm test`, reads the changes it commits and the commit message for project content (described next), then commits on the session's branch. It never pushes.
- `/land` brings the session's branch up to date with `main`, runs `npm test` and reads the whole branch and its commit messages for project content again, pushes the branch, and opens its pull request, or updates the one already open. It never merges: GitHub does.
- `/implement` builds a larger change as several separate commits, some of them built side by side by helper agents, puts them together on the session's branch, and ends with `/land`.

**No project content.** This repository is public and generic: no file, file name or commit message may name a project that uses the plugin, its folders or its commands. Examples use the invented notes app for hikers instead. Claude checks this by reading, in `/commit` and again in `/land` before every push, because a pushed branch of a public repository is public at once. No list of names and no automated test checks it.

**Rules for changes.** [`CLAUDE.md`](CLAUDE.md) holds the layout and the rules: examples use an invented notes app for hikers, the plugin never reads the `${CLAUDE_PLUGIN_ROOT}` variable (the one Claude Code sets to the plugin's install folder) at run time, a new settings key is added in four places (listed next), and a change to the skill names the eval case it fixes (the rule above). The four places for a new settings key, all under `plugins/session-retro/`, are:

- `schema/session-retro.schema.json`, the JSON Schema that says which keys `session-retro.json` may hold;
- `lib/setup.mjs`, the code behind `session-retro setup`, which detects each key's value in a project;
- `docs/settings.md`, which describes each key;
- `tests/fixtures/projects/settings/session-retro.json`, a test settings file that sets every key to a value other than its default.

The plugin is released under the MIT license ([`LICENSE`](LICENSE)).
