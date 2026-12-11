'use strict';
// Regenerates demo/documents/ from scratch. DEVELOPMENT ONLY: it needs Playwright with Chromium, which the
// app itself does not (the app has no npm packages). You do not need to run this to give a demo: the
// generated files are already in demo/documents/. All companies and numbers are fictional.
//
//   node demo/source/make-demo-documents.js demo/documents
const { chromium } = require('playwright');
const path = require('path');
const out = process.argv[2] || path.join(__dirname, '..', 'documents');

const css = `
body{font-family:Arial,Helvetica,sans-serif;font-size:11px;margin:0;padding:28px;color:#111}
h1{font-size:20px;margin:0 0 2px} .sub{color:#444;margin-bottom:10px}
table{border-collapse:collapse;width:100%} td,th{border:1px solid #333;padding:5px 7px;vertical-align:top;text-align:left}
.l{font-size:8.5px;text-transform:uppercase;color:#444;display:block;margin-bottom:3px}
th{background:#eee;font-size:10px}
.foot{margin-top:18px;font-size:8px;color:#777;text-align:center}`;
const foot = '<p class="foot">SAMPLE DOCUMENT FOR DEMONSTRATION. Fictional companies and data.</p>';

const billOfLading = (firstContainer) => `<style>${css}</style>
<h1>BILL OF LADING</h1><div class="sub">Lakeshore Ocean Lines — Combined Transport Bill of Lading</div>
<table>
<tr><td style="width:50%"><span class="l">Shipper</span>Kampala Coffee Exporters Ltd<br>Plot 14 Industrial Area<br>Kampala, Uganda</td>
<td><span class="l">B/L No.</span>LSOL2026MBA04517<br><br><span class="l">Booking Reference</span>BKG88213047</td></tr>
<tr><td><span class="l">Consignee</span>Hamburg Roasting GmbH<br>Speicherstadt 7<br>20457 Hamburg, Germany</td>
<td><span class="l">Notify Party</span>Nordic Freight Agents<br>Hafenstrasse 22<br>20457 Hamburg</td></tr>
<tr><td><span class="l">Vessel / Voyage</span>MV LAKE VICTORIA / 026E</td><td><span class="l">Place of Receipt</span>Kampala ICD</td></tr>
<tr><td><span class="l">Port of Loading</span>Mombasa</td><td><span class="l">Port of Discharge</span>Hamburg</td></tr>
<tr><td><span class="l">Place of Delivery</span>Hamburg</td><td><span class="l">Date of Issue</span>12 March 2026</td></tr>
</table>
<table style="margin-top:8px"><tr><th>Container No.</th><th>Seal No.</th><th>No. of Packages</th><th>Description of Goods</th><th>Gross Weight</th></tr>
<tr><td>${firstContainer}</td><td>SL-100200</td><td>320 Bags</td><td>Green coffee beans, Arabica</td><td>19,200 KG</td></tr>
<tr><td>MSKU3881107</td><td>SL-100201</td><td>320 Bags</td><td>Green coffee beans, Arabica</td><td>19,200 KG</td></tr>
</table>
<table style="margin-top:8px"><tr><td><span class="l">Total Gross Weight</span>38,400 KG</td><td><span class="l">Shipped on board</span>14 March 2026</td></tr>
<tr><td colspan="2">Signed for and on behalf of the Carrier, Lakeshore Ocean Lines Ltd</td></tr></table>${foot}`;

const invoice = `<style>${css}</style>
<h1>COMMERCIAL INVOICE</h1>
<table style="margin-top:8px">
<tr><td><span class="l">Invoice No</span>INV-2026-0412</td><td><span class="l">Invoice Date</span>10 March 2026</td></tr>
<tr><td><span class="l">Seller</span>Kampala Coffee Exporters Ltd<br>Plot 14 Industrial Area, Kampala</td><td><span class="l">Buyer</span>Hamburg Roasting GmbH<br>Speicherstadt 7, Hamburg</td></tr></table>
<table style="margin-top:8px"><tr><th>Description</th><th>Qty</th><th>Unit Price</th><th>Amount</th></tr>
<tr><td>Green coffee beans, Arabica, 60kg bags</td><td>640</td><td>USD 310.00</td><td>USD 198,400.00</td></tr></table>
<p style="text-align:right;margin-top:12px"><b>Total Amount Due: USD 198,400.00</b></p>
<p>Payment terms: 30 days from invoice date.</p>${foot}`;

const packingList = `<style>${css}</style>
<h1>PACKING LIST</h1>
<table style="margin-top:8px"><tr><td><span class="l">Packing List No</span>PL-2026-0412</td><td><span class="l">Shipper</span>Kampala Coffee Exporters Ltd</td></tr>
<tr><td colspan="2"><span class="l">Consignee</span>Hamburg Roasting GmbH</td></tr></table>
<table style="margin-top:8px"><tr><th>Container</th><th>Packages</th><th>Net Weight</th><th>Gross Weight</th></tr>
<tr><td>CSQU3054383</td><td>320 Bags</td><td>19,200 KG</td><td>19,456 KG</td></tr>
<tr><td>MSKU3881107</td><td>320 Bags</td><td>19,200 KG</td><td>19,456 KG</td></tr></table>
<table style="margin-top:8px"><tr><td><span class="l">Total Packages</span>640</td><td><span class="l">Total Net Weight</span>38,400 KG</td><td><span class="l">Total Gross Weight</span>38,912 KG</td></tr></table>${foot}`;

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 800, height: 1000 }, deviceScaleFactor: 2 })).newPage();
  const files = [
    ['1-bill-of-lading-clean', billOfLading('CSQU3054383')],
    ['2-bill-of-lading-container-typo', billOfLading('CSQU3054384')], // wrong check digit on purpose (should end in 3)
    ['3-commercial-invoice', invoice],
    ['4-packing-list', packingList],
  ];
  for (const [name, html] of files) {
    await page.setContent(`<html><body>${html}</body></html>`);
    await page.pdf({ path: path.join(out, `${name}.pdf`), format: 'A4', printBackground: true });
    if (name === '1-bill-of-lading-clean') await page.screenshot({ path: path.join(out, '5-bill-of-lading-scan.png'), fullPage: true });
  }
  await browser.close();
})();
