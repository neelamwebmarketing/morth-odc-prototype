(function () {
  "use strict";

  var $ = function (selector, root) { return (root || document).querySelector(selector); };
  var DOCS = {
    inv: { id: "inv", label: "Commercial invoice", short: "Invoice", add: "Add the commercial invoice", should: "Should show: seller, buyer, trade type, Incoterm, cargo, HSN code and cargo value.", status: "none", name: "", error: "", data: null, file: null, url: "", token: 0, fileType: "pdf" },
    pl: { id: "pl", label: "Packing list", short: "Packing list", add: "Add the packing list", should: "Should show: packages, size of each, net weight and gross weight.", status: "none", name: "", error: "", data: null, file: null, url: "", token: 0, fileType: null }
  };
  var selectedGrossSource = null;
  var draftGrossSource = null;
  var draftReason = "";
  var toastTimer = null;
  var stage2State = { tradeContext: null, tradeContextConfirmed: false, suggestedTradeContext: null, tradeManual: false, inspectionSite: null, siteName: "", sitePlace: null, destination: "", destPlace: null, movementType: "standalone" };

  // Every file the user adds, by its temporary address, so the work can be saved in this browser.
  var FILES = {}, FILE_IDS = new Map();
  function fileUrl(file) { var u = URL.createObjectURL(file); FILES[u] = file; return u; }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
    });
  }

  function showToast(message) {
    var toast = $("#toast");
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, 3600);
  }

  function isRead(doc) { return doc.status === "read" && !!doc.data; }
  function hasFile(doc) { return !!(doc && doc.file); }
  function bothFilesAttached() { return hasFile(DOCS.inv) && hasFile(DOCS.pl); }
  function bothRead() { return isRead(DOCS.inv) && isRead(DOCS.pl); }
  function anyAdded() { return hasFile(DOCS.inv) || hasFile(DOCS.pl); }
  function hasConflict() {
    var a = getField("inv", "grossWeight");
    var b = getField("pl", "grossWeight");
    return !!(a && b && Math.abs(a.number - b.number) > 0.001);
  }
  function conflictOpen() { return bothRead() && hasConflict() && !selectedGrossSource; }
  function allPages(doc) { return doc.data ? doc.data.pages : []; }

  function groupTextItems(items) {
    var lines = [];
    items.filter(function (item) { return item && typeof item.str === "string" && item.str.trim(); }).forEach(function (item) {
      var transform = item.transform || [];
      var x = Number(transform[4] || 0);
      var y = Number(transform[5] || 0);
      var line = lines.find(function (candidate) { return Math.abs(candidate.y - y) <= 2.5; });
      if (!line) {
        line = { y: y, parts: [] };
        lines.push(line);
      }
      line.parts.push({ x: x, width: Number(item.width || 0), text: item.str });
    });
    return lines.sort(function (a, b) { return b.y - a.y; }).map(function (line) {
      var parts = line.parts.sort(function (a, b) { return a.x - b.x; });
      var output = "";
      var previousEnd = null;
      parts.forEach(function (part) {
        var gap = previousEnd == null ? 0 : part.x - previousEnd;
        if (output && (gap > 2.5 || /\S$/.test(output))) output += " ";
        output += part.text;
        previousEnd = part.x + part.width;
      });
      return output.replace(/\s+/g, " ").trim();
    }).filter(Boolean);
  }

  function normalizeAdobeExtraction(payload) {
    var pageMeta = Array.isArray(payload.pages) ? payload.pages : [];
    var pageCount = Number(payload.pageCount) || pageMeta.length || 1;
    var pages = Array.from({ length: pageCount }, function (_, index) {
      return { number: index + 1, lines: [], text: "", items: [] };
    });
    var seen = Object.create(null);

    (payload.elements || []).forEach(function (element) {
      if (!element || typeof element.Text !== "string" || !element.Text.trim()) return;
      var pageIndex = Number.isInteger(element.Page) ? element.Page : 0;
      if (!pages[pageIndex]) return;
      var bounds = Array.isArray(element.Bounds)
        ? element.Bounds
        : (element.attributes && Array.isArray(element.attributes.BBox) ? element.attributes.BBox : null);
      var x = bounds ? Number(bounds[0]) : 0;
      var y = bounds ? Number(bounds[3]) : 0;
      var width = bounds ? Math.max(0, Number(bounds[2]) - Number(bounds[0])) : 0;
      var text = String(element.Text).replace(/\s+/g, " ").trim();
      var key = pageIndex + "|" + x.toFixed(1) + "|" + y.toFixed(1) + "|" + text;
      if (seen[key]) return;
      seen[key] = true;
      pages[pageIndex].items.push({
        text: text,
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        width: Number.isFinite(width) ? width : 0,
        path: element.Path || ""
      });
    });

    pages.forEach(function (page) {
      var pdfLikeItems = page.items.map(function (item) {
        return {
          str: item.text,
          width: item.width,
          transform: [1, 0, 0, 1, item.x, item.y]
        };
      });
      page.lines = groupTextItems(pdfLikeItems);
      page.text = page.lines.join("\n");
    });

    var fullText = pages.map(function (page) { return page.text; }).join("\n\n");
    var tables = Array.isArray(payload.tables) ? payload.tables.map(function (table) {
      return {
        name: table.name || "table.csv",
        page: Number(table.page) || 1,
        rows: Array.isArray(table.rows) ? table.rows : parseAdobeCsvRows(table.csv || "")
      };
    }) : [];
    var hasTableData = tables.some(function (table) { return Array.isArray(table.rows) && table.rows.length > 0; });
    if (!fullText.replace(/\s/g, "") && !hasTableData) {
      throw new Error("Adobe could not find readable text or table data in this PDF. Check the scan quality or upload a clearer copy.");
    }

    return {
      pages: pages,
      pageCount: pageCount,
      fullText: fullText,
      tables: tables,
      provider: payload.provider || "Adobe PDF Extract"
    };
  }

  async function readPdf(file) {
    var response, stop = new AbortController(), timer = setTimeout(function () { stop.abort(); }, 90000);
    try {
      response = await fetch("/api/extract-pdf", {
        method: "POST",
        signal: stop.signal,
        headers: { "Content-Type": "application/pdf" },
        body: file
      });
    } catch (error) {
      clearTimeout(timer);
      throw new Error(stop.signal.aborted ? "Reading took too long. Replace the file to try again." : "We could not reach the reading service. Check your connection, then replace the file to try again.");
    }

    var payload;
    try { payload = await response.json(); }
    catch (error) { throw new Error(stop.signal.aborted ? "Reading took too long. Replace the file to try again." : "The PDF extraction service returned an unreadable response."); }
    finally { clearTimeout(timer); }

    if (!response.ok) {
      throw new Error(payload && payload.error ? payload.error : "The PDF extraction service could not read this file.");
    }

    return normalizeAdobeExtraction(payload);
  }

  function cleanNumber(value) {
    if (value == null) return null;
    var cleaned = String(value).replace(/,/g, "").replace(/[^\d.-]/g, "");
    var number = Number(cleaned);
    return Number.isFinite(number) ? number : null;
  }

  function firstMatch(pages, regex) {
    for (var i = 0; i < pages.length; i++) {
      var text = String(pages[i].text || "").replace(/\s+/g, " ").trim();
      var match = text.match(regex);
      if (match) return { match: match, page: pages[i].number, line: text };
    }
    return null;
  }

  function findTotalLine(pages) {
    for (var i = 0; i < pages.length; i++) {
      var text = String(pages[i].text || "").replace(/\s+/g, " ").trim();
      var match = text.match(/\bTOTAL\b[\s\S]{0,90}?([\d,]+)\s+PACKAGES?\s+([\d,]+(?:\.\d{1,2})?)\s+([\d,]+(?:\.\d{1,2})?)\s+([\d,]+(?:\.\d{1,2})?)/i);
      if (match) return { match: match, page: pages[i].number, line: text };
    }
    return null;
  }

  function getPositionedClusters(page) {
    var clusters = [];
    (page.items || []).slice().sort(function (a, b) { return b.y - a.y; }).forEach(function (item) {
      var cluster = clusters.find(function (candidate) { return Math.abs(candidate.y - item.y) <= 4.5; });
      if (!cluster) { cluster = { y: item.y, items: [] }; clusters.push(cluster); }
      cluster.items.push(item);
      cluster.y = cluster.items.reduce(function (sum, part) { return sum + part.y; }, 0) / cluster.items.length;
    });
    clusters.forEach(function (cluster) { cluster.items.sort(function (a, b) { return a.x - b.x; }); });
    return clusters;
  }

  function parsePositionedTable(pages, documentType) {
    for (var p = 0; p < pages.length; p++) {
      var page = pages[p];
      var clusters = getPositionedClusters(page);
      var headerIndex = clusters.findIndex(function (cluster) {
        var text = cluster.items.map(function (item) { return item.text; }).join(" ");
        return /DESCRIPTION/i.test(text) && /GOODS/i.test(text) && /Quantity/i.test(text);
      });
      if (headerIndex < 0) continue;

      var header = clusters[headerIndex];
      var quantityHeader = header.items.find(function (item) { return /Quantity/i.test(item.text); });
      if (!quantityHeader) continue;
      var qtyX = quantityHeader.x;
      var nextHeader = header.items.filter(function (item) { return item.x > qtyX + 3; })
        .sort(function (a, b) { return a.x - b.x; })[0];
      var nextX = nextHeader ? nextHeader.x : qtyX + 80;
      var items = [];
      var total = null;

      clusters.slice(headerIndex + 1).forEach(function (cluster) {
        if (total) return; // nothing after the TOTAL row belongs to a cargo line
        var descParts = cluster.items.filter(function (item) { return item.x < qtyX - 3; });
        var qtyParts = cluster.items.filter(function (item) { return item.x >= qtyX - 3 && item.x < nextX - 3; });
        var numericParts = cluster.items.filter(function (item) { return item.x >= nextX - 3; })
          .map(function (item) { return { x: item.x, text: item.text, number: cleanNumber(item.text) }; })
          .filter(function (item) { return item.number != null; })
          .sort(function (a, b) { return a.x - b.x; });

        var description = descParts.map(function (item) { return item.text; }).join(" ").replace(/\s+/g, " ").trim();
        var quantityText = qtyParts.map(function (item) { return item.text; }).join(" ").replace(/\s+/g, " ").trim();

        if (/^TOTAL\b/i.test(description)) {
          var packageMatch = quantityText.match(/([\d,]+)\s+PACKAGES?\b/i) ||
            description.match(/([\d,]+)\s+PACKAGES?\b/i);
          if (packageMatch) {
            total = { page: page.number, packageCount: {
              value: packageMatch[1] + " packages", number: cleanNumber(packageMatch[1]), page: page.number
            }};
            if (documentType === "packing-list" && numericParts.length >= 3) {
              total.netWeight = { value: numericParts[0].text + " kg", number: numericParts[0].number, page: page.number };
              total.grossWeight = { value: numericParts[1].text + " kg", number: numericParts[1].number, page: page.number };
              total.volume = { value: numericParts[2].text + " CBM", number: numericParts[2].number, page: page.number, basis: "declared" };
            } else if (documentType === "invoice" && numericParts.length) {
              var amountPart = numericParts[numericParts.length - 1];
              total.cargoValue = { value: amountPart.text, number: amountPart.number, page: page.number };
            }
          }
          return;
        }

        var quantityMatch = quantityText.match(/^([\d,]+)\s*(UNITS?|SETS?|PKG|PACKAGES?|COPIES|PCS)\b/i);
        if (quantityMatch) {
          items.push({
            name: description,
            quantity: cleanNumber(quantityMatch[1]),
            unit: quantityMatch[2].toLowerCase(),
            page: page.number,
            values: numericParts.map(function (part) { return part.number; })
          });
        } else if (description && items.length) {
          items[items.length - 1].name = (items[items.length - 1].name + " " + description).replace(/\s+/g, " ").trim();
        }
      });

      return { page: page.number, items: items, total: total };
    }
    return { items: [], total: null };
  }


  function extractLineItems(pages, documentType) {
    var items = [];
    pages.forEach(function (page) {
      var pending = "";
      page.lines.forEach(function (line) {
        var text = String(line || "").replace(/\s+/g, " ").trim();
        if (!text || /^DESCRIPTION OF GOODS/i.test(text) || /^TOTAL\b/i.test(text) || /^TOTAL FULL CIF VALUE/i.test(text)) return;
        var match = text.match(/^(.+?)\s+([\d,]+)\s+(UNITS?|SETS?|PKG|PACKAGES?|COPIES|PCS)\b(?:\s+(.+))?$/i);
        if (match) {
          var name = (pending + " " + (match[1] || "")).replace(/\s+/g, " ").replace(/^[,; ]+|[,; ]+$/g, "").trim();
          pending = "";
          if (name) {
            items.push({
              name: name,
              quantity: cleanNumber(match[2]),
              unit: match[3].toLowerCase(),
              page: page.number
            });
          }
          if (match[4] && items.length) items[items.length - 1].name += " " + match[4].trim();
          return;
        }

        if (/^(UNIT PRICE|AMOUNT|VOLUME|DESCRIPTION OF GOODS|QUANTITY)/i.test(text)) return;
        if (items.length) {
          items[items.length - 1].name = (items[items.length - 1].name + " " + text).replace(/\s+/g, " ").trim();
        } else if (/[A-Za-z]/.test(text)) {
          pending = (pending + " " + text).replace(/\s+/g, " ").trim();
        }
      });
    });
    return items;
  }

  function extractDimensions(pages) {
    var found = firstMatch(pages, /\b(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(mm|cm|m)\b/i);
    if (!found) return null;
    return {
      value: found.match[1] + " × " + found.match[2] + " × " + found.match[3] + " " + found.match[4],
      page: found.page,
      numbers: [cleanNumber(found.match[1]), cleanNumber(found.match[2]), cleanNumber(found.match[3])],
      unit: found.match[4].toLowerCase()
    };
  }

  function extractLabeledBlock(text, label, stopPattern, stripPatterns) {
    var pattern = new RegExp(label + "\\s*([\\s\\S]*?)(?=" + stopPattern + "|$)", "i");
    var match = text.match(pattern);
    if (!match) return null;
    var value = match[1];
    (stripPatterns || []).forEach(function (stripPattern) { value = value.replace(stripPattern, " "); });
    value = value.replace(/\s+/g, " ").replace(/^[:;,. \t]+|[:;,. \t]+$/g, "").trim();
    return value || null;
  }

  function joinPositionedWords(items) {
    return items.slice().sort(function (a, b) { return b.y - a.y || a.x - b.x; })
      .map(function (item) { return item.text; }).join(" ")
      .replace(/\s+/g, " ").replace(/[, ]+$/g, "").trim();
  }

  function extractInvoicePartiesFromLayout(data) {
    var page = data.pages && data.pages[0];
    var items = page && page.items ? page.items : [];
    var label = items.find(function (item) {
      return /^Consignee:?$/i.test(item.text.trim()) && item.x < 100;
    });
    if (!label) return null;
    var words = items.filter(function (item) {
      return item.x < 280 && item.y < label.y - 2 && item.y > label.y - 58 &&
        !/^Consignee:?$/i.test(item.text.trim());
    });
    return joinPositionedWords(words) || null;
  }

  function extractPortRouteFromLayout(data) {
    var page = data.pages && data.pages[0];
    var items = page && page.items ? page.items : [];
    if (!items.length) return { portLoading: null, placeDelivery: null };

    var loadingLabel = items.find(function (item) {
      return /^Loading:?$/i.test(item.text.trim()) && item.x < 100;
    });
    var deliveryLabel = items.find(function (item) {
      return /Delivery:?$/i.test(item.text.trim()) && item.x >= 130 && item.x < 260;
    });

    var left = loadingLabel ? items.filter(function (item) {
      return item.x < 120 && item.y < loadingLabel.y - 2 && item.y > loadingLabel.y - 38 &&
        !/^(Port|of|Loading:?)$/i.test(item.text.trim());
    }) : [];

    var right = deliveryLabel ? items.filter(function (item) {
      return item.x >= 130 && item.x < 260 && item.y < deliveryLabel.y - 2 &&
        item.y > deliveryLabel.y - 62 && !/^(Place|of|Delivery:?)$/i.test(item.text.trim());
    }) : [];

    return {
      portLoading: joinPositionedWords(left) || null,
      placeDelivery: joinPositionedWords(right) || null
    };
  }

  function extractInvoiceMeta(data) {
    var text = data.fullText || "";
    var consignee = extractInvoicePartiesFromLayout(data);
    var notifyParty = extractLabeledBlock(text, "NOTIFY PARTY:", "Port of Loading:|Vessel & Voyage:", [/Incoterms:[\s\S]*$/i, /Booking No\.[\s\S]*$/i, /B\/L No\.[\s\S]*$/i]);
    var route = extractPortRouteFromLayout(data);
    var incoterms = firstMatch(data.pages, /\bIncoterms?\s*:\s*([A-Z]{3}[^\n]*)/i);
    return {
      consignee: consignee,
      notifyParty: notifyParty,
      portLoading: route.portLoading,
      placeDelivery: route.placeDelivery,
      incoterms: incoterms ? incoterms.match[1].trim() : null
    };
  }

  function extractInvoice(data) {
    var pages = data.pages;
    var text = data.fullText || "";
    var currencyMatch = text.match(/\b(?:AMOUNT|UNIT PRICE)\s*\(([A-Z]{3})\)/i);
    var currency = currencyMatch ? currencyMatch[1].toUpperCase() : null;
    var total = firstMatch(pages, /\bTOTAL\s+FULL\s+CIF\s+VALUE\s*:?\s*([\d,]+)\s+PACKAGES?\s+([\d,]+(?:\.\d{1,2})?)/i);
    var packageMatch = total ? total.match : null;
    var items = extractLineItems(pages, "invoice");
    var hsn = firstMatch(pages, /\b(?:HSN|HS CODE|H\.S\. CODE)\s*[:#-]?\s*([A-Z0-9.-]+)/i);
    var dimensions = extractDimensions(pages);
    var gross = firstMatch(pages, /\b(?:TOTAL\s+)?(?:GROSS\s+WEIGHT|TOTAL\s+G\.?W\.?T\.?)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)\s*(KG|KGS|T|TONNES?)\b/i);
    return {
      type: "invoice",
      meta: extractInvoiceMeta(data),
      items: items,
      cargoDescription: items.length ? items.map(function (item) { return item.name; }).join("; ") : null,
      cargoValue: total ? {
        value: (currency ? currency + " " : "") + total.match[2],
        number: cleanNumber(total.match[2]),
        currency: currency,
        page: total.page
      } : null,
      hsnCode: hsn ? { value: hsn.match[1], page: hsn.page } : null,
      packageCount: total ? { value: total.match[1] + " packages", number: cleanNumber(total.match[1]), page: total.page } : null,
      grossWeight: gross ? {
        value: gross.match[1] + " " + gross.match[2],
        number: /^(kg|kgs)$/i.test(gross.match[2]) ? cleanNumber(gross.match[1]) : cleanNumber(gross.match[1]) * 1000,
        page: gross.page
      } : null,
      dimensions: dimensions
    };
  }

  function extractPackingList(data) {
    var pages = data.pages;
    var total = findTotalLine(pages);
    var items = extractLineItems(pages, "packing-list");
    var dimensions = extractDimensions(pages);
    var hsn = firstMatch(pages, /\b(?:HSN|HS CODE|H\.S\. CODE)\s*[:#-]?\s*([A-Z0-9.-]+)/i);
    return {
      type: "packing-list",
      items: items,
      cargoDescription: items.length ? items.map(function (item) { return item.name; }).join("; ") : null,
      packageCount: total ? { value: total.match[1] + " packages", number: cleanNumber(total.match[1]), page: total.page } : null,
      netWeight: total ? { value: total.match[2] + " kg", number: cleanNumber(total.match[2]), page: total.page } : null,
      grossWeight: total ? { value: total.match[3] + " kg", number: cleanNumber(total.match[3]), page: total.page } : null,
      volume: total ? { value: total.match[4] + " CBM", number: cleanNumber(total.match[4]), page: total.page, basis: "declared" } : null,
      dimensions: dimensions,
      hsnCode: hsn ? { value: hsn.match[1], page: hsn.page } : null
    };
  }

  function parseDocument(type, raw) {
    return type === "inv" ? extractInvoice(raw) : extractPackingList(raw);
  }

  var s1 = {
    screen: "upload", workbook: null, sheetName: "", sheetRows: [], headerRowIndex: 0,
    columns: [], mapping: [], reviewAcknowledged: false, reviewIssuesExtra: [], totalsChoice: {},
    parsing: false, parseToken: 0
  };

  function cleanText(v) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim(); }
  function num(v) {
    if (v == null || v === "") return null;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    var s = String(v).replace(/,/g, "").replace(/[^\d.-]/g, "");
    if (!s) return null;
    var n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  function fmt(v, digits) {
    if (v == null || !Number.isFinite(Number(v))) return "—";
    return new Intl.NumberFormat("en-IN", { maximumFractionDigits: digits == null ? 2 : digits }).format(Number(v));
  }
  // Only the page or row. The card title already names the document.
  function sourceText(key, page, row, sheet) {
    if (key === "inv" || DOCS.pl.fileType === "pdf") return "p." + (page || 1);
    return row ? (typeof row === "string" ? row : "row " + row) : "sheet " + (sheet || s1.sheetName || "1");
  }
  function sourceAria(key, label) { return ' aria-label="' + escapeHtml("Open " + (DOCS[key].name || DOCS[key].label) + ", " + label.replace(/^p\./, "page ")) + '"'; }
  function sourceHTML(key, page, row, sheet) {
    if (!isRead(DOCS[key])) return "—";
    var label = sourceText(key, page, row, sheet);
    return DOCS[key].fileType === "pdf"
      ? '<button class="srclink" type="button" data-source="' + key + '" data-page="' + (page || 1) + '">' + escapeHtml(label) + '</button>'
      : '<span class="s1-source-text">' + escapeHtml(label) + '</span>';
  }
  function pill(kind, label) { return '<span class="pill ' + kind + '"><i></i>' + escapeHtml(label) + '</span>'; }

  function getPosBlock(raw, startRegex, endRegex, maxX) {
    var page = raw.pages && raw.pages[0];
    if (!page || !page.items) return null;
    var clusters = getPositionedClusters(page);
    var startIndex = clusters.findIndex(function (cluster) {
      return startRegex.test(cluster.items.map(function (item) { return item.text; }).join(" "));
    });
    var endIndex = clusters.findIndex(function (cluster) {
      return endRegex.test(cluster.items.map(function (item) { return item.text; }).join(" "));
    });
    if (startIndex < 0 || endIndex <= startIndex) return null;
    var words = [];
    clusters.slice(startIndex + 1, endIndex).forEach(function (cluster) {
      cluster.items.forEach(function (item) {
        if (item.x < maxX) words.push(item);
      });
    });
    var value = joinPositionedWords(words);
    return value ? { value: value, page: page.number } : null;
  }
  function invoiceDetails(raw, parsed) {
    var text = raw.fullText || "";
    var seller = getPosBlock(raw, /^(Shipper\s*\/\s*Exporter|Seller|Exporter|Supplier):?$/i, /^Consignee:?$/i, 270);
    if (!seller) {
      var mSeller = firstMatch(raw.pages, /(?:Shipper\s*\/\s*Exporter|Seller|Exporter|Supplier)\s*:\s*([^\n]+)/i);
      if (mSeller) seller = { value: mSeller.match[1], page: mSeller.page };
    }
    var buyerMatch = firstMatch(raw.pages, /^(?:Buyer|Importer|Purchaser|Bill\s*to|Sold\s*to)\s*[:\-]?\s*([A-Z0-9][^\n]+)/im);
    if (!buyerMatch) buyerMatch = firstMatch(raw.pages, /(?:^|\s)(?:Buyer|Importer|Purchaser|Bill\s*to|Sold\s*to)\s*:\s*([A-Z0-9][^\n]+)/i);
    var buyer = buyerMatch ? { value: cleanText(buyerMatch.match[1]), page: buyerMatch.page } : null;
    // A party name must stop where the next printed label starts, so it never swallows the lines after it.
    var NEXT_LABEL = /\s+(?:Buyer|Importer|Purchaser|Consignee|Notify|Nature\s+of\s+transaction|Trade\s+type|Terms\s+of\s+(?:delivery|sale)|Delivery\s+terms?|Incoterms?|HSN|HS\s*CODE|Invoice\s*(?:No|Number|#)|Date|Description\s+of\s+Goods|TOTAL)\b[\s\S]*$/i;
    [seller, buyer].forEach(function (party) { if (party && party.value) party.value = cleanText(String(party.value).replace(NEXT_LABEL, "")); });
    var tradeMatch = firstMatch(raw.pages, /\b(?:Trade\s*type|Nature\s*of\s*transaction)\s*[:\-]?\s*(Import|Export|Inland)\b/i);
    var tradeType = tradeMatch ? { value: tradeMatch.match[1][0].toUpperCase() + tradeMatch.match[1].slice(1).toLowerCase(), page: tradeMatch.page } : null;

    var incoterm = null;
    var INCO_LABEL = "(?:Incoterms?(?:\\s*20\\d\\d)?|Terms\\s+of\\s+(?:delivery|sale)|Delivery\\s+terms?|Trade\\s+terms?)";
    var INCO_CODE = "(?:EXW|FCA|FOB|CFR|CIF|CPT|CIP|DAP|DPU|DDP|C&F|DAT)";
    var incoLineRe = new RegExp("\\b" + INCO_LABEL + "\\s*[:\\-]\\s*(" + INCO_CODE + "\\b(?:\\s+[A-Z0-9][A-Z0-9 ,()\\/.-]{0,42})?)", "i");
    (raw.pages || []).some(function (page) {
      return (page.lines || []).some(function (line) {
        var match = line.match(incoLineRe);
        if (match) { incoterm = { value: cleanText(match[1]), page: page.number }; return true; }
        return false;
      });
    });
    if (!incoterm) {
      var incMatch = text.match(incoLineRe);
      if (incMatch) incoterm = { value: cleanText(incMatch[1]), page: 1 };
    }
    var code = null, namedPlace = null;
    if (incoterm) {
      var cm = incoterm.value.match(/^(EXW|FCA|FOB|CFR|CIF|CPT|CIP|DAP|DPU|DDP|C&F|DAT)\b/i);
      if (cm) {
        code = { value: cm[1].toUpperCase(), page: incoterm.page };
        var place = cleanText(incoterm.value.slice(cm[0].length));
        if (place) namedPlace = { value: place, page: incoterm.page };
      }
    }
    // An invoice number must contain a digit, so a heading such as "INVOICE" is never taken as the number.
    var invoiceNo = text.match(/\bInvoice\s*(?:No\.?|Number|#)\s*[:\-]?\s*([A-Z0-9][A-Z0-9\/-]*\d[A-Z0-9\/-]*)/i);
    invoiceNo = invoiceNo ? [invoiceNo[1]] : text.match(/\b(?:PI|INV|CI)[A-Z0-9\/-]*\d[A-Z0-9\/-]*\b/i);
    var MONTHS = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
    var date = text.match(new RegExp("\\b" + MONTHS + "\\s+\\d{1,2}(?:st|nd|rd|th)?[,]?\\s+\\d{4}\\b", "i")) ||
      text.match(new RegExp("\\b\\d{1,2}(?:st|nd|rd|th)?[\\s-]+" + MONTHS + "[\\s,-]+\\d{4}\\b", "i")) ||
      text.match(/\b\d{1,2}[\/.-]\d{1,2}[\/.-]\d{4}\b/);
    var invoiceRef = invoiceNo || date ? { value: [invoiceNo && invoiceNo[0], date && date[0]].filter(Boolean).join(" · "), page: 1 } : null;
    var table = parsePositionedTable(raw.pages || [], "invoice");
    var items = table.items || [];
    var cargo = items.length ? { value: items.map(function (item) { return cleanText(item.name); }).filter(Boolean).join("; "), page: table.page || 1 } : null;
    if (!cargo) {
      var cargoMatch = text.match(/Description of Goods\s+([\s\S]{0,240}?)(?=\bTOTAL FULL CIF VALUE\b)/i);
      if (cargoMatch) cargo = { value: cleanText(cargoMatch[1]), page: 1 };
    }
    // An HSN code is 4 to 8 digits. Anything else (for example the next column heading) is not a code.
    var hsnMatch = firstMatch(raw.pages, /\b(?:HSN|HS\s*CODE|H\.S\.\s*CODE)(?:\s*\/\s*SAC)?\s*(?:code)?\s*[:#-]?\s*(\d[\d.\s]{2,12}\d)\b/i);
    if (hsnMatch) {
      var hsnDigits = hsnMatch.match[1].replace(/\D/g, "");
      if (hsnDigits.length < 4 || hsnDigits.length > 8) hsnMatch = null;
      else hsnMatch.match[1] = cleanText(hsnMatch.match[1]);
    }
    var currencyMatch = text.match(/\b(?:AMOUNT|UNIT PRICE)\s*\(([A-Z]{3})\)/i);
    var currency = currencyMatch ? currencyMatch[1].toUpperCase() : null;
    var cvSource = parsed.cargoValue || (table.total && table.total.cargoValue) || null;
    var cargoValue = cvSource ? {
      value: (currency ? currency + " " : "") + fmt(cvSource.number, 2),
      number: cvSource.number, currency: currency, page: cvSource.page || 1
    } : null;
    var weightMatch = text.match(/\b(?:GROSS\s+WEIGHT|G\.?W\.?T\.?)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)\s*(KG|KGS|T|TONNES?)\b/i);
    var invoiceWeightReference = weightMatch ? {
      value: weightMatch[1] + " " + weightMatch[2],
      number: /^(kg|kgs)$/i.test(weightMatch[2]) ? num(weightMatch[1]) : num(weightMatch[1]) * 1000,
      page: 1
    } : null;
    return {
      seller: seller, buyer: buyer, tradeType: tradeType, incoterm: code, namedPlace: namedPlace,
      cargoDescription: cargo, hsnCode: hsnMatch ? { value: hsnMatch.match[1], page: hsnMatch.page } : null,
      cargoValue: cargoValue, invoiceReference: invoiceRef, invoiceWeightReference: invoiceWeightReference, items: items
    };
  }

  function parseAdobeCsvRows(csvText) {
    var rows = [], row = [], field = "", quoted = false;
    var input = String(csvText || "");
    if (input.charCodeAt(0) === 0xFEFF) input = input.slice(1);
    for (var i = 0; i < input.length; i++) {
      var ch = input[i];
      if (quoted) {
        if (ch === '"' && input[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === ",") {
        row.push(field); field = "";
      } else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && input[i + 1] === "\n") i++;
        row.push(field); field = "";
        if (row.some(function (cell) { return String(cell).trim() !== ""; })) rows.push(row);
        row = [];
      } else {
        field += ch;
      }
    }
    row.push(field);
    if (row.some(function (cell) { return String(cell).trim() !== ""; })) rows.push(row);
    return rows;
  }

  function parsePackingListFromAdobeTables(raw) {
    var tables = raw && Array.isArray(raw.tables) ? raw.tables : [];
    for (var t = 0; t < tables.length; t++) {
      var table = tables[t];
      var rows = Array.isArray(table.rows) ? table.rows : parseAdobeCsvRows(table.csv);
      if (!rows.length) continue;

      var header = null;
      for (var r = 0; r < Math.min(rows.length, 18); r++) {
        var headerCells = (rows[r] || []).map(function (cell, column) {
          var previous = r > 0 ? cleanText((rows[r - 1] || [])[column]) : "";
          return cleanText(previous + " " + cleanText(cell)).toLowerCase();
        });
        var indexes = {
          description: headerCells.findIndex(function (cell) { return /description|goods|cargo|item/.test(cell); }),
          quantity: headerCells.findIndex(function (cell) { return /quantity|\bqty\b/.test(cell); }),
          unitNet: headerCells.findIndex(function (cell) { return /unit.*(n\.?\s*w|net|weight)|(n\.?\s*w|net|weight).*unit/.test(cell); }),
          net: headerCells.findIndex(function (cell) { return /total.*(n\.?\s*w|net)|(n\.?\s*w|net).*total/.test(cell); }),
          gross: headerCells.findIndex(function (cell) { return /total.*(g\.?\s*w|gross)|(g\.?\s*w|gross).*total/.test(cell); }),
          volume: headerCells.findIndex(function (cell) { return /volume|\bcbm\b/.test(cell); })
        };
        var score = Object.keys(indexes).filter(function (key) { return indexes[key] >= 0; }).length;
        if (indexes.description >= 0 && indexes.quantity >= 0 && score >= 4) {
          header = { index: r, columns: indexes, score: score };
          break;
        }
      }
      if (!header) continue;

      var items = [], total = null;
      rows.slice(header.index + 1).forEach(function (cells) {
        var col = header.columns;
        var description = cleanText(cells[col.description] || "").replace(/\s+/g, " ").trim();
        var quantityText = cleanText(cells[col.quantity] || "").replace(/\s+/g, " ").trim();
        var unitNetText = col.unitNet >= 0 ? cells[col.unitNet] : null;
        var netText = col.net >= 0 ? cells[col.net] : null;
        var grossText = col.gross >= 0 ? cells[col.gross] : null;
        var volumeText = col.volume >= 0 ? cells[col.volume] : null;
        var quantityMatch = quantityText.match(/^([\d,]+(?:\.\d+)?)\s*(UNITS?|SETS?|PKG|PACKAGES?|COPIES|PCS)?\b/i);
        var isTotal = /^TOTAL\b/i.test(description) || /^TOTAL\b/i.test(quantityText);
        if (isTotal) {
          var packageMatch = quantityText.match(/([\d,]+(?:\.\d+)?)\s+PACKAGES?/i) ||
            description.match(/([\d,]+(?:\.\d+)?)\s+PACKAGES?/i);
          total = {
            page: table.page || 1,
            packageCount: packageMatch ? num(packageMatch[1]) : null,
            netWeight: num(netText),
            grossWeight: num(grossText),
            volume: num(volumeText)
          };
          return;
        }
        if (quantityMatch && quantityMatch[2]) {
          items.push({
            name: description,
            quantity: num(quantityMatch[1]),
            unit: quantityMatch[2].toLowerCase(),
            unitNetWeight: num(unitNetText),
            netWeight: num(netText),
            grossWeight: num(grossText),
            volume: num(volumeText),
            page: table.page || 1
          });
        } else if (description && items.length) {
          items[items.length - 1].name = cleanText(items[items.length - 1].name + " " + description);
        }
      });
      if (items.length || total) return { page: table.page || 1, items: items, total: total };
    }
    return null;
  }

  function parsePackingListFromText(raw) {
    var pages = Array.isArray(raw && raw.pages) ? raw.pages : [];
    for (var p = 0; p < pages.length; p++) {
      var page = pages[p];
      var lines = (page.lines || String(page.text || "").split(/\r?\n/))
        .map(function (line) { return cleanText(line).replace(/\s+/g, " ").trim(); })
        .filter(Boolean);
      var headerIndex = lines.findIndex(function (line) {
        return /description/i.test(line) && /goods/i.test(line) && /quantity/i.test(line);
      });
      if (headerIndex < 0) continue;

      var items = [];
      var total = null;
      for (var i = headerIndex + 1; i < lines.length; i++) {
        var line = lines[i];
        var totalMatch = line.match(/^TOTAL\s+([\d,]+)\s+PACKAGES?\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)$/i);
        if (totalMatch) {
          total = {
            page: page.number || p + 1,
            packageCount: num(totalMatch[1]),
            netWeight: num(totalMatch[2]),
            grossWeight: num(totalMatch[3]),
            volume: num(totalMatch[4])
          };
          break;
        }

        var itemMatch = line.match(/^(.*?)\s+([\d,]+)\s+(UNITS?|SETS?|PKG|PACKAGES?|COPIES|PCS)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)$/i);
        if (itemMatch) {
          items.push({
            name: cleanText(itemMatch[1]),
            quantity: num(itemMatch[2]),
            unit: itemMatch[3].toLowerCase(),
            unitNetWeight: num(itemMatch[4]),
            netWeight: num(itemMatch[5]),
            grossWeight: num(itemMatch[6]),
            volume: num(itemMatch[7]),
            page: page.number || p + 1,
            row: i + 1
          });
          continue;
        }

        if (items.length && !/^TOTAL\b/i.test(line) && !/^(DESCRIPTION|GOODS|QUANTITY|UNIT N\.?W|TOTAL N\.?W|TOTAL G\.?W|VOLUME)\b/i.test(line)) {
          items[items.length - 1].name = cleanText(items[items.length - 1].name + " " + line);
        }
      }

      if (items.length && total) return { page: page.number || p + 1, items: items, total: total };
    }
    return null;
  }

  function parsePackingListPositioned(raw) {
    var adobeTable = parsePackingListFromAdobeTables(raw);
    var textTable = parsePackingListFromText(raw);

    // Prefer a text-line reconstruction when it identifies item weights and
    // the declared total. Some visually structured PDFs produce incomplete
    // cell mappings even though the extracted page text is fully readable.
    if (textTable && textTable.items.length && textTable.total &&
        textTable.total.packageCount != null && textTable.total.netWeight != null &&
        textTable.total.grossWeight != null && textTable.total.volume != null) {
      return textTable;
    }
    if (adobeTable && (adobeTable.items.length || adobeTable.total)) return adobeTable;
    if (textTable && textTable.items.length) return textTable;
    var pages = raw.pages || [];
    for (var p = 0; p < pages.length; p++) {
      var page = pages[p];
      var clusters = getPositionedClusters(page);
      var hi = clusters.findIndex(function (c) {
        var t = c.items.map(function (i) { return i.text; }).join(" ");
        return /DESCRIPTION/i.test(t) && /GOODS/i.test(t) && /Quantity/i.test(t);
      });
      if (hi < 0) continue;
      var head = clusters[hi];
      var qh = head.items.find(function (i) { return /Quantity/i.test(i.text); });
      if (!qh) continue;
      var qtyX = qh.x;
      var totals = head.items.filter(function (i) { return /^Total$/i.test(i.text.trim()); }).sort(function (a, b) { return a.x - b.x; });
      var uh = head.items.find(function (i) { return /^UNIT$/i.test(i.text.trim()) || /UNIT\\s+N\\.?W\\.?T/i.test(i.text); });
      var nh = head.items.find(function (i) { return /VOLUME/i.test(i.text); });
      var unitX = uh ? uh.x : qtyX + 70;
      var netX = totals[0] ? totals[0].x : unitX + 90;
      var grossX = totals[1] ? totals[1].x : netX + 90;
      var volumeX = nh ? nh.x : grossX + 90;
      var items = [], total = null;

      clusters.slice(hi + 1).forEach(function (c) {
        var description = c.items.filter(function (i) { return i.x < qtyX - 3; }).map(function (i) { return i.text; }).join(" ").replace(/\\s+/g, " ").trim();
        var quantityText = c.items.filter(function (i) { return i.x >= qtyX - 3 && i.x < unitX - 3; }).map(function (i) { return i.text; }).join(" ").replace(/\\s+/g, " ").trim();
        var unitNet = c.items.filter(function (i) { return i.x >= unitX - 3 && i.x < netX - 3; }).map(function (i) { return i.text; }).join(" ").trim();
        var net = c.items.filter(function (i) { return i.x >= netX - 3 && i.x < grossX - 3; }).map(function (i) { return i.text; }).join(" ").trim();
        var gross = c.items.filter(function (i) { return i.x >= grossX - 3 && i.x < volumeX - 3; }).map(function (i) { return i.text; }).join(" ").trim();
        var volume = c.items.filter(function (i) { return i.x >= volumeX - 3; }).map(function (i) { return i.text; }).join(" ").trim();
        if (/^TOTAL\\b/i.test(description)) {
          var pc = quantityText.match(/([\\d,]+)\\s+PACKAGES?/i);
          total = { page: page.number, packageCount: pc ? num(pc[1]) : null, netWeight: num(net), grossWeight: num(gross), volume: num(volume) };
          return;
        }
        var qm = quantityText.match(/^([\\d,]+)\\s*(UNITS?|SETS?|PKG|PACKAGES?|COPIES|PCS)\\b/i);
        if (qm) {
          items.push({
            name: description, quantity: num(qm[1]), unit: qm[2].toLowerCase(),
            unitNetWeight: num(unitNet), netWeight: num(net), grossWeight: num(gross), volume: num(volume), page: page.number
          });
        } else if (description && items.length) {
          items[items.length - 1].name = cleanText(items[items.length - 1].name + " " + description);
        }
      });
      return { page: page.number, items: items, total: total };
    }
    return { page: 1, items: [], total: null };
  }

  function enrichInvoice(parsed, raw) {
    parsed.fields = invoiceDetails(raw, parsed);
    parsed.items = parsed.fields.items || [];
    parsed.cargoDescription = parsed.fields.cargoDescription;
    parsed.meta = {
      seller: parsed.fields.seller, buyer: parsed.fields.buyer, tradeType: parsed.fields.tradeType,
      incoterms: parsed.fields.incoterm ? parsed.fields.incoterm.value : null,
      namedPlace: parsed.fields.namedPlace
    };
    parsed.invoiceWeightReference = parsed.fields.invoiceWeightReference;
    parsed.fieldCount = Object.keys(parsed.fields).filter(function (key) { return !!parsed.fields[key]; }).length;
    return parsed;
  }

  // ---- Per-package PDF packing lists (one row per package, e.g. PKG-01 ... PKG-14) ----
  function ppUnit(cell, kind) {
    var t = String(cell || "").toLowerCase();
    if (kind === "len") { var m = t.match(/\((mm|cm|m)\)|\b(mm|cm)\b/); return m ? (m[1] || m[2]) : ""; }
    var w = t.match(/\((kg|kgs|t|mt|tonnes?)\)|\b(kgs?)\b/);
    if (!w) return "";
    var u = (w[1] || w[2]);
    return /^kgs?$/.test(u) ? "kg" : "t";
  }
  function ppColumns(cells) {
    var c = cells.map(function (x) { return cleanText(x).replace(/\s+/g, " ").trim().toLowerCase(); });
    function find(re) { return c.findIndex(function (x) { return re.test(x); }); }
    var cols = {
      packageNo: find(/^(pkg|package)\.?\s*(no|number|#|id)\b|^(sr|s)\.?\s*no\b/),
      description: find(/description|goods|cargo|\bitem/),
      quantity: find(/^(qty|quantity)\b/),
      size: find(/dimension|l\s*[x\u00d7*]\s*w\s*[x\u00d7*]\s*h|^size\b/),
      length: find(/^(length|l)\b(?!\s*[x\u00d7*])/), width: find(/^(breadth|width|b|w)\b/), height: find(/^(height|ht|h)\b/),
      gross: find(/gross/), net: find(/\bnet\b|n\.?\s*wt/), volume: find(/volume|cbm/)
    };
    cols.units = {
      size: cols.size >= 0 ? ppUnit(c[cols.size], "len") : "",
      length: cols.length >= 0 ? ppUnit(c[cols.length], "len") : "", width: cols.width >= 0 ? ppUnit(c[cols.width], "len") : "", height: cols.height >= 0 ? ppUnit(c[cols.height], "len") : "",
      gross: cols.gross >= 0 ? ppUnit(c[cols.gross], "wt") : "", net: cols.net >= 0 ? ppUnit(c[cols.net], "wt") : ""
    };
    var hasSize = cols.size >= 0 || (cols.length >= 0 && cols.width >= 0 && cols.height >= 0);
    cols.ok = cols.packageNo >= 0 && (hasSize || cols.gross >= 0 || cols.net >= 0);
    cols.count = cells.length;
    return cols;
  }
  function ppBuildPackage(cells, cols, page) {
    var pkgNo = cleanText(cells[cols.packageNo] || "").replace(/\s+/g, " ").trim();
    if (!pkgNo) return null;
    var dims = null;
    if (cols.size >= 0) dims = parseCombinedDimensions(cells[cols.size], cols.units.size);
    else if (cols.length >= 0) dims = {
      lengthM: convertM(cells[cols.length], cols.units.length), widthM: convertM(cells[cols.width], cols.units.width), heightM: convertM(cells[cols.height], cols.units.height)
    };
    return {
      packageNo: pkgNo,
      description: cols.description >= 0 ? cleanText(cells[cols.description] || "").replace(/\s+/g, " ").trim() : "",
      itemQty: cols.quantity >= 0 ? num(cells[cols.quantity]) : null,
      lengthM: dims ? dims.lengthM : null, widthM: dims ? dims.widthM : null, heightM: dims ? dims.heightM : null,
      netKg: cols.net >= 0 ? convertKg(cells[cols.net], cols.units.net) : null,
      grossKg: cols.gross >= 0 ? convertKg(cells[cols.gross], cols.units.gross) : null,
      volumeM3: cols.volume >= 0 ? num(cells[cols.volume]) : null,
      page: page || 1, sourceRow: null
    };
  }
  function parsePackingListPerPackage(raw) {
    var tables = raw && Array.isArray(raw.tables) ? raw.tables : [];
    var packages = [], total = null, lastCols = null, firstPage = null;
    for (var t = 0; t < tables.length; t++) {
      var table = tables[t];
      var rows = Array.isArray(table.rows) ? table.rows : parseAdobeCsvRows(table.csv);
      if (!rows.length) continue;
      var cols = null, start = 0;
      for (var r = 0; r < Math.min(rows.length, 18) && !cols; r++) {
        var single = ppColumns(rows[r] || []);
        if (single.ok) { cols = single; start = r + 1; break; }
        if (r > 0) {
          var prevRow = rows[r - 1] || [];
          var merged = (rows[r] || []).map(function (cell, i) { return cleanText(prevRow[i]) + " " + cleanText(cell); });
          var m2 = ppColumns(merged);
          if (m2.ok) { cols = m2; start = r + 1; }
        }
      }
      if (!cols && lastCols && (rows[0] || []).length === lastCols.count) { cols = lastCols; start = 0; }
      if (!cols) continue;
      lastCols = cols;
      for (var i = start; i < rows.length; i++) {
        var cells = rows[i] || [];
        var lead = cells.map(cleanText).filter(Boolean).slice(0, 3);
        if (lead.some(function (x) { return /^(grand\s+)?total\b/i.test(x); })) {
          total = {
            page: table.page || 1, packageCount: null,
            netWeight: cols.net >= 0 ? convertKg(cells[cols.net], cols.units.net) : null,
            grossWeight: cols.gross >= 0 ? convertKg(cells[cols.gross], cols.units.gross) : null,
            volume: cols.volume >= 0 ? num(cells[cols.volume]) : null
          };
          continue;
        }
        var pk = ppBuildPackage(cells, cols, table.page || 1);
        if (pk && /\d/.test(pk.packageNo)) { packages.push(pk); if (firstPage == null) firstPage = pk.page; }
      }
    }
    if (packages.length) return { page: firstPage || 1, packages: packages, total: total };
    return parsePackingListPerPackageFromText(raw);
  }
  function parsePackingListPerPackageFromText(raw) {
    var pages = Array.isArray(raw && raw.pages) ? raw.pages : [];
    for (var p = 0; p < pages.length; p++) {
      var page = pages[p];
      var lines = (page.lines || String(page.text || "").split(/\r?\n/)).map(function (l) { return cleanText(l).replace(/\s+/g, " ").trim(); }).filter(Boolean);
      var hi = lines.findIndex(function (l) { return /\b(pkg|package)\.?\s*(no|number|#)/i.test(l) && /dimension|l\s*[x\u00d7*]\s*w/i.test(l); });
      if (hi < 0) continue;
      var region = lines.slice(Math.max(0, hi - 1), hi + 3).join(" ");
      var lenUnit = (region.match(/dimension[^()]{0,24}\((mm|cm|m)\)/i) || [])[1] || "";
      var wtM = region.match(/weight\s*\((kg|kgs|t|mt)\)/i) || region.match(/gross[^()]{0,20}\((kg|kgs|t|mt)\)/i);
      var wtUnit = wtM ? (/^kgs?$/i.test(wtM[1]) ? "kg" : "t") : "";
      var re = /\b((?:PKG|PACKAGE|PKGS?|CASE|CRATE|BOX|BUNDLE|PLT|PALLET|[A-Z]{1,4}-)[-\s]?\d+[A-Z]?)\s+(.+?)\s+(\d+(?:[.,]\d+)?)\s*[x\u00d7*]\s*(\d+(?:[.,]\d+)?)\s*[x\u00d7*]\s*(\d+(?:[.,]\d+)?)\s+([\d,]+(?:\.\d+)?)\b/i;
      var packages = [];
      for (var i = hi + 1; i < lines.length; i++) {
        var m = lines[i].match(re);
        if (!m) continue;
        var mid = m[2], qty = null, qm = mid.match(/^(.*?)\s+(\d+)$/);
        if (qm) { mid = qm[1]; qty = num(qm[2]); }
        packages.push({
          packageNo: m[1].replace(/\s+/g, " "), description: mid, itemQty: qty,
          lengthM: convertM(m[3].replace(",", "."), lenUnit), widthM: convertM(m[4].replace(",", "."), lenUnit), heightM: convertM(m[5].replace(",", "."), lenUnit),
          netKg: null, grossKg: convertKg(m[6], wtUnit), volumeM3: null, page: page.number || p + 1, sourceRow: null
        });
      }
      if (packages.length) return { page: page.number || p + 1, packages: packages, total: null };
    }
    return null;
  }
  function buildPerPackageData(raw, pp) {
    var pk = pp.packages, page = pp.page || 1, t = pp.total || {};
    var hasNet = pk.some(function (x) { return x.netKg != null; }), hasGross = pk.some(function (x) { return x.grossKg != null; });
    var net = hasNet ? pk.reduce(function (a, x) { return a + (x.netKg || 0); }, 0) : null;
    var gross = hasGross ? pk.reduce(function (a, x) { return a + (x.grossKg || 0); }, 0) : null;
    var declared = { packageCount: null, netWeight: t.netWeight != null ? t.netWeight : null, grossWeight: t.grossWeight != null ? t.grossWeight : null, volume: t.volume != null ? t.volume : null };
    var computed = { packageCount: pk.length, netWeight: net, grossWeight: gross, volume: null };
    var allDims = pk.every(function (x) { return x.lengthM != null && x.widthM != null && x.heightM != null; });
    var data = {
      type: "pdf", perPackage: true, pages: raw.pages, pageCount: raw.pageCount, items: [], packages: pk, cargoLines: [],
      dimensions: null,
      packageCount: { value: fmt(pk.length, 0) + " packages", number: pk.length, page: page, derived: true },
      netWeight: t.netWeight != null ? { value: fmt(t.netWeight, 2) + " kg", number: t.netWeight, page: t.page || page } : (net != null ? { value: fmt(net, 2) + " kg", number: net, page: page, derived: true } : null),
      grossWeight: t.grossWeight != null ? { value: fmt(t.grossWeight, 2) + " kg", number: t.grossWeight, page: t.page || page } : (gross != null ? { value: fmt(gross, 2) + " kg", number: gross, page: page, derived: true } : null),
      volume: null,
      declaredTotals: declared, computedTotals: computed, groupedQuantityReview: false,
      hardStops: pk.filter(function (x) { return x.netKg != null && x.grossKg != null && x.netKg > x.grossKg; }).map(function (x) { return x.packageNo + ": net weight is greater than gross weight."; })
    };
    data.fieldCount = [data.packageCount, data.netWeight, data.grossWeight, allDims].filter(Boolean).length;
    return data;
  }

  function derivePdfPacking(raw, fallback) {
    var perPackage = parsePackingListPerPackage(raw);
    if (perPackage && perPackage.packages.length) return buildPerPackageData(raw, perPackage);
    var layout = parsePackingListPositioned(raw);
    var total = layout.total || {};
    var items = layout.items || [];
    if (!items.length && fallback && fallback.items) {
      items = fallback.items.map(function (i) {
        return { name: i.name, quantity: i.quantity, unit: i.unit, unitNetWeight: null, netWeight: null, grossWeight: null, volume: null, page: i.page || 1 };
      });
    }
    var dimensions = null; // Only accept package-level dimensions when their row and source columns are identified.
    var declared = {
      packageCount: total.packageCount != null ? total.packageCount : null,
      netWeight: total.netWeight != null ? total.netWeight : null,
      grossWeight: total.grossWeight != null ? total.grossWeight : null,
      volume: total.volume != null ? total.volume : null
    };
    var computed = {
      packageCount: items.reduce(function (sum, i) { return sum + (i.quantity || 0); }, 0),
      netWeight: items.reduce(function (sum, i) { return sum + (i.netWeight || 0); }, 0),
      grossWeight: items.reduce(function (sum, i) { return sum + (i.grossWeight || 0); }, 0),
      volume: items.some(function (i) { return i.volume != null; }) ? items.reduce(function (sum, i) { return sum + (i.volume || 0); }, 0) : null
    };
    return {
      type: "pdf", pages: raw.pages, pageCount: raw.pageCount, items: items, cargoLines: items,
      dimensions: dimensions,
      packageCount: declared.packageCount != null ? { value: fmt(declared.packageCount, 0) + " packages", number: declared.packageCount, page: total.page || 1 } : null,
      netWeight: declared.netWeight != null ? { value: fmt(declared.netWeight, 2) + " kg", number: declared.netWeight, page: total.page || 1 } : null,
      grossWeight: declared.grossWeight != null ? { value: fmt(declared.grossWeight, 2) + " kg", number: declared.grossWeight, page: total.page || 1 } : null,
      volume: declared.volume != null ? { value: fmt(declared.volume, 2) + " CBM", number: declared.volume, page: total.page || 1 } : null,
      declaredTotals: declared, computedTotals: computed,
      groupedQuantityReview: items.some(function (i) { return i.quantity > 1; }),
      hardStops: items.filter(function (i) { return i.netWeight != null && i.grossWeight != null && i.netWeight > i.grossWeight; }).map(function (i) { return i.name + ": net weight is greater than gross weight."; }).concat(
        declared.netWeight != null && declared.grossWeight != null && declared.netWeight > declared.grossWeight
          ? ["Packing-list total: net weight is greater than gross weight."] : []
      ),
      fieldCount: [declared.packageCount, declared.netWeight, declared.grossWeight, declared.volume, dimensions].filter(Boolean).length
    };
  }

  var FIELD_DEFS = {
    "seller": { doc: "inv", key: "seller", label: "Seller", type: "text", placeholder: "Enter seller name and address" },
    "buyer": { doc: "inv", key: "buyer", label: "Buyer", type: "text", placeholder: "Enter buyer name" },
    "trade-type": { doc: "inv", key: "tradeType", label: "Trade type", type: "select", options: ["Import", "Export", "Inland"] },
    "incoterm": { doc: "inv", key: "incoterm", label: "Incoterm", type: "incoterm" },
    "named-place": { doc: "inv", key: "namedPlace", label: "Named place", type: "text", placeholder: "e.g. Mundra Port" },
    "cargo-commodity": { doc: "inv", key: "cargoDescription", label: "Cargo", type: "text", placeholder: "Describe the cargo" },
    "hsn-code": { doc: "inv", key: "hsnCode", label: "HSN code", type: "hsn", placeholder: "4 to 8 digits" },
    "cargo-value": { doc: "inv", key: "cargoValue", label: "Cargo value", type: "money" },
    "invoice-no-date": { doc: "inv", key: "invoiceReference", label: "Invoice no. & date", type: "text", placeholder: "Invoice number and date as printed" },
    "packages": { doc: "pl", key: "packageCount", label: "Packages", type: "count" },
    "net-weight": { doc: "pl", key: "netWeight", label: "Net weight", type: "weight" },
    "gross-weight": { doc: "pl", key: "grossWeight", label: "Gross weight", type: "weight" },
    "volume": { doc: "pl", key: "volume", label: "Volume", type: "volume" }
  };

  function getDimensionRows(data) {
    var d = data || (isRead(DOCS.pl) ? DOCS.pl.data : {});
    if (d.perPackage) return d.packages || [];
    return d.type === "pdf" ? (d.cargoLines || d.items || []) : (d.packages || []);
  }

  function getRowDimensions(row) {
    if (!row) return null;
    var dims = row.dimensions || row;
    if (dims.lengthM == null || dims.widthM == null || dims.heightM == null) return null;
    return { lengthM: Number(dims.lengthM), widthM: Number(dims.widthM), heightM: Number(dims.heightM) };
  }

  function dimensionSummary(data) {
    var d = data || {};
    var rows = getDimensionRows(d);
    var present = rows.filter(function (row) { return !!getRowDimensions(row); });
    if (!rows.length && d.dimensions && d.dimensions.value) {
      return { field: d.dimensions, status: { kind: "extracted", label: "Extracted" }, complete: true, present: 0, total: 0 };
    }
    if (!rows.length) {
      return { field: null, status: { kind: "miss", label: "Not found" }, complete: false, present: 0, total: 0 };
    }
    var makerAdded = present.some(function (row) {
      return row.dimensionSource === "maker" || (row.dimensions && row.dimensions.source === "maker");
    });
    var allPresent = present.length === rows.length;
    return {
      field: present.length ? {
        value: "Dimensions available for " + present.length + " of " + rows.length + (d.type === "pdf" && !d.perPackage ? " cargo lines" : " packages"),
        source: makerAdded ? "maker" : "document"
      } : null,
      status: makerAdded
        ? { kind: allPresent ? "manual" : "prov", label: allPresent ? "Added by Maker" : "Partial · Maker added" }
        : { kind: allPresent ? "extracted" : (present.length ? "prov" : "miss"), label: allPresent ? "Extracted" : (present.length ? "Partial" : "Not found") },
      complete: allPresent,
      present: present.length,
      total: rows.length
    };
  }










  function dataRowCount() {
    var n = 0;
    for (var r = s1.headerRowIndex + 1; r < s1.sheetRows.length; r++) {
      if ((s1.sheetRows[r] || []).some(function (cell) { return cleanText(cell) !== ""; })) n++;
    }
    return n;
  }
  function findHeaderRow(rows) {
    var patterns = [/pkg|package|marks|serial/i, /length|\bl\b/i, /breadth|width|\bb\b/i, /height|\bht\b|\bh\b/i, /net.*(wt|weight)|n\.?\s*w(t|eight)/i, /gross.*(wt|weight)|g\.?\s*w(t|eight)/i, /volume|cbm|m[³3]/i];
    var best = { index: 0, score: -1 };
    for (var r = 0; r < Math.min(rows.length, 25); r++) {
      var t = (rows[r] || []).map(cleanText).join(" | ");
      var score = patterns.reduce(function (n, re) { return n + (re.test(t) ? 1 : 0); }, 0);
      if (score > best.score) best = { index: r, score: score };
    }
    return best;
  }
  function buildHeaders(rows, headerIndex) {
    var max = 0;
    var useRows = [];
    for (var q = Math.max(0, headerIndex - 2); q <= headerIndex; q++) {
      var filled = (rows[q] || []).filter(function (cell) { return cleanText(cell) !== ""; }).length;
      if (q === headerIndex || filled >= 2) useRows.push(q);
    }
    useRows.forEach(function (r) { max = Math.max(max, (rows[r] || []).length); });
    var out = [];
    for (var c = 0; c < max; c++) {
      var parts = [];
      for (var jj = 0; jj < useRows.length; jj++) {
        var j = useRows[jj];
        var val = cleanText((rows[j] || [])[c]);
        if (val && parts.indexOf(val) < 0) parts.push(val);
      }
      out.push({ index: c, label: parts.join(" ") || "Column " + (c + 1) });
    }
    return out;
  }
  function suggestField(label) {
    var s = cleanText(label).toLowerCase();
    if (/\b(value|price|amount|rate|unit price)\b/.test(s)) return "ignore";
    if (/\bunit\b.*(?:net|n\.?\s*w\.?t)/.test(s)) return "unitNetWeight";
    if (/net.*(wt|weight)|n\.?\s*w\.?t|netweight/.test(s)) return "netWeight";
    if (/gross.*(wt|weight)|g\.?\s*w\.?t|grossweight/.test(s)) return "grossWeight";
    if (/volume|cbm|m[³3]/.test(s)) return "volume";
    if (/l\s*[x\u00d7*]\s*w\s*[x\u00d7*]\s*h|dimension|\bsize\b/.test(s)) return "dimensions";
    if (/length|^l$|^l[\s(]|^len/.test(s)) return "length";
    if (/breadth|width|^b$|^b[\s(]|^w$|^w[\s(]/.test(s)) return "width";
    if (/height|^ht|^h$|^h[\s(]/.test(s)) return "height";
    if (/pkg|package|marks|serial/.test(s)) return "packageNo";
    if (/description|goods|item|commodity/.test(s)) return "description";
    if (/qty|quantity/.test(s)) return "quantity";
    return "ignore";
  }
  function suggestUnit(label, field) {
    var s = String(label).toLowerCase();
    if (["length", "width", "height", "dimensions"].includes(field)) return /\bmm\b/.test(s) ? "mm" : (/\bcm\b/.test(s) ? "cm" : (/\bm\b/.test(s) ? "m" : ""));
    if (["netWeight", "unitNetWeight", "grossWeight"].includes(field)) return /\b(kg|kgs)\b/.test(s) ? "kg" : (/\b(t|mt|tonnes?)\b/.test(s) ? "t" : "");
    if (field === "volume") return /\b(cbm|m3|m³)\b/.test(s) ? "CBM" : "";
    return "—";
  }
  function prepareWorkbookMapping(name) {
    var sheet = s1.workbook.Sheets[name];
    var rows = window.XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: true, blankrows: true });
    var firstRow = 0;
    try { firstRow = sheet && sheet["!ref"] ? window.XLSX.utils.decode_range(sheet["!ref"]).s.r : 0; } catch (e) { firstRow = 0; }
    var header = findHeaderRow(rows);
    s1.sheetRowOffset = firstRow;
    s1.sheetName = name;
    s1.sheetRows = rows;
    s1.headerRowIndex = header.index;
    s1.columns = buildHeaders(rows, header.index);
    s1.mapping = s1.columns.map(function (c) {
      var field = suggestField(c.label);
      return { index: c.index, label: c.label, field: field, unit: suggestUnit(c.label, field), suggested: field !== "ignore", locked: field === "ignore" && /\b(value|price|amount|rate)\b/i.test(c.label) };
    });
  }
  function mappingOptions(selected) {
    var options = [["ignore", "Ignore"], ["packageNo", "Package number"], ["description", "Description"], ["quantity", "Quantity · grouped line"], ["length", "Length"], ["width", "Breadth / width"], ["height", "Height"], ["dimensions", "Length \u00d7 breadth \u00d7 height (one column)"], ["unitNetWeight", "Unit net weight"], ["netWeight", "Net weight (this row)"], ["grossWeight", "Gross weight"], ["volume", "Volume"]];
    return options.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === selected ? " selected" : "") + '>' + escapeHtml(o[1]) + '</option>'; }).join("");
  }
  function unitOptions(field, selected) {
    var options = ["length", "width", "height", "dimensions"].includes(field) ? ["", "mm", "cm", "m"] :
      (["netWeight", "unitNetWeight", "grossWeight"].includes(field) ? ["", "kg", "t"] : (field === "volume" ? ["", "CBM", "m³", "ft³"] : ["—"]));
    return options.map(function (v) { return '<option value="' + escapeHtml(v) + '"' + (v === selected ? " selected" : "") + '>' + escapeHtml(v || "Choose unit") + '</option>'; }).join("");
  }
  function mappingValid() {
    var fields = s1.mapping.map(function (m) { return m.field; });
    var unique = fields.filter(function (f) { return f !== "ignore" && f !== "quantity"; }).every(function (f, i, a) { return a.indexOf(f) === i; });
    var hasRecognisedField = fields.some(function (field) { return field !== "ignore"; });
    var unitsConfirmed = s1.mapping.every(function (m) {
      return !["length", "width", "height", "dimensions", "netWeight", "unitNetWeight", "grossWeight"].includes(m.field) || !!m.unit;
    });
    // Missing columns are allowed. Any field that is mapped still needs an explicit unit.
    return s1.mapping.length > 0 && hasRecognisedField && unique && unitsConfirmed;
  }
  // The matching screen is only worth showing when we are not sure. If every mapped
  // measurement already has its unit from the header, read the rows straight away.
  function mappingIsClear() {
    if (!mappingValid()) return false;
    var f = s1.mapping.map(function (m) { return m.field; });
    var hasSize = f.indexOf("dimensions") >= 0 || (f.indexOf("length") >= 0 && f.indexOf("width") >= 0 && f.indexOf("height") >= 0);
    var hasWeight = f.indexOf("grossWeight") >= 0 || f.indexOf("netWeight") >= 0;
    return hasSize && hasWeight;
  }

  function getMapped(field) { return s1.mapping.find(function (m) { return m.field === field; }) || null; }
  function convertM(v, unit) { var n = num(v); return n == null ? null : (unit === "mm" ? n / 1000 : unit === "cm" ? n / 100 : unit === "m" ? n : null); }
  function convertKg(v, unit) { var n = num(v); return n == null ? null : (unit === "kg" ? n : unit === "t" ? n * 1000 : null); }

  // "2.24 x 2.14 x 1.47" in one cell. The unit is always the one the Maker confirmed; it is never guessed.
  function parseCombinedDimensions(text, unit) {
    var m = String(text == null ? "" : text).match(/(\d+(?:[.,]\d+)?)\s*[x\u00d7*]\s*(\d+(?:[.,]\d+)?)\s*[x\u00d7*]\s*(\d+(?:[.,]\d+)?)/i);
    if (!m) return null;
    var d = { lengthM: convertM(m[1].replace(",", "."), unit), widthM: convertM(m[2].replace(",", "."), unit), heightM: convertM(m[3].replace(",", "."), unit) };
    return d.lengthM == null || d.widthM == null || d.heightM == null ? null : d;
  }
  function parseExcelRows() {
    var packages = [], cargoLines = [], declared = {};
    var map = {};
    s1.mapping.forEach(function (m) { if (m.field !== "ignore") map[m.field] = m; });
    var rows = s1.sheetRows;
    var rowOffset = s1.sheetRowOffset || 0, firstDataRow = null, lastDataRow = null;
    for (var r = s1.headerRowIndex + 1; r < rows.length; r++) {
      var row = rows[r] || [], text = row.map(cleanText).join(" ");
      if (!text.trim()) continue;
      var leading = row.map(cleanText).filter(Boolean).slice(0, 3);
      if (leading.some(function (cell) { return /^(grand\s+)?total\b/i.test(cell); })) {
        declared.sourceRow = r + rowOffset + 1;
        function totalValue(field) { return map[field] ? row[map[field].index] : null; }
        declared.netWeight = convertKg(totalValue("netWeight"), map.netWeight && map.netWeight.unit);
        declared.grossWeight = convertKg(totalValue("grossWeight"), map.grossWeight && map.grossWeight.unit);
        var volumeUnit = map.volume && map.volume.unit;
        declared.volume = num(totalValue("volume"));
        var countInLabel = leading.join(" ").match(/(\d[\d,]*)\s*(packages|pkgs|pcs|pieces)/i);
        declared.packageCount = map.quantity ? num(totalValue("quantity")) : (countInLabel ? num(countInLabel[1]) : null);
        continue;
      }
      function value(field) { return map[field] ? row[map[field].index] : null; }
      var name = cleanText(value("description"));
      var packageNo = cleanText(value("packageNo"));
      var quantity = num(value("quantity"));
      var combined = map.dimensions ? parseCombinedDimensions(value("dimensions"), map.dimensions.unit) : null;
      var p = {
        packageNo: packageNo || "Package " + (packages.length + 1),
        description: name,
        quantity: quantity,
        lengthM: combined ? combined.lengthM : convertM(value("length"), map.length && map.length.unit),
        widthM: combined ? combined.widthM : convertM(value("width"), map.width && map.width.unit),
        heightM: combined ? combined.heightM : convertM(value("height"), map.height && map.height.unit),
        unitNetKg: convertKg(value("unitNetWeight"), map.unitNetWeight && map.unitNetWeight.unit),
        netKg: convertKg(value("netWeight"), map.netWeight && map.netWeight.unit),
        grossKg: convertKg(value("grossWeight"), map.grossWeight && map.grossWeight.unit),
        volumeM3: num(value("volume")),
        sourceRow: r + rowOffset + 1,
        groupedQuantity: quantity != null && quantity > 1
      };
      if ([p.description, p.packageNo, p.lengthM, p.widthM, p.heightM, p.netKg, p.grossKg, p.volumeM3].some(function (v) { return v != null && v !== ""; })) {
        packages.push(p);
        if (firstDataRow == null) firstDataRow = p.sourceRow;
        lastDataRow = p.sourceRow;
      }
    }
    var computed = {
      packageCount: packages.reduce(function (sum, row) { return sum + (row.quantity != null ? row.quantity : 1); }, 0),
      netWeight: packages.reduce(function (sum, p) { return sum + (p.netKg || 0); }, 0),
      grossWeight: packages.reduce(function (sum, p) { return sum + (p.grossKg || 0); }, 0),
      volume: packages.some(function (p) { return p.volumeM3 != null; }) ? packages.reduce(function (sum, p) { return sum + (p.volumeM3 || 0); }, 0) : null
    };
    packages.forEach(function (p) {
      cargoLines.push({ name: p.description || p.packageNo, quantity: p.quantity || 1, unit: "packages", unitNetWeight: p.unitNetKg, netWeight: p.netKg, grossWeight: p.grossKg, volume: p.volumeM3, page: 1, row: p.sourceRow });
    });
    // Use the total line when the sheet has one. Otherwise use the added-up rows, and say so.
    function sheetTotal(stated, added, unit, digits) {
      if (stated != null) return { value: fmt(stated, digits) + unit, number: stated, sheet: s1.sheetName, row: "row " + declared.sourceRow };
      if (added == null) return null;
      return { value: fmt(added, digits) + unit, number: added, sheet: s1.sheetName, row: firstDataRow == null ? null : "rows " + firstDataRow + " to " + lastDataRow + ", added up", derived: true };
    }
    var declaredTotals = {
      sourceRow: declared.sourceRow || null,
      packageCount: declared.packageCount != null ? declared.packageCount : null,
      netWeight: declared.netWeight != null ? declared.netWeight : (Object.keys(declared).length ? null : null),
      grossWeight: declared.grossWeight != null ? declared.grossWeight : null,
      volume: declared.volume != null ? declared.volume : null
    };
    return {
      type: "excel", packages: packages, cargoLines: cargoLines,
      declaredTotals: declaredTotals, computedTotals: computed,
      packageCount: sheetTotal(declared.packageCount, computed.packageCount, " packages", 0),
      netWeight: map.netWeight ? sheetTotal(declared.netWeight, computed.netWeight, " kg", 2) : null,
      grossWeight: map.grossWeight ? sheetTotal(declared.grossWeight, computed.grossWeight, " kg", 2) : null,
      volume: sheetTotal(declared.volume, computed.volume, " m³", 2),
      dimensions: packages.length && packages.every(function (p) { return p.lengthM != null && p.widthM != null && p.heightM != null; }) ? { value: "Dimensions present for " + packages.length + " package rows", sheet: s1.sheetName } : null,
      fieldCount: [computed.packageCount, computed.netWeight, computed.grossWeight, computed.volume].filter(function (v) { return v != null; }).length,
      groupedQuantityReview: packages.some(function (p) { return p.groupedQuantity; }),
      hardStops: packages.filter(function (p) { return p.netKg != null && p.grossKg != null && p.netKg > p.grossKg; }).map(function (p) { return p.packageNo + ": net weight is greater than gross weight."; }).concat(
        declared.netWeight != null && declared.grossWeight != null && declared.netWeight > declared.grossWeight
          ? ["Packing-list total: net weight is greater than gross weight."] : []
      )
    };
  }

  function renderCargoLines(lines) {
    var html = '<div class="s1-table-wrap"><table class="s1-data-table"><thead><tr><th>CARGO LINE</th><th>QTY</th><th>UNIT NET WT</th><th>TOTAL NET WT</th><th>TOTAL GROSS WT</th><th>VOLUME</th><th>SOURCE</th></tr></thead><tbody>';
    lines.forEach(function (line, i) {
      var dims = getRowDimensions(line);
      var dimensionNote = dims
        ? '<small class="s1-dimension-inline">Maker dimensions · ' + fmt(dims.lengthM, 3) + ' × ' + fmt(dims.widthM, 3) + ' × ' + fmt(dims.heightM, 3) + ' m</small>'
        : '';
      html += '<tr><td><b>' + escapeHtml(line.name || "Cargo line " + (i + 1)) + '</b>' + dimensionNote + '</td><td>' + escapeHtml(line.quantity == null ? "—" : fmt(line.quantity, 0) + " " + (line.unit || "")) + '</td><td>' + escapeHtml(line.unitNetWeight == null ? "—" : fmt(line.unitNetWeight, 2) + " kg") + '</td><td>' + escapeHtml(line.netWeight == null ? "—" : fmt(line.netWeight, 2) + " kg") + '</td><td>' + escapeHtml(line.grossWeight == null ? "—" : fmt(line.grossWeight, 2) + " kg") + '</td><td>' + escapeHtml(line.volume == null ? "—" : fmt(line.volume, 2) + " m³") + '</td><td>' + sourceHTML("pl", line.page || 1, line.row, s1.sheetName) + '</td></tr>';
    });
    return html + '</tbody></table></div>';
  }
  var STRIP_ICON = {"verified": "m346-60-76-130-151-31 17-147-96-112 96-111-17-147 151-31 76-131 134 62 134-62 77 131 150 31-17 147 96 111-96 112 17 147-150 31-77 130-134-62-134 62Zm27-79 107-45 110 45 67-100 117-30-12-119 81-92-81-94 12-119-117-28-69-100-108 45-110-45-67 100-117 28 12 119-81 94 81 92-12 121 117 28 70 100Zm107-341Zm-43 133 227-225-45-41-182 180-95-99-46 45 141 140Z", "one_doc": "M319-250h322v-60H319v60Zm0-170h322v-60H319v60ZM220-80q-24 0-42-18t-18-42v-680q0-24 18-42t42-18h361l219 219v521q0 24-18 42t-42 18H220Zm331-554v-186H220v680h520v-494H551ZM220-820v186-186 680-680Z", "differ": "m317-160-42-42 121-121H80v-60h316L275-504l42-42 193 193-193 193Zm326-254L450-607l193-193 42 42-121 121h316v60H564l121 121-42 42Z", "not_found": "M136-136q-56-56-56-134t56-134q56-56 134-56t134 56q56 56 56 134t-56 134q-56 56-134 56t-134-56Zm700 16L573-383q-14 11-31.5 21.5T508-344q-5-14-11-28.5T483-399q54-21 91.5-69.5T612-584q0-81-57-138.5T417-780q-82 0-139.5 57.5T220-584q0 17 3.5 35.5T232-517q-13 2-29 6.5T174-500q-7-18-10.5-40t-3.5-44q0-107 75-181.5T417-840q106 0 180.5 75T672-584q0 43-15 85t-41 73l264 262-44 44Zm-635-56 69-69 68 68 23-23-69-69 71-71-23-23-70 70-70-70-23 23 70 70-70 70 24 24Z", "inventory_2": "M180-80q-24.75 0-42.37-17.63Q120-115.25 120-140v-483q-17-6-28.5-21.39T80-680v-140q0-24.75 17.63-42.38Q115.25-880 140-880h680q24.75 0 42.38 17.62Q880-844.75 880-820v140q0 20.22-11.5 35.61T840-623v483q0 24.75-17.62 42.37Q804.75-80 780-80H180Zm0-540v480h600v-480H180Zm-40-60h680v-140H140v140Zm220 260h240v-60H360v60Zm120 40Z", "scale": "M80-80q0-107 31-185t79-129.5q48-51.5 106.5-80T410-511v-139q-137-17-233.5-79.5T80-880h800q0 88-96.5 150.5T550-650v139q55 8 113.5 36.5t106.5 80Q818-343 849-265t31 185H640v-60h177q-18-152-111-234.5T480-457q-133 0-226 82.5T143-140h177v60H80Zm596-661.5Q766-778 795-820H165q29 42 119 78.5T480-705q106 0 196-36.5ZM480-80q-33 0-56.5-23.5T400-160q0-17 6.5-31t17.5-25q24-24 82.5-50T640-320q-29 75-54.5 133.5T536-104q-11 11-25 17.5T480-80Zm0-625Z", "weight": "M217-180h526l-63-440H280l-63 440Zm263-500q25.5 0 42.75-17.25T540-740q0-25.5-17.25-42.75T480-800q-25.5 0-42.75 17.25T420-740q0 25.5 17.25 42.75T480-680Zm104 0h96q23.11 0 40.05 14.5Q737-651 740-628l62 440q4 27-13.62 47.5Q770.75-120 743-120H217q-27.75 0-45.37-20.5Q154-161 158-188l62-440q3-23 19.95-37.5Q256.89-680 280-680h96q-8-14-12-28.57-4-14.56-4-31.43 0-50 35-85t85-35q50 0 85 35t35 85q0 17-4 31.5T584-680ZM217-180h526-526Z", "deployed_code": "M450-154v-309L180-619v309l270 156Zm60 0 270-156v-310L510-463.16V-154Zm-30-360 266-155-266-154-267 154 267 155ZM150-258q-14.25-8.43-22.12-22.21Q120-294 120-310v-340q0-16 7.88-29.79Q135.75-693.57 150-702l300-173q14.33-8 30.16-8 15.84 0 29.84 8l300 173q14.25 8.43 22.13 22.21Q840-666 840-650v340q0 16-7.87 29.79Q824.25-266.43 810-258L510-85q-14.33 8-30.16 8Q464-77 450-85L150-258Zm330-222Z"};
  function renderSummaryStrip(data) {
    return '<div class="s1-strip">' +
      stripCell("Packages", "inventory_2", "packages", data.packageCount, "Not found") +
      stripCell("Net weight", "scale", "net-weight", data.netWeight, "Not found") +
      stripCell("Gross weight", "weight", "gross-weight", data.grossWeight, "Not found") +
      stripCell("Volume", "deployed_code", "volume", data.volume, "Not stated") + '</div>';
  }

  function totalsComparison(data) {
    var d = data.declaredTotals || {}, c = data.computedTotals || {};
    // The list total is what the packing list states, or what the Maker typed. A sum of the rows is never compared with itself.
    var pick = function (dk, k) { var f = data[k]; if (f && f.source === "maker") return f.number; if (d[dk] != null) return d[dk]; return f && !f.derived ? f.number : null; };
    return [
      { key: "packageCount", label: "Packages", unit: "", declared: pick("packageCount", "packageCount"), computed: c.packageCount },
      { key: "netWeight", label: "Net weight", unit: "kg", declared: pick("netWeight", "netWeight"), computed: c.netWeight },
      { key: "grossWeight", label: "Gross weight", unit: "kg", declared: pick("grossWeight", "grossWeight"), computed: c.grossWeight },
      { key: "volume", label: "Volume", unit: "m³", declared: pick("volume", "volume"), computed: c.volume }
    ];
  }
  var S1T_ICON = {
    check_circle: "m421-298 283-283-46-45-237 237-120-120-45 45 165 166Zm59 218q-82 0-155-31.5t-127.5-86Q143-252 111.5-325T80-480q0-83 31.5-156t86-127Q252-817 325-848.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 82-31.5 155T763-197.5q-54 54.5-127 86T480-80Zm0-60q142 0 241-99.5T820-480q0-142-99-241t-241-99q-141 0-240.5 99T140-480q0 141 99.5 240.5T480-140Zm0-340Z",
    error: "M503.5-289.48q9.5-9.48 9.5-23.5t-9.48-23.52q-9.48-9.5-23.5-9.5t-23.52 9.48q-9.5 9.48-9.5 23.5t9.48 23.52q9.48 9.5 23.5 9.5t23.52-9.48ZM453-433h60v-253h-60v253Zm27.27 353q-82.74 0-155.5-31.5Q252-143 197.5-197.5t-86-127.34Q80-397.68 80-480.5t31.5-155.66Q143-709 197.5-763t127.34-85.5Q397.68-880 480.5-880t155.66 31.5Q709-817 763-763t85.5 127Q880-563 880-480.27q0 82.74-31.5 155.5Q817-252 763-197.68q-54 54.31-127 86Q563-80 480.27-80Zm.23-60Q622-140 721-239.5t99-241Q820-622 721.19-721T480-820q-141 0-240.5 98.81T140-480q0 141 99.5 240.5t241 99.5Zm-.5-340Z",
    info: "M453-280h60v-240h-60v240Zm50.5-323.2q9.5-9.2 9.5-22.8 0-14.45-9.48-24.22-9.48-9.78-23.5-9.78t-23.52 9.78Q447-640.45 447-626q0 13.6 9.48 22.8 9.48 9.2 23.5 9.2t23.52-9.2ZM480.27-80q-82.74 0-155.5-31.5Q252-143 197.5-197.5t-86-127.34Q80-397.68 80-480.5t31.5-155.66Q143-709 197.5-763t127.34-85.5Q397.68-880 480.5-880t155.66 31.5Q709-817 763-763t85.5 127Q880-563 880-480.27q0 82.74-31.5 155.5Q817-252 763-197.68q-54 54.31-127 86Q563-80 480.27-80Zm.23-60Q622-140 721-239.5t99-241Q820-622 721.19-721T480-820q-141 0-240.5 98.81T140-480q0 141 99.5 240.5t241 99.5Zm-.5-340Z"
  };
  function s1tIcon(name, size) { return '<svg class="s1t-ic" width="' + size + '" height="' + size + '" viewBox="0 -960 960 960" aria-hidden="true"><path d="' + S1T_ICON[name] + '"/></svg>'; }
  function s1tNum(v, unit) { return v == null ? '<span class="s1t-dash">—</span>' : escapeHtml(fmt(v, 2) + (unit ? " " + unit : "")); }
  function totalsModel() {
    var data = DOCS.pl.data || {}, rows = totalsComparison(data), over = overWeight(data), blockers = findBlockers();
    var totalOver = blockers.some(function (b) { return /^Total:/.test(b); }), rowsTotalOver = rows[1].declared != null && rows[2].declared != null && rows[1].declared > rows[2].declared;
    if (rowsTotalOver && !totalOver) { blockers.push("Total: net weight is more than gross weight."); totalOver = true; }
    rows.forEach(function (r) {
      var both = r.declared != null && r.computed != null, f = data[r.key];
      r.diff = both ? r.computed - r.declared : null;
      r.differs = both && Math.abs(r.diff) > Math.max(0.01, Math.abs(r.declared) * 0.001);
      if (r.key === "netWeight" && (over.length || totalOver)) { r.kind = "bad"; r.result = over.length ? over.length + (over.length === 1 ? " package to fix" : " packages to fix") : "More than gross"; }
      else if (r.differs) { r.kind = "warn"; r.result = "For you to review"; }
      else if (both) { r.kind = "ok"; r.result = "Matches"; }
      else { r.kind = "none"; r.result = "Not compared"; }
      r.source = r.declared == null ? "" : (f && f.source === "maker" ? "maker" : "list");
    });
    var differing = rows.filter(function (r) { return r.differs; });
    return { data: data, rows: rows, blockers: blockers, over: over, totalOver: totalOver, differing: differing,
      unresolved: differing.filter(function (r) { return !s1.totalsChoice[r.label]; }), matched: rows.filter(function (r) { return r.kind === "ok"; }),
      anyDeclared: rows.some(function (r) { return r.declared != null; }) };
  }
  function overWhere(p) { return p.row ? "Row " + p.row : "Page " + (p.page || 1); }
  function totalsSummary(m) {
    var kind, head, sub, d;
    if (m.over.length) {
      kind = "bad"; d = m.over[0];
      head = m.over.length === 1 ? d.name + ": net weight is more than gross weight" : m.over.length + " packages: net weight is more than gross weight";
      sub = m.over.slice(0, 3).map(function (p) { return overWhere(p) + (m.over.length > 1 ? " (" + p.name + ")" : "") + " says net " + fmt(p.net, 2) + " kg and gross " + fmt(p.gross, 2) + " kg."; }).join(" ") + " Fix this before you continue.";
    } else if (m.totalOver) { kind = "bad"; head = "Total net weight is more than gross weight"; sub = "Net " + fmt(m.rows[1].declared, 2) + " kg, gross " + fmt(m.rows[2].declared, 2) + " kg. Fix this before you continue."; }
    else if (m.differing.length) {
      kind = "warn"; d = m.differing[0];
      head = m.differing.length === 1 ? d.label + " differs by " + fmt(Math.abs(d.diff), 2) + (d.unit ? " " + d.unit : "") : m.differing.length + " totals differ";
      sub = (m.matched.length ? m.matched.map(function (r, i) { return i ? r.label.toLowerCase() : r.label; }).join(" and ") + (m.matched.length === 1 && m.matched[0].key !== "packageCount" ? " matches. " : " match. ") : "") + "Choose which " + (m.differing.length === 1 ? d.label.toLowerCase() : "value") + " to use. We keep both values in the record.";
    } else if (!m.matched.length) { kind = "none"; head = "Nothing to compare"; sub = m.anyDeclared ? "The packing list has totals but no weight for each package, so there is nothing to add up. The totals are kept as stated." : "Your packing list has no total line. The package rows are kept as listed."; }
    else { kind = "ok"; head = m.matched.length + (m.matched.length === 1 ? " total matches" : " totals match"); sub = "The package rows add up to the totals on your packing list."; }
    return { html: '<section class="s1t-banner ' + kind + '" role="status">' + s1tIcon(kind === "ok" ? "check_circle" : (kind === "none" ? "info" : "error"), 24) + '<div><b>' + escapeHtml(head) + '</b><p>' + escapeHtml(sub) + '</p></div></section>' };
  }
  function totalsPanel(m) {
    if (m.over.length) {
      var p = m.over[0];
      return '<section class="s1t-panel"><h3>Fix ' + escapeHtml(p.name) + '</h3><p>Correct the value if we read it wrongly, or add a corrected packing list.</p><div class="s1t-actions">' + (p.index != null ? secBtn("Edit " + p.name, 'data-pk-fix="' + p.index + '"') : "") + secBtn("Add corrected packing list", 'data-pick="pl"') + '</div></section>';
    }
    if (m.totalOver) return '<section class="s1t-panel"><h3>Fix the total weights</h3><p>Correct the value if we read it wrongly, or add a corrected packing list.</p><div class="s1t-actions">' + secBtn("Edit the totals", 'data-open-view="upload"') + secBtn("Add corrected packing list", 'data-pick="pl"') + '</div></section>';
    return m.differing.map(function (r) {
      var chosen = s1.totalsChoice[r.label], unit = r.unit ? " " + r.unit : "", decl = m.data.declaredTotals || {};
      var opt = function (val, title, detail) {
        return '<button type="button" class="s1t-opt' + (chosen === val ? " selected" : "") + '" data-total-choice="' + escapeHtml(r.label) + '" data-value="' + val + '" aria-pressed="' + (chosen === val) + '"><span class="s1t-radio"></span><span><b>' + title + '</b><small>' + escapeHtml(detail) + '</small></span></button>';
      };
      var n = (m.data.packages || []).length;
      return '<section class="s1t-panel"><h3>Which ' + escapeHtml(r.label.toLowerCase()) + ' should we use?</h3><div class="s1t-opts">' +
        opt("list", r.source === "maker" ? "Use the total you added" : "Use the packing list total", fmt(r.declared, 2) + unit + (r.source === "maker" ? "" : " · from the total line" + (decl.sourceRow ? " on row " + decl.sourceRow : ""))) +
        opt("rows", "Use the added-up rows", fmt(r.computed, 2) + unit + " · the " + (n ? n + " package" : "cargo line") + " rows added together") +
        '</div><p class="s1t-muted">Both values stay in the record. You can change this later.</p></section>';
    }).join("");
  }
  function renderTotals() {
    var m = totalsModel(), decl = m.data.declaredTotals || {};
    var html = '<section class="s1t-card">' + totalsSummary(m).html +
      '<div class="s1t-wrap"><table class="s1t-table"><thead><tr><th>Field</th><th class="num">Packing list total</th><th class="num">Added up from rows</th><th class="num">Difference</th><th>Result</th><th>Source</th></tr></thead><tbody>';
    m.rows.forEach(function (r) {
      var diff = r.diff == null ? '<span class="s1t-dash">—</span>' : (Math.abs(r.diff) < 0.005 ? "0" + (r.unit ? " " + r.unit : "") : escapeHtml((r.diff < 0 ? "−" : "+") + fmt(Math.abs(r.diff), 2) + (r.unit ? " " + r.unit : "")));
      var at = sourceText("pl", m.data[r.key] && m.data[r.key].page, decl.sourceRow);
      var src = !r.source ? '<span class="s1t-dash">—</span>' : (r.source === "maker" ? "Added by you" : '<button type="button" class="src-lk" data-source="pl" data-page="' + ((m.data[r.key] && m.data[r.key].page) || 1) + '" data-value="' + (r.declared == null ? "" : escapeHtml(fmt(r.declared, 2) + (r.unit ? " " + r.unit : ""))) + '" data-label="' + escapeHtml(r.label) + '" data-rownum="' + (String(decl.sourceRow || "").match(/^(?:row )?(\d+)$/) || ["", ""])[1] + '"' + sourceAria("pl", at) + '>' + escapeHtml(at) + '</button>');
      html += '<tr><th scope="row">' + escapeHtml(r.label) + '</th><td class="num">' + (r.declared == null ? "Not stated" : escapeHtml(fmt(r.declared, 2) + (r.unit ? " " + r.unit : ""))) + '</td><td class="num">' + s1tNum(r.computed, r.unit) + '</td><td class="num' + (r.differs ? " warn" : "") + '">' + diff + '</td><td><span class="s1t-pill ' + r.kind + '">' + s1tIcon(r.kind === "ok" ? "check_circle" : (r.kind === "none" ? "info" : "error"), 16) + escapeHtml(r.result) + '</span></td><td class="s1t-src">' + src + '</td></tr>';
    });
    html += '</tbody></table></div>' + totalsPanel(m) + '<p class="s1t-foot">Each value keeps its source. This compares the packing list with its own rows. Nothing here is approved yet.</p></section>';
    $("#s1Content").innerHTML = html + sampleChips("data-s1-sample", S1_SAMPLES);
  }


  /* ===== Shared pattern: document row, value row, status, row menu, Undo, Check values ===== */
  var IC = {
    plus: "M450-450H200v-60h250v-250h60v250h250v60H510v250h-60v-250Z",
    minus: "M200-450v-60h560v60H200Z",
    doc: "M319-250h322v-60H319v60Zm0-170h322v-60H319v60ZM220-80q-24 0-42-18t-18-42v-680q0-24 18-42t42-18h361l219 219v521q0 24-18 42t-42 18H220Zm331-554v-186H220v680h520v-494H551ZM220-820v186-186 680-680Z",
    upfile: "M452-202h60v-201l82 82 42-42-156-152-154 154 42 42 84-84v201ZM220-80q-24 0-42-18t-18-42v-680q0-24 18-42t42-18h361l219 219v521q0 24-18 42t-42 18H220Zm331-554v-186H220v680h520v-494H551ZM220-820v186-186 680-680Z",
    check: "M378-246 154-470l43-43 181 181 384-384 43 43-427 427Z",
    warning: "m40-120 440-760 440 760H40Zm104-60h672L480-760 144-180Zm361.5-65.68q8.5-8.67 8.5-21.5 0-12.82-8.68-21.32-8.67-8.5-21.5-8.5-12.82 0-21.32 8.68-8.5 8.67-8.5 21.5 0 12.82 8.68 21.32 8.67 8.5 21.5 8.5 12.82 0 21.32-8.68ZM454-348h60v-224h-60v224Zm26-122Z",
    more: "M480-160q-33 0-56.5-23.5T400-240q0-33 23.5-56.5T480-320q33 0 56.5 23.5T560-240q0 33-23.5 56.5T480-160Zm0-240q-33 0-56.5-23.5T400-480q0-33 23.5-56.5T480-560q33 0 56.5 23.5T560-480q0 33-23.5 56.5T480-400Zm0-240q-33 0-56.5-23.5T400-720q0-33 23.5-56.5T480-800q33 0 56.5 23.5T560-720q0 33-23.5 56.5T480-640Z",
    swap: "M273-160 80-353l193-193 42 42-121 121h316v60H194l121 121-42 42Zm414-254-42-42 121-121H450v-60h316L645-758l42-42 193 193-193 193Z",
    trash: "M261-120q-24.75 0-42.37-17.63Q201-155.25 201-180v-570h-41v-60h188v-30h264v30h188v60h-41v570q0 24-18 42t-42 18H261Zm438-630H261v570h438v-570ZM367-266h60v-399h-60v399Zm166 0h60v-399h-60v399ZM261-750v570-570Z",
    chev: "M480-344 240-584l43-43 197 197 197-197 43 43-240 240Z"
  };
  function icon(name, cls) { return '<svg class="ic ' + (cls || "") + '" viewBox="0 -960 960 960" aria-hidden="true"><path d="' + IC[name] + '"/></svg>'; }
  // kind: ok, warn, bad, info, none. Status is always an icon or dot plus words.
  function st(kind, label, quiet) {
    var mark = kind === "ok" ? icon("check") : (kind === "warn" || kind === "bad" ? icon("warning") : "<i></i>");
    return '<span class="st ' + kind + (quiet ? " quiet" : "") + '">' + mark + escapeHtml(label) + '</span>';
  }
  function linkBtn(label, attrs, aria) { return '<button type="button" class="lk" ' + attrs + (aria ? ' aria-label="' + escapeHtml(aria) + '"' : "") + '>' + escapeHtml(label) + '</button>'; }
  function secBtn(label, attrs, ic) { return '<button type="button" class="btn sec b44" ' + attrs + '>' + (ic ? icon(ic) : "") + escapeHtml(label) + '</button>'; }

  /* o: id, name, values, muted, source, status [kind, label], action html, menu "ns:key", extra html, drop attrs */
  // Every read document asks to be confirmed. A warning stays visible after confirming.
  function confStatus(warn, done) { return warn ? ["warn", (done ? "Confirmed · " : "") + warn] : (done ? ["ok", "Confirmed"] : ["none", "Not confirmed"]); }
  function docRow(o) {
    return '<div class="dr" data-dr="' + escapeHtml(o.id) + '"' + (o.drop ? " " + o.drop : "") + '><span class="dr-ico">' + icon("doc") + '</span>' +
      '<div class="dr-t"><b>' + escapeHtml(o.name) + '</b><span class="' + (o.muted ? "mut" : "") + '">' + escapeHtml(o.values) + '</span><small>' + escapeHtml(o.source) + '</small></div>' +
      '<div class="dr-s">' + st(o.status[0], o.status[1]) + '</div>' +
      '<div class="dr-a">' + (o.action || "") + (o.menu ? '<button type="button" class="dots" data-menu="' + escapeHtml(o.menu) + '" aria-haspopup="menu" aria-expanded="false" aria-label="More options for ' + escapeHtml(o.name) + '">' + icon("more") + '</button>' : "") + '</div>' +
      (o.extra ? '<div class="dr-x">' + o.extra + '</div>' : "") + '</div>';
  }
  function valRow(o) {
    return '<div class="vr s1-value-row" data-row="' + escapeHtml(o.id || "") + '"><span class="vr-n">' + escapeHtml(o.name) + '</span>' +
      '<div class="vr-v"><b class="' + (o.value ? "" : "mut") + '">' + escapeHtml(o.value || "No value") + '</b><small>' + (o.sourceHtml || escapeHtml(o.source || "")) + '</small></div>' +
      '<div class="vr-s">' + st(o.status[0], o.status[1], o.status[0] === "ok") + '</div><div class="vr-a">' + (o.action || "") + '</div>' +
      '<div class="vr-x s1-field-value">' + (o.extra || "") + '</div></div>';
  }

  /* Row menu: Replace and Remove, the same on every screen. */
  var MENU = {}, menuOpen = null;
  function closeMenu(focusBack) {
    var m = $("#rowMenu");
    if (m) m.remove();
    if (menuOpen) { menuOpen.setAttribute("aria-expanded", "false"); if (focusBack) menuOpen.focus(); }
    menuOpen = null;
  }
  function openMenu(btn) {
    closeMenu();
    var parts = btn.dataset.menu.split(":"), h = MENU[parts[0]];
    var m = document.createElement("div");
    m.id = "rowMenu"; m.className = "row-menu"; m.setAttribute("role", "menu");
    m.innerHTML = h.items ? '<p role="presentation">' + (typeof h.title === "function" ? h.title(parts[1]) : h.title) + '</p>' + h.items(parts[1]).map(function (x) { return '<button type="button" role="menuitem"' + (x[2] ? ' class="' + x[2] + '"' : "") + ' data-menu-do="' + x[0] + '">' + icon(x[1]) + x[0] + '</button>'; }).join("") : '<button type="button" role="menuitem" data-menu-do="replace">' + icon("swap") + 'Replace</button>' +
      (h.canRemove && !h.canRemove(parts[1]) ? "" : '<button type="button" role="menuitem" class="danger" data-menu-do="remove">' + icon("trash") + 'Remove</button>');
    document.body.appendChild(m);
    var r = btn.getBoundingClientRect(), top = r.bottom + 4;
    if (top + m.offsetHeight > window.innerHeight - 84) top = r.top - m.offsetHeight - 4;
    m.style.top = top + "px"; m.style.left = Math.max(8, r.right - m.offsetWidth) + "px";
    btn.setAttribute("aria-expanded", "true"); menuOpen = btn;
    m.querySelector("button").focus();
  }
  document.addEventListener("click", function (event) {
    var act = event.target.closest("[data-menu-do]"), btn = event.target.closest("[data-menu]");
    if (act && menuOpen) {
      var p = menuOpen.dataset.menu.split(":"), what = act.dataset.menuDo;
      closeMenu(); if (MENU[p[0]].pick) MENU[p[0]].pick(p[1], what); else MENU[p[0]][what](p[1]); return;
    }
    if (btn) { if (btn === menuOpen) closeMenu(); else openMenu(btn); return; }
    if (menuOpen) closeMenu();
  });
  document.addEventListener("keydown", function (event) {
    if (!menuOpen) return;
    var items = Array.prototype.slice.call(document.querySelectorAll("#rowMenu button")), i = items.indexOf(document.activeElement);
    if (event.key === "Escape") { event.preventDefault(); closeMenu(true); }
    else if (event.key === "Tab") closeMenu(true);
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); items[(i + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus(); }
  });
  window.addEventListener("scroll", function () { if (menuOpen) closeMenu(); }, { passive: true });

  var undoFn = null;
  function showUndo(message, fn) {
    var toast = $("#toast");
    showToast(message);
    undoFn = fn;
    toast.innerHTML = s1tIcon("info", 20) + '<span>' + escapeHtml(message) + '</span><button type="button" id="toastUndo">Undo</button>';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; undoFn = null; }, 10000);
  }
  $("#toast").addEventListener("click", function (event) {
    if (event.target.id !== "toastUndo" || !undoFn) return;
    var fn = undoFn; undoFn = null; $("#toast").hidden = true; fn();
  });

  /* Shows an uploaded PDF and marks one value on its page.
     A value is marked only when its words, or the same size or weight, are found on that page. Otherwise a line says it could not be marked. */
  function pvNorm(t) { return String(t || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, ""); }
  function pvNums(t) { // every size in metres and weight in kg in a text
    var m = [], k = [], x, re = /([\d.,]*\d)\s*(mm|cm|m|kgs?|mt|t|tonnes?|tons?)(?![a-z\/])/gi, s = pdSize(t);
    while ((x = re.exec(t))) { if (/^(mm|cm|m)$/i.test(x[2])) m.push(pdM(x[1], x[2])); else k.push(pdNumKg(x[0])); }
    return { m: m.concat(s || []), k: k };
  }
  function pvSame(a, b) { return a.some(function (n) { return b.some(function (q) { return Math.abs(n - q) < 0.0006 * Math.max(1, Math.abs(n)); }); }); }
  // rows: lines of { s } cells. Returns the cells to mark.
  function pvFind(rows, value, label) {
    var words = String(label || "").toLowerCase().split(/[^a-z0-9]+/).filter(function (w) { return w.length > 1 && !/^(the|and|of|on|no|to|by|date|number|value)$/.test(w); });
    var near = function (i) { var t = " " + [rows[i - 1] && rows[i - 1].length === 1 ? rows[i - 1] : [], rows[i]].map(function (r) { return r.map(function (c) { return c.s; }).join(" "); }).join(" ").toLowerCase().replace(/[^a-z0-9]+/g, " "); return words.filter(function (w) { return t.indexOf(" " + w) > -1; }).length / (words.length || 1); };
    var find = function (part, whole) {
      var v = pvNorm(part), q = pvNums(part), best = 0, hits = [];
      if (!v) return [];
      rows.forEach(function (r, i) {
        r.forEach(function (c, j) {
          var n = pvNorm(c.s), after = pvNorm(c.s.replace(/^[^:]{2,48}:/, "")), s = 0, cq;
          if (n === v || after === v) s = 10; // the whole cell is this value
          else if (v.length > 3 && n.indexOf(v) > -1) s = 8;
          else if (whole && (q.m.length || q.k.length)) { cq = pvNums(c.s); if (pvSame(q.m, cq.m) || pvSame(q.k, cq.k)) s = 7; }
          if (!s) return;
          s += 4 * near(i) - (words.length && j === 0 && r[1] && n !== v ? 0.5 : 0);
          if (s > best + 0.01) { best = s; hits = [c]; } else if (Math.abs(s - best) <= 0.01) hits.push(c);
        });
      });
      return best < 7 || (best < 10 && hits.length > 1 && words.length && !hits.some(function (c) { return near(rows.findIndex(function (r) { return r.indexOf(c) > -1; })) > 0; }) && q.m.length + q.k.length) || hits.length > 3 ? [] : hits;
    };
    var all = find(value, true), out = [];
    if (all.length) return all;
    [/\s*[;·×]\s*|\s+(?:to|at)\s+/, /,\s+|:\s+/].some(function (cut) { // a value we joined from several places on the page: mark each place once
      String(value || "").split(cut).forEach(function (p) { var c = pvNorm(p).length > 1 && find(p, false)[0]; if (c && out.indexOf(c) < 0) out.push(c); });
      return out.length;
    });
    return out;
  }
  function pdfPane(host) {
    var run = 0, cur = null;
    host.innerHTML = '<p class="pv-note" role="status" hidden></p><div class="pv-scroll" tabindex="0" role="group"><div class="pv-pages"></div></div><div class="pv-zoom" hidden><button type="button" data-pv="-1" aria-label="Zoom out">' + icon("minus") + '</button><button type="button" data-pv="1" aria-label="Zoom in">' + icon("plus") + '</button></div>';
    var box = host.querySelector(".pv-scroll"), wrap = host.querySelector(".pv-pages"), note = host.querySelector(".pv-note"), zoomBox = host.querySelector(".pv-zoom"), ZOOM = [1, 1.5, 2, 3];
    function say(t, quiet) { note.textContent = t; note.hidden = !t; note.classList.toggle("s2-visually-hidden", !!quiet); }
    function plain(o) { host.classList.add("pv-plain"); wrap.innerHTML = '<iframe src="' + o.url + '#page=' + o.page + '" title="' + escapeHtml(o.name) + '"></iframe>'; zoomBox.hidden = true; }
    function draw(p) { // draws a page once for each size
      var w = Math.round(p.el.clientWidth), id = run;
      if (!w || p.w === w) return;
      p.w = w;
      var base = p.pg.getViewport({ scale: 1 }), vp = p.pg.getViewport({ scale: w / base.width * Math.min(2, window.devicePixelRatio || 1) }), c = document.createElement("canvas");
      c.width = vp.width; c.height = vp.height; c.setAttribute("aria-hidden", "true");
      p.pg.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise.then(function () { if (id !== run || p.w !== w) return; var old = p.el.querySelector("canvas"); if (old) old.remove(); p.el.insertBefore(c, p.el.firstChild); }, function () {});
    }
    function drawNear() { if (cur) cur.pages.forEach(function (p) { var t = p.el.offsetTop - box.scrollTop; if (t < box.clientHeight * 2 && t + p.el.offsetHeight > -box.clientHeight) draw(p); }); }
    function pageAt() { var y = box.scrollTop + box.clientHeight / 3, n = 1; cur.pages.forEach(function (p) { if (p.el.offsetTop <= y) n = p.n; }); return n; }
    box.addEventListener("scroll", function () { if (!cur) return; drawNear(); if (cur.o.onPage) cur.o.onPage(pageAt(), cur.pages.length); }, { passive: true });
    window.addEventListener("resize", function () { if (cur && box.offsetParent) drawNear(); });
    zoomBox.addEventListener("click", function (event) {
      var b = event.target.closest("[data-pv]"); if (!b || !cur) return;
      var i = Math.max(0, Math.min(ZOOM.length - 1, cur.z + Number(b.dataset.pv))), at = box.scrollTop / wrap.offsetHeight; cur.z = i; size();
      var m = wrap.querySelector(".pv-mark"); if (m) center(m); else box.scrollTop = at * wrap.offsetHeight;
      drawNear();
    });
    function size() { wrap.style.width = ZOOM[cur.z] * 100 + "%"; zoomBox.children[0].disabled = !cur.z; zoomBox.children[1].disabled = cur.z === ZOOM.length - 1; }
    function center(m) { var a = m.getBoundingClientRect(), b = box.getBoundingClientRect(); box.scrollTop += a.top - b.top - (box.clientHeight - a.height) / 2; box.scrollLeft += a.left - b.left - Math.max(12, (box.clientWidth - a.width) / 2); }
    function mark(o) {
      wrap.querySelectorAll(".pv-mark").forEach(function (m) { m.remove(); });
      var p = cur.pages[o.page - 1] || cur.pages[0], id = run;
      cur.o = o; say("");
      if (!o.value) { box.scrollTop = p.n === 1 ? 0 : p.el.offsetTop - 8; drawNear(); if (o.onPage) o.onPage(p.n, cur.pages.length); return; }
      box.scrollTop = p.n === 1 ? 0 : p.el.offsetTop - 8; drawNear();
      p.pg.getTextContent().then(function (tc) {
        if (id !== run || cur.o !== o) return;
        var vp = p.pg.getViewport({ scale: 1 }), hits = pvFind(pdLines(tc.items), o.value, o.label);
        hits.forEach(function (c) {
          var q = vp.convertToViewportRectangle([c.x, c.y - c.h * 0.28, c.end, c.y + c.h * 0.92]), l = Math.min(q[0], q[2]) - 3, t = Math.min(q[1], q[3]) - 1, m = document.createElement("i");
          m.className = "pv-mark"; m.style.cssText = "left:" + l / vp.width * 100 + "%;top:" + t / vp.height * 100 + "%;width:" + (Math.abs(q[2] - q[0]) + 6) / vp.width * 100 + "%;height:" + (Math.abs(q[3] - q[1]) + 2) / vp.height * 100 + "%";
          p.el.appendChild(m);
        });
        if (o.onPage) o.onPage(p.n, cur.pages.length);
        if (hits.length) { // small print: zoom in until the value can be read
          var m0 = p.el.querySelector(".pv-mark").getBoundingClientRect(), tall = Math.min(m0.height, m0.width) / ZOOM[cur.z], z = cur.z;
          while (z < ZOOM.length - 1 && tall * ZOOM[z] < 14) z++;
          if (z !== cur.z) { cur.z = z; size(); }
          center(p.el.querySelector(".pv-mark")); drawNear(); say((o.label || "The value") + " is marked on page " + p.n + ".", true); }
        else say("We could not mark this value. Look for it on page " + p.n + ".");
      }, function () {});
    }
    return {
      show: function (o) { // o: url, name, page, value, label, onPage(page, pages)
        if (cur && cur.url === o.url) { mark(o); return; }
        var id = ++run, lib = window.pdfjsLib; cur = null; host.classList.remove("pv-plain"); wrap.innerHTML = '<p class="pv-wait">Opening the document</p>'; wrap.style.width = "100%"; zoomBox.hidden = true; say("");
        box.setAttribute("aria-label", o.name);
        if (!lib || !lib.getDocument) { plain(o); return; }
        lib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
        fetch(o.url).then(function (r) { return r.arrayBuffer(); }).then(function (b) { return lib.getDocument({ data: new Uint8Array(b) }).promise; }).then(function (pdf) {
          var n = [], i; for (i = 1; i <= pdf.numPages; i++) n.push(i);
          return Promise.all(n.map(function (k) { return pdf.getPage(k); }));
        }).then(function (pages) {
          if (id !== run) return;
          wrap.innerHTML = ""; cur = { url: o.url, o: o, z: 0 };
          cur.pages = pages.map(function (pg, k) { var v = pg.getViewport({ scale: 1 }), el = document.createElement("div"); el.className = "pv-page"; el.style.aspectRatio = v.width + " / " + v.height; wrap.appendChild(el); return { n: k + 1, pg: pg, el: el, w: 0 }; });
          zoomBox.hidden = false; size(); mark(o);
        }).catch(function () { if (id === run) plain(o); });
      },
      clear: function () { run++; cur = null; wrap.innerHTML = ""; say(""); zoomBox.hidden = true; }
    };
  }
  var checkPane = null, sourcePane = null;

  /* Check values. o: title, file {name, url, sample}, values [{ l, v, p }], readOnly, confirm(), replace() */
  var chk = null;
  function chkPages() { return chk.values.map(function (v) { return v.p; }).filter(function (p, i, a) { return p && a.indexOf(p) === i; }).sort(function (a, b) { return a - b; }); }
  function chkRender() {
    var o = chk, pages = chkPages(), pi = pages.indexOf(o.page), real = o.file && o.file.url;
    $("#checkTitle").textContent = o.title;
    $("#checkSub").textContent = o.fromFile ? o.readOnly ? "We read these values from your file." : "We read these values from your file. Compare each one with the page shown. If they match, select Confirm values." : real ? "The values are samples. They are not read from your file in this prototype." : "Compare each value with the document. Select a page number to see the value in the document.";
    $("#checkFile").textContent = (o.file && o.file.name || "Document") + (real ? "" : " · sample");
    $("#checkPage").textContent = "Page " + o.page;
    $("#checkPrev").disabled = pi <= 0; $("#checkNext").disabled = pi < 0 || pi >= pages.length - 1;
    var pdf = real && !o.file.image, on = o.values.filter(function (v) { return v.l === o.on; })[0];
    $("#checkDoc").classList.toggle("pv", !!pdf);
    if (pdf) {
      if (!checkPane) checkPane = pdfPane($("#checkDoc"));
      checkPane.show({ url: o.file.url, name: o.file.name, page: o.page, value: on && on.p === o.page ? on.v : "", label: on && on.l, onPage: function (n, all) {
        if (chk !== o) return;
        o.page = n; o.all = all; $("#checkPage").textContent = "Page " + n + " of " + all; $("#checkPrev").disabled = n <= 1; $("#checkNext").disabled = n >= all;
      } });
    } else $("#checkDoc").innerHTML = real ? '<img src="' + o.file.url + '" alt="Uploaded document">'
      : '<div class="ck-paper"><b>' + escapeHtml(o.paper) + ' · SAMPLE</b>' + o.values.filter(function (v) { return v.p === o.page; }).map(function (v) { return '<p class="' + (v.l === o.on ? "on" : "") + '">' + escapeHtml(v.l + ": " + (v.v || "not given")) + '</p>'; }).join("") + '</div>';
    $("#checkVals").innerHTML = o.values.map(function (v, i) {
      return '<div class="ck-v' + (v.l === o.on ? " on" : "") + '"><div><span>' + escapeHtml(v.l) + '</span><b class="' + (v.v ? "" : "miss") + '">' + escapeHtml(v.v || (o.fromFile ? "Not found in this file" : "Not given")) + '</b></div>' + (v.p ? linkBtn("p." + v.p, 'data-ck-page="' + i + '"', "Show " + v.l + " on page " + v.p) : "") + '</div>';
    }).join("");
    $("#checkConfirm").hidden = !!o.readOnly;
    $("#checkCancel").textContent = o.readOnly ? "Close" : "Cancel";
    $("#checkReplace").hidden = !o.replace;
    $("#checkNote").textContent = o.readOnly ? "" : "Replace it if this is the wrong file. Confirming is not an approval.";
  }
  function openCheck(o) {
    chk = o; o.page = o.page || chkPages()[0] || 1;
    $("#checkDialog").showModal(); chkRender();
  }
  $("#checkDialog").addEventListener("click", function (event) {
    var t = event.target, pages = chkPages();
    if (t === $("#checkDialog") || t.closest("#checkClose") || t.closest("#checkCancel")) { $("#checkDialog").close(); return; }
    var pg = t.closest("[data-ck-page]");
    if (pg) { var v = chk.values[Number(pg.dataset.ckPage)]; chk.on = v.l; chk.page = v.p; chkRender(); var again = document.querySelector('[data-ck-page="' + pg.dataset.ckPage + '"]'); if (again) again.focus(); return; }
    if (t.closest("#checkPrev")) { chk.page = chk.all ? Math.max(1, chk.page - 1) : pages[pages.indexOf(chk.page) - 1]; chk.on = null; chkRender(); return; }
    if (t.closest("#checkNext")) { chk.page = chk.all ? Math.min(chk.all, chk.page + 1) : pages[pages.indexOf(chk.page) + 1]; chk.on = null; chkRender(); return; }
    if (t.closest("#checkConfirm")) { $("#checkDialog").close(); chk.confirm(); return; }
    if (t.closest("#checkReplace")) { $("#checkDialog").close(); chk.replace(); }
  });
  $("#checkDialog").addEventListener("close", function () { if (checkPane) checkPane.clear(); checkPane = null; $("#checkDoc").classList.remove("pv", "pv-plain"); $("#checkDoc").innerHTML = ""; });
  // Preview states. These chips are part of the prototype, not of the product.
  // Hidden since 27 Dec (Neelam). They show only when the address ends with ?samples, for the Checker screens and other states.
  var SAMPLES_ON = /[?&]samples\b/.test(location.search);
  function sampleChips(attr, list, cur) {
    if (!SAMPLES_ON) return "";
    return '<div class="s4-sample"><span>Prototype only. Preview a state with sample data:</span>' + list.map(function (o) {
      return '<button type="button" ' + attr + '="' + o[0] + '"' + (cur != null ? ' aria-pressed="' + (cur === o[0]) + '"' : "") + '>' + escapeHtml(o[1]) + '</button>';
    }).join("") + '</div>';
  }

  /* ===== Stage 1 · Cargo scope ===== */
  function overWeight(data) {
    var list = (data && data.packages && data.packages.length) ? data.packages.map(function (p, i) { return { name: p.packageNo, net: p.netKg, gross: p.grossKg, row: p.sourceRow, page: p.page, index: i }; })
      : ((data && data.cargoLines) || []).map(function (l, i) { return { name: l.name || "Cargo line " + (i + 1), net: l.netWeight, gross: l.grossWeight, row: l.row, page: l.page, index: null }; });
    return list.filter(function (p) { return p.net != null && p.gross != null && p.net > p.gross; });
  }
  function recomputePackages(d) {
    var pk = d.packages || [];
    var sum = function (k) { return pk.some(function (p) { return p[k] != null; }) ? pk.reduce(function (a, p) { return a + (p[k] || 0); }, 0) : null; };
    d.computedTotals.netWeight = sum("netKg"); d.computedTotals.grossWeight = sum("grossKg");
    ["netWeight", "grossWeight"].forEach(function (k) {
      var n = d.computedTotals[k];
      if (n != null && (!d[k] || d[k].derived)) d[k] = { value: fmt(n, 2) + " kg", number: n, sheet: s1.sheetName, page: 1, derived: true };
    });
  }
  function findBlockers() {
    var errors = [];
    if (!isRead(DOCS.inv)) errors.push("Add the commercial invoice.");
    if (!isRead(DOCS.pl)) errors.push("Add the packing list.");
    if (isRead(DOCS.pl)) {
      overWeight(DOCS.pl.data).forEach(function (p) { errors.push(p.name + ": net weight is more than gross weight."); });
      var pd = DOCS.pl.data;
      if (pd.netWeight && pd.grossWeight && pd.netWeight.number > pd.grossWeight.number) errors.push("Total: net weight is more than gross weight.");
    }
    return errors;
  }
  function hardBlockers() { return findBlockers(); }
  function reviewIssues() {
    var issues = [];
    if (!isRead(DOCS.inv)) return issues;
    var f = DOCS.inv.data.fields || {}, pl = isRead(DOCS.pl) ? DOCS.pl.data : null;
    if (f.incoterm && !f.incoterm.kept && OLD_TERMS[f.incoterm.value.toUpperCase()]) issues.push("Incoterm " + f.incoterm.value + " is an old term.");
    if (pl && pl.groupedQuantityReview) issues.push("The packing list groups packages by cargo line. Each group stays as one line.");
    return issues;
  }
  var OLD_TERMS = { "C&F": "CFR", "DAT": "DPU" };

  function fieldSource(key, f) {
    if (f.source === "maker") return f.orig ? "Was " + f.orig.value + " · " + sourceText(key, f.orig.page, f.orig.row, f.orig.sheet) : "Added by you";
    return sourceText(key, f.page || 1, f.row, f.sheet);
  }
  function fieldRow(key, slug, name, f, o) {
    o = o || {};
    var has = !!(f && f.value), value = o.value || (has ? f.value : ""), status, source;
    if (o.old) status = ["warn", "For you to review"];
    else if (has) status = f.source === "maker" ? ["info", f.orig ? "Edited by you" : "Added by you"] : ["ok", "Extracted"];
    else status = o.notStated ? ["none", "Not stated"] : ["warn", "Not found"];
    if (has) source = fieldSource(key, f);
    else source = key === "inv" ? "Not on the invoice" : "Not on the packing list";
    var sourceHtml = has && f.source !== "maker" ? '<button type="button" class="src-lk" data-source="' + key + '" data-page="' + (f.page || 1) + '" data-value="' + escapeHtml(o.value || f.value) + '" data-label="' + escapeHtml(name) + '" data-rownum="' + (String(f.row || "").match(/^(?:row )?(\d+)$/) || ["", ""])[1] + '"' + sourceAria(key, source) + '>' + escapeHtml(source) + '</button>' : "";
    return valRow({ id: slug, name: name, value: value, source: source, sourceHtml: sourceHtml, status: status, extra: o.extra,
      action: o.action || linkBtn(has ? "Edit" : "Add", 'data-update-field="' + slug + '"', (has ? "Edit " : "Add ") + name.toLowerCase()) });
  }
  function incotermRow() {
    var f = isRead(DOCS.inv) ? DOCS.inv.data.fields || {} : {}, inc = f.incoterm, place = f.namedPlace && f.namedPlace.value ? " " + f.namedPlace.value : "";
    var inland = f.tradeType && /inland/i.test(f.tradeType.value || "");
    if (!inc || !inc.value) return fieldRow("inv", "incoterm", "Incoterm and place", null, { notStated: inland });
    var now = OLD_TERMS[inc.value.toUpperCase()], old = now && inc.source !== "maker" && !inc.kept;
    return fieldRow("inv", "incoterm", "Incoterm and place", inc, { value: inc.value + place, old: old,
      extra: old ? '<p>' + escapeHtml(inc.value) + ' is an old term. The current term is ' + now + '. We keep the original in the record.</p><div class="vr-btns">' + secBtn("Use " + now + place, 'data-inc-use="' + now + '"') + linkBtn("Keep " + inc.value + " as written", 'data-inc-keep="1"') + '</div>' : "" });
  }
  function invoiceRows() {
    var f = DOCS.inv.data.fields || {};
    return [fieldRow("inv", "seller", "Seller", f.seller), fieldRow("inv", "buyer", "Buyer", f.buyer), fieldRow("inv", "trade-type", "Trade type", f.tradeType), incotermRow(),
      fieldRow("inv", "cargo-commodity", "Cargo", f.cargoDescription), fieldRow("inv", "hsn-code", "HSN code", f.hsnCode), fieldRow("inv", "cargo-value", "Cargo value", f.cargoValue),
      fieldRow("inv", "invoice-no-date", "Invoice no. and date", f.invoiceReference)];
  }
  function sizeRow(d) {
    var s = dimensionSummary(d), rows = getDimensionRows(d), lines = d.type === "pdf" && !d.perPackage;
    var maker = rows.some(function (r) { return r.dimensionSource === "maker" || (r.dimensions && r.dimensions.source === "maker"); });
    var src = s.present && d.type === "excel" && rows.length ? "rows " + rows[0].sourceRow + " to " + rows[rows.length - 1].sourceRow : (s.present ? (maker ? "Added by you" : sourceText("pl", rows[0] && rows[0].page)) : "Not on the packing list");
    return valRow({ id: "size", name: "Size per package", value: s.present ? s.present + " of " + s.total + (lines ? " lines" : "") + " have a size" : "", source: src,
      status: !s.present ? ["warn", "Not found"] : (!s.complete ? ["warn", "Some missing"] : (maker ? ["info", "Edited by you"] : ["ok", "Extracted"])),
      action: linkBtn(s.present ? "Edit" : "Add", 'data-open-view="packages"', "Edit size per package") });
  }
  function packingRows() {
    var d = DOCS.pl.data;
    return [fieldRow("pl", "packages", "Packages", d.packageCount), sizeRow(d), fieldRow("pl", "volume", "Volume", d.volume, { notStated: true }), fieldRow("pl", "net-weight", "Net weight", d.netWeight), fieldRow("pl", "gross-weight", "Gross weight", d.grossWeight)];
  }
  function openCount(rows) { return rows.filter(function (h) { return h.indexOf('class="st warn') > -1; }).length; }
  function missCount(rows) { return rows.filter(function (h) { return h.indexOf("</svg>Not found") > -1; }).length; }

  function s1DocRow(key) {
    var doc = DOCS[key], inv = key === "inv", noun = inv ? "commercial invoice" : "packing list";
    var o = { id: key, name: doc.label, drop: 'data-doc="' + key + '"' };
    if (doc.status === "none") {
      o.values = inv ? "Seller, buyer, Incoterm, cargo, HSN code and cargo value." : "Packages, size of each, net weight and gross weight. Excel works best.";
      o.muted = true; o.source = "No file added"; o.status = ["none", "Not added"]; o.action = secBtn("Upload", 'data-pick="' + key + '" aria-label="Upload ' + noun + '"', "upfile");
      return docRow(o);
    }
    o.source = doc.name || "File";
    o.menu = "s1:" + key;
    if (doc.status === "added") { o.values = "We read it when both documents are added."; o.muted = true; o.status = ["none", "Added"]; return docRow(o); }
    if (doc.status === "reading") { o.values = "Reading the file"; o.muted = true; o.status = ["info", "Reading"]; return docRow(o); }
    if (doc.status === "error") { o.values = doc.error || "We could not read this file. Add a clearer copy."; o.muted = true; o.status = ["bad", "Could not read"]; o.action = linkBtn("Replace", 'data-pick="' + key + '"', "Replace " + noun); return docRow(o); }
    if (doc.status === "workbook" || (key === "pl" && s1.changeSheet && s1.workbook)) {
      var names = s1.workbook.SheetNames;
      o.values = names.length + (names.length === 1 ? " worksheet found." : " worksheets found.") + " Pick the one with the packages.";
      o.status = ["warn", "Pick a sheet"]; o.action = linkBtn("Replace", 'data-pick="pl"', "Replace packing list");
      o.extra = '<div class="sheet-pick"><select id="s1Sheet" aria-label="Worksheet"><option value="">Choose a worksheet</option>' + names.map(function (n, i) {
        var rows = window.XLSX.utils.sheet_to_json(s1.workbook.Sheets[n], { header: 1, defval: "", blankrows: false }).length;
        return '<option value="' + i + '"' + (s1.sheetPick === String(i) ? " selected" : "") + '>' + escapeHtml(n) + ' · ' + rows + ' filled rows</option>';
      }).join("") + '</select>' + secBtn("Use this sheet", 'id="s1UseSheet"' + (s1.sheetPick ? "" : " disabled")) + (doc.status === "read" ? linkBtn("Cancel", 'id="s1SheetCancel"') : "") + '</div>';
      return docRow(o);
    }
    if (inv) {
      var rows = invoiceRows(), miss = missCount(rows), open = openCount(rows);
      o.values = (rows.length - miss) + " values read" + (miss ? " · " + miss + " not found" : "");
      o.status = open ? ["warn", open + " to check"] : ["ok", "Read"];
      o.action = linkBtn("View", 'data-source="inv" data-page="1"', "View commercial invoice");
    } else {
      var d = doc.data, n = (d.packages || []).length, prow = packingRows(), popen = openCount(prow);
      o.values = n ? n + " packages read" + (doc.fileType === "excel" ? ' · sheet "' + s1.sheetName + '"' : "") : (d.cargoLines || []).length + " cargo lines read";
      o.status = popen ? ["warn", popen + " to check"] : ["ok", "Read"];
      o.action = doc.fileType === "excel" && s1.workbook && s1.workbook.SheetNames.length > 1 ? linkBtn("Change sheet", 'id="s1ChangeSheet"') : linkBtn("View", 'data-source="pl" data-page="1"', "View packing list");
    }
    return docRow(o);
  }
  function s1Panel(title, sub, inner) { return '<section class="s2n-card val-card"><h2>' + escapeHtml(title) + '</h2><p class="s2n-desc">' + escapeHtml(sub) + '</p>' + inner + '</section>'; }
  // Stage 1 brief, section 7: Item, Value, Source, Status. The last column holds the Edit link.
  function s1Table(name, rows) {
    var head = ["Item", "Value", "Source", "Status"].map(function (h) { return '<span role="columnheader">' + h + '</span>'; }).join("") + '<span role="columnheader" aria-label="Edit"></span>';
    return '<div class="vals tb" role="table" aria-label="' + name + '"><div class="tb-h" role="row">' + head + '</div>' + rows.map(function (h) {
      return h.replace('<div class="vr ', '<div role="row" class="vr ').replace('<span class="vr-n">', '<span role="rowheader" class="vr-n">').replace('<div class="vr-v"><b ', '<div class="vr-v" role="presentation"><b role="cell" ').replace("</b><small>", '</b><small role="cell">')
        .replace('<small role="cell">Added by you</small>', '<small role="cell"><span aria-label="No document">\u2014</span></small>').replace('<div class="vr-s">', '<div role="cell" class="vr-s">').replace('<div class="vr-a">', '<div role="cell" class="vr-a">');
    }).join("") + '</div>';
  }
  function s1Wait(b, p) { return '<div class="val-wait"><b>' + escapeHtml(b) + '</b><p>' + escapeHtml(p) + '</p></div>'; }
  var S1_SAMPLES = [["ok", "Both read"], ["check", "Values to check"], ["differs", "A total differs"], ["over", "Net above gross"]];

  function renderUpload() {
    var any = DOCS.inv.status !== "none" || DOCS.pl.status !== "none", html;
    if (!any) {
      var need = function (title, text) {
        return '<div class="s3-what-item">' + icon("doc") + '<div><b>' + title + '</b><span>' + text + '</span></div></div>';
      };
      html = '<div class="s3-empty"><div class="s3-drop" data-doc="any">' + icon("upfile") + '<h2>Drag and drop both documents here, or click to browse</h2>' +
        '<p>Drop both files here at once. We put each one in the right place. The invoice must be a PDF with selectable text. The packing list can be Excel (best), CSV or PDF.</p>' +
        '<button type="button" class="btn pri b44" data-pick="any">Browse files</button></div>' +
        '<aside class="s3-what"><h2>Required documents</h2><p>Two documents are needed. We read them when both are added.</p>' +
        need("Commercial invoice", "Gives the seller, buyer, Incoterm, cargo, HSN code and cargo value.") +
        need("Packing list", "Gives the packages, the size of each, net weight and gross weight.") + '</aside></div>';
    } else {
      var read = (isRead(DOCS.inv) ? 1 : 0) + (isRead(DOCS.pl) ? 1 : 0), toCheck = 0, left, right;
      // Until both files are added there is nothing to show, so only the two document rows appear.
      var added = (s1Has("inv") ? 1 : 0) + (s1Has("pl") ? 1 : 0), waiting = !read && added < 2 && DOCS.inv.status !== "reading" && DOCS.pl.status !== "reading" && DOCS.pl.status !== "workbook";
      var isum = "Who is trading, on what terms, and what the cargo is worth.", psum = "How many pieces, how big each one is, and how heavy.";
      if (isRead(DOCS.inv)) { var ir = invoiceRows(); toCheck += openCount(ir); left = s1Table("From the invoice", ir); }
      else left = DOCS.inv.status === "reading" ? s1Wait("Reading the invoice", "The values show here when it is read.") : (DOCS.inv.status === "error" ? s1Wait("The invoice could not be read", "Replace the file to see its values here.") : s1Wait("No invoice added", "Seller, buyer, Incoterm, cargo, HSN code and cargo value show here when you add it."));
      if (isRead(DOCS.pl)) { var pr = packingRows(); toCheck += openCount(pr); right = s1Table("From the packing list", pr); }
      else right = DOCS.pl.status === "reading" ? s1Wait("Reading the packing list", "Packages, sizes and weights show here when it is read.") : (DOCS.pl.status === "workbook" ? s1Wait("Pick a worksheet first", "Packages, sizes and weights show here after you pick the sheet.") : (DOCS.pl.status === "error" ? s1Wait("The packing list could not be read", "Replace the file to see its values here.") : s1Wait("No packing list added", "Packages, sizes and weights show here when you add it.")));
      html = '<section class="s2n-card doc-card"><div class="doc-h"><div><h2>Documents</h2><p class="s2n-desc">The invoice gives trade details and value. The packing list gives size and weight.</p></div><span>' + (waiting ? added + " of 2 added" : read + " of 2 read") + (toCheck ? " · " + toCheck + " to check" : "") + '</span></div><div class="drs">' + s1DocRow("inv") + s1DocRow("pl") + '</div></section>' +
        (waiting ? "" : '<div class="val-grid one">' + s1Panel("From the invoice", isum, left) + s1Panel("From the packing list", psum, right) + '</div>');
      if (isRead(DOCS.pl) && !(DOCS.pl.data.packages || []).length && (DOCS.pl.data.cargoLines || []).length) {
        html += '<section class="s2n-card"><h2>Cargo lines from the packing list</h2><p class="s2n-desc">This PDF groups packages by cargo line. Each group stays as one line.</p>' + renderCargoLines(DOCS.pl.data.cargoLines) + '</section>';
      }
      if (!waiting) html += '<p class="pg-note">Each value has one source. Nothing here is approved yet.</p>';
    }
    $("#s1Content").innerHTML = html + sampleChips("data-s1-sample", S1_SAMPLES);
  }

  function renderPackageView() {
    var data = isRead(DOCS.pl) ? DOCS.pl.data : {}, pk = data.packages || [];
    var html = renderSummaryStrip(data);
    if (pk.length) html += '<section class="s2n-card"><h2>Package rows</h2><p class="s2n-desc">Compare the count, sizes and weights with your packing list.</p>' + renderPackageTable(pk) + '</section>';
    else {
      html += '<section class="s2n-card"><h2>Cargo lines</h2><p class="s2n-desc">This PDF groups packages by cargo line. It does not list each package.</p>' + renderCargoLines(data.cargoLines || []);
      if (!dimensionSummary(data).complete) html += '<div class="s1-dimension-update size-add"><p class="s2n-desc">Sizes are not on this packing list. You can add them now or later.</p>' + secBtn("Add sizes", "data-update-dimensions") + '<div class="s1-dimension-editor-host"></div></div>';
      html += '</section>';
    }
    $("#s1Content").innerHTML = html;
  }
  var PKG_COLS = [["lengthM", "Length (m)", 3], ["widthM", "Width (m)", 3], ["heightM", "Height (m)", 3], ["netKg", "Net (kg)", 2], ["grossKg", "Gross (kg)", 2]];
  function renderPackageTable(pk) {
    var html = '<div class="pk-wrap"><table class="pk"><thead><tr><th>Package</th>' + PKG_COLS.map(function (c) { return '<th class="num">' + c[1] + '</th>'; }).join("") + '<th><span class="s2-visually-hidden">Edit</span></th></tr></thead><tbody>';
    pk.forEach(function (p, i) {
      var over = p.netKg != null && p.grossKg != null && p.netKg > p.grossKg;
      if (s1.editPkg === i) {
        html += '<tr class="ed" data-pkg-edit><th scope="row">' + escapeHtml(p.packageNo) + '</th>' + PKG_COLS.map(function (c) { return '<td class="num"><input type="number" min="0" step="any" data-pk="' + c[0] + '" aria-label="' + escapeHtml(p.packageNo + " " + c[1]) + '" value="' + (p[c[0]] == null ? "" : p[c[0]]) + '"></td>'; }).join("") + '<td></td></tr>' +
          '<tr class="ed-b"><td colspan="7"><div><span>We keep what the packing list says next to your change. The Checker sees both.</span>' + secBtn("Save change", 'data-pk-save="' + i + '"') + linkBtn("Cancel", "data-pk-cancel") + '</div></td></tr>';
        return;
      }
      html += '<tr' + (over ? ' class="over"' : "") + '><th scope="row">' + escapeHtml(p.packageNo) + (p.orig ? st("info", "Edited by you", true) : "") + (over ? st("bad", "Net above gross", true) : "") + '</th>' + PKG_COLS.map(function (c) {
        var was = p.orig && p.orig[c[0]] !== p[c[0]] ? '<small>Was ' + (p.orig[c[0]] == null ? "empty" : escapeHtml(fmt(p.orig[c[0]], c[2]))) + '</small>' : "";
        return '<td class="num">' + (p[c[0]] == null ? '<span class="mut">Not found</span>' : escapeHtml(c[2] === 3 && Math.round(p[c[0]] * 100) / 100 === p[c[0]] ? p[c[0]].toFixed(2) : fmt(p[c[0]], c[2]))) + was + '</td>';
      }).join("") + '<td class="num">' + linkBtn("Edit", 'data-pk-edit="' + i + '"', "Edit " + p.packageNo) + '</td></tr>';
    });
    return html + '</tbody></table></div><p class="pg-note">One row for each package on the packing list. Sizes in metres, weights in kilograms.</p>';
  }
  function savePackage(i) {
    var p = DOCS.pl.data.packages[i], row = document.querySelector("[data-pkg-edit]"), next = {}, bad = false;
    PKG_COLS.forEach(function (c) { var raw = row.querySelector('[data-pk="' + c[0] + '"]').value.trim(), n = raw === "" ? null : Number(raw); if (n != null && !(n > 0)) bad = true; next[c[0]] = n; });
    if (bad) { showToast("Enter numbers above zero, or leave the box empty."); return; }
    var changed = PKG_COLS.some(function (c) { return next[c[0]] !== p[c[0]]; });
    if (changed) {
      if (!p.orig) { p.orig = {}; PKG_COLS.forEach(function (c) { p.orig[c[0]] = p[c[0]]; }); }
      if (["lengthM", "widthM", "heightM"].some(function (k) { return next[k] !== p[k]; })) p.dimensionSource = "maker";
      PKG_COLS.forEach(function (c) { p[c[0]] = next[c[0]]; });
      recomputePackages(DOCS.pl.data); s1.totalsChoice = {};
    }
    s1.editPkg = null; renderStage1();
    if (changed) showToast("Saved. The Checker sees both values.");
  }
  function stripCell(label, ic, slug, field, emptyText) {
    var has = field && field.value;
    return '<section class="s1-strip-cell s1-value-row"><div class="s1-strip-label"><span class="s1-strip-ico"><svg viewBox="0 -960 960 960" aria-hidden="true"><path d="' + STRIP_ICON[ic] + '"/></svg></span><span>' + escapeHtml(label) + '</span></div><div class="s1-field-value s1-strip-value">' +
      (has ? '<b>' + escapeHtml(field.value) + '</b>' : '<span class="s1-strip-empty">' + escapeHtml(emptyText) + '</span>' + linkBtn("Add", 'data-update-field="' + slug + '"', "Add " + label.toLowerCase())) + '</div></section>';
  }




  function renderMapping() {
    var html = '<section class="s1-panel"><div class="s1-panel-head"><div><h2>Match the columns</h2><p>These matches are suggested from the header names. Confirm the field and unit before reading package rows.</p></div></div><div class="s1-sheet-meta"><b>' + escapeHtml(s1.sheetName) + '</b><span>' + escapeHtml(DOCS.pl.name) + ' · ' + dataRowCount() + ' data rows</span></div><div class="s1-mapping-table"><div class="s1-mapping-head"><span>SHEET COLUMN</span><span>OUR FIELD</span><span>UNIT</span><span>STATUS</span></div>';
    s1.mapping.forEach(function (m, i) {
      var unit = ["length", "width", "height", "dimensions", "netWeight", "unitNetWeight", "grossWeight", "volume"].includes(m.field) ? '<select class="s1-map-select unit" data-map-unit="' + i + '">' + unitOptions(m.field, m.unit) + '</select>' : '<span class="s1-map-dash">—</span>';
      html += '<div class="s1-map-row' + (m.field === "ignore" ? " ignored" : "") + '"><div class="s1-map-source"><b>' + escapeHtml(m.label) + '</b><small>Column ' + (m.index + 1) + '</small></div><div><select class="s1-map-select" data-map-field="' + i + '"' + (m.locked ? " disabled" : "") + '>' + mappingOptions(m.field) + '</select></div><div>' + unit + '</div><div>' + (m.locked ? pill("miss", "Ignored") : pill(m.suggested ? "prov" : "miss", m.suggested ? "Suggested" : "Unmatched")) + '</div></div>';
    });
    html += '</div><div class="s1-note info"><b>Check once</b><p>Sizes are kept in metres and weights in kilograms. Price columns are ignored.</p></div></section>';
    $("#s1Content").innerHTML = html;
  }
  function renderStage1() {
    var screen = s1.screen, crumb = "Cargo scope", title = "Stage 1 · Cargo scope", subtitle = "Add both documents first. Then we read each value and show where it came from.";
    var hint = "Add both documents to continue.", action = "packages", label = "Continue to package rows", disabled = true, backLabel = "";
    if (screen === "upload") {
      renderUpload();
      var i = DOCS.inv.status, p = DOCS.pl.status, blockers = findBlockers();
      var perPkg = !isRead(DOCS.pl) || !!(DOCS.pl.data.packages || []).length;
      if (!perPkg) { action = "totals"; label = "Continue to totals"; }
      if (i === "reading" || p === "reading") hint = "Reading your documents.";
      else if (i === "error" || p === "error") hint = "Replace the " + (i === "error" ? "invoice" : "packing list") + " to continue.";
      else if (p === "workbook" || s1.changeSheet) hint = "Pick the worksheet with the packages to continue.";
      else if (i === "none" && p === "none") hint = "Add both documents to continue.";
      else if (i === "none") hint = p === "added" ? "Add the commercial invoice too. We read both together." : "Add the commercial invoice to continue.";
      else if (p === "none") hint = i === "added" ? "Add the packing list too. We read both together." : "Add the packing list to continue.";
      else {
        disabled = false;
        var open = openCount(invoiceRows()) + openCount(packingRows());
        hint = blockers.length ? "Net weight is above gross weight. You fix it on the next screens." : (open ? "You can continue. Values not found stay open." : (perPkg ? "Both documents are read. Check the package rows next." : "Both documents are read. Check the totals next."));
      }
    } else if (screen === "mapping") {
      crumb = "Match columns"; title = "Stage 1 · Match columns"; subtitle = "Check which column holds which value, and confirm each unit.";
      renderMapping(); action = "confirm-mapping"; label = "Use these columns"; disabled = !mappingValid();
      hint = disabled ? "Match at least one column and choose its unit." : "We never guess a unit. Columns you skip can be added later."; backLabel = "Back to documents";
    } else if (screen === "packages") {
      subtitle = "Check the package rows and the source totals, then continue.";
      renderPackageView(); action = "totals"; label = "Continue to totals"; disabled = !isRead(DOCS.pl) || s1.editPkg != null;
      hint = s1.editPkg != null ? "Save or cancel your change to continue." : "Check the package rows, then compare the totals."; backLabel = "Back to documents";
    } else if (screen === "totals") {
      crumb = "Check totals"; title = "Stage 1 · Check totals"; subtitle = "We add up the package rows and compare them with the total on your packing list.";
      renderTotals(); var tm = totalsModel();
      action = "stage2"; label = "Continue to commerce and movement"; disabled = tm.blockers.length > 0 || tm.unresolved.length > 0;
      if (tm.over.length) hint = "Fix " + (tm.over.length === 1 ? tm.over[0].name : tm.over.length + " packages") + " to continue.";
      else if (tm.blockers.length) hint = "Fix the weights to continue.";
      else if (tm.unresolved.length) hint = tm.unresolved.length === 1 ? "Choose a " + tm.unresolved[0].label.toLowerCase() + " to continue." : "Choose a value for each total that differs.";
      else hint = tm.anyDeclared ? "Totals are checked. Nothing here is approved yet." : "No totals to compare. You can continue.";
      backLabel = (DOCS.pl.data.packages || []).length ? "Back to package rows" : "Back to documents";
    }
    $("#s1Title").textContent = title;
    $("#s1Subtitle").textContent = subtitle;
    $("#s1Caption").hidden = !(DOCS.inv.sample || DOCS.pl.sample);
    $("#hint").textContent = hint;
    $("#s1Back").hidden = !backLabel;
    $("#s1BackLabel").textContent = backLabel;
    $("#go").dataset.action = action;
    $("#go").textContent = label;
    $("#go").disabled = disabled;
  }


  async function readInvoiceFile(file) {
    var raw = await readPdf(file);
    var parsed = parseDocument("inv", raw);
    parsed.pages = raw.pages;
    parsed.pageCount = raw.pageCount;
    enrichInvoice(parsed, raw);
    return parsed;
  }

  async function readPackingListFile(file, fileType) {
    if (fileType === "excel") {
      if (!window.XLSX) throw new Error("The Excel reader could not load. Check your internet connection and try again.");
      var bytes = new Uint8Array(await file.arrayBuffer());
      var workbook = window.XLSX.read(bytes, { type: "array", cellDates: true });
      if (!workbook.SheetNames || !workbook.SheetNames.length) throw new Error("No worksheets were found in this file.");
      return { kind: "workbook", workbook: workbook, sheetNames: workbook.SheetNames.slice() };
    }
    var raw = await readPdf(file);
    var fallback = parseDocument("pl", raw);
    var parsed = derivePdfPacking(raw, fallback);
    parsed.cargoLines = parsed.items;
    return { kind: "pdf", data: parsed };
  }

  function s1Has(key) { var d = DOCS[key]; return d.status !== "none" && !(d.status === "error" && !d.file); }
  // Reading starts only when both documents are added. A file replaced later is read straight away.
  function readWhenReady() {
    if (!s1Has("inv") || !s1Has("pl")) { s1.screen = "upload"; renderStage1(); return; }
    ["inv", "pl"].forEach(function (k) { if (DOCS[k].status === "added") readDocument(k); });
  }
  async function readDocument(key) {
    var doc = DOCS[key], token = ++doc.token;
    doc.status = "reading"; doc.data = null; doc.error = "";
    if (key === "pl") { s1.workbook = null; s1.sheetName = ""; s1.sheetRows = []; s1.mapping = []; s1.columns = []; s1.sheetPick = ""; s1.changeSheet = false; s1.editPkg = null; }
    s1.totalsChoice = {}; s1.screen = "upload";
    renderStage1();
    var out, err = null;
    try { out = key === "inv" ? await readInvoiceFile(doc.file) : await readPackingListFile(doc.file, doc.fileType); } catch (e) { err = e; }
    if (doc.token !== token) return;
    if (err) { doc.status = "error"; doc.error = err.message || "We could not read this file. Add a clearer copy."; }
    else if (key === "inv") { doc.data = out; doc.status = "read"; }
    else if (out.kind === "workbook") {
      s1.workbook = out.workbook; doc.data = null; doc.status = "workbook";
      if (s1.workbook.SheetNames.length === 1) { useSheet(0); return; }
    } else { doc.data = out.data; doc.status = "read"; }
    renderStage1();
  }
  function useSheet(i) {
    prepareWorkbookMapping(s1.workbook.SheetNames[i]);
    s1.changeSheet = false;
    if (mappingIsClear()) applyWorkbookRows(); else { DOCS.pl.status = "workbook"; s1.screen = "mapping"; renderStage1(); }
  }
  function resetTrade() { stage2State.tradeContext = null; stage2State.tradeContextConfirmed = false; stage2State.suggestedTradeContext = null; stage2State.tradeManual = false; }

  function handleUpload(key, file) {
    var doc = DOCS[key];
    if (!file) return;
    var isPdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
    var isExcel = /\.(xlsx|xls|csv)$/i.test(file.name) || /spreadsheet|excel|csv/i.test(file.type || "");
    var problem = !file.size ? "This file is empty. Choose another file." : (key === "inv" && !isPdf ? "The commercial invoice must be a PDF." : (key === "pl" && !isPdf && !isExcel ? "Choose an Excel (.xlsx, .xls, .csv) or PDF packing list." : ""));
    doc.token++;
    doc.name = file.name; doc.data = null; doc.sample = false; doc.error = problem;
    if (problem) { doc.status = "error"; doc.file = null; s1.screen = "upload"; renderStage1(); return; }
    doc.file = file; doc.url = fileUrl(file); doc.fileType = key === "inv" ? "pdf" : (isExcel ? "excel" : "pdf");
    if (key === "inv") resetTrade();
    else { s1.workbook = null; s1.sheetName = ""; s1.sheetPick = ""; s1.changeSheet = false; }
    doc.status = "added"; s1.totalsChoice = {}; s1.editPkg = null;
    readWhenReady();
  }
  // Several files at once: Excel goes to the packing list, a PDF is placed by its name, then by the free place.
  function addFiles(files, target) {
    var list = Array.prototype.slice.call(files || []);
    if (list.length === 1 && target !== "any") { handleUpload(target, list[0]); return; }
    var used = {}, later = [], skipped = [];
    list.forEach(function (f) {
      var k = /\.(xlsx|xls|csv)$/i.test(f.name) || /pack|(^|[^a-z])pl([^a-z]|$)/i.test(f.name) ? "pl" : (/inv/i.test(f.name) ? "inv" : null);
      if (k && !used[k]) { used[k] = true; handleUpload(k, f); } else later.push(f);
    });
    later.forEach(function (f) { var k = !used.inv ? "inv" : (!used.pl ? "pl" : null); if (k) { used[k] = true; handleUpload(k, f); } else skipped.push(f.name); });
    if (skipped.length) showToast("Not added: " + skipped.join(", ") + ". This step needs one invoice and one packing list.");
  }

  function applyWorkbookRows() {
    DOCS.pl.data = parseExcelRows(); DOCS.pl.status = "read"; DOCS.pl.fileType = "excel";
    s1.screen = "upload"; s1.totalsChoice = {}; s1.editPkg = null; renderStage1();
  }

  function removeFile(key) {
    var doc = DOCS[key], keep = {}, keepS1 = {}, keepS2 = Object.assign({}, stage2State);
    Object.keys(doc).forEach(function (k) { keep[k] = doc[k]; });
    ["workbook", "sheetName", "sheetRows", "sheetRowOffset", "headerRowIndex", "mapping", "columns", "totalsChoice", "sheetPick"].forEach(function (k) { keepS1[k] = s1[k]; });
    doc.token++; doc.file = null; doc.url = ""; doc.status = "none"; doc.name = ""; doc.error = ""; doc.data = null; doc.sample = false; doc.fileType = key === "inv" ? "pdf" : null;
    if (key === "inv") resetTrade(); else { s1.workbook = null; s1.sheetName = ""; s1.sheetPick = ""; s1.changeSheet = false; }
    s1.totalsChoice = {}; s1.screen = "upload"; renderStage1();
    showUndo(doc.label + " removed", function () {
      if (doc.status !== "none") return;
      Object.assign(doc, keep, { token: doc.token + 1 });
      if (key === "pl") Object.assign(s1, keepS1); else Object.assign(stage2State, { tradeContext: keepS2.tradeContext, tradeContextConfirmed: keepS2.tradeContextConfirmed, tradeManual: keepS2.tradeManual });
      s1.totalsChoice = keepS1.totalsChoice;
      if (doc.status === "reading") doc.status = "added"; // it was removed while being read
      if (doc.status === "added") readWhenReady(); else renderStage1();
    });
  }
  MENU.s1 = { replace: function (k) { s1.pickAny = false; $("#f-" + k).click(); }, remove: removeFile };

  /* Sample files. The packing list is a real workbook, read by the same code as an uploaded one. */
  function loadStage1Sample(kind) {
    if (!window.XLSX) { showToast("The Excel reader has not loaded. Check your connection and try again."); return; }
    var X = window.XLSX, rows = [["Package No", "Length (m)", "Width (m)", "Height (m)", "Net Weight (kg)", "Gross Weight (kg)"]], net = 0, gross = 0;
    for (var i = 1; i <= 14; i++) {
      var r = i <= 5 ? [2.24, 2.14, 1.47, 4050, 4500] : (i === 8 || i === 9 ? [2.2, 0.9, 0.94, 1350, 1490] : [5.5, 1.3, 1.33, 3150, 3500]);
      if (kind === "over" && i === 7) r[3] = 3650;
      if (kind === "differs" && i <= 2) r[4] = 4110;
      rows.push(["PKG-" + (i < 10 ? "0" : "") + i].concat(r)); net += r[3]; gross += r[4];
    }
    if (kind === "differs") gross = 49980;
    rows.push(["Total (14 packages)", "", "", "", net, gross]);
    var wb = X.utils.book_new();
    X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([["Packing list PL-4471 (sample)"]]), "Cover");
    X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet(rows), "Packages");
    X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([["Notes (sample)"]]), "Notes");
    X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([["Marks (sample)"]]), "Marks");
    var f = function (v, p) { return { value: v, page: p || 1 }; }, check = kind === "check";
    var fields = { seller: f("[Seller name]"), buyer: check ? null : f("[Buyer name]"), tradeType: f("Import"), incoterm: f(check ? "C&F" : "CIF"), namedPlace: f("Mumbai"), cargoDescription: f("Industrial equipment"), hsnCode: check ? null : f("[HSN code]"), cargoValue: f("[Amount] INR", 2), invoiceReference: f("INV-4471 · [date]") };
    var pageText = function (p) { return "SAMPLE INVOICE · page " + p + "\n\n" + Object.keys(fields).filter(function (k) { return fields[k] && fields[k].page === p; }).map(function (k) { return k.replace(/([A-Z])/g, " $1").toLowerCase() + ": " + fields[k].value; }).join("\n"); };
    Object.assign(DOCS.inv, { status: "read", name: "INV-4471.pdf", error: "", file: null, url: "", sample: true, fileType: "pdf", token: DOCS.inv.token + 1, data: { fields: fields, meta: {}, pages: [{ number: 1, text: pageText(1) }, { number: 2, text: pageText(2) }] } });
    Object.assign(DOCS.pl, { name: "PL-4471.xlsx", error: "", file: null, url: "", sample: true, fileType: "excel", token: DOCS.pl.token + 1 });
    resetTrade(); s1.workbook = wb; s1.sheetPick = "1"; useSheet(1); refreshFieldCounts();
    if (kind === "differs" || kind === "over") { s1.screen = "totals"; renderStage1(); }
  }





  // Plain text of a page or worksheet, with the line that holds the value marked.
  function sourceLines(lines, on) {
    $("#sourceText").innerHTML = lines.map(function (t, i) { return on(t, i) ? '<mark>' + escapeHtml(t) + '</mark>' : escapeHtml(t); }).join("\n");
    var m = $("#sourceText mark"); if (m) m.scrollIntoView({ block: "center" });
  }
  function showSource(key, pageNumber, value, label, rowNo) {
    var doc = DOCS[key];
    if (!isRead(doc)) return;
    if (doc.fileType === "excel") {
      var sheet = s1.workbook && s1.workbook.Sheets[s1.sheetName], top = sheet && sheet["!ref"] ? window.XLSX.utils.decode_range(sheet["!ref"]).s.r : 0;
      var rows = sheet ? window.XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", blankrows: true }).map(function (r, i) { return { n: top + i + 1, t: r.join(" | ") }; }).filter(function (r) { return r.t.replace(/[ |]/g, ""); }) : [];
      $("#sourceTitle").textContent = doc.name;
      $("#sourceMeta").textContent = s1.sheetName + " · original worksheet values";
      $("#sourcePdf").hidden = true; $("#sourceDialog").classList.add("text-only"); $("#sourceDialog").showModal();
      var cells = rowNo || !value ? [] : pvFind(rows.map(function (r) { return r.t.split(" | ").map(function (c) { return { s: c, row: r.n }; }); }), value, label).map(function (c) { return c.row; });
      sourceLines(rows.map(function (r) { return r.t; }), function (t, i) { return rowNo ? rows[i].n === rowNo : cells.indexOf(rows[i].n) > -1; }); return;
    }
    var page = doc.data.pages && doc.data.pages.find(function (p) { return p.number === Number(pageNumber); });
    if (!page) return;
    $("#sourceTitle").textContent = doc.name;
    $("#sourceMeta").textContent = "Page " + page.number + (doc.sample ? " · Sample document" : " · The preview stays in this browser.");
    $("#sourceDialog").classList.toggle("text-only", !doc.url); $("#sourcePdf").hidden = !doc.url; $("#sourceDialog").showModal();
    if (doc.url) { if (!sourcePane) sourcePane = pdfPane($("#sourcePdf")); sourcePane.show({ url: doc.url, name: doc.name, page: page.number, value: value, label: label }); }
    var lines = (page.text || "No selectable text found.").split("\n"), hit = value ? pvFind(lines.map(function (t) { return [{ s: t }]; }), value, label).map(function (c) { return c.s; }) : [];
    sourceLines(lines, function (t) { return t.length < 160 && hit.indexOf(t) > -1; });
  }

    function setStage(stage) {
    $("#stage1").hidden = stage !== 1;
    $("#stage2").hidden = stage !== 2;
    $("#stage3").hidden = stage !== 3;
    $("#stage4").hidden = stage !== 4;
    $("#stage5").hidden = stage !== 5;
    $("#stage6").hidden = stage !== 6;
    if (stage === 2) renderStage2();
    if (stage === 3) renderStage3();
    if (stage === 4) renderStage4();
    if (stage === 5) renderStage5();
    if (stage === 6) renderStage6();
    s5User();
    window.scrollTo({ top: 0, behavior: "auto" });
  }




  var S2_CONTEXT = {
    port: { name: "Port / ICD arrival", docs: "Bill of lading, bill of entry and delivery order apply." },
    oem: { name: "OEM factory dispatch", docs: "Shipping documents follow later." },
    domestic: { name: "Domestic", docs: "E-way bill and LR come at handoff." }
  };

  function renderStage2Invoice(invoice) {
    var read = isRead(DOCS.inv), summary = $("#s2InvSummary");
    summary.hidden = read;
    summary.innerHTML = read ? "" : '<span>No invoice read yet. Go back to cargo scope and add the commercial invoice.</span><button type="button" class="s2n-textbtn" data-go-stage1>Back to cargo scope</button>';
    var f = (invoice && invoice.fields) || {};
    $("#s2InvRows").innerHTML = read ? s1Table("Parties and terms", [fieldRow("inv", "seller", "Seller", f.seller), fieldRow("inv", "buyer", "Buyer", f.buyer), fieldRow("inv", "trade-type", "Trade type", f.tradeType), incotermRow()]) : "";
  }

  function stage2Todos() {
    var todos = [];
    if (!stage2State.tradeContextConfirmed) todos.push("choose the trade context");
    if (!stage2State.inspectionSite) todos.push("choose the inspection site");
    if (!(stage2State.siteName || "").trim()) todos.push("add the start site name");
    return todos;
  }
  function updateStage2Hint() {
    var todos = stage2Todos();
    var text = "Stage 2 is complete. Planning documents are next.";
    if (todos.length) {
      text = "To continue, " + (todos.length > 1 ? todos.slice(0, -1).join(", ") + " and " + todos[todos.length - 1] : todos[0]) + ".";
    }
    $("#s2Hint").textContent = text;
    $("#continue-stage3").disabled = todos.length > 0;
  }

  function renderStage2() {
    var invoice = isRead(DOCS.inv) ? DOCS.inv.data : null;
    renderStage2Invoice(invoice);

    var tradeKind = invoice && invoice.fields && invoice.fields.tradeType ? String(invoice.fields.tradeType.value || "").toLowerCase() : "";
    var fromInvoice = tradeKind === "import" ? "port" : tradeKind === "export" ? "oem" : tradeKind === "inland" ? "domestic" : null;
    stage2State.suggestedTradeContext = fromInvoice;
    if (!stage2State.tradeManual) {
      stage2State.tradeContext = fromInvoice;
      stage2State.tradeContextConfirmed = !!fromInvoice;
    }
    var shownTrade = stage2State.tradeContext;
    document.querySelectorAll("[data-context]").forEach(function (button) {
      var selected = button.dataset.context === shownTrade;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    });
    var open = !!stage2State.tradeOpen || !shownTrade;
    $("#s2TradeBar").hidden = !shownTrade;
    $("#s2TradeChoices").hidden = !open;
    $("#s2TradeChange").setAttribute("aria-expanded", open ? "true" : "false");
    $("#s2TradeChange").textContent = open ? "Close" : "Change";
    if (shownTrade) {
      var auto = !stage2State.tradeManual && !!fromInvoice;
      var kindLabel = auto ? tradeKind.charAt(0).toUpperCase() + tradeKind.slice(1) + " · " : "";
      $("#s2TradeValue").textContent = kindLabel + S2_CONTEXT[shownTrade].name;
      $("#s2TradeNote").textContent = (auto ? "Preselected from the invoice. " : "Chosen by you. ") + S2_CONTEXT[shownTrade].docs;
    }

    document.querySelectorAll("[data-site]").forEach(function (button) {
      var selected = button.dataset.site === stage2State.inspectionSite;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    });
    if (document.activeElement !== $("#s2SiteName")) $("#s2SiteName").value = stage2State.siteName || "";
    if (document.activeElement !== $("#s2Destination")) $("#s2Destination").value = stage2State.destination || "";
    s2PlaceNotes();

    document.querySelectorAll("[data-movement]").forEach(function (button) {
      var selected = button.dataset.movement === stage2State.movementType;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    });
    var tendered = stage2State.movementType === "tendered";
    $("#s2Sample").hidden = !(DOCS.inv.sample || DOCS.pl.sample);
    document.querySelectorAll(".steps-4").forEach(function (n) { n.textContent = "4A · 4B · 4C · 4D"; });
    $("#s2TrackBadge").innerHTML = "<i></i>" + (tendered ? "Tendered · repeat corridor" : "One-time movement");
    updateStage2Hint();
  }


  function goBack() {
    s1.editPkg = null;
    s1.screen = s1.screen === "totals" && (DOCS.pl.data.packages || []).length ? "packages" : "upload";
    renderStage1();
  }

  function openDimensionsEditor(button) {
    if (!isRead(DOCS.pl)) return;
    var card = button.closest(".s1-dimension-update") || button.closest(".s1-inline-alert");
    var host = card && card.querySelector(".s1-dimension-editor-host");
    var rows = getDimensionRows(DOCS.pl.data);
    if (!host) return;
    if (!rows.length) {
      host.innerHTML = '<p class="s1-muted">No cargo lines or package rows were found to attach dimensions to.</p>';
      return;
    }
    var options = rows.map(function (row, index) {
      var label = DOCS.pl.data.type === "pdf" && !DOCS.pl.data.perPackage
        ? (row.name || "Cargo line " + (index + 1)) + (row.quantity != null ? " · " + fmt(row.quantity, 0) + " " + (row.unit || "packages") : "")
        : (row.packageNo || row.description || "Package row " + (index + 1));
      return '<option value="' + index + '">' + escapeHtml(label) + '</option>';
    }).join("");
    host.innerHTML = '<div class="s1-dimension-editor">' +
      '<label class="s1-dimension-select">Cargo line / package row<select class="s1-inline-input" data-dimension-row>' + options + '</select></label>' +
      '<div class="s1-dimension-grid">' +
        '<label class="s1-dimension-field">Length<input class="s1-inline-input" type="number" min="0.001" step="0.001" data-dim-field="length" placeholder="0.00"></label>' +
        '<label class="s1-dimension-field">Width<input class="s1-inline-input" type="number" min="0.001" step="0.001" data-dim-field="width" placeholder="0.00"></label>' +
        '<label class="s1-dimension-field">Height<input class="s1-inline-input" type="number" min="0.001" step="0.001" data-dim-field="height" placeholder="0.00"></label>' +
      '</div>' +
      '<label class="s1-dimension-select">Unit for all three dimensions<select class="s1-inline-input" data-dim-unit><option value="m">Metres (m)</option><option value="cm">Centimetres (cm)</option><option value="mm">Millimetres (mm)</option></select></label>' +
      '<label class="s1-dimension-confirm"><input type="checkbox" data-dim-confirm><span>I confirm these dimensions apply to every package represented by this line or row.</span></label>' +
      '<div class="s1-dimension-footer"><button type="button" class="btn sec b44" data-save-dimensions>Save dimensions</button><button type="button" class="lk" data-cancel-dimensions>Cancel</button></div>' +
      '<p class="s1-muted">Sizes are kept in metres and marked as added by you.</p>' +
      '</div>';
    host.hidden = false;
    var fill = function () {
      var index = Number(host.querySelector("[data-dimension-row]").value);
      var row = rows[index], dims = row && (row.dimensions || row);
      ["length", "width", "height"].forEach(function (key) {
        var val = dims && dims[key + "M"];
        var input = host.querySelector('[data-dim-field="' + key + '"]');
        if (input) input.value = val == null ? "" : String(val);
      });
      var confirm = host.querySelector("[data-dim-confirm]");
      if (confirm) confirm.checked = false;
    };
    var firstMissing = rows.findIndex(function (row) { return !getRowDimensions(row); });
    if (firstMissing >= 0) host.querySelector("[data-dimension-row]").value = String(firstMissing);
    host.querySelector("[data-dimension-row]").addEventListener("change", fill);
    fill();
  }

  function savePackageDimensions(button) {
    if (!isRead(DOCS.pl)) return;
    var editor = button.closest(".s1-dimension-editor");
    if (!editor) return;
    var rows = getDimensionRows(DOCS.pl.data);
    var row = rows[Number(editor.querySelector("[data-dimension-row]").value)];
    if (!row) return;
    if (!editor.querySelector("[data-dim-confirm]").checked) {
      showToast("Confirm that these dimensions apply to every package in the selected line or row.");
      return;
    }
    var unit = editor.querySelector("[data-dim-unit]").value;
    var length = convertM(editor.querySelector('[data-dim-field="length"]').value, unit);
    var width = convertM(editor.querySelector('[data-dim-field="width"]').value, unit);
    var height = convertM(editor.querySelector('[data-dim-field="height"]').value, unit);
    if ([length, width, height].some(function (value) { return value == null || value <= 0; })) {
      showToast("Enter a length, width and height above zero.");
      return;
    }
    var dimensions = { lengthM: length, widthM: width, heightM: height, source: "maker", appliesToGroup: true };
    if (DOCS.pl.data.type === "pdf" && !DOCS.pl.data.perPackage) row.dimensions = dimensions;
    else {
      row.lengthM = length; row.widthM = width; row.heightM = height; row.dimensionSource = "maker";
    }
    renderStage1();
    showToast("Sizes added. The packing list stays unchanged.");
  }

  var PIN_PATH = "M480-480q33 0 56.5-23.5T560-560q0-33-23.5-56.5T480-640q-33 0-56.5 23.5T400-560q0 33 23.5 56.5T480-480Zm0 294q122-112 181-203.5T720-552q0-109-69.5-178.5T480-800q-101 0-170.5 69.5T240-552q0 71 59 162.5T480-186Zm0 106Q319-217 239.5-334.5T160-552q0-150 96.5-239T480-880q127 0 223.5 89T800-552q0 100-79.5 217.5T480-80Zm0-480Z";
  var INCOTERM_CODES = ["EXW", "FCA", "FOB", "CFR", "CIF", "CPT", "CIP", "DAP", "DPU", "DDP"];
  function openInvoiceFieldEditor(field, button) {
    var def = FIELD_DEFS[field];
    var row = button.closest(".s1-value-row, .s2-inv-row");
    var cell = row && row.querySelector(".s1-field-value");
    if (!def || !cell) return;
    var label = escapeHtml(def.label);
    var input = "";
    if (def.type === "select") {
      input = '<select class="s1-inline-input" data-field-input="main" aria-label="' + label + '"><option value="">Choose ' + label.toLowerCase() + '</option>' +
        def.options.map(function (o) { return '<option value="' + o + '">' + o + '</option>'; }).join("") + '</select>';
    } else if (def.type === "incoterm") {
      input = '<select class="s1-inline-input" data-field-input="main" aria-label="Incoterm"><option value="">Choose Incoterm</option>' +
        INCOTERM_CODES.map(function (o) { return '<option value="' + o + '">' + o + '</option>'; }).join("") + '</select>' +
        '<div class="s2n-combo"><svg class="s2n-pin" viewBox="0 -960 960 960" aria-hidden="true"><path d="' + PIN_PATH + '"/></svg><input class="s1-inline-input" id="incPlace" type="text" data-field-input="place" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="incPlaceList" autocomplete="off" placeholder="Named place, e.g. Mundra Port" aria-label="Named place"><ul class="s2n-list" id="incPlaceList" role="listbox" aria-label="Named place suggestions" hidden></ul></div>' +
        '<small class="s2n-pick" id="incPlaceNote" aria-live="polite"></small><small class="s4-err" id="incErr" role="alert"></small>';
    } else if (def.type === "money") {
      input = '<input class="s1-inline-input" type="text" maxlength="3" data-field-input="currency" value="INR" placeholder="Currency, e.g. INR" aria-label="Currency">' +
        '<input class="s1-inline-input" type="number" min="0" step="0.01" data-field-input="main" placeholder="Amount" aria-label="Cargo value amount">';
    } else if (def.type === "count") {
      input = '<input class="s1-inline-input" type="number" min="1" step="1" data-field-input="main" placeholder="Number of packages" aria-label="Number of packages">';
    } else if (def.type === "weight" || def.type === "volume") {
      if (def.type === "volume") {
        input = '<div class="s1-unit-field"><input class="s1-inline-input" type="number" min="0" step="0.01" data-field-input="main" placeholder="Enter volume" aria-label="' + label + '"><span class="s1-unit-suffix">m³</span></div>';
      } else {
        input = '<input class="s1-inline-input" type="number" min="0" step="0.01" data-field-input="main" placeholder="Enter value" aria-label="' + label + '">' +
          '<select class="s1-inline-input" data-field-input="unit" aria-label="Unit"><option value="">Choose unit</option><option value="kg">kg</option><option value="t">tonnes</option></select>';
      }
    } else {
      input = '<input class="s1-inline-input" type="text" data-field-input="main" ' + (def.type === "hsn" ? 'inputmode="numeric" ' : '') + 'placeholder="' + escapeHtml(def.placeholder || "Enter " + def.label.toLowerCase()) + '" aria-label="' + label + '">';
    }
    var has = !!(isRead(DOCS[def.doc]) && DOCS[def.doc].data[def.doc === "inv" ? "fields" : def.key] && (def.doc === "pl" || DOCS.inv.data.fields[def.key]));
    if (has && row.classList.contains("vr")) row.classList.add("editing");
    cell.innerHTML = '<div class="s1-inline-edit"><b class="ed-l">' + (has ? "Correct " : "Add ") + escapeHtml(def.label.charAt(0) === "H" || def.label === "Incoterm" ? def.label : def.label.toLowerCase()) + '</b>' + input +
      '<div class="s1-inline-edit-actions"><button type="button" class="btn sec b44" data-save-field="' + field + '">' + (has ? "Save change" : "Save value") + '</button>' +
      '<button type="button" class="lk" data-cancel-field>Cancel</button></div>' +
      '<small class="s1-muted">' + (has ? "We keep what the document says next to your change. The Checker sees both." : "It is marked as added by you. The Checker sees it.") + '</small></div>';
    var s2 = !!row.closest("#stage2");
    $(s2 ? "#s2Hint" : "#hint").textContent = "Save or cancel your change to continue.";
    $(s2 ? "#continue-stage3" : "#go").disabled = true;
    if (def.type === "incoterm") { stage2State.incPlace = null; s2PlaceNotes(); }
    prefillFieldEditor(cell, def);
    var control = cell.querySelector("[data-field-input]");
    if (control) { control.focus(); if (control.select && control.type !== "number") { try { control.select(); } catch (e) {} } }
  }

  function prefillFieldEditor(cell, def) {
    var doc = DOCS[def.doc];
    if (!isRead(doc) || !doc.data) return;
    function set(name, value) { var c = cell.querySelector('[data-field-input="' + name + '"]'); if (c && value != null && value !== "") c.value = value; }
    if (def.doc === "inv") {
      var f = (doc.data.fields || {});
      var cur = f[def.key];
      if (!cur || !cur.value) return;
      if (def.type === "money") { set("currency", cur.currency); set("main", cur.number); }
      else if (def.type === "incoterm") { set("main", cur.value); if (f.namedPlace) { set("place", f.namedPlace.value); stage2State.incPlace = f.namedPlace.place || null; s2PlaceNotes(); } }
      else set("main", cur.value);
    } else {
      var d = doc.data, v = d[def.key];
      if (!v) return;
      if (def.type === "weight") { set("main", v.number); set("unit", "kg"); }
      else set("main", v.number);
    }
  }

  function refreshFieldCounts() {
    if (DOCS.inv.data && DOCS.inv.data.fields) {
      DOCS.inv.data.fieldCount = Object.keys(DOCS.inv.data.fields).filter(function (k) { return DOCS.inv.data.fields[k] && DOCS.inv.data.fields[k].value; }).length;
    }
    var d = DOCS.pl.data;
    if (d && d.type) d.fieldCount = [d.packageCount, d.netWeight, d.grossWeight, d.volume, dimensionSummary(d).complete].filter(Boolean).length;
  }

  function saveInvoiceField(field, button) {
    var def = FIELD_DEFS[field];
    var row = button.closest(".s1-value-row");
    if (!def || !row) return;
    var doc = DOCS[def.doc];
    if (!isRead(doc)) return;
    function ctl(name) { var c = row.querySelector('[data-field-input="' + name + '"]'); return c ? String(c.value || "").trim() : ""; }
    var main = ctl("main");
    // The Stage 1 brief: a named place comes with every Incoterm, for example FOB Mundra.
    if (def.type === "incoterm" && (!main || !ctl("place"))) {
      var bad = row.querySelector('[data-field-input="' + (main ? "place" : "main") + '"]');
      row.querySelectorAll("[data-field-input]").forEach(function (c) { c.removeAttribute("aria-invalid"); c.removeAttribute("aria-describedby"); });
      bad.setAttribute("aria-invalid", "true"); bad.setAttribute("aria-describedby", "incErr");
      $("#incErr").textContent = main ? "Add the named place. Every Incoterm needs one, for example FOB Mundra." : "Choose the Incoterm, or click Cancel.";
      bad.focus(); return;
    }
    if (!main) { showToast("Enter a value or cancel the update."); return; }
    var before = def.doc === "inv" ? (doc.data.fields || {})[def.key] : doc.data[def.key], oldPlace = def.type === "incoterm" && (doc.data.fields || {}).namedPlace;
    if (def.doc === "inv") {
      var f = doc.data.fields = doc.data.fields || {};
      var maker = function (value, extra) { var o = { value: value, source: "maker", page: null }; Object.keys(extra || {}).forEach(function (k) { o[k] = extra[k]; }); return o; };
      if (def.type === "hsn") {
        var digits = main.replace(/\D/g, "");
        if (digits.length < 4 || digits.length > 8) { showToast("An HSN code has 4 to 8 digits."); return; }
        f.hsnCode = maker(main);
      } else if (def.type === "incoterm") {
        f.incoterm = maker(main);
        f.namedPlace = maker(ctl("place"), stage2State.incPlace ? { place: stage2State.incPlace } : {}); // the picked place keeps its latitude and longitude
        doc.data.meta = doc.data.meta || {};
        doc.data.meta.incoterms = main;
      } else if (def.type === "money") {
        var cur = ctl("currency").toUpperCase(), amount = num(main);
        if (!/^[A-Z]{3}$/.test(cur)) { showToast("Enter the 3-letter currency, for example INR."); return; }
        if (amount == null || amount <= 0) { showToast("Enter an amount greater than zero."); return; }
        f.cargoValue = maker(cur + " " + fmt(amount, 2), { number: amount, currency: cur });
      } else {
        f[def.key] = maker(main);
        if (def.key === "tradeType") { doc.data.meta = doc.data.meta || {}; doc.data.meta.tradeType = f.tradeType; }
      }
    } else {
      var n = num(main);
      if (n == null || n <= 0) { showToast("Enter a number greater than zero."); return; }
      var d = doc.data;
      if (def.type === "count") {
        d.packageCount = { value: fmt(n, 0) + " packages", number: n, source: "maker", page: null };
      } else if (def.type === "weight") {
        var unit = ctl("unit");
        if (!unit) { showToast("Choose the unit. We do not guess it."); return; }
        var kg = unit === "t" ? n * 1000 : n;
        d[def.key] = { value: fmt(kg, 2) + " kg", number: kg, source: "maker", page: null };
      } else if (def.type === "volume") {
        d.volume = { value: fmt(n, 2) + " CBM", number: n, source: "maker", page: null };
      }
    }
    // Keep what the document says next to the change.
    var after = def.doc === "inv" ? doc.data.fields[def.key] : doc.data[def.key];
    if (before && before.value) after.orig = before.orig || (before.source === "maker" ? null : { value: before.value + (oldPlace && oldPlace.value ? " " + oldPlace.value : ""), page: before.page, row: before.row, sheet: before.sheet });
    if (def.doc === "pl") s1.totalsChoice = {};
    refreshFieldCounts();
    renderStage1();
    if (!$("#stage2").hidden) renderStage2();
    showToast(before && before.value ? "Saved. The Checker sees both values." : "Saved.");
  }

  document.addEventListener("click", function (event) {
    var target = event.target;
    var pick = target.closest("[data-pick]");
    var source = target.closest("[data-source]");
    var view = target.closest("[data-open-view]");
    var context = target.closest("[data-context]");
    var site = target.closest("[data-site]");
    var movement = target.closest("[data-movement]");
    var updateField = target.closest("[data-update-field]");
    var updateDimensions = target.closest("[data-update-dimensions]");
    var saveDimensions = target.closest("[data-save-dimensions]");
    var cancelDimensions = target.closest("[data-cancel-dimensions]");
    var saveField = target.closest("[data-save-field]");
    var cancelField = target.closest("[data-cancel-field]");
    if (target.closest("[data-go-stage1]")) setStage(1);
    if (updateField) openInvoiceFieldEditor(updateField.dataset.updateField, updateField);
    if (updateDimensions) openDimensionsEditor(updateDimensions);
    if (saveDimensions) savePackageDimensions(saveDimensions);
    if (cancelDimensions) {
      var dimensionHost = cancelDimensions.closest(".s1-dimension-editor-host");
      if (dimensionHost) dimensionHost.innerHTML = "";
    }
    if (saveField) saveInvoiceField(saveField.dataset.saveField, saveField);
    if (cancelField) { renderStage1(); if (!$("#stage2").hidden) renderStage2(); }
    if (pick) { s1.pickAny = pick.dataset.pick === "any"; $("#f-" + (s1.pickAny ? "inv" : pick.dataset.pick)).click(); }
    if (source) showSource(source.dataset.source, source.dataset.page || 1, source.dataset.value, source.dataset.label, Number(source.dataset.rownum));
    if (view) { s1.screen = view.dataset.openView; renderStage1(); window.scrollTo({ top: 0, behavior: "auto" }); }
    var hit = target.closest("[data-s1-sample],[data-inc-use],[data-inc-keep],[data-pk-edit],[data-pk-fix],[data-pk-save],[data-pk-cancel]");
    if (hit) {
      var h = hit.dataset;
      if (h.s1Sample) { loadStage1Sample(h.s1Sample); window.scrollTo({ top: 0, behavior: "auto" }); }
      else if (h.incUse) { var ff = DOCS.inv.data.fields, o = ff.incoterm; ff.incoterm = { value: h.incUse, source: "maker", page: null, orig: { value: o.value + (ff.namedPlace && ff.namedPlace.value ? " " + ff.namedPlace.value : ""), page: o.page } }; renderStage1(); if (!$("#stage2").hidden) renderStage2(); }
      else if (h.incKeep) { DOCS.inv.data.fields.incoterm.kept = true; renderStage1(); if (!$("#stage2").hidden) renderStage2(); }
      else if (h.pkSave) savePackage(Number(h.pkSave));
      else if (h.pkCancel != null) { s1.editPkg = null; renderStage1(); }
      else { s1.editPkg = Number(h.pkEdit || h.pkFix); s1.screen = "packages"; renderStage1(); var first = document.querySelector("[data-pkg-edit] input"); if (first) { first.scrollIntoView({ block: "center" }); first.focus(); } }
    }
    if (target.closest("#s1UseSheet") && s1.sheetPick) useSheet(Number(s1.sheetPick));
    if (target.closest("#s1ChangeSheet")) { s1.changeSheet = true; renderStage1(); $("#s1Sheet").focus(); }
    if (target.closest("#s1SheetCancel")) { s1.changeSheet = false; renderStage1(); }
    if (context) { stage2State.tradeContext = context.dataset.context; stage2State.tradeContextConfirmed = true; stage2State.tradeManual = true; stage2State.tradeOpen = false; renderStage2(); }
    if (target.closest("#s2TradeChange")) { stage2State.tradeOpen = !stage2State.tradeOpen; renderStage2(); }
    if (site) { stage2State.inspectionSite = site.dataset.site; renderStage2(); }
    if (movement) { stage2State.movementType = movement.dataset.movement; renderStage2(); }
    if (target.id === "close-source") $("#sourceDialog").close();
  });

  document.addEventListener("change", function (event) {
    var target = event.target;
    if (target.id === "f-inv" || target.id === "f-pl") {
      var key = target.id === "f-inv" ? "inv" : "pl";
      if (target.files && target.files.length) addFiles(target.files, s1.pickAny ? "any" : key); s1.pickAny = false; target.value = "";
    }
    if (target.hasAttribute("data-map-field")) {
      var i = Number(target.dataset.mapField), m = s1.mapping[i];
      if (m) {
        m.field = target.value; m.suggested = false;
        m.unit = ["length","width","height","netWeight","grossWeight","volume"].includes(m.field) ? suggestUnit(m.label, m.field) : "—";
        renderStage1();
      }
    }
    if (target.hasAttribute("data-map-unit")) {
      var j = Number(target.dataset.mapUnit); if (s1.mapping[j]) { s1.mapping[j].unit = target.value; s1.mapping[j].suggested = false; renderStage1(); }
    }
    if (target.id === "s1Sheet") { s1.sheetPick = target.value; renderStage1(); $("#s1Sheet").focus(); }
  });

  document.addEventListener("input", function (event) {
    if (event.target.id === "s2SiteName") {
      stage2State.siteName = event.target.value;
      stage2State.sitePlace = null;
      updateStage2Hint();
      s2PlaceNotes();
      s2Suggest("start", event.target.value);
    }
    if (event.target.id === "incPlace") {
      stage2State.incPlace = null;
      if (event.target.value.trim()) { event.target.removeAttribute("aria-invalid"); $("#incErr").textContent = ""; }
      s2PlaceNotes();
      s2Suggest("inc", event.target.value);
    }
    if (event.target.id === "s2Destination") {
      stage2State.destination = event.target.value;
      stage2State.destPlace = null;
      s2PlaceNotes();
      s2Suggest("dest", event.target.value);
    }
  });

  $("#go").addEventListener("click", function () {
    if ($("#go").disabled) return;
    var action = $("#go").dataset.action;
    if (action === "confirm-mapping") {
      if (!mappingValid()) return;
      applyWorkbookRows();
      return;
    } else if (action === "packages") {
      s1.screen = "packages";
    } else if (action === "totals") {
      s1.screen = "totals";
    } else if (action === "stage2") {
      setStage(2); return;
    }
    renderStage1();
    window.scrollTo({ top: 0, behavior: "auto" });
  });
  $("#s1Back").addEventListener("click", goBack);
  $("#back-stage1").addEventListener("click", function () { setStage(1); });
  $("#continue-stage3").addEventListener("click", function () { if (!$("#continue-stage3").disabled) setStage(3); });
  ["#draft", "#s2Draft"].forEach(function (id) { $(id).addEventListener("click", function () { keepNow(); }); });

  /* ===== Stage 3 · Planning documents (standalone). Uploaded files are read; sample values show only with the sample chips. ===== */
  // v: value label, value, page. A value in [ ] still needs a real sample. An empty value is shown as "Not given".
  var S3_DOCS = [
    { key: "oem", name: "OEM drawing", purpose: "Gives the cargo centre of gravity.", short: "OEM drawing", match: /oem|drawing|outline/i, file: "OEM-drawing.pdf", line: "7.2 m length · CG marked", src: "OEM drawing p.1",
      v: [["Cargo length", "7.2 m", 1], ["Cargo width", "3.4 m", 1], ["Cargo height", "3.9 m", 1], ["Cargo weight", "62,000 kg", 1], ["CG height", "1.85 m", 1]] },
    { key: "survey", name: "Route survey", purpose: "The main route document.", short: "route survey", match: /route|survey/i, file: "Route-survey.pdf", line: "Princess Dock to Ranebennur · obstructions and bridges listed", src: "Route survey p.1 to 24",
      v: [["Route", "Princess Dock to Ranebennur", 1], ["Route length", "[km]", 1], ["Overhead line", "Wire lifting arranged by the transporter", 9], ["Bridge span", "[m]", 12]] },
    { key: "stowage", name: "Stowage / loading plan", purpose: "How the cargo is placed and loaded.", short: "stowage plan", match: /stow|loading/i, file: "Stowage-plan.pdf", line: "6+3+3 modular trailer arrangement", src: "Stowage plan p.2",
      v: [["Trailer arrangement", "6+3+3 modular", 2], ["Trailer", "Goldhofer THP/SL", 2], ["Trailer weight", "26 t", 2], ["Cargo weight", "62,000 kg", 2], ["Wheel seated in saddle", "Required", 5]] },
    { key: "lashing", name: "Lashing / securing plan", purpose: "How the cargo is tied down.", short: "lashing plan", match: /lash|secur/i, file: "Lashing-plan.pdf", line: "Lashing points and stoppers listed · CG height not given", src: "Lashing plan p.2",
      v: [["Lashing points", "Front and rear chain points", 2], ["Cargo width", "3.2 m", 2], ["Trailer weight", "26.4 t", 2], ["CG height", "", 2]] },
    { key: "permit", name: "MoRTH permit", purpose: "Government approval to move this load. Needed before Stage 4 opens.", short: "MoRTH permit", match: /permit|morth/i, file: "MoRTH-permit.pdf", line: "2026/HT5/20271 · permitted height 5.48 m · conditions C-03, C-07, C-11", src: "Permit p.1 to 2",
      v: [["Permit number", "2026/HT5/20271", 1], ["Valid until", "[date]", 1], ["National highway route", "[route and km]", 1], ["Permitted height", "5.48 m", 1], ["Vehicle on the permit", "MH46H1063", 1], ["Conditions", "C-03, C-07, C-11", 2]] }
  ];
  var S3_SAMPLES = [["all", "All five read"], ["nocg", "CG not marked"], ["fail", "One could not be read"], ["missing", "Two missing"]];
  var s3State = {}, s3PickKey = "all", s3Sample = null;

  /* ===== Reading the planning documents =====
     Text PDFs are read in the browser. Each value keeps its page. A value we cannot find stays empty and is shown as "Not found". */
  function pdLines(items) {
    var lines = [];
    items.forEach(function (i) {
      var t = i.transform || [];
      if (!i.str || !i.str.trim() || Math.abs(t[1]) > 0.01 * Math.abs(t[0] || 1)) return; // skips rotated text, such as a watermark
      var h = Math.abs(t[3]) || i.height || 10, y = t[5], line = lines.filter(function (l) { return Math.abs(l.y - y) <= Math.max(2, h * 0.3); })[0];
      if (!line) { line = { y: y, parts: [] }; lines.push(line); }
      line.parts.push({ x: t[4], w: i.width || 0, h: h, s: i.str });
    });
    return lines.sort(function (a, b) { return b.y - a.y; }).map(function (l) {
      var cells = [];
      l.parts.sort(function (a, b) { return a.x - b.x; }).forEach(function (p) {
        var c = cells[cells.length - 1], gap = c ? p.x - c.end : 0;
        if (c && gap < p.h * 1.1) { c.s += (gap > p.h * 0.12 && !/\s$/.test(c.s) ? " " : "") + p.s; c.end = p.x + p.w; }
        else cells.push({ x: p.x, end: p.x + p.w, s: p.s, y: l.y, h: p.h });
      });
      return cells.map(function (c) { return { x: c.x, s: c.s.replace(/\s+/g, " ").trim(), end: c.end, y: c.y, h: c.h }; });
    });
  }
  // Finds "Label   value", "Label: value", or a value under its label.
  function pdFind(doc, re, test) {
    var i, j, k, rows, cell, hit, low;
    for (i = 0; i < doc.length; i++) {
      rows = doc[i].rows;
      for (j = 0; j < rows.length; j++) for (k = 0; k < rows[j].length; k++) {
        cell = rows[j][k].s; hit = "";
        var m = cell.match(/^([^:]{2,48}):\s*(.+)$/);
        if (m && re.test(m[1].trim())) hit = m[2];
        else if (cell.length < 60 && re.test(cell.replace(/[:*]\s*$/, ""))) {
          if (rows[j][k + 1]) hit = rows[j][k + 1].s;
          else if (test && [1, 2].some(function (d) { low = (rows[j + d] || []).filter(function (c) { return Math.abs(c.x - rows[j][k].x) < 12; })[0]; return low && test(low.s); })) hit = low.s; // the value sits under its label
          else if (k === 0 && rows[j].length === 1 && rows[j + 1]) { low = rows[j + 1].filter(function (c) { return Math.abs(c.x - rows[j][k].x) < 12; })[0]; if (low && rows[j + 1].length === 1) hit = low.s; }
        }
        if (hit && (!test || test(hit))) return { v: hit.trim(), p: doc[i].p };
      }
    }
    return null;
  }
  function pdRows(doc, re) {
    var out = [];
    doc.forEach(function (pg) { pg.rows.forEach(function (r) { var t = r.map(function (c) { return c.s; }).join(" · "); if (re.test(t)) out.push({ t: t, cells: r, p: pg.p }); }); });
    return out;
  }
  function pdM(v, unit) { v = Number(String(v).replace(/,/g, "")); return /mm/i.test(unit || "") ? v / 1000 : (/cm/i.test(unit || "") ? v / 100 : v); }
  function pdNumM(t) { var m = String(t || "").match(/([\d.,]*\d)\s*(mm|cm|m)\b/i); return m ? pdM(m[1], m[2]) : null; }
  function pdNumKg(t) { var m = String(t || "").match(/([\d.,]*\d)\s*(kgs?|mt|t|tonnes?|tons?)\b/i); return m ? Number(m[1].replace(/,/g, "")) * (/^k/i.test(m[2]) ? 1 : 1000) : null; }
  function pdShow(n) { return String(Math.round(n * 1000) / 1000) + " m"; }
  function pdSize(t) {
    var m = String(t || "").match(/([\d.,]*\d)\s*(mm|cm|m)?\s*(?:\([LlBbWwHh]\))?\s*[×xX*]\s*([\d.,]*\d)\s*(mm|cm|m)?\s*(?:\([LlBbWwHh]\))?\s*[×xX*]\s*([\d.,]*\d)\s*(mm|cm|m)?/);
    if (!m) return null;
    var u = m[6] || m[4] || m[2] || (Number(m[1].replace(/,/g, "")) > 100 ? "mm" : "m");
    return [pdM(m[1], m[2] || u), pdM(m[3], m[4] || u), pdM(m[5], m[6] || u)];
  }
  function pdFindSize(doc) { var f = pdFind(doc, /size|dimension|l\s*[×x]\s*[bw]\s*[×x]\s*h/i, pdSize); return f ? { n: pdSize(f.v), p: f.p } : null; }
  var PD_WEIGHT = /^(shipping|transport|cargo|gross|total|net|loaded|load|dry|declared|unit|package|item)?[\s-]*(cargo|gross|net|total)?[\s-]*(weight|mass)\b/i;
  function pdExtract(key, doc) {
    var size = pdFindSize(doc), list = [];
    var add = function (l, hit, n) { list.push({ l: l, v: hit && hit.v ? hit.v : "", p: hit && hit.v ? hit.p : null, n: n == null ? null : n }); };
    var len = function (l, i, re) {
      var f = pdFind(doc, re, function (v) { return pdNumM(v) != null; });
      if (f) { var n = pdNumM(f.v); add(l, { v: pdShow(n), p: f.p }, n); }
      else if (size && i != null) add(l, { v: pdShow(size.n[i]), p: size.p }, size.n[i]);
      else add(l);
    };
    var kg = function (l, re) { var f = pdFind(doc, re, function (v) { return pdNumKg(v) != null; }); add(l, f, f ? pdNumKg(f.v) : null); };
    var cg = function () {
      var f = null;
      pdRows(doc, /\b(CG|C\.G\.|COG|centre of gravity|center of gravity)\b/i).filter(function (r) { return !/trailer|combined/i.test(r.cells[0].s); }).some(function (r) {
        var s = r.t.replace(/^.*?\b(CG|C\.G\.|COG|centre of gravity|center of gravity)\b/i, "$1");
        var m = s.match(/(?:height|vertical|above|\bz\b)[^\d]{0,24}([\d.]*\d)\s*(mm|cm|m)\b/i) || s.match(/([\d.]*\d)\s*(mm|cm|m)\b[^\d]{0,16}(?:above|high|height|from (?:the )?(?:base|bottom|ground))/i);
        if (m) f = { v: pdShow(pdM(m[1], m[2])), p: r.p, n: pdM(m[1], m[2]) };
        return !!m;
      });
      if (!f) { var g = pdFind(doc, /^(?!.*(trailer|combined)).*\b(CG|C\.G\.|COG|centre of gravity|center of gravity)\b/i, function (v) { return pdNumM(v) != null; }); if (g) f = { v: pdShow(pdNumM(g.v)), p: g.p, n: pdNumM(g.v) }; }
      add("CG height", f, f && f.n);
    };
    // The trailer's own CG height: the stowage or lashing plan usually gives it (Varun, 25 Dec). Listed only when the plan has it.
    // A sideways or lengthwise CG is not a height, so it is left out. The words after the number say where it is measured from.
    var tcg = function () {
      var hit = null;
      pdRows(doc, /\b(CG|C\.G\.|COG|cent(re|er) of gravity)\b/i).some(function (r) {
        var l = r.cells[0].s, v = r.cells.slice(1).map(function (c) { return c.s; }).join(" ") || l, all = l + " " + v;
        if (!/trailer/i.test(l) || !/\b(CG|C\.G\.|COG|cent(re|er) of gravity)\b/i.test(l) || /combined|cargo|sideways|lengthwise|transverse|lateral|longitudinal|from (the )?(front|rear|side|edge)/i.test(all)) return false;
        if (!/height|vertical/i.test(l) && !/ground|road|above|high/i.test(v)) return false;
        var n = pdNumM(v); if (!(n > 0)) return false;
        hit = { v: pdShow(n) + (/ground|road/i.test(all) ? " from the ground" : (all.match(/(above|from) (the )?(trailer )?(deck|base|platform|chassis|bed)/i) || [""])[0].replace(/^(?=.)/, " ")), p: r.p, n: n };
        return true;
      });
      if (hit) add("Trailer CG height", hit, hit.n);
    };
    var from = pdFind(doc, /^(from|origin|start|starting point|loading point|route from)$/i), to = pdFind(doc, /^(to|destination|end|end point|unloading point|route to)$/i);
    if (key === "oem") { len("Cargo length", 0, /^(cargo |overall |total )?length/i); len("Cargo width", 1, /^(cargo |overall |total )?(width|breadth)/i); len("Cargo height", 2, /^(cargo |overall |total )?height$/i); kg("Cargo weight", PD_WEIGHT); cg(); }
    if (key === "survey") {
      var one = pdFind(doc, /^route$/i), stops = [];
      add("Route", from && to ? { v: from.v + " to " + to.v, p: from.p } : one);
      add("Route length", pdFind(doc, /(route|total)?\s*(distance|length)$/i, function (v) { return /\d\s*km/i.test(v); }) || pdFind(doc, /^(total )?km$/i));
      add("Loaded size", size && { v: size.n.map(function (n) { return Math.round(n * 1000) / 1000; }).join(" × ") + " m", p: size.p });
      kg("Loaded weight", PD_WEIGHT);
      pdRows(doc, /^km\s*[\d.]+/i).forEach(function (r) { stops.push({ km: r.cells[0].s, name: (r.cells[1] || {}).s || "", note: r.cells.slice(2).map(function (c) { return c.s; }).join(" "), p: r.p }); });
      var say = function (rs) { return rs.length ? { v: rs.map(function (r) { return r.cells.map(function (c) { return c.s; }).join(" · "); }).join("; "), p: rs[0].p } : null; };
      add("Overhead line", say(pdRows(doc, /overhead (line|wire|cable|power|electric)|power line|(HT|LT|kV) line|electric(al)? (line|wire|cable)/i)));
      add("Bridge", say(pdRows(doc, /\b(bridge|culvert)\b/i)));
      var low = null;
      pdRows(doc, /clearance[^\d]{0,16}[\d.]+\s*(mm|m)\b/i).forEach(function (r) { var m = r.t.match(/clearance[^\d]{0,16}([\d.]*\d)\s*(mm|m)\b/i), n = m && pdM(m[1], m[2]); if (n && (!low || n < low.n)) low = { n: n, v: pdShow(n) + (/^km/i.test(r.cells[0].s) ? " at " + r.cells[0].s + (r.cells[1] ? ", " + r.cells[1].s : "") : ""), p: r.p }; });
      add("Lowest clearance", low, low && low.n);
      var kmh = /\d\s*(km\s*\/\s*h|kmph|km\/hr|km per hour)/i, sr = pdRows(doc, kmh)[0];
      add("Speed", pdFind(doc, /speed/i, function (v) { return kmh.test(v); }) || (sr && { v: sr.t, p: sr.p }));
      list.stops = stops; list.from = from ? from.v : ""; list.to = to ? to.v : ""; list.loadedH = size ? size.n[2] : null;
      if (!list.from && one) { var ft = one.v.match(/^(.+?)\s+(?:to|→|–|-)\s+(.+)$/i); if (ft) { list.from = ft[1]; list.to = ft[2]; } }
    }
    if (key === "stowage") {
      add("Trailer arrangement", pdFind(doc, /(trailer|axle|module|modular)?\s*(arrangement|configuration)$|^axle lines?$|^(number|no\.?) of axle/i) || (function () { var h = pdRows(doc, /\b\d+\s*axle lines?\b/i)[0]; return h && { v: h.t.match(/\b\d+\s*axle lines?\b/i)[0], p: h.p }; })());
      add("Trailer", pdFind(doc, /^(trailer|trailer (type|make|model|used|name)|transport vehicle|vehicle|vehicle type)$/i));
      kg("Trailer weight", /trailer.*(weight|tare|mass)|^tare( weight)?$/i); kg("Cargo weight", PD_WEIGHT);
      add("Support under the cargo", pdFind(doc, /saddle|support|bearer|dunnage|cradle|packing under|sleepers?$/i)); tcg();
    }
    if (key === "lashing") {
      var lp = pdFind(doc, /^(lashing (points?|method|type|arrangement|material|equipment)|(number|no\.?) of (lashings?|chains?|(lashing )?points?)|lashings?|chains?|total lashings?)$/i), ch = pdFind(doc, /^chain lashings?$|^chains?$/i, function (v) { return /\d/.test(v); });
      add("Lashing points", lp && ch && lp.v !== ch.v ? { v: ch.v + " · " + lp.v, p: lp.p } : lp || ch);
      add("Stoppers", pdFind(doc, /stoppers?|chocks?|blocking/i));
      len("Cargo width", 1, /^(cargo |overall )?(width|breadth)/i); kg("Trailer weight", /trailer.*(weight|tare|mass)|^tare( weight)?$/i); cg(); tcg();
    }
    if (key === "permit") {
      add("Permit number", pdFind(doc, /^(permit|permission|approval|reference|application|ref\.?)\s*(no\.?|number|id|ref\.?)?$/i, function (v) { return /\d/.test(v); }));
      add("Valid until", pdFind(doc, /valid.*(until|till|up ?to|\bto\b|through)|expiry|expires/i, function (v) { return /\d/.test(v); }) || pdFind(doc, /^valid(ity)?( period)?$/i, function (v) { return /\d/.test(v); }));
      var hw = pdFind(doc, /^(?!.*(distance|length|km)).*national highway|^(approved |permitted )?route$|^nh\b/i), km = pdFind(doc, /distance|route length|\bkm\b/i, function (v) { return /\d\s*km/i.test(v); });
      var rt = hw || (from && to ? { v: from.v + " to " + to.v, p: from.p } : null);
      if (rt && km && !/\d\s*km/i.test(rt.v)) rt = { v: rt.v + " · " + km.v, p: rt.p };
      add("National highway route", rt);
      len("Permitted height", 2, /(permitted|maximum|max\.?|overall|loaded|allowed)?\s*height/i);
      add("Vehicle on the permit", pdFind(doc, /^(vehicle|puller|tractor|prime mover|registration|truck).*$|vehicle (no|number|reg)/i, function (v) { return /\d/.test(v); }));
      var codes = [], first = null;
      pdRows(doc, /\bC-?\d{1,2}\b/).forEach(function (r) { (r.t.match(/\bC-?\d{1,2}\b/g) || []).forEach(function (c) { if (codes.indexOf(c) < 0) codes.push(c); }); first = first || r.p; });
      add("Conditions", codes.length ? { v: codes.join(", "), p: first } : pdFind(doc, /^(special |permit )?conditions?$/i) || pdFind(doc, /^(travel( time)?|(movement|travel) (restrictions?|hours|time)|restrictions?)$/i));
      var cb = pdRows(doc, /\b(bridges?|culverts?)\b/i)[0];
      list.bridge = cb ? { v: cb.cells.length > 1 ? cb.cells[0].s : cb.t, d: cb.cells.length > 1 ? cb.cells.slice(1).map(function (c) { return c.s; }).join(" ") : "", p: cb.p } : null;
    }
    return list;
  }
  function pdRead(buf) {
    var lib = window.pdfjsLib;
    if (!lib || !lib.getDocument) return Promise.reject(new Error("The PDF reader did not load. Refresh the page and add the file again."));
    lib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
    return lib.getDocument({ data: new Uint8Array(buf) }).promise.then(function (pdf) {
      var jobs = [];
      for (var i = 1; i <= Math.min(pdf.numPages, 60); i++) jobs.push(i);
      return Promise.all(jobs.map(function (n) { return pdf.getPage(n).then(function (pg) { return pg.getTextContent(); }).then(function (tc) { return { p: n, rows: pdLines(tc.items) }; }); }));
    }).then(function (doc) {
      if (!doc.some(function (d) { return d.rows.length; })) throw new Error("This PDF is a scan or a picture, so we cannot read its text. Add a PDF with selectable text.");
      return doc;
    });
  }

  /* One place to ask for a planning value: from the uploaded file when there is one, otherwise the sample. */
  function s3Real(key) { var e = s3State[key]; return !!(e && !e.sample && e.status === "read"); }
  function s3V(key, label) {
    var e = s3State[key], d = s3Doc(key), hit;
    if (!e || e.status !== "read") return { v: "", p: null, src: d.name + " not added" };
    hit = s3Values(d).filter(function (v) { return v.l === label; })[0] || { v: "", p: null };
    return { v: hit.v, p: hit.p, n: hit.n, src: hit.v ? (d.short.charAt(0).toUpperCase() + d.short.slice(1)) + " p." + hit.p : "Not found in the " + d.short };
  }
  // The route comes from the uploaded survey. The two-leg Princess Dock route belongs to the sample only.
  function realRoute() { return s3Real("survey"); }
  function anyReal() { return S3_DOCS.some(function (d) { return s3Real(d.key); }); }
  function legText(t) { var r = realRoute(); return String(t).replace(/\{leg\}/g, r ? "this movement" : "Leg 1").replace(/\{Leg\}/g, r ? "This movement" : "Leg 1"); }
  function routeEnds() {
    var v = realRoute() ? s3State.survey.vals : null;
    return v ? { start: v.from || s4Names().start, end: v.to || "[destination not found]", stops: v.stops || [], from: v.from } : { start: s4Names().start, end: "Shahapur (VS-2)", stops: [] };
  }
  function samePlace(a, b) {
    var w = function (t) { return String(t).toLowerCase().split(/[^a-z0-9]+/).filter(function (x) { return x.length > 3 && !/^(gate|plant|port|dock|yard|india|road|sample|site)$/.test(x); }); }, bw = w(b);
    return w(a).some(function (x) { return bw.indexOf(x) > -1; });
  }
  function routeBridges() { return routeEnds().stops.filter(function (x) { return /\b(bridge|culvert)\b/i.test(x.name + " " + x.note); }); }
  // Route items a person still has to look at. Stage 4A and Stage 5 use the same list.
  // A3 page 7: "Matches" only when every surveyed span is within the span in the permit condition. Without both spans nothing is compared.
  function bridgeState() {
    var span = function (t) { var m = /\bspans?\b/i.test(t) && t.match(/([\d.]+)\s*(?:m|metres?|meters?)\b/i); return m ? Number(m[1]) : 0; };
    var cb = ((s3State.permit && s3State.permit.vals) || []).bridge, max = cb ? span(cb.v + " " + (cb.d || "")) : 0, all = routeBridges().map(function (x) { return span(x.name + " " + x.note); });
    if (!max || !all.length || all.indexOf(0) >= 0) return ["warn", "Not compared yet"];
    return all.every(function (n) { return n <= max; }) ? ["ok", "Matches"] : ["warn", "Differs"];
  }
  function routeOpen() {
    var dl = function (rows) { return '<dl>' + rows.map(function (r) { return '<div><dt>' + escapeHtml(r[0]) + '</dt><dd>' + escapeHtml(r[1]) + '</dd></div>'; }).join("") + '</dl>'; }, list = [];
    if (!realRoute()) {
      if (s4.A === "differ") list.push({ key: "bridges", t: "Bridge span differs", s: "Permit C-07 and route survey p.12 give different spans", btn: "View both", short: "bridge span", dl: dl([["MoRTH permit C-07", "[m]"], ["Route survey p.12", "[m]"]]) });
      if (s4.A === "point") list.push({ key: "point", t: "Check where Point [no.] is", s: "The coordinates on route survey [page] put the underpass about 10 km off the route.", btn: "View", short: "survey point", dl: dl([["Route survey [page]", "Coordinates about 10 km off the route"]]) });
      list.push({ key: "line", t: "Overhead line: owner to confirm", s: "Wire lifting arranged by the transporter · route survey p.9", btn: "View", short: "overhead line", dl: dl([["Route survey p.9", "Wire lifting arranged by the transporter"], ["Owner of the line", "Not confirmed yet"]]) });
      return list;
    }
    var v = s3State.survey.vals, site = String(stage2State.siteName || "").trim(), ph = s3V("permit", "Permitted height"), size = s3V("survey", "Loaded size"), low = s3V("survey", "Lowest clearance"), br = s3V("survey", "Bridge"), ol = s3V("survey", "Overhead line"), lh = v.loadedH;
    if (site && v.from && !samePlace(site, v.from)) list.push({ key: "start", t: "Start of the route differs", s: "Stage 2 says " + site + ". The route survey says " + v.from + ".", btn: "View both", short: "start of the route", dl: dl([["Stage 2, start site", site], ["Route survey", v.from]]) });
    if (lh && ph.n && lh > ph.n) list.push({ key: "height", t: "Loaded height is above the permit", s: "Survey " + pdShow(lh) + " · permit " + ph.v, btn: "View both", short: "loaded height", dl: dl([[size.src, pdShow(lh)], [ph.src, ph.v]]) });
    if (lh && low.n && lh >= low.n) list.push({ key: "clear", t: "Load does not fit the lowest clearance", s: "Loaded height " + pdShow(lh) + " · clearance " + low.v, btn: "View both", short: "clearance", dl: dl([["Loaded height", pdShow(lh)], ["Lowest clearance", low.v]]) });
    var bs = routeBridges();
    if (br.v && bridgeState()[0] !== "ok") list.push({ key: "bridges", t: bs.length === 1 ? "Bridge at " + bs[0].km : (bs.length ? bs.length + " bridges on the route" : "Bridge on the route"), s: (bs.length === 1 && bs[0].note ? bs[0].note.replace(/\.$/, "") : br.v) + " · route survey p." + br.p, btn: "View", short: "bridge", dl: dl([[br.src, br.v], ["Cargo weight in the survey", s3V("survey", "Loaded weight").v || "Not found"], ["Permit conditions", s3V("permit", "Conditions").v || "Not found"]]) });
    if (ol.v) list.push({ key: "line", t: "Overhead line: owner to confirm", s: ol.v + " · route survey p." + ol.p, btn: "View", short: "overhead line", dl: dl([[ol.src, ol.v]]) });
    return list;
  }

  function s3Doc(key) { return S3_DOCS.filter(function (d) { return d.key === key; })[0]; }
  function s3Any() { return S3_DOCS.some(function (d) { return s3State[d.key]; }); }
  function s3Refresh() { if (!$("#stage4").hidden) renderStage4(); else renderStage3(); }
  function s3Slot(file) { var hit = S3_DOCS.filter(function (d) { return d.match.test(file.name); })[0]; return hit ? hit.key : null; }

  function s3ReadFile(key, file) {
    var entry = { status: "reading", name: file.name, url: fileUrl(file), vals: [] };
    if ($("#stage4").hidden) { // your files and the sample documents are never mixed on this screen
      var had = false;
      S3_DOCS.forEach(function (d) { if (s3State[d.key] && s3State[d.key].sample) { delete s3State[d.key]; had = true; } });
      if (had) showToast("The sample documents are cleared, so only your files show.");
    }
    s3State[key] = entry; s3Sample = null;
    s3Refresh();
    file.arrayBuffer().then(function (buf) {
      var head = String.fromCharCode.apply(null, new Uint8Array(buf.slice(0, 5)));
      if (head !== "%PDF-") throw new Error("This file is not a PDF. Add a PDF copy.");
      return pdRead(buf);
    }).then(function (doc) {
      if (s3State[key] !== entry) return;
      entry.vals = pdExtract(key, doc); entry.status = "read";
      if (key === "oem") entry.noCg = !entry.vals.filter(function (v) { return v.l === "CG height"; })[0].v;
      if (key === "oem" && entry.noCg && !$("#stage4").hidden) showToast("The drawing is added, but no CG height is marked on it. The Hold stays on.");
      s3Refresh();
    }).catch(function (err) {
      if (s3State[key] !== entry) return;
      entry.status = "fail"; entry.why = /reader did not load|scan or a picture|not a PDF/.test(err && err.message) ? err.message : ""; s3Refresh();
    });
  }
  function s3AddFiles(files, targetKey) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    if (targetKey && targetKey !== "all" && list.length === 1) { s3ReadFile(targetKey, list[0]); return; }
    var skipped = [];
    list.forEach(function (f) { var k = s3Slot(f); if (k) s3ReadFile(k, f); else skipped.push(f.name); });
    if (skipped.length) { showToast("We could not tell which document " + skipped.join(", ") + " is. Use Upload on the right row."); if (!s3Any()) { s3Sample = "rows"; renderStage3(); } }
  }
  function s3Remove(key) {
    var keep = s3State[key];
    delete s3State[key]; s3Sample = "rows"; renderStage3();
    showUndo(s3Doc(key).name + " removed", function () { if (!s3State[key]) { s3State[key] = keep; renderStage3(); } });
  }
  function s3Pick(key) { s3PickKey = key; var inp = $("#s3File"); inp.multiple = key === "all"; inp.value = ""; inp.click(); }
  MENU.s3 = { replace: s3Pick, remove: s3Remove };

  function s3Values(d) {
    var e = s3State[d.key];
    if (e && !e.sample) return e.vals || [];
    return d.v.map(function (v) { return { l: v[0], v: d.key === "oem" && e && e.noCg && v[0] === "CG height" ? "" : v[1], p: v[2] }; });
  }
  function s3Check(key, readOnly, on) {
    var d = s3Doc(key), e = s3State[key];
    if (!e || e.status !== "read") { showToast("The " + d.short + " is not added."); return; }
    var vals = s3Values(d), hit = vals.filter(function (v) { return v.l === on; })[0];
    openCheck({ title: (readOnly ? "" : "Check the ") + (readOnly ? d.name : d.short), paper: d.name.toUpperCase(), file: { name: e.name, url: e.sample ? "" : e.url }, values: vals, on: hit ? hit.l : null, page: hit ? hit.p : null, readOnly: readOnly, fromFile: !e.sample,
      confirm: function () { e.confirmed = true; s3Refresh(); showToast(d.name + " values confirmed."); }, replace: function () { s3Pick(key); } });
  }
  function s3Act(d, e) { return e.confirmed ? linkBtn("View", 'data-s3-view="' + d.key + '"', "View " + d.short) : secBtn("Confirm values", 'data-s3-check="' + d.key + '" aria-label="Confirm values in the ' + d.short + '"'); }
  function s3Row(d) {
    var e = s3State[d.key], o = { id: d.key, name: d.name, drop: 'data-s3="' + d.key + '"' };
    if (!e) { o.values = d.purpose; o.muted = true; o.source = "No file added"; o.status = ["none", "Not added"]; o.action = secBtn("Upload", 'data-s3-pick="' + d.key + '" aria-label="Upload ' + d.short + '"', "upfile"); return docRow(o); }
    if (e.status === "reading") { o.values = d.purpose; o.muted = true; o.source = "Reading " + e.name; o.status = ["info", "Reading"]; return docRow(o); }
    o.menu = "s3:" + d.key;
    if (e.status === "fail") { o.values = e.why || "We could not read this file. Add a clearer PDF copy."; o.muted = true; o.source = e.name; o.status = ["bad", "Could not read"]; o.action = linkBtn("Replace", 'data-s3-pick="' + d.key + '"', "Replace " + d.short); return docRow(o); }
    if (!e.sample) {
      var got = e.vals.filter(function (v) { return v.v; }), miss = e.vals.length - got.length;
      o.values = got.length ? got.slice(0, 2).map(function (v) { return v.l + " " + v.v; }).join(" · ") : "We could not find the values we need. Check that this is the right file.";
      o.source = e.name + " · " + got.length + " of " + e.vals.length + " values found";
      o.status = d.key === "oem" && e.noCg ? confStatus("CG not marked", e.confirmed) : confStatus(miss ? miss + " not found" : "", e.confirmed);
      o.action = s3Act(d, e);
      return docRow(o);
    }
    o.values = d.key === "oem" && e.noCg ? "7.2 m length · CG not marked. Ask the OEM for a drawing that shows it." : d.line;
    o.source = e.sample ? d.src : e.name;
    o.status = d.key === "oem" && e.noCg ? confStatus("CG not marked", e.confirmed) : confStatus(d.key === "survey" ? "2 to check in 4A" : (d.key === "lashing" ? "1 value missing" : ""), e.confirmed);
    o.action = s3Act(d, e);
    return docRow(o);
  }
  function s3ToConfirm() {
    var n = S3_DOCS.filter(function (d) { return !s3State[d.key].confirmed; }).length;
    return n ? n + (n === 1 ? " document" : " documents") + " still to confirm. You can also do this later." : "All five are confirmed. Open items carry forward to Stage 4.";
  }
  function s3Status() {
    var missing = [], failed = [], reading = false;
    S3_DOCS.forEach(function (d) { var e = s3State[d.key]; if (!e) missing.push(d.short); else if (e.status === "reading") reading = true; else if (e.status === "fail") failed.push(d.short); });
    if (missing.length === 5) return { hint: "Add all five documents to continue." };
    if (failed.length) return { hint: "Replace the " + joinAnd(failed) + " to continue." };
    if (missing.length === 1 && !reading) return { hint: "Add the " + missing[0] + " to continue." };
    if (missing.length) return { hint: "Still needed: " + joinAnd(missing) + "." };
    if (reading) return { hint: "Reading your documents." };
    return { ok: true, hint: s3State.oem.noCg ? "You can continue. The Engineering Hold stays until the OEM sends the CG." : s3ToConfirm() };
  }
  function joinAnd(a) { return a.length > 1 ? a.slice(0, -1).join(", ") + " and " + a[a.length - 1] : a[0]; }

  function renderStage3() {
    var html;
    $("#s3Sample").hidden = !S3_DOCS.some(function (d) { return s3State[d.key] && s3State[d.key].sample; });
    if (!s3Any() && s3Sample !== "rows") {
      html = '<div class="s3-empty"><div class="s3-drop" data-s3-drop>' + icon("upfile") + '<h2>Drag and drop your planning documents here, or click to browse</h2>' +
        '<p>Drop all the files here at once. We read each one, put it in the right place and keep its page as the source.</p>' +
        '<button type="button" class="btn pri b44" data-s3-pick="all">Browse files</button></div>' +
        '<aside class="s3-what"><h2>Required documents</h2><p>Five documents are needed. Stage 4 opens when the permit is read.</p>' +
        S3_DOCS.map(function (d) { return '<div class="s3-what-item">' + icon("doc") + '<div><b>' + escapeHtml(d.name) + '</b><span>' + escapeHtml(d.purpose) + '</span></div></div>'; }).join("") + '</aside></div>';
    } else {
      var all = S3_DOCS.map(function (d) { return s3State[d.key]; }).filter(Boolean), real = all.some(function (e) { return !e.sample; });
      html = '<section class="s2n-card doc-card"><div class="doc-h"><div><h2>Planning documents</h2><p class="s2n-desc">Open each document, compare the values with the page, then confirm them.</p></div><span>' +
        (all.filter(function (e) { return e.status === "read"; }).length === 5 ? all.filter(function (e) { return e.confirmed; }).length + ' of 5 confirmed' : all.filter(function (e) { return e.status === "read"; }).length + ' of 5 read') + '</span></div><div class="drs">' + S3_DOCS.map(s3Row).join("") + '</div></section>' +
        '<section class="s2n-card later"><h2>Comes later in this move</h2><dl><dt>Stage 4B</dt><dd>Crane, puller and trailer papers</dd><dt>Stage 6</dt><dd>E-way bill, LR and challan</dd></dl></section>' +
        '<p class="pg-note">Confirming means the values match the document. Nothing here is approved yet.' + (real ? " The values are read from your files. What we cannot find says Not found." : "") + '</p>';
    }
    $("#s3Body").innerHTML = html + sampleChips("data-s3-sample", S3_SAMPLES);
    var r = s3Status();
    $("#s3Hint").textContent = r.hint;
    $("#s3Continue").disabled = !r.ok;
  }
  function loadStage3Sample(kind) {
    s3State = {}; s3Sample = kind;
    S3_DOCS.forEach(function (d) {
      if (kind === "missing" && (d.key === "lashing" || d.key === "permit")) return;
      s3State[d.key] = { status: kind === "fail" && d.key === "survey" ? "fail" : "read", name: d.file, sample: true, confirmed: d.key === "oem" && (kind === "all" || kind === "fail"), noCg: d.key === "oem" && kind === "nocg" };
    });
    renderStage3();
  }

  $("#s3Body").addEventListener("click", function (event) {
    var t = event.target.closest("[data-s3-pick],[data-s3-view],[data-s3-check],[data-s3-sample]");
    if (!t) return;
    if (t.dataset.s3Pick) s3Pick(t.dataset.s3Pick);
    else if (t.dataset.s3View) s3Check(t.dataset.s3View, true);
    else if (t.dataset.s3Check) s3Check(t.dataset.s3Check, false);
    else loadStage3Sample(t.dataset.s3Sample);
  });
  $("#s3File").addEventListener("change", function (event) { if (event.target.files.length) s3AddFiles(event.target.files, s3PickKey); });
  $("#s3Body").addEventListener("dragover", function (event) { var t = event.target.closest("[data-s3-drop],[data-s3]"); if (t) { event.preventDefault(); t.classList.add("over"); } });
  $("#s3Body").addEventListener("dragleave", function (event) { var t = event.target.closest("[data-s3-drop],[data-s3]"); if (t) t.classList.remove("over"); });
  $("#s3Body").addEventListener("drop", function (event) {
    var t = event.target.closest("[data-s3-drop],[data-s3]");
    if (!t) return;
    event.preventDefault(); t.classList.remove("over");
    s3AddFiles(event.dataTransfer && event.dataTransfer.files, t.dataset.s3 || "all");
  });
  $("#back-stage2").addEventListener("click", function () { setStage(2); });
  $("#s3Draft").addEventListener("click", function () { keepNow(); });
  $("#s3Continue").addEventListener("click", function () { if (!$("#s3Continue").disabled) { s4.cur = "A"; setStage(4); } });

  /* ===== Stage 4 · References (standalone, sample data) ===== */
  var S4_PATH = {
    ok: "m421-298 283-283-46-45-237 237-120-120-45 45 165 166Zm59 218q-82 0-155-31.5t-127.5-86Q143-252 111.5-325T80-480q0-83 31.5-156t86-127Q252-817 325-848.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 82-31.5 155T763-197.5q-54 54.5-127 86T480-80Zm0-60q142 0 241-99.5T820-480q0-142-99-241t-241-99q-141 0-240.5 99T140-480q0 141 99.5 240.5T480-140Zm0-340Z",
    warn: "m40-120 440-760 440 760H40Zm104-60h672L480-760 144-180Zm361.5-65.68q8.5-8.67 8.5-21.5 0-12.82-8.68-21.32-8.67-8.5-21.5-8.5-12.82 0-21.32 8.68-8.5 8.67-8.5 21.5 0 12.82 8.68 21.32 8.67 8.5 21.5 8.5 12.82 0 21.32-8.68ZM454-348h60v-224h-60v224Zm26-122Z",
    bad: "M503.5-289.48q9.5-9.48 9.5-23.5t-9.48-23.52q-9.48-9.5-23.5-9.5t-23.52 9.48q-9.5 9.48-9.5 23.5t9.48 23.52q9.48 9.5 23.5 9.5t23.52-9.48ZM453-433h60v-253h-60v253Zm27.27 353q-82.74 0-155.5-31.5Q252-143 197.5-197.5t-86-127.34Q80-397.68 80-480.5t31.5-155.66Q143-709 197.5-763t127.34-85.5Q397.68-880 480.5-880t155.66 31.5Q709-817 763-763t85.5 127Q880-563 880-480.27q0 82.74-31.5 155.5Q817-252 763-197.68q-54 54.31-127 86Q563-80 480.27-80Zm.23-60Q622-140 721-239.5t99-241Q820-622 721.19-721T480-820q-141 0-240.5 98.81T140-480q0 141 99.5 240.5t241 99.5Zm-.5-340Z"
  };
  function s4Icon(kind, size) {
    return '<svg class="s4-ic ' + kind + '" style="width:' + size + 'px;height:' + size + 'px" viewBox="0 -960 960 960" aria-hidden="true"><path d="' + S4_PATH[kind] + '"/></svg>';
  }
  var S4_STEPS = {
    A: { title: "4A · Route intelligence", sub: "We read the route survey, place its points on the map and compare it with the permit you added.", back: "Back to planning documents", next: "Continue to 4B asset references" },
    B: { title: "4B · Asset references", sub: "Cranes, puller, trailer and crew papers. We check vehicle numbers on Vahan where we can.", back: "Back to 4A route intelligence", next: "Continue to 4C engineering reference" },
    C: { title: "4C · Engineering reference", sub: "The values the inspection is checked against. Each one links to its source.", back: "Back to 4B asset references", next: "Continue to 4D movement register" },
    D: { title: "4D · Movement register", sub: "Check the details of this movement before the inspection.", back: "Back to 4C engineering reference", next: "Continue to inspection" }
  };
  var S4_SAMPLES = {
    A: [["differ", "Bridge span differs"], ["point", "Survey point to check"], ["agree", "Survey and permit agree"]],
    B: [["start", "Start"], ["ready", "Numbers read"], ["bad", "Two papers need a person"], ["wait", "Not checked yet"], ["clean", "All papers valid"]],
    C: [["nocg", "CG missing"], ["cg", "CG on the OEM drawing"]]
  };
  /* 4B places. A vehicle or licence number comes from a document. Typing is only the backup. */
  var B_VEH = [
    { key: "puller", name: "Puller", rc: "Puller RC", why: "Shows the puller registration number.", num: "MH46H1063", ph: "MH46H1063" },
    { key: "trailer", name: "Trailer", rc: "Trailer RC", why: "Shows the trailer registration number.", num: "MH06AQ7352", ph: "MH06AQ7352" },
    { key: "crane1", name: "Loading crane (P01)", rc: "Loading crane RC (optional)", why: "Only if a crane loads the cargo.", num: "MH04LH3544", ph: "MH04LH3544" },
    { key: "crane2", name: "Unloading crane (P02)", rc: "Unloading crane RC (optional)", why: "Only if a crane unloads the cargo.", num: "GJ03HE7659", ph: "GJ03HE7659" }
  ];
  var B_CREW = [
    { key: "driver", name: "Driver licence", opt: "Driver licence", why: "Licence of the puller driver.", agree: "Driver agrees to check" },
    { key: "op1", name: "Loading crane operator", opt: "Loading crane operator (optional)", why: "Licence of the crane operator.", agree: "Operator agrees to check" },
    { key: "op2", name: "Unloading crane operator", opt: "Unloading crane operator (optional)", why: "Licence of the crane operator.", agree: "Operator agrees to check" }
  ];
  var B_DOCS = [
    { key: "load1", name: "Load chart · loading crane", why: "What the crane can lift at each radius.", got: "Capacity at each radius read", src: "Load chart p.1", v: [["Crane capacity", "[capacity] for 62 t", 1]] },
    { key: "load2", name: "Load chart · unloading crane", why: "What the crane can lift at each radius.", got: "Capacity at each radius read", src: "Load chart p.1", v: [["Crane capacity", "[capacity] for 62 t", 1]] },
    { key: "cert1", name: "Operator certificate · loading crane", why: "Shows the operator is trained for this crane.", got: "Validity date read", src: "Certificate p.1", v: [["Valid until", "[date]", 1]] },
    { key: "cert2", name: "Operator certificate · unloading crane", why: "Shows the operator is trained for this crane.", got: "Validity date read", src: "Certificate p.1", v: [["Valid until", "[date]", 1]] },
    { key: "config", name: "Trailer configuration", why: "Axle lines, axle loads, saddles, stoppers.", got: "Axle lines and declared axle loads read", src: "Trailer configuration p.1", v: [["Axle lines", "8 lines", 1], ["Declared axle load", "[load]", 1]] }
  ];
  // Two groups: the road vehicles and the cranes (Varun, 24 Dec).
  var B_ROAD = ["puller", "trailer", "driver", "config"], B_CRANE = ["crane1", "op1", "load1", "cert1", "crane2", "op2", "load2", "cert2"];
  var B_ALL = B_VEH.concat(B_CREW, B_DOCS);
  function bDef(k) { return B_ALL.filter(function (d) { return d.key === k; })[0]; }
  function isVeh(k) { return B_VEH.some(function (d) { return d.key === k; }); }
  function bOk(k) { var e = s4.b[k]; return e && !e.fail && !e.reading ? e : null; } // a file we could use, or a typed number
  function bReal() { return Object.keys(s4.b).some(function (k) { return s4.b[k].vals; }); }
  function bVal(k, label) { var e = bOk(k); return (e && e.vals && e.vals.filter(function (v) { return v.l === label; })[0]) || { v: "", p: null }; }
  // Crane capacity as the chart gives it. The working distance comes from the lift plan, so we show the range and do not pick one.
  function bRange(k) { var e = bOk(k), t = (e && e.vals && e.vals.table) || []; return t.length ? t[0].w + " at " + t[0].r + (t.length > 1 ? " to " + t[t.length - 1].w + " at " + t[t.length - 1].r : "") : ""; }
  function bExtract(key, doc) {
    var list = [], given = function (v) { return !/^\[|^(not given|nil|n\/?a|-+)$/i.test(v.trim()); };
    var add = function (l, re, test) { var h = pdFind(doc, re, function (v) { return given(v) && (!test || test(v)); }); list.push({ l: l, v: h ? h.v : "", p: h ? h.p : null }); return h; };
    var date = function (v) { return /\d{4}|\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2}/.test(v); };
    if (isVeh(key)) {
      var plate = /\b[A-Z]{2}[\s-]?\d{1,2}[\s-]?[A-Z]{1,3}[\s-]?\d{4}\b/i, h = pdFind(doc, /^(vehicle )?reg(istration|n|d)?\.?( (no|number|mark))?\.?$|^vehicle (no|number)\.?$/i, function (v) { return plate.test(v); });
      list.push({ l: "Registration number", v: h ? h.v.match(plate)[0].toUpperCase().replace(/[\s-]/g, "") : "", p: h ? h.p : null });
    } else if (isCrew(key)) {
      var dl = /\b[A-Z]{2}[\s-]?\d{2}[\s-]?\d{4,13}\b/i, n = pdFind(doc, /^(driving )?(licen[cs]e|dl)( (no|number))?\.?$/i, function (v) { return dl.test(v); });
      list.push({ l: "Licence number", v: n ? n.v.match(dl)[0].toUpperCase() : "", p: n ? n.p : null });
      add("Valid until", /^(transport.*(valid|validity).*|valid(ity)?( (until|till|up ?to|to))?|(date of )?expiry( date)?)$/i, date);
      add("Vehicle classes", /^(vehicle class(es)?|class(es)? of vehicles?|cov)$/i);
    } else if (/^load/.test(key)) {
      add("Maximum capacity", /^(max(imum|\.)?|rated|crane) (lifting )?capacity$/i, function (v) { return /\d/.test(v); });
      var t = [], pg = null;
      pdRows(doc, /^[\d.]+\s*m\b/i).forEach(function (x) { if (/^[\d.]+\s*m$/i.test(x.cells[0].s) && x.cells[1] && /^[\d.]+\s*(t|tonnes?|kg)$/i.test(x.cells[1].s)) { t.push({ r: x.cells[0].s, w: x.cells[1].s }); pg = pg || x.p; } });
      list.push({ l: "Capacity by distance", v: t.map(function (x) { return x.r + ": " + x.w; }).join(", "), p: pg });
      list.table = t;
    } else if (/^cert/.test(key)) {
      add("Valid until", /^(valid(ity)?( (until|till|up ?to|to))?|(date of )?expiry( date)?)$/i, date);
      add("Trained for", /^(trained|certified|competent|qualified) (for|to operate|on)$|^crane type$/i);
    } else {
      add("Axle lines", /^((no\.?|number) of )?axle lines?$/i, function (v) { return /\d/.test(v); });
      add("Declared axle load", /load per axle|axle load/i, function (v) { return /\d/.test(v); });
      add("Saddles", /^saddles?( type)?$/i); add("Stoppers", /^(stoppers?|chocks?)$/i);
      // Listed only when the document gives it: not every trailer configuration does. It is a height from the ground.
      [["Trailer deck height", /^(trailer )?(deck|platform|loading) height( \(?(above|from) (the )?ground\)?)?$/i]].forEach(function (x) {
        var f = pdFind(doc, x[1], function (v) { return pdNumM(v) > 0; });
        if (f) list.push({ l: x[0], v: pdShow(pdNumM(f.v)), p: f.p });
      });
    }
    return list;
  }
  function isCrew(k) { return B_CREW.some(function (d) { return d.key === k; }); }

  var s4 = { cur: "A", A: "differ", C: "nocg", touched: {}, seen: {}, notes: {}, noteOpen: "", b: {}, checked: false, result: "bad", extra: {}, typing: null, typed: "", typeErr: "", saddle: "", saddleOpen: false, saddleErr: "", lift: null, moveDate: "", moveOpen: false, moveErr: "", pick: null, bRows: false, sorting: 0, loose: [], looseId: 0, run: 0 };

  function s4Defaults() {
    var o = s3State.oem, sig = (s3State.permit ? "p" : "-") + "|" + (o ? o.status + (o.noCg ? "-nocg" : "") : "-");
    if (sig !== s4.sig) { s4.touched.C = false; s4.sig = sig; }
    if (!s4.touched.C || s3Real("oem")) s4.C = o && o.status === "read" && !o.noCg ? "cg" : "nocg";
    // The puller number is on the permit, so it is already there.
    if (s3Real("permit")) {
      var veh = s3V("permit", "Vehicle on the permit"), no = (veh.v.toUpperCase().replace(/[\s-]/g, "").match(/[A-Z]{2}\d{1,2}[A-Z]{1,3}\d{4}/) || [])[0];
      if (s4.b.puller && s4.b.puller.permit && s4.b.puller.num !== no) delete s4.b.puller;
      if (no && !s4.b.puller && !s4.pullerGone) s4.b.puller = { num: no, from: "From MoRTH permit p." + veh.p, permit: true };
    } else if (!s4.b.puller && !s4.pullerGone && s3State.permit) s4.b.puller = { num: "MH46H1063", from: "From MoRTH permit p.1", permit: true };
  }
  function bItems() {
    var list = [], r = s4.result;
    if (!s4.checked) return list;
    var fx = s4.extra["fit:puller"], px = s4.extra["pol:trailer"];
    if (r === "bad" && !bCurrent(fx)) list.push({ kind: "bad", t: "Puller fitness expired", p: (fx ? (fx.until ? "The certificate you added ended on " + fx.until + ". " : "We could not find the end date on the certificate you added. ") : "") + "The puller cannot be used for this move until renewed papers are added.", act: ["Add renewed papers", 'data-b-fix="x:fit:puller"'] });
    if (r === "bad" && bOk("trailer") && !bCurrent(px)) list.push({ kind: "warn", t: "Trailer insurance not found", p: px ? (px.until ? "The policy you added ended on " + px.until + "." : "We could not find the end date on the policy you added.") : "Add the policy copy. We read the dates from it.", act: ["Add the policy", 'data-b-fix="x:pol:trailer"'] });
    if (!bOk("trailer")) list.push({ kind: "warn", t: "Trailer RC not added", p: "We need the trailer number to check its papers.", act: ["Add the trailer RC", 'data-b-pick="trailer"'] });
    if (r === "wait" && bOk("trailer")) list.push({ kind: "warn", t: "Trailer not checked yet", p: "Vahan did not answer. This does not mean the papers are invalid.", act: ["Check again", 'data-b-again="1"'] });
    B_CREW.forEach(function (c) {
      var e = bOk(c.key), who = c.key === "driver" ? "driver" : "operator";
      if (e && !e.consent) list.push({ kind: "warn", t: (c.key === "driver" ? "Driver licence" : c.name + " licence") + " not checked", p: "We need the " + who + " to agree before we check Sarathi.", act: ["Record consent", 'data-b-consent="' + c.key + '"'] });
      else if (!e && c.key === "driver") list.push({ kind: "warn", t: "Driver licence not added", p: "Add the licence so we can check it on Sarathi, if the driver agrees.", act: ["Add the licence", 'data-b-pick="driver"'] });
    });
    return list;
  }
  function s4Tone(step) {
    if (step !== s4.cur && !s4.seen[step]) return "none";
    if (step === "A") return (realRoute() ? routeOpen().length : s4.A !== "agree") ? "warn" : "ok";
    if (step === "B") return !s4.checked ? "none" : (bItems().length ? "warn" : "ok");
    if (step === "D") return dMissing().length ? "warn" : "ok";
    return s4.C === "nocg" ? "bad" : (cOpen().length ? "warn" : "ok");
  }
  function s4St(kind, label) { return '<span class="s4-st ' + kind + '"><i></i>' + escapeHtml(label) + '</span>'; }
  function s4Li(name, detail, kind, label) {
    return '<div class="s4-li"><div class="s4-li-t"><b>' + escapeHtml(name) + '</b>' + (detail ? '<span>' + escapeHtml(detail) + '</span>' : "") + '</div>' + (kind ? s4St(kind, label) : "") + '</div>';
  }
  function s4Sec(title, sub) { return '<div class="s4-sec-h"><h2>' + escapeHtml(title) + '</h2>' + (sub ? '<p>' + escapeHtml(sub) + '</p>' : "") + '</div>'; }
  function s4Block(title, sub, rowsHtml) { return '<section class="s4-block">' + s4Sec(title, sub) + '<div class="s4-list">' + rowsHtml + '</div></section>'; }
  function s4Band(kind, title, text, action) {
    return '<div class="s4-band ' + kind + '"><div class="s4-band-h">' + s4Icon(kind, 18) + '<b>' + escapeHtml(title) + '</b></div>' + (text ? '<p>' + escapeHtml(text) + '</p>' : "") + (action || "") + '</div>';
  }
  function noteBox(key) {
    var saved = s4.notes[key];
    if (s4.noteOpen === key) return '<div class="note-box"><label for="s4n-' + key + '">Note for the Checker</label><textarea id="s4n-' + key + '" class="s4-note" rows="3" placeholder="Say what you know about this difference.">' + escapeHtml(saved || "") + '</textarea><div class="vr-btns">' + secBtn("Save note", 'data-s4-save="' + key + '"') + linkBtn("Cancel", 'data-s4-cancel="1"') + '</div></div>';
    return noteSaved(key);
  }
  function noteSaved(key) { return s4.notes[key] ? '<p class="s4-saved"><b>Your note:</b> ' + escapeHtml(s4.notes[key]) + '</p>' : ""; }
  function noteBtn(key) { return s4.noteOpen === key ? "" : secBtn(s4.notes[key] ? "Edit note" : "Add a note for the Checker", 'data-s4-note="' + key + '"'); }

  function s4Tabs() {
    return '<div class="s4-seg" role="tablist" aria-label="Stage 4 steps">' + [["A", "4A · Route intelligence"], ["B", "4B · Asset references"], ["C", "4C · Engineering reference"], ["D", "4D · Movement register"]].map(function (t) {
      var tone = s4Tone(t[0]);
      return '<button type="button" role="tab" class="s4-tab" aria-selected="' + (s4.cur === t[0]) + '" data-s4-tab="' + t[0] + '">' + t[1] + (tone === "none" ? "" : s4Icon(tone, 16) + '<span class="s2-visually-hidden">' + { ok: "Nothing open", warn: "Has open items", bad: "On hold" }[tone] + '</span>') + '</button>';
    }).join("") + '</div>';
  }

  /* 4A: the A3 layout (pages 7 and 8). Route card, permit card, then one table for everything that needs attention. */
  // view = "permit|Conditions" makes the page open that document
  function rcSrc(text, view) { return view ? '<button type="button" class="src-lk rc-src" data-c-view="s3|' + escapeHtml(view) + '" aria-label="' + escapeHtml("Open the " + s3Doc(view.split("|")[0]).short + ", " + text.replace(/^.*p\./, "page ")) + '">' + escapeHtml(text) + '</button>' : escapeHtml(text); }
  // One row: { key: its open item, name, says: [[document, value, detail]], src: [[text, view]], st: [kind, words] }. The document name shows only when two are compared.
  function aSays(x, two) { return '<div class="ra-v">' + (two ? '<span class="ra-l">' + escapeHtml(x[0]) + '</span>' : "") + '<span>' + (x[1] ? escapeHtml(x[1]) : '<span class="rc-n">Not found</span>') + (x[2] ? '<small>' + escapeHtml(x[2]) + '</small>' : "") + '</span></div>'; }
  function aTable(rows) {
    var heads = ["Item", "Document says", "Where it comes from", "State"], cell = function (l, html, cls) { return '<td role="cell"' + (cls ? ' class="' + cls + '"' : "") + ' data-l="' + l + '">' + html + '</td>'; };
    return '<table class="rc rc-c rc-a" role="table" aria-label="Stops and stretches that need attention"><thead role="rowgroup"><tr role="row">' + heads.map(function (h) { return '<th role="columnheader" scope="col">' + h + '</th>'; }).join("") + '</tr></thead><tbody role="rowgroup">' + rows.map(function (r) {
      var x = r.key && s4.noteOpen === r.key ? noteBox(r.key) : "", act = r.key && s4.noteOpen !== r.key ? noteSaved(r.key) + '<div class="rc-act">' + linkBtn(s4.notes[r.key] ? "Edit note" : "Add a note for the Checker", 'data-s4-note="' + r.key + '" aria-label="' + escapeHtml((s4.notes[r.key] ? "Edit the note" : "Add a note for the Checker") + ": " + r.name.toLowerCase()) + '"') + '</div>' : "";
      return '<tr role="row"' + (r.key ? ' data-op="' + r.key + '"' : "") + (x ? ' class="rc-has-x"' : "") + '><th role="rowheader" scope="row">' + escapeHtml(r.name) + '</th>' + cell(heads[1], r.says.map(function (v) { return aSays(v, r.says.length > 1); }).join("") + act) +
        cell(heads[2], r.src.filter(function (v) { return v[0]; }).map(function (v) { return rcSrc(v[0], v[1]); }).join(" · ") || '<span class="rc-n">—</span>') + cell(heads[3], st(r.st[0], r.st[1]), "rc-st") + '</tr>' +
        (x ? '<tr role="row" class="rc-xr"><td role="cell" colspan="4">' + x + '</td></tr>' : "");
    }).join("") + '</tbody></table>';
  }
  function aOrder(rows) { return rows.filter(function (r) { return r.st[0] === "warn"; }).concat(rows.filter(function (r) { return r.st[0] !== "warn"; })); }
  function aResult(rows) { // counts only the rows that compare the permit with the survey
    var seen = [];
    rows.filter(function (r) { return r.says.length > 1 && r.says[0][0] === "Permit"; }).forEach(function (r) { var hit = seen.filter(function (x) { return x[0] === r.st[1]; })[0]; if (hit) hit[1]++; else seen.push([r.st[1], 1]); });
    return seen.map(function (x) { return x[1] + " " + x[0].charAt(0).toLowerCase() + x[0].slice(1); });
  }
  function aCard(name, desc, body, cls) { return '<section class="s2n-card ' + (cls || "") + '"><h2>' + escapeHtml(name) + '</h2>' + (desc ? '<p class="s2n-desc">' + escapeHtml(desc) + '</p>' : "") + body + '</section>'; }
  // o: title, sub, km, map, no, cond, note, rows, stops, stopsSub
  function aView(o) {
    var dd = function (t, v) { return '<div><dt>' + t + '</dt><dd>' + v + '</dd></div>'; }, nf = '<span class="rc-n">Not found</span>', rows = aOrder(o.rows);
    return '<div class="ra-top"><section class="s2n-card ra-route"><div class="rc-route"><div><h2>' + escapeHtml(o.title) + '</h2><p class="s2n-desc">' + escapeHtml(o.sub) + '</p></div><dl><div><dt>Route survey</dt><dd>' + escapeHtml(o.km || "Not found") + '</dd></div><div id="s4Gkm" hidden><dt>Google Maps</dt><dd></dd></div></dl></div>' + o.map + '</section>' +
      '<div class="ra-side">' + aCard("Permit ↔ Route survey", "Read from both documents. We show both values and do not pick one.", '<dl class="ra-permit">' + dd("Permit", o.no ? escapeHtml(o.no) : nf) + dd("Conditions", o.cond ? escapeHtml(o.cond) : nf) + dd("Result", aResult(rows).map(function (x) { return '<span>' + escapeHtml(x) + '</span>'; }).join("")) + '</dl>' + (o.note || "")) +
      rcStops(o.stops, o.stopsSub) + '</div></div>' +
      aCard("Stops and stretches that need attention", "Open rows come first. Each source opens the document at that page.", aTable(rows), "ra-att flat");
  }
  function rcStops(list, sub) {
    var open = !!s4.stopsOpen;
    if (!list.length) return aCard("Stops along the route", "No stops found. We look for rows that start with km in the route survey.", "");
    return '<section class="s2n-card rc-stops"><button type="button" data-s4-stops="1" aria-expanded="' + open + '" aria-controls="rcStops"><span><b>' + list.length + (list.length === 1 ? " stop" : " stops") + ' along the route</b><small>' + escapeHtml(sub) + '</small></span><i aria-hidden="true"></i></button><div class="s4-list" id="rcStops"' + (open ? "" : " hidden") + '>' + list.map(function (x) { return s4Li(x[0], x[1]); }).join("") + '</div></section>';
  }
  // "Works, Vadodara, Gujarat, India" gives town "Vadodara" and place "Works"
  function rcPlace(t) {
    var parts = String(t).split(",").map(function (x) { return x.trim(); }).filter(Boolean), all = parts.slice();
    while (parts.length > 1 && /^(india|\d{6}|(andhra|arunachal|himachal|madhya|uttar) pradesh|assam|bihar|chhattisgarh|delhi|goa|gujarat|haryana|jharkhand|karnataka|kerala|maharashtra|manipur|meghalaya|mizoram|nagaland|odisha|punjab|rajasthan|sikkim|tamil nadu|telangana|tripura|uttarakhand|west bengal)(\s+\d{6})?$/i.test(parts[parts.length - 1])) parts.pop();
    return { town: parts[parts.length - 1] || String(t), place: all.length > 1 && parts.length > 1 ? parts[0] : "" };
  }
  function s4ViewReal() {
    var ends = routeEnds(), open = routeOpen(), v = s3State.survey.vals, pv = (s3State.permit && s3State.permit.vals) || [], ph = s3V("permit", "Permitted height"), size = s3V("survey", "Loaded size"), len = s3V("survey", "Route length"), pr = s3V("permit", "National highway route"), low = s3V("survey", "Lowest clearance"), br = s3V("survey", "Bridge"), ol = s3V("survey", "Overhead line"), co = s3V("permit", "Conditions"), no = s3V("permit", "Permit number"), rt = s3V("survey", "Route"), sp = s3V("survey", "Speed");
    var is = function (k) { return open.some(function (i) { return i.key === k; }); }, src = function (hit, doc, label) { return hit.p ? [(doc === "permit" ? "Permit p." : "Route survey p.") + hit.p, doc + "|" + label] : [""]; };
    var bs = routeBridges(), cb = pv.bridge, one = bs[0], limit = one && (one.note.match(/limit[^\d]{0,12}([\d.]+)\s*t\b/i) || [])[1], pkm = (pr.v.match(/[\d.,]*\d\s*km\b/i) || [])[0], sn = parseFloat(String(len.v).replace(/,/g, "")), pn = parseFloat(String(pkm || "").replace(/,/g, ""));
    var bridge = !br.v ? ["Route survey", ""] : bs.length === 1 ? ["Route survey", (limit ? limit + " t limit at " : one.name + ", ") + one.km, (limit ? one.name + ". " : "") + one.note] : bs.length ? ["Route survey", bs.length + " bridges", bs.map(function (x) { return x.km + ": " + (x.note || x.name); }).join(" ")] : ["Route survey", br.v];
    var line = ends.stops.filter(function (x) { return /overhead|power line|(HT|LT|kV) line|electric/i.test(x.name + " " + x.note); }), lp = String(low.v).split(" at ");
    var rows = [
      { key: is("bridges") ? "bridges" : "", name: "Bridges", says: [["Permit", cb ? cb.v : "", cb ? cb.d : ""], bridge], src: [cb ? src(cb, "permit", "Conditions") : [""], src(br, "survey", "Bridge")], st: br.v ? bridgeState() : ["warn", "Not found"] },
      { key: is("line") ? "line" : "", name: "Overhead line", says: [line.length === 1 ? ["", line[0].name + " at " + line[0].km, line[0].note] : ["", ol.v]], src: [src(ol, "survey", "Overhead line")], st: ["warn", ol.v ? "Owner to confirm" : "Not found"] },
      { name: "Route length", says: [["Permit", pkm || "", pkm ? "National highway only" : ""], ["Route survey", len.v]], src: [pkm ? src(pr, "permit", "National highway route") : [""], src(len, "survey", "Route length")], st: !len.v || !pkm ? ["warn", "Not found"] : pn <= sn ? ["none", "Explained"] : ["warn", "Needs a look"] },
      { key: is("height") ? "height" : "", name: "Height", says: [["Permit", ph.v], ["Route survey", v.loadedH ? pdShow(v.loadedH) : ""]], src: [src(ph, "permit", "Permitted height"), v.loadedH ? src(size, "survey", "Loaded size") : [""]], st: !ph.v || !v.loadedH ? ["warn", "Not found"] : is("height") ? ["warn", "Above the permit"] : ["none", "Checked at inspection"] },
      { key: is("clear") ? "clear" : "", name: "Lowest clearance", says: [["", lp[0], lp.slice(1).join(" at ")]], src: [src(low, "survey", "Lowest clearance")], st: !low.v ? ["warn", "Not found"] : is("clear") ? ["warn", "Load does not fit"] : ["none", "Checked at inspection"] },
      { name: "Speed", says: [["", sp.v]], src: [src(sp, "survey", "Speed")], st: sp.v ? ["ok", "Read"] : ["warn", "Not found"] }
    ];
    if (is("start")) rows.unshift({ key: "start", name: "Start of the route", says: [["Stage 2", stage2State.siteName], ["Route survey", v.from]], src: [src(rt, "survey", "Route")], st: ["warn", "Differs"] });
    var a = rcPlace(ends.start), z = rcPlace(ends.end), both = s4Points().both;
    return aView({ title: a.town + " to " + z.town, sub: [a.place && z.place ? a.place + " to " + z.place : "", "Route survey" + (rt.p ? " p." + rt.p : "")].filter(Boolean).join(" · "), km: len.v, no: no.v, cond: co.v, rows: rows,
      map: both ? '<div class="s4-map" id="s4MapHost" role="img" aria-label="Route map"><span>Loading the map</span></div><p class="s4-quiet">The map uses the addresses from Stage 2.</p><p class="s4-quiet" id="s4MapNote" aria-live="polite"></p>' : '<div class="s4-map ra-nomap"><p>Pick the start and the destination from the list in Stage 2 to see this route on the map.</p></div>',
      stops: ends.stops.map(function (x) { return [x.km + " · " + x.name, x.note]; }), stopsSub: ends.stops.length ? "Route survey p." + ends.stops[0].p : "" });
  }
  function s4ViewA() {
    if (realRoute()) return s4ViewReal();
    var differ = s4.A === "differ", start = s4Names().start;
    return aView({ title: start + " to Shahapur (VS-2)", sub: "Leg 1 · route survey", km: "[km]", no: "2026/HT5/20271", cond: "C-03, C-07, C-11",
      map: '<div class="s4-map" id="s4MapHost" role="img" aria-label="Route map"><svg viewBox="0 0 500 200" preserveAspectRatio="none" aria-hidden="true"><path d="M30 160 C120 150 150 60 250 90 S400 40 470 36" fill="none" stroke="#1216f2" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 8"/><circle cx="30" cy="160" r="6" fill="#17693a"/><circle cx="470" cy="36" r="6" fill="#a3221b"/></svg><span>Map · sample route</span></div><p class="s4-quiet">' + (s4Points().custom ? "The map uses the addresses from Stage 2." : "Sample route. Pick the start and destination in Stage 2 to show them here.") + '</p><p class="s4-quiet" id="s4MapNote" aria-live="polite"></p>',
      note: '<div class="ra-note"><b>Shahapur (VS-2)</b><p>The trailer is reconfigured there. Leg 2 needs its own inspection and release. This check covers Leg 1 only.</p></div>',
      rows: (s4.A === "point" ? [{ key: "point", name: "Point [no.] · Underpass", says: [["", "Coordinates about 10 km off the route"]], src: [["Route survey [page]"]], st: ["warn", "Needs a look"] }] : []).concat([
        { key: differ ? "bridges" : "", name: "Bridges", says: [["Permit", "[m]", "C-07, longest span"], ["Route survey", "[m]", "Span"]], src: [["Permit p.2", "permit|Conditions"], ["Route survey p.12", "survey|Bridge span"]], st: differ ? ["warn", "Differs"] : ["ok", "Matches"] },
        { key: "line", name: "Overhead line", says: [["", "Wire lifting arranged by the transporter"]], src: [["Route survey p.9", "survey|Overhead line"]], st: ["warn", "Owner to confirm"] },
        { name: "Route length", says: [["Permit", "[km]", "National highway only"], ["Route survey", "[km]"]], src: [["Permit p.1", "permit|National highway route"], ["Route survey p.1", "survey|Route length"]], st: ["none", "Explained"] },
        { name: "Height", says: [["Permit", "5.48 m"], ["Route survey", "[m]"]], src: [["Permit p.1", "permit|Permitted height"]], st: ["none", "Checked at inspection"] },
        { name: "Speed", says: [["", "[km/h]"]], src: [["Route survey [page]"]], st: ["none", "Read"] }]),
      stops: [["P01 · " + start, "Loading inspection"], ["Overhead line", "Route survey p.9"], ["Bridge", "Span check · route survey p.12"], ["Shahapur (VS-2)", "Trailer is reconfigured here"]], stopsSub: "Leg 1 · " + start + " to Shahapur" });
  }
  function s4Cols(l, r) { return '<div class="s4-cols"><div class="s4-left">' + l + '</div><div class="s4-right">' + r + '</div></div>'; }

  /* 4B */
  function bTypeBox(d) {
    return '<label class="type-l" for="bType">' + escapeHtml(d.name + (isCrew(d.key) ? " · licence number" : " registration number")) + '</label><div class="sheet-pick"><input id="bType" type="text" autocomplete="off" spellcheck="false" value="' + escapeHtml(s4.typed) + '"' + (s4.typeErr ? ' aria-invalid="true" aria-describedby="bTypeE"' : "") + '>' + secBtn("Use this number", 'data-b-type="1"') + linkBtn("Cancel", 'data-b-typecancel="1"') + '</div>' + (s4.typeErr ? '<small class="s4-err" id="bTypeE">' + escapeHtml(s4.typeErr) + '</small>' : "");
  }
  function bRow(d, o) { return bRowMain(d, o) + (isVeh(d.key) ? bExtraRows(d.key) : ""); }
  function bRowMain(d, o) {
    var e = s4.b[d.key]; o = o || {};
    var r = { id: d.key, name: o.name || d.name, drop: 'data-b-drop="' + d.key + '"' };
    if (!e) {
      r.name = o.empty || d.rc || d.opt || r.name; r.values = o.why || d.why; r.muted = true; r.source = "No file added"; r.status = ["none", "Not added"];
      r.action = secBtn("Upload", 'data-b-pick="' + d.key + '" aria-label="Upload ' + escapeHtml(r.name) + '"', "upfile");
      if (s4.typing === d.key) r.extra = bTypeBox(d);
      return docRow(r);
    }
    if (e.reading) { r.values = "Reading the file"; r.muted = true; r.source = e.name; r.status = ["info", "Reading"]; return docRow(r); }
    if (e.fail) {
      r.name = o.empty || d.rc || d.opt || r.name; r.values = e.fail; r.muted = true; r.source = e.name; r.status = ["bad", "Could not read"]; r.menu = "b:" + d.key;
      r.action = linkBtn("Replace", 'data-b-pick="' + d.key + '"', "Replace " + r.name);
      if (isVeh(d.key) || isCrew(d.key)) r.extra = s4.typing === d.key ? bTypeBox(d) : '<div class="type-link">' + linkBtn("Type the number instead", 'data-b-typefor="' + d.key + '"') + '</div>';
      return docRow(r);
    }
    r.values = isVeh(d.key) ? e.num : (isCrew(d.key) ? (e.typed ? "Licence number typed" : "Licence number read") : d.got);
    r.source = e.from; r.menu = "b:" + d.key;
    var miss = 0;
    if (e.vals) {
      miss = e.vals.filter(function (v) { return !v.v; }).length;
      if (isCrew(d.key)) r.values = "Licence number read" + (e.vals[1].v ? " · valid until " + e.vals[1].v : "");
      else if (/^load/.test(d.key)) r.values = bRange(d.key) || "Maximum " + e.vals[0].v;
      else if (/^cert/.test(d.key)) r.values = e.vals[0].v ? "Valid until " + e.vals[0].v : "Trained for " + e.vals[1].v;
      else if (d.key === "config") r.values = [e.vals[0].v && (/^\d+$/.test(e.vals[0].v) ? e.vals[0].v + " axle lines" : e.vals[0].v.replace(/^(\d+) lines?$/i, "$1 axle lines")), e.vals[1].v && e.vals[1].v + " per axle line"].filter(Boolean).join(" · ") || "Saddles and stoppers read";
    }
    r.status = e.typed ? ["info", "Added by you"] : confStatus(miss ? miss + " not found" : "", e.confirmed);
    if (!e.typed) r.action = e.confirmed ? linkBtn("View", 'data-b-check="' + d.key + '"', "View " + d.name.toLowerCase()) : secBtn("Confirm values", 'data-b-check="' + d.key + '" aria-label="Confirm values for ' + escapeHtml(d.name.toLowerCase()) + '"');
    if (isCrew(d.key)) r.extra = '<label class="agree"><input type="checkbox" data-b-agree="' + d.key + '"' + (e.consent ? " checked" : "") + '>' + d.agree + '</label>';
    return docRow(r);
  }
  function typeLink(list, label) {
    var free = list.filter(function (d) { return !s4.b[d.key]; });
    if (!free.length || s4.typing) return "";
    return '<div class="type-link">' + (s4.typeMenu === label ? '<span>Type the number for:</span>' + free.map(function (d) { return linkBtn(d.name, 'data-b-typefor="' + d.key + '"'); }).join("") : linkBtn(label, 'data-b-typemenu="' + escapeHtml(label) + '"')) + '</div>';
  }
  function bPaper(name, detail, kind, label) { return '<div class="s4-li"><div class="s4-li-t"><b>' + escapeHtml(name) + '</b><span>' + escapeHtml(detail) + '</span></div>' + st(kind, label, true) + '</div>'; }
  function bLicence(k, name) {
    var e = bOk(k);
    if (!e) return bPaper(name, "No licence added", "none", "Not added");
    return e.consent ? bPaper(name, "Sarathi, with consent" + (bReal() ? " · sample result" : ""), "ok", "Valid") : bPaper(name, (k === "driver" ? "Driver" : "Operator") + " has not agreed yet", "none", "Not checked");
  }
  function bAsset(d) {
    var e = bOk(d.key), rows = "", r = s4.result, VA = bReal() ? "Vahan · sample result" : "Vahan";
    if (!e) return "";
    if (d.key === "puller") rows = bPaper("RC and insurance", VA, "ok", "Valid") + (r === "bad" ? (bCurrent(s4.extra["fit:puller"]) ? bPaper("Fitness", "Renewed certificate p." + s4.extra["fit:puller"].p + " · valid until " + s4.extra["fit:puller"].until, "warn", "Expired, renewed") : bPaper("Fitness", VA + " · 06 Jul 2026", "bad", "Expired")) : bPaper("Fitness", VA, "ok", "Valid")) + bLicence("driver", "Driver licence") + bPaper("FASTag", "Tag active, commercial class" + (bReal() ? " · sample result" : ""), "ok", "Linked");
    else if (d.key === "trailer") rows = r === "wait" ? bPaper("RC and insurance", "Vahan did not answer", "none", "Not checked") + bPaper("Fitness", "Vahan did not answer", "none", "Not checked")
      : (r === "bad" ? (bCurrent(s4.extra["pol:trailer"]) ? bPaper("RC and insurance", "Policy p." + s4.extra["pol:trailer"].p + " · valid until " + s4.extra["pol:trailer"].until, "info", "Policy added") : bPaper("RC and insurance", VA + " · insurance not found", "warn", "Needs source")) : bPaper("RC and insurance", VA, "ok", "Valid")) + bPaper("Fitness", VA, "ok", "Valid");
    else rows = bPaper("RC and insurance", VA, "ok", "Valid") + bPaper("Fitness", VA, "ok", "Valid") + bLicence(d.key === "crane1" ? "op1" : "op2", "Operator licence");
    ["fit", "pol"].forEach(function (k) { // papers the Maker added that no row above shows yet
      var x = s4.extra[k + ":" + d.key]; if (!x || (r === "bad" && bCurrent(x) && /^(fit:puller|pol:trailer)$/.test(k + ":" + d.key))) return;
      rows += bPaper(B_X[k].title + " added", x.until ? "Valid until " + x.until : "End date not found", bCurrent(x) ? "info" : "warn", bCurrent(x) ? "Added" : x.until ? "Expired" : "Needs source");
    });
    return '<section class="s4-asset"><div class="s4-asset-h"><b>' + escapeHtml(d.name) + '</b><span>' + escapeHtml(e.num + " · " + e.from.replace(/^From/, "from").replace(/^Typed/, "typed")) + '</span></div><div class="s4-list">' + rows + '</div></section>';
  }
  // Nothing added yet: one drop area and the list of papers, the same as Stages 1 and 3 (Neelam, 24 Dec).
  function bEmpty() {
    return !s4.checked && !s4.bRows && !s4.typing && !s4.sorting && !s4.loose.length && !Object.keys(s4.extra).length && !Object.keys(s4.b).some(function (k) { return !s4.b[k].permit; });
  }
  function s4ViewBEmpty() {
    var need = function (n, t) { return '<div class="s3-what-item">' + icon("doc") + '<div><b>' + escapeHtml(n) + '</b><span>' + escapeHtml(t) + '</span></div></div>'; }, pu = s4.b.puller;
    return '<div class="s3-empty b-empty"><div class="s3-drop" data-b-drop="all">' + icon("upfile") + '<h2>Drag and drop all vehicle and crew papers here, or click to browse</h2>' +
      '<p>Drop all the files here at once. We read each one and put it in the right place. Renewed fitness certificates and insurance policies can go here too.</p>' +
      '<button type="button" class="btn pri b44" data-b-pick="all">Browse files</button>' + linkBtn("No copies? Type the numbers instead", 'data-b-rows="1"') + '</div>' +
      '<aside class="s3-what"><div class="b-cat"><h2>Puller and trailer</h2>' +
      need("Puller RC", pu ? "Not needed. " + pu.num + " is read from the MoRTH permit." : "Shows the puller registration number.") + need("Trailer RC", "Shows the trailer registration number.") + need("Driver licence", "Licence of the puller driver.") + need("Trailer configuration", "Axle lines, axle loads, saddles, stoppers.") + '</div>' +
      '<div class="b-cat"><h2>Cranes, only if a crane is used</h2>' +
      need("Crane RC (optional)", "One for each crane.") + need("Crane operator licence (optional)", "One for each crane operator.") + need("Crane load chart", "Lifting capacity. One for each crane.") + need("Crane operator certificate", "One for each crane operator.") + '</div></aside></div>';
  }
  // Papers we did not use, with the reason. The Maker never matches files to a list (Neelam, 24 Dec).
  function bLooseView() {
    if (!s4.loose.length || bBusy()) return "";
    return '<section class="s4-block">' + s4Sec("Not used · " + s4.loose.length, "We could not place these papers. The reason is on each one.") + '<div class="drs">' + s4.loose.map(function (x) {
      return docRow({ id: "loose-" + x.id, name: x.file.name, values: x.why, muted: true, source: x.tip, status: ["warn", "Not used"], action: linkBtn("Remove", 'data-b-loose-rm="' + x.id + '"', "Remove " + x.file.name) });
    }).join("") + '</div></section>';
  }
  /* Renewed fitness certificates and insurance policies. Each belongs to the vehicle whose number is on it. */
  var B_X = { fit: { name: "fitness certificate", title: "Fitness certificate", from: "From certificate p." }, pol: { name: "insurance policy", title: "Insurance policy", from: "From policy p." } };
  function bBusy() { return s4.sorting > 0 || Object.keys(s4.b).some(function (k) { return s4.b[k].reading; }); }
  function bDay(t) {
    var m = String(t || "").match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/), d = m ? new Date(+m[3], m[2] - 1, +m[1]) : new Date(String(t || "").replace(/(\d)(st|nd|rd|th)\b/, "$1"));
    return isNaN(d) ? null : d;
  }
  function bCurrent(e) { var d = e && bDay(e.until), now = new Date(); now.setHours(0, 0, 0, 0); return !!(d && d >= now); }
  function bOwner(num) { return num ? (B_VEH.filter(function (d) { var e = bOk(d.key); return e && e.num === num; })[0] || {}).key || "" : ""; }
  function bSettle() {
    if (bBusy()) return;
    Object.keys(s4.extra).forEach(function (id) { // the vehicle was removed or changed
      var e = s4.extra[id]; if (bOwner(e.look.num) !== id.split(":")[1]) { delete s4.extra[id]; bLeave(e.file, e.look, "", ""); }
    });
    s4.loose = s4.loose.filter(function (x) {
      var X = B_X[x.look.kind], L = x.look, own, id;
      if (!X) return true;
      own = bOwner(L.num); id = L.kind + ":" + own;
      if (own && !s4.extra[id]) { s4.extra[id] = bExtra(x.file, L); return false; }
      x.why = own ? bDef(own).name + " already has " + (L.kind === "fit" ? "a " : "an ") + X.name + "." : L.num ? "This " + X.name + " is for " + L.num + ". No vehicle here has that number." : "We could not find a vehicle number on this " + X.name + ".";
      x.tip = own ? "To change it, use Replace on its row" : L.num ? "Add the RC of that vehicle and we place this paper" : "Add a clearer PDF copy";
      return true;
    });
  }
  function bLeave(file, look, why, tip) { s4.loose.push({ id: ++s4.looseId, file: file, look: look, why: why, tip: tip }); }
  function bExtra(file, L) { return { file: file, look: L, name: file.name, url: fileUrl(file), until: L.until, p: L.untilP || 1, vals: [{ l: "Registration number", v: L.num, p: 1 }, { l: "Valid until", v: L.until, p: L.untilP }] }; }
  function bExtraRows(key) {
    return ["fit", "pol"].map(function (k) {
      var id = k + ":" + key, e = s4.extra[id], X = B_X[k]; if (!e) return "";
      var name = bDef(key).name + " · " + X.name;
      return docRow({ id: "x-" + k + "-" + key, name: name, values: e.until ? "Valid until " + e.until : "End date not found", source: X.from + e.p, status: confStatus(!e.until ? "1 not found" : bCurrent(e) ? "" : "Expired", e.confirmed), menu: "bx:" + id.replace(":", "-"),
        action: e.confirmed ? linkBtn("View", 'data-b-xcheck="' + id + '"', "View " + name) : secBtn("Confirm values", 'data-b-xcheck="' + id + '" aria-label="Confirm values for ' + escapeHtml(name) + '"') });
    }).join("");
  }
  function bExtraCheck(id) {
    var e = s4.extra[id], X = B_X[id.split(":")[0]], name = bDef(id.split(":")[1]).name + " · " + X.name;
    openCheck({ title: (e.confirmed ? "" : "Check · ") + name, paper: X.title.toUpperCase(), file: { name: e.name, url: e.url }, values: e.vals, readOnly: !!e.confirmed, fromFile: true,
      confirm: function () { e.confirmed = true; renderStage4(); showToast(X.title + " confirmed."); }, replace: function () { bPick("x:" + id); } });
  }
  function s4ViewB() {
    if (bEmpty()) return s4ViewBEmpty();
    var left, right, aside = '<div class="s4-aside"><b>Not decided here</b><p>Release is decided in Stage 5. This step only records what each paper says.</p></div>';
    if (!s4.checked) {
      var ready = B_VEH.some(function (d) { var e = bOk(d.key); return e && !e.permit; }) || B_CREW.some(function (d) { return bOk(d.key); });
      var rows = function (keys) { return '<div class="drs">' + keys.map(function (k) { return bRow(bDef(k)); }).join("") + '</div>'; }, defs = function (keys) { return keys.map(bDef); };
      // Every row has its paper: the large box goes, as in Stages 3 and 6. A renewed certificate or policy has no row of its own, so a small button stays.
      var full = !s4.sorting && B_ALL.every(function (d) { return bOk(d.key); });
      left = (full ? "" : '<div class="b-more" data-b-drop="all">' + icon("upfile") + '<div><b>' + (s4.sorting ? "Reading " + s4.sorting + (s4.sorting === 1 ? " file" : " files") : "Add more papers") + '</b><span>' + (s4.sorting ? "We put each one in the right place." : "Drop them here, all at once. We put each one in the right place.") + '</span></div>' + (s4.sorting ? "" : secBtn("Browse files", 'data-b-pick="all"')) + '</div>') + bLooseView() +
        '<section class="s4-block"><div class="sec-row">' + s4Sec("Puller and trailer", "We check vehicle numbers on Vahan, and the licence on Sarathi only if the driver agrees.") + (full ? secBtn("Add papers", 'data-b-pick="all"') : "") + '</div>' + rows(B_ROAD) + typeLink(defs(B_ROAD.slice(0, 3)), "No RC or licence copy? Type the number instead") + '</section>' +
        '<section class="s4-block">' + s4Sec("Cranes", "Only if a crane loads or unloads the cargo. Vahan does not hold the load chart or the operator certificate.") + (bOk("crane2") || s4.b.load2 || s4.b.cert2 ? rows(B_CRANE) : '<div class="drs">' + ["crane1", "op1"].map(function (k) { return bRow(bDef(k)); }).join("") + bRow(bDef("load1"), { empty: "Crane load chart", why: "Lifting capacity. One for each crane." }) + bRow(bDef("cert1"), { empty: "Crane operator certificate", why: "One for each crane operator." }) + ["crane2", "op2"].map(function (k) { return bRow(bDef(k)); }).join("") + '</div>') + typeLink(defs(["crane1", "op1", "crane2", "op2"]), "No crane RC or licence copy? Type the number instead") + '</section>' +
        (ready ? '<div class="type-link">' + secBtn("Check vehicles and licences", 'data-b-run="1"') + '</div>' : "");
      right = s4Block("What we check", "", s4Li("Vahan", "Registration, fitness, insurance, road tax, pollution certificate and weights for each vehicle.") + s4Li("FASTag", "Tag status and vehicle class for the puller.") +
        s4Li("Sarathi", "Driver and crane operator licences, only if they agree.") + s4Li("Your documents", "The trailer configuration, crane load chart and operator certificate.")) + aside;
    } else {
      var items = bItems(), docs = function (keys) { return '<div class="drs b-docs">' + keys.map(function (k) { return bRow(bDef(k)); }).join("") + '</div>'; }, craneDocs = [];
      ["1", "2"].forEach(function (n) { if (bOk("crane" + n) || s4.b["load" + n] || s4.b["cert" + n]) craneDocs.push("load" + n, "cert" + n); });
      left = '<section class="s4-block"><div class="sec-row">' + s4Sec("Puller and trailer", "Government records checked for each vehicle and the driver.") + linkBtn("Edit details", 'data-b-edit="1"') + '</div><div class="s4-assets">' + bAsset(bDef("puller")) + bAsset(bDef("trailer")) + '</div>' + docs(["config"]) + '</section>' +
        '<section class="s4-block">' + s4Sec("Cranes", craneDocs.length ? "Government records for each crane and operator, with its load chart and certificate." : "No crane added. If a crane loads or unloads the cargo, add it with Edit details.") + '<div class="s4-assets">' + bAsset(bDef("crane1")) + bAsset(bDef("crane2")) + '</div>' + (craneDocs.length ? docs(craneDocs) : "") + '</section>';
      right = '<section class="s4-block s4-need">' + (items.length ? s4Sec("Needs a person", items.length + (items.length === 1 ? " item" : " items")) + items.map(function (i) { return s4Band(i.kind, i.t, i.p, '<div class="s4-band-act">' + secBtn(i.act[0], i.act[1]) + '</div>'); }).join("") : s4Sec("Needs a person") + s4Band("ok", "Nothing to fix here", "Nothing on this screen is approved yet.")) + '</section>' + aside;
    }
    return s4Cols(left, right);
  }
  function bSet(key, entry) { s4.b[key] = entry; if (s4.typing === key) s4.typing = null; }
  function bPick(target) { s4.pick = target; var inp = $("#s4File"); inp.multiple = target === "all"; inp.value = ""; inp.click(); }

  /* Several papers at once. The kind comes from the title of the paper, then the file name. The crane side comes from the same places,
     then from the registration number. If neither says, the Maker chooses. */
  var B_PLATE = /\b[A-Z]{2}[\s-]?\d{1,2}[\s-]?[A-Z]{1,3}[\s-]?\d{4}\b/i;
  function bLook(file, doc) {
    var rows = doc && doc[0] ? doc[0].rows : [], txt = function (rs) { return rs.map(function (r) { return r.map(function (c) { return c.s; }).join(" "); }).join(" \n "); };
    var head = txt(rows.slice(0, 3)), name = file.name.replace(/\.[a-z0-9]+$/i, "").replace(/[-_.]+/g, " "), val = function (re) { var h = doc && pdFind(doc, re); return h ? h.v : ""; };
    var first = function (texts, list) { for (var i = 0; i < texts.length; i++) for (var j = 0; j < list.length; j++) if (list[j][1].test(texts[i])) return list[j][0]; return ""; };
    var o = { kind: first([head, name], [["fit", /\bfitness\b/i], ["pol", /\binsurance\b|\bpolicy\b/i], ["load", /load chart|capacity (chart|table)|lifting capacity/i], ["cert", /(operator|training|competency)\b.{0,20}\bcertificate|certificate of competen/i], ["config", /trailer (config|arrangement)|axle arrangement/i], ["crew", /licen[cs]e|\bdl\b/i], ["veh", /registration certificate|certificate of registration|\brc\b/i]]) };
    var role = val(/^role( on this move)?$/i), cls = val(/^(vehicle class|class of vehicle)$/i) + " " + val(/^body type$/i);
    o.side = first([head, name, role], [["2", /\bunloading\b/i], ["1", /\bloading\b/i]]);
    if (o.kind === "veh") o.who = first([head, name, cls], [["crane", /\bcrane\b/i], ["trailer", /\btrailer\b/i], ["puller", /\b(puller|prime mover|tractor)\b/i]]);
    if (o.kind === "crew") o.who = first([head, name, role], [["op", /\b(crane|operator)\b/i], ["driver", /\bdriver\b/i]]);
    var m = doc ? doc.map(function (pg) { return txt(pg.rows); }).join(" \n ").match(B_PLATE) : null;
    if (B_X[o.kind]) { var u = doc && pdFind(doc, /^((fitness|insurance|policy|certificate) )?(valid(ity)?( (until|till|up ?to|to))?|(date of )?expiry( date)?|expires on)$/i, function (v) { return bDay(v); }); o.until = u ? u.v : ""; o.untilP = u ? u.p : null; }
    o.num = o.kind && o.kind !== "crew" && m ? m[0].toUpperCase().replace(/[\s-]/g, "") : "";
    return o;
  }
  function bPlace(o, sides) {
    var pu = s4.b.puller, side = o.side || sides[o.num] || "";
    if (o.kind === "config") return "config";
    if (o.kind === "veh") return o.who === "trailer" || o.who === "puller" ? o.who : o.who === "crane" ? (side ? "crane" + side : "") : pu && pu.num && pu.num === o.num ? "puller" : "";
    if (o.kind === "crew") return o.who === "driver" ? "driver" : o.who === "op" && side ? "op" + side : "";
    return o.kind && side ? o.kind + side : "";
  }
  function bAddFiles(files) {
    var bad = [], list = Array.prototype.slice.call(files || []).filter(function (f) { var ok = /\.(pdf|jpe?g|png|webp|heic)$/i.test(f.name) || /^image\/|pdf$/.test(f.type || ""); if (!ok) bad.push(f.name); return ok; });
    if (bad.length) showToast(bad.join(", ") + " was not added. Add a PDF or a photo.");
    if (!list.length) return;
    bClearSamples();
    var run = s4.run; s4.sorting += list.length; renderStage4();
    Promise.all(list.map(function (f) {
      return (/\.pdf$/i.test(f.name) ? f.arrayBuffer().then(pdRead).catch(function () { return null; }) : Promise.resolve(null)).then(function (doc) { return { file: f, look: bLook(f, doc) }; });
    })).then(function (all) {
      if (run !== s4.run) return;
      s4.sorting -= list.length;
      var sides = {}, taken = {};
      ["1", "2"].forEach(function (n) { var e = bOk("crane" + n); if (e && !e.sample && e.num) sides[e.num] = n; });
      all.forEach(function (x) { if (x.look.kind === "veh" && x.look.who === "crane" && x.look.side && x.look.num) sides[x.look.num] = x.look.side; });
      all.forEach(function (x) {
        var L = x.look, k = bPlace(L, sides), e = k && s4.b[k], why = "", tip = "";
        if (B_X[L.kind]) { bLeave(x.file, L, "", ""); return; } // placed by its number once the RCs are read
        if (!k) {
          why = L.kind === "crew" ? "This licence does not say if it is for the driver or a crane operator." : L.kind === "veh" && L.who !== "crane" ? "This RC does not say which vehicle it is for." : L.kind ? "This crane paper does not say loading or unloading." : /\.pdf$/i.test(x.file.name) ? "This does not look like a paper for this step." : "This prototype reads PDFs, not photos.";
          tip = L.kind ? "Upload it on the right row below" : "If it is needed, upload it on its row below";
        } else if (taken[k] || (e && !e.sample && !e.permit && !e.fail)) { why = "There is already a file for " + bDef(k).name + "."; tip = "To change it, use Replace on its row"; }
        else if (k === "puller" && e && e.permit && L.num && L.num !== e.num) { why = "The permit gives puller " + e.num + ". This RC gives " + L.num + "."; tip = "To use this RC, use Replace on the puller row"; }
        if (why) { bLeave(x.file, L, why, tip); return; }
        taken[k] = true; bFromFile(k, x.file);
      });
      renderStage4();
    });
  }
  function bClearSamples() { // your files and the samples are never mixed
    var had = false;
    Object.keys(s4.b).forEach(function (k) { if (s4.b[k].sample) { delete s4.b[k]; had = true; } });
    if (had) { s4.checked = false; s4.extra = {}; s4.typing = null; showToast("The sample papers are cleared, so only your files show."); }
  }
  // One fitness certificate or policy, added for one vehicle. A wrong paper or another vehicle's paper is not taken.
  function bExtraFile(id, file) {
    var kind = id.split(":")[0], own = id.split(":")[1], X = B_X[kind];
    if (!/\.pdf$/i.test(file.name)) { showToast("This prototype reads PDFs, not photos. Add a PDF."); return; }
    file.arrayBuffer().then(pdRead).then(function (doc) {
      var L = bLook(file, doc), e = bOk(own);
      if (L.kind !== kind) { showToast("Not added. This file is not " + (kind === "fit" ? "a " : "an ") + X.name + "."); return; }
      if (!e || L.num !== e.num) { showToast("Not added. This " + X.name + " is for " + (L.num || "an unknown vehicle") + ". The " + bDef(own).name.toLowerCase() + " is " + (e ? e.num : "not added") + "."); return; }
      s4.extra[id] = bExtra(file, L); renderStage4();
      showToast(bCurrent(s4.extra[id]) ? X.title + " added. Valid until " + L.until + "." : X.title + " added, but " + (L.until ? "it ended on " + L.until + "." : "we could not find its end date."));
    }).catch(function () { showToast("We could not read this file. Add a clearer PDF copy."); });
  }
  function bFromFile(target, file) {
    var ok = /\.(pdf|jpe?g|png|webp|heic)$/i.test(file.name) || /^image\/|pdf$/.test(file.type || "");
    if (!ok) { showToast("Add a PDF or a photo."); return; }
    if (target === "oem") { s3ReadFile("oem", file); return; }
    if (/^x:/.test(target)) { bExtraFile(target.slice(2), file); return; }
    if (target === "lift") { s4.lift = file.name; renderStage4(); showToast("Lift plan added."); return; }
    var e = { name: file.name, url: fileUrl(file), image: !/\.pdf$/i.test(file.name), reading: true }, d = bDef(target);
    bClearSamples();
    if (target === "puller") s4.pullerGone = false;
    bSet(target, e); renderStage4();
    var fail = function (why) { if (s4.b[target] !== e) return; e.reading = false; e.fail = why; renderStage4(); };
    if (e.image) { setTimeout(function () { fail("This prototype reads PDFs, not photos. Add a PDF" + (isVeh(target) || isCrew(target) ? " or type the number." : ".")); }, 300); return; }
    file.arrayBuffer().then(pdRead).then(function (doc) {
      if (s4.b[target] !== e) return;
      var vals = bExtract(target, doc);
      if (isVeh(target) && !vals[0].v) return fail("We could not find a registration number. Check that this is the right file.");
      if (isCrew(target) && !vals[0].v) return fail("We could not find a licence number. Check that this is the right file.");
      if (!vals.some(function (v) { return v.v; })) return fail("We could not find the values we need. Check that this is the right file.");
      var at = (vals.filter(function (v) { return v.v; })[0] || {}).p;
      e.reading = false; e.vals = vals;
      if (isVeh(target)) { e.num = vals[0].v; e.from = "From RC p." + at; } else e.from = isCrew(target) ? "From licence p." + at : d.src.replace(/ p\.\d+$/, "") + " p." + at;
      renderStage4();
    }).catch(function (err) { fail(/scan or a picture|reader did not load/.test(err && err.message) ? err.message : "We could not read this file. Add a clearer PDF copy."); });
  }
  function bCheck(key, on) {
    var d = bDef(key), e = s4.b[key];
    var vals = e.vals ? e.vals : isVeh(key) ? [{ l: "Registration number", v: e.num, p: 1 }] : (isCrew(key) ? [{ l: "Licence number", v: "[licence number]", p: 1 }] : d.v.map(function (v) { return { l: v[0], v: v[1], p: v[2] }; }));
    var hit = on && vals.filter(function (v) { return v.p && (v.l === on || (/^load/.test(key) && v.l === "Capacity by distance")); })[0];
    openCheck({ title: (e.confirmed ? "" : "Check · ") + d.name, paper: e.permit ? "MORTH PERMIT" : d.name.toUpperCase(), file: { name: e.permit ? "MoRTH-permit.pdf" : (e.name || (isVeh(key) ? "RC.pdf" : (isCrew(key) ? "Licence.jpg" : d.src.replace(/ p\.\d+$/, "").replace(/ /g, "-") + ".pdf"))), url: e.url || "", image: e.image }, values: vals, on: hit ? hit.l : null, page: hit ? hit.p : null, readOnly: !!e.confirmed, fromFile: !!e.vals,
      confirm: function () { e.confirmed = true; renderStage4(); showToast(d.name + " confirmed."); }, replace: function () { bPick(key); } });
  }
  MENU.bx = { replace: function (m) { bPick("x:" + m.replace("-", ":")); }, remove: function (m) {
    var id = m.replace("-", ":");
    var keep = s4.extra[id]; delete s4.extra[id]; s4.bRows = true; renderStage4();
    showUndo(B_X[id.split(":")[0]].title + " removed", function () { if (!s4.extra[id]) { s4.extra[id] = keep; renderStage4(); } });
  } };
  MENU.b = {
    replace: function (k) { bPick(k); },
    canRemove: function (k) { return !(s4.b[k] && s4.b[k].permit); },
    remove: function (k) {
      var keep = s4.b[k], was = s4.checked, d = bDef(k);
      delete s4.b[k]; s4.bRows = true; if (k === "puller") s4.pullerGone = true;
      renderStage4();
      showUndo(d.name + " removed", function () { if (!s4.b[k]) { s4.b[k] = keep; s4.checked = was; if (k === "puller") s4.pullerGone = false; renderStage4(); } });
    }
  };
  function loadStage4B(kind) {
    s4.b = {}; s4.extra = {}; s4.typing = null; s4.typeMenu = ""; s4.pullerGone = false; s4.checked = false; s4.bRows = false; s4.sorting = 0; s4.loose = []; s4.run++;
    s4.b.puller = { num: "MH46H1063", from: "From MoRTH permit p.1", permit: true };
    if (s3Real("permit")) delete s4.b.puller; // renderStage4 reads it from your permit again
    if (kind === "start") return;
    s4.b.trailer = { num: "MH06AQ7352", from: "From RC p.1" }; s4.b.crane1 = { num: "MH04LH3544", from: "From RC p.1" };
    s4.b.driver = { from: "From licence, front", consent: kind !== "wait" }; s4.b.op1 = { from: "From licence, front", consent: kind !== "ready" };
    if (kind === "ready") { bMark(); return; }
    s4.b.crane2 = { num: "GJ03HE7659", from: "Typed, no RC added", typed: true }; s4.b.op2 = { from: "From licence, front", consent: true };
    s4.checked = true; s4.result = kind;
    B_DOCS.forEach(function (d) { if (kind === "bad" && /2$/.test(d.key)) return; s4.b[d.key] = { from: d.src, confirmed: kind !== "bad" }; });
    bMark();
  }
  function bMark() { Object.keys(s4.b).forEach(function (k) { if (!(k === "puller" && s3State.permit)) s4.b[k].sample = true; }); }

  /* 4C. Every row: name, value, source, status, label, bucket, view target [where, key, value label] */
  // The documents that state the same value. We compare them and never pick one.
  var CMP = {
    width: [["oem", "Cargo width"], ["lashing", "Cargo width"]],
    weight: [["oem", "Cargo weight"], ["stowage", "Cargo weight"], ["survey", "Loaded weight"]],
    tweight: [["stowage", "Trailer weight"], ["lashing", "Trailer weight"]],
    tcg: [["stowage", "Trailer CG height"], ["lashing", "Trailer CG height"]]
  };
  function docNum(x) { return x.n != null ? x.n : (pdNumKg(x.v) != null ? pdNumKg(x.v) : pdNumM(x.v)); }
  function cGroups() {
    var nocg = s4.C === "nocg", chart = bOk("load1") || bOk("load2"), ck = bOk("load1") ? "load1" : "load2", conf = bOk("config"), axle = bVal("config", "Axle lines"), sad = s4.saddle;
    var P = ["none", "Provisional", "provisional"], W = ["warn", "Conflict", "conflict"], M = ["bad", "Missing", "missing"];
    if (anyReal()) {
      var one = function (name, key, label) { var x = s3V(key, label); return x.v ? [name, x.v, x.src, P, ["s3", key, label]] : [name, "", x.src, M]; };
      var cmp = function (name, list, tol) { // the same value in several documents
        var got = list.map(function (l) { var x = s3V(l[0], l[1]); x.at = l; return x; }).filter(function (x) { return x.v; });
        if (!got.length) return [name, "", list.map(function (l) { return s3V(l[0], l[1]).src; })[0], M];
        var diff = got.some(function (x) { return Math.abs((docNum(x) || 0) - (docNum(got[0]) || 0)) > tol; }), seen = [];
        got.forEach(function (x) { if (!seen.some(function (y) { return docNum(y) === docNum(x); })) seen.push(x); });
        return [name, seen.map(function (x) { return x.v; }).join(" or "), got.map(function (x) { return x.src; }).join(" · "), diff ? W : (got.length > 1 ? ["ok", "Verified", "verified"] : P), ["s3", got[0].at[0], got[0].at[1]]];
      };
      var cgv = s3V("oem", "CG height");
      return [
        { key: "cargo", name: "Cargo", rows: [one("Cargo length", "oem", "Cargo length"), cmp("Cargo width", CMP.width, 0.005), one("Cargo height", "oem", "Cargo height"), cmp("Cargo weight", CMP.weight, 1),
          nocg ? ["Cargo centre of gravity (CG)", "", "Not marked on the OEM drawing", ["bad", "Missing · Hold", "missing"]] : ["Cargo centre of gravity (CG)", cgv.v + " height", cgv.src, ["ok", "Verified", "verified"], ["s3", "oem", "CG height"]]] },
        { key: "lifting", name: "Lifting", rows: [
          chart ? ["What the crane can lift at this distance", chart.vals ? bRange(ck) || "Maximum " + chart.vals[0].v : "[capacity]", chart.vals ? chart.from + (bOk("load1") && bOk("load2") ? " · loading crane" : "") : "Load chart (4B) · sample", P, ["b", ck]] : ["What the crane can lift at this distance", "", "Load chart not added in 4B", M],
          s4.lift ? ["Load share between the two cranes", "[share]", s4.lift + " · added by you", P] : ["Load share between the two cranes", "", "Needs the lift plan", M]] },
        { key: "vehicle", name: "Vehicle", rows: [one("Trailer", "stowage", "Trailer"), one("Trailer arrangement", "stowage", "Trailer arrangement"),
          conf ? (conf.vals && !axle.v ? ["Axle lines", "", "Not found in the trailer configuration", M] : ["Axle lines", conf.vals ? axle.v : "8 lines", conf.vals ? conf.from : "Trailer configuration (4B) · sample", P, ["b", "config"]]) : ["Axle lines", "", "Trailer configuration not added in 4B", M],
          cmp("Trailer weight", CMP.tweight, 1),
          sad ? ["Loaded height", "", "Saddle height " + sad + " m, added by you", ["none", "Calculated later", "later"]] : ["Loaded height", "", "Needs the saddle height", M]] },
        { key: "securing", name: "Securing", rows: [one("Lashing points", "lashing", "Lashing points"), one("Stoppers", "lashing", "Stoppers"), one("Support under the cargo", "stowage", "Support under the cargo")] }
      ];
    }
    return [
      { key: "cargo", name: "Cargo", rows: [
        ["Cargo length × width × height", "7.2 × (3.4 or 3.2) × 3.9 m", "OEM drawing p.1 · Lashing plan p.2", W, ["s3", "oem", "Cargo width"]],
        ["Cargo weight", "62,000 kg", "Stowage plan p.2 · OEM drawing p.1", ["ok", "Verified", "verified"], ["s3", "stowage", "Cargo weight"]],
        nocg ? ["Cargo centre of gravity (CG)", "", "Not marked on the OEM drawing", ["bad", "Missing · Hold", "missing"]] : ["Cargo centre of gravity (CG)", "1.85 m height", "OEM drawing p.1", ["ok", "Verified", "verified"], ["s3", "oem", "CG height"]]] },
      { key: "lifting", name: "Lifting", rows: [
        chart ? ["What the crane can lift at this distance", chart.vals ? bRange(ck) || "Maximum " + chart.vals[0].v : "[capacity] for 62 t", chart.vals ? chart.from : "Load chart (4B)", P, ["b", ck]] : ["What the crane can lift at this distance", "", "Load chart not added in 4B", M],
        s4.lift ? ["Load share between the two cranes", "[share]", s4.lift + " · added by you", P] : ["Load share between the two cranes", "", "Needs the lift plan", M]] },
      { key: "vehicle", name: "Vehicle", rows: [
        ["Trailer", "Goldhofer THP/SL", "Stowage plan p.2", P, ["s3", "stowage", "Trailer"]],
        conf ? (conf.vals && !axle.v ? ["Axle lines", "", "Not found in the trailer configuration", M] : ["Axle lines", conf.vals ? axle.v : "8 lines", conf.vals ? conf.from : "Trailer configuration (4B)", P, ["b", "config"]]) : ["Axle lines", "", "Trailer configuration not added in 4B", M],
        ["Trailer weight", "26 t or 26.4 t", "Stowage plan p.2 · Lashing plan p.2", W, ["s3", "stowage", "Trailer weight"]],
        sad ? ["Loaded height", "", "Saddle height " + sad + " m, added by you", ["none", "Calculated later", "later"]] : ["Loaded height", "", "Needs the saddle height", M]] },
      { key: "securing", name: "Securing", rows: [
        ["Lashing points", "Front and rear chain points", "Lashing plan p.2", P, ["s3", "lashing", "Lashing points"]],
        ["Wheel seated in saddle", "Required", "Stowage plan p.5", P, ["s3", "stowage", "Wheel seated in saddle"]]] }
    ];
  }
  // Everything that still needs a person, except the Hold.
  function cOpen() {
    var l = [["width", "Cargo width: 3.4 m or 3.2 m?", "OEM drawing p.1 says 3.4 m · Lashing plan p.2 says 3.2 m", "note"], ["tweight", "Trailer weight: 26 t or 26.4 t?", "Stowage plan p.2 says 26 t · Lashing plan p.2 says 26.4 t", "note"]];
    if (anyReal()) {
      l = [];
      [["width", "Cargo width", 0.005], ["weight", "Cargo weight", 1], ["tweight", "Trailer weight", 1]].forEach(function (c) {
        var got = CMP[c[0]].map(function (k) { return s3V(k[0], k[1]); }).filter(function (x) { return x.v; });
        if (!got.length) l.push([c[0], c[1] + " is not in your documents", "We looked in the " + joinAnd(CMP[c[0]].map(function (k) { return s3Doc(k[0]).short; })), "note"]);
        else if (got.some(function (x) { return Math.abs((docNum(x) || 0) - (docNum(got[0]) || 0)) > c[2]; })) l.push([c[0], c[1] + ": " + got.map(function (x) { return x.v; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join(" or ") + "?", got.map(function (x) { return x.src + " says " + x.v; }).join(" · "), "note"]);
      });
    }
    if (!s4.saddle) l.push(["saddle", "Saddle height is missing", "Needed to work out the loaded height", "saddle"]);
    if (!s4.lift) l.push(["lift", "Load share between the two cranes is missing", "How much of the cargo each crane lifts. It comes from the lift plan.", ["Add lift plan", 'data-b-pick="lift"']]);
    if (!bOk("load1") && !bOk("load2")) l.push(["chart", "Crane load chart is missing", "Shows what the crane can lift at this distance", ["Add load chart", 'data-b-pick="load1"']]);
    if (!bOk("config")) l.push(["config", "Trailer configuration is missing", "Shows the axle lines and axle loads", ["Add trailer configuration", 'data-b-pick="config"']]);
    return l;
  }
  // The open item of a row, shown in the row itself: what is wrong, the one thing to do, and its form.
  var C_OPEN = { width: ["Cargo width", "Cargo length × width × height"], weight: ["Cargo weight"], tweight: ["Trailer weight"], saddle: ["Loaded height"], lift: ["Load share between the two cranes"], chart: ["What the crane can lift at this distance"], config: ["Axle lines"] };
  function cAct(o) {
    if (o[3] === "note") return { note: s4.noteOpen === o[0] ? "" : noteSaved(o[0]), act: s4.noteOpen === o[0] ? "" : linkBtn(s4.notes[o[0]] ? "Edit note" : "Add a note for the Checker", 'data-s4-note="' + o[0] + '"'), extra: s4.noteOpen === o[0] ? noteBox(o[0]) : "" };
    if (o[3] !== "saddle") return { act: linkBtn(o[3][0], o[3][1]), extra: "" };
    return { act: s4.saddleOpen ? "" : linkBtn("Add saddle height", 'data-c-saddle="open"'), extra: !s4.saddleOpen ? "" :
      '<label class="type-l" for="cSaddle">Saddle height in metres</label><div class="sheet-pick"><input id="cSaddle" type="number" min="0" step="0.01" inputmode="decimal"' + (s4.saddleErr ? ' aria-invalid="true" aria-describedby="cSaddleE"' : "") + '>' + secBtn("Use this height", 'data-c-saddle="save"') + linkBtn("Cancel", 'data-c-saddle="cancel"') + '</div>' + (s4.saddleErr ? '<small class="s4-err" id="cSaddleE">' + escapeHtml(s4.saddleErr) + '</small>' : "") };
  }
  // Each document named in the source opens at its own page.
  function cSource(r) {
    var at = r[4], same;
    if (!at) return escapeHtml(r[2]);
    var link = function (text, view) { return '<button type="button" class="src-lk rc-src" data-c-view="' + escapeHtml(view.join("|")) + '" aria-label="' + escapeHtml("Open the source of " + r[0].toLowerCase() + ": " + text) + '">' + escapeHtml(text) + '</button>'; };
    if (at[0] !== "s3") return link(r[2], at.length > 2 ? at : at.concat(r[0]));
    same = Object.keys(CMP).map(function (k) { return CMP[k]; }).filter(function (l) { return l.some(function (x) { return x[0] === at[1] && x[1] === at[2]; }); })[0] || [];
    return r[2].split(" · ").map(function (part) {
      var d = S3_DOCS.filter(function (x) { return part.toLowerCase().indexOf(x.short.toLowerCase() + " p.") === 0; })[0], hit;
      if (!d) return escapeHtml(part);
      hit = same.filter(function (x) { return x[0] === d.key; })[0];
      return link(part, ["s3", d.key, hit ? hit[1] : at[2]]);
    }).join(" · ");
  }
  // Value, Document says, Where it comes from, State: the A3 page 10 table (Neelam, 24 Dec).
  function cTable(label, rows, open, heads) {
    heads = heads || ["Value", "Document says", "Where it comes from", "State"];
    var cell = function (i, html, cls) { return '<td role="cell"' + (cls ? ' class="' + cls + '"' : "") + ' data-l="' + heads[i] + '">' + html + '</td>'; };
    return '<table class="rc rc-c' + (heads.length === 3 ? " rc-c3" : "") + '" role="table" aria-label="' + escapeHtml(label) + '"><thead role="rowgroup"><tr role="row">' + heads.map(function (h) { return '<th role="columnheader" scope="col">' + h + '</th>'; }).join("") + '</tr></thead><tbody role="rowgroup">' + rows.map(function (r) {
      var o = (open || []).filter(function (x) { return C_OPEN[x[0]].indexOf(r[0]) > -1; })[0], a = o ? cAct(o) : null, state = st(r[3][0], r[3][1]);
      var says = (r[1] ? escapeHtml(r[1]) : '<span class="rc-n">No value</span>') + (o && o[3] === "note" ? '<small>' + escapeHtml(o[2]) + '</small>' : "") + (a && a.note || "") + (a && a.act ? '<div class="rc-act">' + a.act + '</div>' : "");
      return '<tr role="row"' + (o ? ' data-op="' + o[0] + '"' : "") + (a && a.extra ? ' class="rc-has-x"' : "") + '><th role="rowheader" scope="row">' + escapeHtml(r[0]) + '</th>' + (heads.length === 3 ? cell(1, escapeHtml(r[2])) + cell(2, state, "rc-st") : cell(1, says) + cell(2, cSource(r)) + cell(3, state, "rc-st")) + '</tr>' +
        (a && a.extra ? '<tr role="row" class="rc-xr"><td role="cell" colspan="4">' + a.extra + '</td></tr>' : "");
    }).join("") + '</tbody></table>';
  }
  // CG of cargo and trailer together: (cargo weight x its CG height + trailer weight x its CG height) / total weight.
  // Formula from the master map (5A), confirmed 24 Dec. All heights start from the ground, so the deck and saddle go under the cargo CG.
  // Worked out again on every draw, so a new trailer paper never leaves an old result. A missing or conflicting input gives no result.
  function cgInputs(all) {
    var pick = function (label, name) { var x = all.filter(function (r) { return r[0] === label; })[0]; return [name, x[1], x[2], x[3], x[4]]; }, need = ["warn", "Needs source"], conf = bOk("config");
    var cg = pick("Cargo centre of gravity (CG)", "Cargo CG height"); cg[1] = cg[1].replace(/ height$/, " above the cargo base");
    var trailer = function (label) {
      var x = bVal("config", label);
      return x.v ? [label, x.v + " from the ground", conf.from, ["none", "Provisional"], ["b", "config"]] : [label, "", conf ? "Not found in the trailer configuration" : "Trailer configuration not added in 4B", need];
    };
    return [pick("Cargo weight", "Cargo weight"), cg, pick("Trailer weight", "Trailer weight"), cgTrailer(need), trailer("Trailer deck height"),
      s4.saddle ? ["Saddle or packing height", s4.saddle + " m", "Added by you", ["info", "Added by you"]] : ["Saddle or packing height", "", "Add the saddle height in the Vehicle group", need]];
  }
  // From the stowage and lashing plans. Both values show when they differ. A height with no "from the ground" is shown but not used.
  function cgTrailer(need) {
    var L = "Trailer CG height", got = CMP.tcg.map(function (k) { var x = s3V(k[0], k[1]); x.k = k[0]; return x; }).filter(function (x) { return x.v; });
    if (!got.length) {
      var there = CMP.tcg.filter(function (k) { return s3State[k[0]] && s3State[k[0]].status === "read"; }).map(function (k) { return s3Doc(k[0]).short; });
      return [L, "", there.length ? "Not found in the " + there.join(" or the ") : "Stowage and lashing plans not added in Stage 3", need];
    }
    var differ = got.some(function (x) { return x.v !== got[0].v; });
    return [L, got.map(function (x) { return x.v; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join(" or "), got.map(function (x) { return x.src; }).join(" · "),
      differ ? ["warn", "Conflict"] : !/from the ground$/.test(got[0].v) ? ["warn", /(above|from) /.test(got[0].v) ? "Not from the ground" : "Start point not given"] : got.length > 1 ? ["ok", "Verified"] : ["none", "Provisional"], ["s3", got[0].k, L]];
  }
  function cgResult(rows) {
    if (rows.some(function (r) { return !r[1] || r[3][1] === "Conflict" || r[3][1] === "Not from the ground" || r[3][1] === "Start point not given"; })) return null;
    var cw = pdNumKg(rows[0][1]), ch = pdNumM(rows[1][1]), tw = pdNumKg(rows[2][1]), th = pdNumM(rows[3][1]), deck = pdNumM(rows[4][1]), sad = Number(s4.saddle);
    if (![cw, ch, tw, th, deck, sad].every(function (x) { return x > 0; })) return null;
    var h = deck + sad + ch, kg = function (x) { return Math.round(x).toLocaleString("en-IN") + " kg"; }, m = function (x) { return x.toFixed(2) + " m"; };
    return { v: m((cw * h + tw * th) / (cw + tw)) + " from the ground", how: "(" + kg(cw) + " × " + m(h) + " + " + kg(tw) + " × " + m(th) + ") ÷ " + kg(cw + tw) + ". " + m(h) + " is deck + saddle + cargo CG." };
  }
  function s4ViewC() {
    var nocg = s4.C === "nocg", groups = cGroups(), all = [], open = cOpen(), n = {};
    groups.forEach(function (g) { all = all.concat(g.rows); });
    all.forEach(function (r) { n[r[3][2]] = (n[r[3][2]] || 0) + 1; });
    var cgIn = cgInputs(all), cgRes = cgResult(cgIn), cgMiss = cgIn.some(function (r) { return !r[1]; });
    var card = function (key, name, desc, table) { return '<section class="s2n-card c-card flat" data-c-card="' + key + '"><h2>' + name + '</h2>' + (desc ? '<p class="s2n-desc">' + desc + '</p>' : "") + table + '</section>'; };
    // Same strip as the package totals in Stage 1. The line under each number says what the word means.
    var kpis = [["verified", "Verified", "v", "verified", "Two documents agree, or the OEM drawing gives the CG"], ["provisional", "Provisional", "", "one_doc", anyReal() ? "Only one document gives it" : "The source is not final yet"], ["conflict", "Conflicts", "c", "differ", "Two documents differ, and we show both"], ["missing", "Missing", "m", "not_found", "No document gives it yet"]];
    return '<div class="s1-strip c-strip">' + kpis.map(function (c) { return '<div class="s1-strip-cell ' + (n[c[0]] && c[2] ? "k-" + c[2] : "") + '"><div class="s1-strip-label"><span class="s1-strip-ico"><svg viewBox="0 -960 960 960" aria-hidden="true"><path d="' + STRIP_ICON[c[3]] + '"/></svg></span><span>' + c[1] + '</span></div><div class="s1-strip-value"><b>' + (n[c[0]] || 0) + '</b></div><small>' + c[4] + '</small></div>'; }).join("") + '</div>' +
      (nocg ? '<section class="hold"><div>' + s4Icon("bad", 20) + '<div><b>Engineering Hold: cargo centre of gravity (CG) is missing</b><p>The OEM drawing does not mark it. The Hold is shown in Stage 5 and blocks release there. This screen never releases anything.</p></div></div>' + secBtn("Add OEM drawing", 'data-b-pick="oem"') + '</section>' : "") +
      groups.map(function (g) { return card(g.key, g.name, "", cTable(g.name, g.rows, open)); }).join("") +
      card("cg", "CG of cargo and trailer together", "On the trailer, the cargo sits higher, so the two share one balance point. We work it out from the weight and CG height of each, measured from the ground. The higher it is, the more easily the load can tip.",
        cTable("CG of cargo and trailer together", cgIn.concat([cgRes ? ["Result", cgRes.v, cgRes.how, ["none", "Calculated"]] : ["Result", "", cgMiss ? "Worked out only when all six inputs are known" : cgIn.some(function (r) { return r[3][1] === "Conflict"; }) ? "Two documents give different values. Fix that first" : "The plan must give the trailer CG height from the ground", ["none", "Cannot assess"]]]))) +
      card("safety", "Safety checks", "", cTable("Safety checks", [["Sideways stability", cgRes ? "The limit is not set yet" : "The CG of cargo and trailer together"], ["Forward and braking", "The lashing plan and trailer weight"], ["Hold-down", "The lashing plan"], ["Combined weight", "Cargo, trailer and puller, against the permit"], ["Width on each stretch", "Cargo width against the lanes on the route"]].map(function (c, i) { return [c[0], "", c[1], ["none", !i ? "Cannot assess" : "Calculated later"]]; }), null, ["Check", "What it needs", "State"]));
  }

  /* 4D: the A3 movement register (page 11). A one-time movement has one row, M1 (Varun, 24 Dec). */
  function dCargo() {
    var f = isRead(DOCS.inv) && DOCS.inv.data.fields ? DOCS.inv.data.fields.cargoDescription : null;
    if (f && f.value) return { v: String(f.value), src: "Invoice p." + (f.page || 1) };
    var names = (isRead(DOCS.pl) ? DOCS.pl.data.packages || [] : []).map(function (p) { return p.description; }).filter(Boolean);
    return names.length ? { v: names.slice(0, 2).join("; ") + (names.length > 2 ? "; and " + (names.length - 2) + " more" : ""), src: "Packing list" } : null;
  }
  function dMissing() {
    return [["date", s4.moveDate], ["cargo", dCargo()], ["puller", (bOk("puller") || {}).num], ["trailer", (bOk("trailer") || {}).num]].filter(function (x) { return !x[1]; }).map(function (x) { return x[0]; });
  }
  function dDay(iso) { var p = iso.split("-"); return Number(p[2]) + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][p[1] - 1] + " " + p[0]; }
  function s4ViewD() {
    var no = s3V("permit", "Permit number"), cargo = dCargo(), miss = dMissing(), from = rcPlace(stage2State.siteName || ""), to = stage2State.destination ? rcPlace(stage2State.destination) : null, heads = ["No.", "Date", "Cargo", "Puller and trailer", "Cranes", "Permit, e-way bill, LR", "State"];
    var none = function (t) { return '<span class="rc-n">' + t + '</span>'; }, line = function (html, sub) { return '<div class="rd-v">' + html + (sub ? '<small>' + escapeHtml(sub) + '</small>' : "") + '</div>'; };
    var veh = function (k, name) { var e = bOk(k); return e && e.num ? line(escapeHtml(e.num), name + (e.from ? " · " + e.from.charAt(0).toLowerCase() + e.from.slice(1) : "")) : line(none(name + " not added")); };
    var crane = ["crane1", "crane2"].filter(function (k) { return (bOk(k) || {}).num; });
    var later = function (t) { return line(t + ' <span class="st none quiet">Stage 6</span>'); };
    var cells = [
      (s4.moveDate ? line(dDay(s4.moveDate)) : line(none("Not added"))) + (s4.moveOpen ? "" : '<div class="rc-act">' + linkBtn(s4.moveDate ? "Change date" : "Add date", 'data-d-date="open"', (s4.moveDate ? "Change" : "Add") + " the movement date") + '</div>'),
      cargo ? line(escapeHtml(cargo.v), cargo.src) : line(none("Not found in the invoice or packing list")),
      veh("puller", "Puller") + veh("trailer", "Trailer"),
      crane.length ? crane.map(function (k) { return veh(k, k === "crane1" ? "Loading" : "Unloading"); }).join("") : line(none("No crane added")),
      line("Permit " + (no.v ? escapeHtml(no.v) + '<br>' + rcSrc("MoRTH permit p." + (no.p || 1), "permit|Permit number") : none("number not found"))) + later("E-way bill") + later("LR"),
      miss.length ? st("warn", "Needs " + (miss.length > 1 ? miss.slice(0, -1).join(", ") + " and " : "") + miss[miss.length - 1]) : st("ok", "Ready")
    ];
    return '<section class="s2n-card c-card flat flat-d" data-c-card="movement"><h2>' + escapeHtml(from.town + (to ? " to " + to.town : "")) + '</h2><p class="s2n-desc">' + (to ? "Start and destination from Stage 2." : "Start from Stage 2. No destination was added there.") + ' The e-way bill and LR are added in Stage 6.</p>' +
      '<table class="rc rc-c rc-d" role="table" aria-label="This movement"><thead role="rowgroup"><tr role="row">' + heads.map(function (h) { return '<th role="columnheader" scope="col">' + h + '</th>'; }).join("") + '</tr></thead><tbody role="rowgroup"><tr role="row"' + (s4.moveOpen ? ' class="rc-has-x"' : "") + '><th role="rowheader" scope="row">M1</th>' +
      cells.map(function (c, i) { return '<td role="cell"' + (i === 5 ? ' class="rc-st"' : "") + ' data-l="' + heads[i + 1] + '">' + c + '</td>'; }).join("") + '</tr>' +
      (s4.moveOpen ? '<tr role="row" class="rc-xr"><td role="cell" colspan="7"><label class="type-l" for="dDate">Movement date</label><div class="sheet-pick"><input id="dDate" type="date" value="' + s4.moveDate + '"' + (s4.moveErr ? ' aria-invalid="true" aria-describedby="dDateE"' : "") + '>' + secBtn("Save date", 'data-d-date="save"') + linkBtn("Cancel", 'data-d-date="cancel"') + '</div>' + (s4.moveErr ? '<small class="s4-err" id="dDateE" role="alert">' + s4.moveErr + '</small>' : "") + '</td></tr>' : "") + '</tbody></table></section>';
  }
  function s4Hint() {
    if (s4.cur === "A" && realRoute()) return routeOpen().length ? "You can continue. The Checker sees every open item." : "Nothing here is approved yet.";
    if (s4.cur === "A") return s4.A === "point" ? "You can continue. The Checker sees every open item." : s4.A === "differ" ? "You can continue. The Checker sees both values." : "Open items carry forward. Nothing here is approved yet.";
    if (s4.cur === "B") {
      if (s4.loose.length && !bBusy()) return s4.loose.length === 1 ? "You can continue. 1 paper is not used." : "You can continue. " + s4.loose.length + " papers are not used.";
      if (!s4.checked) return Object.keys(s4.b).length > 1 ? "You can continue. Papers not checked stay open for the Checker." : "You can add these later. They are needed before the inspection.";
      return bItems().length ? "You can continue. The Checker sees every open item." : "Nothing here is approved yet.";
    }
    if (s4.cur === "D") return dMissing().length ? "You can continue and add this later." : "Ready means the details are complete. It is not a release.";
    return s4.C === "nocg" ? "You can continue. The Hold is carried to Stage 5." : "You can continue. The Checker sees every open item.";
  }

  /* Stage 2 · Leg details: pick an address from Google Maps (Places API New).
     If the key or the Places API is not available, the fields stay plain text boxes. */
  var S2_PLACE = {
    start: { input: "#s2SiteName", list: "#s2StartList", note: "#s2StartNote", state: "sitePlace", text: "siteName" },
    dest: { input: "#s2Destination", list: "#s2DestList", note: "#s2DestNote", state: "destPlace", text: "destination" },
    inc: { input: "#incPlace", list: "#incPlaceList", note: "#incPlaceNote", state: "incPlace", text: "incPlaceText", world: true } // an Incoterm place can be a port in another country
  };
  var s2p = { token: null, timer: null, seq: 0, items: [], active: -1, which: null, down: false };
  var S2_CHECK = '<svg class="s2n-check" viewBox="0 -960 960 960" aria-hidden="true"><path d="M378-246 154-470l43-43 181 181 384-384 43 43-427 427Z"/></svg>';
  function s2PlaceNotes() {
    Object.keys(S2_PLACE).forEach(function (k) {
      var c = S2_PLACE[k], el = $(c.note);
      if (!el) return;
      if (stage2State[c.state]) el.innerHTML = S2_CHECK + "Address picked from Google Maps";
      else if (s2p.down) el.textContent = "Address search is not available in this preview. Type the address instead.";
      else el.textContent = "";
    });
  }
  function s2CloseList() {
    Object.keys(S2_PLACE).forEach(function (k) {
      var c = S2_PLACE[k], list = $(c.list), inp = $(c.input);
      if (list) { list.hidden = true; list.innerHTML = ""; }
      if (inp) { inp.setAttribute("aria-expanded", "false"); inp.removeAttribute("aria-activedescendant"); }
    });
    s2p.items = []; s2p.active = -1;
  }
  function s2Highlight(i) {
    var c = S2_PLACE[s2p.which]; if (!c) return;
    var opts = $(c.list).querySelectorAll("[role=option]");
    s2p.active = i;
    opts.forEach(function (o, n) { o.setAttribute("aria-selected", n === i ? "true" : "false"); });
    if (i >= 0 && opts[i]) { $(c.input).setAttribute("aria-activedescendant", opts[i].id); opts[i].scrollIntoView({ block: "nearest" }); }
    else $(c.input).removeAttribute("aria-activedescendant");
  }
  function s2Suggest(which, text) {
    clearTimeout(s2p.timer);
    var q = (text || "").trim();
    if (q.length < 3) { s2CloseList(); return; }
    var mine = ++s2p.seq;
    s2p.timer = setTimeout(function () {
      gmScript().then(function () { return google.maps.importLibrary("places"); }).then(function (lib) {
        if (!s2p.token) s2p.token = new lib.AutocompleteSessionToken();
        return lib.AutocompleteSuggestion.fetchAutocompleteSuggestions(S2_PLACE[which].world ? { input: q, sessionToken: s2p.token } : { input: q, sessionToken: s2p.token, includedRegionCodes: ["in"] });
      }).then(function (res) {
        if (mine !== s2p.seq) return;
        s2p.down = false;
        var c = S2_PLACE[which], list = $(c.list);
        if (!list) return; // the form was closed while Google answered
        s2p.items = (res.suggestions || []).filter(function (x) { return x.placePrediction; }).slice(0, 5);
        s2p.which = which; s2p.active = -1;
        if (!s2p.items.length) { s2CloseList(); return; }
        list.innerHTML = s2p.items.map(function (x, n) {
          var pp = x.placePrediction;
          var main = pp.mainText ? pp.mainText.text : pp.text.text;
          var sec = pp.secondaryText ? pp.secondaryText.text : "";
          return '<li role="option" id="' + c.list.slice(1) + "Opt" + n + '" data-s2-opt="' + n + '" aria-selected="false"><b>' + escapeHtml(main) + "</b>" + (sec ? "<span>" + escapeHtml(sec) + "</span>" : "") + "</li>";
        }).join("") + '<li class="s2n-attr" role="presentation" aria-hidden="true">Powered by Google</li>';
        list.hidden = false;
        $(c.input).setAttribute("aria-expanded", "true");
      }).catch(function () {
        if (mine !== s2p.seq) return;
        s2p.down = true; s2CloseList(); s2PlaceNotes();
      });
    }, 250);
  }
  function s2Pick(which, n) {
    var c = S2_PLACE[which], x = s2p.items[n];
    if (!x) return;
    var pp = x.placePrediction, label = pp.text.text;
    $(c.input).value = label;
    stage2State[c.text] = label;
    stage2State[c.state] = { text: label, placeId: pp.placeId || null, lat: null, lng: null };
    s2p.seq++; s2CloseList();
    s2p.token = null;
    if (which !== "inc") updateStage2Hint();
    s2PlaceNotes();
    try {
      var place = pp.toPlace();
      place.fetchFields({ fields: ["location"] }).then(function () {
        var cur = stage2State[c.state];
        if (cur && cur.text === label && place.location) { cur.lat = place.location.lat(); cur.lng = place.location.lng(); }
      }).catch(function () {});
    } catch (e) {}
  }
  document.addEventListener("mousedown", function (event) {
    var o = event.target.closest && event.target.closest("[data-s2-opt]");
    if (o) { event.preventDefault(); s2Pick(s2p.which, Number(o.dataset.s2Opt)); }
  });
  document.addEventListener("keydown", function (event) {
    var which = event.target.id === "s2SiteName" ? "start" : (event.target.id === "s2Destination" ? "dest" : (event.target.id === "incPlace" ? "inc" : null));
    if (!which || !s2p.items.length || s2p.which !== which) return;
    if (event.key === "ArrowDown") { event.preventDefault(); s2Highlight((s2p.active + 1) % s2p.items.length); }
    else if (event.key === "ArrowUp") { event.preventDefault(); s2Highlight((s2p.active - 1 + s2p.items.length) % s2p.items.length); }
    else if (event.key === "Enter" && s2p.active >= 0) { event.preventDefault(); s2Pick(which, s2p.active); }
    else if (event.key === "Escape") { s2CloseList(); }
  });
  document.addEventListener("focusout", function (event) {
    if (event.target.id === "s2SiteName" || event.target.id === "s2Destination" || event.target.id === "incPlace") setTimeout(s2CloseList, 120);
  });

  /* Google Maps for 4A. The key comes from /api/maps-config (Vercel environment), never from the repo. */
  var gm = { script: null, promise: null, failed: false, el: null, map: null };
  var S4_SAMPLE = {
    start: { lat: 18.957, lng: 72.846, title: "P01 · Princess Dock", color: "#17693a" },
    end: { lat: 19.452, lng: 73.329, title: "Shahapur (VS-2)", color: "#a3221b" }
  };
  function s4Short(t, fallback) {
    var v = String(t || "").trim();
    return v ? v.split(",")[0].trim() : fallback;
  }
  // Start and destination come from Stage 2 (Leg details). Until they are picked, the sample route is used.
  function s4Names() {
    return { start: s4Short(stage2State.siteName, "Princess Dock") };
  }
  function s4Points() {
    var sp = stage2State.sitePlace, dp = stage2State.destPlace;
    var hasS = sp && sp.lat != null, hasD = dp && dp.lat != null;
    if (!hasS && !hasD) return { both: false, custom: false, pts: [S4_SAMPLE.start, S4_SAMPLE.end], sig: "sample" };
    var pts = [];
    if (hasS) pts.push({ lat: sp.lat, lng: sp.lng, title: "Start · " + s4Short(sp.text, "Start"), color: "#17693a" });
    if (hasD) pts.push({ lat: dp.lat, lng: dp.lng, title: "End · " + s4Short(dp.text, "Destination"), color: "#a3221b" });
    return { both: !!(hasS && hasD), custom: true, pts: pts, sig: pts.map(function (q) { return q.lat + "," + q.lng; }).join("|") };
  }
  window.gm_authFailure = function () { gm.failed = true; s4MapFallback(); };
  function gmScript() {
    if (gm.script) return gm.script;
    gm.script = fetch("/api/maps-config", { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("no key");
      return r.json();
    }).then(function (d) {
      return new Promise(function (resolve, reject) {
        window.__gmReady = resolve;
        var sc = document.createElement("script");
        sc.src = "https://maps.googleapis.com/maps/api/js?key=" + encodeURIComponent(d.key) + "&callback=__gmReady&loading=async&v=weekly";
        sc.async = true;
        sc.onerror = function () { reject(new Error("script")); };
        document.head.appendChild(sc);
      });
    });
    return gm.script;
  }
  function s4LoadMaps() {
    if (gm.promise) return gm.promise;
    gm.promise = gmScript().then(function () {
      return Promise.all([google.maps.importLibrary("maps"), google.maps.importLibrary("routes")]);
    });
    gm.promise.catch(function () { gm.failed = true; s4MapFallback(); });
    return gm.promise;
  }
  function s4MapFallback() {
    var host = $("#s4MapHost");
    if (!host || host.querySelector(".gm")) return;
    var cap = host.querySelector("span");
    if (cap) cap.textContent = "Map · sample route · Google Maps is not available in this preview";
  }
  function s4PinIcon(color) {
    return { path: google.maps.SymbolPath.CIRCLE, scale: 7, fillColor: color, fillOpacity: 1, strokeColor: "#ffffff", strokeWeight: 2 };
  }
  function s4HideFallback() {
    var h = $("#s4MapHost");
    if (!h) return;
    var sp = h.querySelector("span"); if (sp) sp.setAttribute("hidden", "");
    var sv = h.querySelector("svg"); if (sv) sv.setAttribute("hidden", "");
  }
  function s4MapNote(text) { gm.note = text || ""; var n = $("#s4MapNote"); if (n) n.textContent = gm.note; }
  function s4MapKm(metres) {
    gm.km = metres || 0;
    var n = $("#s4Gkm");
    if (n) { n.hidden = !gm.km; n.querySelector("dd").textContent = gm.km ? Math.round(gm.km / 1000) + " km" : ""; }
  }
  function s4Draw() {
    var info = s4Points();
    gm.sig = info.sig;
    (gm.overlays || []).forEach(function (o) { o.setMap(null); });
    gm.overlays = [];
    s4MapNote(""); s4MapKm(0);
    var pts = info.pts, bounds = new google.maps.LatLngBounds();
    pts.forEach(function (q) {
      bounds.extend(q);
      gm.overlays.push(new google.maps.Marker({ position: q, map: gm.map, title: q.title, icon: s4PinIcon(q.color) }));
    });
    if (pts.length === 1) { gm.map.setCenter(pts[0]); gm.map.setZoom(12); } else { gm.map.fitBounds(bounds, 32); }
    if (pts.length < 2) return Promise.resolve();
    var first = pts[0], last = pts[pts.length - 1], sig = info.sig;
    var line = function (path, dashed) {
      if (gm.sig !== sig) return;
      gm.overlays.push(new google.maps.Polyline({
        map: gm.map, path: path, strokeColor: "#1216f2", strokeOpacity: dashed ? 0 : 0.9, strokeWeight: 4,
        icons: dashed ? [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 1, scale: 3 }, offset: "0", repeat: "14px" }] : null
      }));
    };
    var viaDirections = function () {
      return new google.maps.DirectionsService().route({ origin: first, destination: last, travelMode: google.maps.TravelMode.DRIVING }).then(function (res) {
        var leg = res.routes[0].legs && res.routes[0].legs[0];
        line(res.routes[0].overview_path, false);
        if (leg && leg.distance && gm.sig === sig && info.custom) s4MapKm(leg.distance.value);
      });
    };
    var viaRoutes = function () {
      var R = google.maps.routes && google.maps.routes.Route;
      if (!R || !R.computeRoutes) return Promise.reject(new Error("no routes lib"));
      return R.computeRoutes({ origin: first, destination: last, travelMode: "DRIVING", fields: ["path", "distanceMeters"] }).then(function (res) {
        var r = res.routes && res.routes[0];
        if (!r || !r.path) throw new Error("no route");
        line(r.path, false);
        if (r.distanceMeters && gm.sig === sig && info.custom) s4MapKm(r.distanceMeters);
      });
    };
    // Try the newer Routes library, then the older Directions service. If neither is switched on for the key, draw a dashed line.
    return viaRoutes().catch(function () { return viaDirections(); }).catch(function () { line(pts, true); });
  }
  function s4BuildMap() {
    gm.el = document.createElement("div");
    gm.el.className = "gm";
    var host = $("#s4MapHost");
    host.appendChild(gm.el); // the element must be in the page before the map is created
    gm.map = new google.maps.Map(gm.el, {
      center: { lat: 19.2, lng: 73.09 }, zoom: 9, mapTypeControl: false, streetViewControl: false,
      fullscreenControl: false, gestureHandling: "cooperative", clickableIcons: false
    });
    return s4Draw();
  }
  function s4InitMap() {
    var host = $("#s4MapHost");
    if (!host || gm.failed) { s4MapFallback(); return; }
    if (gm.el) {
      host.appendChild(gm.el);
      s4HideFallback();
      google.maps.event.trigger(gm.map, "resize");
      if (gm.sig !== s4Points().sig) s4Draw();
      else { s4MapNote(gm.note); s4MapKm(gm.km); }
      return;
    }
    s4LoadMaps().then(function () {
      var h = $("#s4MapHost");
      if (!h || gm.el) return;
      return s4BuildMap().then(s4HideFallback);
    }).catch(function () { gm.failed = true; s4MapFallback(); });
  }

  function s4Foot(step) {
    var smp = Object.keys(s4.b).some(function (k) { return s4.b[k].sample; }), none = " Vahan, Sarathi and FASTag are not connected in this prototype.", all = "Values are samples. They are not read from your files.";
    if (step === "B") return bReal() ? "Numbers, dates and values are read from the PDFs you add. The Vahan, Sarathi and FASTag results are samples, because they are not connected in this prototype."
      : smp ? (s3Real("permit") ? "The puller number is read from your permit. All other values are samples." : all) + none : "We read the PDFs you add." + none;
    return (anyReal() ? "Values from the planning documents are read from your files." + (step === "C" && smp ? " Crane and trailer papers are samples." : "") : all) + none;
  }
  function renderStage4() {
    s4Defaults(); bSettle();
    var step = s4.cur, cfg = S4_STEPS[step];
    s4.seen[step] = true;
    $("#s4Title").textContent = cfg.title;
    $("#s4Sub").textContent = cfg.sub;
    $("#s4Sample").hidden = anyReal();
    $("#s4BackLabel").textContent = cfg.back;
    $("#s4Continue").textContent = s4.from5 ? "Back to loading inspection" : cfg.next;
    $("#s4Hint").textContent = s4Hint();
    var cur = step === "B" ? (s4.checked ? s4.result : null) : s4[step];
    $("#s4Body").innerHTML = '<div class="s4-tabs-row">' + s4Tabs() + '</div>' + (step === "B" ? '<div class="s4-panel">' + s4ViewB() + '</div>' : "") + (step === "A" ? s4ViewA() : step === "C" ? s4ViewC() : step === "D" ? s4ViewD() : "") +
      (step === "D" || (step === "A" && realRoute()) || (step === "C" && s3Real("oem")) ? "" : sampleChips("data-s4-sample", S4_SAMPLES[step], cur || "none")) + '<p class="s4-foot">' + s4Foot(step) + '</p>';
    var seg = $("#s4Body .s4-seg"), on = seg && seg.querySelector('[aria-selected="true"]'); // the open tab stays in view when the row scrolls
    if (on) seg.scrollLeft = on.offsetLeft - (seg.clientWidth - on.offsetWidth) / 2;
    if (step === "A" && $("#s4MapHost")) s4InitMap();
  }
  function s4Go(step) { s4.cur = step; s4.noteOpen = ""; renderStage4(); window.scrollTo({ top: 0, behavior: "auto" }); }
  function s4Focus(sel) { var n = document.querySelector(sel); if (n) n.focus(); }
  function useTyped() {
    var k = s4.typing, raw = $("#bType").value.toUpperCase().replace(/[\s-]/g, ""), veh = isVeh(k);
    s4.typed = raw;
    if (!raw) s4.typeErr = "Enter the number.";
    else if (veh ? !/^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}$/.test(raw) : !/^[A-Z]{2}[A-Z0-9]{9,14}$/.test(raw)) s4.typeErr = veh ? "Check the number. Example: " + bDef(k).ph + "." : "Check the number. It starts with two letters.";
    else { s4.typeErr = ""; s4.typed = ""; bSet(k, { num: raw, from: veh ? "Typed, no RC added" : "Typed, no licence added", typed: true }); if (k === "puller") s4.pullerGone = false; renderStage4(); return; }
    renderStage4(); s4Focus("#bType");
  }

  $("#s4Body").addEventListener("click", function (event) {
    var t = event.target.closest("button");
    if (!t) return;
    var d = t.dataset;
    if (d.s4Tab) s4Go(d.s4Tab);
    else if (d.s4Sample) {
      s4.noteOpen = "";
      if (s4.cur === "B") loadStage4B(d.s4Sample);
      else { s4[s4.cur] = d.s4Sample; s4.touched[s4.cur] = true; }
      if (s4.cur === "C") { s4.saddle = ""; s4.lift = null; s4.saddleOpen = false; if (!s4.b.load1 || !s4.b.config) loadStage4B("clean"); }
      renderStage4();
    }
    else if (d.s4Note) { s4.noteOpen = d.s4Note; renderStage4(); s4Focus("#s4n-" + d.s4Note); }
    else if (d.s4Save) {
      var txt = $("#s4n-" + d.s4Save).value.trim();
      if (txt) s4.notes[d.s4Save] = txt; else delete s4.notes[d.s4Save];
      s4.noteOpen = ""; renderStage4(); s4Focus('[data-s4-note="' + d.s4Save + '"]'); if (txt) showToast("Note saved for the Checker.");
    }
    else if (d.s4Cancel) { var nk = s4.noteOpen; s4.noteOpen = ""; renderStage4(); s4Focus('[data-s4-note="' + nk + '"]'); }
    else if (d.bPick) bPick(d.bPick);
    else if (d.bFix) bPick(d.bFix);
    else if (d.bCheck) bCheck(d.bCheck);
    else if (d.bRows) { s4.bRows = true; s4.typeMenu = "No RC or licence copy? Type the number instead"; renderStage4(); s4Focus("[data-b-typefor]"); }
    else if (d.bXcheck) bExtraCheck(d.bXcheck);
    else if (d.bLooseRm) {
      var lx = s4.loose.filter(function (x) { return String(x.id) === d.bLooseRm; })[0];
      s4.loose = s4.loose.filter(function (x) { return x !== lx; }); s4.bRows = true; renderStage4();
      showUndo(lx.file.name + " removed", function () { s4.loose.push(lx); renderStage4(); });
    }
    else if (d.bTypemenu) { s4.typeMenu = d.bTypemenu; renderStage4(); s4Focus("[data-b-typefor]"); }
    else if (d.bTypefor) { s4.typing = d.bTypefor; s4.typeMenu = ""; s4.typed = ""; s4.typeErr = ""; renderStage4(); s4Focus("#bType"); }
    else if (d.bType) useTyped();
    else if (d.bTypecancel) { s4.typing = null; s4.typeErr = ""; renderStage4(); }
    else if (d.bRun) { s4.checked = true; s4.result = "bad"; s4.typing = null; renderStage4(); window.scrollTo({ top: 0, behavior: "auto" }); showToast("Sample result. Vahan and Sarathi are not connected in this prototype."); }
    else if (d.bAgain) { s4.result = "clean"; renderStage4(); showToast("Sample result: Vahan answered."); }
    else if (d.bConsent) { s4.b[d.bConsent].consent = true; renderStage4(); showToast("Consent recorded."); }
    else if (d.bEdit) { s4.checked = false; renderStage4(); }
    else if (d.dDate === "open") { s4.moveOpen = true; s4.moveErr = ""; renderStage4(); s4Focus("#dDate"); }
    else if (d.dDate === "cancel") { s4.moveOpen = false; s4.moveErr = ""; renderStage4(); s4Focus('[data-d-date="open"]'); }
    else if (d.dDate === "save") {
      if (!$("#dDate").value) { s4.moveErr = "Choose the full date."; renderStage4(); s4Focus("#dDate"); return; }
      s4.moveDate = $("#dDate").value; s4.moveOpen = false; s4.moveErr = ""; renderStage4(); s4Focus('[data-d-date="open"]'); showToast("Movement date added.");
    }
    else if (d.cSaddle === "open") { s4.saddleOpen = true; s4.saddleErr = ""; renderStage4(); s4Focus("#cSaddle"); }
    else if (d.cSaddle === "cancel") { s4.saddleOpen = false; renderStage4(); s4Focus('[data-c-saddle="open"]'); }
    else if (d.cSaddle === "save") {
      var n = Number($("#cSaddle").value);
      if (!(n > 0) || n > 5) { s4.saddleErr = "Enter the height in metres, for example 0.45."; renderStage4(); s4Focus("#cSaddle"); return; }
      s4.saddle = String(n); s4.saddleOpen = false; renderStage4(); showToast("Saddle height added.");
    }
    else if (d.s4Stops) { s4.stopsOpen = !s4.stopsOpen; renderStage4(); s4Focus("[data-s4-stops]"); }
    else if (d.cView) {
      var p = d.cView.split("|");
      if (p[0] === "s3") s3Check(p[1], true, p[2]); else { var e = s4.b[p[1]], was = e.confirmed; e.confirmed = true; bCheck(p[1], p[2]); e.confirmed = was; }
    }
  });
  $("#s4Body").addEventListener("change", function (event) {
    var k = event.target.dataset.bAgree;
    if (k && s4.b[k]) { s4.b[k].consent = event.target.checked; renderStage4(); s4Focus('[data-b-agree="' + k + '"]'); }
  });
  $("#s4Body").addEventListener("keydown", function (event) {
    if (event.key !== "Enter") return;
    if (event.target.id === "bType") { event.preventDefault(); useTyped(); }
    if (event.target.id === "cSaddle") { event.preventDefault(); document.querySelector('[data-c-saddle="save"]').click(); }
  });
  $("#s4File").addEventListener("change", function (event) { var fs = event.target.files; if (!fs || !fs[0]) return; if (s4.pick === "all") bAddFiles(fs); else if (s4.pick) bFromFile(s4.pick, fs[0]); });
  ["dragover", "dragleave", "drop"].forEach(function (name) {
    $("#s4Body").addEventListener(name, function (event) {
      var t = event.target.closest("[data-b-drop]");
      if (!t) return;
      if (name !== "dragleave") event.preventDefault();
      t.classList.toggle("over", name === "dragover");
      if (name === "drop" && event.dataTransfer.files[0]) { if (t.dataset.bDrop === "all" || event.dataTransfer.files.length > 1) bAddFiles(event.dataTransfer.files); else bFromFile(t.dataset.bDrop, event.dataTransfer.files[0]); }
    });
  });
  $("#s4Back").addEventListener("click", function () { s4.from5 = false; if (s4.cur === "A") setStage(3); else s4Go({ B: "A", C: "B", D: "C" }[s4.cur]); });
  $("#s4Continue").addEventListener("click", function () {
    if (s4.from5) { s4.from5 = false; setStage(5); return; }
    if (s4.cur === "A") s4Go("B"); else if (s4.cur === "B") s4Go("C"); else if (s4.cur === "C") s4Go("D");
    else setStage(5);
  });
  $("#s4Draft").addEventListener("click", function () { keepNow(); });

  /* ===== Stage 5 · Inspection and release =====
     Maker answers the photo checks in five loading stages. The Checker signs off, then decides on Leg 1.
     Sign-off and release are two separate steps. Photos stay in this browser and are not read. */
  // Photos, order and rules: Varun's Loading Photo Inspection V3 (26 Dec). The numbers (V-01, 1-6, 3-1 ...) are his.
  // look: what the photo must show. rep: can repeat for another module, saddle or chain. opt: only when needed. info: comes from an earlier stage.
  var S5_STAGES = [
    { name: "Arrival and identity", next: "Continue to lifting", sub: "Take these before the cargo is loaded" },
    { name: "Lifting", next: "Continue to saddles and placement", sub: "Only if the cargo is lifted onto the trailer. A photo cannot confirm the lifting capacity or a certificate." },
    { name: "Saddles and placement", next: "Continue to lashing and stoppers", sub: "Compare the loaded trailer with the photos taken before loading. A photo cannot confirm the CG or how the load is shared." },
    { name: "Lashing and stoppers", next: "Continue to load-out check", sub: "Compare the plan with what you see. A photo cannot confirm the CG, the weight or a chain’s rated capacity." },
    { name: "Load-out check", next: "Continue to handoff", sub: "Take the final photos and measure the loaded height. We compare the height with the permit and the route survey." }
  ];
  var S5_REP = { module: "module", bed: "saddle", sad: "saddle", front: "front chain", rear: "rear chain", tag: "rating tag" };
  var S5_GROUPS = { pFront: ["Puller, trailer & driver", ""], cFront: ["Cargo identity & condition", "Before loading, where you can reach it. Compare with the invoice, packing list and OEM drawing."] };
  var S5_CHECKS = [
    { id: "pFront", s: 0, k: "cmp", n: "Puller — front / side overview", look: "Cab, body and tyres. Any damage you can see. If it is already coupled, leave it coupled.", d: "MH46H1063", src: "Asset references (4B)", ph: "V-01" },
    { id: "pRear", s: 0, k: "cmp", n: "Puller — rear / coupling view", look: "Rear frame and coupling. Any damage you can see.", d: "MH46H1063", src: "Asset references (4B)", ph: "V-02" },
    { id: "plateP", s: 0, k: "read", n: "Puller registration / identity close-up", d: "MH46H1063", src: "Asset references (4B)", ph: "V-03" },
    { id: "trE", s: 0, k: "cmp", n: "Empty trailer / module overview", look: "The whole trailer with an empty bed. Modules, axles and any damage.", d: "8 lines", src: "Trailer configuration p.1", ph: "1-6" },
    { id: "axle", s: 0, k: "cmp", rep: "module", n: "Empty trailer — module / axle close-up", look: "Axle rows, tyres and frame. Any oil leak or damage.", src: "Trailer configuration and RC", ph: "V-04" },
    { id: "plateT", s: 0, k: "read", unread: true, rep: "module", n: "Trailer / module identification close-up", d: "MH06AQ7352", src: "Asset references (4B)", ph: "V-05", d2: ["Compare it with the RC of this module", "Module RC"] },
    { id: "dl", s: 0, k: "cmp", n: "Driver licence / identity evidence", look: "The licence, clear enough to read. A photo cannot confirm that it is valid.", d: "", src: "Asset references (4B)", ph: "V-06" },
    { id: "bed", s: 0, k: "cmp", rep: "bed", n: "Before loading — empty bed / saddle baseline", look: "The bed and saddles before loading. We show this photo again in Saddles and placement.", d: "[support]", src: "Stowage plan p.5", ph: "3-1" },
    { id: "cFront", s: 0, k: "cmp", n: "Front overview", look: "The whole front. Markings and any damage.", src: "Invoice, packing list and OEM drawing", ph: "1-1" },
    { id: "cRear", s: 0, k: "cmp", n: "Rear overview", look: "The whole rear. Markings and any damage.", src: "Invoice, packing list and OEM drawing", ph: "1-2" },
    { id: "cLeft", s: 0, k: "cmp", n: "Left-side overview", look: "The whole left side. Markings and any damage.", src: "Invoice, packing list and OEM drawing", ph: "1-3" },
    { id: "cRight", s: 0, k: "cmp", n: "Right-side overview", look: "The whole right side. Compare it with the left side.", src: "Invoice, packing list and OEM drawing", ph: "1-4" },
    { id: "cPlate", s: 0, k: "cmp", n: "Cargo/equipment nameplate", look: "Serial number, model and equipment number.", src: "Invoice, packing list and OEM drawing", ph: "1-5" },
    { id: "lift1", s: 1, k: "cmp", n: "Lifting/handling overview", look: "How the cargo is lifted, and where it is.", src: "Lift plan", ph: "2-1" },
    { id: "lift2", s: 1, k: "cmp", n: "Lifting gear condition", look: "Slings, chains, hooks and shackles. Any damage you can see.", src: "Lift plan", ph: "2-2" },
    { id: "lift3", s: 1, k: "cmp", n: "Lifting-point close-up", look: "Where the gear is fixed to the cargo, and its condition.", src: "OEM drawing", ph: "2-3" },
    { id: "lift4", s: 1, k: "cmp", n: "Rating plate/tag close-up", look: "The tag, close enough to read.", src: "Lifting gear papers", ph: "2-4" },
    { id: "sad1", s: 2, k: "cmp", rep: "sad", n: "After stowing", look: "Cargo seated in place, facing the right way.", src: "Stowage plan", ph: "3-2" },
    { id: "sad2", s: 2, k: "cmp", rep: "sad", n: "Saddle/support close-up", look: "Saddle in line and touching the cargo. Any damage.", src: "Stowage plan", ph: "3-3" },
    { id: "sad3", s: 2, k: "cmp", rep: "sad", n: "Contact surface", look: "Packing, stoppers, gaps and dirt where the cargo rests.", src: "Stowage plan", ph: "3-4" },
    { id: "ba", s: 2, k: "cmp", n: "Before and after loading", look: "Compare the photos taken before loading with the loaded trailer.", src: "Photos taken before loading" },
    { id: "over", s: 3, k: "cmp", n: "Lashing overview", look: "All chains, their number and direction.", d: "", src: "Lashing plan p.2", ph: "4-1" },
    { id: "front", s: 3, k: "cmp", rep: "front", n: "Front chain point", look: "Both ends of the chain, edge protection and condition.", d: "Chain at the front", src: "Lashing plan p.2", ph: "4-2" },
    { id: "rear", s: 3, k: "cmp", rep: "rear", n: "Rear chain point", look: "Both ends of the chain, edge protection and condition.", d: "Chain at the rear", src: "Lashing plan p.2", ph: "4-3" },
    { id: "wheel", s: 3, k: "cmp", n: "Wheel in saddle", look: "Cargo seated in the saddle, with the stopper in view.", d: "Required", src: "Stowage plan p.5", ph: "4-4" },
    { id: "stop", s: 3, k: "cmp", pid: "wheel", n: "Stopper at rear saddle", look: "Use the “Wheel in saddle” photo. If you cannot see the stopper, take a closer photo.", d: "Stopper listed", src: "Lashing plan p.2" },
    { id: "tag", s: 3, k: "cmp", opt: true, rep: "tag", n: "Marking/rating close-up", look: "Only if you cannot read a chain’s rating in the other photos.", src: "Lashing plan", ph: "4-R" },
    { id: "permH", s: 4, k: "height", n: "Permitted height", d: "5.48 m at most", src: "MoRTH permit p.1" },
    { id: "clearH", s: 4, k: "height", n: "Lowest clearance on the route", d: "[m]", src: "Route survey [page]" },
    { id: "endF", s: 4, k: "cmp", n: "Final front condition", look: "Cargo in its final place. Any movement or damage.", src: "Front overview photo", ph: "5-1" },
    { id: "endR", s: 4, k: "cmp", n: "Final rear condition", look: "Rear of the cargo, with its chains and stoppers.", src: "Rear overview photo", ph: "5-2" },
    { id: "endT", s: 4, k: "cmp", n: "Final trailer condition", look: "The whole loaded trailer and its number plate.", src: "Empty trailer / module overview photo", ph: "5-3" },
    { id: "fix", s: 4, k: "cmp", opt: true, n: "Corrective-action photo", look: "Only if something was repaired, tightened or moved.", src: "The check that was corrected", ph: "5-4" }
  ];
  // Simple framing drawings. They are guides, never evidence.
  var S5_ANS = { ok: ["ok", "Matches"], no: ["bad", "Differs"], cant: ["warn", "Can’t see"], rec: ["none", "Recorded"] };
  var S5_IC = {
    close: "m249-207-42-42 231-231-231-231 42-42 231 231 231-231 42 42-231 231 231 231-42 42-231-231-231 231Z",
    off: "m629-419-44-44q26-71-27-118t-115-24l-44-44q17-11 38-16t43-5q71 0 120.5 49.5T650-500q0 22-5.5 43.5T629-419Zm129 129-40-40q49-36 85.5-80.5T857-500q-50-111-150-175.5T490-740q-42 0-86 8t-69 19l-46-47q35-16 89.5-28T485-800q143 0 261.5 81.5T920-500q-26 64-67 117t-95 93Zm58 226L648-229q-35 14-79 21.5t-89 7.5q-146 0-265-81.5T40-500q20-52 55.5-101.5T182-696L56-822l42-43 757 757-39 44ZM223-654q-37 27-71.5 71T102-500q51 111 153.5 175.5T488-260q33 0 65-4t48-12l-64-64q-11 5-27 7.5t-30 2.5q-70 0-120-49t-50-121q0-15 2.5-30t7.5-27l-97-97Z",
    cam: "M607.5-372.5Q660-425 660-500t-52.5-127.5Q555-680 480-680t-127.5 52.5Q300-575 300-500t52.5 127.5Q405-320 480-320t127.5-52.5Zm-204-51Q372-455 372-500t31.5-76.5Q435-608 480-608t76.5 31.5Q588-545 588-500t-31.5 76.5Q525-392 480-392t-76.5-31.5ZM480-500ZM140-120q-24 0-42-18t-18-42v-440q0-24 18-42t42-18h147l73-80h240l73 80h147q24 0 42 18t18 42v440q0 24-18 42t-42 18H140Zm0-60h680v-440H645l-73-80H388l-73 80H140v440Z",
    image: "M180-120q-24 0-42-18t-18-42v-600q0-24 18-42t42-18h600q24 0 42 18t18 42v600q0 24-18 42t-42 18H180Zm0-60h600v-600H180v600Zm56-97h489L578-473 446-302l-93-127-117 152Z"
  };
  Object.keys(S5_IC).forEach(function (k) { IC[k] = S5_IC[k]; });

  function s5Fresh() { return { v: 2, more: {}, noLift: false, phase: "maker", tab: 0, ans: {}, notes: {}, photos: {}, stat: {}, height: "", heightEdit: false, heightErr: "", edit: "", note: null, draft: "", accepted: {}, accept: "", sending: false, reason: "", changed: false, signed: false, decision: "", choice: "", why: "", at: {}, open: "", pick: "", sample: "start" }; }
  var s5 = s5Fresh();
  function s5Copy(c, n) { // the second module, saddle or chain is the same check with its own photo and answer
    var o = Object.create(c); o.n = c.n + " · " + S5_REP[c.rep] + " " + n;
    if (n > 1) { o.id = c.id + "~" + n; if (c.d2) { o.d = c.d2[0]; o.src = c.d2[1]; } }
    return o;
  }
  function s5Check(id) { var p = String(id).split("~"), c = S5_CHECKS.filter(function (x) { return x.id === p[0]; })[0]; return c && c.rep && (p[1] || s5.more[c.rep]) ? s5Copy(c, Number(p[1] || 1)) : c; }
  function s5Raw(i) { // every row of a stage, with the repeated ones
    var base = S5_CHECKS.filter(function (c) { return c.s === i; }), out = [], k = 0;
    while (k < base.length) {
      var rep = base[k].rep, set = [base[k++]], n;
      if (!rep) { out.push(set[0]); continue; }
      while (base[k] && base[k].rep === rep) set.push(base[k++]);
      for (n = 1; n <= 1 + (s5.more[rep] || 0); n++) set.forEach(function (c) { out.push(s5.more[rep] ? s5Copy(c, n) : c); });
    }
    return out;
  }
  function s5In(i) { return i === 1 && s5.noLift ? [] : s5Raw(i).filter(function (c) { return (!c.opt || s5.photos[c.id] || s5.ans[c.id]); }); }
  function s5All() { return [0, 1, 2, 3, 4].reduce(function (a, i) { return a.concat(s5In(i)); }, []); }
  function s5Before() { return s5Raw(0).filter(function (c) { return /^(trE|bed)/.test(c.id) && s5.photos[c.id]; }); }
  function s5Pid(c) { return c.ph ? c.id : c.pid || (c.id === "ba" ? (s5Before()[0] || { id: "bed" }).id : "height"); }
  function s5Checker() { return s5.phase === "signoff" || s5.phase === "release"; }
  function s5CanEdit() { return s5.phase === "maker" || s5.phase === "back"; }
  function s5Now() { return new Date().toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }); }
  function s5Tally(list) {
    var n = { ok: 0, rec: 0, no: 0, cant: 0, open: 0, gone: 0 };
    list.forEach(function (c) { n[s5.ans[c.id] || "open"]++; if (s5.ans[c.id] === "cant" && s5.stat[c.id]) n.gone++; });
    return n;
  }
  function s5TallyText(n, total) {
    if (!total) return "Not applicable";
    if (n.open === total) return total + " to answer";
    return [[n.ok, "match"], [n.rec, "recorded"], [n.no, n.no === 1 ? "differs" : "differ"], [n.cant - n.gone, "can’t see"], [n.gone, "no photo"], [n.open, "open"]].filter(function (p) { return p[0]; }).map(function (p) { return p[0] + " " + p[1]; }).join(" · ");
  }
  function s5Tone(i) { var l = s5In(i), n = s5Tally(l); return !l.length || n.open === l.length ? "none" : (n.no || n.cant ? "warn" : n.open ? "none" : "ok"); }
  // What the Checker still has to decide: anything the Maker could not see, or that does not match.
  function s5ToDecide() { return s5All().filter(function (c) { var a = s5.ans[c.id]; return (a === "cant" || a === "no") && !s5.accepted[c.id]; }); }
  function s5Hold() { return s4.C === "nocg"; }
  function s5Papers() {
    if (!s4.checked) return ["warn", "Not checked yet", false];
    var items = bItems(), bad = items.filter(function (i) { return i.kind === "bad"; });
    return items.length ? [bad.length ? "bad" : "warn", items.length + " open" + (bad.length ? ": " + bad[0].t.toLowerCase() : ""), !!bad.length] : ["ok", "Nothing open", false];
  }
  function s5Word(id) { return (s5.ans[id] === "cant" && s5.stat[id]) || (S5_ANS[s5.ans[id]] || ["", "Not answered"])[1]; } // Missing and Not accessible are photo statuses in Varun's file
  function s5Leg() { var e = routeEnds(); return e.start + " to " + e.end; }
  // The document side of each check comes from the uploaded files when there are any.
  function s5Sync() {
    var put = function (id, v, src) { var c = s5Check(id); if (!c.was) c.was = [c.d, c.src]; if (v == null) { c.d = c.was[0]; c.src = c.was[1]; } else { c.d = v || "Not found"; c.src = src; } };
    var from = function (id, key, label) { if (!s3Real(key)) { put(id, null); return; } var x = s3V(key, label); put(id, x.v, x.src); };
    ["puller", "trailer"].forEach(function (k, i) { var e = s4.b[k]; if (anyReal()) put(i ? "plateT" : "plateP", e && e.num ? e.num : "[not added in 4B]", "Asset references (4B)"); else put(i ? "plateT" : "plateP", null); });
    ["pFront", "pRear"].forEach(function (id) { if (anyReal()) put(id, s5Check("plateP").d, "Asset references (4B)"); else put(id, null); });
    var ax = bVal("config", "Axle lines"); if (anyReal()) { put("trE", ax.v || "Axle lines not found", ax.p ? "Trailer configuration p." + ax.p : "Trailer configuration"); } else put("trE", null);
    var lic = bOk("driver"); put("dl", lic ? lic.num || bVal("driver", "Licence number").v || "Number not read" : "Not added", "Asset references (4B)");
    from("bed", "stowage", "Support under the cargo"); from("front", "lashing", "Lashing points"); from("rear", "lashing", "Lashing points"); from("stop", "lashing", "Stoppers"); from("wheel", "stowage", "Support under the cargo"); from("permH", "permit", "Permitted height"); from("clearH", "survey", "Lowest clearance");
    var lim = s5Limit("permH") + "|" + s5Limit("clearH") + "|" + (s5CargoH() || {}).n;
    if (s5.lim !== lim) { s5.lim = lim; if (s5CanEdit() && Number(s5.height) > 0) s5Compare(); }
  }
  function s5Limit(id) { return id === "permH" ? (s3Real("permit") ? s3V("permit", "Permitted height").n : 5.48) : (s3Real("survey") ? s3V("survey", "Lowest clearance").n : null); }
  // Compares the measured height with a limit. Without a limit the Maker compares it.
  // A loaded height below the cargo's own height cannot be right, so it is not compared until the Maker changes or keeps it.
  function s5CargoH() { var x = s3V("oem", "Cargo height"), n = x.n || parseFloat(x.v); return n > 0 ? { n: n, v: x.v, src: x.src } : null; }
  function s5Low() { var c = s5CargoH(), h = Number(s5.height); return c && h > 0 && h < c.n ? c : null; }
  function s5Compare() { if (s5Low() && !s5.keepH) { delete s5.ans.permH; delete s5.ans.clearH; return; } ["permH", "clearH"].forEach(function (id) { var m = s5Limit(id), h = Number(s5.height); if (m) s5.ans[id] = (id === "permH" ? h > m : h >= m) ? "no" : "ok"; else delete s5.ans[id]; }); }

  function s5Tabs() {
    return '<div class="s5-bar"><div class="s4-seg s5-seg" role="tablist" aria-label="Loading stages">' + S5_STAGES.map(function (s, i) {
      var t = s5Tone(i), l = s5In(i), done = l.length - s5Tally(l).open, part = s5CanEdit() && done && done < l.length ? '<em>' + done + ' of ' + l.length + '</em>' : "";
      return '<button type="button" role="tab" class="s4-tab" aria-selected="' + (s5.tab === i) + '" data-s5-tab="' + i + '">' + s.name + (t === "none" ? "" : s4Icon(t, 16) + '<span class="s2-visually-hidden">' + (t === "ok" ? "Done" : "Has open items") + '</span>') + part + '</button>';
    }).join("") + '</div><span>' + s5Total() + '</span></div>';
  }
  function s5Total() {
    if (s5.phase === "signoff") { var d = s5ToDecide().length; return s5All().length + " checks · " + (d ? d + " to decide" : "nothing to decide"); }
    if (!s5CanEdit()) return s5All().length + " checks";
    var l = s5All(); return (l.length - s5Tally(l).open) + " of " + l.length + " checks answered";
  }
  function s5Photo(id, label) {
    var p = s5.photos[id], edit = s5CanEdit();
    if (!p) return edit ? '<button type="button" class="s5-ph add" data-s5-take="' + id + '" aria-label="Upload photo: ' + escapeHtml(label) + '">' + icon("cam") + (id === "height" ? '<b>Upload photo</b>' : "") + '</button>' : '<span class="s5-ph none">' + icon("cam") + '<b>No photo</b></span>';
    return '<button type="button" class="s5-ph" data-s5-view="' + id + '" aria-label="View photo: ' + escapeHtml(label) + '">' + (p === "sample" ? icon("image") + '<small>Sample photo</small>' : '<img src="' + p + '" alt="">') + '</button>';
  }
  function s5Buttons(c) {
    var cur = s5.note && s5.note.id === c.id ? "no" : s5.ans[c.id];
    return '<div class="s5-ans" role="group" aria-label="' + escapeHtml(c.n) + '">' + [["ok", "Matches"], ["no", "Differs"], ["cant", "Can’t see"]].map(function (o) {
      return '<button type="button" class="' + o[0] + '" aria-pressed="' + (cur === o[0]) + '" data-s5-ans="' + c.id + ":" + o[0] + '">' + o[1] + '</button>';
    }).join("") + '</div>';
  }
  function s5Form(o) {
    return '<div class="s5-form"><label for="' + o.id + '">' + o.label + '</label><textarea id="' + o.id + '" rows="3" data-s5-draft="' + o.key + '"' + (o.ph ? ' placeholder="' + escapeHtml(o.ph) + '"' : "") + '>' + escapeHtml(o.value || "") + '</textarea>' +
      (o.save ? '<div class="vr-btns"><button type="button" class="btn sec b44" ' + o.saveAttr + (String(o.value || "").trim() ? "" : " disabled") + ' data-s5-needs="' + o.key + '">' + o.save + '</button>' + linkBtn("Cancel", o.cancelAttr) + '</div>' : "") + '</div>';
  }
  function s5Value(c) { // what the photo should show, in plain words
    if (!c.d || c.id === "pFront" || c.id === "pRear") return "";
    if (/^Compare /.test(c.d)) return c.d;
    if (/^(Not |Number not|\[not)|not found$/i.test(c.d)) return c.d + " · " + c.src;
    return c.d === "Required" ? "Required by " + c.src : "Should show " + c.d.replace(/^Chain at/, "chain at") + ", from " + c.src;
  }
  // The one photo to do next in a stage: added but not answered, or the next empty one.
  function s5Todo(i) { return (s5Raw(i).filter(function (c) { return c.ph && !s5.ans[c.id] && !s5.stat[c.id] && (s5.photos[c.id] || !c.opt); })[0] || {}).id; }
  // One slim row per photo. The Maker answers in the large photo view, and the result shows here.
  function s5PhotoRow(c) {
    var a = s5.ans[c.id], edit = s5CanEdit(), p = s5.photos[c.id], noteOpen = s5.note && s5.note.id === c.id, name = escapeHtml(c.n), hint = "", right = "", below = "";
    var gone = !p && (a || s5.stat[c.id]), value = s5Value(c), look = edit && !p && !gone ? c.look : "";
    if (!edit) right = st(a ? S5_ANS[a][0] : "none", !a && s5.stat[c.id] ? s5.stat[c.id] : s5Word(c.id) + (s5.accepted[c.id] ? " · accepted" : ""));
    else if (noteOpen) right = "";
    else if (a) right = st(S5_ANS[a][0], s5Word(c.id));
    else if (gone) right = st("none", s5.stat[c.id]);
    else right = p ? linkBtn("Compare", 'data-s5-view="' + c.id + '"', "Compare " + c.n) : linkBtn("Upload photo", 'data-s5-take="' + c.id + '"', "Upload photo: " + c.n);
    if (edit && s5.phase === "back" && s5.asked && s5.asked.indexOf(c.id) > -1) hint = "The Checker asked about this.";
    else if (edit && gone && a) hint = "The Checker decides on this one. You can still add a photo.";
    else if (edit && p && !a && c.unread) hint = "We could not read this photo. Compare it yourself.";
    else if (edit && a === "cant") hint = "The Checker decides on this one.";
    if (noteOpen) below = s5NoteForm(c); else below = s5NoteText(c);
    if (s5.accepted[c.id]) below += '<p class="s5-note"><b>Checker’s note:</b> ' + escapeHtml(s5.accepted[c.id]) + '</p>';
    return '<div class="s5-prow' + (edit && s5Todo(c.s) === c.id ? " cur" : "") + (edit ? "" : " ro") + '" data-s5-row="' + c.id + '">' + s5Photo(c.id, c.n) +
      '<div class="s5-t"><p><button type="button" class="s5-n" data-s5-view="' + c.id + '" aria-haspopup="dialog">' + name + '</button>' + (c.opt ? '<i>Conditional</i>' : "") + '</p>' + (look ? '<span>' + escapeHtml(look) + '</span>' : "") + (hint ? '<span>' + hint + '</span>' : "") + (value ? '<em>' + escapeHtml(value) + '</em>' : "") + '</div>' +
      '<div class="s5-r">' + right + '</div>' + (edit && !noteOpen ? '<button type="button" class="dots" data-menu="s5:' + c.id + '" aria-haspopup="menu" aria-expanded="false" aria-label="More options for ' + name + '">' + icon("more") + '</button>' : "") +
      (below ? '<div class="s5-x">' + below + '</div>' : "") + '</div>';
  }
  function s5NoteForm(c) { return s5Form({ id: "s5Note", key: "draft", label: "What did you see?", value: s5.draft, ph: "For example: the front left chain is loose.", save: "Save note", saveAttr: 'data-s5-note-save="1"', cancelAttr: 'data-s5-note-cancel="1"' }); }
  function s5NoteText(c) { return s5.notes[c.id] ? '<p class="s5-note"><b>' + (s5Checker() ? "Maker’s note:" : "Your note:") + '</b> ' + escapeHtml(s5.notes[c.id]) + '</p>' : ""; }
  function s5Row(c) { // a check without its own photo: heights, before and after loading, the stopper
    if (c.ph) return s5PhotoRow(c);
    var a = s5.ans[c.id], edit = s5CanEdit(), noteOpen = s5.note && s5.note.id === c.id, detail = escapeHtml(c.look || c.d || ""), hint = "", right, below = "", n = s5Before().length;
    var src = c.id === "ba" ? (n ? (n === 1 ? "The photo is" : n === 2 ? "Both photos are" : "The photos are") + " shown above" : "") : (c.look && c.d ? c.d + " · " : "") + c.src;
    if (!edit && c.pid) { detail = escapeHtml(c.d); src = c.src + " · " + s5Check(c.pid).n + " photo"; }
    if (!edit) right = st(a ? S5_ANS[a][0] : "none", s5Word(c.id) + (s5.accepted[c.id] ? " · accepted" : ""));
    else if (c.k === "height") {
      if (!s5.height) right = st("none", "Needs the height");
      else if (s5Low() && !s5.keepH) right = st("warn", "Check the height");
      else if (s5Limit(c.id) && a) right = st(S5_ANS[a][0], a === "no" ? (c.id === "permH" ? "Higher than allowed" : "Does not fit") : "Matches");
      else { right = s5Buttons(c); if (!a) hint = c.id === "permH" ? "We did not find this in the permit. Compare it yourself." : (s3Real("survey") ? "We did not find this in the route survey. Compare it yourself." : "This clearance is not in the sample data. Compare it with the route survey."); }
    } else {
      right = a && s5.edit !== c.id && !noteOpen ? st(S5_ANS[a][0], s5Word(c.id)) + linkBtn("Change", 'data-s5-edit="' + c.id + '"', "Change answer for " + c.n) : s5Buttons(c);
      if (c.id === "ba" && !n) hint = "No photo was taken before loading. Choose Can’t see, and do not retake it now.";
      else if (a === "cant") hint = "The Checker decides on this one.";
    }
    if (s5.phase === "back" && s5.asked && s5.asked.indexOf(c.id) > -1) hint = "The Checker asked about this.";
    below = noteOpen ? s5NoteForm(c) : s5NoteText(c);
    if (s5.accepted[c.id]) below += '<p class="s5-note"><b>Checker’s note:</b> ' + escapeHtml(s5.accepted[c.id]) + '</p>';
    return '<div class="s5-row nophoto" data-s5-row="' + c.id + '"><div class="s5-t"><b>' + escapeHtml(c.n) + '</b><span>' + detail + '</span>' + (hint ? '<em>' + hint + '</em>' : "") + (src ? '<small>' + escapeHtml(src) + '</small>' : "") + '</div><div class="s5-r">' + right + '</div>' + (below ? '<div class="s5-x">' + below + '</div>' : "") + '</div>';
  }
  function s5List(shown, edit) { // photos first, then the checks without a photo
    var photos = shown.filter(function (c) { return c.ph; }), rows = shown.filter(function (c) { return !c.ph; }), reps = [], seat = -1, stop;
    photos.forEach(function (c, i) { if (/^wheel(~|$)/.test(c.id)) seat = i; }); // the stopper is checked in the "Wheel in saddle" photo, so it sits right under it
    if (seat > -1) { stop = rows.filter(function (c) { return c.id === "stop"; })[0]; rows = rows.filter(function (c) { return c !== stop; }); }
    photos.forEach(function (c) { if (edit && c.rep && reps.indexOf(c.rep) < 0 && (!c.opt || s5.photos[c.id])) reps.push(c.rep); });
    var main = photos.length ? '<div class="s5-photos">' + photos.map(function (c, i) { return s5Row(c) + (stop && i === seat ? s5Row(stop) : ""); }).join("") + '</div>' : "", list = rows.length ? '<div class="s5-list">' + rows.map(s5Row).join("") + '</div>' : "";
    var add = reps.length ? '<div class="s5-add">' + reps.map(function (k) { var more = s5.more[k] || 0; return linkBtn("Add another " + S5_REP[k], 'data-s5-more="' + k + '"') + (more ? linkBtn("Remove " + S5_REP[k] + " " + (more + 1), 'data-s5-less="' + k + '"') : ""); }).join("") + '</div>' : "";
    return shown.length && shown[0].k === "height" ? list + main + add : main + add + list;
  }
  MENU.s5 = {
    title: function (id) { return s5.photos[id] ? "Photo" : "Photo status"; },
    items: function (id) {
      if (s5.photos[id]) return [["Replace photo", "swap"], ["Remove photo", "trash", "danger"]];
      var set = s5.stat[id] || s5.ans[id], list = [["Missing", "image"], ["Not accessible", "off"]].concat(s5Check(id).opt ? [["Not applicable", "close"]] : []);
      return set ? [["Upload photo", "cam"]].concat(list.filter(function (x) { return x[0] !== s5.stat[id]; }), [["Clear status", "close"]]) : list;
    },
    pick: function (id, word) {
      var back = function () { s4Focus('[data-menu="s5:' + id + '"]'); };
      if (s5.note) { showToast("Save or cancel your open note first."); return; }
      if (word === "Upload photo") { s5View(id); s5ViewFocus(); return; }
      if (word === "Replace photo") { s5Pick(id); return; }
      if (word === "Remove photo") { s5RemovePhoto(id); back(); return; }
      if (word === "Clear status") { delete s5.ans[id]; delete s5.stat[id]; s5Touch(id); renderStage5(); back(); return; }
      if (word === "Not applicable") { delete s5.ans[id]; s5.stat[id] = word; s5Touch(id); } else { s5Answer(id, "cant"); s5.stat[id] = word; }
      renderStage5(); back();
    }
  };
  function s5StageCard() {
    var i = s5.tab, s = S5_STAGES[i], list = s5In(i), edit = s5CanEdit(), skip = s5.phase === "signoff" ? s5ToDecide() : [];
    var sub = edit ? s.sub : (s5.phase === "signoff" ? "Answers from Anita Sharma (Maker)" + (list.some(function (c) { return skip.some(function (x) { return x.id === c.id; }); }) ? ". The check to decide is shown above." : "") : "What the Maker found, after the Checker signed off.");
    var skipIds = skip.map(function (c) { return c.id; }), shown = (edit ? s5Raw(i) : s5Raw(i).filter(function (c) { return (c.opt && s5.stat[c.id]) || list.some(function (x) { return x.id === c.id; }); })).filter(function (c) { return skipIds.indexOf(c.id) < 0; });
    var head = function (title, l, text) {
      var t = s5Tally(l), added = l.filter(function (c) { return s5.photos[c.id]; }).length, fresh = edit && l.length && t.open === l.length && l.every(function (c) { return c.ph; });
      return '<section class="s5-card"><div class="s5-head"><div class="s5-top"><h2>' + title + '</h2><span class="st ' + (!l.length || t.open === l.length ? "none" : t.no || t.cant ? "warn" : t.open ? "none" : "ok") + '">' + (fresh ? added + " of " + l.length + " added" : s5TallyText(t, l.length)) + '</span></div>' + (text ? '<p>' + escapeHtml(text) + '</p>' : "") + '</div>';
    };
    if (i === 0) { // one card for each of the two photo groups. The tab already names the stage.
      var cut = s5Raw(0).map(function (c) { return c.id; }).indexOf("cFront"), order = s5Raw(0).map(function (c) { return c.id; });
      return ["pFront", "cFront"].map(function (k, g) {
        var mine = function (c) { return (order.indexOf(c.id) >= cut) === (g === 1); }, l = list.filter(mine), any = l.some(function (c) { return s5.photos[c.id]; });
        var text = !edit ? (g ? "" : sub) : g ? S5_GROUPS[k][1] : s.sub + (any ? ". Select a photo to see it larger or replace it." : ", then upload them here. All " + l.length + " are needed.");
        return head(S5_GROUPS[k][0], l, text) + s5List(shown.filter(mine), edit) + '</section>';
      }).join("");
    }
    var html = head(s.name, list, sub);
    if (i === 1 && edit) html += '<label class="s5-na"><input type="checkbox" id="s5NoLift"' + (s5.noLift ? " checked" : "") + '><span>Lifting not applicable<small>For example, the cargo drives or rolls onto the trailer.</small></span></label>';
    if (i === 1 && s5.noLift) return html + (edit ? "" : '<p class="s5-note">The Maker marked lifting as not applicable.</p>') + '</section>';
    if (i === 2) {
      var before = s5Before();
      html += '<div class="s5-before"><h3>Taken before loading</h3><p>' + (before.length ? "From Arrival and identity. You do not take these again." : "No photo was taken in Arrival and identity. Do not take it now, because the trailer is loaded.") + '</p>' + (before.length ? '<div>' + before.map(function (c) { return '<figure>' + s5Photo(c.id, c.n) + '<figcaption>' + escapeHtml(c.n) + '</figcaption></figure>'; }).join("") + '</div>' : "") + '</div>';
    }
    if (i === 4) {
      var open = edit && (!s5.height || s5.heightEdit), low = !open && s5Low();
      html += '<div class="s5-height">' + s5Photo("height", "Height being measured") + '<div><label for="s5Height">Loaded height in metres</label><div class="s5-hrow">' + (open ? '<input id="s5Height" type="number" inputmode="decimal" min="0.1" max="10" step="0.01" value="' + escapeHtml(s5.height) + '" placeholder="Enter the height"' + (s5.heightErr ? ' aria-invalid="true" aria-describedby="s5HeightE"' : "") + '>' + secBtn("Use this height", 'data-s5-height="save"') + (s5.height ? linkBtn("Cancel", 'data-s5-height="cancel"') : "") : '<b>' + escapeHtml(s5.height) + (s5.height.charAt(0) === "[" ? "" : " m") + '</b>' + (edit ? secBtn("Change height", 'data-s5-height="edit"') : "")) + '</div>' + (s5.heightErr ? '<small class="s4-err" id="s5HeightE">' + s5.heightErr + '</small>' : "") + '<small>Take a photo while the height is measured.</small></div>' +
        (low ? '<div class="s5-low" role="status">' + icon("warning") + '<div><b>' + (s5.keepH ? (edit ? "You kept this height." : "The Maker kept this height.") : "Check this height") + '</b><p>' + escapeHtml(s5.height) + ' m is lower than the cargo itself, which is ' + escapeHtml(low.v) + ' (' + escapeHtml(low.src) + '). ' + (s5.keepH ? "" : "Measure from the ground to the top of the cargo on the trailer.") + '</p>' + (edit && !s5.keepH ? linkBtn("Keep this height", 'data-s5-height="keep"') : "") + '</div></div>' : "") + '</div>';
    }
    return html + s5List(shown, edit) + '</section>';
  }
  function s5Counts() {
    var n = s5Tally(s5All());
    return '<div class="s4-kpis s4-counts">' + [[n.ok, "Match", "v"], [n.rec, "Recorded", ""], [n.no, "Differs", "c"], [n.cant - n.gone, "Can’t see", "c"], [n.gone, "No photo", "c"]].filter(function (c) { return c[0]; }).map(function (c) { return '<div class="' + c[2] + '"><b>' + c[0] + '</b><span>' + c[1] + '</span></div>'; }).join("") + '</div>';
  }
  function s5Small(title, sub, inner) { return '<section class="s5-card">' + s4Sec(title, sub) + inner + '</section>'; }

  // The A3 panel (page 12): one row for each thing, a short status beside it, and the result in a box below.
  function s5Release() {
    var hold = s5Hold(), pap = s5Papers(), ro = routeOpen(), bad = pap[2], route = s5Leg(), km = "", n;
    if (realRoute()) { var e = routeEnds(); km = s3V("survey", "Route length").v; route = rcPlace(e.start).town + " to " + rcPlace(e.end).town + (km ? " · " + km : ""); }
    var line = function (name, tone, text, more) { return '<div><dt>' + name + '</dt><dd>' + st(tone, text) + '</dd>' + (more || "") + '</div>'; };
    var what = function (items, tab, act) { // names what is open, so nobody has to look for it
      return !items.length ? "" : '<dd class="s5-open"><ul>' + items.map(function (x) { return '<li><b>' + escapeHtml(x.t) + '</b>' + (x.s ? '<span>' + escapeHtml(x.s) + '</span>' : "") + (x.key && s4.notes[x.key] ? '<span class="nt">Note: ' + escapeHtml(s4.notes[x.key]) + '</span>' : "") + '</li>'; }).join("") + '</ul>' + (s5CanEdit() ? linkBtn(act, 'data-s5-go4="' + tab + '"') : "") + '</dd>';
    };
    n = s4.checked ? bItems().length : 0;
    var need = [s5.signed ? "" : "the Checker’s sign-off", hold ? "the Engineering Hold closed" : "", bad ? "the vehicle papers fixed" : ""].filter(Boolean);
    var box = { release: ["ok", "Released.", "The move can start after the handoff is complete."], hold: ["bad", "Kept on Hold.", "The move cannot start."], reject: ["bad", "Rejected.", "The move cannot start."] }[s5.decision] ||
      [hold || bad ? "bad" : "none", "Not released.", (need.length ? "Release needs " + joinAnd(need) + ". " : s5.phase === "release" ? "It is waiting for your decision. " : "It is waiting for the Checker’s decision. ") + (s5CanEdit() ? "You can prepare the handoff, but the move cannot start yet." : "The move cannot start yet.")];
    return '<aside class="s5-card s5-rel" aria-label="Release for {leg}"><h2>Release for {leg}</h2><p>' + escapeHtml(route) + '</p><dl>' +
      line("Inspection sign-off (Checker)", s5.signed ? "ok" : "none", s5.signed ? "Signed off" : "Waiting") +
      line("Engineering Hold · cargo CG", hold ? "bad" : "ok", hold ? "Open · blocks" : "Closed") +
      line("Vehicle and crew papers (4B)", bad ? "bad" : pap[0], !s4.checked ? "Not checked yet" : n ? n + " open" + (bad ? " · blocks" : "") : "Nothing open", what(n ? bItems().map(function (x) { return { t: x.t }; }) : [], "B", "Open 4B")) +
      line("Route items (4A)", ro.length ? "warn" : "ok", ro.length ? ro.length + " open" : "Nothing open", s5.phase === "release" ? "" : what(ro, "A", ro.every(function (x) { return s4.notes[x.key]; }) ? "Open 4A" : "Add a note in 4A")) + '</dl>' +
      '<div class="s5-res ' + box[0] + '"><i></i><p><b>' + box[1] + '</b> ' + box[2] + '</p></div>' +
      (realRoute() ? "" : '<small>Leg 2 needs its own inspection and release, because the trailer changes at Shahapur.</small>') + '</aside>';
  }
  function s5RouteItems() {
    var items = routeOpen();
    if (!items.length) return s5Small("Route items", "From route intelligence (4A).", '<p class="s5-note">Nothing open.</p>');
    return s5Small("Route items still open · " + items.length, "From route intelligence (4A).", '<div class="ops">' + items.map(function (o) {
      var on = s5.open === o.key;
      return '<div class="op"><div class="op-t"><b>' + escapeHtml(o.t) + '</b><span>' + escapeHtml(o.s) + '</span></div>' + secBtn(on ? "Hide" : o.btn, 'data-s5-open="' + o.key + '" aria-expanded="' + on + '"') + (on ? '<div class="op-x">' + o.dl + (s4.notes[o.key] ? '<p class="s5-note"><b>Maker’s note:</b> ' + escapeHtml(s4.notes[o.key]) + '</p>' : "") + '</div>' : "") + '</div>';
    }).join("") + '</div>');
  }
  function s5Main() {
    var html = "", n = s5Tally(s5All());
    if (s5.phase === "release") {
      var hold = s5Hold(), acc = Object.keys(s5.accepted).length, pap = s5Papers();
      if (hold) html += '<section class="hold"><div>' + s4Icon("bad", 20) + '<div><b>Engineering Hold: cargo CG is missing</b><p>The Hold closes when the CG is read from the OEM drawing. The Maker adds it in 4C.</p></div></div>' + secBtn("Open 4C", 'data-s5-open4c="1"') + '</section>';
      html += s5Small("Three separate results", "We never join these into one “all clear”.", '<div class="s4-list">' +
        s4Li("Calculation", hold ? "Needs the cargo CG · 4C" : "Safety checks run later · 4C", hold ? "bad" : "none", hold ? "Cannot assess" : "Calculated later") +
        s4Li("Evidence", "Photos and documents" + (acc ? " · " + acc + (acc === 1 ? " check" : " checks") + " accepted with a note" : ""), "none", "Provisional") +
        s4Li("Release", "Your decision for {leg}", hold ? "bad" : "none", hold ? "Hold" : "Pending") + '</div>') + s5RouteItems();
      if (!hold) html += '<section class="s5-card"><fieldset class="s5-choice"><legend>Your decision for {leg}</legend>' + [["release", "Release {leg}"], ["hold", "Keep on Hold"], ["reject", "Reject"]].map(function (o) {
        var off = o[0] === "release" && pap[2];
        return '<label' + (off ? ' class="off"' : "") + '><input type="radio" name="s5Choice" value="' + o[0] + '"' + (s5.choice === o[0] ? " checked" : "") + (off ? " disabled" : "") + '><span>' + o[1] + (off ? '<small>Not possible yet: ' + escapeHtml(pap[1].replace(/^.*?: /, "")) + ' (4B)</small>' : "") + '</span></label>';
      }).join("") + '</fieldset>' + s5Form({ id: "s5Why", key: "why", label: "Note (optional)", value: s5.why, ph: "Say why, so the Maker and the transporter can see it." }) + '</section>';
      return html;
    }
    if (s5.phase === "back") html += '<div class="s4-band warn s5-band"><div class="s4-band-h">' + s4Icon("warn", 18) + '<b>Sent back by the Checker</b></div><p>“' + escapeHtml(s5.reason) + '” Ravi Patil · ' + s5.at.back + '</p></div>';
    if (s5.phase === "signoff") {
      if (s5.sending) html += '<section class="s5-card">' + s4Sec("Send back to the Maker", "Say what needs to change. The Maker sees this at the top of the inspection.") + s5Form({ id: "s5Reason", key: "reason", label: "Reason", value: s5.reason, save: "Send back to Maker", saveAttr: 'data-s5-back="send"', cancelAttr: 'data-s5-back="cancel"' }) + '</section>';
      var dec = s5ToDecide();
      if (dec.length) html += '<section class="s5-card s5-decide"><div class="s5-head"><div><h2>' + dec.length + (dec.length === 1 ? " check" : " checks") + ' to decide</h2><p>' + (dec.some(function (c) { return s5.ans[c.id] === "no"; }) ? "The Maker found a difference, or could not see something on site." : dec.every(function (c) { return s5.stat[c.id]; }) ? "The Maker has no photo for " + (dec.length === 1 ? "this." : "these.") : (dec.some(function (c) { return s5.stat[c.id]; }) ? "The Maker could not see or photograph " : "The Maker could not see ") + (dec.length === 1 ? "this" : "these") + " on site.") + '</p></div></div><div class="s5-rows">' + dec.map(function (c) {
        var a = s5.ans[c.id], on = s5.accept === c.id;
        return '<div class="s5-row" data-s5-row="' + c.id + '">' + s5Photo(s5Pid(c), c.n) + '<div class="s5-t"><b>' + escapeHtml(c.n) + '</b><span>' + escapeHtml(c.d) + '</span><small>' + escapeHtml(c.src) + (c.pid ? " · " + escapeHtml(s5Check(c.pid).n) + " photo" : c.ph && !s5.photos[c.id] ? " · No photo" : "") + '</small></div><div class="s5-r">' + st(S5_ANS[a][0], s5Word(c.id)) + (on || a === "no" ? "" : secBtn("Accept with a note", 'data-s5-accept="' + c.id + '"')) + '</div>' +
          (s5.notes[c.id] || on || a === "no" ? '<div class="s5-x">' + (s5.notes[c.id] ? '<p class="s5-note"><b>Maker’s note:</b> ' + escapeHtml(s5.notes[c.id]) + '</p>' : "") + (a === "no" ? '<p class="s5-note">This differs. Send it back to the Maker.</p>' : "") + (on ? s5Form({ id: "s5Acc", key: "draft", label: "Your note", value: s5.draft, ph: "Say why this is acceptable.", save: "Accept check", saveAttr: 'data-s5-acc="save"', cancelAttr: 'data-s5-acc="cancel"' }) : "") + '</div>' : "") + '</div>';
      }).join("") + '</div></section>';
    }
    if (s5.phase === "done") {
      var words = { release: ["Released", "ok", "Released"], hold: ["Kept on Hold", "bad", "Hold"], reject: ["Rejected", "bad", "Rejected"] }[s5.decision];
      html += s5Small("What the Checker decided", "", '<div class="s4-list">' + s4Li(words[0] + " · " + s5Leg(), "{Leg} only · Ravi Patil (Checker) · " + s5.at.decided, words[1], words[2]) + '</div>' + (s5.why ? '<p class="s5-note"><b>Checker’s note:</b> ' + escapeHtml(s5.why) + '</p>' : "") +
        (s5.decision === "release" && !realRoute() ? '<div class="s5-next">' + s4Sec("Next inspection: Shahapur (VS-2)", "The trailer is changed there. Leg 2 cannot start until it is inspected and released.") + '</div>' : ""));
    }
    html += s5StageCard();
    if (s5.phase === "maker" && s5.tab === 4 && !n.open) html += s5Small("All five stages are answered · " + s5All().length + " checks", "", s5Counts());
    return html;
  }
  function s5One(l) { var o = l.filter(function (c) { return !s5.ans[c.id]; }); return o.length === 1 ? o[0].id : ""; } // the only check left, so the bar can name it
  // Several checks left: how many in each tab, and a link to the first open one there
  function s5Left() {
    var short = ["Arrival", "Lifting", "Saddles", "Lashing", "Load-out"];
    return short.map(function (name, i) { var o = s5In(i).filter(function (c) { return !s5.ans[c.id]; }); return o.length ? { n: o.length, name: name, id: o[0].id } : null; }).filter(Boolean);
  }
  function s5Hint(b) {
    var c = b.one && s5Check(b.one);
    if (b.left) { $("#s5Hint").innerHTML = '<span class="s5-left"><span>' + (b.lead || "") + b.left.reduce(function (a, x) { return a + x.n; }, 0) + ' checks left:</span> ' + b.left.map(function (x) { return linkBtn(x.n + " in " + x.name, 'data-s5-go="' + x.id + '"'); }).join(" ") + '</span>'; return; }
    $("#s5Hint").innerHTML = c ? (b.lead ? b.lead + "1 check left: " : "1 check needs you: ") + linkBtn(c.n, 'data-s5-go="' + c.id + '"') : escapeHtml(legText(b.hint));
  }
  function s5Go(id) { // open the tab, bring the check into view and mark it for a moment
    var c = s5Check(id); if (!c) return;
    if (s5.tab !== c.s) s5Tab(c.s);
    var row = document.querySelector('[data-s5-row="' + id + '"]'); if (!row) return;
    var to = c.k === "height" && (!s5.height || s5Low()) && ($("#s5Height") || document.querySelector("[data-s5-height]")) || row.querySelector(".s5-ans button") || row.querySelector(".s5-n") || row.querySelector("button"); if (to) to.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" }); row.classList.add("found"); setTimeout(function () { row.classList.remove("found"); }, 2000);
  }
  // A3 page 12: "Release pending", and the Maker can continue with checks still open
  function s5Pending(b, open) { b.hint = "Release pending"; b.lead = "Release pending · "; if (open === 1) b.one = s5One(s5All()); else if (open) b.left = s5Left(); }
  function s5Bar() {
    var n = s5Tally(s5All()), i = s5.tab, busy = !!s5.note, b = { back: i ? "Back to " + S5_STAGES[i - 1].name.toLowerCase() : "Back to 4D movement register", next: "", on: true, hint: "", draft: s5CanEdit(), second: "" };
    if (s5.phase === "maker") {
      b.next = S5_STAGES[i].next;
      if (busy) { b.on = false; b.hint = "Save or cancel your note to continue."; }
      else if (i === 4) s5Pending(b, n.open);
      else { var m = s5Tally(s5In(i)); b.hint = m.open === s5In(i).length ? "You can add these in any order." : (m.open ? m.open + (m.open === 1 ? " check needs you." : " checks need you.") : (m.cant ? "You can continue. The Checker sees what you could not see." : "You can continue.")); if (m.open === 1) b.one = s5One(s5In(i)); }
    } else if (s5.phase === "back") {
      b.next = "Continue to handoff"; b.on = !busy;
      if (busy) b.hint = "Save or cancel your note to continue."; else s5Pending(b, n.open);
    }
    else if (s5.phase === "signoff") {
      var d = s5ToDecide().length;
      b.back = "Back to inspections"; b.second = s5.sending ? "" : "Send back"; b.next = "Sign off inspection"; b.on = !d && !s5.sending && !s5.accept;
      b.hint = s5.sending ? "Send it back or cancel to continue." : (s5.accept ? "Accept the check or cancel to continue." : (d ? "Decide the open " + (d === 1 ? "check" : "checks") + " to sign off, or send it back." : "Signing off does not release the move."));
    } else if (s5.phase === "release") {
      b.back = "Back to sign-off";
      if (s5Hold()) { b.next = "Release {leg}"; b.on = false; b.hint = "The Hold must close before you can release."; }
      else { var r = routeOpen().length; b.next = "Save decision"; b.on = !!s5.choice; b.hint = (s5.choice ? "" : "Choose a decision to save. ") + (r ? r + (r === 1 ? " route item is" : " route items are") + " still open." : ""); }
    } else {
      b.next = s5.decision === "release" ? "Continue to handoff" : ""; b.hint = { release: "{Leg} can start after the handoff is complete.", hold: "{Leg} cannot start while it is on Hold.", reject: "{Leg} cannot start." }[s5.decision];
    }
    return b;
  }
  var S5_SAMPLES = [["start", "Start"], ["read", "Numbers read"], ["cant", "One can’t be seen"], ["ready", "All answered"], ["open", "Open my answers as the Checker"], ["checker", "Checker view"], ["back", "Sent back"], ["hold", "Signed off, Hold open"], ["decide", "Ready to decide"], ["done", "Released"]];
  function s5User() {
    var c = !$("#stage5").hidden && s5Checker();
    document.querySelectorAll("#stage5 .stp-go").forEach(function (b) { b.disabled = c; }); // the earlier stages are the Maker\u2019s screens
    document.querySelector(".side .av").textContent = c ? "RP" : "AS";
    document.querySelector(".side .who").innerHTML = c ? "<b>Ravi Patil</b><small>Checker</small>" : "<b>Anita Sharma</b><small>Maker</small>";
  }
  function renderStage5() {
    s4Defaults(); s5Sync();
    if (s5.phase === "sent") s5.phase = "maker"; // work saved before "Send to Checker" was removed
    if (s5.decision === "release" && s5Hold()) { s5.phase = "release"; s5.decision = s5.choice = ""; showToast("The cargo CG was removed, so the release is cancelled."); }
    var rel = s5.phase === "release", done = s5.phase === "done", b = s5Bar();
    $("#s5Title").textContent = "Stage 5 · " + (rel || done ? "Release" : (s5.phase === "signoff" ? "Inspection sign-off" : "Loading inspection"));
    $("#s5Sub").textContent = legText(rel ? "Decided here, for {leg} only. The handoff shows it but never changes it." : (done ? (s5.decision === "release" ? "{Leg} is released. Add the transport papers next." : "{Leg} is not released.") : { maker: "Compare what the documents say with what you see on site.", back: "The Checker sent this back.", signoff: "Check what the Maker found. Signing off does not release the move." }[s5.phase]));
    $("#s5Sample").hidden = false; $("#s5Sample").textContent = realRoute() ? "Some sample data" : "Sample data";
    $("#s5Body").innerHTML = legText((rel ? "" : s5Tabs()) + '<div class="s5-cols"><div class="s5-main">' + s5Main() + '</div>' + s5Release() + '</div>' +
      sampleChips("data-s5-sample", S5_SAMPLES.filter(function (k) { return k[0] === "open" ? s5CanEdit() : !s3Real("oem") || (k[0] === "hold" ? s5Hold() : ((k[0] !== "decide" && k[0] !== "done") || !s5Hold())); }), s5.sample) + '<p class="s4-foot">' + (anyReal() ? "Planning values come from your files. Vehicle numbers read from photos and all sample states are samples." : "Values and results are samples.") + ' Your photos stay in this browser. We do not read them in this prototype, and Vahan is not connected.</p>');
    $("#s5BackLabel").textContent = b.back; s5Hint(b); $("#s5Draft").hidden = !b.draft;
    $("#s5Second").hidden = !b.second; $("#s5Second").textContent = b.second || "Send back";
    $("#s5Continue").hidden = !b.next; $("#s5Continue").textContent = legText(b.next); $("#s5Continue").disabled = !b.on;
    s5User();
    var seg = $("#s5Body .s5-seg"), on = seg && seg.querySelector('[aria-selected="true"]');
    if (on) seg.scrollLeft = on.offsetLeft - 16;
  }
  function s5Top() { renderStage5(); window.scrollTo({ top: 0, behavior: "auto" }); }
  function s5Tab(i) { s5.tab = i; s5.edit = ""; s5Top(); }
  function s5Touch(id) { s5.sample = null; if (s5.phase === "back") { s5.changed = true; } delete s5.accepted[id]; }
  function s5SetHeight(v) { s5.height = String(v); s5.keepH = false; s5.heightErr = ""; s5.heightEdit = false; s5Compare(); s5Touch("permH"); s5Touch("clearH"); }
  function s5SaveHeight() {
    var v = Number($("#s5Height").value);
    if (!(v > 0) || v > 10) { s5.heightErr = "Enter the height in metres, for example 5.40."; renderStage5(); s4Focus("#s5Height"); return; }
    s5SetHeight(v); renderStage5(); s4Focus('[data-s5-height="edit"]');
  }
  function s5AddPhoto(id, value) {
    if (s5.photos[id] && s5.photos[id] !== "sample") URL.revokeObjectURL(s5.photos[id]);
    if (!s5.photos[id] && s5.ans[id] === "cant") delete s5.ans[id];
    s5.photos[id] = value; delete s5.stat[id]; s5Touch(id);
    var c = s5Check(id);
    if (c && c.k === "read" && !s5.ans[id] && !c.unread) { s5.ans[id] = "ok"; s5v.auto = id; }
  }
  function s5RemovePhoto(id) {
    var was = s5.photos[id], a = s5.ans[id], note = s5.notes[id], c = s5Check(id);
    delete s5.photos[id]; if (c) { delete s5.ans[id]; delete s5.notes[id]; }
    s5Touch(id); renderStage5();
    showUndo("Photo removed.", function () { s5.photos[id] = was; if (a) s5.ans[id] = a; if (note) s5.notes[id] = note; renderStage5(); });
  }
  // The large photo view. The Maker compares and answers here, then goes to the next photo.
  var s5v = { id: "", note: false, draft: "", auto: "", err: "" };
  function s5NextPhoto(id) { // the next empty photo in this stage, then the next one without an answer
    var c = s5Check(id); if (!c || !c.ph) return null;
    var l = s5Raw(c.s).filter(function (x) { return x.ph; }), k = l.map(function (x) { return x.id; }).indexOf(id), rest = l.slice(k + 1).concat(l.slice(0, k));
    return rest.filter(function (x) { return !x.opt && !s5.photos[x.id] && !s5.ans[x.id]; })[0] || rest.filter(function (x) { return s5.photos[x.id] && !s5.ans[x.id]; })[0] || null;
  }
  var S5_DOC = { bed: ["stowage", "Support under the cargo"], wheel: ["stowage", "Support under the cargo"], front: ["lashing", "Lashing points"], rear: ["lashing", "Lashing points"] }; // checks whose document can be opened from the pop-up
  function s5Paint() {
    var id = s5v.id, c = s5Check(id), pid = c ? s5Pid(c) : id, p = s5.photos[pid], a = c && s5.ans[id], edit = s5CanEdit(), own = edit && (c ? c.ph : id === "height"), ask = c && own && p && !s5.note, next = own ? s5NextPhoto(id) : null, stat = s5.stat[id];
    var name = c ? c.n : "Height being measured", doc = S5_DOC[String(id).split("~")[0]], open = doc && s3State[doc[0]] && s3State[doc[0]].status === "read";
    $("#photoTitle").textContent = name;
    $("#photoNo").textContent = c && c.ph ? "Photo " + c.ph + (c.opt ? " · Conditional" : "") : "";
    $("#photoBox").innerHTML = p ? (p === "sample" ? '<span class="s5-ph">' + icon("image") + '<small>Sample photo</small></span>' : '<img src="' + p + '" alt="' + escapeHtml(name) + '">') :
      !own ? '<span class="s5-ph none"><b>No photo</b></span>' :
      '<div class="pd-drop" data-s5-drop><span class="pd-ic">' + icon("image") + '</span><div><b class="dt">Drag and drop the photo here</b><b class="tap">Add the photo</b><small>JPG or PNG</small></div><button type="button" class="btn ' + (stat ? "quiet" : "pri") + ' b44" id="photoAdd"><span class="dt">Browse files</span><span class="tap">Choose a photo</span></button></div>' + (s5v.err ? '<p class="pd-err" role="alert">' + escapeHtml(s5v.err) + '</p>' : "");
    $("#photoOv").hidden = !(edit && p);
    var fact = function (k, v) { return '<div><dt>' + k + '</dt><dd>' + escapeHtml(v) + '</dd></div>'; }, from = !c || c.k === "cond" ? "" : c.src;
    $("#photoFacts").innerHTML = !c ? "" : (c.d ? '<div class="pd-doc"><small>Document says</small><b>' + escapeHtml(c.d) + '</b><small>' + escapeHtml(from) + (open ? " · " + linkBtn("Open", 'data-s5-doc="' + escapeHtml(doc.join("|")) + '"', "Open the source of " + c.n) : "") + '</small></div>' : "") +
      '<dl>' + (c.look ? fact(c.opt && !p ? "When to add it" : "Look at", c.look) : "") + (!c.d && from ? fact("Compare with", from) : "") + (c.k === "height" && s5.height ? fact("Loaded height", s5.height) : "") + (a && !ask && !(own && !p) ? fact("Answer", s5Word(id)) : "") + (s5.notes[id] && !s5v.note ? fact("Note", s5.notes[id]) : "") + '</dl>';
    var cur = s5v.note ? "no" : a, mark = { ok: "check", no: "close", cant: "warning" }, hint = { no: "You add a note", cant: "The Checker decides" };
    $("#photoAnswer").innerHTML = ask ? '<h3 id="photoAsk">Does the photo match?</h3><div class="pd-ans" role="group" aria-labelledby="photoAsk">' + ["ok", "no", "cant"].map(function (k) { return '<button type="button" class="' + k + '" aria-pressed="' + (cur === k) + '" data-s5v="' + k + '">' + icon(mark[k]) + '<b>' + S5_ANS[k][1] + '</b>' + (hint[k] ? '<small>' + hint[k] + '</small>' : "") + '</button>'; }).join("") + '</div>' +
      (s5v.auto === id && a === "ok" ? '<p class="s5-note">Sample result. We do not read photos in this prototype.</p>' : "") +
      (s5v.note ? '<div class="s5-form"><label for="photoNote">What did you see?</label><textarea id="photoNote" rows="3" placeholder="For example: the front left chain is loose.">' + escapeHtml(s5v.draft) + '</textarea><div class="vr-btns"><button type="button" class="btn sec b44" data-s5v="save"' + (s5v.draft.trim() ? "" : " disabled") + '>Save note</button>' + linkBtn("Cancel", 'data-s5v="cancel"') + '</div></div>' : "") :
      c && own && !p ? '<h3 id="photoWhy">No photo?</h3><p class="pd-why">' + (stat === "Not applicable" ? "You marked this photo as not applicable." : stat ? "The Checker decides on this one. You can still add the photo." : "Choose a reason. You can add the photo later.") + '</p><div class="pd-chips" role="group" aria-labelledby="photoWhy">' + ["Missing", "Not accessible"].concat(c.opt ? ["Not applicable"] : []).map(function (w) { return '<button type="button" aria-pressed="' + (stat === w) + '" data-s5v-stat="' + w + '">' + (stat === w ? icon("check") : "") + w + '</button>'; }).join("") + '</div>' : "";
    var n = $("#photoNext"), set = p ? a || s5.note || !c : stat; n.hidden = !own; n.disabled = s5v.note; n.textContent = next ? "Next: " + next.n : (set ? "Done" : "Close"); n.dataset.next = next ? next.id : "";
    n.className = "btn b44 " + (set ? "pri" : "quiet"); // one filled button at a time
  }
  function s5View(id) {
    s5v = { id: id, note: false, draft: "", auto: s5v.auto, err: "" };
    s5Paint(); var c = s5Check(id), box = $("#photoDialog"); box.dataset.id = c ? s5Pid(c) : id; if (!box.open) box.showModal(); box.scrollTop = 0;
  }
  function s5ViewFocus() { var n = document.querySelector("#photoAnswer [data-s5v][aria-pressed=true]") ? $("#photoNext") : document.querySelector("#photoAnswer [data-s5v]") || $("#photoAdd") || $("#photoNext"); if (n && !n.hidden) n.focus(); }
  function s5Pick(id) { if (s5.note && s5.note.id !== id) { showToast("Save or cancel your open note first."); return; } s5.pick = id; $("#s5File").value = ""; $("#s5File").click(); }
  function s5Answer(id, a) {
    var c = s5Check(id);
    if (s5.note && s5.note.id !== id) { showToast("Save or cancel your open note first."); return; }
    if (a === "no") { s5.note = { id: id }; s5.draft = s5.notes[id] || ""; renderStage5(); s4Focus("#s5Note"); return; }
    if (id === "ba" && a === "ok" && !s5Before().length) { showToast("There is no photo from before loading to compare with. Choose Can’t see."); return; }
    s5.note = null; s5.ans[id] = a; delete s5.stat[id]; s5.edit = ""; delete s5.notes[id]; s5Touch(id); renderStage5();
    s4Focus('[data-s5-ans="' + id + ":" + a + '"]');
    s4Focus('[data-s5-edit="' + id + '"]');
  }
  function s5Load(kind) {
    var keep = kind === "open" ? s5 : null, all;
    if (keep) { s5.phase = "signoff"; s5.sample = "checker"; var f = s5ToDecide()[0]; s5.tab = f ? f.s : 0; s5Top(); return; }
    s5 = s5Fresh(); s5.sample = kind;
    if (kind === "start") { s5Top(); return; }
    if (!s4.checked) loadStage4B("clean");
    s5.at = { sent: "[date and time]", back: "[date and time]", decided: "[date and time]" };
    var fill = function (c) { if (c.opt || c.k === "height") return; if (c.ph) s5.photos[c.id] = "sample"; s5.ans[c.id] = "ok"; };
    s5Raw(0).forEach(fill);
    if (kind === "read") { delete s5.ans.plateT; s5Top(); return; }
    [1, 2, 3].forEach(function (i) { s5Raw(i).forEach(fill); });
    s5.ans.stop = "cant"; s5.tab = 3;
    if (kind === "cant") { s5Top(); return; }
    s5Raw(4).forEach(fill); s5.height = "[height]"; s5.photos.height = "sample"; s5.ans.permH = s5.ans.clearH = "ok";
    if (kind === "ready") { s5.tab = 4; s5Top(); return; }
    if (kind === "checker") s5.phase = "signoff";
    if (kind === "back") { s5.phase = "back"; s5.reason = "Add a photo of the stopper at the rear saddle."; s5.asked = ["stop"]; }
    if (kind === "hold" || kind === "decide" || kind === "done") {
      s5.signed = true; s5.accepted.stop = "The transporter sends a photo before the move."; s5.phase = kind === "done" ? "done" : "release";
      s4.C = kind === "hold" ? "nocg" : "cg"; s4.touched.C = true;
      if (kind === "done") { s5.decision = "release"; s5.why = "Transporter confirmed the wire lifting for the overhead line."; }
    }
    s5Top();
  }

  $("#s5Body").addEventListener("click", function (event) {
    var t = event.target.closest("button"), row = event.target.closest(".s5-prow");
    if (!t) { if (row && !event.target.closest(".s5-x")) s5View(row.dataset.s5Row); return; }
    var d = t.dataset, x;
    if (d.s5Tab != null) { if (s5.note) { showToast("Save or cancel your open note first."); return; } s5Tab(Number(d.s5Tab)); s4Focus('[data-s5-tab="' + d.s5Tab + '"]'); }
    else if (d.s5Sample) s5Load(d.s5Sample);
    else if (d.s5Take) { if (s5.note) { showToast("Save or cancel your open note first."); return; } s5View(d.s5Take); s5ViewFocus(); } // every photo is added in the large view
    else if (d.s5View) s5View(d.s5View);
    else if (d.s5More) { s5.more[d.s5More] = (s5.more[d.s5More] || 0) + 1; s5.sample = null; renderStage5(); s4Focus('[data-s5-less="' + d.s5More + '"]'); }
    else if (d.s5Less) {
      if (s5.note) { showToast("Save or cancel your open note first."); return; }
      var rep = d.s5Less, end = "~" + (s5.more[rep] + 1), was = {};
      S5_CHECKS.filter(function (c) { return c.rep === rep; }).forEach(function (c) { ["photos", "ans", "notes", "accepted", "stat"].forEach(function (k) { if (s5[k][c.id + end] != null) { was[k + "|" + c.id + end] = s5[k][c.id + end]; delete s5[k][c.id + end]; } }); });
      s5.more[rep]--; renderStage5(); showUndo("Removed " + S5_REP[rep] + " " + end.slice(1), function () { s5.more[rep]++; Object.keys(was).forEach(function (k) { var p = k.split("|"); s5[p[0]][p[1]] = was[k]; }); renderStage5(); });
    }
    else if (d.s5Ans) { x = d.s5Ans.split(":"); s5Answer(x[0], x[1]); }
    else if (d.s5Edit) { if (s5.note) { showToast("Save or cancel your open note first."); return; } s5.edit = d.s5Edit; renderStage5(); s4Focus('[data-s5-row="' + d.s5Edit + '"] .s5-ans button'); }
    else if (d.s5NoteSave) { x = s5.note.id; s5.notes[x] = s5.draft.trim(); s5.ans[x] = s5Check(x).k === "cond" ? "rec" : "no"; s5.note = null; s5.edit = ""; s5Touch(x); renderStage5(); showToast("Note saved."); s4Focus('[data-s5-row="' + x + '"] .s5-n'); s4Focus('[data-s5-row="' + x + '"] .s5-r button'); }
    else if (d.s5NoteCancel) { x = s5.note.id; s5.note = null; s5.edit = ""; renderStage5(); s4Focus('[data-s5-row="' + x + '"] .s5-n'); s4Focus('[data-s5-row="' + x + '"] .s5-r button'); }
    else if (d.s5Height === "save") s5SaveHeight();
    else if (d.s5Height === "keep") { s5.keepH = true; s5Compare(); s5Touch("permH"); s5Touch("clearH"); renderStage5(); s4Focus('[data-s5-height="edit"]'); }
    else if (d.s5Height) { s5.heightEdit = d.s5Height === "edit"; s5.heightErr = ""; renderStage5(); s4Focus(s5.heightEdit ? "#s5Height" : '[data-s5-height="edit"]'); }
    else if (d.s5Accept) { s5.accept = d.s5Accept; s5.draft = ""; renderStage5(); s4Focus("#s5Acc"); }
    else if (d.s5Acc) { x = s5.accept; if (d.s5Acc === "save") { s5.accepted[x] = s5.draft.trim(); s5.sample = null; showToast("Check accepted with your note."); } s5.accept = ""; renderStage5(); s4Focus(d.s5Acc === "save" ? "#s5Continue" : '[data-s5-accept="' + x + '"]'); }
    else if (d.s5Back === "cancel") { s5.sending = false; renderStage5(); s4Focus("#s5Second"); }
    else if (d.s5Back === "send") {
      s5.asked = s5ToDecide().map(function (c) { return c.id; }); s5.reason = s5.reason.trim(); s5.sending = false; s5.accept = ""; s5.phase = "back"; s5.changed = false; s5.signed = false; s5.at.back = s5Now(); s5.sample = "back";
      if (s5.asked.length) s5.tab = s5Check(s5.asked[0]).s;
      s5Top(); showToast("Sent back. You now see what the Maker sees (prototype only).");
    }
    else if (d.s5Open) { s5.open = s5.open === d.s5Open ? "" : d.s5Open; renderStage5(); s4Focus('[data-s5-open="' + d.s5Open + '"]'); }
    else if (d.s5Go4) { if (s5.note) { showToast("Save or cancel your open note first."); return; } s4.from5 = true; s4.cur = d.s5Go4; setStage(4); window.scrollTo(0, 0); }
    else if (d.s5Open4c) { s4.cur = "C"; setStage(4); showToast("4C is the Maker’s screen. Continue through 4D to come back to the release."); }
  });
  $("#s5Body").addEventListener("input", function (event) {
    var k = event.target.dataset.s5Draft; if (!k) return;
    s5[k] = event.target.value;
    var b = document.querySelector('[data-s5-needs="' + k + '"]'); if (b) b.disabled = !event.target.value.trim();
  });
  $("#s5Body").addEventListener("change", function (event) {
    if (event.target.id === "s5NoLift") { s5.noLift = event.target.checked; s5.note = null; s5.sample = null; if (s5.phase === "back") s5.changed = true; renderStage5(); s4Focus("#s5NoLift"); return; }
    if (event.target.name !== "s5Choice") return;
    s5.choice = event.target.value; s5.sample = null; var b = s5Bar();
    $("#s5Continue").disabled = !b.on; s5Hint(b);
  });
  $("#s5Body").addEventListener("keydown", function (event) { if (event.key === "Enter" && event.target.id === "s5Height") { event.preventDefault(); s5SaveHeight(); } });
  function s5Take(f) { // a chosen or dropped photo
    if (!f || !s5.pick) return;
    var bad = !/^image\//.test(f.type) || /hei[cf]/i.test(f.type) ? "This file is not a JPG or PNG. Choose another photo." : "";
    if (bad) { if ($("#photoDialog").open && !s5.photos[s5.pick]) { s5v.err = bad; s5Paint(); s5ViewFocus(); } else showToast(bad); return; }
    s5AddPhoto(s5.pick, fileUrl(f)); renderStage5();
    s5View(s5.pick); s5ViewFocus();
  }
  $("#s5File").addEventListener("change", function (event) { s5Take(event.target.files && event.target.files[0]); });
  $("#photoBox").addEventListener("click", function (event) { if (event.target.closest("[data-s5-drop]")) s5Pick(s5v.id); });
  ["dragover", "dragleave", "drop"].forEach(function (name) { // drop anywhere in the pop-up while the photo is missing
    $("#photoDialog").addEventListener(name, function (event) {
      event.preventDefault(); var box = document.querySelector("[data-s5-drop]"); if (!box) return;
      box.classList.toggle("over", name === "dragover");
      if (name === "drop") { s5.pick = s5v.id; s5Take(event.dataTransfer.files[0]); }
    });
  });
  $("#s5Hint").addEventListener("click", function (event) { var t = event.target.closest("[data-s5-go]"); if (t) s5Go(t.dataset.s5Go); });
  $("#photoAnswer").addEventListener("click", function (event) {
    var w = event.target.closest("[data-s5v-stat]"), t = event.target.closest("[data-s5v]"), id = s5v.id;
    if (w) { w = w.dataset.s5vStat; MENU.s5.pick(id, s5.stat[id] === w ? "Clear status" : w); s5Paint(); s4Focus('[data-s5v-stat="' + w + '"]'); return; }
    if (!t) return;
    var k = t.dataset.s5v;
    if (k === "no") { s5v.note = true; s5v.draft = s5.notes[id] || ""; s5Paint(); $("#photoNote").focus(); document.querySelector("#photoAnswer .vr-btns").scrollIntoView({ block: "nearest" }); return; }
    if (k === "cancel") { s5v.note = false; s5v.draft = ""; s5Paint(); s5ViewFocus(); return; }
    if (k === "save") { s5.notes[id] = s5v.draft.trim(); s5.ans[id] = "no"; delete s5.stat[id]; s5.edit = ""; s5v.note = false; s5v.draft = ""; s5Touch(id); renderStage5(); }
    else { s5v.note = false; s5v.draft = ""; s5v.auto = ""; s5Answer(id, k); }
    s5Paint(); s5ViewFocus();
  });
  $("#photoFacts").addEventListener("click", function (event) { var t = event.target.closest("[data-s5-doc]"); if (t) { t = t.dataset.s5Doc.split("|"); s3Check(t[0], true, t[1]); } });
  $("#photoAnswer").addEventListener("input", function (event) { if (event.target.id !== "photoNote") return; s5v.draft = event.target.value; document.querySelector('[data-s5v="save"]').disabled = !s5v.draft.trim(); });
  $("#photoNext").addEventListener("click", function () { var id = this.dataset.next; if (id) { s5View(id); s5ViewFocus(); } else $("#photoDialog").close(); });
  $("#photoDialog").addEventListener("close", function () { // a note that is typed but not saved stays open in the list
    var id = s5v.id; if (s5v.note && s5v.draft.trim()) { s5.note = { id: id }; s5.draft = s5v.draft; renderStage5(); s4Focus("#s5Note"); } else s4Focus('[data-s5-view="' + id + '"]') || s4Focus('[data-s5-take="' + id + '"]');
    s5v.note = false; s5v.draft = "";
  });
  $("#photoClose").addEventListener("click", function () { $("#photoDialog").close(); });
  $("#photoDialog").addEventListener("click", function (event) { if (event.target === $("#photoDialog")) $("#photoDialog").close(); });
  $("#photoReplace").addEventListener("click", function () { s5Pick($("#photoDialog").dataset.id); });
  $("#photoRemove").addEventListener("click", function () { $("#photoDialog").close(); s5RemovePhoto($("#photoDialog").dataset.id); });
  $("#s5Back").addEventListener("click", function () {
    if (s5.note) { showToast("Save or cancel your open note first."); return; }
    if (s5.phase === "signoff") showToast("The inspections list is not part of this prototype.");
    else if (s5.phase === "release") { s5.phase = "signoff"; s5.signed = false; s5Top(); }
    else if (s5.tab) s5Tab(s5.tab - 1);
    else { s4.cur = "D"; setStage(4); }
  });
  $("#s5Draft").addEventListener("click", function () { keepNow(); });
  $("#s5Second").addEventListener("click", function () { s5.sending = true; s5.accept = ""; s5.reason = ""; s5Top(); s4Focus("#s5Reason"); });
  $("#s5Continue").addEventListener("click", function () {
    var p = s5.phase;
    if (p === "maker" && s5.tab < 4) s5Tab(s5.tab + 1);
    else if (p === "signoff") { s5.phase = "release"; s5.signed = true; s5.sample = null; s5Top(); showToast(legText("Inspection signed off. {Leg} is not released yet.")); }
    else if (p === "release") { s5.decision = s5.choice; s5.why = s5.why.trim(); s5.at.decided = s5Now(); s5.phase = "done"; s5.sample = s5.decision === "release" ? "done" : null; s5Top(); showToast("Decision saved. You now see what the Maker sees (prototype only)."); }
    else setStage(6);
  });

  /* ===== Stage 6 · Handoff (A3 page 13, and Handoff_References in the internal API map) =====
     The Maker adds the transport papers, we compare them, and the handoff goes to the Checker.
     Release is shown here, never decided here. A cross-check shows only when both papers are added. */
  var S6_DOCS = [
    { key: "ewb", name: "E-way bill", short: "e-way bill", why: "Shows the vehicle, the LR number, the HSN code and how long it is valid.", src: "E-way bill p.", need: true },
    { key: "lr", name: "LR", short: "LR", why: "Lorry receipt from the transporter. Shows the LR number and the vehicle.", src: "LR p.", need: true },
    { key: "ch", name: "Delivery challan (optional)", short: "delivery challan", why: "Only if one was issued.", src: "Challan p." }
  ];
  var S6_SAMPLES = [["start", "Start"], ["read", "Papers read"], ["differ", "A vehicle differs"]];
  var s6 = { docs: {}, loose: [], looseId: 0, sorting: 0, run: 0, pick: "", sent: "" };
  function h6Def(k) { return S6_DOCS.filter(function (d) { return d.key === k; })[0]; }
  function h6Ok(k) { var e = s6.docs[k]; return e && e.status === "read" ? e : null; }
  function h6Val(k, label) { var e = h6Ok(k); return (e && e.vals.filter(function (v) { return v.l === label; })[0]) || { v: "", p: null }; }
  function h6Plate(t) { var m = String(t || "").match(B_PLATE); return m ? m[0].toUpperCase().replace(/[\s-]/g, "") : ""; }
  function h6Extract(key, doc) {
    var list = [], add = function (l, re, test, fix) { var h = pdFind(doc, re, function (v) { return !/^\[|^(nil|n\/?a|-+)$/i.test(v.trim()) && (!test || test(v)); }); list.push({ l: l, v: h ? (fix ? fix(h.v) : h.v) : "", p: h ? h.p : null }); };
    var veh = function () { add("Vehicle number", /^(vehicle|truck|lorry)( (reg(istration)?|no|number))*\.?$/i, h6Plate, h6Plate); }, digit = function (v) { return /\d/.test(v); };
    if (key === "ewb") {
      add("E-way bill number", /^e-?\s?way bill (no|number)\.?$/i, digit); add("E-way bill date", /^(e-?\s?way bill|generated) (date|on)$/i, digit);
      add("Valid until", /^valid(ity)?( (until|till|up ?to|to))?$/i, bDay); veh();
      add("LR number", /^(lr|transport(er)? doc(ument)?|trans\.? doc)\.? (no|number)\.?$/i, digit); add("HSN code", /^hsn( code)?$/i, digit);
    } else if (key === "lr") { add("LR number", /^(lr|lorry receipt|consignment note|gr) (no|number)\.?$/i, digit); veh(); }
    else { add("Challan number", /^(delivery )?challan (no|number)\.?$/i, digit); veh(); }
    return list;
  }
  function h6Kind(file, doc) {
    var head = doc && doc[0] ? doc[0].rows.slice(0, 3).map(function (r) { return r.map(function (c) { return c.s; }).join(" "); }).join(" \n ") : "", name = file.name.replace(/\.[a-z0-9]+$/i, "").replace(/[-_.]+/g, " ");
    var list = [["ewb", /\be ?-?\s?way ?bill\b|\bewb\b/i], ["ch", /\bchallan\b/i], ["lr", /\blorry receipt\b|\bconsignment note\b|\bgoods receipt\b|\blr\b/i]], hit = "";
    [head, name].some(function (t) { var h = list.filter(function (x) { return x[1].test(t); })[0]; hit = h ? h[0] : ""; return hit; });
    return hit;
  }
  function h6Clear() { // your files and the samples are never mixed
    if (Object.keys(s6.docs).some(function (k) { return s6.docs[k].sample; })) { s6.docs = {}; showToast("The sample papers are cleared, so only your files show."); }
  }
  // key "all": we place each file. A file added on a row must be that paper.
  function h6Add(files, key) {
    var list = Array.prototype.slice.call(files || []), run = s6.run;
    if (!list.length || s6.sent) return;
    h6Clear();
    if (key && key !== "all" && list.length === 1) s6.docs[key] = { status: "reading", name: list[0].name, vals: [] };
    s6.sorting += list.length; renderStage6();
    Promise.all(list.map(function (f) {
      return (/\.pdf$/i.test(f.name) ? f.arrayBuffer().then(pdRead).then(function (d) { return { doc: d }; }, function (e) { return { err: /scan or a picture|reader did not load/.test(e && e.message) ? e.message : "We could not read this file. Add a clearer PDF copy." }; })
        : Promise.resolve({ err: "This prototype reads PDFs, not photos. Add a PDF." })).then(function (r) { r.file = f; r.kind = h6Kind(f, r.doc); return r; });
    })).then(function (all) {
      if (run !== s6.run) return;
      s6.sorting -= list.length;
      all.forEach(function (r) {
        var row = key && key !== "all" && list.length === 1 ? key : "", k = row || r.kind, why = "";
        if (row && r.kind && r.kind !== row) r.err = "This is the " + h6Def(r.kind).short + ", not the " + h6Def(row).short + ". Replace it.";
        if (!k) why = r.err || "This does not look like an e-way bill, LR or delivery challan.";
        else if (!row && s6.docs[k] && s6.docs[k].status !== "fail") why = "There is already a file for the " + h6Def(k).short + ".";
        if (why) { s6.loose.push({ id: ++s6.looseId, file: r.file, why: why, tip: k ? "To change it, use Replace on its row" : "If it is needed, upload it on its row" }); return; }
        var e = { status: "read", name: r.file.name, url: fileUrl(r.file), image: !/\.pdf$/i.test(r.file.name), vals: [] };
        if (!r.err) { e.vals = h6Extract(k, r.doc); if (!e.vals.some(function (v) { return v.v; })) r.err = "We could not find the values we need. Check that this is the right file."; }
        if (r.err) { e.status = "fail"; e.why = r.err; }
        s6.docs[k] = e;
      });
      renderStage6();
    });
  }
  function h6Pick(key) { s6.pick = key; var inp = $("#s6File"); inp.multiple = key === "all"; inp.value = ""; inp.click(); }
  function h6Remove(key) {
    var was = s6.docs[key]; delete s6.docs[key]; renderStage6();
    showUndo(h6Def(key).name.replace(" (optional)", "") + " removed", function () { if (!s6.docs[key]) s6.docs[key] = was; renderStage6(); });
  }
  MENU.h6 = { replace: h6Pick, remove: h6Remove };
  function h6Check(key, readOnly, on) {
    var d = h6Def(key), e = h6Ok(key), hit = e.vals.filter(function (v) { return v.l === on && v.p; })[0];
    openCheck({ title: (readOnly ? "" : "Check the ") + (readOnly ? d.name.replace(" (optional)", "") : d.short), paper: d.short.toUpperCase(), file: { name: e.name, url: e.url || "", image: e.image }, values: e.vals, on: hit ? hit.l : null, page: hit ? hit.p : null, readOnly: readOnly, fromFile: !e.sample,
      confirm: function () { e.confirmed = true; renderStage6(); showToast("Values in the " + d.short + " confirmed."); }, replace: s6.sent ? null : function () { h6Pick(key); } });
  }
  function h6Row(d) {
    var e = s6.docs[d.key], o = { id: "h6-" + d.key, name: d.name, drop: 'data-h6-drop="' + d.key + '"' };
    if (!e) { o.values = d.why; o.muted = true; o.source = "No file added"; o.status = ["none", "Not added"]; if (!s6.sent) o.action = secBtn("Upload", 'data-h6-pick="' + d.key + '" aria-label="Upload the ' + d.short + '"', "upfile"); return docRow(o); }
    if (e.status === "reading") { o.values = d.why; o.muted = true; o.source = "Reading " + e.name; o.status = ["info", "Reading"]; return docRow(o); }
    if (!s6.sent) o.menu = "h6:" + d.key;
    if (e.status === "fail") { o.values = e.why; o.muted = true; o.source = e.name; o.status = ["bad", "Could not read"]; o.action = linkBtn("Replace", 'data-h6-pick="' + d.key + '"', "Replace the " + d.short); return docRow(o); }
    var got = e.vals.filter(function (v) { return v.v; }), miss = e.vals.length - got.length, veh = h6Val(d.key, "Vehicle number").v;
    o.values = [e.vals[0].v, veh ? "vehicle " + veh : ""].filter(Boolean).join(" · ") || got[0].l + " " + got[0].v;
    o.source = e.name + (e.sample ? " · sample" : " · " + got.length + " of " + e.vals.length + " values found");
    o.status = confStatus(miss ? miss + " not found" : "", e.confirmed);
    o.action = e.confirmed || s6.sent ? linkBtn("View", 'data-h6-view="' + d.key + '"', "View the " + d.short) : secBtn("Confirm values", 'data-h6-check="' + d.key + '" aria-label="Confirm values in the ' + d.short + '"');
    return docRow(o);
  }
  function h6PermitRow() {
    var e = s3State.permit, no = s3V("permit", "Permit number"), veh = h6Plate(s3V("permit", "Vehicle on the permit").v), ok = e && e.status === "read";
    return docRow({ id: "h6-permit", name: "MoRTH permit", values: ok ? [no.v || "Permit number not found", veh ? "vehicle " + veh : ""].filter(Boolean).join(" · ") : "Add the permit in Stage 3.", muted: !ok, source: ok ? "From Stage 3 · checked against the route survey in 4A" : "No file added", status: ok ? ["ok", "Already read"] : ["warn", "Not added"], action: ok ? linkBtn("View", 'data-h6-src="s3|permit|Permit number"', "View the MoRTH permit") : "" });
  }
  /* Cross-checks: { n: name, a and b: [paper, value, page text, view], st, open: short name for the open list } */
  function h6Checks() {
    var out = [], has = { ewb: h6Ok("ewb"), lr: h6Ok("lr"), ch: h6Ok("ch"), permit: s3State.permit && s3State.permit.status === "read" };
    var side = function (k, label, text) { var v = k === "permit" ? s3V("permit", label) : h6Val(k, label), d = k === "permit" ? null : h6Def(k); return { paper: d ? d.name.replace(" (optional)", "") : "MoRTH permit", v: text ? text(v.v) : v.v, src: v.p ? (d ? d.src : "MoRTH permit p.") + v.p : "", view: (k === "permit" ? "s3|permit|" : "h6|" + k + "|") + label }; };
    var same = function (a, b, eq) { return !a.v || !b.v ? ["warn", "Not found"] : eq(a.v, b.v) ? ["ok", "Matches"] : ["warn", "Differs"]; }, flat = function (t) { return String(t).toUpperCase().replace(/[^A-Z0-9]/g, ""); }, eqv = function (x, y) { return flat(x) === flat(y); };
    var pair = function (n, short, a, b, st) { out.push({ n: n, short: short, a: a, b: b, st: st || same(a, b, eqv) }); };
    if (has.ewb && has.permit) pair("E-way bill vehicle = permit vehicle", "permit vehicle", side("ewb", "Vehicle number"), side("permit", "Vehicle on the permit", h6Plate));
    if (has.ewb && has.lr) {
      pair("E-way bill vehicle = LR vehicle", "LR vehicle", side("ewb", "Vehicle number"), side("lr", "Vehicle number"));
      pair("E-way bill LR number = LR number", "LR number", side("ewb", "LR number"), side("lr", "LR number"));
    }
    if (has.ewb && has.ch) pair("E-way bill vehicle = challan vehicle", "challan vehicle", side("ewb", "Vehicle number"), side("ch", "Vehicle number"));
    var f = isRead(DOCS.inv) && DOCS.inv.data.fields ? DOCS.inv.data.fields.hsnCode : null;
    if (has.ewb && f && /\d/.test(f.value)) { var a = side("ewb", "HSN code"), b = { paper: "Invoice", v: String(f.value), src: "Invoice p." + (f.page || 1) }; pair("HSN code", "HSN code", a, b); }
    if (has.ewb && s4.moveDate) {
      var u = side("ewb", "Valid until"), end = u.v && bDay(u.v), day = s4.moveDate.split("-"), move = new Date(+day[0], day[1] - 1, +day[2]);
      pair("E-way bill is valid on the movement date", "e-way bill dates", u, { paper: "Movement date", v: move.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }), src: "Movement (4D)" }, !end ? ["warn", "Not found"] : end >= move ? ["ok", "Valid that day"] : ["warn", "Ends before the move"]);
    }
    if (Number(s5.height) > 0 && has.permit) {
      var ph = side("permit", "Permitted height"), lim = s5Limit("permH");
      pair("Loaded height \u2264 permitted height", "loaded height", { paper: "Loaded height", v: s5.height + " m", src: "Stage 5" }, ph, !lim ? ["warn", "Not found"] : Number(s5.height) > lim ? ["warn", "Higher than allowed"] : ["ok", "Matches"]);
    }
    return out;
  }
  function h6Open(list) { return list.filter(function (c) { return c.st[0] !== "ok"; }); }
  function h6Table(list) {
    var src = function (s) { return !s.src ? "" : s.view ? '<button type="button" class="src-lk rc-src" data-h6-src="' + escapeHtml(s.view) + '" aria-label="Open the ' + escapeHtml(s.src.replace(" p.", ", page ")) + '">' + escapeHtml(s.src) + '</button>' : '<span class="h6-from">' + escapeHtml(s.src) + '</span>'; };
    var cell = function (s) { return '<td role="cell" class="h6-c">' + (s.v ? escapeHtml(s.v) : '<span class="rc-n">Not found</span>') + '<div>' + src(s) + '</div></td>'; };
    return '<table class="rc rc-c rc-h" role="table" aria-label="Cross-checks"><thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Check</th><th role="columnheader" scope="colgroup" colspan="2">Papers say</th><th role="columnheader" scope="col">Result</th></tr></thead><tbody role="rowgroup">' + list.map(function (c) {
      return '<tr role="row"><th role="rowheader" scope="row">' + escapeHtml(c.n) + '</th>' + cell(c.a) + cell(c.b) + '<td role="cell" class="rc-st">' + st(c.st[0], c.st[1]) + '</td></tr>';
    }).join("") + '</tbody></table>';
  }
  function h6Released() { return s5.decision === "release"; }
  function h6Next() { // the point after this inspection: unloading, or the place where the trailer changes
    if (!realRoute()) return ["Shahapur (VS-2)", "The trailer is changed there. Leg 2 cannot start until it is inspected and released."];
    var to = rcPlace(stage2State.destination || routeEnds().end).town;
    return ["Unloading at " + to, "The unloading has its own inspection."];
  }
  function h6Hint(list) {
    if (s6.sent) return "The Checker has the handoff.";
    var rel = h6Released() ? "" : "Not released yet · ", miss = S6_DOCS.filter(function (d) { return d.need && !h6Ok(d.key); }).map(function (d) { return d.short; }), open = h6Open(list).length;
    if (miss.length) return rel + (rel ? "no " : "No ") + miss.join(" or ") + " added";
    return rel + (open ? open + (open === 1 ? " item open" : " items open") : rel ? "nothing else open" : "Nothing open");
  }
  function renderStage6() {
    var list = h6Checks(), open = h6Open(list), any = Object.keys(s6.docs).length || s6.loose.length || s6.sorting, next = h6Next();
    var need = function (n, t) { return '<div class="s3-what-item">' + icon("doc") + '<div><b>' + n + '</b><span>' + t + '</span></div></div>'; }, read = S6_DOCS.filter(function (d) { return h6Ok(d.key); }).length + (s3State.permit && s3State.permit.status === "read" ? 1 : 0);
    var full = S6_DOCS.every(function (d) { return h6Ok(d.key); }) && !s6.sorting;
    var papers = any ? (s6.sent || full ? "" : '<div class="b-more h6-more" data-h6-drop="all">' + icon("upfile") + '<div><b>' + (s6.sorting ? "Reading " + s6.sorting + (s6.sorting === 1 ? " file" : " files") : "Add more papers") + '</b><span>We put each one in the right place.</span></div>' + (s6.sorting ? "" : secBtn("Browse files", 'data-h6-pick="all"')) + '</div>') +
      (s6.loose.length ? '<div class="h6-loose">' + s4Sec("Not used · " + s6.loose.length, "We could not place these papers. The reason is on each one.") + '<div class="drs">' + s6.loose.map(function (x) { return docRow({ id: "h6l-" + x.id, name: x.file.name, values: x.why, muted: true, source: x.tip, status: ["warn", "Not used"], action: linkBtn("Remove", 'data-h6-loose="' + x.id + '"', "Remove " + x.file.name) }); }).join("") + '</div></div>' : "") +
      '<div class="drs">' + h6PermitRow() + S6_DOCS.map(h6Row).join("") + '</div>'
      : '<div class="s3-empty b-empty h6-empty"><div class="s3-drop" data-h6-drop="all">' + icon("upfile") + '<h2>Drag and drop the transport papers here, or click to browse</h2><p>Drop all the files here at once. We read each one and put it in the right place.</p><button type="button" class="btn pri b44" data-h6-pick="all">Browse files</button></div><aside class="s3-what"><div>' +
        need("MoRTH permit", s3State.permit ? "Not needed. It is already read in Stage 3." : "Add it in Stage 3.") + S6_DOCS.map(function (d) { return need(d.name, d.why); }).join("") + '</div></aside></div>';
    var rel = { release: ["ok", "Released"], hold: ["bad", "Kept on Hold"], reject: ["bad", "Rejected"] }[s5.decision] || ["none", "Not released yet"], dd = function (t, v) { return '<div><dt>' + t + '</dt><dd>' + v + '</dd></div>'; };
    var waits = !h6Ok("ewb") || !h6Ok("lr") ? (list.length ? "More checks appear" : "The checks appear") + " when the e-way bill and the LR are added." : !s4.moveDate ? "Add the movement date in 4D to compare it with the e-way bill." : "";
    $("#s6Body").innerHTML = (s6.sent ? '<div class="s4-band ok h6-sent"><div class="s4-band-h">' + s4Icon("ok", 18) + '<b>Handoff sent to the Checker</b></div><p>Sent by Anita Sharma (Maker) · ' + escapeHtml(s6.sent) + '</p></div>' : "") +
      '<section class="s2n-card doc-card"><div class="doc-h"><div><h2>Transport papers</h2><p class="s2n-desc">The permit was read earlier. Here we add the transport papers and compare them with it.</p></div>' + (any ? '<div class="h6-top"><span>' + read + ' of 4 read</span>' + (full && !s6.sent ? secBtn("Add papers", 'data-h6-pick="all"') : "") + '</div>' : "") + '</div>' + papers + '</section>' +
      '<div class="h6-cols">' + '<section class="s2n-card"><h2>Cross-checks</h2><p class="s2n-desc">A check appears only when both papers in it are added.</p>' + (list.length ? h6Table(list) : "") + (waits ? '<p class="s4-quiet h6-wait">' + waits + '</p>' : "") + '</section>' +
      '<div class="ra-side">' + aCard("Handoff", "What the transporter receives for this movement.", '<dl class="ra-permit">' +
        dd("Papers", read + " read" + (h6Ok("ch") ? "" : " · no delivery challan added")) + dd("Open", !list.length ? "Nothing compared yet" : open.length ? open.length + ": " + escapeHtml(open.map(function (c) { return c.short; }).join(", ")) : "None") +
        dd("Release (Stage 5)", st(rel[0], rel[1]) + '<small>Shown here, decided in Stage 5</small>') + '</dl>') +
      '<div class="h6-nx"><i aria-hidden="true"></i><p><b>Next inspection: ' + escapeHtml(next[0].charAt(0).toLowerCase() === "u" ? next[0].charAt(0).toLowerCase() + next[0].slice(1) : next[0]) + '.</b> ' + escapeHtml(next[1]) + '</p></div></div></div>' +
      (anyReal() ? "" : sampleChips("data-h6-sample", S6_SAMPLES)) + '<p class="s4-foot">' + (Object.keys(s6.docs).some(function (k) { return s6.docs[k].sample; }) ? "The transport papers are samples." : "We read the PDFs you add.") + ' The e-way bill service is not connected in this prototype.</p>';
    $("#s6Sample").hidden = anyReal() && !Object.keys(s6.docs).some(function (k) { return s6.docs[k].sample; });
    $("#s6Hint").textContent = h6Hint(list);
    $("#s6Draft").hidden = $("#s6Send").hidden = !!s6.sent;
    $("#s6Send").disabled = !!s6.sorting;
  }
  function loadStage6(kind) {
    s6.run++; s6.sorting = 0; s6.docs = {}; s6.loose = []; s6.sent = "";
    if (kind !== "start") {
      var no = h6Plate(s3V("permit", "Vehicle on the permit").v) || "MH46H1063", other = kind === "differ" ? "MH04LH3544" : no, mk = function (n, v) { return { status: "read", sample: true, name: n, vals: v.map(function (x) { return { l: x[0], v: x[1], p: 1 }; }) }; };
      s6.docs.ewb = mk("E-way-bill.pdf", [["E-way bill number", "[e-way bill number]"], ["E-way bill date", "[date]"], ["Valid until", ""], ["Vehicle number", no], ["LR number", "LR 0147"], ["HSN code", ""]]);
      s6.docs.lr = mk("LR.pdf", [["LR number", "LR 0147"], ["Vehicle number", other]]);
    }
    renderStage6();
  }
  $("#s6Body").addEventListener("click", function (event) {
    var t = event.target.closest("button"); if (!t) return;
    var d = t.dataset;
    if (d.h6Pick) h6Pick(d.h6Pick);
    else if (d.h6Check) h6Check(d.h6Check, false);
    else if (d.h6View) h6Check(d.h6View, true);
    else if (d.h6Src) { var p = d.h6Src.split("|"); if (p[0] === "s3") s3Check(p[1], true, p[2]); else h6Check(p[1], true, p[2]); }
    else if (d.h6Loose) { s6.loose = s6.loose.filter(function (x) { return String(x.id) !== d.h6Loose; }); renderStage6(); }
    else if (d.h6Sample) loadStage6(d.h6Sample);
  });
  $("#s6File").addEventListener("change", function (event) { h6Add(event.target.files, s6.pick); });
  ["dragover", "dragleave", "drop"].forEach(function (name) {
    $("#s6Body").addEventListener(name, function (event) {
      var t = event.target.closest("[data-h6-drop]"); if (!t || s6.sent) return;
      if (name !== "dragleave") event.preventDefault();
      t.classList.toggle("over", name === "dragover");
      if (name === "drop") h6Add(event.dataTransfer && event.dataTransfer.files, t.dataset.h6Drop);
    });
  });
  $("#s6Back").addEventListener("click", function () { setStage(5); });
  $("#s6Draft").addEventListener("click", function () { keepNow(); });
  $("#s6Send").addEventListener("click", function () { if ($("#s6Send").disabled) return; s6.sent = s5Now(); renderStage6(); window.scrollTo({ top: 0, behavior: "auto" }); showToast("Handoff sent to the Checker."); });

  var contentEl = $("#s1Content");
  ["dragenter","dragover"].forEach(function (name) {
    contentEl.addEventListener(name, function (event) { var d = event.target.closest("[data-doc]"); if (d) { event.preventDefault(); d.classList.add("over"); } });
  });
  ["dragleave","drop"].forEach(function (name) {
    contentEl.addEventListener(name, function (event) { var d = event.target.closest("[data-doc]"); if (d) { event.preventDefault(); d.classList.remove("over"); } });
  });
  contentEl.addEventListener("drop", function (event) {
    var d = event.target.closest("[data-doc]"), file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (d && file) addFiles(event.dataTransfer.files, d.dataset.doc);
  });

  $("#sourceDialog").addEventListener("close", function () { if (sourcePane) sourcePane.clear(); });
  $("#sourceDialog").addEventListener("click", function (event) { if (event.target === $("#sourceDialog")) $("#sourceDialog").close(); });
  window.addEventListener("beforeunload", function () {
    ["inv","pl"].forEach(function (key) { if (DOCS[key].url) URL.revokeObjectURL(DOCS[key].url); });
  });

  $("#s1Content").addEventListener("click", function (event) {
    var opt = event.target.closest("[data-total-choice]");
    if (!opt) return;
    s1.totalsChoice[opt.dataset.totalChoice] = opt.dataset.value;
    renderStage1();
  });

  /* ===== Keep the work after a refresh =====
     Files and answers stay in this browser (IndexedDB). Nothing is sent anywhere.
     Change KEEP_V when the shape of the saved state changes: older saved work is then cleared. */
  var KEEP_V = 1, keep = { db: null, on: false, timer: null, chain: Promise.resolve(), stored: {}, warned: false };

  function keepOpen() {
    return new Promise(function (ok, no) {
      var r = indexedDB.open("morth-odc-prototype", 1);
      r.onupgradeneeded = function () { r.result.createObjectStore("work"); r.result.createObjectStore("files"); };
      r.onsuccess = function () { ok(r.result); };
      r.onerror = r.onblocked = function () { no(r.error || new Error("blocked")); };
    });
  }
  function keepTx(mode, fn) {
    return new Promise(function (ok, no) {
      var t = keep.db.transaction(["work", "files"], mode), out = fn(t.objectStore("work"), t.objectStore("files"));
      t.oncomplete = function () { ok(out); }; t.onerror = t.onabort = function () { no(t.error); };
    });
  }
  // Copies the state. Each file is stored once on its own, and the copy only points to it.
  function keepPack(v, files, seen) {
    if (typeof v === "string") {
      if (v.indexOf("blob:") !== 0) return v;
      if (!FILES[v]) return "";
      return { $url: keepFile(FILES[v], files) };
    }
    if (typeof v === "function") return undefined;
    if (!v || typeof v !== "object" || v instanceof Date) return v;
    if (v instanceof Blob) return { $file: keepFile(v, files) };
    if (seen.has(v)) return seen.get(v);
    var c = Array.isArray(v) ? [] : {};
    seen.set(v, c);
    Object.keys(v).forEach(function (k) { c[k] = k === "workbook" ? v[k] : keepPack(v[k], files, seen); });
    return c;
  }
  function keepFile(f, files) { var id = FILE_IDS.get(f); if (!id) { id = Date.now().toString(36) + Math.random().toString(36).slice(2); FILE_IDS.set(f, id); } files[id] = f; return id; }
  function keepUnpack(v, files, seen) {
    if (!v || typeof v !== "object" || v instanceof Date) return v;
    if (v.$file) return files[v.$file] || null;
    if (v.$url) return files[v.$url] ? fileUrl(files[v.$url]) : "";
    if (seen.has(v)) return seen.get(v);
    var c = Array.isArray(v) ? [] : {};
    seen.set(v, c);
    Object.keys(v).forEach(function (k) { c[k] = k === "workbook" ? v[k] : keepUnpack(v[k], files, seen); });
    return c;
  }
  function keepStage() { return [1, 2, 3, 4, 5, 6].filter(function (n) { return !$("#stage" + n).hidden; })[0] || 1; }
  function keepAny() { return keepStage() > 1 || DOCS.inv.status !== "none" || DOCS.pl.status !== "none" || Object.keys(s3State).length > 0; }
  // A file that is still being read is saved once the reading ends.
  function keepBusy() {
    var reading = function (o) { return Object.keys(o).some(function (k) { return o[k] && (o[k].status === "reading" || o[k].reading); }); };
    return s1.parsing || s4.sorting || s6.sorting || reading(DOCS) || reading(s3State) || reading(s4.b);
  }
  function keepSave() {
    clearTimeout(keep.timer); keep.timer = null;
    keepButtons();
    if (!keep.on || keepBusy()) return Promise.resolve(false);
    var files = {}, any = keepAny(), work;
    if (any) work = keepPack({ v: KEEP_V, stage: keepStage(), docs: DOCS, gross: selectedGrossSource, s1: s1, s2: stage2State, s3: s3State, s3Sample: s3Sample, s4: s4, s5: s5, s6: s6 }, files, new Map());
    keep.chain = keep.chain.then(function () {
      if (!keep.on) return false;
      return keepTx("readwrite", function (w, f) {
        if (any) w.put(work, "now"); else w.delete("now");
        Object.keys(files).forEach(function (id) { if (!keep.stored[id]) f.put(files[id], id); });
        Object.keys(keep.stored).forEach(function (id) { if (!files[id]) f.delete(id); });
      }).then(function () { keep.stored = files; keep.warned = false; return true; });
    }).catch(function () {
      if (!keep.warned) { keep.warned = true; showToast("This browser could not save your work. A refresh will clear it."); }
      return false;
    });
    return keep.chain;
  }
  function keepSoon() { if (!keep.timer) keep.timer = setTimeout(keepSave, 150); }
  function keepNow() {
    if (keep.on && keepBusy()) { showToast("We are still reading a file. Try again in a moment."); return; }
    keepSave().then(function (ok) { showToast(ok ? "Draft saved in this browser." : "This browser could not save your work. A refresh will clear it."); });
  }
  function keepLoad() {
    return keepTx("readonly", function (w, f) { return { work: w.get("now"), ids: f.getAllKeys(), blobs: f.getAll() }; }).then(function (r) {
      var files = {}, w = r.work.result;
      r.ids.result.forEach(function (id, i) { files[id] = r.blobs.result[i]; FILE_IDS.set(files[id], id); });
      keep.stored = files;
      if (!w || w.v !== KEEP_V) return null;
      return keepUnpack(w, files, new Map());
    });
  }
  function keepApply(w) {
    Object.assign(DOCS.inv, w.docs.inv); Object.assign(DOCS.pl, w.docs.pl);
    selectedGrossSource = w.gross; Object.assign(s1, w.s1); Object.assign(stage2State, w.s2);
    s3State = w.s3; s3Sample = w.s3Sample; Object.assign(s4, w.s4); if (w.s5 && w.s5.v === s5.v) Object.assign(s5, w.s5); Object.assign(s6, w.s6);
    renderStage1(); setStage(w.stage);
  }
  // A finished stage can be opened from the steps, like the Back button. Later stages are not links.
  document.querySelectorAll(".stage-view .s2-milestones").forEach(function (ol) {
    Array.prototype.forEach.call(ol.children, function (li, i) {
      if (!li.classList.contains("done")) return;
      var b = document.createElement("button"); b.type = "button"; b.className = "stp-go"; b.dataset.goStage = i + 1;
      b.setAttribute("aria-label", "Go back to stage " + (i + 1) + ", " + li.querySelector("b").textContent);
      while (li.firstChild) b.appendChild(li.firstChild);
      li.appendChild(b);
    });
    ol.addEventListener("click", function (event) {
      var b = event.target.closest("[data-go-stage]"); if (!b || b.disabled) return;
      if (!$("#stage5").hidden && s5.note) { showToast("Save or cancel your open note first."); return; }
      s4.from5 = false; setStage(Number(b.dataset.goStage));
      var t = document.querySelector("#stage" + b.dataset.goStage + " h1"); if (t) { t.tabIndex = -1; t.focus({ preventScroll: true }); }
    });
  });

  /* A soft flash on what just changed: a document that was read, or a value after an edit.
     Nothing flashes when a stage opens or when a sample button is used. */
  var flash = { view: "", seen: {}, at: {}, quiet: false, wasReading: false }, FLASH_MS = 1400;
  document.addEventListener("click", function (event) { if (event.target.closest(".s4-sample")) flash.quiet = true; }, true);
  function flashRows() {
    var s = [].filter.call(document.querySelectorAll(".stage-view"), function (e) { return !e.hidden; })[0], out = [], t = function (r, q) { return [].map.call(r.querySelectorAll(q), function (e) { return e.textContent; }).join("|"); };
    if (!s) return out;
    s.querySelectorAll("[data-dr]").forEach(function (r) { out.push({ k: "d" + r.dataset.dr, el: r, s: t(r, ".dr-t,.dr-s") }); });
    s.querySelectorAll(".s1-value-row[data-row]").forEach(function (r) { out.push({ k: "v" + r.dataset.row, el: r, s: t(r, ".vr-v>b,.vr-s"), val: true }); });
    s.querySelectorAll(".pk tbody tr:not(.ed):not(.ed-b),.rc-c tbody tr:not(.rc-xr),.s1t-table tbody tr").forEach(function (r) {
      var th = r.querySelector("th"), c = r.cloneNode(true); if (!th) return;
      c.querySelectorAll(".rc-act").forEach(function (e) { e.remove(); });
      out.push({ k: "t" + ((r.closest("table").getAttribute("aria-label") || "") + th.textContent), el: r, s: c.textContent });
    });
    return out;
  }
  function flashCheck() {
    var now = Date.now(), rows = flashRows(), view = [keepStage(), s1.screen, s4.cur, s5.tab].join("|"), same = view === flash.view, seen = same ? flash.seen : {}, n = 0;
    var reading = rows.some(function (r) { return /Reading/.test(r.s); }) || !!document.querySelector(".stage-view:not([hidden]) .val-wait");
    if (!same || flash.quiet) flash.at = {};
    rows.forEach(function (r) {
      var old = seen[r.k], fresh = same && !flash.quiet && !/Reading/.test(r.s) && (old == null ? r.val && flash.wasReading : old !== r.s);
      if (fresh) flash.at[r.k] = now + 60 * Math.min(n++, 8);
      if (flash.at[r.k] && now < flash.at[r.k] + FLASH_MS) { r.el.classList.add("just"); r.el.style.setProperty("--just", flash.at[r.k] - now + "ms"); setTimeout(function () { r.el.classList.remove("just"); }, flash.at[r.k] - now + FLASH_MS); }
      seen[r.k] = r.s;
    });
    flash.view = view; flash.seen = seen; flash.quiet = false; flash.wasReading = reading;
  }
  new MutationObserver(flashCheck).observe($(".main"), { childList: true, subtree: true });

  // Start again: a quiet link beside each stage title, with a question before anything is cleared.
  function keepButtons() { var any = keepAny(); document.querySelectorAll(".again").forEach(function (b) { b.hidden = !any; }); }
  document.querySelectorAll(".stage-view .s2-title-row").forEach(function (row) { row.insertAdjacentHTML("beforeend", '<button type="button" class="lk again" hidden>Start again</button>'); });
  document.addEventListener("click", function (event) { if (event.target.closest(".again")) $("#againDialog").showModal(); });
  $("#againCancel").addEventListener("click", function () { $("#againDialog").close(); });
  $("#againYes").addEventListener("click", function () {
    clearTimeout(keep.timer);
    var wipe = keep.on ? keep.chain.then(function () { return keepTx("readwrite", function (w, f) { w.clear(); f.clear(); }); }) : Promise.resolve();
    keep.on = false;
    wipe.then(function () { location.reload(); }, function () { $("#againDialog").close(); keep.on = true; showToast("We could not clear the saved work. Try again."); });
  });

  function keepWatch() {
    new MutationObserver(function (list) {
      if (list.some(function (m) { var n = m.target.nodeType === 1 ? m.target : m.target.parentElement; return n && !n.closest("#s4MapHost,.again"); })) keepSoon();
    }).observe($(".main"), { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "hidden", "aria-pressed", "aria-expanded"] });
    document.addEventListener("input", keepSoon); document.addEventListener("change", keepSoon);
    window.addEventListener("pagehide", function () { if (keep.timer) keepSave(); });
    document.addEventListener("visibilitychange", function () { if (document.hidden && keep.timer) keepSave(); });
  }

  // The page stays empty for the moment it takes to look for saved work, so Stage 1 does not flash first.
  (function () {
    var main = $(".main"), done = false;
    main.style.visibility = "hidden";
    var begin = function (on) { if (done) return; done = true; keep.on = on; main.style.visibility = ""; keepButtons(); keepWatch(); };
    var fresh = function () { renderStage1(); };
    fresh();
    var late = setTimeout(function () { begin(false); }, 3000); // storage does not answer: carry on without saving
    Promise.resolve().then(keepOpen).then(function (db) { keep.db = db; return keepLoad(); }).then(function (w) {
      clearTimeout(late);
      if (done) return;
      if (w) {
        try { keepApply(w); showToast("Your earlier work is back."); }
        catch (e) { keepTx("readwrite", function (a, b) { a.clear(); b.clear(); }).then(function () { location.reload(); }); return; }
      }
      begin(true);
    }).catch(function () { clearTimeout(late); begin(false); });
  })();
})();
