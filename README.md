# MoRTH ODC prototype · Stage 1 · Cargo scope (empty state)

Single real-HTML screen built from Figma page "15 — MoRTH V1 · Standalone", frame 01, shown as a new inspection with nothing added yet.
Nothing is read from documents in this prototype; unknown values stay "Needs source". No real client data.

- `index.html`, `style.css`, `app.js` – the screen
- `archive/` – earlier image-based review prototype (Figma page 14)

Internal. Not for sharing with the development team until Varun approves.


## Stage 1 behaviour (17 Dec)
- Upload the invoice and packing list in any order. Each shows "Reading…" for about 2 seconds.
- Values are **sample data** (page-16 Figma frames). The prototype never reads or uploads your file; it stays in the browser.
- Unsupported file types show the could-not-read state.
- If both documents are read, gross weight (107 t vs 106.5 t) shows a Conflict. The choice UI is a prototype assumption, pending Varun.
