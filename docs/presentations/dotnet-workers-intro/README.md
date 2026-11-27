# Cloudflare Workers for .NET: team intro deck

Eight slides, then a live demo. Source: `deck.md` ([Marp](https://marp.app/)). Speaker notes are in the HTML comments of each slide.

Demo script (commands, what to say, expected output): [`demo.md`](demo.md).

## Present

- **VS Code:** install the "Marp for VS Code" extension, open `deck.md`, use the preview. Speaker notes show in the preview's notes panel.
- **Browser:** open `deck.html` (self-contained). Press `P` for presenter view with notes, `F` for full screen.

## Re-render

Run in this folder (needs Node and network the first time):

```bash
npx --yes @marp-team/marp-cli@latest deck.md -o deck.html          # HTML
npx --yes @marp-team/marp-cli@latest deck.md --pdf -o deck.pdf     # PDF (needs Chrome/Chromium)
npx --yes @marp-team/marp-cli@latest deck.md --pptx -o deck.pptx   # optional
```

Facts come from `specs/00-project-brief.md`, `specs/02-specification.md` (DEC-16, DEC-27, TR-1), `specs/spike-s*-result.md`, `samples/Todo/`.
