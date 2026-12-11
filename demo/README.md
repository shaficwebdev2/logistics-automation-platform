# Client demo guide

This is a script for showing logistics-intake to a real client. Read it once, do the dry run, then present.
Everything in `demo/documents/` is fictional (companies, numbers, container and B/L references) and each page says so in its footer.

## Before the meeting

1. **Dry run on the exact device you will present from.** Start the app, upload all five files, wait until none say "Reading…", and click through each one. The photo (file 5) is read with OCR and is the slow one on a phone. Upload it first, or do it before the client arrives. While you click through, note the bar at the bottom of the review screen: **Next issue** (or the **N** key) jumps to whatever still needs a person, and **Approve** lives there too.
2. **Start with an empty data folder** so the client sees only the demo files:

        DATA_DIR=/some/empty/folder npm start

3. **Open demo mode is for your own screen only.** With no users the app has no sign-in and listens on this machine only. If the client will use their own phone or laptop, create users first (`node scripts/users.js add …`, see the README) and use the sign-in screen as part of the show.
4. **Have the client's real documents in hand if you can.** Ask for about 10 (a mix of bills of lading, invoices and packing lists, including the ugliest ones) a few days ahead, and run them yourself first. What the app does with their paper is the only accuracy figure that matters. The numbers in the README were measured on public test data.

## The five documents

Upload all five at once (the app reads them one at a time in the background), then open them in this order.

| # | File | What it shows | What to point at |
|---|---|---|---|
| 1 | `1-bill-of-lading-clean.pdf` | The best case: a clean digital bill of lading. **Fast lane**, every field correct. | Click a field and the page highlights where it came from (the evidence). The two containers' weights add up to the printed total, so that field is *Verified* by a check, not just "found". Names and ports say *Please confirm*, because nothing can check a name independently. |
| 2 | `2-bill-of-lading-container-typo.pdf` | The same bill with one wrong digit in a container number (`CSQU3054384`; the check digit should be 3). | The app **does not trust it**: the container is flagged *Needs review* with the reason "expected 3". This is the point of the product: it catches the typo a tired person would miss. Correct it, then show the history. |
| 3 | `3-commercial-invoice.pdf` | Invoice number, date, seller, buyer, currency and total. | The total is **always** sent for review, on purpose, because nothing adds up the line items yet. Say so before the client asks. |
| 4 | `4-packing-list.pdf` | Packing list with net and gross weights per container and totals in boxes. | Gross weight reads the *Gross* column, not the Net one, and the 38,912 total reconciles with the rows (*Verified*). |
| 5 | `5-bill-of-lading-scan.png` | An image of bill 1 (a clean rendered image, **not** a real phone photo), read with OCR instead of a text layer. | Three values (vessel, voyage, place of delivery) are flagged for low OCR confidence, and the garbled text in place of delivery is visible. This is what images do to accuracy, and why the app asks a person instead of guessing. Say that real phone photos are usually worse than this one. |

Then do the whole loop once on file 1 or 4: **review, approve** (needs an approver), **export CSV**. Open the CSV in a spreadsheet and show that the approved fields are in it and that nothing unapproved is.

## What to say

- "A person approves every document. The app finds the values, shows where it found them, checks what can be checked, and flags the rest."
- "It would rather ask than guess. A flagged field is a feature."
- "Every correction and approval is recorded with who did it, and an approved record can't be changed."
- "This version handles one company, with manual upload. Email and WhatsApp intake, several client companies on one system, and customs output are the next stages, and we'd sequence them with you."
- "I measured it on public sample documents. I want to measure it on yours before I tell you a number."

## What not to say

- **Never say or imply the app submits anything to customs, or produces ASYCUDA XML.** It doesn't. V1 produces a CSV for download. The build manual is explicit: when XML exists, it is "generated and locally validated, ready for customer download", never "submitted" or "accepted". The official URA schema and samples have not been obtained, so no XML claim is possible yet.
- **No accuracy promise** ("99%", "never wrong"). The README table is for public data, and the bill-of-lading test set has been looked at too often to be an independent check.
- **No "scales to any volume" claim.** It is one process on one disk, built for a pilot.
- Don't call it "AI-powered" in a way that suggests it learns from their corrections. The extraction is rule-based, and nothing is trained on their data.

