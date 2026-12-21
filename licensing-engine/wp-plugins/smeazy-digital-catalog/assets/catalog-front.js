(function () {
  'use strict';
  var wrap = document.querySelector('[data-smz-downloads]');
  if (!wrap) return;

  wrap.addEventListener('click', function (ev) {
    var btn = ev.target.closest('.smz-cat-copy-sha');
    if (!btn) return;
    var sha = btn.getAttribute('data-sha') || '';
    if (navigator.clipboard && sha) {
      navigator.clipboard.writeText(sha);
      var orig = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(function () { btn.textContent = orig; }, 1600);
    }
  });

  var filter = wrap.querySelector('[data-smz-rel-filter]');
  if (filter) {
    filter.addEventListener('input', function () {
      var q = filter.value.trim().toLowerCase();
      wrap.querySelectorAll('.smz-cat-prev-item').forEach(function (item) {
        var txt = item.getAttribute('data-rel-text') || '';
        item.style.display = !q || txt.indexOf(q) !== -1 ? '' : 'none';
      });
    });
  }
})();
