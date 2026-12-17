(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var READ_MS = 2000;

  // Sample values, labelled as sample on screen. Nothing is read from the files.
  var SAMPLE = {
    inv: { cargo: 'Concentrator · mineral processing', cargoValue: '₹ 4.20 Cr', hsn: '8474 20', gross: '106.5 t' },
    pl: { packages: '1 · skid-mounted', size: '9.8 × 4.6 × 4.1 m', gross: '107 t', volume: '184.8 m³' }
  };

  var DOCS = {
    inv: { id: 'inv', label: 'Commercial invoice', short: 'invoice', pick: 'Upload invoice', st: 'none', name: '', err: '', token: 0 },
    pl: { id: 'pl', label: 'Packing list', short: 'packing list', pick: 'Upload packing list', st: 'none', name: '', err: '', token: 0 }
  };
  var choice = null;      // 'pl' | 'inv' once the Maker has chosen the gross weight
  var draftPick = null;   // radio selected but not yet confirmed
  var draftWhy = '';
  var toastT;

  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function toast(m) { var t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(function () { t.hidden = true; }, 3200); }
  function isRead(d) { return d.st === 'read'; }
  function bothRead() { return isRead(DOCS.inv) && isRead(DOCS.pl); }
  function anyRead() { return isRead(DOCS.inv) || isRead(DOCS.pl); }
  function anyAdded() { return DOCS.inv.st === 'reading' || DOCS.pl.st === 'reading' || anyRead(); }

  // ---- table rows --------------------------------------------------------
  function pill(cls, label) { return { cls: cls, label: label }; }
  function rowsData() {
    var inv = DOCS.inv, pl = DOCS.pl;
    function fromInv(key, o) {
      if (isRead(inv)) return { v: SAMPLE.inv[key], src: 'Invoice p.1', p: pill('ver', 'Verified') };
      if (inv.st === 'reading') return { v: 'Reading…', src: 'Invoice', p: pill('rd', 'Reading'), busy: true };
      return { v: 'Needs source', src: 'From the invoice', p: pill('nc', 'Not checked'), miss: true };
    }
    function fromPl(key) {
      if (isRead(pl)) return { v: SAMPLE.pl[key], src: 'Packing list p.1', p: pill('ver', 'Verified') };
      if (pl.st === 'reading') return { v: 'Reading…', src: 'Packing list', p: pill('rd', 'Reading'), busy: true };
      return { v: 'Needs source', src: 'From the packing list', p: pill('nc', 'Not checked'), miss: true };
    }
    var cargo = fromInv('cargo'), value = fromInv('cargoValue'), hsn = fromInv('hsn');
    var packages = fromPl('packages'), size = fromPl('size');
    var volume = isRead(pl)
      ? { v: SAMPLE.pl.volume, src: 'Calculated from packing list', p: pill('ver', 'Verified') }
      : { v: 'Calculated later', src: 'From the size', p: pill('calc', 'Calculated later'), calc: true };
    var gross, grossHelp = 'From the documents';
    if (bothRead()) {
      if (choice) {
        gross = { v: SAMPLE[choice].gross, src: 'Packing list p.1 · Invoice p.1', p: pill('ver', 'Verified') };
        grossHelp = 'You chose this one. Both values stay on record.';
      } else {
        gross = { v: SAMPLE.pl.gross + ' / ' + SAMPLE.inv.gross, src: 'Packing list p.1 · Invoice p.1', p: pill('conf', 'Conflict') };
        grossHelp = 'Two documents disagree';
      }
    } else if (isRead(inv)) {
      gross = { v: SAMPLE.inv.gross, src: 'Invoice p.1 only', p: pill('prov', 'Provisional') };
      grossHelp = 'Not compared yet · needs the packing list';
    } else if (isRead(pl)) {
      gross = { v: SAMPLE.pl.gross, src: 'Packing list p.1 only', p: pill('prov', 'Provisional') };
      grossHelp = 'Not compared yet · needs the invoice';
    } else {
      gross = { v: 'Needs source', src: 'From the packing list and invoice', p: pill('nc', 'Not checked'), miss: true };
    }
    return [
      ['Cargo', 'Description on the invoice', cargo],
      ['Packages', 'Count and type', packages],
      ['Size (L × W × H)', 'Declared, not measured on site', size],
      ['Gross weight', grossHelp, gross],
      ['Volume', 'Length × width × height', volume],
      ['Cargo value', 'As declared', value],
      ['HSN code', 'Checked again against the e-way bill at Stage 6', hsn]
    ];
  }
  function renderRows() {
    var data = rowsData(), ver = 0, html = '';
    data.forEach(function (r) {
      var d = r[2];
      if (d.p.cls === 'ver') ver++;
      html += '<div class="row"><div class="k"><b>' + esc(r[0]) + '</b><small>' + esc(r[1]) + '</small></div>' +
        '<div class="v' + (d.miss || d.calc ? ' miss' : '') + (d.busy ? ' busy' : '') + '">' + esc(d.v) + '</div>' +
        '<div class="src">' + esc(d.src) + '</div>' +
        '<span class="pill ' + d.p.cls + '"><i></i>' + esc(d.p.label) + '</span></div>';
    });
    $('#rows').innerHTML = html;
    return ver;
  }

  // ---- documents ---------------------------------------------------------
  var ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/></svg>';
  function renderDocs() {
    var html = '';
    ['inv', 'pl'].forEach(function (k) {
      var d = DOCS[k];
      if (d.st === 'none') {
        html += '<div class="drop" data-doc="' + k + '"><div>' + ICON +
          '<div class="t"><b>' + d.label + '</b><small>PDF, JPG or PNG · drag here or browse</small></div>' +
          '<button class="btn sec" type="button" data-pick="' + k + '">' + d.pick + '</button></div></div>';
      } else if (d.st === 'reading') {
        html += '<div class="drop has" data-doc="' + k + '"><div>' + ICON +
          '<div class="t"><b>' + esc(d.name) + '</b><small class="rd-t"><span class="spin" aria-hidden="true"></span>Reading the document…</small></div>' +
          '<button class="link" type="button" data-remove="' + k + '">Remove</button></div></div>';
      } else if (d.st === 'read') {
        html += '<div class="drop has" data-doc="' + k + '"><div>' + ICON +
          '<div class="t"><b>' + esc(d.name) + '</b><small class="ok-t">Read automatically · ' + d.label + ' p.1</small></div>' +
          '<button class="link" type="button" data-remove="' + k + '">Remove</button></div></div>';
      } else {
        html += '<div class="drop err" data-doc="' + k + '"><div>' + ICON +
          '<div class="t"><b>' + esc(d.name) + '</b><small class="er-t">' + esc(d.err) + '</small></div>' +
          '<button class="btn sec" type="button" data-pick="' + k + '">Choose another file</button>' +
          '<button class="link" type="button" data-remove="' + k + '">Remove</button></div></div>';
      }
    });
    $('#docs').innerHTML = html;
  }

  // ---- right column ------------------------------------------------------
  function stepText(d, n) {
    if (d.st === 'none') return n + ' · Upload the ' + (d.id === 'inv' ? 'commercial invoice' : 'packing list') + '.';
    if (d.st === 'reading') return n + ' · ' + d.label + ' added. Reading it now.';
    if (d.st === 'read') return n + ' · ' + d.label + ' added and read.';
    var nm = d.id === 'inv' ? 'commercial invoice' : 'packing list';
    return n + ' · ' + (d.kind === 'type' ? 'Add the ' + nm + ' as a PDF, JPG or PNG.' : 'Add the ' + nm + ' again.');
  }
  function renderSteps() {
    var html = '';
    [[DOCS.inv, 1], [DOCS.pl, 2]].forEach(function (a) { html += '<li><span>' + a[1] + '</span>' + esc(stepText(a[0], a[1]).replace(/^\d · /, '')) + '</li>'; });
    html += '<li><span>3</span>Check each value against the page it came from.</li>';
    $('#steps').innerHTML = html;
  }
  function conflictOpen() { return bothRead() && !choice; }
  function errors() { return ['inv', 'pl'].filter(function (k) { return DOCS[k].st === 'error'; }); }
  function renderNeeds() {
    var errs = errors(), n = errs.length + (conflictOpen() ? 1 : 0), html = '<h2>Needs you · ' + n + '</h2>';
    if (n === 0) {
      if (choice) html += '<p class="sub">Nothing left to decide. You chose ' + esc(SAMPLE[choice].gross) + ' for gross weight. Both values stay on record.</p>';
      else if (anyRead()) html += '<p class="sub">Nothing to decide yet. Gross weight is compared once both documents are added.</p>';
      else html += '<p class="sub">Nothing to decide yet. If the two documents give different values, for example gross weight, they appear here. You choose one and say why. Both stay on record.</p>';
    }
    errs.forEach(function (k) {
      html += '<p class="item"><b>' + DOCS[k].label + ':</b> ' + esc(DOCS[k].kind === 'type' ? 'we couldn\'t read it. Use a PDF, JPG or PNG.' : 'it is empty. Add the document again.') + '</p>';
    });
    if (conflictOpen()) {
      html += '<div class="confbox"><p class="item"><b>Gross weight differs between the two documents.</b></p>' +
        '<label class="opt"><input type="radio" name="gw" value="pl"' + (draftPick === 'pl' ? ' checked' : '') + '><span><b>' + SAMPLE.pl.gross + '</b><small>Packing list p.1</small></span></label>' +
        '<label class="opt"><input type="radio" name="gw" value="inv"' + (draftPick === 'inv' ? ' checked' : '') + '><span><b>' + SAMPLE.inv.gross + '</b><small>Invoice p.1</small></span></label>' +
        '<p class="sub">Choose the value the inspection should use and say why. Both values stay on record.</p>' +
        '<label class="fld">Why this one?<input id="why" type="text" autocomplete="off" value="' + esc(draftWhy) + '"></label>' +
        '<button class="btn pri sm" id="use" type="button"' + (draftPick && draftWhy.trim() ? '' : ' disabled') + '>Use this value</button></div>';
    }
    $('#needs').innerHTML = html;
    return n;
  }

  // ---- whole screen ------------------------------------------------------
  function hintText() {
    var inv = DOCS.inv, pl = DOCS.pl;
    if (bothRead()) return conflictOpen() ? 'Both documents read. Gross weight still needs your choice.' : 'Both documents read.';
    var missing = [];
    [inv, pl].forEach(function (d) {
      if (d.st === 'none') missing.push('the ' + (d.id === 'inv' ? 'commercial invoice' : 'packing list'));
      if (d.st === 'error') missing.push('a readable ' + (d.id === 'inv' ? 'commercial invoice' : 'packing list'));
    });
    if (missing.length === 2 && inv.st === 'none' && pl.st === 'none') return 'Add both documents to continue.';
    if (missing.length) return 'Add ' + missing.join(' and ') + ' to continue.';
    return 'Reading the documents…';
  }
  function render() {
    renderDocs();
    var ver = renderRows();
    renderSteps();
    var n = renderNeeds();
    var waiting = ['inv', 'pl'].filter(function (k) { return DOCS[k].st === 'none' || DOCS[k].st === 'error'; }).length;
    $('#cVer').textContent = ver;
    $('#cRev').textContent = n;
    $('#cWait').textContent = waiting;
    $('#cWaitL').textContent = waiting === 1 ? 'document awaited' : 'documents awaited';
    $('#reader').classList.toggle('on', anyRead());
    $('#trackTxt').textContent = anyAdded() ? 'Stage 1 · Maker · Sample data' : 'Stage 1 · Maker';
    $('#sampleNote').hidden = !anyRead();
    $('#scopeSub').textContent = anyRead() ? 'Each value shows the document and page it came from.'
      : anyAdded() ? 'Values appear here as each document is read.' : 'No values yet. Each one needs a source document and page.';
    $('#hint').textContent = hintText();
    $('#go').disabled = !bothRead();
  }

  // ---- file handling -----------------------------------------------------
  function typeOk(f) {
    var ext = (f.name.split('.').pop() || '').toLowerCase();
    return ['pdf', 'png', 'jpg', 'jpeg'].indexOf(ext) > -1 || ['application/pdf', 'image/png', 'image/jpeg'].indexOf(f.type) > -1;
  }
  function addFile(k, f) {
    var d = DOCS[k];
    d.token++; var tok = d.token;
    d.name = f.name;
    choice = null; draftPick = null; draftWhy = '';
    if (!typeOk(f)) { d.st = 'error'; d.kind = 'type'; d.err = 'We couldn\'t read this file. Use a PDF, JPG or PNG.'; render(); return; }
    if (f.size === 0) { d.st = 'error'; d.kind = 'empty'; d.err = 'We couldn\'t read this file. It is empty. Add the document again.'; render(); return; }
    d.st = 'reading'; d.err = ''; render();
    setTimeout(function () { if (d.token === tok && d.st === 'reading') { d.st = 'read'; render(); } }, READ_MS);
  }
  function removeFile(k) {
    var d = DOCS[k]; d.token++; d.st = 'none'; d.name = ''; d.err = '';
    choice = null; draftPick = null; draftWhy = '';
    $('#f-' + k).value = '';
    render();
  }

  document.addEventListener('click', function (e) {
    var p = e.target.closest('[data-pick]'), r = e.target.closest('[data-remove]');
    if (p) $('#f-' + p.dataset.pick).click();
    if (r) removeFile(r.dataset.remove);
    if (e.target.id === 'use' && draftPick && draftWhy.trim()) { choice = draftPick; render(); }
  });
  ['inv', 'pl'].forEach(function (k) {
    $('#f-' + k).addEventListener('change', function (e) { var f = e.target.files[0]; if (f) addFile(k, f); e.target.value = ''; });
  });
  document.addEventListener('change', function (e) {
    if (e.target.name === 'gw') { draftPick = e.target.value; var u = $('#use'); if (u) u.disabled = !(draftPick && draftWhy.trim()); }
  });
  document.addEventListener('input', function (e) {
    if (e.target.id === 'why') { draftWhy = e.target.value; var u = $('#use'); if (u) u.disabled = !(draftPick && draftWhy.trim()); }
  });
  var docs = $('#docs');
  ['dragenter', 'dragover'].forEach(function (ev) {
    docs.addEventListener(ev, function (e) { var b = e.target.closest('.drop'); if (b) { e.preventDefault(); b.classList.add('over'); } });
  });
  ['dragleave', 'drop'].forEach(function (ev) {
    docs.addEventListener(ev, function (e) { var b = e.target.closest('.drop'); if (b) { e.preventDefault(); b.classList.remove('over'); } });
  });
  docs.addEventListener('drop', function (e) {
    var b = e.target.closest('.drop'), f = e.dataTransfer && e.dataTransfer.files[0];
    if (b && f) addFile(b.dataset.doc, f);
  });
  $('#go').addEventListener('click', function () { toast('Stage 2 is not part of this prototype yet.'); });

  render();
})();
