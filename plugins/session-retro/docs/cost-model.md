# The cost model

The retro's profile reports what each agent cost in tokens and what the run waited on, and the retro reasons about where a saving of either can come from. This is the model behind both. Tokens and time count the same: a tenth of the one is worth a tenth of the other. It holds in any project.

## Input-token equivalents

The profile adds up every model call's tokens, weighted by what each kind costs relative to one uncached input token:

| Kind | Weight |
| --- | --- |
| Input tokens read from the cache | 0.1× |
| Input tokens written to the cache | 1.25× to 2× |
| Input tokens not cached | 1× |
| Output tokens | 5× |

The sum is the cost, in **input-token equivalents**. It is not a bill: prices differ by model and by plan. It ranks agents and kinds of waste against each other, which is all a retro needs.

## Where the cost of a long run comes from

In a long agentic run, cost is about the sum over every agent of its **turns × its mean context**. Every turn sends the agent's whole context again, and almost all of that is cache reads. So the cost has two levers:

- **Turns.** A saving that removes agent-turns (a script that does a sweep in one call, a batch instead of one call per item) saves in proportion to the turns it removes.
- **Context.** A saving that keeps text out of an agent's context saves that text's size in every later turn of that agent. A 60,000-character file read on turn 3 of a 150-turn agent is paid about 150 times. The same read in the agent's last turn is paid once.

A change that moves cost without removing it is not a saving: a subagent's long report that the parent keeps for the rest of the run costs the parent every turn.

## Where a saving can come from

A cost proposal cuts cost only by one of these, and only where the quality of what the session produces stays the same:

- removing duplicated work;
- partitioning work so that each fact is established once;
- sharing and caching verified facts, and keeping an outside input's output between sessions within a bounded age;
- replacing recall or hand-parsing with a script that reads the source;
- narrowing what an agent, or a model call a tool makes, loads;
- shrinking briefs and reports;
- keeping a large context from waiting longer than its cache lives;
- giving work that needs nothing from the work before it a fresh context;
- running at the same time work that needs nothing of each other, and starting a step as soon as what it uses is there;
- making a slow tool faster, with the same output;
- removing friction (refusals, reruns, failing calls).

Dropping or thinning a verification step, a gate or a test, reading less of the source, and moving a judging stage to a weaker model are never savings. They lower quality. Loading what the work uses, with the rest opened when a step leads to it, is not reading less of the source.

## Model calls outside the transcripts

A tool can call a model itself: it starts a `claude -p` process, or sends a request to an API. Such a call is not in the session's transcripts, so its tokens are in no agent's cost. A `claude -p` process is a session of its own, and a tool can tell it to keep no transcript at all. The only trace in this session is what the tool prints, usually an amount in dollars. The profile lists those amounts by program. They come on top of the session's cost.

**What should one call cost?** Add up what its work needs: the instructions and the question, what the model opens to answer, and the answer itself at five times the input price. Text is about four characters a token, and a picture one or two thousand tokens. A call that opens a file is two requests, and the second one sends the first again. Then compare that with what the call cost: the printed dollars divided by the model's price for an input token give input-token equivalents, the unit of the rest of the profile. Where the price is not known, compare calls: a cost that stays the same whatever the size of the input is a fixed load, not the work.

A process that starts a whole agent brings more than its question: instruction files, settings, tool definitions, the tools of connected servers. A flag that limits one of them may leave the others in. What a call was really sent shows in the token counts of its reply, so a tool that prints them beside the cost lets the next run see it.

## A wait longer than the cache lives

The cache keeps an agent's context for a while after each call that writes or reads it:
five minutes or an hour, by the lifetime its writes carry. In the transcripts so far a
subagent's writes live five minutes and the main thread's an hour. When the agent waits
longer than that (on agents it started, a slow tool, a person) its next call writes the
whole context to the cache again, at 1.25× or 2×, where a warm read would have cost 0.1×.
The cost follows the size of the context, not the length of the wait, and it recurs on
every run that waits the same way. The usual case is a subagent that reads a lot and
then waits on agents of its own: the same agents started by the main thread, or started
before the reading, do the same work while no large context waits.

## A message that needs nothing of the session

A message the owner types once a long session's work is done (commit the changes, merge the
branch, a retro, apply its proposal) is answered in the session's whole context, so each of
its calls sends again all the session has built. A fresh session given the same message
writes only its own starting context once, then reads that. The profile works out both for
each message typed after the first:

- as it ran: the message's calls, as they cost;
- in a fresh session: the same calls without the context carried in, the first of them
  writing what remains at the write price.

