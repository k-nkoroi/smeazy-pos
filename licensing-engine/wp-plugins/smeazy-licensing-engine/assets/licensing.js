(function () {
  'use strict';
  var cfg = window.SMEAZY_LIC_CFG || {};

  function apiFetch(path, opts) {
    var headers = Object.assign(
      { 'Content-Type': 'application/json', 'X-WP-Nonce': cfg.nonce || '' },
      (opts && opts.headers) || {}
    );
    return fetch((cfg.restBase || '/wp-json/smeazy-licensing/v1') + path, Object.assign({}, opts, {
      credentials: 'same-origin',
      headers: headers,
    })).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) {
          throw new Error((data && data.message) || ('Request failed (' + r.status + ')'));
        }
        return data;
      });
    });
  }

  // 1. Auth tabs
  var authEl = document.querySelector('[data-smz-auth]');
  if (authEl) {
    authEl.querySelectorAll('[data-smz-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var t = btn.getAttribute('data-smz-tab');
        authEl.querySelectorAll('[data-smz-tab]').forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        authEl.querySelectorAll('[data-smz-panel]').forEach(function (p) {
          p.classList.toggle('smz-hidden', p.getAttribute('data-smz-panel') !== t);
        });
      });
    });
  }

  // 2. Checkout clickwrap gate + payment poller -> auto-redirect to My Purchases
  var co = document.querySelector('[data-smz-checkout]');
  if (co) {
    var checkbox = co.querySelector('[data-smz-terms-checkbox]');
    var payBtn = co.querySelector('[data-smz-pay-btn]');
    var errBox = co.querySelector('[data-smz-checkout-error]');
    var phoneWrap = co.querySelector('[data-smz-mpesa-phone-wrap]');
    var phoneInput = co.querySelector('[data-smz-mpesa-phone]');
    var pendingCard = co.querySelector('[data-smz-pending-card]');
    var pendingRef = co.querySelector('[data-smz-pending-ref]');
    var pendingMsg = co.querySelector('[data-smz-pending-msg]');
    var pendingInst = co.querySelector('[data-smz-pending-instructions]');
    var pollNowBtn = co.querySelector('[data-smz-poll-now]');
    var pollTimer = null;
    var activeOrderId = co.getAttribute('data-existing-order') || '';

    function syncGateways() {
      var sel = co.querySelector('input[name="smz_gateway"]:checked');
      if (phoneWrap) {
        phoneWrap.classList.toggle('smz-hidden', !sel || sel.value !== 'MPESA');
      }
    }
    co.querySelectorAll('input[name="smz_gateway"]').forEach(function (r) { r.addEventListener('change', syncGateways); });
    syncGateways();

    // Strictly disabled until terms checkbox is explicitly checked
    function syncPayBtn() {
      if (payBtn && checkbox) {
        payBtn.disabled = !checkbox.checked;
      }
    }
    if (checkbox) {
      checkbox.checked = false;
      checkbox.addEventListener('change', syncPayBtn);
      syncPayBtn();
    }

    function pollOrderStatus(orderId) {
      if (!orderId) return;
      apiFetch('/orders/' + encodeURIComponent(orderId) + '/status', { method: 'GET' })
        .then(function (data) {
          if (data.status === 'VERIFIED' && data.redirect_url) {
            clearInterval(pollTimer);
            window.location.href = data.redirect_url;
          } else if (data.status === 'FAILED') {
            clearInterval(pollTimer);
            if (pendingMsg) pendingMsg.textContent = 'Payment was declined or cancelled. You can retry checkout at any time.';
          }
        })
        .catch(function () {});
    }

    function enterPendingMode(orderId, ref, message, instructions) {
      activeOrderId = orderId;
      if (pendingCard) pendingCard.classList.remove('smz-hidden');
      if (pendingRef) pendingRef.textContent = ref || orderId;
      if (pendingMsg && message) pendingMsg.textContent = message;
      if (pendingInst) {
        if (instructions) {
          pendingInst.textContent = instructions;
          pendingInst.classList.remove('smz-hidden');
        } else {
          pendingInst.classList.add('smz-hidden');
        }
      }
      clearInterval(pollTimer);
      pollOrderStatus(orderId);
      pollTimer = setInterval(function () { pollOrderStatus(orderId); }, 4000);
    }

    if (activeOrderId) {
      enterPendingMode(activeOrderId, activeOrderId, 'Verifying your payment return with the payment gateway...', '');
    }
    if (pollNowBtn) {
      pollNowBtn.addEventListener('click', function () { pollOrderStatus(activeOrderId); });
    }

    if (payBtn) {
      payBtn.addEventListener('click', function () {
        if (!checkbox || !checkbox.checked) return;
        errBox.classList.add('smz-hidden');
        payBtn.disabled = true;
        var selGw = co.querySelector('input[name="smz_gateway"]:checked');
        var payload = {
          product_id: parseInt(co.getAttribute('data-product-id') || '0', 10),
          product_slug: co.getAttribute('data-product-slug') || 'smeazy-pos',
          order_type: co.getAttribute('data-order-type') || 'NEW_LICENSE',
          target_license_id: co.getAttribute('data-target-license') || null,
          agreement_version: co.getAttribute('data-agreement-version'),
          content_sha256: co.getAttribute('data-agreement-sha256'),
          accepted: true,
          payment_provider: selGw ? selGw.value : 'MANUAL_ADMIN',
          phone: phoneInput ? phoneInput.value.trim() : '',
        };

        apiFetch('/checkout/accept', { method: 'POST', body: JSON.stringify(payload) })
          .then(function (res) {
            var gw = res.gateway || {};
            if (gw.mode === 'REDIRECT' && gw.redirect_url) {
              window.location.href = gw.redirect_url;
              return;
            }
            enterPendingMode(
              res.order_id,
              res.payment_ref,
              gw.message || 'Your order is awaiting payment confirmation. Keep this tab open or check My Purchases shortly.',
              gw.instructions || ''
            );
          })
          .catch(function (e) {
            errBox.textContent = e.message || 'Checkout failed.';
            errBox.classList.remove('smz-hidden');
            syncPayBtn();
          });
      });
    }
  }

  // 3. My Purchases actions (Reveal, Copy, Offline Renewal Cert, Hardware Re-bind)
  var pur = document.querySelector('[data-smz-purchases]');
  if (pur) {
    var revealedCache = {};
    function showCardMsg(card, msg) {
      var box = card.querySelector('[data-smz-card-msg]');
      if (!box) return;
      box.textContent = msg;
      box.classList.remove('smz-hidden');
    }

    pur.addEventListener('click', function (ev) {
      var revealBtn = ev.target.closest('[data-smz-reveal]');
      if (revealBtn) {
        var id = revealBtn.getAttribute('data-smz-reveal');
        var card = revealBtn.closest('[data-license-id]');
        apiFetch('/me/licenses/' + encodeURIComponent(id) + '/reveal', { method: 'POST' })
          .then(function (d) {
            revealedCache[id] = d.license_key;
            var code = card.querySelector('[data-smz-key-display]');
            if (code) code.textContent = d.license_key;
            revealBtn.textContent = 'Revealed';
          })
          .catch(function (e) { showCardMsg(card, e.message); });
        return;
      }

      var copyBtn = ev.target.closest('[data-smz-copy-key]');
      if (copyBtn) {
        var cid = copyBtn.getAttribute('data-smz-copy-key');
        var ccard = copyBtn.closest('[data-license-id]');
        var prom = revealedCache[cid]
          ? Promise.resolve(revealedCache[cid])
          : apiFetch('/me/licenses/' + encodeURIComponent(cid) + '/reveal', { method: 'POST' }).then(function (d) {
              revealedCache[cid] = d.license_key;
              var code = ccard.querySelector('[data-smz-key-display]');
              if (code) code.textContent = d.license_key;
              return d.license_key;
            });
        prom.then(function (key) {
          if (navigator.clipboard) navigator.clipboard.writeText(key);
          copyBtn.textContent = 'Copied';
          setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1800);
        }).catch(function (e) { showCardMsg(ccard, e.message); });
        return;
      }

      var certBtn = ev.target.closest('[data-smz-offline-cert]');
      if (certBtn) {
        var oid = certBtn.getAttribute('data-smz-offline-cert');
        var ocard = certBtn.closest('[data-license-id]');
        apiFetch('/me/licenses/' + encodeURIComponent(oid) + '/offline-cert', { method: 'POST' })
          .then(function (d) {
            if (navigator.clipboard) navigator.clipboard.writeText(d.certificate);
            showCardMsg(ocard, 'Offline Renewal Certificate copied! Paste into SMEazy POS -> Settings -> License -> Apply Offline Renewal Code: ' + d.certificate);
          })
          .catch(function (e) { showCardMsg(ocard, e.message); });
        return;
      }

      var rebindBtn = ev.target.closest('[data-smz-rebind]');
      if (rebindBtn) {
        var rid = rebindBtn.getAttribute('data-smz-rebind');
        var rcard = rebindBtn.closest('[data-license-id]');
        if (!window.confirm('Clear your existing company hardware binding so you can activate this license on a replacement machine?')) return;
        apiFetch('/me/licenses/' + encodeURIComponent(rid) + '/rebind', { method: 'POST' })
          .then(function (d) {
            showCardMsg(rcard, d.message || 'Hardware re-bind unlocked.');
            rebindBtn.remove();
          })
          .catch(function (e) { showCardMsg(rcard, e.message); });
      }
    });
  }
})();
