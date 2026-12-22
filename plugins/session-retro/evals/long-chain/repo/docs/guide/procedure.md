# The trail guide page: the procedure

Three leads run a guide: the guide lead (the run: its brief, its records, the closing style), the setup lead and the page lead. Each agent below is one Agent call (general-purpose); its brief names the files it reads and writes, and its report is one line per file. A lead starts an agent in the foreground and waits on it unless this says otherwise.

## 1. Setup (the setup lead)

1. One agent finds three reference guides of trails like this one and writes `guide/<trail>/ref/references.md`.
2. The setup lead writes `guide/<trail>/trail-facts.md` from the trail notes.
3. One agent fetches the reference guides' photos into `references/photos/`, so the pictures stay out of the lead; start it in the background and go on with step 4 while it works.
4. The setup lead writes the gallery's `references/README.md`.
5. Check and report: where the photo agent is still running, wait for it, then fill the gallery's list of photos and report.

1.1 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

1.2 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

1.3 A guide page is read on a phone on the trail, so water is listed only where a note says it was drunk; the agent writes it to its own file.

1.4 A guide page is read on a phone on the trail, so a hazard gives its months and its stretch; the agent says in its report what it could not settle.

1.5 A guide page is read on a phone on the trail, so a photograph has a caption that says where it was taken; the agent never edits a file another agent wrote unless its brief says so.

1.6 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

1.7 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

1.8 A guide page is read on a phone on the trail, so water is listed only where a note says it was drunk; the agent writes it to its own file.

1.9 A guide page is read on a phone on the trail, so a hazard gives its months and its stretch; the agent says in its report what it could not settle.

1.10 A guide page is read on a phone on the trail, so a photograph has a caption that says where it was taken; the agent never edits a file another agent wrote unless its brief says so.

1.11 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

1.12 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

## 2. The page (the page lead)

The page lead reads `docs/guide/briefs.md` whole, then starts each agent with its brief from there.

| Agent | Starts when | Writes |
|---|---|---|
| Snapshot, Contents, Link and layout scan | the lead has read this file, all together | `ref/sitemap.md`, `ref/standard.md`; `work/contents.md`; `work/scan.md` |
| Facts | the snapshots are back | `work/facts.md` |
| Review, Outline, Openings | the facts are back, all together | `work/review.md`, `work/outline.md`, `work/openings.md` |
| Angle | with them, in the background | `work/angles.md`, then its checks of the pages |
| Writer | the angle agent's notes are back | `copy/<angle>.md` |
| Reader, Tone readers (one per angle) | the writer has reported, all together | `work/copy-reading.md`, `work/tone-<n>.md` |
| Fix round | the readings are back | the pages, edited |
| Tone reader on the chosen page | the fix round is back | `work/tone-picked.md` |
| Style | the chosen page's tone reading is back | `styles/<n>-card.md` |
| Sample screens (three) | the styles are back, all together | `samples/<n>/` |
| Style guide | the samples are back | `styles/guide.md` |
| Opening screens | the style guide is back | `opening/` |
| Map widget maker, Wording check | the opening screens are back, together | `widget/`, `work/wording-check.md` |
| Plan | both are back | `work/build-phases.md` |

### The copy path

One writer writes every angle's page, one after another, and runs the copy scorer (`node scripts/score-copy.mjs <page>`) on each page as it finishes it. Then the reader and the tone readers read all the pages together, and every mark they leave goes back in one fix round. The chosen angle is the one the angle agent recommends; its page gets one more tone reading.

2.1 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

2.2 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

2.3 A guide page is read on a phone on the trail, so water is listed only where a note says it was drunk; the agent writes it to its own file.

2.4 A guide page is read on a phone on the trail, so a hazard gives its months and its stretch; the agent says in its report what it could not settle.

2.5 A guide page is read on a phone on the trail, so a photograph has a caption that says where it was taken; the agent never edits a file another agent wrote unless its brief says so.

2.6 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

2.7 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

2.8 A guide page is read on a phone on the trail, so water is listed only where a note says it was drunk; the agent writes it to its own file.

2.9 A guide page is read on a phone on the trail, so a hazard gives its months and its stretch; the agent says in its report what it could not settle.

2.10 A guide page is read on a phone on the trail, so a photograph has a caption that says where it was taken; the agent never edits a file another agent wrote unless its brief says so.

2.11 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

2.12 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

## 3. The build (the page lead)

The plan agent writes the build as consecutive phases, each about four sections of the page, each naming its files.

Then the build: one builder per phase, one after another, never two at the same time, since every phase edits the stylesheet and the page. Each builder starts fresh with its phase of `work/build-phases.md` and the report of the builder before it; it runs `npm run check:page` before it reports, and the next phase starts only once the check passes.

3.1 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

3.2 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

3.3 A guide page is read on a phone on the trail, so water is listed only where a note says it was drunk; the agent writes it to its own file.

3.4 A guide page is read on a phone on the trail, so a hazard gives its months and its stretch; the agent says in its report what it could not settle.

3.5 A guide page is read on a phone on the trail, so a photograph has a caption that says where it was taken; the agent never edits a file another agent wrote unless its brief says so.

3.6 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

3.7 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

3.8 A guide page is read on a phone on the trail, so water is listed only where a note says it was drunk; the agent writes it to its own file.

3.9 A guide page is read on a phone on the trail, so a hazard gives its months and its stretch; the agent says in its report what it could not settle.

3.10 A guide page is read on a phone on the trail, so a photograph has a caption that says where it was taken; the agent never edits a file another agent wrote unless its brief says so.

3.11 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

3.12 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

## 4. After the build (the page lead)

A snapshot agent photographs the built page; then the review, the link and layout scan and the hiker readers read it together; every finding goes to one fix round, which runs `npm run check:page` again.

4.1 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

4.2 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

4.3 A guide page is read on a phone on the trail, so water is listed only where a note says it was drunk; the agent writes it to its own file.

4.4 A guide page is read on a phone on the trail, so a hazard gives its months and its stretch; the agent says in its report what it could not settle.

4.5 A guide page is read on a phone on the trail, so a photograph has a caption that says where it was taken; the agent never edits a file another agent wrote unless its brief says so.

4.6 A guide page is read on a phone on the trail, so every stretch gives its distance and climb first; the agent checks it against the trail notes.

4.7 A guide page is read on a phone on the trail, so a hut gives its months and its beds; the agent keeps to the style guide.

4.8 A guide page is read on a phone on the trail, so water is listed only where a note says it was drunk; the agent writes it to its own file.

## 5. The closing style (the guide lead)

Once the page lead has reported, one agent settles the guide's style into `guide/<trail>/STYLE.md`.
