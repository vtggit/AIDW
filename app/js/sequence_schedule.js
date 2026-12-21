'use strict';

const SequenceSchedule = {
  _showToken: 0,

  _intervals: {
    hourly: 3600000,
    daily: 86400000,
    weekly: 604800000,
  },

  _words: {
    hourly: 'Every hour',
    daily: 'Every day',
    weekly: 'Every week',
  },

  _stamp(value) {
    try {
      if (typeof TimeFormat !== 'undefined' && TimeFormat && typeof TimeFormat.stamp === 'function') {
        return TimeFormat.stamp(value);
      }
    } catch (_err) {
      // Fall through to the text form below.
    }
    if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
      return '\u2014';
    }
    try {
      return String(value);
    } catch (_err) {
      return Object.prototype.toString.call(value);
    }
  },

  _parse(value) {
    try {
      if (typeof TimeFormat !== 'undefined' && TimeFormat && typeof TimeFormat.parse === 'function') {
        return TimeFormat.parse(value);
      }
    } catch (_err) {
      // Fall through to the native parser below.
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    return null;
  },

  _nowMs(now) {
    if (now instanceof Date) {
      const ms = now.getTime();
      return Number.isFinite(ms) ? ms : Date.now();
    }
    if (typeof now === 'number' && Number.isFinite(now)) return now;
    return Date.now();
  },

  _isAdmin() {
    try {
      return typeof Auth !== 'undefined' && Auth && typeof Auth.isAdmin === 'function' && Auth.isAdmin() === true;
    } catch (_err) {
      return false;
    }
  },

  describe(sequence, now) {
    try {
      const seq = sequence && typeof sequence === 'object' ? sequence : {};
      const raw = seq.schedule_cadence;
      if (typeof raw !== 'string' || raw.trim() === '' || seq.schedule_enabled === false) {
        return { value: '', words: 'Not scheduled', note: null };
      }
      const value = raw.trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(this._words, value)) {
        return { value: 'unknown', words: 'Unknown: ' + value, note: 'It never starts.' };
      }
      const last = seq.last_fired_at;
      if (last === null || last === undefined || (typeof last === 'string' && last.trim() === '')) {
        return { value, words: this._words[value], note: 'The first start is due now.' };
      }
      const lastStamp = this._stamp(last);
      const parsed = this._parse(last);
      if (!parsed) {
        return { value, words: this._words[value], note: 'Last start ' + lastStamp + ', next due now.' };
      }
      const nextMs = parsed.getTime() + this._intervals[value];
      if (nextMs <= this._nowMs(now)) {
        return { value, words: this._words[value], note: 'Last start ' + lastStamp + ', next due now.' };
      }
      return { value, words: this._words[value], note: 'Last start ' + lastStamp + ', next ' + this._stamp(new Date(nextMs)) + '.' };
    } catch (_err) {
      return { value: '', words: 'Not scheduled', note: null };
    }
  },

  show(sequence, onChanged) {
    const container = typeof document !== 'undefined'
      ? document.querySelector('[data-testid="sequence-schedule"]')
      : null;
    if (!container) return;
    this._showToken = (this._showToken || 0) + 1;
    const token = this._showToken;
    if (!sequence || typeof sequence !== 'object') {
      container.hidden = true;
      container.innerHTML = '';
      return;
    }
    const wasFocused = !!(typeof document !== 'undefined'
      && document.activeElement && container.contains(document.activeElement));
    const description = this.describe(sequence, Date.now());
    container.hidden = false;
    container.innerHTML = '';

    const label = document.createElement('label');
    label.className = 'seq-schedule-label';
    label.textContent = 'Schedule';

    if (this._isAdmin()) {
      label.setAttribute('for', 'sequence-schedule-picker');
      container.appendChild(label);
      const picker = document.createElement('select');
      picker.id = 'sequence-schedule-picker';
      picker.className = 'seq-schedule-picker';
      picker.setAttribute('data-testid', 'sequence-schedule-picker');
      picker.setAttribute('data-requires-role', 'admin');
      const options = [
        ['', 'Not scheduled'],
        ['hourly', 'Every hour'],
        ['daily', 'Every day'],
        ['weekly', 'Every week'],
      ];
      if (description.value === 'unknown') {
        options.push(['unknown', description.words]);
      }
      for (const [optionValue, optionText] of options) {
        const option = document.createElement('option');
        option.value = optionValue;
        option.textContent = optionText;
        picker.appendChild(option);
      }
      picker.value = description.value;

      const self = this;
      const original = sequence;
      picker.addEventListener('change', async () => {
        const value = picker.value;
        picker.disabled = true;
        const body = value === ''
          ? { schedule_enabled: false }
          : { schedule_cadence: value, schedule_enabled: true };
        let result;
        try {
          if (typeof ApiClient === 'undefined' || !ApiClient || typeof ApiClient.put !== 'function') {
            throw new Error('unknown error');
          }
          result = await ApiClient.put('/load-sequences/' + encodeURIComponent(String(original.id)), body);
        } catch (err) {
          result = { ok: false, error: err && err.message ? String(err.message) : 'unknown error' };
        }
        if (!result || typeof result !== 'object') {
          result = { ok: false, error: 'unknown error' };
        }
        if (token !== self._showToken) {
          if (result.ok && typeof onChanged === 'function') {
            try { onChanged(); } catch (_err) { /* the list read is best-effort here */ }
          }
          return;
        }
        if (result.ok) {
          const updated = result.data && typeof result.data === 'object' ? result.data : original;
          self.show(updated, onChanged);
          const freshPicker = typeof document !== 'undefined'
            ? document.querySelector('[data-testid="sequence-schedule-picker"]')
            : null;
          if (freshPicker) freshPicker.focus();
          if (typeof onChanged === 'function') {
            try { onChanged(); } catch (_err) { /* the list read is best-effort here */ }
          }
          return;
        }
        self.show(original, onChanged);
        const restoredPicker = typeof document !== 'undefined'
          ? document.querySelector('[data-testid="sequence-schedule-picker"]')
          : null;
        if (restoredPicker) restoredPicker.focus();
        const target = typeof document !== 'undefined'
          ? document.querySelector('[data-testid="sequence-schedule"]')
          : null;
        if (target) {
          const errorLine = document.createElement('div');
          errorLine.className = 'seq-schedule-error';
          errorLine.setAttribute('data-testid', 'sequence-schedule-error');
          errorLine.setAttribute('role', 'alert');
          const message = typeof result.error === 'string' && result.error.trim() !== '' ? result.error : 'unknown error';
          errorLine.textContent = 'Could not change the schedule. ' + message;
          target.appendChild(errorLine);
        }
      });
      container.appendChild(picker);
    } else {
      container.appendChild(label);
      const wordsEl = document.createElement('span');
      wordsEl.className = 'seq-schedule-words';
      wordsEl.setAttribute('data-testid', 'sequence-schedule-words');
      wordsEl.textContent = description.words;
      container.appendChild(wordsEl);
    }

    if (description.note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'seq-schedule-note';
      noteEl.setAttribute('data-testid', 'sequence-schedule-note');
      noteEl.textContent = description.note;
      container.appendChild(noteEl);
    }

    if (wasFocused) {
      const picker = container.querySelector('[data-testid="sequence-schedule-picker"]');
      if (picker) picker.focus();
    }
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SequenceSchedule };
}
if (typeof window !== 'undefined') {
  window.SequenceSchedule = SequenceSchedule;
}
