(function(){
  var $=function(s,r){return (r||document).querySelector(s)};
  var added={'f-inv':false,'f-pl':false};
  var toastT;
  function toast(m){var t=$('#toast');t.textContent=m;t.hidden=false;clearTimeout(toastT);toastT=setTimeout(function(){t.hidden=true},3200)}
  function refresh(){
    var n=(added['f-inv']?1:0)+(added['f-pl']?1:0);
    $('#cWait').textContent=2-n;
    var both=n===2;
    $('#go').disabled=!both;
    $('#hint').textContent=both?'Both documents added. Values are not read in this prototype, so the table stays empty.':'Upload both documents to continue.';
  }
  function setFile(id,file){
    var box=$('#'+id).closest('.drop');
    box.querySelector('.drop-empty').hidden=true;
    var d=box.querySelector('.drop-done');d.hidden=false;
    d.querySelector('.fn').textContent=file.name;
    box.classList.add('has');added[id]=true;refresh();
  }
  function clearFile(id){
    var inp=$('#'+id),box=inp.closest('.drop');
    inp.value='';box.querySelector('.drop-empty').hidden=false;
    box.querySelector('.drop-done').hidden=true;box.classList.remove('has');added[id]=false;refresh();
  }
  document.querySelectorAll('[data-pick]').forEach(function(b){b.addEventListener('click',function(){$('#'+b.dataset.pick).click()})});
  document.querySelectorAll('[data-remove]').forEach(function(b){b.addEventListener('click',function(){clearFile(b.dataset.remove)})});
  document.querySelectorAll('.drop input[type=file]').forEach(function(i){
    i.addEventListener('change',function(){if(i.files[0])setFile(i.id,i.files[0])});
  });
  document.querySelectorAll('.drop').forEach(function(box){
    var id=box.querySelector('input').id;
    ['dragenter','dragover'].forEach(function(e){box.addEventListener(e,function(ev){ev.preventDefault();box.classList.add('over')})});
    ['dragleave','drop'].forEach(function(e){box.addEventListener(e,function(ev){ev.preventDefault();box.classList.remove('over')})});
    box.addEventListener('drop',function(ev){var f=ev.dataTransfer&&ev.dataTransfer.files[0];if(f)setFile(id,f)});
  });
  $('#go').addEventListener('click',function(){toast('Stage 2 is not part of this prototype yet.')});
  refresh();
})();