Few calls, or little carried in, make the fresh session the dearer one: one warm read of
400k tokens costs less than a fresh session writing its 30k at 2×. A break longer than the
cache lives turns it the other way, since the first call after it writes the whole context
again: the cost lands on whatever the owner types first after the break. The fresh figure
holds only where the message's work needed nothing of the session beyond what a line can
hand over (a branch name, a proposal's text). An answer to the model's own question, or a
correction of the work, needs the session: its context is the work's.

## The starting context

Every call of an agent sends its whole context, and part of it is the same on every call of
every agent: Claude Code's own instructions, the project's instruction files, and the skill
listing, one line per skill with its description. That part costs in proportion to its size
times every call of the session. A skill the model never invokes still costs its line there;
one only the user starts by typing it needs no line, and `disable-model-invocation: true` in
its frontmatter leaves it out. Which skills are idle shows only across sessions.

## Durations are wall time

A call's duration is the wall time until its result arrived, so it includes every wait: a permission prompt, a classifier, a queue behind another call, a question to the user. A 13-minute `Edit` was waiting, not editing. Hours spent in a question to the user are the user's, not the harness's. A report names the waiting, not the tool. Totals across agents add up parallel waits, so they measure waiting, not elapsed time.

A slow tool costs minutes and almost no tokens, so the token ranking never shows it. The profile ranks committed tools by wall time for that reason.

## The run time and its longest chain

The run time is the wall time without the time in which nothing ran and the session waited on the user. A run is as long as the chain of work it waited on: an agent, then the agent that started once that one ended, and so on, at every level. An agent that ran beside the chain did not make the run longer, and an agent that only starts others and waits is as long as its own chain. So a change makes the run shorter only when it shortens something on the chain, and only until what ran beside it becomes the longest.

## Reading before the work

An agent that opens by reading its docs pays for them twice over. **How it reads them** is time: each reading call waits for the model, several seconds whatever the size of the file, and sends again everything read before it. Twenty files in twenty calls take over a minute and a half, and the last call sends the other nineteen; the same twenty asked for in one message take about as long as one call, and nothing is sent twice. **What it reads** is tokens: everything loaded is sent again on every later call, at the read price, and written again after a wait longer than the cache lives. It hardly slows the calls themselves: what a call takes follows what the model writes.

So the two have two remedies. Reads that a text orders one by one are asked for together. A doc that only a later step uses is opened by that step, or by a fresh agent that does it. The profile's `resent` and `carried` are the two costs.

## Trading tokens for time

Work split among agents that run at the same time takes as long as its longest piece, plus any step that joins the pieces. The tokens go one of three ways:

- **About the same**, where the work was already split and only the order changes: the same agents do the same work.
- **Fewer**, where one agent carried a growing context through every unit ("Sizing long agent runs" has the sum).
- **More**, where each new agent loads a large starting context for a short unit: about (agents − 1) × the starting context × 1.25, less what the one agent carried from unit to unit.

The two are then compared as shares: the minutes of the run time, the tokens of the session's cost. Three more agents that each load 40k tokens add about 150k. In a session of 3M that is 5 %: if they take a run of 90 minutes down to 70, which is 22 %, the change saves far more than it spends. The same 150k for one minute is a loss: under five minutes off a run, time counts for nothing, whatever share of a short run it is. The opening reading a command orders is the exception ("Reading before the work").

## A repeat is not waste until its reason is read

The profile finds the same call made twice. That alone does not make it waste:

- two agents attacking one conclusion by different methods is the design of an adversarial check;
- two agents reading different sections of one file look like a repeat of the file;
- a rerun after a failure points at the failure, not at the rerun.

A repeat becomes a finding when its reason has been read in the transcripts and it turns out to be accidental: the same fact established twice by the same method.

## Sizing long agent runs

A long run is paid for by every turn of every agent, and an agent's context only grows. Where one agent is asked to do many units of work in a row, the cost of the last unit includes the context of all the earlier ones. The same work split into **consecutive workers**, each given one unit or a few and a fresh context, carries each unit's cost once. The split does not lower quality when each worker's brief holds everything the unit needs and its result is written to a file the next stage reads. A split into parallel workers that each re-read the same material is not this: it repeats the reading.

**Does later work need the earlier?** It does when it uses the earlier work's result, a decision made in it, or what was read for it. Files that do not overlap show none of this: read the text that ordered the work, and what the agent wrote as it went along. A result or a decision can be handed over in a brief. Material the later work needs in full cannot: a fresh agent reads it again, and the split costs more than it saves. Where the transcripts and the text do not settle it, there is no split to propose. An order the text gives is not such a use: the reason it gives is checked against the files, like any reason given for a load.

**What would the split have cost?** Compare the two sums, with the agent's figures from the profile:

- as it ran: its turns × its mean context × 0.1;
- split among n agents: n × the starting context × 1.25, plus the same turns × (the starting context + half of what one agent's share adds to it) × 0.1.

The starting context is what the agent held when the first unit began. What the units add is written to the cache once either way, so it is in neither sum. Few turns or a large starting context make the split the dearer one in tokens. It can still be worth it for the time ("Trading tokens for time").

**One after another, or side by side?** Where no unit needs another, the agents run at the same time: the run gets shorter, and the tokens stay as they are in the split. Agents that run one after another save only the tokens. The proposal says which tools the units run and whether they can run at once, or what the owner has to know about that.

## Recurrence across sessions

One session cannot see a script every session writes again. A throwaway script kind that earlier sessions also wrote, or an outside input a committed tool fetched again in three or more sessions, has recurred, so its saving is judged summed over those sessions and not by its share of the one session. The evidence for it is in other sessions' transcripts, which the retro reads before it proposes anything from the match.
