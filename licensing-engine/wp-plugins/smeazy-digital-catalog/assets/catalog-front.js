(function () {
  'use strict';

  function formatKes(val) {
    var num = Number(val || 0);
    return 'KES ' + Math.round(num).toLocaleString('en-KE');
  }

  function formatCountdown(isoUntil, displayFallback) {
    if (!isoUntil) return '';
    var target = Date.parse(isoUntil);
    if (isNaN(target)) return displayFallback ? '· Offer valid until ' + displayFallback : '';
    var diffMs = target - Date.now();
    if (diffMs <= 0) return '· Offer ended';
    var secs = Math.floor(diffMs / 1000);
    var days = Math.floor(secs / 86400);
    var hrs = Math.floor((secs % 86400) / 3600);
    var mins = Math.floor((secs % 3600) / 60);
    var rem = (days > 0 ? days + 'd ' : '') + hrs + 'h ' + mins + 'm left';
    return '· Offer valid until ' + (displayFallback || isoUntil.slice(0, 10)) + ' (' + rem + ')';
  }

  // 1. Product Page Interactive Multi-Cycle Selector & Live Offer Countdown
  var prodPage = document.querySelector('[data-smz-product-page]');
  if (prodPage) {
    var buttons = prodPage.querySelectorAll('[data-smz-cycle-btn]');
    var lblEl = prodPage.querySelector('[data-smz-active-cycle-label]');
    var strikeEl = prodPage.querySelector('[data-smz-hero-strike]');
    var priceEl = prodPage.querySelector('[data-smz-hero-price]');
    var offerBox = prodPage.querySelector('[data-smz-hero-offer]');
    var offerLbl = prodPage.querySelector('[data-smz-hero-offer-label]');
    var savingsEl = prodPage.querySelector('[data-smz-hero-savings]');
    var countdownEl = prodPage.querySelector('[data-smz-hero-countdown]');
    var termEl = prodPage.querySelector('[data-smz-hero-term]');
    var buyBtn = prodPage.querySelector('[data-smz-hero-buy]');

    var activeUntil = countdownEl ? (countdownEl.getAttribute('data-until') || '') : '';
    var activeUntilDisplay = '';

    function selectCycle(btn) {
      buttons.forEach(function (b) {
        var on = b === btn;
        b.classList.toggle('is-selected', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });

      var regular = Number(btn.getAttribute('data-regular-price') || '0');
      var finalP = Number(btn.getAttribute('data-final-price') || '0');
      var discount = Number(btn.getAttribute('data-discount-kes') || '0');
      var pct = Number(btn.getAttribute('data-savings-pct') || '0');
      var offerActive = btn.getAttribute('data-offer-active') === '1';
      var offerLabel = btn.getAttribute('data-offer-label') || 'Special Offer';
      var validUntil = btn.getAttribute('data-valid-until') || '';
      var validDisplay = btn.getAttribute('data-valid-until-display') || '';
      var periodText = btn.getAttribute('data-period-text') || '';
      var buyUrl = btn.getAttribute('data-buy-url') || '';

      // Client-side live expiry check (reverts immediately if countdown crosses 0 while tab is open)
      if (offerActive && validUntil) {
        var ts = Date.parse(validUntil);
        if (!isNaN(ts) && Date.now() > ts) {
          offerActive = false;
          finalP = regular;
          discount = 0;
          pct = 0;
        }
      }

      if (lblEl) lblEl.textContent = btn.getAttribute('data-cycle-label') || 'License';
      if (priceEl) priceEl.textContent = formatKes(finalP);
      if (strikeEl) {
        strikeEl.textContent = formatKes(regular);
        strikeEl.classList.toggle('smz-cat-hidden', !offerActive);
      }
      if (offerBox) {
        offerBox.classList.toggle('smz-cat-hidden', !offerActive);
      }
      if (offerLbl) offerLbl.textContent = offerLabel;
      if (savingsEl) {
        savingsEl.textContent = 'Save ' + formatKes(discount) + ' (' + String(pct).replace(/\.0$/, '') + '%)';
      }
      activeUntil = offerActive ? validUntil : '';
      activeUntilDisplay = validDisplay;
      if (countdownEl) {
        countdownEl.setAttribute('data-until', activeUntil);
        countdownEl.textContent = activeUntil ? formatCountdown(activeUntil, activeUntilDisplay) : '';
      }
      if (termEl && periodText) {
        termEl.textContent = periodText.charAt(0).toUpperCase() + periodText.slice(1);
      }
      if (buyBtn && buyUrl) {
        buyBtn.setAttribute('href', buyUrl);
      }
    }

    buttons.forEach(function (btn) {
      btn.addEventListener('click', function () { selectCycle(btn); });
      if (btn.classList.contains('is-selected')) {
        activeUntilDisplay = btn.getAttribute('data-valid-until-display') || '';
      }
    });

    if (countdownEl && activeUntil) {
      countdownEl.textContent = formatCountdown(activeUntil, activeUntilDisplay);
      setInterval(function () {
        if (!activeUntil) return;
        var ts = Date.parse(activeUntil);
        if (!isNaN(ts) && Date.now() > ts) {
          var sel = prodPage.querySelector('[data-smz-cycle-btn].is-selected');
          if (sel) selectCycle(sel);
        } else {
          countdownEl.textContent = formatCountdown(activeUntil, activeUntilDisplay);
        }
      }, 30000);
    }
  }

  // 2. Downloads Page SHA-256 copy + release filter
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
