(function () {
  'use strict';
  var cfg = window.SMEAZY_CAT_ADMIN || {};

  function apiJson(path, method, body) {
    return fetch(cfg.restBase + path, {
      method: method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': cfg.nonce },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error((d && d.message) || ('HTTP ' + r.status));
        return d;
      });
    });
  }

  // 1. Static Demo ZIP upload / remove
  var demoBtn = document.getElementById('smeazy-upload-demo-btn');
  var demoInput = document.getElementById('smeazy-demo-zip-input');
  var demoProg = document.getElementById('smeazy-demo-progress');
  var demoRem = document.getElementById('smeazy-remove-demo-btn');

  if (demoBtn && demoInput) {
    demoBtn.addEventListener('click', function () {
      var file = demoInput.files && demoInput.files[0];
      if (!file) { demoProg.textContent = 'Select a .zip bundle first.'; return; }
      demoBtn.disabled = true;
      demoProg.textContent = 'Scanning & extracting demo ZIP...';
      var fd = new FormData();
      fd.append('product_id', String(cfg.productId));
      fd.append('demo_zip', file);
      fetch(cfg.restBase + '/admin/demo-upload', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-WP-Nonce': cfg.nonce },
        body: fd,
      }).then(function (r) {
        return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || 'Upload failed'); return d; });
      }).then(function () {
        demoProg.textContent = 'Demo installed! Reloading...';
        window.location.reload();
      }).catch(function (e) {
        demoProg.textContent = 'Error: ' + e.message;
        demoBtn.disabled = false;
      });
    });
  }

  if (demoRem) {
    demoRem.addEventListener('click', function () {
      if (!window.confirm('Remove the live static demo for this product?')) return;
      apiJson('/admin/demo/' + cfg.productId, 'DELETE').then(function () {
        window.location.reload();
      }).catch(function (e) { alert(e.message); });
    });
  }

  // 2. Create Release Version
  var createRelBtn = document.getElementById('smz_create_rel_btn');
  if (createRelBtn) {
    createRelBtn.addEventListener('click', function () {
      var msg = document.getElementById('smz_rel_msg');
      createRelBtn.disabled = true;
      apiJson('/admin/releases', 'POST', {
        product_id: cfg.productId,
        version: document.getElementById('smz_rel_ver').value.trim(),
        release_date: document.getElementById('smz_rel_date').value,
        channel: document.getElementById('smz_rel_chan').value,
        is_latest: document.getElementById('smz_rel_latest').checked,
        changelog: document.getElementById('smz_rel_notes').value,
      }).then(function () {
        window.location.reload();
      }).catch(function (e) {
        msg.textContent = 'Error: ' + e.message;
        createRelBtn.disabled = false;
      });
    });
  }

  // 3. Delete Release / File + Edit .sig + 2 MB Chunked Installer Uploader
  var relMgr = document.getElementById('smeazy-releases-manager');
  if (relMgr) {
    // Sync target selector automatically when platform changes & support .sig file picker
    relMgr.addEventListener('change', function (ev) {
      var platSel = ev.target.closest('.smz-up-platform');
      if (platSel) {
        var row = platSel.closest('.smz-chunk-upload-row');
        var tgtSel = row && row.querySelector('.smz-up-target');
        var map = { windows: 'windows-x86_64', android: 'android-aarch64', macos: 'macos-aarch64', linux: 'linux-x86_64', wordpress: 'wordpress', other: 'other' };
        if (tgtSel && map[platSel.value]) tgtSel.value = map[platSel.value];
        return;
      }
      var sigFile = ev.target.closest('.smz-up-sig-file');
      if (sigFile && sigFile.files && sigFile.files[0]) {
        var row2 = sigFile.closest('.smz-chunk-upload-row');
        var sigBox = row2 && row2.querySelector('.smz-up-sig');
        var reader = new FileReader();
        reader.onload = function () { if (sigBox) sigBox.value = String(reader.result || '').trim(); };
        reader.readAsText(sigFile.files[0]);
      }
    });

    relMgr.addEventListener('click', function (ev) {
      var delRel = ev.target.closest('.smz-del-rel');
      if (delRel) {
        if (!window.confirm('Delete this release and all its attached binaries?')) return;
        apiJson('/admin/releases/' + delRel.getAttribute('data-release-id'), 'DELETE').then(function () { window.location.reload(); });
        return;
      }

      var delFile = ev.target.closest('.smz-del-file');
      if (delFile) {
        if (!window.confirm('Delete this installer file?')) return;
        apiJson('/admin/files/' + delFile.getAttribute('data-file-id'), 'DELETE').then(function () { window.location.reload(); });
        return;
      }

      var editSig = ev.target.closest('.smz-edit-sig');
      if (editSig) {
        var fid = editSig.getAttribute('data-file-id');
        var cur = editSig.getAttribute('data-sig') || '';
        var next = window.prompt('Paste Tauri minisign .sig content for file #' + fid + ' (leave blank to clear):', cur);
        if (next === null) return;
        apiJson('/admin/files/' + fid + '/signature', 'POST', { updater_sig: next.trim() })
          .then(function () { window.location.reload(); })
          .catch(function (e) { alert('Could not update signature: ' + e.message); });
        return;
      }

      var upBtn = ev.target.closest('.smz-up-btn');
      if (upBtn) {
        var row = upBtn.closest('.smz-chunk-upload-row');
        var fileInput = row.querySelector('.smz-up-file');
        var prog = row.querySelector('.smz-up-progress');
        var platform = row.querySelector('.smz-up-platform').value;
        var targetEl = row.querySelector('.smz-up-target');
        var sigEl = row.querySelector('.smz-up-sig');
        var target = targetEl ? targetEl.value : '';
        var updaterSig = sigEl ? sigEl.value.trim() : '';
        var label = row.querySelector('.smz-up-label').value.trim();
        var relId = upBtn.getAttribute('data-release-id');
        var file = fileInput.files && fileInput.files[0];
        if (!file) { prog.textContent = 'Choose a file first.'; return; }

        var chunkSize = cfg.chunkSize || (2 * 1024 * 1024);
        var totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
        var uploadId = 'up_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
        upBtn.disabled = true;

        function sendChunk(idx) {
          var start = idx * chunkSize;
          var end = Math.min(file.size, start + chunkSize);
          var blob = file.slice(start, end);
          var fd = new FormData();
          fd.append('upload_id', uploadId);
          fd.append('chunk_index', String(idx));
          fd.append('total_chunks', String(totalChunks));
          fd.append('file_name', file.name);
          fd.append('release_id', String(relId));
          fd.append('product_id', String(cfg.productId));
          fd.append('platform', platform);
          fd.append('target', target);
          if (idx === totalChunks - 1 && updaterSig) {
            fd.append('updater_sig', updaterSig);
          }
          fd.append('label', label || file.name);
          fd.append('chunk', blob, file.name);

          prog.textContent = 'Uploading chunk ' + (idx + 1) + ' / ' + totalChunks + ' (' + Math.round(((idx + 1) / totalChunks) * 100) + '%)...';
          return fetch(cfg.restBase + '/admin/upload-chunk', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-WP-Nonce': cfg.nonce },
            body: fd,
          }).then(function (r) {
            return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || 'Chunk failed'); return d; });
          }).then(function () {
            if (idx + 1 < totalChunks) return sendChunk(idx + 1);
            prog.textContent = 'Uploaded & verified SHA-256! Reloading...';
            window.location.reload();
          });
        }

        sendChunk(0).catch(function (e) {
          prog.textContent = 'Error: ' + e.message;
          upBtn.disabled = false;
        });
      }
    });
  }
})();
