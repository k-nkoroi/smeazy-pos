(function () {
  'use strict';

  var WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  /* Minimal 1.75px vector line icons (no emojis) */
  var ICONS = {
    bed: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/></svg>',
    building: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="2" width="16" height="20" rx="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01"/><path d="M16 6h.01"/><path d="M12 6h.01"/><path d="M12 10h.01"/><path d="M12 14h.01"/><path d="M16 10h.01"/><path d="M16 14h.01"/><path d="M8 10h.01"/><path d="M8 14h.01"/></svg>',
    chevLeft: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
    chevRight: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
    check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    checkLg: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    alert: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  };

  function normalizeSupabaseUrl(raw) {
    var u = String(raw || '').trim();
    var dash = u.match(/^https?:\/\/supabase\.com\/dashboard\/project\/([a-z0-9-]+)/i);
    if (dash) return 'https://' + dash[1].toLowerCase() + '.supabase.co';
    return u.replace(/\/(rest|auth)\/v1.*$/i, '').replace(/\/+$/, '');
  }

  function buildHeaders(apiKey, extra) {
    var h = { 'Content-Type': 'application/json', apikey: apiKey };
    /* Legacy JWT anon keys require Authorization Bearer; new sb_publishable_ keys use apikey only */
    if (apiKey && apiKey.split('.').length === 3) {
      h.Authorization = 'Bearer ' + apiKey;
    }
    if (extra) {
      Object.keys(extra).forEach(function (k) {
        h[k] = extra[k];
      });
    }
    return h;
  }

  function toIso(d) {
    return (
      d.getFullYear() +
      '-' +
      String(d.getMonth() + 1).padStart(2, '0') +
      '-' +
      String(d.getDate()).padStart(2, '0')
    );
  }

  function addDays(iso, delta) {
    var parts = iso.split('-').map(Number);
    var dt = new Date(parts[0], parts[1] - 1, parts[2] + delta);
    return toIso(dt);
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function generateUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function mountWidget(root) {
    if (root.getAttribute('data-smzb-mounted') === '1') return;
    root.setAttribute('data-smzb-mounted', '1');

    var cfg = {};
    try {
      var attr = root.getAttribute('data-smzb-config');
      cfg = attr ? JSON.parse(attr) : (window.SMEAZY_BOOKINGS_CONFIG || {});
    } catch (_e) {
      cfg = window.SMEAZY_BOOKINGS_CONFIG || {};
    }

    var baseUrl = normalizeSupabaseUrl(cfg.supabaseUrl);
    var apiKey = String(cfg.supabaseAnonKey || '').trim();
    var currency = cfg.currency || 'KES';

    function fmtMoney(amount) {
      return currency + ' ' + Number(amount || 0).toLocaleString();
    }

    async function restFetch(path, options) {
      var opts = options || {};
      var res = await fetch(baseUrl + '/rest/v1/' + path, {
        method: opts.method || 'GET',
        headers: buildHeaders(apiKey, opts.headers),
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      var data = await res.json().catch(function () {
        return null;
      });
      return { ok: res.ok, status: res.status, data: data };
    }

    var now = new Date();
    var todayIso = toIso(now);

    var state = {
      loading: true,
      submitting: false,
      error: '',
      businessId: String(cfg.businessId || '').trim(),
      businessName: String(cfg.venueName || '').trim(),
      rooms: [],
      conferenceHall: {
        item_id: null,
        name: 'Conference Hall',
        flat_rate_kes: 3000,
        description:
          cfg.hallDescription ||
          'Full-day Conference Hall hire at a flat rate of KES 3,000 per day.',
      },

      step: 'type', // 'type' -> ('room' if room) -> 'calendar' -> 'details' -> 'done'
      bookingType: null,
      selectedRoom: null,
      calYear: now.getFullYear(),
      calMonth: now.getMonth(),
      loadingDates: false,
      bookedDates: {},
      selectedDate: '',
      nights: 1,

      customerName: '',
      customerPhone: '',
      customerEmail: '',
      guestsCount: 1,
      notes: '',
      confirmedBooking: null,
    };

    /* ── 1. Load Catalog (RPC primary, direct PostgREST table fallback) ── */
    async function loadCatalog() {
      state.loading = true;
      state.error = '';
      render();

      try {
        var rpc = await restFetch('rpc/get_public_booking_catalog', {
          method: 'POST',
          body: { p_business_id: state.businessId || null },
        });

        if (rpc.ok && rpc.data) {
          if (rpc.data.ok === false) {
            throw new Error(rpc.data.error || 'No active business found in Supabase.');
          }
          state.businessId = rpc.data.business_id || state.businessId;
          if (!state.businessName && rpc.data.business_name) {
            state.businessName = rpc.data.business_name;
          }
          state.rooms = Array.isArray(rpc.data.rooms) ? rpc.data.rooms : [];
          if (rpc.data.conference_hall) {
            state.conferenceHall = Object.assign({}, state.conferenceHall, rpc.data.conference_hall);
            if (cfg.hallDescription) state.conferenceHall.description = cfg.hallDescription;
          }
          return;
        }

        /* Automatic fallback if RPC hasn't been installed yet (404 / PGRST202) */
        if (rpc.status === 404) {
          await loadCatalogDirectFallback();
          return;
        }

        var msg =
          (rpc.data && (rpc.data.message || rpc.data.error || rpc.data.hint)) ||
          'Unable to reach booking service (HTTP ' + rpc.status + ').';
        throw new Error(msg);
      } catch (err) {
        state.error = err && err.message ? err.message : 'Unable to connect to the booking service.';
      } finally {
        state.loading = false;
        render();
      }
    }

    async function loadCatalogDirectFallback() {
      var bizPath = state.businessId
        ? 'businesses?id=eq.' + encodeURIComponent(state.businessId) + '&select=id,name&limit=1'
        : 'businesses?select=id,name&order=created_at.asc&limit=1';
      var bizRes = await restFetch(bizPath);
      if (!bizRes.ok) {
        var detail =
          (bizRes.data && (bizRes.data.message || bizRes.data.hint)) ||
          'HTTP ' + bizRes.status;
        throw new Error(
          cfg.isAdmin
            ? 'Supabase Project 1 returned ' +
              detail +
              '. Verify your Project URL and Key in Settings -> SMEazy Bookings, and run supabase/reset_and_recreate.sql in the Supabase SQL Editor.'
            : 'Online reservations are temporarily unavailable. Please contact reception.'
        );
      }
      if (!Array.isArray(bizRes.data) || bizRes.data.length === 0) {
        throw new Error(
          cfg.isAdmin
            ? 'Connected to Supabase, but no business data is synced yet. Open SMEazy POS -> Settings -> Cloud Sync and click Push / Sync Now.'
            : 'No rooms are published yet. Please contact reception directly.'
        );
      }

      var biz = bizRes.data[0];
      state.businessId = biz.id;
      if (!state.businessName && biz.name) state.businessName = biz.name;

      var catsRes = await restFetch(
        'product_categories?business_id=eq.' +
          encodeURIComponent(biz.id) +
          '&select=id,name,department,is_active'
      );
      var cats = Array.isArray(catsRes.data) ? catsRes.data : [];
      var accomCatIds = {};
      var eventsCatIds = {};
      cats.forEach(function (c) {
        var dept = String(c.department || '').toLowerCase();
        var cname = String(c.name || '').toLowerCase();
        if (dept === 'accommodation' || cname === 'accommodation' || cname === 'accomodation') {
          accomCatIds[c.id] = true;
        }
        if (dept === 'events' || cname === 'conference & events') {
          eventsCatIds[c.id] = true;
        }
      });

      var itemsRes = await restFetch(
        'inventory_items?business_id=eq.' +
          encodeURIComponent(biz.id) +
          '&is_active=eq.1&select=id,category_id,sku,name,description,sale_price&order=name.asc'
      );
      var items = Array.isArray(itemsRes.data) ? itemsRes.data : [];

      var rooms = [];
      items.forEach(function (it) {
        var skuUpper = String(it.sku || '').toUpperCase();
        var nameLower = String(it.name || '').toLowerCase();
        if (
          skuUpper === 'CONF-HALL' ||
          eventsCatIds[it.category_id] ||
          nameLower === 'conference hall'
        ) {
          state.conferenceHall.item_id = it.id;
          return;
        }
        if (accomCatIds[it.category_id]) {
          rooms.push({
            item_id: it.id,
            name: it.name,
            sku: it.sku,
            nightly_rate: Number(it.sale_price || 0),
            description: it.description || '',
            status: 'ready',
          });
        }
      });
      state.rooms = rooms;
    }

    /* ── 2. Load Availability Calendar (RPC primary, REST table fallback) ── */
    async function loadMonthAvailability() {
      state.loadingDates = true;
      state.error = '';
      render();

      try {
        if (!state.businessId) {
          await loadCatalogDirectFallback();
        }
        var first = new Date(state.calYear, state.calMonth, 1);
        var last = new Date(state.calYear, state.calMonth + 2, 0);
        var startIso = toIso(first);
        var endIso = toIso(last);
        var itemId =
          state.bookingType === 'room' && state.selectedRoom
            ? state.selectedRoom.item_id
            : null;

        var rpc = await restFetch('rpc/get_public_booked_dates', {
          method: 'POST',
          body: {
            p_business_id: state.businessId,
            p_booking_type: state.bookingType,
            p_item_id: itemId,
            p_start_date: startIso,
            p_end_date: endIso,
          },
        });

        var map = {};
        if (rpc.ok && rpc.data && Array.isArray(rpc.data.booked_dates)) {
          rpc.data.booked_dates.forEach(function (d) {
            map[d] = true;
          });
          state.bookedDates = map;
          return;
        }

        if (rpc.status === 404) {
          /* Direct REST fallback against bookings + accommodation_rooms */
          var q =
            'bookings?business_id=eq.' +
            encodeURIComponent(state.businessId) +
            '&booking_type=eq.' +
            encodeURIComponent(state.bookingType) +
            '&status=in.(pending,confirmed,checked_in)' +
            '&booking_date=lte.' +
            encodeURIComponent(endIso) +
            '&end_date=gte.' +
            encodeURIComponent(startIso) +
            '&select=booking_date,end_date';
          if (state.bookingType === 'room' && itemId) {
            q += '&item_id=eq.' + encodeURIComponent(itemId);
          }
          var bRes = await restFetch(q);
          if (bRes.ok && Array.isArray(bRes.data)) {
            bRes.data.forEach(function (row) {
              var cur = row.booking_date;
              var stop = row.end_date || row.booking_date;
              var guard = 0;
              while (cur && cur <= stop && guard < 90) {
                map[cur] = true;
                cur = addDays(cur, 1);
                guard += 1;
              }
            });
          }

          if (state.bookingType === 'room' && itemId) {
            var rRes = await restFetch(
              'accommodation_rooms?business_id=eq.' +
                encodeURIComponent(state.businessId) +
                '&item_id=eq.' +
                encodeURIComponent(itemId) +
                '&select=status'
            );
            if (rRes.ok && Array.isArray(rRes.data) && rRes.data[0] && rRes.data[0].status === 'occupied') {
              map[todayIso] = true;
            }
          }
          state.bookedDates = map;
          return;
        }

        throw new Error(
          (rpc.data && (rpc.data.message || rpc.data.error)) ||
            'Could not check availability (HTTP ' + rpc.status + ').'
        );
      } catch (err) {
        state.error = err && err.message ? err.message : 'Could not fetch availability.';
      } finally {
        state.loadingDates = false;
        render();
      }
    }

    /* ── 3. Submit Web Booking (RPC primary, direct INSERT fallback) ── */
    async function submitBooking() {
      if (!state.customerName.trim() || !state.customerPhone.trim()) {
        state.error = 'Please enter your full name and phone number.';
        render();
        return;
      }
      state.submitting = true;
      state.error = '';
      render();

      try {
        var itemId =
          state.bookingType === 'room' && state.selectedRoom
            ? state.selectedRoom.item_id
            : state.conferenceHall.item_id || null;

        var rpc = await restFetch('rpc/create_public_web_booking', {
          method: 'POST',
          body: {
            p_business_id: state.businessId,
            p_booking_type: state.bookingType,
            p_item_id: itemId,
            p_booking_date: state.selectedDate,
            p_nights: state.nights,
            p_customer_name: state.customerName.trim(),
            p_customer_phone: state.customerPhone.trim(),
            p_customer_email: state.customerEmail.trim() || null,
            p_guests_count: Math.max(1, Number(state.guestsCount) || 1),
            p_notes: state.notes.trim() || null,
          },
        });

        if (rpc.ok && rpc.data) {
          if (rpc.data.ok === false) {
            throw new Error(rpc.data.message || 'That date is no longer available.');
          }
          state.confirmedBooking = rpc.data;
          state.step = 'done';
          return;
        }

        if (rpc.status === 404) {
          /* Direct REST fallback: re-verify zero overlap, then insert into public.bookings */
          var endIso = addDays(state.selectedDate, state.nights - 1);
          var checkPath =
            'bookings?business_id=eq.' +
            encodeURIComponent(state.businessId) +
            '&booking_type=eq.' +
            encodeURIComponent(state.bookingType) +
            '&status=in.(pending,confirmed,checked_in)' +
            '&booking_date=lte.' +
            encodeURIComponent(endIso) +
            '&end_date=gte.' +
            encodeURIComponent(state.selectedDate) +
            '&select=id';
          if (state.bookingType === 'room' && itemId) {
            checkPath += '&item_id=eq.' + encodeURIComponent(itemId);
          }
          var overlap = await restFetch(checkPath);
          if (!overlap.ok) {
            throw new Error(
              cfg.isAdmin
                ? 'The bookings table does not exist in Supabase Project 1 yet. Run supabase/reset_and_recreate.sql in the Supabase SQL Editor.'
                : 'Booking could not be saved right now. Please contact reception.'
            );
          }
          if (Array.isArray(overlap.data) && overlap.data.length > 0) {
            throw new Error('The selected date is already booked. Please choose another date.');
          }

          var newId = generateUuid();
          var totalRate = currentUnitRate() * state.nights;
          var nowUtc = new Date().toISOString().replace('T', ' ').slice(0, 19);
          var ins = await restFetch('bookings', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: {
              id: newId,
              business_id: state.businessId,
              booking_type: state.bookingType,
              item_id: itemId,
              space_name: currentSpaceName(),
              booking_date: state.selectedDate,
              end_date: endIso,
              nights: state.nights,
              rate_kes: totalRate,
              customer_name: state.customerName.trim(),
              customer_phone: state.customerPhone.trim(),
              customer_email: state.customerEmail.trim() || null,
              guests_count: Math.max(1, Number(state.guestsCount) || 1),
              notes: state.notes.trim() || null,
              status: 'pending',
              source: 'web',
              is_read: 0,
              created_by: 'wordpress_web',
              created_at: nowUtc,
              updated_at: nowUtc,
            },
          });
          if (!ins.ok) {
            throw new Error(
              (ins.data && (ins.data.message || ins.data.hint)) ||
                'Unable to record booking (HTTP ' + ins.status + ').'
            );
          }
          state.confirmedBooking = {
            booking_id: newId,
            reference: 'BK-' + newId.replace(/-/g, '').slice(0, 8).toUpperCase(),
            space_name: currentSpaceName(),
            booking_date: state.selectedDate,
            end_date: endIso,
            nights: state.nights,
            rate_kes: totalRate,
            status: 'pending',
          };
          state.step = 'done';
          return;
        }

        throw new Error(
          (rpc.data && (rpc.data.message || rpc.data.error)) ||
            'Booking submission failed (HTTP ' + rpc.status + ').'
        );
      } catch (err) {
        state.error = err && err.message ? err.message : 'Booking submission failed.';
      } finally {
        state.submitting = false;
        render();
      }
    }

    function rangeHasConflict(startIso, nights) {
      if (!startIso) return false;
      for (var i = 0; i < nights; i++) {
        if (state.bookedDates[addDays(startIso, i)]) return true;
      }
      return false;
    }

    function currentUnitRate() {
      if (state.bookingType === 'conference_hall') {
        return Number(state.conferenceHall.flat_rate_kes || 3000);
      }
      return state.selectedRoom ? Number(state.selectedRoom.nightly_rate || 0) : 0;
    }

    function currentSpaceName() {
      if (state.bookingType === 'conference_hall') {
        return state.conferenceHall.name || 'Conference Hall';
      }
      return state.selectedRoom ? state.selectedRoom.name : 'Room';
    }

    function stepList() {
      var list = [{ id: 'type', label: 'Space' }];
      if (state.bookingType === 'room') {
        list.push({ id: 'room', label: 'Room' });
      }
      list.push({ id: 'calendar', label: 'Date' });
      list.push({ id: 'details', label: 'Details' });
      return list;
    }

    function renderStepper() {
      var steps = stepList();
      var activeIdx = steps.findIndex(function (s) {
        return s.id === state.step;
      });
      if (state.step === 'done') activeIdx = steps.length;

      return (
        '<div class="smzb-stepper">' +
        steps
          .map(function (s, i) {
            var cls =
              'smzb-step-item' +
              (i === activeIdx ? ' is-active' : i < activeIdx ? ' is-done' : '');
            var badge = i < activeIdx ? ICONS.check : String(i + 1);
            var sep = i < steps.length - 1 ? '<span class="smzb-step-sep"></span>' : '';
            return (
              '<span class="' +
              cls +
              '"><span class="smzb-step-num">' +
              badge +
              '</span><span>' +
              esc(s.label) +
              '</span></span>' +
              sep
            );
          })
          .join('') +
        '</div>'
      );
    }

    function renderAlert(type, message) {
      if (!message) return '';
      return (
        '<div class="smzb-alert smzb-alert-' +
        type +
        '">' +
        ICONS.alert +
        '<span>' +
        esc(message) +
        '</span></div>'
      );
    }

    function renderCalendarBody() {
      var first = new Date(state.calYear, state.calMonth, 1);
      var pad = first.getDay();
      var daysInMonth = new Date(state.calYear, state.calMonth + 1, 0).getDate();
      var selectedRange = {};
      if (state.selectedDate) {
        for (var k = 0; k < state.nights; k++) {
          selectedRange[addDays(state.selectedDate, k)] = k === 0 ? 'start' : 'mid';
        }
      }

      var cells = '';
      for (var p = 0; p < pad; p++) {
        cells += '<div></div>';
      }
      for (var d = 1; d <= daysInMonth; d++) {
        var iso =
          state.calYear +
          '-' +
          String(state.calMonth + 1).padStart(2, '0') +
          '-' +
          String(d).padStart(2, '0');
        var isPast = iso < todayIso;
        var isBooked = Boolean(state.bookedDates[iso]);
        var disabled = isPast || isBooked;
        var cls = 'smzb-day';
        if (iso === todayIso) cls += ' is-today';
        if (isPast) cls += ' is-past';
        else if (isBooked) cls += ' is-booked';
        else if (selectedRange[iso] === 'start') cls += ' is-selected';
        else if (selectedRange[iso] === 'mid') cls += ' is-in-range';

        cells +=
          '<button type="button" class="' +
          cls +
          '" data-date="' +
          iso +
          '" ' +
          (disabled ? 'disabled' : '') +
          '><span>' +
          d +
          '</span>' +
          (isBooked ? '<span class="smzb-day-tag">Booked</span>' : '') +
          '</button>';
      }

      var conflict = rangeHasConflict(state.selectedDate, state.nights);
      var unitLabel = state.bookingType === 'conference_hall' ? 'Days' : 'Nights';
      var totalKes = currentUnitRate() * state.nights;

      return (
        '<h3 class="smzb-step-heading">Select a date for ' + esc(currentSpaceName()) + '</h3>' +
        '<p class="smzb-step-sub">' +
        (state.bookingType === 'conference_hall'
          ? 'Flat rate ' + esc(fmtMoney(currentUnitRate())) + ' per day. Unavailable dates cannot be selected.'
          : esc(fmtMoney(currentUnitRate())) + ' per night. Choose your check-in date from the calendar below.') +
        '</p>' +
        '<div class="smzb-cal-shell">' +
        '  <div class="smzb-cal-bar">' +
        '    <button type="button" class="smzb-cal-nav" data-action="prev-month" aria-label="Previous month">' +
        ICONS.chevLeft +
        '</button>' +
        '    <span class="smzb-cal-month">' + MONTHS[state.calMonth] + ' ' + state.calYear + '</span>' +
        '    <button type="button" class="smzb-cal-nav" data-action="next-month" aria-label="Next month">' +
        ICONS.chevRight +
        '</button>' +
        '  </div>' +
        (state.loadingDates
          ? '<div class="smzb-loader">Checking live availability...</div>'
          : '<div class="smzb-cal-weekdays">' +
            WEEKDAYS.map(function (w) {
              return '<span>' + w + '</span>';
            }).join('') +
            '</div><div class="smzb-cal-days">' +
            cells +
            '</div>') +
        '  <div class="smzb-legend">' +
        '    <span class="smzb-legend-item"><span class="smzb-legend-swatch" style="background:#fff;border:1px solid #d1d5db;"></span>Available</span>' +
        '    <span class="smzb-legend-item"><span class="smzb-legend-swatch" style="background:var(--smzb-accent);"></span>Selected</span>' +
        '    <span class="smzb-legend-item"><span class="smzb-legend-swatch" style="background:#fef2f2;border:1px solid #fecaca;"></span>Booked</span>' +
        '  </div>' +
        '</div>' +
        (state.selectedDate
          ? '<div class="smzb-duration-box">' +
            '  <div>' +
            '    <div class="smzb-meta-label">Selected Date</div>' +
            '    <div class="smzb-meta-val">' +
            esc(state.selectedDate) +
            (state.nights > 1 ? ' to ' + esc(addDays(state.selectedDate, state.nights - 1)) : '') +
            '    </div>' +
            '  </div>' +
            '  <div style="display:flex;align-items:center;gap:8px;">' +
            '    <label for="smzb-nights-input" style="font-size:13px;font-weight:500;">' +
            unitLabel +
            '</label>' +
            '    <input id="smzb-nights-input" type="number" min="1" max="30" class="smzb-input" style="width:72px;padding:7px 10px;" value="' +
            state.nights +
            '" />' +
            '  </div>' +
            '  <div style="text-align:right;">' +
            '    <div class="smzb-meta-label">Estimated Total</div>' +
            '    <div class="smzb-meta-val">' +
            esc(fmtMoney(totalKes)) +
            '</div>' +
            '  </div>' +
            '</div>'
          : '') +
        (conflict
          ? '<div style="margin-top:14px;">' +
            renderAlert(
              'error',
              'One or more days in the selected duration are already booked. Reduce the duration or choose a different start date.'
            ) +
            '</div>'
          : '') +
        '<div class="smzb-actions">' +
        '  <button type="button" class="smzb-btn smzb-btn-ghost" data-action="back">Back</button>' +
        '  <button type="button" class="smzb-btn smzb-btn-primary" data-action="to-details" ' +
        (!state.selectedDate || conflict ? 'disabled' : '') +
        '>Continue</button>' +
        '</div>'
      );
    }

    function renderBody() {
      if (state.loading) {
        return '<div class="smzb-loader">Loading available spaces...</div>';
      }

      var alertHtml = renderAlert('error', state.error);

      if (state.step === 'type') {
        var minRoomRate = state.rooms.length
          ? Math.min.apply(
              null,
              state.rooms.map(function (r) {
                return Number(r.nightly_rate || 0);
              })
            )
          : 0;
        return (
          alertHtml +
          '<h3 class="smzb-step-heading">Select booking type</h3>' +
          '<p class="smzb-step-sub">Choose a room or the conference hall to view live available dates.</p>' +
          '<div class="smzb-choice-grid">' +
          '  <button type="button" class="smzb-choice" data-pick-type="room">' +
          '    <span class="smzb-icon-box">' + ICONS.bed + '</span>' +
          '    <p class="smzb-choice-title">Accommodation Room</p>' +
          '    <p class="smzb-choice-desc">' +
          (state.rooms.length > 0
            ? state.rooms.length + ' room option' + (state.rooms.length === 1 ? '' : 's') + ' available for overnight stays.'
            : 'Browse guest rooms and check available stay dates.') +
          '</p>' +
          '    <div class="smzb-price-line"><span>' +
          (minRoomRate > 0 ? 'From ' + esc(fmtMoney(minRoomRate)) : 'View rooms') +
          '</span><span class="smzb-price-unit">' +
          (minRoomRate > 0 ? 'per night' : '') +
          '</span></div>' +
          '  </button>' +
          '  <button type="button" class="smzb-choice" data-pick-type="conference_hall">' +
          '    <span class="smzb-icon-box">' + ICONS.building + '</span>' +
          '    <p class="smzb-choice-title">Conference Hall</p>' +
          '    <p class="smzb-choice-desc">' + esc(state.conferenceHall.description) + '</p>' +
          '    <div class="smzb-price-line"><span>' +
          esc(fmtMoney(state.conferenceHall.flat_rate_kes || 3000)) +
          '</span><span class="smzb-price-unit">flat rate / day</span></div>' +
          '  </button>' +
          '</div>'
        );
      }

      if (state.step === 'room') {
        return (
          alertHtml +
          '<h3 class="smzb-step-heading">Choose a room</h3>' +
          '<p class="smzb-step-sub">Select your preferred room to view its availability calendar.</p>' +
          (state.rooms.length === 0
            ? renderAlert(
                'info',
                cfg.isAdmin
                  ? 'No active rooms were returned from Supabase Project 1. Create rooms in SMEazy POS -> Accommodation, click Sync Now in Settings -> Cloud Sync, then refresh this page.'
                  : 'No rooms are currently available for online booking. Please contact reception.'
              )
            : '<div class="smzb-rooms-grid">' +
              state.rooms
                .map(function (r) {
                  var sel =
                    state.selectedRoom && state.selectedRoom.item_id === r.item_id
                      ? ' is-selected'
                      : '';
                  return (
                    '<button type="button" class="smzb-choice' +
                    sel +
                    '" data-pick-room="' +
                    esc(r.item_id) +
                    '">' +
                    '  <p class="smzb-choice-title">' + esc(r.name) + '</p>' +
                    (r.description
                      ? '<p class="smzb-choice-desc">' + esc(r.description) + '</p>'
                      : '') +
                    '  <div class="smzb-price-line"><span>' +
                    esc(fmtMoney(r.nightly_rate)) +
                    '</span><span class="smzb-price-unit">per night</span></div>' +
                    '</button>'
                  );
                })
                .join('') +
              '</div>') +
          '<div class="smzb-actions">' +
          '  <button type="button" class="smzb-btn smzb-btn-ghost" data-action="back">Back</button>' +
          '  <span></span>' +
          '</div>'
        );
      }

      if (state.step === 'calendar') {
        return alertHtml + renderCalendarBody();
      }

      if (state.step === 'details') {
        var totalKes = currentUnitRate() * state.nights;
        var endIso = addDays(state.selectedDate, state.nights - 1);
        return (
          alertHtml +
          '<h3 class="smzb-step-heading">Guest details</h3>' +
          '<p class="smzb-step-sub">Provide your contact information to submit this reservation to reception.</p>' +
          '<div class="smzb-summary">' +
          '  <div><div class="smzb-meta-label">Space</div><div class="smzb-meta-val">' +
          esc(currentSpaceName()) +
          '</div></div>' +
          '  <div><div class="smzb-meta-label">Date</div><div class="smzb-meta-val">' +
          esc(state.selectedDate) +
          (endIso !== state.selectedDate ? ' to ' + esc(endIso) : '') +
          '</div></div>' +
          '  <div><div class="smzb-meta-label">Total</div><div class="smzb-meta-val">' +
          esc(fmtMoney(totalKes)) +
          '</div></div>' +
          '</div>' +
          '<form id="smzb-details-form">' +
          '  <div class="smzb-form-grid">' +
          '    <div class="smzb-field">' +
          '      <label for="smzb-name">Full Name or Organization *</label>' +
          '      <input id="smzb-name" type="text" required class="smzb-input" placeholder="Jane Wanjiku" value="' +
          esc(state.customerName) +
          '" />' +
          '    </div>' +
          '    <div class="smzb-field">' +
          '      <label for="smzb-phone">Phone Number *</label>' +
          '      <input id="smzb-phone" type="tel" required class="smzb-input" placeholder="0712 345 678" value="' +
          esc(state.customerPhone) +
          '" />' +
          '    </div>' +
          '    <div class="smzb-field">' +
          '      <label for="smzb-email">Email Address</label>' +
          '      <input id="smzb-email" type="email" class="smzb-input" placeholder="name@example.com" value="' +
          esc(state.customerEmail) +
          '" />' +
          '    </div>' +
          '    <div class="smzb-field">' +
          '      <label for="smzb-guests">' +
          (state.bookingType === 'conference_hall' ? 'Expected Attendees' : 'Number of Guests') +
          '</label>' +
          '      <input id="smzb-guests" type="number" min="1" max="500" class="smzb-input" value="' +
          state.guestsCount +
          '" />' +
          '    </div>' +
          '    <div class="smzb-field smzb-full">' +
          '      <label for="smzb-notes">Special Requests (Optional)</label>' +
          '      <textarea id="smzb-notes" rows="3" class="smzb-input" placeholder="Arrival time, seating layout, or equipment requirements">' +
          esc(state.notes) +
          '</textarea>' +
          '    </div>' +
          '  </div>' +
          '  <div class="smzb-actions">' +
          '    <button type="button" class="smzb-btn smzb-btn-ghost" data-action="back">Change Date</button>' +
          '    <button type="submit" class="smzb-btn smzb-btn-primary" ' +
          (state.submitting ? 'disabled' : '') +
          '>' +
          (state.submitting ? 'Submitting...' : 'Confirm Reservation (' + esc(fmtMoney(totalKes)) + ')') +
          '</button>' +
          '  </div>' +
          '</form>'
        );
      }

      if (state.step === 'done' && state.confirmedBooking) {
        var b = state.confirmedBooking;
        return (
          '<div class="smzb-success">' +
          '  <div class="smzb-success-icon">' + ICONS.checkLg + '</div>' +
          '  <h3 class="smzb-step-heading" style="font-size:20px;">Reservation Request Received</h3>' +
          '  <p class="smzb-step-sub" style="max-width:460px;margin:6px auto 0;">' +
          esc(cfg.successNote || 'Our reception desk has received your booking and will confirm shortly.') +
          '</p>' +
          '  <div class="smzb-ref">' + esc(b.reference || b.booking_id) + '</div>' +
          '  <div class="smzb-summary" style="text-align:left;max-width:520px;margin:0 auto 22px;">' +
          '    <div><div class="smzb-meta-label">Space</div><div class="smzb-meta-val">' + esc(b.space_name) + '</div></div>' +
          '    <div><div class="smzb-meta-label">Date</div><div class="smzb-meta-val">' +
          esc(b.booking_date) +
          (b.end_date && b.end_date !== b.booking_date ? ' to ' + esc(b.end_date) : '') +
          '</div></div>' +
          '    <div><div class="smzb-meta-label">Total</div><div class="smzb-meta-val">' + esc(fmtMoney(b.rate_kes)) + '</div></div>' +
          '  </div>' +
          '  <button type="button" class="smzb-btn smzb-btn-ghost" data-action="reset">Make Another Reservation</button>' +
          '</div>'
        );
      }

      return '';
    }

    function bindEvents() {
      root.querySelectorAll('[data-pick-type]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var t = btn.getAttribute('data-pick-type');
          state.bookingType = t;
          state.selectedRoom = null;
          state.selectedDate = '';
          state.nights = 1;
          state.guestsCount = t === 'conference_hall' ? 20 : 1;
          state.error = '';
          if (t === 'conference_hall') {
            state.step = 'calendar';
            loadMonthAvailability();
          } else {
            state.step = 'room';
            render();
          }
        });
      });

      root.querySelectorAll('[data-pick-room]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-pick-room');
          state.selectedRoom =
            state.rooms.find(function (r) {
              return r.item_id === id;
            }) || null;
          state.selectedDate = '';
          state.nights = 1;
          state.step = 'calendar';
          loadMonthAvailability();
        });
      });

      root.querySelectorAll('[data-date]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (btn.disabled) return;
          state.selectedDate = btn.getAttribute('data-date') || '';
          state.error = '';
          render();
        });
      });

      var nightsInput = root.querySelector('#smzb-nights-input');
      if (nightsInput) {
        nightsInput.addEventListener('change', function () {
          var v = parseInt(nightsInput.value || '1', 10);
          state.nights = Math.max(1, Math.min(30, isNaN(v) ? 1 : v));
          render();
        });
      }

      var prevBtn = root.querySelector('[data-action="prev-month"]');
      if (prevBtn) {
        prevBtn.addEventListener('click', function () {
          if (state.calMonth === 0) {
            state.calYear -= 1;
            state.calMonth = 11;
          } else {
            state.calMonth -= 1;
          }
          loadMonthAvailability();
        });
      }

      var nextBtn = root.querySelector('[data-action="next-month"]');
      if (nextBtn) {
        nextBtn.addEventListener('click', function () {
          if (state.calMonth === 11) {
            state.calYear += 1;
            state.calMonth = 0;
          } else {
            state.calMonth += 1;
          }
          loadMonthAvailability();
        });
      }

      var backBtn = root.querySelector('[data-action="back"]');
      if (backBtn) {
        backBtn.addEventListener('click', function () {
          state.error = '';
          if (state.step === 'details') {
            state.step = 'calendar';
          } else if (state.step === 'calendar') {
            state.step = state.bookingType === 'room' ? 'room' : 'type';
          } else {
            state.step = 'type';
          }
          render();
        });
      }

      var toDetailsBtn = root.querySelector('[data-action="to-details"]');
      if (toDetailsBtn) {
        toDetailsBtn.addEventListener('click', function () {
          if (!state.selectedDate || rangeHasConflict(state.selectedDate, state.nights)) return;
          state.step = 'details';
          render();
        });
      }

      var detailsForm = root.querySelector('#smzb-details-form');
      if (detailsForm) {
        var bindVal = function (sel, key) {
          var el = root.querySelector(sel);
          if (el) {
            el.addEventListener('input', function () {
              state[key] = el.value;
            });
          }
        };
        bindVal('#smzb-name', 'customerName');
        bindVal('#smzb-phone', 'customerPhone');
        bindVal('#smzb-email', 'customerEmail');
        bindVal('#smzb-guests', 'guestsCount');
        bindVal('#smzb-notes', 'notes');

        detailsForm.addEventListener('submit', function (ev) {
          ev.preventDefault();
          submitBooking();
        });
      }

      var resetBtn = root.querySelector('[data-action="reset"]');
      if (resetBtn) {
        resetBtn.addEventListener('click', function () {
          state.step = 'type';
          state.bookingType = null;
          state.selectedRoom = null;
          state.selectedDate = '';
          state.nights = 1;
          state.customerName = '';
          state.customerPhone = '';
          state.customerEmail = '';
          state.notes = '';
          state.confirmedBooking = null;
          state.error = '';
          render();
        });
      }
    }

    function render() {
      root.innerHTML =
        '<div class="smzb-card">' +
        '  <div class="smzb-header">' +
        (state.businessName ? '    <p class="smzb-eyebrow">' + esc(state.businessName) + '</p>' : '') +
        '    <h2 class="smzb-title">' + esc(cfg.title || 'Reserve a Room or Conference Hall') + '</h2>' +
        renderStepper() +
        '  </div>' +
        '  <div class="smzb-body">' +
        renderBody() +
        '  </div>' +
        '</div>';
      bindEvents();
    }

    loadCatalog();
  }

  function initAll() {
    document.querySelectorAll('[data-smzb-widget="1"]').forEach(mountWidget);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAll);
  } else {
    initAll();
  }
})();
