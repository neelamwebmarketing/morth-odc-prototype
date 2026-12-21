const {
  ServicePrincipalCredentials,
  PDFServices,
  MimeType,
  ExtractPDFParams,
  ExtractElementType,
  ExtractPDFJob,
  ExtractPDFResult,
  ExtractRenditionsElementType,
  TableStructureType
} = require("@adobe/pdfservices-node-sdk");
const AdmZip = require("adm-zip");
const { Readable } = require("node:stream");

const MAX_FILE_BYTES = 4 * 1024 * 1024;

module.exports.config = {
  api: { bodyParser: false },
  maxDuration: 60
};

function readRequestBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_FILE_BYTES) {
        tooLarge = true;
        reject(new Error("FILE_TOO_LARGE"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!tooLarge) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function extractTablesFromStructuredElements(elements) {
  const grouped = new Map();

  for (const element of elements || []) {
    const path = String(element && element.Path || "");
    const rowMatch = path.match(/\/TR(?:\[(\d+)\])?/i);
    const cellMatch = path.match(/\/(?:TD|TH)(?:\[(\d+)\])?/i);
    if (!rowMatch || !cellMatch) continue;

    const attributes = element.attributes || {};
    const rowValue = Number.isInteger(attributes.RowIndex) ? attributes.RowIndex :
      (rowMatch[1] != null ? Number(rowMatch[1]) : NaN);
    const colValue = Number.isInteger(attributes.ColIndex) ? attributes.ColIndex :
      (cellMatch[1] != null ? Number(cellMatch[1]) : NaN);
    if (!Number.isInteger(rowValue) || rowValue < 0 || !Number.isInteger(colValue) || colValue < 0) continue;

    const tablePath = path.slice(0, rowMatch.index);
    const page = Number.isInteger(element.Page) ? element.Page + 1 : 1;
    const key = page + "|" + tablePath;
    if (!grouped.has(key)) grouped.set(key, { page, path: tablePath, cells: new Map() });

    const table = grouped.get(key);
    const cellKey = rowValue + "|" + colValue;
    const text = typeof element.Text === "string" ? element.Text.replace(/\s+/g, " ").trim() : "";
    if (!table.cells.has(cellKey)) table.cells.set(cellKey, []);
    if (text) table.cells.get(cellKey).push(text);
  }

  return Array.from(grouped.values()).map((table, index) => {
    let maxRow = -1;
    let maxCol = -1;
    for (const key of table.cells.keys()) {
      const parts = key.split("|").map(Number);
      maxRow = Math.max(maxRow, parts[0]);
      maxCol = Math.max(maxCol, parts[1]);
    }
    const rows = Array.from({ length: maxRow + 1 }, () => Array(maxCol + 1).fill(""));
    for (const [key, values] of table.cells.entries()) {
      const [row, col] = key.split("|").map(Number);
      rows[row][col] = values.join(" ").replace(/\s+/g, " ").trim();
    }
    return { name: "structured-table-" + (index + 1), page: table.page, rows, source: "structuredData.json" };
  }).filter((table) => table.rows.some((row) => row.some((cell) => cell)));
}
function getSafeError(error) {
  const message = String(error && error.message ? error.message : error || "");
  if (message === "FILE_TOO_LARGE") {
    return { status: 413, message: "This PDF is larger than the 4 MB prototype upload limit. Please use a smaller PDF for this test." };
  }
  if (/credential|client.?id|client.?secret|unauthorized|forbidden|authentication/i.test(message)) {
    return { status: 503, message: "Adobe authentication failed. Check the PDF Services credentials configured for the Preview deployment." };
  }
  if (/timeout|timed out/i.test(message)) {
    return { status: 504, message: "Adobe did not finish extracting this PDF in time. Please try the document again." };
  }
  if (/protected|password|encrypted/i.test(message)) {
    return { status: 422, message: "This PDF is password-protected or restricted. Upload an unlocked copy." };
  }
  if (/corrupt|malformed|bad pdf|file type/i.test(message)) {
    return { status: 422, message: "Adobe could not read this PDF. Check that it opens correctly and upload it again." };
  }
  return { status: 502, message: "Adobe could not extract this PDF. Please try again or check the document manually." };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST to submit a PDF." });
  }

  if (!String(req.headers["content-type"] || "").toLowerCase().includes("application/pdf")) {
    return res.status(415).json({ error: "Upload a PDF using the application/pdf content type." });
  }

  const clientId = process.env.PDF_SERVICES_CLIENT_ID;
  const clientSecret = process.env.PDF_SERVICES_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return res.status(503).json({
      error: "Adobe PDF Services is not configured for this deployment. Check the Preview environment variables."
    });
  }

  let inputBuffer;
  try {
    inputBuffer = await readRequestBuffer(req);
    if (!inputBuffer || inputBuffer.length < 8 || inputBuffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      return res.status(400).json({ error: "The uploaded file is not a valid PDF." });
    }

    const credentials = new ServicePrincipalCredentials({ clientId, clientSecret });
    const pdfServices = new PDFServices({ credentials });
    const inputAsset = await pdfServices.upload({
      readStream: Readable.from([inputBuffer]),
      mimeType: MimeType.PDF
    });

    const params = new ExtractPDFParams({
      elementsToExtract: [ExtractElementType.TEXT, ExtractElementType.TABLES],
      elementsToExtractRenditions: [ExtractRenditionsElementType.TABLES],
      tableStructureType: TableStructureType.CSV
    });
    const job = new ExtractPDFJob({ inputAsset, params });
    const pollingURL = await pdfServices.submit({ job });
    const result = await pdfServices.getJobResult({
      pollingURL,
      resultType: ExtractPDFResult
    });

    const resultAsset = result && result.result && result.result.resource;
    if (!resultAsset) throw new Error("Adobe returned no extraction result.");
    const outputAsset = await pdfServices.getContent({ asset: resultAsset });
    const zipBuffer = await streamToBuffer(outputAsset.readStream);
    const zip = new AdmZip(zipBuffer);
    const jsonEntry = zip.getEntry("structuredData.json") ||
      zip.getEntries().find((entry) => /(^|\/)structuredData\.json$/i.test(entry.entryName));

    if (!jsonEntry) throw new Error("Adobe's extraction result did not contain structuredData.json.");
    const structured = JSON.parse(zip.readAsText(jsonEntry.entryName));
    const elements = Array.isArray(structured.elements) ? structured.elements : [];
    const pages = Array.isArray(structured.pages) ? structured.pages : [];
    const structuredTables = extractTablesFromStructuredElements(elements);
    const csvEntries = zip.getEntries().filter((entry) => {
      const parts = entry.entryName.toLowerCase().split("/");
      return !entry.isDirectory && parts.includes("tables") && entry.entryName.toLowerCase().endsWith(".csv");
    });

    const csvTables = csvEntries.map((entry, index) => {
      const rawCsv = zip.readAsText(entry.entryName);
      return {
        name: entry.entryName.split("/").pop(),
        page: 1,
        csv: rawCsv,
        source: "CSV rendition"
      };
    });

    // Prefer the structured JSON cell coordinates. CSV rendition remains a fallback.
    const tables = structuredTables.length ? structuredTables : csvTables;
    const tableDiagnostics = tables.map((table) => ({
      page: table.page,
      source: table.source || "unknown",
      rowCount: Array.isArray(table.rows) ? table.rows.length : String(table.csv || "").split(/[\\r\\n]+/).filter(Boolean).length,
      columnCounts: Array.isArray(table.rows) ? table.rows.slice(0, 8).map((row) => row.length) : []
    }));

    if (!elements.some((element) => typeof element.Text === "string" && element.Text.trim()) && tables.length === 0) {
      return res.status(422).json({ error: "Adobe could not find readable text or tables in this PDF." });
    }

    // Log counts only. Never log extracted document contents or credentials.
    console.info("Adobe PDF extraction summary " + JSON.stringify({
      pageCount: Number(structured.extended_metadata && structured.extended_metadata.page_count) || pages.length,
      textElementCount: elements.filter((element) => typeof element.Text === "string" && element.Text.trim()).length,
      tableCellElementCount: elements.filter((element) => {
        const path = String(element.Path || "");
        return path.includes("/TD") || path.includes("/TH");
      }).length,
      structuredTableCount: structuredTables.length,
      returnedTableCount: tables.length,
      tableDiagnostics
    }));

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      provider: "Adobe PDF Extract",
      pageCount: Number(structured.extended_metadata && structured.extended_metadata.page_count) || pages.length,
      elements,
      pages,
      tables
    });
  } catch (error) {
    console.error("Adobe PDF extraction failed:", error && error.code ? error.code : "SDK_ERROR");
    const safe = getSafeError(error);
    return res.status(safe.status).json({ error: safe.message });
  } finally {
    inputBuffer = null;
  }
};
