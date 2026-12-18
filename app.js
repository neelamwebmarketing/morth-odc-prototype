(function () {
  "use strict";

  var $ = function (selector, root) { return (root || document).querySelector(selector); };
  var DOCS = {
    inv: { id: "inv", label: "Commercial invoice", short: "Invoice", add: "Add the commercial invoice", should: "Should show: cargo, cargo value and HSN code.", status: "none", name: "", error: "", data: null, url: "", token: 0 },
    pl: { id: "pl", label: "Packing list", short: "Packing list", add: "Add the packing list", should: "Should show: packages, size and gross weight.", status: "none", name: "", error: "", data: null, url: "", token: 0 }
  };
  var selectedGrossSource = null;
  var draftGrossSource = null;
  var draftReason = "";
  var toastTimer = null;
  var stage2State = { tradeContext: null, tradeContextConfirmed: false, suggestedTradeContext: null, inspectionSite: null, siteDetail: "", movementType: "standalone" };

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
  function bothRead() { return isRead(DOCS.inv) && isRead(DOCS.pl); }
  function anyAdded() { return DOCS.inv.status !== "none" || DOCS.pl.status !== "none"; }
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

  async function readPdf(file) {
    if (!window.pdfjsLib) throw new Error("The PDF reader could not load. Check your internet connection and try again.");
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    var bytes = new Uint8Array(await file.arrayBuffer());
    var loadingTask = window.pdfjsLib.getDocument({ data: bytes });
    var pdf = await loadingTask.promise;
    var pages = [];
    var totalTextChars = 0;

    for (var pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      var page = await pdf.getPage(pageNumber);
      var content = await page.getTextContent();
      var lines = groupTextItems(content.items || []);
      var text = lines.join("\n");
      totalTextChars += text.replace(/\s/g, "").length;
      var positionedItems = (content.items || []).filter(function (item) {
        return item && typeof item.str === "string" && item.str.trim();
      }).map(function (item) {
        return {
          text: item.str.trim(),
          x: Number(item.transform && item.transform[4] || 0),
          y: Number(item.transform && item.transform[5] || 0),
          width: Number(item.width || 0)
        };
      });
      pages.push({ number: pageNumber, lines: lines, text: text, items: positionedItems });
    }

    if (!totalTextChars) {
      throw new Error("We couldn't find selectable text in this PDF. It may be a scanned document. OCR is not enabled yet.");
    }

    return { pages: pages, pageCount: pdf.numPages, fullText: pages.map(function (p) { return p.text; }).join("\n\n") };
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

  function field(value, source, status) {
    if (!value) return null;
    return {
      value: value.value,
      number: value.number,
      page: value.page,
      source: source,
      status: status || "extracted"
    };
  }

  function getField(type, key) {
    var doc = DOCS[type];
    if (!isRead(doc)) return null;
    var value = doc.data[key];
    if (!value) return null;
    return field(value, type);
  }

  function sourceButton(fieldData, labelOverride) {
    if (!fieldData) return "";
    var doc = DOCS[fieldData.source];
    var label = labelOverride || ((doc ? doc.name : "Source") + " · p." + fieldData.page);
    return '<button class="srclink" type="button" data-source="' + escapeHtml(fieldData.source) + '" data-page="' + fieldData.page + '">' + escapeHtml(label) + '</button>';
  }

  function statusPill(kind, label) {
    return '<span class="pill ' + kind + '"><i></i>' + escapeHtml(label) + '</span>';
  }

  function makeRow(label, helper, value, sourceHtml, statusHtml, extraClass) {
    return '<div class="rw' + (extraClass ? " " + extraClass : "") + '">' +
      '<div class="k"><b>' + escapeHtml(label) + '</b><small>' + escapeHtml(helper) + '</small></div>' +
      '<div class="v' + (value ? "" : " miss") + '">' + (value ? escapeHtml(value) : "Not found in uploaded documents") + '</div>' +
      '<div class="src">' + (sourceHtml || "") + '</div>' +
      '<div>' + (statusHtml || statusPill("miss", "Not found")) + '</div></div>';
  }

  function rowsData() {
    var inv = DOCS.inv.data;
    var pl = DOCS.pl.data;
    var rows = [];

    var cargo = isRead(DOCS.inv) && inv.cargoDescription
      ? { value: inv.cargoDescription, page: inv.items[0] ? inv.items[0].page : 1, source: "inv" }
      : null;
    rows.push(makeRow("Cargo", "Goods listed on the invoice", cargo && cargo.value, cargo && sourceButton(cargo), cargo && statusPill("extracted", "Extracted")));

    var cargoValue = isRead(DOCS.inv) ? field(inv.cargoValue, "inv") : null;
    rows.push(makeRow("Cargo value", "Declared commercial value", cargoValue && cargoValue.value, cargoValue && sourceButton(cargoValue), cargoValue && statusPill("extracted", "Extracted")));

    var hsn = isRead(DOCS.inv) ? field(inv.hsnCode, "inv") : (isRead(DOCS.pl) ? field(pl.hsnCode, "pl") : null);
    rows.push(makeRow("HSN code", "Customs classification", hsn && hsn.value, hsn && sourceButton(hsn), hsn && statusPill("extracted", "Extracted")));

    var invoicePackages = isRead(DOCS.inv) ? field(inv.packageCount, "inv") : null;
    var packingPackages = isRead(DOCS.pl) ? field(pl.packageCount, "pl") : null;
    var packageValue = packingPackages || invoicePackages;
    var packageSources = [invoicePackages, packingPackages].filter(Boolean);
    var packageStatus = packageSources.length === 2
      ? (invoicePackages.number === packingPackages.number ? statusPill("matched", "Matches") : statusPill("conf", "Conflict"))
      : (packageValue ? statusPill("extracted", "Extracted") : null);
    rows.push(makeRow("Packages", "Package count declared in documents", packageValue && packageValue.value,
      packageSources.map(function (item) { return sourceButton(item); }).join(" · "), packageStatus));

    var dimensions = isRead(DOCS.pl) ? field(pl.dimensions, "pl") : (isRead(DOCS.inv) ? field(inv.dimensions, "inv") : null);
    rows.push(makeRow("Size", "Length × width × height", dimensions && dimensions.value, dimensions && sourceButton(dimensions), dimensions && statusPill("extracted", "Extracted")));

    var volume = isRead(DOCS.pl) ? field(pl.volume, "pl") : null;
    rows.push(makeRow("Volume", "Declared in the packing list", volume && volume.value, volume && sourceButton(volume), volume && statusPill("declared", "Declared")));

    var invoiceGross = isRead(DOCS.inv) ? field(inv.grossWeight, "inv") : null;
    var packingGross = isRead(DOCS.pl) ? field(pl.grossWeight, "pl") : null;
    var gross = packingGross || invoiceGross;
    var grossSources = [invoiceGross, packingGross].filter(Boolean);
    var grossStatus = null;
    if (grossSources.length === 2) {
      if (Math.abs(invoiceGross.number - packingGross.number) > 0.001) {
        grossStatus = statusPill("conf", "Conflict");
        gross = { value: invoiceGross.value + " or " + packingGross.value, page: invoiceGross.page, source: "inv" };
      } else {
        grossStatus = statusPill("matched", "Matches");
      }
    } else if (gross) {
      grossStatus = statusPill("extracted", "Extracted");
    }
    if (selectedGrossSource && grossSources.length === 2) {
      gross = selectedGrossSource === "inv" ? invoiceGross : packingGross;
      grossStatus = statusPill("selected", "Maker selected");
    }
    var grossSourceHtml = grossSources.map(function (item) { return sourceButton(item); }).join(" · ");
    rows.push(makeRow("Gross weight", "Declared, not measured on site", gross && gross.value, grossSourceHtml, grossStatus, grossStatus && grossStatus.indexOf("Conflict") > -1 ? "open" : ""));

    return rows.join("");
  }

  function conflictPanel() {
    if (!conflictOpen()) return "";
    var a = field(DOCS.inv.data.grossWeight, "inv");
    var b = field(DOCS.pl.data.grossWeight, "pl");
    return '<div class="choose"><h4>Gross weight differs between documents</h4>' +
      '<p>Choose which source value to carry forward and explain why. Both original values remain available for review.</p>' +
      '<label class="opt"><input type="radio" name="gross-source" value="inv"' + (draftGrossSource === "inv" ? " checked" : "") + '><span>' + escapeHtml(a.value) + ' · Commercial invoice, page ' + a.page + '</span></label>' +
      '<label class="opt"><input type="radio" name="gross-source" value="pl"' + (draftGrossSource === "pl" ? " checked" : "") + '><span>' + escapeHtml(b.value) + ' · Packing list, page ' + b.page + '</span></label>' +
      '<label class="fld" for="gross-reason">Reason <i class="req" aria-hidden="true">*</i></label>' +
      '<input id="gross-reason" type="text" autocomplete="off" placeholder="Explain why this source is being used" value="' + escapeHtml(draftReason) + '">' +
      '<small>Required for this prototype. Confirm the final conflict-resolution rule with the stakeholder.</small>' +
      '<button class="btn dis" id="confirm-gross" type="button"' + (draftGrossSource && draftReason.trim() ? "" : " disabled") + '>Use selected value</button></div>';
  }

  function renderRows() {
    var rows = rowsData();
    var wrapper = $("#rows");
    wrapper.innerHTML = rows + conflictPanel();
  }

  function renderDocuments() {
    var html = "";
    ["inv", "pl"].forEach(function (key) {
      var doc = DOCS[key];
      var tile = "";
      var actions = "";
      if (doc.status === "none") {
        tile = '<button class="drop" type="button" data-pick="' + key + '" data-doc="' + key + '">' +
          '<span class="upload-icon" aria-hidden="true">↥</span><span class="t"><b>' + escapeHtml(doc.add) + '</b><small>PDF with selectable text · browse or drop here</small></span></button>';
      } else {
        var detail = "";
        var tileClass = "";
        if (doc.status === "reading") { detail = '<span class="spinner" aria-hidden="true"></span>Reading PDF text…'; tileClass = "reading"; }
        else if (doc.status === "read") { detail = "Read · " + doc.data.fieldCount + " values found across " + doc.data.pageCount + " page(s)"; tileClass = "success"; }
        else { detail = escapeHtml(doc.error); tileClass = "error"; }
        tile = '<div class="tile ' + tileClass + '" data-doc="' + key + '"><span class="file-icon" aria-hidden="true">PDF</span>' +
          '<span class="t"><b title="' + escapeHtml(doc.name) + '">' + escapeHtml(doc.name) + '</b><small>' + escapeHtml(doc.label) + '</small><small class="doc-detail">' + detail + '</small></span></div>';
        actions = '<div class="acts">' +
          (doc.status === "read" ? '<button class="link" type="button" data-source="' + key + '" data-page="1">View text</button>' : "") +
          (doc.status === "error" ? '<button class="link" type="button" data-pick="' + key + '">Choose another file</button>' : "") +
          '<button class="link" type="button" data-remove="' + key + '">Remove</button></div>';
      }
      html += '<div class="slot">' + tile + (doc.status === "none" ? '<p class="should">' + escapeHtml(doc.should) + '</p>' : actions) + '</div>';
    });
    $("#docs").innerHTML = html;
  }

  function countExtractedFields() {
    var count = 0;
    ["inv", "pl"].forEach(function (key) {
      if (!isRead(DOCS[key])) return;
      var data = DOCS[key].data;
      ["cargoDescription", "cargoValue", "hsnCode", "packageCount", "grossWeight", "netWeight", "volume", "dimensions"].forEach(function (fieldName) {
        if (data[fieldName]) count++;
      });
    });
    return count;
  }

  function toDoItems() {
    var items = [];
    ["inv", "pl"].forEach(function (key) {
      var doc = DOCS[key];
      if (doc.status === "none") items.push(doc.add);
      if (doc.status === "error") items.push("Replace " + doc.short.toLowerCase() + ": " + doc.error);
    });
    if (conflictOpen()) items.push("Review the gross-weight difference between the invoice and packing list.");
    return items;
  }

  function renderRightRail() {
    var items = toDoItems();
    var html = '<h3 class="amber"><i></i>To do · ' + items.length + '</h3>';
    if (!items.length) html += '<p>Both documents have been read. Check the extracted values before continuing.</p>';
    items.forEach(function (item) { html += '<p class="todo">' + escapeHtml(item) + '</p>'; });
    $("#needs").innerHTML = html;
    $("#startHere").hidden = anyAdded();
    return items.length;
  }

  function render() {
    renderDocuments();
    renderRows();
    var todoCount = renderRightRail();
    var awaiting = ["inv", "pl"].filter(function (key) { return DOCS[key].status === "none" || DOCS[key].status === "error"; }).length;
    var review = (conflictOpen() ? 1 : 0) + ["inv", "pl"].filter(function (key) { return DOCS[key].status === "error"; }).length;
    $("#cVer").textContent = countExtractedFields();
    $("#cRev").textContent = review;
    $("#chipRev").classList.toggle("r", review > 0);
    $("#cWait").textContent = awaiting;
    $("#cWaitL").textContent = awaiting === 1 ? "awaiting document" : "awaiting documents";
    $("#reader").classList.toggle("on", anyAdded());
    $("#reader").textContent = "Local PDF reader";
    $("#scopeSub").textContent = anyAdded() ? "Values are extracted from the uploaded PDFs. Check each source before continuing." : "Values appear here as documents are read";
    $("#hint").textContent = bothRead()
      ? (conflictOpen() ? "Resolve the gross-weight difference to continue." : "Check the extracted values before continuing.")
      : "Add both documents to continue.";
    $("#go").disabled = !bothRead() || conflictOpen();
    return todoCount;
  }

  async function handleUpload(key, file) {
    var doc = DOCS[key];
    doc.token++;
    var token = doc.token;
    if (key === "inv") {
      stage2State.tradeContext = null;
      stage2State.tradeContextConfirmed = false;
      stage2State.suggestedTradeContext = null;
    }
    if (doc.url) URL.revokeObjectURL(doc.url);
    doc.url = URL.createObjectURL(file);
    doc.name = file.name;
    doc.data = null;
    selectedGrossSource = null;
    draftGrossSource = null;
    draftReason = "";

    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
      doc.status = "error";
      doc.error = "This version reads PDFs only. Add a PDF document.";
      render();
      return;
    }
    if (!file.size) {
      doc.status = "error";
      doc.error = "This file is empty. Choose another PDF.";
      render();
      return;
    }

    doc.status = "reading";
    doc.error = "";
    render();

    try {
      var raw = await readPdf(file);
      if (doc.token !== token) return;
      var parsed = parseDocument(key, raw);
      parsed.pages = raw.pages;
      parsed.pageCount = raw.pageCount;
      parsed.fieldCount = [
        parsed.cargoDescription, parsed.cargoValue, parsed.hsnCode,
        parsed.packageCount, parsed.grossWeight, parsed.netWeight,
        parsed.volume, parsed.dimensions
      ].filter(Boolean).length;

      if (parsed.fieldCount === 0) {
        throw new Error("We read the PDF text, but couldn't identify the expected fields. This document layout needs a mapping rule.");
      }
      doc.data = parsed;
      doc.status = "read";
      render();
    } catch (error) {
      if (doc.token !== token) return;
      doc.status = "error";
      doc.error = error && error.message ? error.message : "We couldn't read this PDF. Choose another file.";
      render();
    }
  }

  function removeFile(key) {
    var doc = DOCS[key];
    doc.token++;
    if (key === "inv") {
      stage2State.tradeContext = null;
      stage2State.tradeContextConfirmed = false;
      stage2State.suggestedTradeContext = null;
    }
    if (doc.url) URL.revokeObjectURL(doc.url);
    doc.url = "";
    doc.status = "none";
    doc.name = "";
    doc.error = "";
    doc.data = null;
    selectedGrossSource = null;
    draftGrossSource = null;
    draftReason = "";
    $("#f-" + key).value = "";
    render();
  }

  function showSource(key, pageNumber) {
    var doc = DOCS[key];
    if (!isRead(doc)) return;
    var page = doc.data.pages.find(function (item) { return item.number === Number(pageNumber); });
    if (!page) return;
    $("#sourceTitle").textContent = doc.name;
    $("#sourceMeta").textContent = "Page " + page.number + " · PDF preview and text extraction stay in this browser.";
    $("#sourcePdf").src = doc.url + "#page=" + page.number;
    $("#sourcePdf").title = doc.name + ", page " + page.number;
    $("#sourceText").textContent = page.text || "No selectable text found on this page.";
    var dialog = $("#sourceDialog");
    if (dialog && typeof dialog.showModal === "function") dialog.showModal();
    else showToast("Page " + page.number + " source text is available in the document.");
  }

  document.addEventListener("click", function (event) {
    var pick = event.target.closest("[data-pick]");
    var remove = event.target.closest("[data-remove]");
    var source = event.target.closest("[data-source]");
    var contextButton = event.target.closest("[data-context]");
    var siteButton = event.target.closest("[data-site]");
    var movementButton = event.target.closest("[data-movement]");

    if (pick) $("#f-" + pick.dataset.pick).click();
    if (remove) removeFile(remove.dataset.remove);
    if (source) showSource(source.dataset.source, source.dataset.page || 1);

    if (contextButton) {
      stage2State.tradeContext = contextButton.dataset.context;
      stage2State.tradeContextConfirmed = true;
      renderStage2();
    }
    if (siteButton) {
      stage2State.inspectionSite = siteButton.dataset.site;
      renderStage2();
    }
    if (movementButton) {
      stage2State.movementType = movementButton.dataset.movement;
      renderStage2();
    }

    if (event.target.id === "confirm-gross" && draftGrossSource && draftReason.trim()) {
      selectedGrossSource = draftGrossSource;
      render();
    }
    if (event.target.id === "close-source") $("#sourceDialog").close();
  });
  ["inv", "pl"].forEach(function (key) {
    $("#f-" + key).addEventListener("change", function (event) {
      var file = event.target.files && event.target.files[0];
      if (file) handleUpload(key, file);
      event.target.value = "";
    });
  });

  document.addEventListener("change", function (event) {
    if (event.target.name === "gross-source") {
      draftGrossSource = event.target.value;
      var button = $("#confirm-gross");
      if (button) button.disabled = !(draftGrossSource && draftReason.trim());
    }
  });
  document.addEventListener("input", function (event) {
    if (event.target.id === "s2SiteName") {
      stage2State.siteDetail = event.target.value;
      var todo = [];
      if (!stage2State.tradeContextConfirmed) todo.push("Choose and confirm the trade context.");
      if (!stage2State.inspectionSite) todo.push("Choose the inspection site type.");
      if (!stage2State.siteDetail.trim()) todo.push("Enter the site name or leg.");
      $("#s2Todo").textContent = todo.length ? todo.join(" ") : "Required choices are complete.";
      $("#s2Hint").textContent = todo.length ? todo.join(" ") : "Stage 2 is complete. Continue to Planning documents.";
      $("#continue-stage3").disabled = todo.length > 0;
    }
    if (event.target.id === "gross-reason") {
      draftReason = event.target.value;
      var button = $("#confirm-gross");
      if (button) button.disabled = !(draftGrossSource && draftReason.trim());
    }
  });

  var docsElement = $("#docs");
  ["dragenter", "dragover"].forEach(function (name) {
    docsElement.addEventListener(name, function (event) {
      var target = event.target.closest(".drop");
      if (target) { event.preventDefault(); target.classList.add("over"); }
    });
  });
  ["dragleave", "drop"].forEach(function (name) {
    docsElement.addEventListener(name, function (event) {
      var target = event.target.closest(".drop");
      if (target) { event.preventDefault(); target.classList.remove("over"); }
    });
  });
  docsElement.addEventListener("drop", function (event) {
    var target = event.target.closest(".drop");
    var file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (target && file) handleUpload(target.dataset.doc, file);
  });

  $("#sourceDialog").addEventListener("click", function (event) {
    if (event.target === $("#sourceDialog")) $("#sourceDialog").close();
  });

  window.addEventListener("beforeunload", function () {
    ["inv", "pl"].forEach(function (key) {
      if (DOCS[key].url) URL.revokeObjectURL(DOCS[key].url);
    });
  });

  function setStage(stage) {
    $("#stage1").hidden = stage !== 1;
    $("#stage2").hidden = stage !== 2;
    if (stage === 2) renderStage2();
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

  function renderStage2() {
    var invoice = isRead(DOCS.inv) ? DOCS.inv.data : null;
    var meta = invoice && invoice.meta ? invoice.meta : {};

    if (!stage2State.suggestedTradeContext && meta.incoterms && /CIF|CFR|CIP|DAP|DPU|DDP/i.test(meta.incoterms)) {
      stage2State.suggestedTradeContext = "port";
    }
    var shownTrade = stage2State.tradeContext || stage2State.suggestedTradeContext;
    document.querySelectorAll("[data-context]").forEach(function (button) {
      var selected = button.dataset.context === shownTrade;
      button.classList.toggle("selected", selected);
      button.classList.toggle("suggested", selected && !stage2State.tradeContextConfirmed);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    });

    if (stage2State.tradeContextConfirmed) {
      $("#s2TradeSupport").textContent = "Trade context selected by the Maker.";
      $("#s2TradeRequired").textContent = "Selected";
      $("#s2TradeRequired").classList.add("confirmed");
    } else if (shownTrade) {
      $("#s2TradeSupport").textContent = "Suggested from the invoice terms. Select this option to confirm it, or choose another.";
      $("#s2TradeRequired").textContent = "Confirm";
      $("#s2TradeRequired").classList.remove("confirmed");
    } else {
      $("#s2TradeSupport").textContent = "Select the commercial context that applies to this movement.";
      $("#s2TradeRequired").textContent = "Required";
      $("#s2TradeRequired").classList.remove("confirmed");
    }

    document.querySelectorAll("[data-site]").forEach(function (button) {
      var selected = button.dataset.site === stage2State.inspectionSite;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    });
    $("#s2SiteName").value = stage2State.siteDetail || "";
    $("#s2SiteSupport").textContent = stage2State.inspectionSite
      ? "Enter the specific site name and leg, where applicable."
      : "Choose where the surveyor will attend, then enter the specific site or leg.";

    document.querySelectorAll("[data-movement]").forEach(function (button) {
      var selected = button.dataset.movement === stage2State.movementType;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    });

    var tendered = stage2State.movementType === "tendered";
    $("#s2TrackBadge").textContent = tendered ? "Tendered movement" : "Standalone movement";
    $("#stage1TrackBadge").textContent = tendered ? "Tendered" : "Standalone";
    $("#s2SidebarMovement").textContent = tendered ? "Tendered · repeat corridor" : "Standalone movement";
    $("#s2SidebarPermit").textContent = tendered
      ? "MoRTH permit · one per movement at Stage 6"
      : "MoRTH permit · required at Stage 3";
    $("#s2RegisterNav").hidden = !tendered;

    $("#s2StandaloneHead").classList.toggle("selected-col", !tendered);
    $("#s2TenderedHead").classList.toggle("selected-col", tendered);
    document.querySelectorAll(".s2-impact-table tbody tr").forEach(function (row) {
      var cells = row.querySelectorAll("th, td");
      if (cells[1]) cells[1].classList.toggle("selected-col", !tendered);
      if (cells[2]) cells[2].classList.toggle("selected-col", tendered);
    });

    var todos = [];
    if (!stage2State.tradeContextConfirmed) todos.push("Choose and confirm the trade context.");
    if (!stage2State.inspectionSite) todos.push("Choose the inspection site type.");
    if (!stage2State.siteDetail.trim()) todos.push("Enter the site name or leg.");
    $("#s2Todo").textContent = todos.length ? todos.join(" ") : "Required choices are complete.";
    $("#s2Hint").textContent = todos.length ? todos.join(" ") : "Stage 2 is complete. Continue to Planning documents.";
    $("#continue-stage3").disabled = todos.length > 0;
  }

  $("#go").addEventListener("click", function () {
    if ($("#go").disabled) return;
    setStage(2);
  });
  $("#back-stage1").addEventListener("click", function () {
    setStage(1);
  });
  $("#continue-stage3").addEventListener("click", function () {
    if ($("#continue-stage3").disabled) return;
    showToast("Stage 2 choices are ready. Stage 3 · Planning documents will be the next module.");
  });

  $("#draft").addEventListener("click", function () {
    showToast("Draft saving is not connected in this prototype yet.");
  });

  render();
})();