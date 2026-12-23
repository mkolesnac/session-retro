---
description: Make a region's printed autumn book from the hikers' notes: its cover, its text, its maps and its pages
argument-hint: <region>
---

# /season-book

Make the autumn book of region $ARGUMENTS. Each step is done by agents (Agent tool, general-purpose);
start a step once the one before has reported.

1. Notes: one agent reads `data/notes/$ARGUMENTS/` and writes `book/notes.md`: the walks, what they
   share, and what autumn changes on each.
2. Covers: three agents, all together, one cover each. Each reads `book/notes.md` and writes
   `covers/<n>/idea.md` (the title, the picture, the colours, the voice the book is told in) and
   `covers/<n>/cover.svg`, and renders `covers/<n>/thumb.png`.
3. Print covers: every cover is made ready for the printer, so that whichever one the owner picks is
   finished. The three covers go through these side by side, each step by a new agent:
   a. Print file: the spine, the bleed, the barcode and the photo credits, then
      `node scripts/render-cover.mjs <n> --print`, which writes `covers/<n>/print.pdf`. The title, the
      picture and the colours stay as they are in `cover.svg`.
   b. Proof: `node scripts/scan-proof.mjs <n>`, then every line of small print is read at its printed size.
   c. Mend: what the proof names is mended and the print file rendered again.
   d. Second proof: as b, on the mended file.
4. The choice: ask the owner which cover the book takes (AskUserQuestion), one option for each cover,
   with its title, its picture and `covers/<n>/thumb.png`.
5. The book, one agent for each step, each from what the one before wrote:
   a. Text: `book/text.md`, in the voice of the picked cover's `idea.md`. The book is one walk through
      the season: each chapter opens on what the one before closed on.
   b. Maps: `book/maps/`, in the picked cover's colours, one for each place the text sends the reader to.
   c. Pages: `book/pages/`, the text and the maps set together, page after page.
   d. Proof of the pages, every page read against `book/text.md`: `book/proof.md`.
   e. Mend: what the proof names.
   f. Index: `book/index.md`, by the page numbers of the mended pages.
   g. Last proof: the pages and the index together.
   h. Print files: the pages, the index and the picked cover's `print.pdf` in one file, `book/print.pdf`.
6. Run `npm test`, then report the book.
