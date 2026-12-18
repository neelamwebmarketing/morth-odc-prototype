(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var READ_MS = 2000;

  // Sample values, labelled as sample on screen. Nothing is read from the files.
  var SAMPLE = {
    inv: { cargo: 'Concentrator · mineral processing', cargoValue: '₹ 4.20 Cr', hsn: '8474 20', gross: '106.5 t', n: 4 },
    pl: { packages: '1 · skid-mounted', size: '9.8 × 4.6 × 4.1 m', gross: '107 t', volume: '184.8 m³', n: 3 }
  };

  var DOCS = {
    inv: { id: 'inv', label: 'Commercial invoice', short: 'Invoice', add: 'Add the commercial invoice', should: 'Should show: cargo, cargo value and HSN code.', st: 'none', name: '', err: '', token: 0 },
    pl: { id: 'pl', label: 'Packing list', short: 'Packing list', add: 'Add the packing list', should: 'Should show: packages, size and gross weight.', st: 'none', name: '', err: '', token: 0 }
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
  function anyAdded() { return DOCS.inv.st !== 'none' || DOCS.pl.st !== 'none'; }
  function conflictOpen() { return bothRead() && !choice; }
  function errors() { return ['inv', 'pl'].filter(function (k) { return DOCS[k].st === 'error'; }); }
  function srcLink(t) { return '<button class="srclink" type="button" data-src>' + esc(t) + '</button>'; }

  // ---- table rows --------------------------------------------------------
  function pill(cls, label) { return { cls: cls, label: label }; }
  function rowsData() {
    var inv = DOCS.inv, pl = DOCS.pl;
    function fromInv(key) {
      if (isRead(inv)) return { v: SAMPLE.inv[key], src: srcLink('Invoice p.1'), p: pill('ver', 'Verified') };
      if (inv.st === 'reading') return { v: 'Reading…', src: 'Invoice', p: pill('rd', 'Reading'), busy: true };
      return { v: 'Needs source', src: '', p: null, miss: true };
    }
    function fromPl(key) {
      if (isRead(pl)) return { v: SAMPLE.pl[key], src: srcLink('Packing list p.1'), p: pill('ver', 'Verified') };
      if (pl.st === 'reading') return { v: 'Reading…', src: 'Packing list', p: pill('rd', 'Reading'), busy: true };
      return { v: 'Needs source', src: '', p: null, miss: true };
    }
    var volume = isRead(pl)
      ? { v: SAMPLE.pl.volume, src: 'Worked out from the size', p: pill('calc', 'Calculated') }
      : { v: 'Needs source', src: '', p: null, miss: true };
    var gross, help = 'Declared, not measured on site', open = false;
    if (bothRead()) {
      if (choice) {
        gross = { v: SAMPLE[choice].gross, src: srcLink('Invoice p.1 · Packing list p.1'), p: pill('ver', 'Verified') };
        help = 'You chose this one. Both values stay on record.';
      } else {
        gross = { v: SAMPLE.inv.gross + ' or ' + SAMPLE.pl.gross, src: srcLink('Invoice p.1 · Packing list p.1'), p: pill('conf', 'Conflict'), faint: true };
        open = true;
      }
    } else if (isRead(inv)) {
      gross = { v: SAMPLE.inv.gross, src: srcLink('Invoice p.1 only'), p: pill('prov', 'Provisional') };
      help = 'Not compared yet. Add the packing list.';
    } else if (isRead(pl)) {
      gross = { v: SAMPLE.pl.gross, src: srcLink('Packing list p.1 only'), p: pill('prov', 'Provisional') };
      help = 'Not compared yet. Add the invoice.';
    } else if (inv.st === 'reading' || pl.st === 'reading') {
      gross = { v: 'Reading…', src: '', p: pill('rd', 'Reading'), busy: true };
    } else {
      gross = { v: 'Needs source', src: '', p: null, miss: true };
    }
    return [
      ['Cargo', 'Type of cargo', fromInv('cargo')],
      ['Cargo value', 'Declared value', fromInv('cargoValue')],
      ['HSN code', 'Customs classification', fromInv('hsn')],
      ['Packages', 'Number and type', fromPl('packages')],
      ['Size', 'Length × width × height', fromPl('size')],
      ['Volume', 'Calculated from the size', volume],
      ['Gross weight', help, gross, open]
    ];
  }
  function conflictForm() {
    return '<div class="choose"><h4>Choose the gross weight</h4>' +
      '<p>The invoice and the packing list show different values. Pick one and say why. Both stay on record.</p>' +
      '<label class="opt"><input type="radio" name="gw" value="inv"' + (draftPick === 'inv' ? ' checked' : '') + '><span>' + SAMPLE.inv.gross + ' · Commercial invoice, page 1</span></label>' +
      '<label class="opt"><input type="radio" name="gw" value="pl"' + (draftPick === 'pl' ? ' checked' : '') + '><span>' + SAMPLE.pl.gross + ' · Packing list, page 1</span></label>' +
      '<label class="fld" for="why">Why this value? <i class="req" aria-hidden="true">*</i></label>' +
      '<input id="why" type="text" autocomplete="off" placeholder="For example, the packing list is the latest" value="' + esc(draftWhy) + '" aria-describedby="whyHelp">' +
      '<small id="whyHelp">Required. We keep your reason with the value.</small>' +
      '<button class="btn dis" id="use" type="button"' + (draftPick && draftWhy.trim() ? '' : ' disabled') + '>Use this value</button></div>';
  }
  function renderRows() {
    var data = rowsData(), ver = 0, html = '';
    data.forEach(function (r) {
      var d = r[2];
      if (d.p && d.p.cls === 'ver') ver++;
      html += '<div class="row' + (r[3] ? ' open' : '') + '"><div class="rw">' +
        '<div class="k"><b>' + esc(r[0]) + '</b><small>' + esc(r[1]) + '</small></div>' +
        '<div class="v' + (d.miss ? ' miss' : '') + (d.busy ? ' busy' : '') + (d.faint ? ' faint' : '') + '">' + esc(d.v) + '</div>' +
        '<div class="src">' + d.src + '</div>' +
        '<div>' + (d.p ? '<span class="pill ' + d.p.cls + '"><i></i>' + esc(d.p.label) + '</span>' : '') + '</div></div>' +
        (r[3] ? conflictForm() : '') + '</div>';
    });
    var keep = document.activeElement && document.activeElement.id === 'why';
    var pos = keep ? document.activeElement.selectionStart : 0;
    $('#rows').innerHTML = html;
    if (keep) { var w = $('#why'); if (w) { w.focus(); w.setSelectionRange(pos, pos); } }
    return ver;
  }

  // ---- documents ---------------------------------------------------------
  var UP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M5 20h14"/></svg>';
  var FILE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/></svg>';
  function renderDocs() {
    var html = '';
    ['inv', 'pl'].forEach(function (k) {
      var d = DOCS[k], tile, actions = '';
      if (d.st === 'none') {
        tile = '<button class="drop" type="button" data-pick="' + k + '" data-doc="' + k + '">' + UP +
          '<span class="t"><b>' + d.add + '</b><small>PDF, JPG or PNG · drag here or browse</small></span></button>';
      } else {
        var sub, cls = '';
        if (d.st === 'reading') { sub = '<span class="spin" aria-hidden="true"></span>Reading the document…'; cls = ' rd-t'; }
        else if (d.st === 'read') { sub = 'Read · ' + SAMPLE[k].n + ' values found'; cls = ' ok-t'; }
        else { sub = esc(d.err); cls = ' er-t'; }
        tile = '<div class="tile' + (d.st === 'error' ? ' err' : '') + '" data-doc="' + k + '">' + FILE +
          '<span class="t"><b>' + esc(d.name) + '</b><small>' + d.label + '</small><small class="' + cls.trim() + '">' + sub + '</small></span></div>';
        actions = '<div class="acts">' +
          (d.st === 'read' ? '<button class="link" type="button" data-view>View</button>' : '') +
          (d.st === 'error' ? '<button class="link" type="button" data-pick="' + k + '">Choose another file</button>' : '') +
          '<button class="link" type="button" data-remove="' + k + '">Remove</button></div>';
      }
      html += '<div class="slot">' + tile + (d.st === 'none' ? '<p class="should">' + d.should + '</p>' : actions) + '</div>';
    });
    $('#docs').innerHTML = html;
  }

  // ---- right rail --------------------------------------------------------
  function todo() {
    var items = [];
    ['inv', 'pl'].forEach(function (k) {
      var d = DOCS[k];
      if (d.st === 'none') items.push(d.add);
      else if (d.st === 'error') items.push(d.kind === 'type'
        ? 'Replace the ' + d.short.toLowerCase() + '. We couldn\'t read ' + d.name + '.'
        : 'Add the ' + d.short.toLowerCase() + ' again. ' + d.name + ' is empty.');
    });
    if (conflictOpen()) items.push('Choose the gross weight. The invoice says ' + SAMPLE.inv.gross + ', the packing list says ' + SAMPLE.pl.gross + '.');
    return items;
  }
  function renderNeeds() {
    var items = todo(), html = '<h3 class="amber"><i></i>To do · ' + items.length + '</h3>';
    if (!items.length) html += '<p>' + (choice ? 'Nothing left to do. Both values stay on record.' : 'Nothing to do while the documents are read.') + '</p>';
    items.forEach(function (t) { html += '<p class="todo">' + esc(t) + '</p>'; });
    $('#needs').innerHTML = html;
    return items.length;
  }

  // ---- whole screen ------------------------------------------------------
  function hintText() {
    var inv = DOCS.inv, pl = DOCS.pl;
    if (bothRead()) return conflictOpen() ? 'Choose the gross weight to continue.' : 'Both documents read.';
    var need = [];
    [inv, pl].forEach(function (d) {
      var nm = d.id === 'inv' ? 'invoice' : 'packing list';
      if (d.st === 'none') need.push(d.st === 'none' && inv.st === 'none' && pl.st === 'none' ? '' : 'the ' + nm);
      if (d.st === 'error') need.push('a readable ' + nm);
    });
    if (inv.st === 'none' && pl.st === 'none') return 'Add both documents to continue.';
    if (inv.st === 'error' && pl.st === 'none') return 'Add a readable invoice and the packing list to continue.';
    if (pl.st === 'error' && inv.st === 'none') return 'Add the invoice and a readable packing list to continue.';
    if (need.length) return 'Add ' + need.join(' and ') + ' to continue.';
    return 'Reading the documents…';
  }
  function render() {
    renderDocs();
    var ver = renderRows();
    var n = renderNeeds();
    var waiting = ['inv', 'pl'].filter(function (k) { return DOCS[k].st === 'none' || DOCS[k].st === 'error'; }).length;
    $('#cVer').textContent = ver;
    $('#cRev').textContent = errors().length + (conflictOpen() ? 1 : 0);
    $('#chipRev').classList.toggle('r', errors().length + (conflictOpen() ? 1 : 0) > 0);
    $('#cWait').textContent = waiting;
    $('#cWaitL').textContent = waiting === 1 ? 'awaiting document' : 'awaiting documents';
    $('#reader').classList.toggle('on', anyRead());
    $('#startHere').hidden = anyAdded();
    $('#trackTxt').textContent = anyRead() ? 'Maker · Sample values' : 'Maker';
    $('#scopeSub').textContent = anyRead() ? 'Sample values · not from a real client' : 'Values appear here as documents are read';
    $('#hint').textContent = hintText();
    $('#go').disabled = !bothRead() || conflictOpen();
    return n;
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
    if (e.target.closest('[data-view]')) toast('Preview is not part of this prototype yet.');
    if (e.target.closest('[data-src]')) toast('Opening the source page is not part of this prototype yet.');
    if (e.target.id === 'use' && draftPick && draftWhy.trim()) { choice = draftPick; render(); }
  });
  ['inv', 'pl'].forEach(function (k) {
    $('#f-' + k).addEventListener('change', function (e) { var f = e.target.files[0]; if (f) addFile(k, f); e.target.value = ''; });
  });
  function syncUse() { var u = $('#use'); if (u) u.disabled = !(draftPick && draftWhy.trim()); }
  document.addEventListener('change', function (e) { if (e.target.name === 'gw') { draftPick = e.target.value; syncUse(); } });
  document.addEventListener('input', function (e) { if (e.target.id === 'why') { draftWhy = e.target.value; syncUse(); } });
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
  $('#draft').addEventListener('click', function () { toast('Saving a draft is not part of this prototype yet.'); });

  render();
})();
