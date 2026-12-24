# MoRTH ODC prototype · Stage 1 · Cargo scope

## Current state (24 Dec 2026)

Stages 1 to 5 (standalone) follow the latest Figma frames. Later sections of this file describe earlier builds.

- One document row, value row, row menu (Replace, Remove with Undo) and Check values dialog are shared by every stage.
- Stage 1 reads uploaded files. Reading starts only when both documents are added. Stage 3 reads the text of the five uploaded PDFs in the browser (vendor/pdf.min.js) and keeps the page of each value. A value that is not found says Not found. Stages 4A, 4C and 5 use these values. Stage 4B papers are still samples. Scanned PDFs are not read.
- The "Prototype only" chips under each screen load sample states.
- Stage 5 (Inspection and release): the Maker answers 20 checks in five loading stages, the Checker signs off, then decides on Leg 1. Sign-off and release are separate steps. The chips and "Open as the Checker" switch between Maker and Checker.
- Stage 5 photos stay in the browser and are not read. "Matches" on a number plate is a sample result. The Lifting and Saddles rows are placeholders, because those checks are not decided yet.
- Vahan, Sarathi, FASTag and draft saving are not connected. Stage 6 is not built.

Browser-based Stage 1 prototype for testing Commercial Invoice and Packing List extraction.

## Current behaviour

- Upload one Commercial Invoice PDF and one Packing List PDF in either order.
- The browser reads selectable PDF text locally using PDF.js.
- Table extraction uses PDF text positions to group columns and rows, including wrapped descriptions and total rows.
- Extracted values are mapped to the Cargo Values table with source filename and page number.
- The original PDF stays in the browser; this version does not upload the document to an application server.
- The Maker can open a source preview showing the original PDF page and the extracted page text.
- The prototype flags a differing gross weight when both documents contain a comparable value.
- The gross-weight conflict choice asks for a reason and keeps both original source values available.
- Missing fields appear as Not found in uploaded documents.
- Scanned PDFs with no selectable text show an explicit OCR-not-enabled message.
- Only PDF uploads are supported in this first extraction version.

## Fields currently mapped

**Commercial invoice**
- Goods descriptions and line items (best-effort table row parsing)
- Total commercial value and currency (from the Total Full CIF Value line)
- Package count, where present
- HSN code, if explicitly labelled
- Dimensions, if explicitly present in a recognisable Length × Width × Height pattern

**Packing list**
- Package count
- Total net weight
- Total gross weight
- Declared total volume
- Dimensions, if explicitly present in a recognisable Length × Width × Height pattern
- Goods descriptions and line items (best-effort table row parsing)

## Known limitations

- This is a prototype parser for the current sample document layouts, not a production document AI system.
- Table extraction is rule-based and validated against the supplied sample invoice and packing list. It may still need adjustments for other exporter templates, rotated pages, unusual reading order, multi-column layouts, handwritten annotations or low-quality scans.
- No OCR fallback is included yet.
- Extracted values are not externally verified. Extracted means read from a document, not verified against VAHAN, GST, ULIP or another authority.
- The gross-weight conflict selection is a prototype interaction and must be confirmed by the business owner/Checker workflow before production.
- The package/item row parsing is best effort; review extracted values against the original PDF.

## Run

This is a static HTML/CSS/JavaScript prototype. Serve the repository root from a local static web server or deploy it to the connected Vercel preview project.

PDF.js is loaded from a pinned CDN build. An internet connection is required to load the PDF.js library and worker.

## Test with the supplied sample PDFs

1. Upload the Commercial Invoice PDF.
2. Confirm that goods descriptions and the total CIF amount are extracted.
3. Upload the Packing List PDF.
4. Confirm 57 packages, 49,030 kg net weight, 50,000 kg gross weight and 98.20 CBM declared volume.
5. Confirm that gross weight is not marked as a conflict because the invoice sample does not declare a gross weight.
6. Confirm that the extracted item rows preserve multi-line descriptions and that the packing-list total row is read correctly.
7. Check the HSN and dimension rows: they should remain Not found in uploaded documents.
8. Open the source links to inspect the original PDF and extracted text.

No real client documents or API credentials are stored by this prototype.


## Stage 2 · Commerce & movement

The Stage 1 Continue action now opens a Stage 2 screen based on the standalone and tendered variants in the latest Figma design.

- Reads the invoice consignee and port-of-loading / place-of-delivery text where the PDF layout is recognised.
- Shows invoice source-page links for the extracted party and route details.
- Keeps the invoice port-to-port leg separate from the physical inspection site and final road destination.
- Suggests Port / ICD arrival when CIF-like delivery terms and a place of delivery are present, but requires the Maker to confirm the trade context.
- Requires the Maker to choose the physical inspection site.
- Provides Standalone and Tendered · repeat corridor movement choices.
- Updates the summary for permit timing, the fifth planning document, Movement Register use and route/permit comparison timing.
- Clears invoice-derived trade-context confirmation if the invoice is replaced or removed.

