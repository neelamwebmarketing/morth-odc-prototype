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
    var response;
    try {
      response = await fetch("/api/extract-pdf", {
        method: "POST",
        headers: { "Content-Type": "application/pdf" },
        body: file
      });
    } catch (error) {
      throw new Error("Could not reach the secure PDF extraction service. Check your connection and try again.");
    }

    var payload;
    try { payload = await response.json(); }
    catch (error) { throw new Error("The PDF extraction service returned an unreadable response."); }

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
  function sourceText(key, page, row, sheet) {
    if (key === "inv" || DOCS.pl.fileType === "pdf") return (DOCS[key].name || "Source") + " · p." + (page || 1);
    return (DOCS[key].name || "Packing list") + " · " + (sheet || s1.sheetName || "Sheet") + (row ? " · " + (typeof row === "string" ? row : "row " + row) : "");
  }
  function sourceHTML(key, page, row, sheet) {
    if (!isRead(DOCS[key])) return "—";
    var label = sourceText(key, page, row, sheet);
    return DOCS[key].fileType === "pdf"
      ? '<button class="srclink" type="button" data-source="' + key + '" data-page="' + (page || 1) + '">' + escapeHtml(label) + '</button>'
      : '<span class="s1-source-text">' + escapeHtml(label) + '</span>';
  }
  function pill(kind, label) { return '<span class="pill ' + kind + '"><i></i>' + escapeHtml(label) + '</span>'; }
  function valueRow(label, helper, value, src, status, statusLabel, updateField, extraAction, editAttrs) {
    var update = updateField
      ? '<button type="button" class="link s1-update-field" data-update-field="' + escapeHtml(updateField) + '" aria-label="Update field: ' + escapeHtml(label) + '">Update field</button>'
      : (extraAction || "");
    var editBtn = value && editAttrs
      ? '<button type="button" class="s1-icon-btn s1-edit-btn" ' + editAttrs + ' aria-label="Edit ' + escapeHtml(label.toLowerCase()) + '" data-tip="Edit">' + UP_ICON.edit + '</button>'
      : "";
    var valueHtml = value ? '<span class="s1-value-text">' + escapeHtml(value) + '</span>' + editBtn : '<span>Not found in uploaded document</span>' + update;
    return '<div class="s1-value-row"><div class="s1-field-name"><b>' + escapeHtml(label) + '</b><small>' + escapeHtml(helper || "") + '</small></div>' +
      '<div class="s1-field-value' + (value ? "" : " missing") + (editBtn ? " has-edit" : "") + '">' + valueHtml + '</div>' +
      '<div class="s1-field-source">' + (src || '<span class="s1-source-dash">—</span>') + '</div>' +
      '<div class="s1-field-status">' + pill(status || "miss", statusLabel || (value ? "Extracted" : "Not found")) + '</div></div>';
  }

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
      packageCount: { value: fmt(pk.length, 0) + " packages", number: pk.length, page: page },
      netWeight: net != null ? { value: fmt(net, 2) + " kg", number: net, page: page } : null,
      grossWeight: gross != null ? { value: fmt(gross, 2) + " kg", number: gross, page: page } : null,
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
    "cargo-commodity": { doc: "inv", key: "cargoDescription", label: "Cargo / commodity", type: "text", placeholder: "Describe the cargo" },
    "hsn-code": { doc: "inv", key: "hsnCode", label: "HSN code", type: "hsn", placeholder: "4 to 8 digits" },
    "cargo-value": { doc: "inv", key: "cargoValue", label: "Cargo value", type: "money" },
    "invoice-no-date": { doc: "inv", key: "invoiceReference", label: "Invoice no. & date", type: "text", placeholder: "Invoice number and date as printed" },
    "packages": { doc: "pl", key: "packageCount", label: "Packages", type: "count" },
    "net-weight": { doc: "pl", key: "netWeight", label: "Net weight", type: "weight" },
    "gross-weight": { doc: "pl", key: "grossWeight", label: "Gross weight", type: "weight" },
    "volume": { doc: "pl", key: "volume", label: "Volume", type: "volume" }
  };
  function invoiceFieldList() {
    var f = isRead(DOCS.inv) ? DOCS.inv.data.fields || {} : {};
    var trade = f.tradeType ? f.tradeType.value.toLowerCase() : "";
    var incStatus = !f.incoterm
      ? (trade === "inland" ? { kind: "notstated", label: "Not stated on invoice" } : { kind: "miss", label: "Not found" })
      : (f.incoterm.source === "maker" ? { kind: "manual", label: "Added by Maker" } : (/^(C&F|DAT)$/i.test(f.incoterm.value) ? { kind: "prov", label: "For you to review" } : { kind: "extracted", label: "Extracted" }));
    var placeStatus = !f.namedPlace
      ? (trade === "inland" ? { kind: "notstated", label: "Not stated on invoice" } : { kind: "miss", label: "Not found" })
      : (f.namedPlace.source === "maker" ? { kind: "manual", label: "Added by Maker" } : { kind: "extracted", label: "Extracted" });
    return [
      { label: "Seller", helper: "Name and address as printed", field: f.seller, required: true },
      { label: "Buyer", helper: "Name and address as printed", field: f.buyer, required: true },
      { label: "Trade type", helper: "Import / Export / Inland", field: f.tradeType, required: true },
      { label: "Incoterm", helper: "Incoterms code", field: f.incoterm, required: trade === "import" || trade === "export", status: incStatus },
      { label: "Named place", helper: "Place written with the Incoterm", field: f.namedPlace, required: !!f.incoterm, status: placeStatus },
      { label: "Cargo / commodity", helper: "Description of goods", field: f.cargoDescription, required: true },
      { label: "HSN code", helper: "Customs classification code", field: f.hsnCode, required: true },
      { label: "Cargo value", helper: "Amount + currency", field: f.cargoValue, required: true },
      { label: "Invoice no. & date", helper: "Source reference as printed", field: f.invoiceReference, required: true }
    ];
  }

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

  function packingFieldList() {
    var d = isRead(DOCS.pl) ? DOCS.pl.data : {};
    var dimensions = dimensionSummary(d);
    return [
      { label: "Packages", helper: "Count of pieces", field: d.packageCount, required: true },
      { label: "Size per package", helper: "Length × breadth × height · stored in metres", field: dimensions.field, required: true, status: dimensions.status, sizeRow: true },
      { label: "Volume", helper: "Per package and total · m³ · if on the sheet", field: d.volume, required: false, status: d.volume ? (d.volume.source === "maker" ? { kind: "manual", label: "Added by Maker" } : { kind: "declared", label: "Declared" }) : { kind: "miss", label: "Not stated" } },
      { label: "Net weight", helper: "Per package and total · kg", field: d.netWeight, required: true },
      { label: "Gross weight", helper: "Per package and total · kg · declared, not measured", field: d.grossWeight, required: true }
    ];
  }

  function renderSourceTable(title, helper, rows, key) {
    var html = '<section class="card s1-source-card"><div class="s1-source-head"><div><h2>' + escapeHtml(title) + '</h2><p>' + escapeHtml(helper) + '</p></div></div><div class="s1-table-wrap"><div class="s1-table-head"><span>ITEM</span><span>VALUE</span><span>SOURCE</span><span>STATUS</span></div>';
    var missing = 0;
    rows.forEach(function (row) {
      var value = row.field && row.field.value ? row.field.value : null;
      var src = row.field
        ? (row.field.source === "maker" ? "" : sourceHTML(key, row.field.page || 1, row.field.row, row.field.sheet))
        : "";
      var st = row.status || (row.field && row.field.source === "maker"
        ? { kind: "manual", label: "Added by Maker" }
        : (value ? { kind: "extracted", label: "Extracted" } : { kind: "miss", label: row.required ? "Not found" : "Not stated" }));
      var slug = row.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      // Every empty value can be added by hand, including ones an inland invoice does not state.
      var canUpdate = !value && !row.sizeRow && !!FIELD_DEFS[slug] && FIELD_DEFS[slug].doc === key;
      if (!value && !canUpdate && !row.sizeRow && st.kind === "miss") missing++;
      if (canUpdate && st.kind !== "notstated") missing++;
      var sizeLink = !value && row.sizeRow && isRead(DOCS.pl) ? '<button type="button" class="link s1-update-field" data-open-view="packages">Update dimensions</button>' : "";
      var makerValue = !!(value && row.field && row.field.source === "maker");
      var editAttrs = "";
      if (makerValue && !row.sizeRow && FIELD_DEFS[slug] && FIELD_DEFS[slug].doc === key) editAttrs = 'data-update-field="' + slug + '"';
      else if (makerValue && row.sizeRow) editAttrs = 'data-open-view="packages"';
      html += valueRow(row.label, row.helper, value, src, st.kind, st.label, canUpdate ? slug : "", sizeLink, editAttrs);
    });
    html += '</div>';
    if (missing) html += '<p class="s1-miss-note">' + (missing === 1 ? "One value was" : missing + " values were") + ' not found. Add ' + (missing === 1 ? "it" : "them") + ' with Update field, or <button type="button" class="link" data-pick="' + key + '">upload the right document</button>. You can continue without ' + (missing === 1 ? "it" : "them") + '.</p>';
    return html + '</section>';
  }

  var UP_ICON = {
    view: '<svg viewBox="0 -960 960 960" aria-hidden="true"><path d="M600.5-379.5Q650-429 650-500t-49.5-120.5Q551-670 480-670t-120.5 49.5Q310-571 310-500t49.5 120.5Q409-330 480-330t120.5-49.5Zm-200-41Q368-453 368-500t32.5-79.5Q433-612 480-612t79.5 32.5Q592-547 592-500t-32.5 79.5Q527-388 480-388t-79.5-32.5ZM216-283Q98-366 40-500q58-134 176-217t264-83q146 0 264 83t176 217q-58 134-176 217t-264 83q-146 0-264-83Zm264-217Zm222.5 174.5Q804-391 857-500q-53-109-154.5-174.5T480-740q-121 0-222.5 65.5T102-500q54 109 155.5 174.5T480-260q121 0 222.5-65.5Z"/></svg>',
    swap: '<svg viewBox="0 -960 960 960" aria-hidden="true"><path d="M273-160 80-353l193-193 42 42-121 121h316v60H194l121 121-42 42Zm414-254-42-42 121-121H450v-60h316L645-758l42-42 193 193-193 193Z"/></svg>',
    trash: '<svg viewBox="0 -960 960 960" aria-hidden="true"><path d="M261-120q-24.75 0-42.37-17.63Q201-155.25 201-180v-570h-41v-60h188v-30h264v30h188v60h-41v570q0 24-18 42t-42 18H261Zm438-630H261v570h438v-570ZM367-266h60v-399h-60v399Zm166 0h60v-399h-60v399ZM261-750v570-570Z"/></svg>',
    edit: '<svg viewBox="0 -960 960 960" aria-hidden="true"><path d="M180-180h44l472-471-44-44-472 471v44Zm-60 60v-128l575-574q8-8 19-12.5t23-4.5q11 0 22 4.5t20 12.5l44 44q9 9 13 20t4 22q0 11-4.5 22.5T823-694L248-120H120Zm659-617-41-41 41 41Zm-105 64-22-22 44 44-22-22Z"/></svg>',
    upload: '<svg viewBox="0 -960 960 960" aria-hidden="true"><path d="M450-313v-371L330-564l-43-43 193-193 193 193-43 43-120-120v371h-60ZM220-160q-24 0-42-18t-18-42v-143h60v143h520v-143h60v143q0 24-18 42t-42 18H220Z"/></svg>'
  };
  var removeAsk = {};

  function upIconBtn(kind, label, attrs, extra) {
    return '<button type="button" class="s1-icon-btn ' + (extra || "") + '" ' + attrs + ' aria-label="' + escapeHtml(label) + '" data-tip="' + escapeHtml(label) + '">' + UP_ICON[kind] + '</button>';
  }

  function renderFileCard(key) {
    var doc = DOCS[key];
    var isInv = key === "inv";
    var noun = isInv ? "commercial invoice" : "packing list";
    var dropTitle = "Drop the " + noun + " here or choose a file";
    var dropSub = isInv ? "PDF with selectable text." : "Excel works best (.xlsx, .xls, .csv). PDF also accepted.";
    var helper = isInv
      ? "We read: seller, buyer, Incoterm, cargo, HSN code and cargo value."
      : "We read: packages, size of each, net weight and gross weight.";
    var chips = { none: ["Not added", "idle"], attached: ["Added", "wait"], reading: ["Reading…", "info"], workbook: ["Pick a sheet", "wait"], read: ["Read", "ok"], error: ["Couldn't read", "bad"] };
    var chip = chips[doc.status] || chips.none;
    var body = "", note = "";
    if (doc.status === "none") {
      body = '<button class="s1-drop drop" type="button" data-pick="' + key + '" data-doc="' + key + '"><span class="s1-upload-icon">' + UP_ICON.upload + '</span><b>' + escapeHtml(dropTitle) + '</b><small>' + escapeHtml(dropSub) + '</small></button>';
      note = '<p class="s1-doc-helper">' + escapeHtml(helper) + '</p>';
    } else {
      var isExcel = doc.fileType === "excel";
      var ext = isExcel ? (doc.name.split(".").pop() || "XLSX").toUpperCase() : "PDF";
      var kind = isExcel ? "Excel" : "PDF";
      var sub = doc.status === "attached" ? kind + " · Added, waiting for the other document" :
        (doc.status === "reading" ? '<span class="spin"></span>' + kind + " · Reading the file…" :
        (doc.status === "workbook" ? kind + " · " + doc.data.sheetNames.length + " worksheet(s) found" :
        (doc.status === "read" ? kind + " · " + doc.data.fieldCount + " values read" : kind + " · We couldn't read this file")));
      var fileState = doc.status === "error" ? "error" : (doc.status === "read" ? "success" : (doc.status === "attached" ? "attached" : "reading"));
      var acts = "";
      if (removeAsk[key]) {
        acts = '<span class="s1-confirm"><span>Remove this file?</span><button type="button" class="s1-confirm-yes" data-remove="' + key + '">Remove</button><button type="button" class="s1-confirm-no" data-keep="' + key + '">Keep</button></span>';
      } else {
        if (doc.status === "workbook") acts += '<button class="s1-text-btn" type="button" data-open-view="worksheet">Select sheet</button>';
        if (doc.status === "read" && !isExcel) acts += upIconBtn("view", "View " + noun, 'data-source="' + key + '" data-page="1"');
        if (["attached", "read", "error", "workbook"].indexOf(doc.status) > -1) acts += upIconBtn("swap", "Replace " + noun, 'data-pick="' + key + '"', doc.status === "error" ? "accent" : "");
        acts += upIconBtn("trash", "Remove " + noun, 'data-ask-remove="' + key + '"', "danger");
      }
      body = '<div class="s1-file-row ' + fileState + '"><span class="s1-file-type ' + (isExcel ? "xls" : "pdf") + '" aria-hidden="true">' + escapeHtml(isExcel ? "XLS" : "PDF") + '</span><span class="s1-file-copy"><b title="' + escapeHtml(doc.name) + '">' + escapeHtml(doc.name) + '</b><small>' + sub + '</small></span><span class="s1-file-actions">' + acts + '</span></div>';
      if (doc.status === "error") note = '<p class="s1-doc-helper">' + (doc.error ? escapeHtml(doc.error) + " " : "") + 'Replace the file, or add the values yourself on the next screen.</p>';
    }
    return '<section class="s1-doc-card"><div class="s1-doc-heading"><h3>' + escapeHtml(doc.label) + '</h3><span class="s1-status ' + chip[1] + '"><i></i>' + chip[0] + '</span></div>' + body + note + '</section>';
  }

  function renderCargoLinesTable(lines) {
    var html = '<div class="s1-table-wrap"><table class="s1-data-table"><thead><tr><th>CARGO LINE</th><th>QTY</th><th>UNIT NET WT</th><th>TOTAL NET WT</th><th>TOTAL GROSS WT</th><th>VOLUME</th><th>SOURCE</th></tr></thead><tbody>';
    lines.forEach(function (line, i) {
      html += '<tr><td><b>' + escapeHtml(line.name || "Cargo line " + (i + 1)) + '</b></td><td>' + escapeHtml(line.quantity == null ? "—" : fmt(line.quantity, 0) + " " + (line.unit || "")) + '</td><td>' + escapeHtml(line.unitNetWeight == null ? "—" : fmt(line.unitNetWeight, 2) + " kg") + '</td><td>' + escapeHtml(line.netWeight == null ? "—" : fmt(line.netWeight, 2) + " kg") + '</td><td>' + escapeHtml(line.grossWeight == null ? "—" : fmt(line.grossWeight, 2) + " kg") + '</td><td>' + escapeHtml(line.volume == null ? "—" : fmt(line.volume, 2) + " m³") + '</td><td>' + sourceHTML("pl", line.page || 1, line.row, s1.sheetName) + '</td></tr>';
    });
    return html + '</tbody></table></div>';
  }

  function renderUploadRail() {
    var todo = [];
    if (DOCS.inv.status === "none" || DOCS.inv.status === "error") todo.push(DOCS.inv.status === "error" ? "Replace the commercial invoice" : "Add the commercial invoice");
    if (DOCS.pl.status === "none" || DOCS.pl.status === "error") todo.push(DOCS.pl.status === "error" ? "Replace the packing list" : "Add the packing list (Excel preferred)");
    if (isWorkbookReady()) todo.push("Select the worksheet and match its columns");
    var reviews = reviewIssues();
    todo = todo.concat(reviews);
    var html = '<section class="rc"><h3 class="blue">Start here</h3><p>Add the commercial invoice. We read the seller, the buyer, the Incoterm, the cargo and its value from it. Then add the packing list, as an Excel sheet if you have one. We read the packages, their size and both weights from it.</p></section>';
    html += '<section class="rc"><h3 class="amber"><i></i>To do · ' + todo.length + '</h3>' + (todo.length ? todo.map(function (t) { return '<p class="todo">' + escapeHtml(t) + '</p>'; }).join("") : '<p>Both documents have been read. Check the source values before continuing.</p>') + '</section>';
    html += '<section class="rc"><h3 class="mut">Rules for this step</h3><p>Invoice and packing-list values stay separate. Ignore price or value columns in the packing list. Do not guess missing units or package dimensions.</p></section>';
    html += '<section class="rc"><h3 class="mut">Next stage</h3><p class="strong">Stage 2 · Commerce &amp; movement</p></section>';
    $("#s1Rail").innerHTML = html;
  }

  function renderUploadView() {
    var html = '<div class="s1-doc-grid">' + renderFileCard("inv") + renderFileCard("pl") + '</div>';
    html += '<p class="s1-source-note">Each value has one source: cargo value from the invoice, package size and weight from the packing list.</p>';
    var invoice = isRead(DOCS.inv) ? DOCS.inv.data : null;
    if (invoice && invoice.fields && !invoice.fields.buyer) {
      html += '<div class="s1-inline-alert warning"><b>Buyer not found in invoice</b><p>The document shows a consignee and a notify party. Neither is automatically treated as the buyer.</p></div>';
    }
    html += renderSourceTable("From the invoice", "Who is trading, on what terms, and what the cargo is worth.", invoiceFieldList(), "inv");
    html += renderSourceTable("From the packing list", "How many pieces, how big each one is, and how heavy.", packingFieldList(), "pl");
    if (isRead(DOCS.pl) && DOCS.pl.data.cargoLines && DOCS.pl.data.cargoLines.length) {
      html += '<section class="card s1-source-card"><div class="s1-source-head"><div><h2>Packing-list cargo lines</h2><p>Grouped rows are kept as printed; quantity is not expanded into separate package records.</p></div><button class="link" type="button" data-open-view="packages">Review lines</button></div>' + renderCargoLinesTable(DOCS.pl.data.cargoLines) + '</section>';
    }
    $("#s1Content").innerHTML = html;
    renderUploadRail();
  }

  function fieldCount() {
    var n = 0;
    if (isRead(DOCS.inv)) n += DOCS.inv.data.fieldCount || 0;
    if (isRead(DOCS.pl)) n += DOCS.pl.data.fieldCount || 0;
    return n;
  }
  function reviewIssues() {
    var issues = [];
    if (!isRead(DOCS.inv)) return issues;
    var fields = DOCS.inv.data.fields || {};
    if (fields.incoterm && /^(C&F|DAT)$/i.test(fields.incoterm.value)) issues.push("Older Incoterm " + fields.incoterm.value + " needs review. Keep its original wording.");
    var pl = isRead(DOCS.pl) ? DOCS.pl.data : null;
    if (pl && pl.groupedQuantityReview) issues.push("The packing list groups quantity by cargo line. It has not been expanded into individual package records.");
    if (pl && pl.declaredTotals && pl.computedTotals) {
      ["netWeight", "grossWeight", "volume"].forEach(function (key) {
        var a = pl.declaredTotals[key], b = pl.computedTotals[key];
        if (a != null && b != null && Math.abs(a - b) > Math.max(0.01, Math.abs(a) * 0.001)) issues.push("Packing-list " + key + " total differs from the sum of the rows.");
      });
    }
    if (pl && fields.invoiceWeightReference && pl.grossWeight && Math.abs(fields.invoiceWeightReference.number - pl.grossWeight.number) > 0.001) {
      issues.push("Invoice weight reference differs from packing-list gross weight.");
    }
    return issues;
  }
  function hardBlockers() {
    var blockers = [];
    // Documents are required for this stage; missing extracted fields are not.
    if (!isRead(DOCS.inv)) blockers.push("Upload and read the commercial invoice.");
    if (!isRead(DOCS.pl)) blockers.push("Upload and read the packing list.");
    if (isRead(DOCS.pl)) {
      (DOCS.pl.data.hardStops || []).forEach(function (x) { blockers.push(x); });
    }
    return blockers;
  }

  function updateAutoChecks() {
    var reviews = reviewIssues();
    var waiting = ["inv", "pl"].filter(function (k) {
      return DOCS[k].status === "none" || DOCS[k].status === "error" || DOCS[k].status === "attached" || DOCS[k].status === "reading" || DOCS[k].status === "workbook";
    }).length;
    var adobeUsed = ["inv", "pl"].some(function (k) {
      return DOCS[k].fileType === "pdf" && (DOCS[k].status === "reading" || DOCS[k].status === "read");
    });
    var adobeUsed = ["inv", "pl"].some(function (k) {
      return DOCS[k].fileType === "pdf" && (DOCS[k].status === "reading" || DOCS[k].status === "read");
    });
  }

  function renderRawPreview(rows) {
    if (!rows || !rows.length) return '<p class="s1-muted">No rows found in this worksheet.</p>';
    return '<div class="s1-preview-wrap"><table class="s1-preview-table"><tbody>' + rows.map(function (r) {
      return '<tr>' + r.slice(0, 8).map(function (v) { return '<td>' + escapeHtml(cleanText(v)) + '</td>'; }).join("") + '</tr>';
    }).join("") + '</tbody></table></div>';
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
  function openMappingOrRead() {
    if (mappingIsClear()) { s1.mappingSkipped = true; applyWorkbookRows(); }
    else { s1.mappingSkipped = false; s1.screen = "mapping"; renderStage1(); }
  }
  function renderWorksheet() {
    var names = s1.workbook.SheetNames;
    var html = '<section class="s1-panel"><div class="s1-panel-head"><div><h2>Select the worksheet</h2><p>This workbook has ' + names.length + ' worksheets. Choose the one that contains the cargo package rows.</p></div></div><div class="s1-sheet-list">';
    names.forEach(function (name, index) {
      var rows = window.XLSX.utils.sheet_to_json(s1.workbook.Sheets[name], { header: 1, defval: "", blankrows: false });
      html += '<button class="s1-sheet-option' + (s1.sheetName === name ? " selected" : "") + '" data-sheet="' + index + '" type="button"><span class="s1-radio"></span><span><b>' + escapeHtml(name) + '</b><small>' + rows.length + ' populated rows</small></span></button>';
    });
    html += '</div></section>';
    var preview = s1.sheetName ? window.XLSX.utils.sheet_to_json(s1.workbook.Sheets[s1.sheetName], { header: 1, defval: "", blankrows: false }).slice(0, 6) : [];
    $("#s1Content").innerHTML = html + '<section class="s1-panel"><h2>Preview</h2><p class="sub">First rows from the selected worksheet.</p>' + renderRawPreview(preview) + '</section>';
    $("#s1Rail").innerHTML = '<section class="rc"><h3 class="blue">Choose the package sheet</h3><p>Pick the worksheet with one row per package or cargo line. The app will not use price or value columns as cargo value.</p></section><section class="rc"><h3 class="mut">Next</h3><p>We suggest the column matches. You confirm each field and unit.</p></section>';
  }
  function renderMapping() {
    var html = '<section class="s1-panel"><div class="s1-panel-head"><div><h2>Match the columns</h2><p>These matches are suggested from the header names. Confirm each field and unit before the package rows are read.</p></div></div>' +
      '<div class="s1-sheet-meta"><b>' + escapeHtml(s1.sheetName) + '</b><span>' + escapeHtml(DOCS.pl.name) + ' · ' + dataRowCount() + ' data rows</span></div>' +
      '<div class="s1-mapping-table"><div class="s1-mapping-head"><span>SHEET COLUMN</span><span>OUR FIELD</span><span>UNIT</span><span>STATUS</span></div>';
    s1.mapping.forEach(function (m, index) {
      var unit = ["length", "width", "height", "dimensions", "netWeight", "unitNetWeight", "grossWeight", "volume"].includes(m.field)
        ? '<select class="s1-map-select unit" data-map-unit="' + index + '">' + unitOptions(m.field, m.unit) + '</select>' : '<span class="s1-map-dash">—</span>';
      html += '<div class="s1-map-row' + (m.field === "ignore" ? " ignored" : "") + '"><div class="s1-map-source"><b>' + escapeHtml(m.label) + '</b><small>Column ' + (m.index + 1) + '</small></div>' +
        '<div><select class="s1-map-select" data-map-field="' + index + '"' + (m.locked ? " disabled" : "") + '>' + mappingOptions(m.field) + '</select></div><div>' + unit + '</div><div>' +
        (m.locked ? pill("miss", "Ignored") : pill(m.suggested ? "prov" : "miss", m.suggested ? "Suggested" : "Unmatched")) + '</div></div>';
    });
    html += '</div><div class="s1-note info"><b>Confirm the matches once</b><p>Lengths are stored in metres; net and gross weights in kilograms. A column we cannot match stays ignored. We never guess a missing unit. Value and price columns are ignored.</p></div></section>';
    $("#s1Content").innerHTML = html;
    $("#s1Rail").innerHTML = '<section class="rc"><h3 class="mut">Before you continue</h3><p>Compare the original sheet heading with the field it maps to. Correct any suggested match that is wrong.</p></section><section class="rc"><h3 class="mut">Unit rules</h3><p>Confirm mm, cm or m for dimensions and kg or tonnes for weights. Do not infer missing units.</p></section><section class="rc"><h3 class="mut">Ignored from packing list</h3><p>Any value, price or amount column is ignored. Cargo value comes from the commercial invoice.</p></section>';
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
  function sourceRowsLabel(declared, first, last) {
    if (declared.sourceRow) return "row " + declared.sourceRow + " (total line)";
    if (first == null) return null;
    return first === last ? "row " + first : "rows " + first + "\u2013" + last;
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
        declared.packageCount = map.quantity ? num(totalValue("quantity")) : null;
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
    var declaredTotals = {
      packageCount: declared.packageCount != null ? declared.packageCount : null,
      netWeight: declared.netWeight != null ? declared.netWeight : (Object.keys(declared).length ? null : null),
      grossWeight: declared.grossWeight != null ? declared.grossWeight : null,
      volume: declared.volume != null ? declared.volume : null
    };
    return {
      type: "excel", packages: packages, cargoLines: cargoLines,
      declaredTotals: declaredTotals, computedTotals: computed,
      packageCount: { value: fmt(computed.packageCount, 0) + " packages", number: computed.packageCount, sheet: s1.sheetName },
      netWeight: computed.netWeight != null && map.netWeight ? { value: fmt(computed.netWeight, 2) + " kg", number: computed.netWeight, sheet: s1.sheetName, row: sourceRowsLabel(declared, firstDataRow, lastDataRow) } : null,
      grossWeight: computed.grossWeight != null && map.grossWeight ? { value: fmt(computed.grossWeight, 2) + " kg", number: computed.grossWeight, sheet: s1.sheetName, row: sourceRowsLabel(declared, firstDataRow, lastDataRow) } : null,
      volume: computed.volume != null ? { value: fmt(computed.volume, 2) + " m³", number: computed.volume, sheet: s1.sheetName } : null,
      dimensions: packages.length && packages.every(function (p) { return p.lengthM != null && p.widthM != null && p.heightM != null; }) ? { value: "Dimensions present for " + packages.length + " package rows", sheet: s1.sheetName } : null,
      fieldCount: [computed.packageCount, computed.netWeight, computed.grossWeight, computed.volume].filter(function (v) { return v != null; }).length,
      groupedQuantityReview: packages.some(function (p) { return p.groupedQuantity; }),
      hardStops: packages.filter(function (p) { return p.netKg != null && p.grossKg != null && p.netKg > p.grossKg; }).map(function (p) { return p.packageNo + ": net weight is greater than gross weight."; }).concat(
        declared.netWeight != null && declared.grossWeight != null && declared.netWeight > declared.grossWeight
          ? ["Packing-list total: net weight is greater than gross weight."] : []
      )
    };
  }

  function renderPackageView() {
    var data = isRead(DOCS.pl) ? DOCS.pl.data : {};
    var html = renderSummaryStrip(data);
    if (data.type === "excel" || data.perPackage) {
      var pkgSourceName = data.perPackage ? "PDF" : s1.sheetName;
      html += '<section class="s1-panel"><div class="s1-panel-head"><div><h2>Review package rows</h2><p>Each package has its own row. Check them against your packing list.</p></div><span class="s1-sample-chip">' + escapeHtml(pkgSourceName) + ' · ' + (data.packages || []).length + ' packages</span></div>';
      html += renderPackageTable(data, pkgSourceName);
    } else {
      html += '<section class="s1-panel"><div class="s1-panel-head"><div><h2>Review packing-list cargo lines</h2><p>This PDF groups quantities by cargo line. It does not identify each package separately.</p></div><span class="s1-sample-chip">PDF · ' + (data.cargoLines || []).length + ' cargo lines</span></div>';
      html += renderCargoLines(data.cargoLines || []);
      html += '<div class="s1-inline-alert warning"><b>Grouped quantities stay as listed</b><p>This PDF provides weights and volume by cargo line, but no individual package dimensions. You can add dimensions to a selected line when the same size applies to every package in that group.</p></div></section>';
    }
    var dimensionsState = dimensionSummary(data);
    if (!dimensionsState.complete) {
      var dimensionCopy = dimensionsState.present
        ? "Dimensions are available for " + dimensionsState.present + " of " + dimensionsState.total + " package rows. Add the remaining values when available."
        : "Some or all package dimensions were not found. You can add them now or leave them missing and continue.";
      html += '<section class="s1-inline-alert warning s1-dimension-update"><b>Package dimensions are not available in full</b><p>' + escapeHtml(dimensionCopy) + ' Missing dimensions do not block Stage 1.</p><button class="link" type="button" data-update-dimensions>Update dimensions</button><div class="s1-dimension-editor-host"></div></section>';
    }
    $("#s1Content").innerHTML = html;
    $("#s1Rail").innerHTML = '<section class="rc"><h3 class="mut">Invoice values</h3><p>Seller, buyer, Incoterm and cargo value are on the documents screen.</p><button class="link" type="button" data-open-view="upload">Review invoice values</button></section><section class="rc"><h3 class="mut">Check the package rows</h3><p>Compare the count, sizes and weights with your packing list.</p></section>';
  }
  function renderPackageTable(data, sheetLabel) {
    var pk = data.packages || [];
    var cols = [
      { h: "Length (m)", g: function (p) { return p.lengthM; }, f: function (v) { return fmt(v, 3); } },
      { h: "Breadth (m)", g: function (p) { return p.widthM; }, f: function (v) { return fmt(v, 3); } },
      { h: "Height (m)", g: function (p) { return p.heightM; }, f: function (v) { return fmt(v, 3); } },
      { h: "Unit net wt (kg)", g: function (p) { return p.unitNetKg; }, f: function (v) { return fmt(v, 2); }, weight: true },
      { h: "Net wt (kg)", g: function (p) { return p.netKg; }, f: function (v) { return fmt(v, 2); }, weight: true },
      { h: "Gross wt (kg)", g: function (p) { return p.grossKg; }, f: function (v) { return fmt(v, 2); }, weight: true },
      { h: "Volume (m\u00b3)", g: function (p) { return p.volumeM3; }, f: function (v) { return fmt(v, 2); } }
    ];
    var shown = cols.filter(function (c) { return pk.some(function (p) { return c.g(p) != null; }); });
    var hidden = cols.filter(function (c) { return shown.indexOf(c) < 0; });
    var html = '';
    var hiddenWeights = hidden.filter(function (c) { return c.weight; });
    if (hiddenWeights.length === 3) html += '<p class="s1-table-note">Weight per package is not on this packing list. The total weights are in the summary above.</p>';
    else if (hidden.length) html += '<p class="s1-table-note">' + escapeHtml(hidden.map(function (c) { return c.h.replace(/ \(.*\)/, ""); }).join(", ")) + ' not on this packing list.</p>';
    html += '<div class="s1-table-wrap s1-package-wrap"><table class="s1-data-table s1-package-table"><thead><tr><th>Package</th>' +
      shown.map(function (c) { return '<th class="num">' + escapeHtml(c.h) + '</th>'; }).join("") + '<th>Source</th></tr></thead><tbody>';
    pk.forEach(function (p) {
      var src = data.perPackage ? "Page " + (p.page || 1) : sheetLabel + " \u00b7 row " + p.sourceRow;
      html += '<tr><td><b>' + escapeHtml(p.packageNo) + '</b></td>' + shown.map(function (c) {
        var v = c.g(p);
        return '<td class="num">' + escapeHtml(v == null ? "Not found" : c.f(v)) + '</td>';
      }).join("") + '<td>' + escapeHtml(src) + '</td></tr>';
    });
    html += '</tbody></table></div><p class="s1-muted s1-table-foot">' + (data.perPackage ? 'The original PDF remains unchanged.' : 'The original worksheet remains unchanged.') + '</p>';
    return html;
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
  var STRIP_ICON = {"inventory_2": "M180-80q-24.75 0-42.37-17.63Q120-115.25 120-140v-483q-17-6-28.5-21.39T80-680v-140q0-24.75 17.63-42.38Q115.25-880 140-880h680q24.75 0 42.38 17.62Q880-844.75 880-820v140q0 20.22-11.5 35.61T840-623v483q0 24.75-17.62 42.37Q804.75-80 780-80H180Zm0-540v480h600v-480H180Zm-40-60h680v-140H140v140Zm220 260h240v-60H360v60Zm120 40Z", "scale": "M80-80q0-107 31-185t79-129.5q48-51.5 106.5-80T410-511v-139q-137-17-233.5-79.5T80-880h800q0 88-96.5 150.5T550-650v139q55 8 113.5 36.5t106.5 80Q818-343 849-265t31 185H640v-60h177q-18-152-111-234.5T480-457q-133 0-226 82.5T143-140h177v60H80Zm596-661.5Q766-778 795-820H165q29 42 119 78.5T480-705q106 0 196-36.5ZM480-80q-33 0-56.5-23.5T400-160q0-17 6.5-31t17.5-25q24-24 82.5-50T640-320q-29 75-54.5 133.5T536-104q-11 11-25 17.5T480-80Zm0-625Z", "weight": "M217-180h526l-63-440H280l-63 440Zm263-500q25.5 0 42.75-17.25T540-740q0-25.5-17.25-42.75T480-800q-25.5 0-42.75 17.25T420-740q0 25.5 17.25 42.75T480-680Zm104 0h96q23.11 0 40.05 14.5Q737-651 740-628l62 440q4 27-13.62 47.5Q770.75-120 743-120H217q-27.75 0-45.37-20.5Q154-161 158-188l62-440q3-23 19.95-37.5Q256.89-680 280-680h96q-8-14-12-28.57-4-14.56-4-31.43 0-50 35-85t85-35q50 0 85 35t35 85q0 17-4 31.5T584-680ZM217-180h526-526Z", "deployed_code": "M450-154v-309L180-619v309l270 156Zm60 0 270-156v-310L510-463.16V-154Zm-30-360 266-155-266-154-267 154 267 155ZM150-258q-14.25-8.43-22.12-22.21Q120-294 120-310v-340q0-16 7.88-29.79Q135.75-693.57 150-702l300-173q14.33-8 30.16-8 15.84 0 29.84 8l300 173q14.25 8.43 22.13 22.21Q840-666 840-650v340q0 16-7.87 29.79Q824.25-266.43 810-258L510-85q-14.33 8-30.16 8Q464-77 450-85L150-258Zm330-222Z"};
  function stripCell(label, icon, slug, field, emptyText) {
    var has = field && field.value;
    var maker = has && field.source === "maker";
    var value = has
      ? '<b>' + escapeHtml(field.value) + '</b>' + (maker ? '<button type="button" class="s1-icon-btn s1-edit-btn" data-update-field="' + slug + '" aria-label="Edit ' + escapeHtml(label.toLowerCase()) + '" data-tip="Edit">' + UP_ICON.edit + '</button>' : '')
      : '<span class="s1-strip-empty">' + escapeHtml(emptyText) + '</span><button type="button" class="link" data-update-field="' + slug + '" aria-label="Add ' + escapeHtml(label.toLowerCase()) + '">Add</button>';
    return '<section class="s1-strip-cell s1-value-row"><div class="s1-strip-label"><span class="s1-strip-ico"><svg viewBox="0 -960 960 960" aria-hidden="true"><path d="' + STRIP_ICON[icon] + '"/></svg></span><span>' + escapeHtml(label) + '</span></div><div class="s1-field-value s1-strip-value">' + value + '</div>' + (maker ? '<small>Added by you</small>' : '') + '</section>';
  }
  function renderSummaryStrip(data) {
    return '<div class="s1-strip">' +
      stripCell("Packages", "inventory_2", "packages", data.packageCount, "Not found") +
      stripCell("Net weight", "scale", "net-weight", data.netWeight, "Not found") +
      stripCell("Gross weight", "weight", "gross-weight", data.grossWeight, "Not found") +
      stripCell("Volume", "deployed_code", "volume", data.volume, "Not stated") + '</div>';
  }

  function totalsComparison(data) {
    var d = data.declaredTotals || {}, c = data.computedTotals || {};
    return [
      { label: "Packages", unit: "", declared: d.packageCount != null ? d.packageCount : (data.packageCount && data.packageCount.number), computed: c.packageCount },
      { label: "Net weight", unit: "kg", declared: d.netWeight != null ? d.netWeight : (data.netWeight && data.netWeight.number), computed: c.netWeight },
      { label: "Gross weight", unit: "kg", declared: d.grossWeight != null ? d.grossWeight : (data.grossWeight && data.grossWeight.number), computed: c.grossWeight },
      { label: "Volume", unit: "m³", declared: d.volume != null ? d.volume : (data.volume && data.volume.number), computed: c.volume }
    ];
  }
  function totalMismatches(data) {
    return totalsComparison(data).filter(function (r) {
      return r.declared != null && r.computed != null && Math.abs(r.declared - r.computed) > Math.max(0.01, Math.abs(r.declared) * 0.001);
    });
  }
  var S1T_ICON = {
    check_circle: "m421-298 283-283-46-45-237 237-120-120-45 45 165 166Zm59 218q-82 0-155-31.5t-127.5-86Q143-252 111.5-325T80-480q0-83 31.5-156t86-127Q252-817 325-848.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 82-31.5 155T763-197.5q-54 54.5-127 86T480-80Zm0-60q142 0 241-99.5T820-480q0-142-99-241t-241-99q-141 0-240.5 99T140-480q0 141 99.5 240.5T480-140Zm0-340Z",
    error: "M503.5-289.48q9.5-9.48 9.5-23.5t-9.48-23.52q-9.48-9.5-23.5-9.5t-23.52 9.48q-9.5 9.48-9.5 23.5t9.48 23.52q9.48 9.5 23.5 9.5t23.52-9.48ZM453-433h60v-253h-60v253Zm27.27 353q-82.74 0-155.5-31.5Q252-143 197.5-197.5t-86-127.34Q80-397.68 80-480.5t31.5-155.66Q143-709 197.5-763t127.34-85.5Q397.68-880 480.5-880t155.66 31.5Q709-817 763-763t85.5 127Q880-563 880-480.27q0 82.74-31.5 155.5Q817-252 763-197.68q-54 54.31-127 86Q563-80 480.27-80Zm.23-60Q622-140 721-239.5t99-241Q820-622 721.19-721T480-820q-141 0-240.5 98.81T140-480q0 141 99.5 240.5t241 99.5Zm-.5-340Z",
    info: "M453-280h60v-240h-60v240Zm50.5-323.2q9.5-9.2 9.5-22.8 0-14.45-9.48-24.22-9.48-9.78-23.5-9.78t-23.52 9.78Q447-640.45 447-626q0 13.6 9.48 22.8 9.48 9.2 23.5 9.2t23.52-9.2ZM480.27-80q-82.74 0-155.5-31.5Q252-143 197.5-197.5t-86-127.34Q80-397.68 80-480.5t31.5-155.66Q143-709 197.5-763t127.34-85.5Q397.68-880 480.5-880t155.66 31.5Q709-817 763-763t85.5 127Q880-563 880-480.27q0 82.74-31.5 155.5Q817-252 763-197.68q-54 54.31-127 86Q563-80 480.27-80Zm.23-60Q622-140 721-239.5t99-241Q820-622 721.19-721T480-820q-141 0-240.5 98.81T140-480q0 141 99.5 240.5t241 99.5Zm-.5-340Z"
  };
  function s1tIcon(name, size) { return '<svg class="s1t-ic" width="' + size + '" height="' + size + '" viewBox="0 -960 960 960" aria-hidden="true"><path d="' + S1T_ICON[name] + '"/></svg>'; }
  function s1tNum(v, unit) { return v == null ? '<span class="s1t-dash">—</span>' : escapeHtml(fmt(v, 2) + (unit ? " " + unit : "")); }
  function totalsModel() {
    var data = DOCS.pl.data || {}, rows = totalsComparison(data);
    var net = data.netWeight && data.netWeight.number, gross = data.grossWeight && data.grossWeight.number;
    var cmp = totalsComparison(data), cn = cmp[1], cg = cmp[2];
    var netOverGross = (net != null && gross != null && net > gross) ||
      (cn.declared != null && cg.declared != null && cn.declared > cg.declared) ||
      (cn.computed != null && cg.computed != null && cn.computed > cg.computed) ||
      (data.hardStops || []).some(function (h) { return /net weight is greater than gross/i.test(h); });
    rows.forEach(function (r) {
      var bothSides = r.declared != null && r.computed != null;
      r.diff = bothSides ? r.computed - r.declared : null;
      r.differs = bothSides && Math.abs(r.declared - r.computed) > Math.max(0.01, Math.abs(r.declared) * 0.001);
      if (r.label === "Net weight" && netOverGross) { r.differs = false; r.kind = "bad"; r.result = "More than gross"; }
      else if (r.differs) { r.kind = "bad"; r.result = "Differs"; }
      else if (bothSides) { r.kind = "ok"; r.result = "Matches"; }
      else if (r.declared != null) { r.kind = "none"; r.result = "Not compared"; }
      else { r.kind = "none"; r.result = "Nothing to compare"; }
      r.source = r.declared == null ? (r.computed != null ? "Package rows" : "—") : (data[{ "Packages": "packageCount", "Net weight": "netWeight", "Gross weight": "grossWeight", "Volume": "volume" }[r.label]] && data[{ "Packages": "packageCount", "Net weight": "netWeight", "Gross weight": "grossWeight", "Volume": "volume" }[r.label]].source === "maker" ? "Added by you" : "Packing list");
    });
    var blockers = hardBlockers();
    var differing = rows.filter(function (r) { return r.differs; });
    var unresolved = differing.filter(function (r) { return !s1.totalsChoice[r.label]; });
    var matched = rows.filter(function (r) { return r.kind === "ok"; });
    var uncompared = rows.filter(function (r) { return r.kind === "none" && r.declared != null; });
    var anyDeclared = rows.some(function (r) { return r.declared != null; });
    return { data: data, rows: rows, blockers: blockers, netOverGross: netOverGross, differing: differing, unresolved: unresolved, matched: matched, uncompared: uncompared, anyDeclared: anyDeclared };
  }
  function totalsSummary(m) {
    var kind, head, sub;
    var names = m.uncompared.map(function (r) { return r.label.toLowerCase(); });
    if (m.blockers.length) {
      kind = "bad"; head = m.netOverGross ? "Net weight is more than gross weight" : "Fix this before you continue";
      sub = m.netOverGross ? "Net weight cannot be more than gross weight. Fix this before you continue." : "Fix the problem below, then continue.";
    } else if (m.differing.length) {
      kind = "bad";
      if (m.differing.length === 1) { var d = m.differing[0]; head = d.label + " differs by " + fmt(Math.abs(d.diff), 2) + (d.unit ? " " + d.unit : ""); }
      else head = m.differing.length + " totals differ";
      sub = (m.matched.length ? m.matched.map(function (r) { return r.label; }).join(" and ") + " match. " : "") + "Choose which value to use. We keep both values in the record.";
    } else if (!m.anyDeclared || !m.matched.length && !m.uncompared.length) {
      kind = "none"; head = "Nothing to compare"; sub = "Your packing list has no total line. The package rows are kept as listed. You can add the totals if you have them.";
    } else {
      kind = "ok"; head = m.matched.length + (m.matched.length === 1 ? " total matches" : " totals match");
      sub = names.length ? names.join(" and ").replace(/^./, function (c) { return c.toUpperCase(); }) + (names.length > 1 ? " are" : " is") + " not listed for each package, so there is nothing to add up. " + (names.length > 1 ? "Both totals are" : "The total is") + " kept as stated." : "The package rows add up to the totals on your packing list.";
    }
    var icon = { ok: "check_circle", bad: "error", none: "info" }[kind];
    return { kind: kind, html: '<section class="s1t-banner ' + kind + '" role="status">' + s1tIcon(icon, 24) + '<div><b>' + escapeHtml(head) + '</b><p>' + escapeHtml(sub) + '</p></div></section>' };
  }
  function totalsPanel(m) {
    var perPkg = !!(m.data && m.data.perPackage), view = perPkg ? "packages" : "upload";
    if (m.blockers.length) {
      var nr = m.rows[1], gr = m.rows[2];
      var nv = nr.declared != null ? nr.declared : nr.computed, gv = gr.declared != null ? gr.declared : gr.computed;
      return '<section class="s1t-panel"><h3>Check the net weight</h3><p>' + (m.netOverGross && nv != null && gv != null ? "Net weight is " + escapeHtml(fmt(nv, 2)) + " kg and gross weight is " + escapeHtml(fmt(gv, 2)) + " kg. " : "") + 'Correct the value if it was read wrongly, or add a corrected packing list.</p><div class="s1t-actions"><button class="btn sec" type="button" data-open-view="' + view + '">Edit net weight</button><button class="btn sec" type="button" data-open-view="upload">Add corrected packing list</button></div></section>';
    }
    if (m.differing.length) {
      return m.differing.map(function (r) {
        var chosen = s1.totalsChoice[r.label], unit = r.unit ? " " + r.unit : "";
        function opt(val, title, detail) {
          return '<button type="button" class="s1t-opt' + (chosen === val ? " selected" : "") + '" data-total-choice="' + escapeHtml(r.label) + '" data-value="' + val + '" aria-pressed="' + (chosen === val) + '"><span class="s1t-radio"></span><span><b>' + title + '</b><small>' + detail + '</small></span></button>';
        }
        return '<section class="s1t-panel"><h3>Which ' + escapeHtml(r.label.toLowerCase()) + ' should we use?</h3><div class="s1t-opts">' +
          opt("list", "Use the packing list total", escapeHtml(fmt(r.declared, 2) + unit) + " · from the total line") +
          opt("rows", "Use the added-up rows", escapeHtml(fmt(r.computed, 2) + unit) + " · the package rows added together") +
          '</div><p class="s1t-muted">Both values stay in the record. You can change this later.</p></section>';
      }).join("");
    }
    if (!m.anyDeclared) {
      return '<section class="s1t-panel"><h3>Add the totals from your packing list</h3><p>If your packing list has a total line, add it and we will compare it with the rows. If it has none, you can continue.</p><div class="s1t-actions"><button class="btn sec" type="button" data-open-view="' + view + '">Add totals</button></div></section>';
    }
    return "";
  }
  function renderTotals() {
    var m = totalsModel(), summary = totalsSummary(m);
    var html = '<section class="s1t-card">' + summary.html +
      '<div class="s1t-wrap"><table class="s1t-table"><thead><tr><th>Field</th><th class="num">Packing list total</th><th class="num">Added up from rows</th><th class="num">Difference</th><th>Result</th><th>Source</th></tr></thead><tbody>';
    m.rows.forEach(function (r) {
      var icon = { ok: "check_circle", bad: "error", none: "info" }[r.kind];
      var diff = r.diff == null ? '<span class="s1t-dash">—</span>' : (Math.abs(r.diff) < 0.005 ? "0" + (r.unit ? " " + r.unit : "") : escapeHtml((r.diff < 0 ? "−" : "+") + fmt(Math.abs(r.diff), 2) + (r.unit ? " " + r.unit : "")));
      html += '<tr><th scope="row">' + escapeHtml(r.label) + '</th><td class="num">' + s1tNum(r.declared, r.unit) + '</td><td class="num">' + s1tNum(r.computed, r.unit) + '</td><td class="num' + (r.differs ? " bad" : "") + '">' + diff + '</td><td><span class="s1t-pill ' + r.kind + '">' + s1tIcon(icon, 16) + escapeHtml(r.result) + '</span></td><td class="s1t-src">' + (r.source === "—" ? '<span class="s1t-dash">—</span>' : escapeHtml(r.source)) + '</td></tr>';
    });
    html += '</tbody></table></div>' + totalsPanel(m);
    var extra = reviewIssues().filter(function (t) { return !/total differs/i.test(t); });
    if (extra.length) html += '<p class="s1t-muted"><b>Also to review:</b> ' + extra.map(escapeHtml).join(" ") + '</p>';
    html += '<p class="s1t-foot">Each value keeps its source. This compares the packing list with its own rows. Nothing here is approved yet.</p></section>';
    $("#s1Content").innerHTML = html;
    $("#s1Rail").innerHTML = "";
  }

  function findBlockers() {
    var errors = [];
    if (!isRead(DOCS.inv)) errors.push("Upload and read the commercial invoice.");
    if (!isRead(DOCS.pl)) errors.push("Upload and read the packing list.");
    // Missing extracted fields are visible and editable, but do not block Cargo Scope.
    // Only an actual validation hard stop, such as net weight above gross weight, blocks continuation.
    if (isRead(DOCS.pl)) {
      (DOCS.pl.data.hardStops || []).forEach(function (e) { errors.push(e); });
      var pd = DOCS.pl.data, totalMsg = "Packing-list total: net weight is greater than gross weight.";
      if (pd.netWeight && pd.grossWeight && pd.netWeight.number > pd.grossWeight.number && errors.indexOf(totalMsg) < 0) errors.push(totalMsg);
    }
    return errors;
  }
  function reviewIssues() {
    var issues = [];
    if (!isRead(DOCS.inv)) return issues;
    var f = DOCS.inv.data.fields || {};
    if (f.incoterm && /^(C&F|DAT)$/i.test(f.incoterm.value)) issues.push("Older Incoterm " + f.incoterm.value + " needs review. Keep its original wording; do not auto-convert it.");
    var pl = isRead(DOCS.pl) ? DOCS.pl.data : null;
    if (pl && pl.groupedQuantityReview) issues.push("The packing list groups quantities by cargo line. It has not been expanded into individual package records.");
    if (pl && pl.invoiceWeightReference && pl.grossWeight && Math.abs(pl.invoiceWeightReference.number - pl.grossWeight.number) > 0.001) issues.push("Invoice weight reference differs from packing-list gross weight.");
    return issues;
  }
  function hardBlockers() { return findBlockers(); }
  function renderUpload() {
    // The initial empty state is deliberately limited to the two document uploads.
    if (!anyAdded()) {
      $("#s1Content").innerHTML =
        '<section class="s1-empty-upload">' +
          '<div class="s1-empty-upload-head"><h2>Upload documents</h2><p>Add both documents to start. You can review the extracted information after upload.</p></div>' +
          '<div class="s1-doc-grid">' + renderFileCard("inv") + renderFileCard("pl") + '</div>' +
        '</section>';
      $("#s1Rail").innerHTML = "";
      return;
    }

    var html = '<div class="s1-doc-grid">' + renderFileCard("inv") + renderFileCard("pl") + '</div>';
    if (!bothFilesAttached()) {
      var attachedCount = (hasFile(DOCS.inv) ? 1 : 0) + (hasFile(DOCS.pl) ? 1 : 0);
      html += '<section class="s1-wait-pair"><b>' + attachedCount + ' of 2 documents added</b><p>Add the other document. We will read both documents together after both are attached.</p></section>';
      $("#s1Content").innerHTML = html;
      $("#s1Rail").innerHTML = "";
      return;
    }
    if (s1.parsing || DOCS.inv.status === "reading" || DOCS.pl.status === "reading") {
      html += '<section class="s1-wait-pair reading"><span class="spin"></span><div><b>Reading both documents</b><p>We are extracting the invoice and packing-list values together.</p></div></section>';
      $("#s1Content").innerHTML = html;
      $("#s1Rail").innerHTML = "";
      return;
    }
    html += '<p class="s1-source-note">Each value has one source: cargo value from the invoice, package size and weight from the packing list.</p>';
    if (isRead(DOCS.inv)) {
      var inv = DOCS.inv.data.fields || {};
      html += renderSourceTable("From the commercial invoice", "Seller, buyer, trade terms, cargo description and cargo value.", invoiceFieldList(), "inv");

    }
    if (isRead(DOCS.pl)) {
      html += renderSourceTable("From the packing list", "How many pieces, how big each one is, and how heavy.", packingFieldList(), "pl");
      if (DOCS.pl.data.cargoLines && DOCS.pl.data.cargoLines.length) {
        html += '<section class="card s1-source-card"><div class="s1-source-head"><div><h2>Cargo lines from the packing list</h2><p>' + DOCS.pl.data.cargoLines.length + ' grouped lines · quantities remain as printed and are not expanded into individual packages.</p></div></div>' + renderCargoLines(DOCS.pl.data.cargoLines) + '</section>';
      }
      var dimensionsState = dimensionSummary(DOCS.pl.data);
      if (!dimensionsState.complete) {
        var dimensionCopy = dimensionsState.present
          ? "Dimensions are available for " + dimensionsState.present + " of " + dimensionsState.total + " cargo rows. Add the remaining values from an OEM drawing or supporting document."
          : "The packing list does not provide length, breadth and height per package. Add them from an OEM drawing or supporting document when available.";
        html += '<section class="s1-inline-alert warning s1-dimension-update"><b>Package dimensions are not available in full</b><p>' + escapeHtml(dimensionCopy) + ' Missing dimensions do not block Cargo Scope; engineering checks that depend on them remain unavailable until supplied.</p><button class="link" type="button" data-update-dimensions>Update dimensions</button><div class="s1-dimension-editor-host"></div></section>';
      }
    }
    $("#s1Content").innerHTML = html;

    var todo = [];
    if (DOCS.inv.status === "none" || DOCS.inv.status === "error") todo.push(DOCS.inv.status === "error" ? "Replace the commercial invoice" : "Add the commercial invoice");
    if (DOCS.pl.status === "none" || DOCS.pl.status === "error") todo.push(DOCS.pl.status === "error" ? "Replace the packing list" : "Add the packing list (Excel preferred)");
    if (DOCS.pl.status === "workbook") todo.push("Select the worksheet and match its columns");
    todo = todo.concat(reviewIssues());
    $("#s1Rail").innerHTML =
      '<section class="rc"><h3 class="amber"><i></i>' + (todo.length ? 'To do · ' + todo.length : 'Nothing to fix') + '</h3>' + (todo.length ? todo.map(function (v) { return '<p class="todo">' + escapeHtml(v) + '</p>'; }).join("") : '<p>Check the values, then continue. Update any value that looks wrong.</p>') + '</section>';
  }

  function fieldCount() {
    return (isRead(DOCS.inv) ? DOCS.inv.data.fieldCount || 0 : 0) + (isRead(DOCS.pl) ? DOCS.pl.data.fieldCount || 0 : 0);
  }
  function updateAuto() {
    var empty = !anyAdded();
    var pairAttached = bothFilesAttached();
    var waiting = ["inv", "pl"].filter(function (k) { return ["none", "error", "attached", "reading", "workbook"].includes(DOCS[k].status); }).length;
    $("#s1MainArea").classList.toggle("s1-empty", empty);
    $("#s1Rail").hidden = !pairAttached;
    var reviewTotal = reviewIssues().length + (isRead(DOCS.pl) ? totalMismatches(DOCS.pl.data).length : 0);
    var adobeUsed = ["inv", "pl"].some(function (k) {
      return DOCS[k].fileType === "pdf" && (DOCS[k].status === "reading" || DOCS[k].status === "read");
    });
  }


  function renderWorksheet() {
    var names = s1.workbook.SheetNames;
    var html = '<section class="s1-panel"><div class="s1-panel-head"><div><h2>Select the worksheet</h2><p>This workbook has ' + names.length + ' worksheets. Choose the one that lists the cargo rows.</p></div></div><div class="s1-sheet-list">';
    names.forEach(function (name, i) {
      var rows = window.XLSX.utils.sheet_to_json(s1.workbook.Sheets[name], { header: 1, defval: "", blankrows: false });
      html += '<button class="s1-sheet-option' + (s1.sheetName === name ? " selected" : "") + '" data-sheet="' + i + '" type="button"><span class="s1-radio"></span><span><b>' + escapeHtml(name) + '</b><small>' + rows.length + ' populated rows</small></span></button>';
    });
    html += '</div></section>';
    var preview = s1.sheetName ? window.XLSX.utils.sheet_to_json(s1.workbook.Sheets[s1.sheetName], { header: 1, defval: "", blankrows: false }).slice(0, 6) : [];
    $("#s1Content").innerHTML = html + '<section class="s1-panel"><h2>Preview</h2><p class="sub">First rows from the selected worksheet.</p>' + renderRawPreview(preview) + '</section>';
    $("#s1Rail").innerHTML = '<section class="rc"><h3 class="blue">Choose the package sheet</h3><p>Select the worksheet with the cargo package rows. Price and value columns will be ignored.</p></section><section class="rc"><h3 class="mut">Next</h3><p>We suggest the column matches. You confirm every field and unit.</p></section>';
  }
  function renderMapping() {
    var html = '<section class="s1-panel"><div class="s1-panel-head"><div><h2>Match the columns</h2><p>These matches are suggested from the header names. Confirm the field and unit before reading package rows.</p></div></div><div class="s1-sheet-meta"><b>' + escapeHtml(s1.sheetName) + '</b><span>' + escapeHtml(DOCS.pl.name) + ' · ' + dataRowCount() + ' data rows</span></div><div class="s1-mapping-table"><div class="s1-mapping-head"><span>SHEET COLUMN</span><span>OUR FIELD</span><span>UNIT</span><span>STATUS</span></div>';
    s1.mapping.forEach(function (m, i) {
      var unit = ["length", "width", "height", "dimensions", "netWeight", "unitNetWeight", "grossWeight", "volume"].includes(m.field) ? '<select class="s1-map-select unit" data-map-unit="' + i + '">' + unitOptions(m.field, m.unit) + '</select>' : '<span class="s1-map-dash">—</span>';
      html += '<div class="s1-map-row' + (m.field === "ignore" ? " ignored" : "") + '"><div class="s1-map-source"><b>' + escapeHtml(m.label) + '</b><small>Column ' + (m.index + 1) + '</small></div><div><select class="s1-map-select" data-map-field="' + i + '"' + (m.locked ? " disabled" : "") + '>' + mappingOptions(m.field) + '</select></div><div>' + unit + '</div><div>' + (m.locked ? pill("miss", "Ignored") : pill(m.suggested ? "prov" : "miss", m.suggested ? "Suggested" : "Unmatched")) + '</div></div>';
    });
    html += '</div><div class="s1-note info"><b>Confirm the matches once</b><p>Map the columns you can identify. Unmatched fields can be added by the Maker later and do not block this step. Dimensions are stored in metres and weights in kilograms. We never guess a unit. Value and price columns are ignored.</p></div></section>';
    $("#s1Content").innerHTML = html;
    $("#s1Rail").innerHTML = '<section class="rc"><h3 class="mut">Before you continue</h3><p>Check that each sheet heading points to the correct cargo field. Correct any suggested match that is wrong.</p></section><section class="rc"><h3 class="mut">Unit rules</h3><p>Confirm mm, cm or m for dimensions and kg or tonnes for weights. Do not infer a missing unit.</p></section><section class="rc"><h3 class="mut">Ignored from packing list</h3><p>Any value or price column is ignored. Cargo value comes from the commercial invoice.</p></section>';
  }
  function renderStage1() {
    var screen = s1.screen, title = "Cargo scope";
    var subtitle = anyAdded()
      ? "Review the information read from each document. Values stay linked to their original source."
      : "Add the invoice and the packing list. The invoice tells us who is trading, on what terms, and what the cargo is worth. The packing list tells us its size and weight.";
    var hint = "Add both documents to continue.", action = "stage2", label = "Continue to Stage 2", disabled = true;
    var backHidden = screen === "upload", backLabel = "Back";
    if (screen === "upload") {
      renderUpload();
      var blockers = hardBlockers(), reviews = reviewIssues();
      var pdfReviewReady = bothRead();
      if (!bothFilesAttached()) {
        disabled = true;
        var remainingDoc = hasFile(DOCS.inv) ? "packing list" : (hasFile(DOCS.pl) ? "commercial invoice" : "both documents");
        subtitle = hasFile(DOCS.inv) || hasFile(DOCS.pl)
          ? "1 of 2 documents added. Add the " + remainingDoc + " to read both documents together."
          : "Add the invoice and the packing list. The invoice tells us who is trading, on what terms, and what the cargo is worth. The packing list tells us its size and weight.";
        hint = hasFile(DOCS.inv) || hasFile(DOCS.pl) ? "Add the other document. We will read both documents together." : "Add both documents to continue.";
      } else if (s1.parsing || DOCS.inv.status === "reading" || DOCS.pl.status === "reading") {
        disabled = true;
        subtitle = "Both documents are attached. We are reading them together.";
        hint = "Reading both documents. Values will appear when the paired read is complete.";
      } else if (pdfReviewReady) {
        subtitle = "Both documents have been read. Review the values, where each one came from, and any package rows. Add any missing value now or later.";
        var perPkg = DOCS.pl.fileType !== "pdf" || !!(DOCS.pl.data && DOCS.pl.data.perPackage);
        action = perPkg ? "packages" : "totals";
        label = perPkg ? "Continue to package rows" : "Continue to totals";
        disabled = blockers.length > 0;
        hint = blockers.length
          ? "Resolve the hard-stop validation issue before continuing."
          : (reviews.length ? "Review items are shown above. Missing fields do not block you." : (perPkg ? "Both documents are read. Check the package rows next." : "Both documents are read. Continue to totals."));
      } else {
        disabled = blockers.length > 0;
        hint = blockers.length ? "Replace any document that could not be read." : "Both documents are added.";
      }
    } else if (screen === "worksheet") {
      title = "Select packing-list worksheet"; subtitle = "Choose the worksheet with the cargo rows. We will match its columns before reading the data.";
      renderWorksheet(); action = "mapping"; label = "Continue to column matching"; disabled = !s1.sheetName; hint = "Select the worksheet with the cargo rows."; backLabel = "Back to uploads";
    } else if (screen === "mapping") {
      title = "Match packing-list columns"; subtitle = "Check the suggested matches and confirm the unit for each column before reading package rows.";
      renderMapping(); action = "confirm-mapping"; label = "Confirm matches"; disabled = !mappingValid(); hint = disabled ? "Map at least one column and confirm units for any measurement fields you matched." : "Confirm the suggested field and unit matches. Missing columns can be added later."; backLabel = "Back to worksheet";
    } else if (screen === "packages") {
      title = "Review package rows"; subtitle = "Check the dimensions and weights read from the packing list. If a PDF lists cargo in groups, each group stays as one line.";
      renderPackageView(); action = "totals"; label = "Continue to totals"; disabled = !isRead(DOCS.pl); hint = "Review imported rows and source totals."; backLabel = "Back to documents";
    } else if (screen === "totals") {
      title = "Stage 1 · Check totals"; subtitle = "We add up the package rows and compare them with the total on your packing list.";
      renderTotals(); var tm = totalsModel(), reviews2 = reviewIssues();
      action = "stage2"; label = "Continue to Stage 2"; disabled = tm.blockers.length > 0 || tm.unresolved.length > 0;
      if (tm.blockers.length) hint = "Fix the weights to continue.";
      else if (tm.unresolved.length) hint = tm.unresolved.length === 1 ? "Choose a " + tm.unresolved[0].label.toLowerCase() + " to continue." : "Choose a value for each total that differs to continue.";
      else if (!tm.anyDeclared) hint = "No totals to compare. You can continue.";
      else hint = reviews2.length ? "Totals checked. Review items are carried forward with their source values." : "Totals checked. Nothing here is approved yet.";
      backLabel = DOCS.pl.fileType === "pdf" && !(DOCS.pl.data && DOCS.pl.data.perPackage) ? "Back to documents" : "Back to package rows";
    }
    $("#s1Title").textContent = title;
    $("#s1Subtitle").textContent = subtitle;
    $("#hint").textContent = hint;
    $("#s1Back").hidden = backHidden;
    $("#s1Back").textContent = backLabel;
    $("#go").dataset.action = action;
    $("#go").textContent = label;
    $("#go").disabled = disabled;
    updateAuto();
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

  async function parseBothDocuments() {
    if (!bothFilesAttached() || s1.parsing) return;
    var batch = ++s1.parseToken;
    var invoiceFile = DOCS.inv.file;
    var packingFile = DOCS.pl.file;
    var invoiceToken = DOCS.inv.token;
    var packingToken = DOCS.pl.token;

    s1.parsing = true;
    DOCS.inv.status = "reading";
    DOCS.pl.status = "reading";
    DOCS.inv.data = null;
    DOCS.pl.data = null;
    DOCS.inv.error = "";
    DOCS.pl.error = "";
    s1.workbook = null;
    s1.sheetName = "";
    s1.sheetRows = [];
    s1.mapping = [];
    s1.columns = [];
    s1.reviewAcknowledged = false; s1.totalsChoice = {};
    s1.screen = "upload";
    renderStage1();

    var results = await Promise.all([
      readInvoiceFile(invoiceFile).then(function (data) { return { ok: true, data: data }; }, function (error) { return { ok: false, error: error }; }),
      readPackingListFile(packingFile, DOCS.pl.fileType).then(function (data) { return { ok: true, data: data }; }, function (error) { return { ok: false, error: error }; })
    ]);

    if (batch !== s1.parseToken || invoiceToken !== DOCS.inv.token || packingToken !== DOCS.pl.token || !bothFilesAttached()) return;
    s1.parsing = false;

    if (results[0].ok) {
      DOCS.inv.data = results[0].data;
      DOCS.inv.status = "read";
    } else {
      DOCS.inv.status = "error";
      DOCS.inv.error = results[0].error && results[0].error.message ? results[0].error.message : "We couldn't read the commercial invoice.";
    }

    if (results[1].ok && results[1].data.kind === "workbook") {
      s1.workbook = results[1].data.workbook;
      DOCS.pl.data = { workbook: s1.workbook, sheetNames: results[1].data.sheetNames, fieldCount: 0 };
      DOCS.pl.status = "workbook";
      if (s1.workbook.SheetNames.length > 1) {
        s1.screen = "worksheet";
      } else {
        prepareWorkbookMapping(s1.workbook.SheetNames[0]);
        s1.mappingSkipped = false;
        if (mappingIsClear()) { s1.mappingSkipped = true; applyWorkbookRows(); return; }
        s1.screen = "mapping";
      }
    } else if (results[1].ok) {
      DOCS.pl.data = results[1].data.data;
      DOCS.pl.status = "read";
      s1.screen = "upload";
    } else {
      DOCS.pl.status = "error";
      DOCS.pl.error = results[1].error && results[1].error.message ? results[1].error.message : "We couldn't read the packing list.";
      s1.screen = "upload";
    }

    renderStage1();
  }

  async function handleUpload(key, file) {
    var doc = DOCS[key];
    if (!file) return;
    var isPdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
    var isExcel = /\.(xlsx|xls|csv)$/i.test(file.name) || /spreadsheet|excel|csv/i.test(file.type || "");

    if (!file.size) {
      doc.error = "This file is empty. Choose another file.";
      doc.status = "error";
      doc.file = null;
      doc.data = null;
      renderStage1();
      return;
    }
    if (key === "inv" && !isPdf) {
      doc.error = "The commercial invoice must be a PDF in this prototype.";
      doc.status = "error";
      doc.file = null;
      doc.data = null;
      renderStage1();
      return;
    }
    if (key === "pl" && !isPdf && !isExcel) {
      doc.error = "Choose an Excel (.xlsx, .xls, .csv) or PDF packing list.";
      doc.status = "error";
      doc.file = null;
      doc.data = null;
      renderStage1();
      return;
    }

    s1.parseToken++;
    s1.parsing = false;
    doc.token++;
    if (doc.url) URL.revokeObjectURL(doc.url);
    doc.file = file;
    doc.url = URL.createObjectURL(file);
    doc.name = file.name;
    doc.data = null;
    doc.error = "";
    doc.status = "attached";
    doc.fileType = key === "inv" ? "pdf" : (isExcel ? "excel" : "pdf");

    // Replacing either document invalidates the previous paired extraction.
    var otherKey = key === "inv" ? "pl" : "inv";
    var other = DOCS[otherKey];
    other.token++;
    other.data = null;
    other.error = "";
    other.status = hasFile(other) ? "attached" : "none";

    if (key === "inv") {
      stage2State.tradeContext = null;
      stage2State.tradeContextConfirmed = false;
      stage2State.suggestedTradeContext = null;
      stage2State.tradeManual = false;
    }
    s1.workbook = null;
    s1.sheetName = "";
    s1.sheetRows = [];
    s1.mapping = [];
    s1.columns = [];
    s1.reviewAcknowledged = false; s1.totalsChoice = {};
    s1.screen = "upload";

    if (bothFilesAttached()) {
      await parseBothDocuments();
    } else {
      renderStage1();
    }
  }

  function applyWorkbookRows() {
    var result = parseExcelRows();
    DOCS.pl.data = result; DOCS.pl.status = "read"; DOCS.pl.fileType = "excel";
    s1.screen = "upload"; s1.reviewAcknowledged = false; s1.totalsChoice = {}; renderStage1();
  }

  function removeFile(key) {
    s1.parseToken++;
    s1.parsing = false;
    var doc = DOCS[key];
    doc.token++;
    if (doc.url) URL.revokeObjectURL(doc.url);
    doc.file = null;
    doc.url = "";
    doc.status = "none";
    doc.name = "";
    doc.error = "";
    doc.data = null;
    doc.fileType = key === "inv" ? "pdf" : null;

    // A parsed value is valid only as part of a paired read of both source documents.
    var otherKey = key === "inv" ? "pl" : "inv";
    var other = DOCS[otherKey];
    other.token++;
    other.data = null;
    other.error = "";
    other.status = hasFile(other) ? "attached" : "none";

    if (key === "inv") {
      stage2State.tradeContext = null;
      stage2State.tradeContextConfirmed = false;
      stage2State.suggestedTradeContext = null;
      stage2State.tradeManual = false;
    }
    s1.workbook = null;
    s1.sheetName = "";
    s1.sheetRows = [];
    s1.mapping = [];
    s1.columns = [];
    s1.reviewAcknowledged = false; s1.totalsChoice = {};
    s1.screen = "upload";
    renderStage1();
  }

  function showSource(key, pageNumber) {
    var doc = DOCS[key];
    if (!isRead(doc)) return;
    if (doc.fileType === "excel") {
      var rows = doc.data.workbook && doc.data.workbook.Sheets[s1.sheetName]
        ? window.XLSX.utils.sheet_to_json(doc.data.workbook.Sheets[s1.sheetName], { header: 1, defval: "", blankrows: false }) : [];
      $("#sourceTitle").textContent = doc.name;
      $("#sourceMeta").textContent = s1.sheetName + " · original worksheet values";
      $("#sourcePdf").hidden = true; $("#sourceText").textContent = rows.map(function (r) { return r.join(" | "); }).join("\n");
      $("#sourceDialog").showModal(); return;
    }
    var page = doc.data.pages && doc.data.pages.find(function (p) { return p.number === Number(pageNumber); });
    if (!page) return;
    $("#sourceTitle").textContent = doc.name;
    $("#sourceMeta").textContent = "Page " + page.number + " · PDF preview and extracted text stay in this browser.";
    $("#sourcePdf").hidden = false; $("#sourcePdf").src = doc.url + "#page=" + page.number;
    $("#sourcePdf").title = doc.name + ", page " + page.number; $("#sourceText").textContent = page.text || "No selectable text found.";
    $("#sourceDialog").showModal();
  }

    function setStage(stage) {
    $("#stage1").hidden = stage !== 1;
    $("#stage2").hidden = stage !== 2;
    $("#stage3").hidden = stage !== 3;
    $("#stage4").hidden = stage !== 4;
    if (stage === 2) renderStage2();
    if (stage === 3) renderStage3();
    if (stage === 4) renderStage4();
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function stage2Pill(kind, label) {
    return '<span class="pill ' + kind + '"><i></i>' + escapeHtml(label) + '</span>';
  }

  function stage2Source(key, page, filename) {
    if (!filename) return "";
    return '<button class="srclink" type="button" data-source="' + escapeHtml(key) + '" data-page="' + page + '">' + escapeHtml(filename) + ' · p.' + page + '</button>';
  }

  function selectStage2Options(selector, dataKey, value, suggested) {
    document.querySelectorAll(selector).forEach(function (button) {
      var selected = button.dataset[dataKey] === value;
      button.classList.toggle("selected", selected);
      button.classList.toggle("suggested", selected && !!suggested);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    });
  }

  function stage2Field(f, slug) {
    var field = f[slug];
    return field && field.value ? field : null;
  }
  function stage2SourceHtml(field) {
    if (!field) return "";
    if (field.source === "maker") return "Added by you";
    return '<button type="button" class="s2-src-link" data-source="inv" data-page="' + (field.page || 1) + '">Commercial invoice · p.' + (field.page || 1) + '</button>';
  }
  var S2_EDIT_ICON = '<svg class="s2n-edit-ic" viewBox="0 -960 960 960" aria-hidden="true"><path d="M180-180h44l472-471-44-44-472 471v44Zm-60 60v-128l575-574q8-8 19-12.5t23-4.5q11 0 22 4.5t20 12.5l44 44q9 9 13 20t4 22q0 11-4.5 22.5T823-694L248-120H120Zm659-617-41-41 41 41Zm-105 64-22-22 44 44-22-22Z"/></svg>';
  var S2_CONTEXT = {
    port: { name: "Port / ICD arrival", docs: "Bill of lading, bill of entry and delivery order apply." },
    oem: { name: "OEM factory dispatch", docs: "Shipping documents follow later." },
    domestic: { name: "Domestic", docs: "E-way bill and LR come at handoff." }
  };

  function renderStage2Invoice(invoice) {
    var f = invoice && invoice.fields ? invoice.fields : {};
    var inland = f.tradeType && /inland/i.test(f.tradeType.value || "");
    var inc = stage2Field(f, "incoterm"), place = stage2Field(f, "namedPlace");
    var termsValue = inc ? (inc.value + (place ? " " + place.value : "")) : "";
    var rows = [
      { slug: "seller", name: "Seller", value: (stage2Field(f, "seller") || {}).value, src: stage2Field(f, "seller") },
      { slug: "buyer", name: "Buyer", value: (stage2Field(f, "buyer") || {}).value, src: stage2Field(f, "buyer") },
      { slug: "trade-type", name: "Trade type", value: (stage2Field(f, "tradeType") || {}).value, src: stage2Field(f, "tradeType") },
      { slug: "incoterm", name: "Incoterm and place", value: termsValue, src: inc, notStated: inland && !inc }
    ];
    var read = isRead(DOCS.inv);
    var summary = $("#s2InvSummary");
    summary.hidden = read;
    summary.innerHTML = read ? "" : '<span>No invoice read yet. Go back to Cargo scope and upload the commercial invoice.</span><button type="button" class="s2n-textbtn" data-go-stage1>Back to Cargo scope</button>';
    $("#s2InvRows").innerHTML = rows.map(function (r) {
      var has = !!r.value;
      var source = has ? stage2SourceHtml(r.src)
        : (r.notStated ? '<span class="s2n-muted">Not stated on this invoice</span>'
          : '<button type="button" class="s2n-textbtn s2n-small" data-go-stage1>Upload the right document</button>');
      var pencil = read ? '<button type="button" class="s2n-icon-btn" data-update-field="' + r.slug + '" aria-label="' + (has ? "Update " : "Add ") + escapeHtml(r.name.toLowerCase()) + '" data-tip="' + (has ? "Update field" : "Add value") + '">' + S2_EDIT_ICON + '</button>' : '<span></span>';
      return '<div class="s2-inv-row" data-row="' + r.slug + '">' +
        '<div class="s2-inv-name">' + escapeHtml(r.name) + '</div>' +
        '<div class="s2-inv-value"><b class="' + (has ? "" : "missing") + '">' + (has ? escapeHtml(r.value) : (r.notStated ? "Not stated" : "Needs source")) + '</b></div>' +
        '<div class="s2-inv-source">' + source + '</div>' +
        '<div class="s2-inv-action">' + pencil + '</div></div>';
    }).join("");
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
    var text = "Stage 2 is complete. Continue to Planning documents.";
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
    $("#s2TrackBadge").innerHTML = "<i></i>" + (tendered ? "Tendered · repeat corridor" : "Standalone movement");
    $("#s2StandaloneHead").classList.toggle("selected-col", !tendered);
    $("#s2TenderedHead").classList.toggle("selected-col", tendered);
    document.querySelectorAll(".s2-impact-table tbody tr").forEach(function (row) {
      var cells = row.querySelectorAll("th, td");
      if (cells[1]) cells[1].classList.toggle("selected-col", !tendered);
      if (cells[2]) cells[2].classList.toggle("selected-col", tendered);
    });
    updateStage2Hint();
  }


  function goBack() {
    if (s1.screen === "worksheet") s1.screen = "upload";
    else if (s1.screen === "mapping") s1.screen = s1.workbook && s1.workbook.SheetNames.length > 1 ? "worksheet" : "upload";
    else if (s1.screen === "packages") s1.screen = DOCS.pl.fileType === "pdf" ? "upload" : "upload";
    else if (s1.screen === "totals") s1.screen = DOCS.pl.fileType === "pdf" && !(DOCS.pl.data && DOCS.pl.data.perPackage) ? "upload" : "packages";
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
        '<label class="s1-dimension-field">Breadth<input class="s1-inline-input" type="number" min="0.001" step="0.001" data-dim-field="width" placeholder="0.00"></label>' +
        '<label class="s1-dimension-field">Height<input class="s1-inline-input" type="number" min="0.001" step="0.001" data-dim-field="height" placeholder="0.00"></label>' +
      '</div>' +
      '<label class="s1-dimension-select">Unit for all three dimensions<select class="s1-inline-input" data-dim-unit><option value="m">Metres (m)</option><option value="cm">Centimetres (cm)</option><option value="mm">Millimetres (mm)</option></select></label>' +
      '<label class="s1-dimension-confirm"><input type="checkbox" data-dim-confirm><span>I confirm these dimensions apply to every package represented by this line or row.</span></label>' +
      '<div class="s1-dimension-footer"><button type="button" class="btn pri mini" data-save-dimensions>Save dimensions</button><button type="button" class="btn sec mini" data-cancel-dimensions>Cancel</button></div>' +
      '<p class="s1-muted">Values are stored in metres and marked as added by the Maker. For a grouped line, confirm the dimensions are the same for every package in that group.</p>' +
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
      showToast("Enter a positive length, breadth and height.");
      return;
    }
    var dimensions = { lengthM: length, widthM: width, heightM: height, source: "maker", appliesToGroup: true };
    if (DOCS.pl.data.type === "pdf" && !DOCS.pl.data.perPackage) row.dimensions = dimensions;
    else {
      row.lengthM = length; row.widthM = width; row.heightM = height; row.dimensionSource = "maker";
    }
    renderStage1();
    showToast("Dimensions added by the Maker. Original document values remain unchanged.");
  }

  var INCOTERM_CODES = ["EXW", "FCA", "FOB", "CFR", "CIF", "CPT", "CIP", "DAP", "DPU", "DDP"];
  function openInvoiceFieldEditor(field, button) {
    var def = FIELD_DEFS[field];
    var row = button.closest(".s1-value-row, .s2-inv-row");
    var cell = row && row.querySelector(".s1-field-value, .s2-inv-value");
    if (!def || !cell) return;
    var label = escapeHtml(def.label);
    var input = "";
    if (def.type === "select") {
      input = '<select class="s1-inline-input" data-field-input="main" aria-label="' + label + '"><option value="">Choose ' + label.toLowerCase() + '</option>' +
        def.options.map(function (o) { return '<option value="' + o + '">' + o + '</option>'; }).join("") + '</select>';
    } else if (def.type === "incoterm") {
      input = '<select class="s1-inline-input" data-field-input="main" aria-label="Incoterm"><option value="">Choose Incoterm</option>' +
        INCOTERM_CODES.map(function (o) { return '<option value="' + o + '">' + o + '</option>'; }).join("") + '</select>' +
        '<input class="s1-inline-input" type="text" data-field-input="place" placeholder="Named place, e.g. Mundra Port (optional)" aria-label="Named place">';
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
    cell.innerHTML = '<div class="s1-inline-edit">' + input +
      '<div class="s1-inline-edit-actions"><button type="button" class="btn pri mini" data-save-field="' + field + '">Save</button>' +
      '<button type="button" class="btn sec mini" data-cancel-field>Cancel</button></div>' +
      '<small class="s1-muted">Saved as added by the Maker. The document stays unchanged.</small></div>';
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
      if (!cur || cur.source !== "maker") return;
      if (def.type === "money") { set("currency", cur.currency); set("main", cur.number); }
      else if (def.type === "incoterm") { set("main", cur.value); if (f.namedPlace && f.namedPlace.source === "maker") set("place", f.namedPlace.value); }
      else set("main", cur.value);
    } else {
      var d = doc.data, v = d[def.key];
      if (!v || v.source !== "maker") return;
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
    var row = button.closest(".s1-value-row, .s2-inv-row");
    if (!def || !row) return;
    var doc = DOCS[def.doc];
    if (!isRead(doc)) return;
    function ctl(name) { var c = row.querySelector('[data-field-input="' + name + '"]'); return c ? String(c.value || "").trim() : ""; }
    var main = ctl("main");
    if (!main) { showToast("Enter a value or cancel the update."); return; }
    if (def.doc === "inv") {
      var f = doc.data.fields = doc.data.fields || {};
      var maker = function (value, extra) { var o = { value: value, source: "maker", page: null }; Object.keys(extra || {}).forEach(function (k) { o[k] = extra[k]; }); return o; };
      if (def.type === "hsn") {
        var digits = main.replace(/\D/g, "");
        if (digits.length < 4 || digits.length > 8) { showToast("An HSN code has 4 to 8 digits."); return; }
        f.hsnCode = maker(main);
      } else if (def.type === "incoterm") {
        f.incoterm = maker(main);
        var place = ctl("place");
        if (place) f.namedPlace = maker(place);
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
    refreshFieldCounts();
    renderStage1();
    if (!$("#stage2").hidden) renderStage2();
    showToast("Saved as added by the Maker.");
  }

  document.addEventListener("click", function (event) {
    var target = event.target;
    var pick = target.closest("[data-pick]");
    var remove = target.closest("[data-remove]");
    var askRemove = target.closest("[data-ask-remove]");
    var keepFile = target.closest("[data-keep]");
    var source = target.closest("[data-source]");
    var sheet = target.closest("[data-sheet]");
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
    if (pick) $("#f-" + pick.dataset.pick).click();
    if (askRemove) { removeAsk[askRemove.dataset.askRemove] = true; renderStage1(); var again = document.querySelector('[data-keep="' + askRemove.dataset.askRemove + '"]'); if (again) again.focus(); }
    if (keepFile) { delete removeAsk[keepFile.dataset.keep]; renderStage1(); }
    if (remove) { delete removeAsk[remove.dataset.remove]; removeFile(remove.dataset.remove); }
    if (source) showSource(source.dataset.source, source.dataset.page || 1);
    if (view) { s1.screen = view.dataset.openView; renderStage1(); }
    if (sheet) { prepareWorkbookMapping(s1.workbook.SheetNames[Number(sheet.dataset.sheet)]); renderStage1(); }
    if (context) { stage2State.tradeContext = context.dataset.context; stage2State.tradeContextConfirmed = true; stage2State.tradeManual = true; stage2State.tradeOpen = false; renderStage2(); }
    if (target.closest("#s2TradeChange")) { stage2State.tradeOpen = !stage2State.tradeOpen; renderStage2(); }
    if (target.closest("#s2CompareBtn")) {
      var cmp = $("#s2Compare"), btn = $("#s2CompareBtn"), willOpen = cmp.hidden;
      cmp.hidden = !willOpen; btn.setAttribute("aria-expanded", willOpen ? "true" : "false"); btn.classList.toggle("open", willOpen);
    }
    if (site) { stage2State.inspectionSite = site.dataset.site; renderStage2(); }
    if (movement) { stage2State.movementType = movement.dataset.movement; renderStage2(); }
    if (target.id === "s1Back") goBack();
    if (target.id === "close-source") $("#sourceDialog").close();
  });

  document.addEventListener("change", function (event) {
    var target = event.target;
    if (target.id === "f-inv" || target.id === "f-pl") {
      var key = target.id === "f-inv" ? "inv" : "pl";
      var file = target.files && target.files[0]; if (file) handleUpload(key, file); target.value = "";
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
    if (target.id === "s1ReviewTotals") { s1.reviewAcknowledged = target.checked; renderStage1(); }
  });

  document.addEventListener("input", function (event) {
    if (event.target.id === "s2SiteName") {
      stage2State.siteName = event.target.value;
      stage2State.sitePlace = null;
      updateStage2Hint();
      s2PlaceNotes();
      s2Suggest("start", event.target.value);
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
    if (action === "mapping") {
      openMappingOrRead(); return;
    } else if (action === "confirm-mapping") {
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
  });
  $("#s1Back").addEventListener("click", goBack);
  $("#back-stage1").addEventListener("click", function () { setStage(1); });
  $("#continue-stage3").addEventListener("click", function () { if (!$("#continue-stage3").disabled) setStage(3); });
  $("#draft").addEventListener("click", function () { showToast("Draft saving is not connected in this prototype yet."); });

  /* ===== Stage 3 · Planning documents (standalone, sample data) ===== */
  var S3_ICON = {
    doc: '<svg class="s3-svg" viewBox="0 -960 960 960" aria-hidden="true"><path d="M319-250h322v-60H319v60Zm0-170h322v-60H319v60ZM220-80q-24 0-42-18t-18-42v-680q0-24 18-42t42-18h361l219 219v521q0 24-18 42t-42 18H220Zm331-554v-186H220v680h520v-494H551ZM220-820v186-186 680-680Z"/></svg>',
    upfile: '<svg class="s3-svg" viewBox="0 -960 960 960" aria-hidden="true"><path d="M452-202h60v-201l82 82 42-42-156-152-154 154 42 42 84-84v201ZM220-80q-24 0-42-18t-18-42v-680q0-24 18-42t42-18h361l219 219v521q0 24-18 42t-42 18H220Zm331-554v-186H220v680h520v-494H551ZM220-820v186-186 680-680Z"/></svg>'
  };
  var S3_DOCS = [
    { key: "oem", name: "OEM drawing", purpose: "Gives the cargo centre of gravity.", short: "OEM drawing", required: true, match: /oem|drawing|outline/i },
    { key: "survey", name: "Route survey", purpose: "The main route document.", short: "route survey", required: true, match: /route|survey/i },
    { key: "stowage", name: "Stowage / loading plan", purpose: "How the cargo is placed and loaded.", short: "stowage plan", required: true, match: /stow|loading/i },
    { key: "lashing", name: "Lashing / securing plan", purpose: "How the cargo is tied down.", short: "lashing plan", required: true, match: /lash|secur/i },
    { key: "permit", name: "MoRTH permit", purpose: "Government approval to move this load. Needed before the route check.", short: "permit", required: true, match: /permit|morth/i }
  ];
  var s3State = {};
  var s3PickKey = "all";

  function s3Doc(key) { return S3_DOCS.filter(function (d) { return d.key === key; })[0]; }
  function s3Any() { return S3_DOCS.some(function (d) { return s3State[d.key]; }); }

  function s3Slot(file) {
    var hit = S3_DOCS.filter(function (d) { return d.match.test(file.name); })[0];
    return hit ? hit.key : null;
  }

  function s3ClearSlot(key) {
    var cur = s3State[key];
    if (cur && cur.url) URL.revokeObjectURL(cur.url);
    delete s3State[key];
  }

  function s3ReadFile(key, file) {
    s3ClearSlot(key);
    var token = Date.now() + Math.random();
    var entry = { status: "reading", name: file.name, url: URL.createObjectURL(file), text: "", note: "", token: token };
    s3State[key] = entry;
    renderStage3();
    file.arrayBuffer().then(function (buf) {
      var head = String.fromCharCode.apply(null, new Uint8Array(buf.slice(0, 5)));
      if (head !== "%PDF-") throw new Error("not-pdf");
      var lib = window.pdfjsLib;
      if (!lib || !lib.getDocument) return { text: "", viaName: true };
      try { lib.GlobalWorkerOptions.workerSrc = lib.GlobalWorkerOptions.workerSrc || "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js"; } catch (e) {}
      return lib.getDocument({ data: new Uint8Array(buf) }).promise.then(function (pdf) {
        return pdf.getPage(1).then(function (page) { return page.getTextContent(); }).then(function (tc) {
          return { text: tc.items.map(function (i) { return i.str; }).join(" ") };
        });
      }).catch(function () { return { text: "", viaName: true }; });
    }).then(function (res) {
      if (s3State[key] !== entry) return;
      entry.text = res.text || "";
      var noCg = false;
      if (key === "oem") {
        noCg = entry.text ? !/(CG|centre of gravity|center of gravity)[^0-9]{0,60}\d+(\.\d+)?\s*m/i.test(entry.text) : /no[-_ ]?cg/i.test(file.name);
      }
      if (noCg) { entry.status = "warn"; entry.note = "No centre of gravity is marked. The combined height stays at Cannot assess until it is."; }
      else entry.status = "read";
      renderStage3();
    }).catch(function () {
      if (s3State[key] !== entry) return;
      entry.status = "fail"; entry.note = "We could not read this file. Upload a clear PDF copy.";
      renderStage3();
    });
  }

  function s3AddFiles(files, targetKey) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    if (targetKey && targetKey !== "all") { s3ReadFile(targetKey, list[0]); return; }
    var skipped = [];
    list.forEach(function (f) {
      var k = s3Slot(f);
      if (k) s3ReadFile(k, f); else skipped.push(f.name);
    });
    if (skipped.length) showToast("We could not tell which document " + skipped.join(", ") + " is. Use Upload on the right row.");
  }

  function s3Pill(d, e) {
    if (!e) return d.required ? ["none", "Not added"] : ["none", "Optional"];
    if (e.status === "reading") return ["reading", "Reading"];
    if (e.status === "fail") return ["fail", "Could not read"];
    if (e.status === "warn") return ["warn", "No CG marked"];
    return ["read", "Read"];
  }

  function s3Row(d) {
    var e = s3State[d.key], p = s3Pill(d, e), second = d.purpose, third = "";
    if (e && e.status === "reading") third = "Reading " + e.name;
    else if (e && (e.status === "read" || e.status === "warn")) third = e.name + " · Page 1";
    if (e && (e.status === "fail" || e.status === "warn")) second = e.note;
    var actions = "";
    if (!e) actions = '<button type="button" class="btn sec s3-up" data-s3-pick="' + d.key + '">' + S3_ICON.upfile + 'Upload</button>';
    else if (e.status === "reading") actions = "";
    else {
      if (e.status !== "fail") actions += upIconBtn("view", "View " + d.short, 'data-s3-view="' + d.key + '"');
      actions += upIconBtn("swap", "Replace " + d.short, 'data-s3-pick="' + d.key + '"');
      actions += upIconBtn("trash", "Remove " + d.short, 'data-s3-remove="' + d.key + '"', "danger");
    }
    return '<div class="s3-row' + (e ? " has-" + e.status : "") + '" data-s3="' + d.key + '">' +
      '<span class="s3-ico">' + S3_ICON.doc + '</span>' +
      '<div class="s3-text"><b>' + escapeHtml(d.name) + '</b><span class="' + (e && (e.status === "fail" || e.status === "warn") ? "s3-note " + e.status : "") + '">' + escapeHtml(second) + '</span>' + (third ? '<small>' + escapeHtml(third) + '</small>' : "") + '</div>' +
      '<span class="s3-pill ' + p[0] + '"><i></i>' + p[1] + '</span>' +
      '<div class="s3-actions">' + actions + '</div></div>';
  }

  function s3Status() {
    var missing = [], failed = false, reading = false, warn = false;
    S3_DOCS.forEach(function (d) {
      var e = s3State[d.key];
      if (e && e.status === "reading") reading = true;
      if (e && e.status === "warn") warn = true;
      if (d.required) {
        if (!e) missing.push(d.short);
        else if (e.status === "fail") failed = true;
      }
    });
    var count = S3_DOCS.filter(function (d) { return s3State[d.key]; }).length;
    var hint, ok = false;
    if (!s3Any()) hint = "Add all five documents to continue. The route check opens when the permit is read.";
    else if (reading) hint = "Reading your documents…";
    else if (failed) hint = "Replace the file we could not read to continue.";
    else if (missing.length) hint = "Still needed: " + missing.join(", ") + ".";
    else {
      ok = true;
      if (warn) hint = "You can continue. Combined height stays at Cannot assess until the CG is marked.";
      else if (count === 5) hint = "All five documents are added. The permit is compared with the route survey next.";
      else hint = "You can continue.";
    }
    return { hint: hint, ok: ok };
  }

  function renderStage3() {
    var body = $("#s3Body");
    if (!s3Any()) {
      body.innerHTML = '<div class="s3-empty">' +
        '<div class="s3-drop" data-s3-drop>' +
          '<span class="s3-drop-tile">' + S3_ICON.upfile + '</span>' +
          '<h2>Add your planning documents</h2>' +
          '<p>Drop all the files here at once. We read each one, put it in the right place and keep its page as the source.</p>' +
          '<button type="button" class="btn pri s3-upload-btn" data-s3-pick="all">' + S3_ICON.upfile + 'Upload documents</button>' +
          '<small>or drag the files into this box</small>' +
        '</div>' +
        '<aside class="s3-what"><h2>What to add</h2><p>Five documents are needed. The route check opens when the permit is read.</p>' +
          S3_DOCS.map(function (d) {
            return '<div class="s3-what-item">' + S3_ICON.doc + '<div><b>' + escapeHtml(d.name) + '</b><span>' + escapeHtml(d.purpose) + '</span></div></div>';
          }).join("") +
        '</aside></div>';
    } else {
      body.innerHTML = '<section class="s2n-card s3-card">' +
        '<h2>Five planning documents</h2>' +
        '<p class="s2n-desc">Standalone move. The route survey and the MoRTH permit are compared on the next screen.</p>' +
        '<div class="s3-rows">' + S3_DOCS.map(s3Row).join("") + '</div>' +
        (s3State.permit && s3State.permit.status === "read" ? '<p class="s3-ok"><b>Permit added.</b> The route check compares the permit with the route survey. The e-way bill vehicle is compared at handoff.</p>' : "") +
        '<p class="s3-foot">Each document keeps its page as the source. Nothing here is approved yet. Sample data in this prototype.</p>' +
        '</section>' +
        '<section class="s2n-card s3-later"><h2>Comes later in this move</h2><p class="s2n-desc">Shown so you know it is expected. It is not linked or compared to anything yet.</p>' +
        '<div class="s3-later-row"><div><b>Crane, puller and trailer papers</b><span>Registration, fitness, insurance, load chart and operator licence.</span></div><em>Next step, 4B</em></div>' +
        '<div class="s3-later-row"><div><b>E-way bill, LR and challan</b><span>Compared with the permit vehicle once they are uploaded.</span></div><em>At handoff</em></div></section>';
    }
    var st = s3Status();
    $("#s3Hint").textContent = st.hint;
    $("#s3Continue").disabled = !st.ok;
  }

  $("#s3Body").addEventListener("click", function (event) {
    var pick = event.target.closest("[data-s3-pick]"), view = event.target.closest("[data-s3-view]"), rem = event.target.closest("[data-s3-remove]");
    if (pick) { s3PickKey = pick.dataset.s3Pick; var inp = $("#s3File"); inp.value = ""; inp.click(); return; }
    if (view) {
      var e = s3State[view.dataset.s3View], d = s3Doc(view.dataset.s3View);
      if (!e) return;
      $("#sourceTitle").textContent = d.name;
      $("#sourceMeta").textContent = "Page 1 · Sample document. The preview stays in this browser.";
      $("#sourcePdf").hidden = false; $("#sourcePdf").src = e.url + "#page=1"; $("#sourcePdf").title = d.name + ", page 1";
      $("#sourceText").textContent = e.text || "No selectable text found.";
      $("#sourceDialog").showModal();
      return;
    }
    if (rem) { var dd = s3Doc(rem.dataset.s3Remove); s3ClearSlot(rem.dataset.s3Remove); renderStage3(); showToast("Removed " + dd.short + "."); }
  });
  $("#s3File").addEventListener("change", function (event) { s3AddFiles(event.target.files, s3PickKey); });
  $("#s3Body").addEventListener("dragover", function (event) { var t = event.target.closest("[data-s3-drop],[data-s3]"); if (t) { event.preventDefault(); t.classList.add("over"); } });
  $("#s3Body").addEventListener("dragleave", function (event) { var t = event.target.closest("[data-s3-drop],[data-s3]"); if (t) t.classList.remove("over"); });
  $("#s3Body").addEventListener("drop", function (event) {
    var t = event.target.closest("[data-s3-drop],[data-s3]");
    if (!t) return;
    event.preventDefault(); t.classList.remove("over");
    s3AddFiles(event.dataTransfer && event.dataTransfer.files, t.dataset.s3 || "all");
  });
  $("#back-stage2").addEventListener("click", function () { setStage(2); });
  $("#s3Draft").addEventListener("click", function () { showToast("Draft saving is not connected in this prototype yet."); });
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
    A: { title: "4A · Route check", sub: "We read the route survey, place its points on the map and compare it with the permit you added.", back: "Back to planning documents", next: "Continue to vehicles and crew" },
    B: { title: "4B · Vehicles and crew", sub: "Crane, puller, trailer and driver papers in one place. We read them from Vahan, FASTag and Sarathi, or from what you upload.", back: "Back to route check", next: "Continue to weights and sizes" },
    C: { title: "4C · Weights and sizes", sub: "The values this inspection is checked against. Declared values are accepted as stated. Nothing is measured on site.", back: "Back to vehicles and crew", next: "Continue to inspection" }
  };
  var S4_HINT = {
    A: { differ: "You can continue. The Checker sees both values.", nopermit: "Add the permit in planning documents to continue.", agree: "Nothing here is approved yet." },
    B: { bad: "You can continue. The Checker sees both items.", empty: "You can add vehicles later. They are needed before the inspection.", clean: "Nothing here is approved yet." },
    C: { nocg: "You can continue. Combined CG stays Cannot assess.", cg: "Combined CG is calculated later. Nothing here is approved yet." }
  };
  var S4_SAMPLES = {
    A: [["differ", "Bridge differs"], ["agree", "Survey and permit agree"]],
    B: [["empty", "Nothing added"], ["bad", "Two papers need a person"], ["clean", "All papers valid"]],
    C: [["nocg", "CG missing"], ["cg", "CG from OEM drawing"]]
  };
  var s4 = { cur: "A", A: "nopermit", B: "empty", C: "nocg", touched: {}, puller: "MH46H1063", trailer: "MH06AQ7352", crane: "", err: {}, notes: {}, noteOpen: "" };

  function s4Defaults() {
    // A sample chip is only a preview. When the Stage 3 documents change, go back to what they say.
    var sig = (s3State.permit ? "p" : "-") + "|" + ((s3State.oem && s3State.oem.status) || "-");
    if (sig !== s4.sig) { s4.touched = {}; s4.sig = sig; }
    if (!s4.touched.A) s4.A = s3State.permit ? "differ" : "nopermit";
    if (!s4.touched.C) { var o = s3State.oem; s4.C = (o && o.status === "read") ? "cg" : "nocg"; }
  }
  function s4Tone(step) {
    var v = s4[step];
    return { differ: "warn", nopermit: "none", agree: "ok", bad: "warn", empty: "none", clean: "ok", nocg: "bad", cg: "warn" }[v];
  }
  function s4St(kind, label) { return '<span class="s4-st ' + kind + '"><i></i>' + escapeHtml(label) + '</span>'; }
  function s4Li(name, detail, kind, label) {
    return '<div class="s4-li"><div class="s4-li-t"><b>' + escapeHtml(name) + '</b>' + (detail ? '<span>' + escapeHtml(detail) + '</span>' : "") + '</div>' + (kind ? s4St(kind, label) : "") + '</div>';
  }
  function s4Sec(title, sub) { return '<div class="s4-sec-h"><h2>' + escapeHtml(title) + '</h2>' + (sub ? '<p>' + escapeHtml(sub) + '</p>' : "") + '</div>'; }
  function s4Block(title, sub, rowsHtml) { return '<section class="s4-block">' + s4Sec(title, sub) + '<div class="s4-list">' + rowsHtml + '</div></section>'; }

  function s4Band(kind, title, text, action) {
    var ic = kind === "ok" ? "ok" : (kind === "bad" ? "bad" : "warn");
    return '<div class="s4-band ' + kind + '"><div class="s4-band-h">' + s4Icon(ic, 18) + '<b>' + escapeHtml(title) + '</b></div>' +
      (text ? '<p>' + escapeHtml(text) + '</p>' : "") + (action || "") + '</div>';
  }
  function s4NoteBand(key, kind, title, text) {
    var saved = s4.notes[key], open = s4.noteOpen === key, body;
    if (open) {
      body = '<label class="s4-note-l" for="s4n-' + key + '">Note for the Checker</label>' +
        '<textarea id="s4n-' + key + '" class="s4-note" rows="3" placeholder="Say what you know about this difference.">' + escapeHtml(saved || "") + '</textarea>' +
        '<div class="s4-band-act"><button type="button" class="btn pri s4-small" data-s4-save="' + key + '">Save note</button><button type="button" class="btn sec s4-small" data-s4-cancel="1">Cancel</button></div>';
    } else if (saved) {
      body = '<p class="s4-saved"><b>Note saved for the Checker.</b> ' + escapeHtml(saved) + '</p><div class="s4-band-act"><button type="button" class="btn sec s4-small" data-s4-note="' + key + '">Edit note</button></div>';
    } else {
      body = '<div class="s4-band-act"><button type="button" class="btn sec s4-small" data-s4-note="' + key + '">Add a note for the Checker</button></div>';
    }
    return s4Band(kind, title, text, body);
  }
  function s4Act(label, attr) { return '<div class="s4-band-act"><button type="button" class="btn sec s4-small" ' + attr + '>' + escapeHtml(label) + '</button></div>'; }

  function s4Tabs() {
    var h = '<div class="s4-seg" role="tablist" aria-label="Stage 4 steps">';
    [["A", "Route check"], ["B", "Vehicles and crew"], ["C", "Weights and sizes"]].forEach(function (t) {
      var tone = s4Tone(t[0]), ic = tone === "none" ? "" : s4Icon(tone, 16);
      h += '<button type="button" role="tab" class="s4-tab" aria-selected="' + (s4.cur === t[0]) + '" data-s4-tab="' + t[0] + '">' + t[1] + ic + '</button>';
    });
    h += '<span class="s4-tab dis" role="tab" aria-disabled="true" aria-selected="false">Tendered only<small>Not used</small></span></div>';
    return h;
  }

  function s4Samples() {
    var step = s4.cur;
    return '<div class="s4-sample"><span>Sample data. Preview a state:</span>' + S4_SAMPLES[step].map(function (o) {
      return '<button type="button" data-s4-sample="' + o[0] + '" aria-pressed="' + (s4[step] === o[0]) + '">' + escapeHtml(o[1]) + '</button>';
    }).join("") + '</div>';
  }

  function s4ViewA() {
    var v = s4.A, left, right, nm = s4Names();
    var kpis = '<div class="s4-kpis"><div><b>312 km</b><span>Distance · survey</span></div><div><b>5.6 m</b><span>Lowest clearance · survey</span></div><div><b>Whole route</b><span>Overhead lines · lift needed</span></div><div><b>3</b><span>Toll plazas · FASTag</span></div></div>';
    var rows, sub;
    if (v === "nopermit") {
      sub = "The permit is needed first. Add it in planning documents.";
      rows = s4Li("Route survey", nm.start + " to " + nm.end + " · p.4", "ok", "Read") +
        s4Li("MoRTH permit", "Needed before this check.", "none", "Not added");
    } else {
      var same = v === "agree";
      sub = same ? "Added in planning documents, so we compared it with the survey. 2 match · 1 checked at inspection · 1 for the owner to confirm." : "Added in planning documents, so we compared it with the survey. 1 matches · 1 differs · 1 checked at inspection · 1 for the owner to confirm.";
      rows = s4Li("Height", "Permit allows 5.48 m (p.1) · loaded height is measured at the inspection", "neutral", "Checked at inspection") +
        s4Li("Route length", "Permit covers the national highway only: 296 km (p.1) · survey 312 km (p.4). The rest is not national highway.", "ok", "Explained") +
        s4Li("Overhead lines", "Survey says shutdown or lift needed, km 190 to 205 (p.4)", "warn", "Owner to confirm") +
        (same ? s4Li("Bridges", "Within the permit conditions · permit p.1, survey p.12", "ok", "Matches")
              : s4Li("Bridges", "Permit allows spans under 50 m (p.1) · survey lists a 64 m bridge (p.12)", "bad", "Differs · see both"));
    }
    var permitBtn = v === "nopermit" ? s4Act("Add the permit", 'data-s4-goto="3"') : "";
    left = kpis + '<section class="s4-block">' + s4Sec("Route survey and permit", sub) + '<div class="s4-list">' + rows + '</div>' + permitBtn + '</section>' +
      '<section class="s4-block">' + s4Sec("Route map", s4Points().custom ? "Start and destination are the addresses you picked in Stage 2." : "Sample route. Pick the start and destination in Stage 2 to show them here.") +
      '<div class="s4-map" id="s4MapHost" role="img" aria-label="Sample route map"><svg viewBox="0 0 500 200" preserveAspectRatio="none" aria-hidden="true"><path d="M30 160 C120 150 150 60 250 90 S400 40 470 36" fill="none" stroke="#1026e5" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 8"/><circle cx="30" cy="160" r="6" fill="#17693a"/><circle cx="470" cy="36" r="6" fill="#a3221b"/></svg><span>Map · sample route</span></div><p class="s4-quiet" id="s4MapNote" aria-live="polite"></p></section>';
    var need;
    if (v === "differ") need = s4Sec("Needs a person", "1 item") + s4NoteBand("bridges", "bad", "Bridge span differs", "The permit allows spans under 50 m. The survey lists a 64 m bridge (p.12). We show both and do not pick one.");
    else if (v === "agree") need = s4Sec("Needs a person") + s4Band("ok", "Nothing to fix here", "Nothing on this screen is approved yet.", "");
    else need = s4Sec("Needs a person") + '<p class="s4-quiet">Nothing to fix. There is no permit to compare yet.</p>';
    var stops = s4Block("Stops along the route", s4Points().custom ? "Start and end are your Stage 2 addresses. The points between are sample survey data." : "31 points read · 2 need attention",
      s4Li("km 0 · Start · " + nm.start, "Loading point · Route survey p.9", "", "") +
      s4Li("km 7.8 · Underpass · Karelibaug", "Height 5.6 m · traffic to be regulated · p.20", "warn", "Check") +
      s4Li("km 112 · Toll plaza · Bharuch", "Toll permission needed · p.36", "", "") +
      s4Li("km 190 · Overhead lines", "Shutdown or lift needed · km 190 to 205 · p.4", "warn", "Check") +
      s4Li("km 312 · End · " + nm.end, "Unloading point · p.39", "", ""));
    right = '<section class="s4-block s4-need">' + need + '</section>' + stops;
    return [left, right];
  }

  function s4ViewB() {
    var v = s4.B, left, right, pu = s4.puller || "MH46H1063", trl = s4.trailer || "MH06AQ7352";
    var crew = s4Block("Crew", "", s4Li("Driver and crane operator licences", "Checked on Sarathi with the driver\u2019s consent. We keep the licence status, not personal details.", "none", "Before dispatch"));
    if (v === "empty") {
      var e = s4.err;
      var f = function (id, label, ph, val) {
        return '<div class="s4-field"><label for="' + id + '">' + label + '</label><input id="' + id + '" type="text" autocomplete="off" spellcheck="false" placeholder="' + ph + '" value="' + escapeHtml(val) + '"' + (e[id] ? ' aria-invalid="true" aria-describedby="' + id + 'E"' : "") + '>' + (e[id] ? '<small class="s4-err" id="' + id + 'E">' + escapeHtml(e[id]) + '</small>' : "") + '</div>';
      };
      left = '<section class="s4-block">' + s4Sec("Add vehicle numbers", "We read the papers from Vahan. You do not need to upload RC or fitness copies.") +
        f("s4Puller", "Puller registration number", "e.g. MH46H1063", s4.puller === "MH46H1063" && !s4.entered ? "" : s4.puller) +
        f("s4Trailer", "Trailer registration number", "e.g. MH06AQ7352", s4.trailer === "MH06AQ7352" && !s4.entered ? "" : s4.trailer) +
        f("s4Crane", "Crane registration number · optional", "e.g. GJ03HE7659", s4.crane) +
        '<div class="s4-band-act"><button type="button" class="btn pri s4-small" data-s4-vahan="1">Check on Vahan</button></div></section>' +
        s4Block("Documents to add", "Vahan does not hold these, so add them here. You can add them later.",
          ["Crane load chart|Shows what each crane can lift at each radius. One per crane.", "Crane operator certificate|One per crane operator.", "Trailer configuration|Axle lines, axle load declaration, saddles and stoppers."].map(function (d) {
            var a = d.split("|");
            return '<div class="s4-li"><div class="s4-li-t"><b>' + a[0] + '</b><span>' + a[1] + '</span></div><button type="button" class="btn sec s4-small" data-s4-toast="Adding documents is not connected in this prototype yet.">Add document</button></div>';
          }).join("")) + crew;
      right = s4Block("What we check", "", s4Li("Vahan", "Registration, fitness, insurance, road tax, pollution certificate and weights for each vehicle.", "", "") +
        s4Li("FASTag", "Tag status and vehicle class for the puller.", "", "") +
        s4Li("Sarathi", "Driver and crane operator licence, with the driver\u2019s consent.", "", "") +
        s4Li("Your documents", "Crane load chart, operator certificate and trailer configuration. These are the only papers you add.", "", ""));
    } else {
      var ok = v === "clean";
      var crn = s4.crane || "GJ03HE7659";
      var asset = function (title, reg, rows) { return '<section class="s4-asset"><div class="s4-asset-h"><b>' + escapeHtml(title) + '</b><span>' + escapeHtml(reg) + '</span></div><div class="s4-list">' + rows.map(function (r) { return s4Li(r[0], r[1], r[2], r[3]); }).join("") + '</div></section>'; };
      var craneRows = [["RC and insurance", "Vahan", "ok", "Valid"], ["Fitness", "Vahan", "ok", "Valid"], ["Load chart", "Your upload", "ok", "Read"], ["Operator licence", "Sarathi, with consent", "ok", "Valid"]];
      var pullerRows = [["RC and insurance", "Vahan", "ok", "Valid"],
        ok ? ["Fitness", "Vahan · valid until 14 Mar 2027", "ok", "Valid"] : ["Fitness", "Vahan · expired on 06 Jul 2026", "bad", "Expired"],
        ["Driver licence", "Sarathi, with consent", "ok", "Valid"], ["FASTag", "FASTag · tag active, commercial class", "ok", "Linked"]];
      var trailerRows = [ok ? ["RC and insurance", "Vahan", "ok", "Valid"] : ["RC and insurance", "Vahan · insurance not found", "warn", "Needs source"],
        ["Fitness", "Vahan", "ok", "Valid"], ["Axle and weight declaration", "Your upload", "ok", "Read"], ["Saddles and stoppers", "Your upload", "ok", "Read"]];
      left = '<div class="s4-assets">' + asset("Loading crane (P01)", "MH04LH3544", craneRows) + asset("Unloading crane (P02)", crn, craneRows) + asset("Puller", pu, pullerRows) + asset("Trailer", trl, trailerRows) + '</div>' + crew;
      right = '<section class="s4-block s4-need">' + (ok ? s4Sec("Needs a person") + s4Band("ok", "Nothing to fix here", "Nothing on this screen is approved yet.", "") :
        s4Sec("Needs a person", "2 items") + s4Band("bad", "Puller fitness expired", "The puller cannot be used for this move until renewed papers are added.", s4Act("Add renewed papers", 'data-s4-toast="Adding papers is not connected in this prototype yet."')) +
        s4Band("warn", "Trailer insurance not found", "Add the policy copy. We read the dates from it.", s4Act("Add the policy", 'data-s4-toast="Adding papers is not connected in this prototype yet."'))) + '</section>' +
        s4Block("What these papers are used for later", "",
          s4Li("4C · Weights and sizes", "Crane capacity and trailer axle data feed the lift and axle-load values.", "", "") +
          s4Li("5 · Inspection", "The surveyor checks the registration plates on site against these records.", "", "") +
          s4Li("6 · Handoff", "The puller number is compared with the e-way bill, LR and permit vehicle, once those are uploaded.", "", ""));
    }
    right += '<div class="s4-aside"><b>Not decided here</b><p>Release is decided in Stage 5. This step only records what each paper says.</p></div>';
    return [left, right];
  }

  function s4VRow(name, detail, vals, srcs, kind, label, missing) {
    var v = vals.map(escapeHtml).join("<br>"), s = srcs.map(escapeHtml).join("<br>");
    return '<div class="s4-vr"><div class="s4-li-t"><b>' + escapeHtml(name) + '</b>' + (detail ? '<span>' + escapeHtml(detail) + '</span>' : "") + '</div>' +
      '<div class="s4-vr-v' + (missing ? " miss" : "") + '">' + v + '</div><div class="s4-vr-s">' + s + '</div>' + s4St(kind, label) + '</div>';
  }
  function s4Group(title, summary, rows) { return '<section class="s4-block"><div class="s4-grp-h"><b>' + escapeHtml(title) + '</b><span>' + escapeHtml(summary) + '</span></div><div class="s4-list">' + rows + '</div></section>'; }

  function s4ViewC() {
    var nocg = s4.C === "nocg";
    // Every row: [name, detail, values, sources, kind, label, group-state]. Counts are worked out from these rows.
    var cargo = [
      ["Car length \u00d7 width \u00d7 height", "Width: two pages disagree", ["7.2 \u00d7 3.4 \u00d7 3.9 m", "7.2 \u00d7 3.2 \u00d7 3.9 m"], ["OEM drawing p.1", "Lashing plan p.2"], "bad", "Conflict", "conflict"],
      ["Cargo weight", "Declared at setup", ["62,000 kg"], ["Stowage plan p.2 and OEM drawing p.1 agree"], "ok", "Verified", "verified"],
      nocg ? ["Cargo CG (length, height)", "From the OEM drawing only", ["Needs source"], ["OEM drawing \u00b7 CG not marked"], "bad", "Missing \u00b7 Hold", "missing", true]
           : ["Cargo CG (length, height)", "From the OEM drawing only", ["1.85 m height"], ["OEM drawing p.1"], "ok", "Verified", "verified"]
    ];
    var lifting = [
      ["Crane capacity at radius", "Capacity against the lift weight", ["90 t \u2265 62 t"], ["Load chart (4B) \u00b7 stowage plan p.4"], "warn", "Provisional", "provisional"],
      ["Two-crane load share", "Share and allowed tolerance", ["65 % \u00b7 limit \u00b1 106 mm"], ["Stowage plan p.6"], "warn", "Provisional", "provisional"]
    ];
    var vehicle = [
      ["Trailer", "Hydraulic axles", ["Goldhofer THP/SL"], ["Stowage plan p.2"], "warn", "Provisional", "provisional"],
      ["Axle lines", "", ["8 lines"], ["Trailer axle declaration (4B)"], "warn", "Provisional", "provisional"],
      ["Trailer weight", "Two pages disagree", ["26 t", "26.4 t"], ["Stowage plan p.2", "Lashing plan p.2"], "bad", "Conflict", "conflict"],
      ["Loaded height", "Cargo height and saddle height", ["\u2014"], ["Needs the saddle height"], "warn", "Missing", "missing", true],
      nocg ? ["Combined CG height", "Cargo and trailer together", ["\u2014"], ["Needs the cargo CG first"], "neutral", "Cannot assess", "missing", true]
           : ["Combined CG height", "Cargo and trailer together", ["\u2014"], ["Calculated later from the cargo CG and trailer"], "info", "Calculated later", "later", true]
    ];
    var securing = [
      ["Lashing points", "Planned securing", ["Front and rear chain points"], ["Lashing plan p.2"], "warn", "Provisional", "provisional"],
      ["Wheel seated in saddle", "", ["Required"], ["Stowage plan p.5"], "warn", "Provisional", "provisional"]
    ];
    var all = cargo.concat(lifting, vehicle, securing), n = { verified: 0, provisional: 0, conflict: 0, missing: 0 };
    all.forEach(function (r) { if (n[r[6]] != null) n[r[6]]++; });
    var group = function (title, rows) {
      var c = rows.filter(function (r) { return r[6] === "conflict"; }).length;
      return s4Group(title, rows.length + " values" + (c ? " \u00b7 " + c + " conflict" : ""), rows.map(function (r) { return s4VRow(r[0], r[1], r[2], r[3], r[4], r[5], r[7]); }).join(""));
    };
    var counts = '<div class="s4-kpis s4-counts"><div class="v"><b>' + n.verified + '</b><span>Verified</span></div><div class="p"><b>' + n.provisional + '</b><span>Provisional</span></div><div class="c"><b>' + n.conflict + '</b><span>Conflicts</span></div><div class="m"><b>' + n.missing + '</b><span>Missing</span></div></div>';
    var head = '<div>' + s4Sec("Values this inspection is checked against", all.length + " values. The stowage plan is still \u2018For approval\u2019, so its values stay Provisional until it is approved.") + '</div>' + counts +
      (nocg ? s4Band("bad", "Engineering Hold", "Stays on until the OEM sends the cargo CG. The Hold is shown in Stage 5 and blocks release there. This screen never releases anything.", "") :
              '<p class="s4-quiet">Release is decided in Stage 5. This screen never releases anything.</p>');
    var need = s4Sec("Needs a person", nocg ? "3 items" : "2 items") +
      s4NoteBand("width", "bad", "Width differs", "OEM drawing says 3.4 m (p.1). Lashing plan says 3.2 m (p.2). We show both and do not pick one.") +
      s4NoteBand("tweight", "bad", "Trailer weight differs", "Stowage plan says 26 t (p.2). Lashing plan says 26.4 t (p.2). We show both and do not pick one.") +
      (nocg ? s4Band("warn", "Cargo CG needs a source", "No OEM drawing with a CG marked. Add the drawing so the combined CG can be calculated.", s4Act("Add the OEM drawing", 'data-s4-goto="3"')) : "");
    var safety = s4Block("Safety checks", "Run on the platform once their inputs are complete.",
      s4Li("Sideways stability", "Needs the combined CG height", nocg ? "neutral" : "info", nocg ? "Cannot assess" : "Calculated later") +
      s4Li("Forward and braking", "Needs the lashing plan and trailer weight", "info", "Calculated later") +
      s4Li("Hold-down", "Needs the lashing plan", "info", "Calculated later") +
      s4Li("Combined weight", "Cargo, trailer and puller, against the permit weight", "info", "Calculated later") +
      s4Li("Width on each stretch", "Cargo width against the lane status on the route", "info", "Calculated later"));
    return [head + group("Cargo", cargo) + group("Lifting", lifting) + group("Vehicle", vehicle) + group("Securing", securing), '<section class="s4-block s4-need">' + need + '</section>' + safety +
      '<div class="s4-aside"><b>Conflicts are shown, not averaged</b><p>Where two pages give different values, we keep both and show where each came from.</p></div>'];
  }

  /* Stage 2 · Leg details: pick an address from Google Maps (Places API New).
     If the key or the Places API is not available, the fields stay plain text boxes. */
  var S2_PLACE = {
    start: { input: "#s2SiteName", list: "#s2StartList", note: "#s2StartNote", state: "sitePlace", text: "siteName" },
    dest: { input: "#s2Destination", list: "#s2DestList", note: "#s2DestNote", state: "destPlace", text: "destination" }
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
        return lib.AutocompleteSuggestion.fetchAutocompleteSuggestions({ input: q, sessionToken: s2p.token, includedRegionCodes: ["in"] });
      }).then(function (res) {
        if (mine !== s2p.seq) return;
        s2p.down = false;
        var c = S2_PLACE[which], list = $(c.list);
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
    updateStage2Hint(); s2PlaceNotes();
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
    var which = event.target.id === "s2SiteName" ? "start" : (event.target.id === "s2Destination" ? "dest" : null);
    if (!which || !s2p.items.length || s2p.which !== which) return;
    if (event.key === "ArrowDown") { event.preventDefault(); s2Highlight((s2p.active + 1) % s2p.items.length); }
    else if (event.key === "ArrowUp") { event.preventDefault(); s2Highlight((s2p.active - 1 + s2p.items.length) % s2p.items.length); }
    else if (event.key === "Enter" && s2p.active >= 0) { event.preventDefault(); s2Pick(which, s2p.active); }
    else if (event.key === "Escape") { s2CloseList(); }
  });
  document.addEventListener("focusout", function (event) {
    if (event.target.id === "s2SiteName" || event.target.id === "s2Destination") setTimeout(s2CloseList, 120);
  });

  /* Google Maps for 4A. The key comes from /api/maps-config (Vercel environment), never from the repo. */
  var gm = { script: null, promise: null, failed: false, el: null, map: null };
  var S4_SAMPLE = {
    start: { lat: 22.3072, lng: 73.1812, title: "Start · Vadodara depot", color: "#17693a" },
    check: { lat: 22.3195, lng: 73.2000, title: "Underpass · Karelibaug (check)", color: "#b26a00" },
    end: { lat: 22.4707, lng: 70.0577, title: "End · Jamnagar port", color: "#a3221b" }
  };
  function s4Short(t, fallback) {
    var v = String(t || "").trim();
    return v ? v.split(",")[0].trim() : fallback;
  }
  // Start and destination come from Stage 2 (Leg details). Until they are picked, the sample route is used.
  function s4Names() {
    return { start: s4Short(stage2State.siteName, "Vadodara depot"), end: s4Short(stage2State.destination, "Jamnagar port") };
  }
  function s4Points() {
    var sp = stage2State.sitePlace, dp = stage2State.destPlace;
    var hasS = sp && sp.lat != null, hasD = dp && dp.lat != null;
    if (!hasS && !hasD) return { custom: false, pts: [S4_SAMPLE.start, S4_SAMPLE.check, S4_SAMPLE.end], sig: "sample" };
    var pts = [];
    if (hasS) pts.push({ lat: sp.lat, lng: sp.lng, title: "Start · " + s4Short(sp.text, "Start"), color: "#17693a" });
    if (hasD) pts.push({ lat: dp.lat, lng: dp.lng, title: "End · " + s4Short(dp.text, "Destination"), color: "#a3221b" });
    return { custom: true, pts: pts, sig: pts.map(function (q) { return q.lat + "," + q.lng; }).join("|") };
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
  function s4Draw() {
    var info = s4Points();
    gm.sig = info.sig;
    (gm.overlays || []).forEach(function (o) { o.setMap(null); });
    gm.overlays = [];
    s4MapNote("");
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
        map: gm.map, path: path, strokeColor: "#1026e5", strokeOpacity: dashed ? 0 : 0.9, strokeWeight: 4,
        icons: dashed ? [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 1, scale: 3 }, offset: "0", repeat: "14px" }] : null
      }));
    };
    var viaDirections = function () {
      return new google.maps.DirectionsService().route({ origin: first, destination: last, travelMode: google.maps.TravelMode.DRIVING }).then(function (res) {
        var leg = res.routes[0].legs && res.routes[0].legs[0];
        line(res.routes[0].overview_path, false);
        if (leg && leg.distance && gm.sig === sig && info.custom) s4MapNote("Google road distance: " + Math.round(leg.distance.value / 1000) + " km. Compare it with the survey distance above.");
      });
    };
    var viaRoutes = function () {
      var R = google.maps.routes && google.maps.routes.Route;
      if (!R || !R.computeRoutes) return Promise.reject(new Error("no routes lib"));
      return R.computeRoutes({ origin: first, destination: last, travelMode: "DRIVING", fields: ["path", "distanceMeters"] }).then(function (res) {
        var r = res.routes && res.routes[0];
        if (!r || !r.path) throw new Error("no route");
        line(r.path, false);
        if (r.distanceMeters && gm.sig === sig && info.custom) s4MapNote("Google road distance: " + Math.round(r.distanceMeters / 1000) + " km. Compare it with the survey distance above.");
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
      center: { lat: 22.4, lng: 71.6 }, zoom: 7, mapTypeControl: false, streetViewControl: false,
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
      else if (gm.note) s4MapNote(gm.note);
      return;
    }
    s4LoadMaps().then(function () {
      var h = $("#s4MapHost");
      if (!h || gm.el) return;
      return s4BuildMap().then(s4HideFallback);
    }).catch(function () { gm.failed = true; s4MapFallback(); });
  }

  function renderStage4() {
    s4Defaults();
    var step = s4.cur, cfg = S4_STEPS[step];
    $("#s4Title").textContent = cfg.title;
    $("#s4Sub").textContent = cfg.sub;
    $("#s4BackLabel").textContent = cfg.back;
    $("#s4Continue").textContent = cfg.next;
    $("#s4Continue").disabled = step === "A" && s4.A === "nopermit";
    $("#s4Hint").textContent = S4_HINT[step][s4[step]];
    var cols = step === "A" ? s4ViewA() : (step === "B" ? s4ViewB() : s4ViewC());
    $("#s4Body").innerHTML = '<div class="s4-panel"><div class="s4-tabs-row">' + s4Tabs() + '</div><div class="s4-cols"><div class="s4-left">' + cols[0] + '</div><div class="s4-right">' + cols[1] + '</div></div></div>' + s4Samples() +
      '<p class="s4-foot">Sample data in this prototype. Vahan, Sarathi and the route survey are not connected.</p>';
    if (step === "A") s4InitMap();
  }
  function s4Go(step) { s4.cur = step; s4.noteOpen = ""; renderStage4(); window.scrollTo({ top: 0, behavior: "auto" }); }

  $("#s4Body").addEventListener("click", function (event) {
    var t = event.target.closest("[data-s4-tab],[data-s4-sample],[data-s4-note],[data-s4-save],[data-s4-cancel],[data-s4-goto],[data-s4-toast],[data-s4-vahan]");
    if (!t) return;
    if (t.dataset.s4Tab) { s4Go(t.dataset.s4Tab); return; }
    if (t.dataset.s4Sample) { s4[s4.cur] = t.dataset.s4Sample; s4.touched[s4.cur] = true; s4.noteOpen = ""; s4.err = {}; renderStage4(); return; }
    if (t.dataset.s4Note) { s4.noteOpen = t.dataset.s4Note; renderStage4(); var ta = document.getElementById("s4n-" + t.dataset.s4Note); if (ta) ta.focus(); return; }
    if (t.dataset.s4Save) {
      var box = document.getElementById("s4n-" + t.dataset.s4Save), txt = box ? box.value.trim() : "";
      if (txt) s4.notes[t.dataset.s4Save] = txt; else delete s4.notes[t.dataset.s4Save];
      s4.noteOpen = ""; renderStage4(); if (txt) showToast("Note saved for the Checker."); return;
    }
    if (t.dataset.s4Cancel) { s4.noteOpen = ""; renderStage4(); return; }
    if (t.dataset.s4Goto) { setStage(Number(t.dataset.s4Goto)); return; }
    if (t.dataset.s4Toast) { showToast(t.dataset.s4Toast); return; }
    if (t.dataset.s4Vahan) {
      var norm = function (id) { return ($("#" + id).value || "").toUpperCase().replace(/[\s-]/g, ""); };
      var p = norm("s4Puller"), tr = norm("s4Trailer"), cr = norm("s4Crane"), re = /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}$/, err = {};
      if (!p) err.s4Puller = "Enter the puller number."; else if (!re.test(p)) err.s4Puller = "Check the number. Example: MH46H1063.";
      if (!tr) err.s4Trailer = "Enter the trailer number."; else if (!re.test(tr)) err.s4Trailer = "Check the number. Example: MH06AQ7352.";
      if (cr && !re.test(cr)) err.s4Crane = "Check the number. Example: GJ03HE7659.";
      s4.puller = p || s4.puller; s4.trailer = tr || s4.trailer; s4.crane = cr; s4.entered = true;
      if (Object.keys(err).length) { s4.err = err; s4.puller = p; s4.trailer = tr; renderStage4(); var first = document.getElementById(Object.keys(err)[0]); if (first) first.focus(); return; }
      s4.err = {}; s4.B = "bad"; s4.touched.B = true; renderStage4(); showToast("Sample result. Vahan is not connected in this prototype.");
    }
  });
  $("#s4Back").addEventListener("click", function () { if (s4.cur === "A") setStage(3); else s4Go(s4.cur === "B" ? "A" : "B"); });
  $("#s4Continue").addEventListener("click", function () {
    if (s4.cur === "A") s4Go("B"); else if (s4.cur === "B") s4Go("C");
    else showToast("Stage 5 · Inspection and release is the next module.");
  });
  $("#s4Draft").addEventListener("click", function () { showToast("Draft saving is not connected in this prototype yet."); });

  var contentEl = $("#s1Content");
  ["dragenter","dragover"].forEach(function (name) {
    contentEl.addEventListener(name, function (event) { var d = event.target.closest("[data-doc]"); if (d) { event.preventDefault(); d.classList.add("over"); } });
  });
  ["dragleave","drop"].forEach(function (name) {
    contentEl.addEventListener(name, function (event) { var d = event.target.closest("[data-doc]"); if (d) { event.preventDefault(); d.classList.remove("over"); } });
  });
  contentEl.addEventListener("drop", function (event) {
    var d = event.target.closest("[data-doc]"), file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (d && file) handleUpload(d.dataset.doc, file);
  });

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

  renderStage1();
})();
