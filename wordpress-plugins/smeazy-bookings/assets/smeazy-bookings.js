(function () {
  'use strict';

  var cfg = window.SMEAZY_BOOKINGS_CONFIG || {};
  var WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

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

  function fmtMoney(amount) {
    var cur = cfg.currency || 'KES';
    return cur + ' ' + Number(amount || 0).toLocaleString();
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function callRpc(fnName, params) {
    var url = String(cfg.supabaseUrl || '').replace(/\/+$/, '') + '/rest/v1/rpc/' + fnName;
    var res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: cfg.supabaseAnonKey,
        Authorization: 'Bearer ' + cfg.supabaseAnonKey,
      },
      body: JSON.stringify(params || {}),
    });
    var data = await res.json().catch(function () {
      return null;
    });
    if (!res.ok) {
      throw new Error((data && (data.message || data.error)) || 'Server error (' + res.status + ')');
    }
    return data;
  }

  function mountWidget(root) {
    var now = new Date();
    var todayIso = toIso(now);

    var state = {
      loading: true,
      submitting: false,
      error: '',
      businessId: cfg.businessId || '',
      businessName: cfg.venueName || '',
      rooms: [],
      conferenceHall: { item_id: null, name: 'Conference Hall', flat_rate_kes: 3000, description: cfg.hallDescription || '' },

      // Dynamic progressive steps:
      // 'type' -> ('room' ONLY if bookingType === 'room') -> 'calendar' -> 'details' -> 'done'
      step: 'type',
      bookingType: null, // 'room' | 'conference_hall'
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

    async function loadCatalog() {
      state.loading = true;
      state.error = '';
      render();
      try {
        var res = await callRpc('get_public_booking_catalog', {
          p_business_id: state.businessId || null,
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Could not load booking spaces.');
        }
        state.businessId = res.business_id || state.businessId;
        if (!state.businessName && res.business_name) state.businessName = res.business_name;
        state.rooms = Array.isArray(res.rooms) ? res.rooms : [];
        if (res.conference_hall) {
          state.conferenceHall = Object.assign({}, state.conferenceHall, res.conference_hall);
          if (cfg.hallDescription) state.conferenceHall.description = cfg.hallDescription;
        }
      } catch (err) {
        state.error = err && err.message ? err.message : 'Unable to connect to booking calendar.';
      } finally {
        state.loading = false;
        render();
      }
    }

    async function loadMonthAvailability() {
      if (!state.bookingType || !state.businessId) return;
      state.loadingDates = true;
      state.error = '';
      render();
      try {
        var first = new Date(state.calYear, state.calMonth, 1);
        var last = new Date(state.calYear, state.calMonth + 2, 0); // load 2 months so multi-night stays across month boundary validate cleanly
        var res = await callRpc('get_public_booked_dates', {
          p_business_id: state.businessId,
          p_booking_type: state.bookingType,
          p_item_id: state.bookingType === 'room' && state.selectedRoom ? state.selectedRoom.item_id : null,
          p_start_date: toIso(first),
          p_end_date: toIso(last),
        });
        var map = {};
        if (res && Array.isArray(res.booked_dates)) {
          res.booked_dates.forEach(function (d) {
            map[d] = true;
          });
        }
        state.bookedDates = map;
      } catch (err) {
        state.error = err && err.message ? err.message : 'Could not fetch availability.';
      } finally {
        state.loadingDates = false;
        render();
      }
    }

    function rangeHasConflict(startIso, nights) {
      if (!startIso) return false;
      for (var i = 0; i < nights; i++) {
        var d = addDays(startIso, i);
        if (state.bookedDates[d]) return true;
      }
      return false;
    }

    function currentUnitRate() {
      if (state.bookingType === 'conference_hall') return Number(state.conferenceHall.flat_rate_kes || 3000);
      return state.selectedRoom ? Number(state.selectedRoom.nightly_rate || 0) : 0;
    }

    function currentSpaceName() {
      if (state.bookingType === 'conference_hall') return state.conferenceHall.name || 'Conference Hall';
      return state.selectedRoom ? state.selectedRoom.name : 'Room';
    }

    function stepList() {
      var list = [{ id: 'type', label: '1. Space Type' }];
      if (state.bookingType === 'room') {
        list.push({ id: 'room', label: '2. Choose Room' });
        list.push({ id: 'calendar', label: '3. Pick Date' });
        list.push({ id: 'details', label: '4. Your Details' });
      } else {
        list.push({ id: 'calendar', label: '2. Pick Date' });
        list.push({ id: 'details', label: '3. Your Details' });
      }
      return list;
    }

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
        var res = await callRpc('create_public_web_booking', {
          p_business_id: state.businessId,
          p_booking_type: state.bookingType,
          p_item_id: state.bookingType === 'room' && state.selectedRoom ? state.selectedRoom.item_id : state.conferenceHall.item_id || null,
          p_booking_date: state.selectedDate,
          p_nights: state.nights,
          p_customer_name: state.customerName.trim(),
          p_customer_phone: state.customerPhone.trim(),
          p_customer_email: state.customerEmail.trim() || null,
          p_guests_count: Math.max(1, Number(state.guestsCount) || 1),
          p_notes: state.notes.trim() || null,
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.message) || 'Could not complete booking. That date may have just been taken.');
        }
        state.confirmedBooking = res;
        state.step = 'done';
      } catch (err) {
        state.error = err && err.message ? err.message : 'Booking submission failed.';
      } finally {
        state.submitting = false;
        render();
      }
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
            var cls = 'smzb-step-pill' + (i === activeIdx ? ' is-active' : i < activeIdx ? ' is-done' : '');
            return '<span class="' + cls + '">' + (i < activeIdx ? '✓ ' : '') + esc(s.label) + '</span>';
          })
          .join('') +
        '</div>'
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
          '>' +
          '<span>' +
          d +
          '</span>' +
          (isBooked ? '<span class="smzb-day-tag">Booked</span>' : '') +
          '</button>';
      }

      var conflict = rangeHasConflict(state.selectedDate, state.nights);
      var unitLabel = state.bookingType === 'conference_hall' ? 'Day(s)' : 'Night(s)';
      var totalKes = currentUnitRate() * state.nights;

      return (
        '<h3 class="smzb-step-heading">Choose an Available Date for ' + esc(currentSpaceName()) + '</h3>' +
        '<p class="smzb-step-sub">' +
        (state.bookingType === 'conference_hall'
          ? 'Flat rate ' + esc(fmtMoney(currentUnitRate())) + ' per day. Unavailable dates are marked in red.'
          : esc(fmtMoney(currentUnitRate())) + ' per night. Pick your check-in date from the available dates below.') +
        '</p>' +
        '<div class="smzb-cal-bar">' +
        '  <button type="button" class="smzb-cal-nav" data-action="prev-month">&larr; Prev</button>' +
        '  <span class="smzb-cal-month">' + MONTHS[state.calMonth] + ' ' + state.calYear + '</span>' +
        '  <button type="button" class="smzb-cal-nav" data-action="next-month">Next &rarr;</button>' +
        '</div>' +
        (state.loadingDates
          ? '<div class="smzb-loader">Checking live availability...</div>'
          : '<div class="smzb-cal-weekdays">' +
            WEEKDAYS.map(function (w) {
              return '<span>' + w + '</span>';
            }).join('') +
            '</div>' +
            '<div class="smzb-cal-days">' +
            cells +
            '</div>') +
        '<div class="smzb-legend">' +
        '  <span><i class="smzb-legend-dot" style="background:#ffffff;border:1px solid #cbd5e1;"></i>Available</span>' +
        '  <span><i class="smzb-legend-dot" style="background:var(--smzb-accent);"></i>Selected</span>' +
        '  <span><i class="smzb-legend-dot" style="background:#ef4444;"></i>Already Booked</span>' +
        '</div>' +
        (state.selectedDate
          ? '<div class="smzb-duration-box">' +
            '  <div>' +
            '    <div style="font-size:12px;color:#64748b;">Selected Date</div>' +
            '    <strong style="font-size:15px;">' +
            esc(state.selectedDate) +
            (state.nights > 1 ? ' &rarr; ' + esc(addDays(state.selectedDate, state.nights - 1)) : '') +
            '</strong>' +
            '  </div>' +
            '  <div style="display:flex;align-items:center;gap:8px;">' +
            '    <label for="smzb-nights-input" style="font-size:13px;font-weight:600;">' +
            unitLabel +
            ':</label>' +
            '    <input id="smzb-nights-input" type="number" min="1" max="30" class="smzb-input" style="width:74px;padding:6px 8px;" value="' +
            state.nights +
            '" />' +
            '  </div>' +
            '  <div style="text-align:right;">' +
            '    <div style="font-size:12px;color:#64748b;">Estimated Total</div>' +
            '    <strong style="font-size:16px;color:var(--smzb-accent);">' +
            esc(fmtMoney(totalKes)) +
            '</strong>' +
            '  </div>' +
            '</div>'
          : '') +
        (conflict
          ? '<div class="smzb-alert smzb-alert-error" style="margin-top:12px;">One or more days in your selected ' +
            state.nights +
            '-' +
            (state.bookingType === 'conference_hall' ? 'day' : 'night') +
            ' range are already booked. Reduce duration or choose another date.</div>'
          : '') +
        '<div class="smzb-actions">' +
        '  <button type="button" class="smzb-btn smzb-btn-ghost" data-action="back">&larr; Back</button>' +
        '  <button type="button" class="smzb-btn smzb-btn-primary" data-action="to-details" ' +
        (!state.selectedDate || conflict ? 'disabled' : '') +
        '>Continue to Details &rarr;</button>' +
        '</div>'
      );
    }

    function renderBody() {
      if (state.loading) {
        return '<div class="smzb-loader">Loading live spaces &amp; rates...</div>';
      }

      var alertHtml = state.error
        ? '<div class="smzb-alert smzb-alert-error">' + esc(state.error) + '</div>'
        : '';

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
          '<h3 class="smzb-step-heading">What would you like to book?</h3>' +
          '<p class="smzb-step-sub">Select a booking option below to see live availability.</p>' +
          '<div class="smzb-choice-grid">' +
          '  <button type="button" class="smzb-choice" data-pick-type="room">' +
          '    <span class="smzb-choice-icon">🛏️</span>' +
          '    <p class="smzb-choice-title">Accommodation Room</p>' +
          '    <p class="smzb-choice-desc">Choose from ' +
          (state.rooms.length > 0 ? state.rooms.length + ' available room option(s)' : 'our comfortable guest rooms') +
          ' and pick your stay dates.</p>' +
          '    <span class="smzb-price-tag">' +
          (minRoomRate > 0 ? 'From ' + esc(fmtMoney(minRoomRate)) + ' / night' : 'View Room Rates') +
          '</span>' +
          '  </button>' +
          '  <button type="button" class="smzb-choice" data-pick-type="conference_hall">' +
          '    <span class="smzb-choice-icon">🏛️</span>' +
          '    <p class="smzb-choice-title">Conference Hall</p>' +
          '    <p class="smzb-choice-desc">' +
          esc(state.conferenceHall.description || 'Full-day Conference Hall booking.') +
          '</p>' +
          '    <span class="smzb-price-tag">Flat Rate · ' +
          esc(fmtMoney(state.conferenceHall.flat_rate_kes || 3000)) +
          ' / day</span>' +
          '  </button>' +
          '</div>'
        );
      }

      if (state.step === 'room') {
        return (
          alertHtml +
          '<h3 class="smzb-step-heading">Select Your Room</h3>' +
          '<p class="smzb-step-sub">Choose a room to check its live available dates on our calendar.</p>' +
          (state.rooms.length === 0
            ? '<div class="smzb-alert smzb-alert-info">No rooms have been published yet. Please check back or contact reception.</div>'
            : '<div class="smzb-rooms-grid">' +
              state.rooms
                .map(function (r) {
                  var sel = state.selectedRoom && state.selectedRoom.item_id === r.item_id ? ' is-selected' : '';
                  return (
                    '<button type="button" class="smzb-choice' +
                    sel +
                    '" data-pick-room="' +
                    esc(r.item_id) +
                    '">' +
                    '  <p class="smzb-choice-title">' +
                    esc(r.name) +
                    '</p>' +
                    (r.description ? '<p class="smzb-choice-desc">' + esc(r.description) + '</p>' : '') +
                    '  <span class="smzb-price-tag">' +
                    esc(fmtMoney(r.nightly_rate)) +
                    ' / night</span>' +
                    '</button>'
                  );
                })
                .join('') +
              '</div>') +
          '<div class="smzb-actions">' +
          '  <button type="button" class="smzb-btn smzb-btn-ghost" data-action="back">&larr; Back</button>' +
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
          '<h3 class="smzb-step-heading">Complete Your Reservation</h3>' +
          '<p class="smzb-step-sub">Enter your contact details below — reception receives your booking immediately.</p>' +
          '<div class="smzb-summary">' +
          '  <div><div style="color:#4338ca;font-size:11px;font-weight:700;text-transform:uppercase;">Space</div><strong>' +
          esc(currentSpaceName()) +
          '</strong></div>' +
          '  <div><div style="color:#4338ca;font-size:11px;font-weight:700;text-transform:uppercase;">Date(s)</div><strong>' +
          esc(state.selectedDate) +
          (endIso !== state.selectedDate ? ' &rarr; ' + esc(endIso) : '') +
          '</strong></div>' +
          '  <div><div style="color:#4338ca;font-size:11px;font-weight:700;text-transform:uppercase;">Total</div><strong>' +
          esc(fmtMoney(totalKes)) +
          '</strong></div>' +
          '</div>' +
          '<form id="smzb-details-form">' +
          '  <div class="smzb-form-grid">' +
          '    <div class="smzb-field">' +
          '      <label for="smzb-name">Full Name / Organization *</label>' +
          '      <input id="smzb-name" type="text" required class="smzb-input" placeholder="e.g. Grace Wanjiku" value="' +
          esc(state.customerName) +
          '" />' +
          '    </div>' +
          '    <div class="smzb-field">' +
          '      <label for="smzb-phone">Phone Number *</label>' +
          '      <input id="smzb-phone" type="tel" required class="smzb-input" placeholder="e.g. 0712 345 678" value="' +
          esc(state.customerPhone) +
          '" />' +
          '    </div>' +
          '    <div class="smzb-field">' +
          '      <label for="smzb-email">Email Address (optional)</label>' +
          '      <input id="smzb-email" type="email" class="smzb-input" placeholder="you@example.com" value="' +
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
          '      <label for="smzb-notes">Special Requests / Notes (optional)</label>' +
          '      <textarea id="smzb-notes" rows="3" class="smzb-input" placeholder="Arrival time, seating layout, projector, extra bed...">' +
          esc(state.notes) +
          '</textarea>' +
          '    </div>' +
          '  </div>' +
          '  <div class="smzb-actions">' +
          '    <button type="button" class="smzb-btn smzb-btn-ghost" data-action="back">&larr; Change Date</button>' +
          '    <button type="submit" class="smzb-btn smzb-btn-primary" ' +
          (state.submitting ? 'disabled' : '') +
          '>' +
          (state.submitting ? 'Submitting Booking...' : 'Confirm Booking (' + esc(fmtMoney(totalKes)) + ')') +
          '</button>' +
          '  </div>' +
          '</form>'
        );
      }

      if (state.step === 'done' && state.confirmedBooking) {
        var b = state.confirmedBooking;
        return (
          '<div class="smzb-success">' +
          '  <div class="smzb-success-badge">✓</div>' +
          '  <h3 class="smzb-step-heading" style="font-size:20px;">Booking Request Received!</h3>' +
          '  <p class="smzb-step-sub" style="margin-bottom:8px;">' +
          esc(cfg.successNote || 'Our reception team has received your booking and will confirm shortly.') +
          '</p>' +
          '  <div class="smzb-ref">' +
          esc(b.reference || b.booking_id) +
          '</div>' +
          '  <div class="smzb-summary" style="text-align:left;max-width:480px;margin:0 auto 20px;">' +
          '    <div><div style="font-size:11px;color:#4338ca;font-weight:700;">SPACE</div><strong>' +
          esc(b.space_name) +
          '</strong></div>' +
          '    <div><div style="font-size:11px;color:#4338ca;font-weight:700;">DATE(S)</div><strong>' +
          esc(b.booking_date) +
          (b.end_date && b.end_date !== b.booking_date ? ' &rarr; ' + esc(b.end_date) : '') +
          '</strong></div>' +
          '    <div><div style="font-size:11px;color:#4338ca;font-weight:700;">TOTAL</div><strong>' +
          esc(fmtMoney(b.rate_kes)) +
          '</strong></div>' +
          '  </div>' +
          '  <button type="button" class="smzb-btn smzb-btn-ghost" data-action="reset">Make Another Booking</button>' +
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
          state.selectedRoom = state.rooms.find(function (r) {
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
        (state.businessName ? '    <p class="smzb-venue">' + esc(state.businessName) + '</p>' : '') +
        '    <h2 class="smzb-title">' +
        esc(cfg.title || 'Book Your Room or Conference Hall') +
        '</h2>' +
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

  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('[data-smzb-widget="1"]').forEach(mountWidget);
  });
})();