The Continue to Planning documents button currently validates Stage 2 and displays a handoff message. Stage 3 is not implemented yet.

The party and port extraction is tuned to the supplied one-page invoice layout. It is a prototype rule, not a general invoice parser. Validate it against more invoice formats before relying on it.


## Stage 2 · Commerce & movement · latest Figma layout

The Stage 2 screen follows the latest supplied MoRTH ODC screen reference.

- Trade context choices: Port / ICD arrival, OEM factory dispatch, Domestic.
- Inspection site choices: Port / terminal, Factory / OEM yard, Depot / dispatch point, Project site.
- Requires a specific site / leg detail entered by the Maker; it is not inferred from the invoice's port of delivery.
- Movement type: Standalone movement or Tendered · repeat corridor.
- Includes a full impact comparison for MoRTH permit timing, permit-to-route check, route survey / planning document reuse, crane / puller / trailer papers, loading / unloading inspection, and e-way bill / LR / challan.
- Highlights the selected movement-type column.
- Shows the Movement Register (4D) in the stage navigation only for tendered movement.
- Includes the note that changing movement type later resets dependent Stage 3 / 4 checks while retaining confirmed audit history.
- The Stage 2 screen is responsive and retains user choices when returning to Stage 1 in the same page session.

The exact project reference, corridor / route leg and inspection-site name are not available in the sample invoice. The prototype therefore leaves the site / leg entry to the Maker instead of filling in a fabricated destination.

The Continue to Planning documents action remains a placeholder until Stage 3 is implemented.


## Stage 1 · Cargo scope · Excel-first redesign (19 Dec 2026)

The Stage 1 screen has been rebuilt on the existing prototype branch to follow the approved Figma redesign direction. Stage 2 markup and the existing movement-choice screen are retained.

### Main flow
- Empty upload state with two visually equal, neutral document upload cards.
- Commercial invoice PDF is read locally with PDF.js. Invoice values are displayed separately from packing-list values, with page/source references.
- Packing list accepts PDF, XLSX, XLS and CSV. Spreadsheet parsing uses SheetJS in the browser.
- Multi-sheet workbooks show a worksheet selection screen.
- Excel column matching suggests field names and units; Maker confirms required dimension and weight mappings. Price / amount / value columns are ignored.
- Unit net weight is distinct from total net weight when both columns exist.
- Imported spreadsheet rows are displayed as received. A quantity greater than one is not expanded into fabricated individual packages; it is flagged for review.
- PDF packing lists skip worksheet selection and column matching and show detected grouped cargo lines.
- Declared totals are compared with sums calculated from source rows. Both declared and calculated values remain visible.
- Review warnings and hard blocks are separate. Net weight greater than gross weight is a hard stop at package or total level.
- Source links open the local PDF preview and extracted page text, or the selected workbook sheet text.
- Upload and parsing happen in the browser. No document is sent to an external OCR service or third-party verification API.

### Validation against the supplied sample PDFs
The sample commercial invoice and packing list were inspected. The packing-list table contains four grouped cargo lines and a separate total row. The total row states 57 packages, 49,030 kg net weight, 50,000 kg gross weight and 98.20 CBM; the row totals add up to those values.

The invoice explicitly names the shipper/exporter, Incoterm CIF and named place NHAVA SHEVA (INNSA), invoice number/date, cargo descriptions and CNY 6,600,000 cargo value. It does not explicitly identify Buyer, Trade type or HSN code. The packing list does not provide length × breadth × height per package. The prototype therefore shows those fields as missing rather than treating the consignee / notify party as the buyer, guessing trade type, or inventing dimensions.

### Known limitations for this preview
- This is a client-side prototype, not a production document-processing service.
- PDFs require selectable text. Scanned/image-only PDFs need OCR, which is not included.
- Parsing is rule-based and tuned to the two supplied one-page sample PDFs. Other supplier layouts need further testing.
- Excel mapping is performed for the current upload. Remembering confirmed mapping layouts for a client across future uploads is not persisted yet.
- The prototype keeps grouped quantity rows intact. Whether and how grouped quantity is expanded into individual package records must be confirmed with the stakeholder.
- The screen shows package rows as a review table; production edit/correction permissions and audit behaviour still need product confirmation.
- Draft saving and Stage 3 navigation are not connected. Stage 2 still validates its existing selections and shows the hand-off placeholder.
- No external data verification or OCR service is called. Extracted means read from the supplied document, not independently verified.