## Known weak spots (so you are not surprised live)

- Phone photos are the weakest input. Since v0.6.0, with ImageMagick installed, sideways, upside-down and slightly crooked photos are turned upright and read (on the synthetic stress pack, about 90% of fields right overall and about 75% on the worst "phone photo" case), but a real photo can still come out with flagged or missing fields. Ask for PDFs, or for photos taken flat in good light, held upright. **Check that `magick -version` (or `convert -version`) works on the device you present from**; if it doesn't, a sideways photo is only flagged ("take the photo again"), not fixed.
- Photos take longer to read than PDFs (a few seconds each on a laptop, longer on a phone). Upload them before the client arrives.
- If a photo you didn't expect comes out nearly empty, say what the notice on the screen says, and show the original next to it: "this is why the review step exists."
- `demo/stress/` holds 27 deliberately damaged photos of the sample documents (rebuilt with `node demo/source/make-stress-pack.js`). Use one or two live if the client asks "what about bad photos?", and say they are made-up damage, not their paper.
- Carrier names that are only a logo are not read.
- A file holding several documents is flagged, not split.
- A long file with no title (a contract, terms and conditions, an email saved as PDF) is **not guessed at**: it shows "Type not recognised" and a person chooses. That is intended.
- Documents of unsupported kinds (manifests, delivery orders, air waybills) are named as "not supported yet".
- If a client's document comes up wrong, don't fight it. Show the flag: "this is what the review step is for", then add the layout to your list.

## Questions to ask the client (Phase 0)

The build manual says not to guess these (§30 Phase 0 and §31). The demo is the best chance to get real answers:

1. **Which documents** do they receive per shipment, and which of them do they actually key in today? Can you see the last 10 shipments' paper?
2. **How is a shipment identified** (B/L number, a job number, container)? What is one shipment, and how are bills with several containers, or a master bill with house bills, handled?
3. **Where do documents arrive**: WhatsApp, email, shared drive, paper? Who sends them?
4. **What do they type the data into** (a spreadsheet, a clearing system)? Ask for the spreadsheet or the CSV layout they want; the current `csv-v1` is a fixed guess.
5. **Who is allowed to approve**, and who owns a document with missing information (who do you chase)?
6. **Time and error baseline**: minutes per shipment today, and what a typing mistake costs them.
7. **Customs**: do they need ASYCUDA XML? Who can get the official URA schema, code lists and a sample of accepted XML?
8. **Data**: are they comfortable with documents on your hosting? Where must data live? Who owns the privacy and legal review?
9. **Willingness to pay**, as a number they say aloud, not a yes.

Write the answers down the same day. They decide what is built next.

## Data rules for the demo

- Use only the fictional files, or the client's own documents **with their agreement**, and say where the data is kept.
- Real documents contain names, addresses and prices. Don't put them on a laptop or phone that isn't yours, and don't screenshot them.

## Clean up afterwards

Stop the server, then remove the demo data folder (the one you set as `DATA_DIR`, or `data/store` if you used the default). This is permanent. **Do not delete the whole `data/` folder**: `data/catalog.csv` lives in it.

If the client's real documents were loaded, take that folder's backup only if they agreed to you keeping one, and say so.

## If something goes wrong live

| Symptom | Likely cause | What to do |
|---|---|---|
| Documents stay on "Reading…" | OCR on a slow device | Wait. The screen refreshes on its own. Photos take longest. |
| A document shows "Could not read" | Password-protected or damaged file | The document page says which. Move on. |
| A field is wrong and *not* flagged | A genuine miss | Correct it on screen and say plainly that this is why a person approves. Note the layout. |
| Page is blank / server stopped | Process died | Restart `npm start`: anything received is read again. |
