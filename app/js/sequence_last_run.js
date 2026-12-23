'use strict';

const SequenceLastRun = {
  _esc(value) {
    try {
      if (typeof HtmlEscape !== 'undefined' && HtmlEscape && typeof HtmlEscape.text === 'function') {
        return HtmlEscape.text(value);
      }
    } catch (_err) {
      // Fall through to the text form below.
    }
    try {
      return String(value);
    } catch (_err) {
      return Object.prototype.toString.call(value);
    }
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

  _hasTime(value) {
    return value !== null && value !== undefined
      && !(typeof value === 'string' && value.trim() === '');
  },

  _status(run) {
    const status = run.status;
    if (status === null || status === undefined
        || (typeof status === 'string' && status.trim() === '')) {
      return 'pending';
    }
    try {
      return String(status);
    } catch (_err) {
      return 'pending';
    }
  },

  _reason(value) {
    if (value === null || value === undefined) return '';
    try {
      const text = String(value);
      return text.trim() === '' ? '' : text;
    } catch (_err) {
      return '';
    }
  },

  line(run) {
    let status = 'none';
    let words = 'Not run yet';
    let reason = '';
    try {
      if (run !== null && typeof run === 'object') {
        status = this._status(run);
        if (status === 'completed') {
          words = 'Last run' + (this._hasTime(run.finished_at) ? ' ' + this._stamp(run.finished_at) : '');
        } else if (status === 'running') {
          words = 'Running since' + (this._hasTime(run.started_at) ? ' ' + this._stamp(run.started_at) : '');
        } else if (status === 'pending') {
          words = 'Waiting to start';
        } else {
          words = 'Last run ' + status
            + (this._hasTime(run.finished_at) ? ' ' + this._stamp(run.finished_at) : '');
          reason = this._reason(run.error_detail);
        }
      }
    } catch (_err) {
      status = 'none';
      words = 'Not run yet';
      reason = '';
    }
    const title = reason !== '' ? ' title="' + this._esc(reason) + '"' : '';
    const host = document.createElement('div');
    host.innerHTML = '<span class="wh-seq-last" data-testid="sequence-last-run" data-status="'
      + this._esc(status) + '"' + title + '>' + this._esc(words) + '</span>';
    return host.firstChild;
  },

  follow(sequenceId, run) {
    try {
      if (typeof document === 'undefined' || sequenceId === null || sequenceId === undefined
          || sequenceId === '') {
        return;
      }
      let row = null;
      document.querySelectorAll('[data-testid="sequence-row"]').forEach((candidate) => {
        if (!row && candidate.dataset && String(candidate.dataset.id) === String(sequenceId)) {
          row = candidate;
        }
      });
      if (!row) return;
      const existing = row.querySelector('[data-testid="sequence-last-run"]');
      if (!existing) return;
      const next = this.line(run);
      if (next) existing.replaceWith(next);
    } catch (_err) {
      // A row that cannot be redrawn keeps the line it already shows.
    }
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SequenceLastRun };
}
if (typeof window !== 'undefined') {
  window.SequenceLastRun = SequenceLastRun;
}
