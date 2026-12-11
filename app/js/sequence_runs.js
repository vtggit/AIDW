'use strict';

const SequenceRuns = {
  _esc(str) {
    return HtmlEscape.text(str);
  },

  isTerminal(status) {
    return status === 'completed' || status === 'failed';
  },

  _effectiveStatus(status) {
    if (status == null || status === '') {
      return 'pending';
    }
    return status;
  },

  _hasValue(value) {
    return value !== null && value !== undefined && value !== '';
  },

  /** "label value" with the label alone when the value is empty. */
  _agePhrase(label, value) {
    return value === '' ? label : label + ' ' + value;
  },

  /**
   * The row's time cells: a readable start stamp (its title keeps the
   * server's original value), "took <span>" for a finished run, the
   * finished run's readable finished stamp, and — for a run that has
   * not finished yet — "running for <age>" once it has started, or
   * "waiting for <age>" from when it was created (the label alone when
   * the run carries no created time).
   */
  _runTimes(run, effectiveStatus, now) {
    if (typeof TimeFormat === 'undefined' || TimeFormat === null) {
      // A page that loads this module without time_format.js keeps the
      // plain raw-timestamp row.
      const startedAt = run.started_at ? ` ${this._esc(run.started_at)}` : '';
      const finishedAt = run.finished_at ? ` ${this._esc(run.finished_at)}` : '';
      if (startedAt || finishedAt) {
        return `<div>${startedAt}${finishedAt}</div>`;
      }
      return '';
    }
    const startedAt = run.started_at;
    const finishedAt = run.finished_at;
    let times = '';
    if (this._hasValue(startedAt)) {
      times += `<span data-testid="run-started" title="${this._esc(startedAt)}">${this._esc(TimeFormat.stamp(startedAt))}</span>`;
    }
    if (this._hasValue(startedAt) && this._hasValue(finishedAt)) {
      const duration = TimeFormat.span(startedAt, finishedAt);
      if (duration !== '') {
        times += `<span data-testid="run-duration">took ${this._esc(duration)}</span>`;
      }
    }
    if (this._hasValue(finishedAt)) {
      times += `<span title="${this._esc(finishedAt)}">${this._esc(TimeFormat.stamp(finishedAt))}</span>`;
    }
    if (effectiveStatus === 'running' || effectiveStatus === 'pending') {
      const created = run.created_at;
      let ageValue = '';
      let label = 'waiting for';
      if (this._hasValue(startedAt)) {
        label = 'running for';
        ageValue = TimeFormat.age(startedAt, now);
      } else if (this._hasValue(created)) {
        ageValue = TimeFormat.age(created, now);
      }
      times += `<span data-testid="run-age">${this._esc(this._agePhrase(label, ageValue))}</span>`;
    }
    return times;
  },

  renderRuns(runs) {
    if (!runs || runs.length === 0) {
      return '<div data-testid="runs-empty">No runs yet</div>';
    }
    const now = new Date();
    let html = '';
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i] || {};
      const effectiveStatus = this._effectiveStatus(run.status);

      html += `<div class="wh-run-row" data-testid="run-row" data-id="${this._esc(run.id)}">`;
      html += `${this._esc(run.name)}`;
      html += `<span data-testid="run-status" data-status="${this._esc(effectiveStatus)}">${this._esc(effectiveStatus)}</span>`;
      const times = this._runTimes(run, effectiveStatus, now);
      if (times !== '') {
        html += times;
      }
      html += `</div>`;
    }
    return html;
  },

  renderRunSteps(steps) {
    if (!steps || steps.length === 0) {
      return '<div data-testid="run-steps-empty">No steps recorded</div>';
    }
    let html = '';
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const effectiveStatus = this._effectiveStatus(step.status);
      const label = step.label || step.name || '';

      html += `<div data-testid="run-step-row" data-status="${this._esc(effectiveStatus)}">`;
      html += `${this._esc(label)}`;
      html += `</div>`;
    }
    return html;
  },

  _clearPolling() {
    if (this._pollInterval) {
      clearInterval(this._pollInterval);
      this._pollInterval = null;
    }
  },

  /**
   * The failed read's note (class "wh-empty wh-err", test id
   * "runs-load-error"): the sentence in its own element, with the test
   * id and the text the read's failure line has now, the read's
   * message — the ApiClient's error, nothing when there is none — as
   * text in its own element, and a Retry button (type "button") that
   * runs `onRetry`.  The message is assigned as text, so a payload of
   * markup renders literally instead of becoming elements.
   */
  _buildLoadNote(apiError, onRetry) {
    const note = document.createElement('div');
    note.className = 'wh-empty wh-err';
    note.setAttribute('data-testid', 'runs-load-error');

    const line = document.createElement('div');
    line.setAttribute('data-testid', 'runs-error');
    line.textContent = 'Could not load runs.';
    note.appendChild(line);

    const text = typeof apiError === 'string' && apiError.trim() !== '' ? apiError : '';
    if (text !== '') {
      const messageEl = document.createElement('div');
      messageEl.setAttribute('data-testid', 'runs-error-message');
      messageEl.textContent = text;
      note.appendChild(messageEl);
    }

    const retry = document.createElement('button');
    retry.type = 'button';
    retry.setAttribute('data-testid', 'runs-retry');
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => { onRetry(); });
    note.appendChild(retry);
    return note;
  },

  async init() {
    const container = document.querySelector('[data-panel="sequence-runs"]');
    if (!container) return;

    // The runs block starts with this heading while a sequence is
    // chosen — whether it lists runs, the empty note, or a load error.
    // Before a sequence is chosen the block keeps its pre-selection
    // note and no heading.
    const runsHeading = '<div data-testid="runs-heading">Run history</div>';

    // A monotonically increasing token per row selection: an in-flight
    // response from an earlier click must not overwrite the runs of a
    // row chosen afterwards.
    let selectionToken = 0;

    // The runs block's one error line: the message is set as text (the
    // server's message is untrusted) and an earlier press's line is
    // replaced.  It is appended to the block without rewriting the
    // block's HTML, so the Execute button keeps its handler; the
    // note's sentence element, which carries the same test id, is not
    // taken for the line.
    const showRunsError = (message) => {
      let line = null;
      for (const el of container.querySelectorAll('[data-testid="runs-error"]')) {
        if (!el.closest('[data-testid="runs-load-error"]')) {
          line = el;
          break;
        }
      }
      if (!line) {
        line = document.createElement('div');
        line.setAttribute('data-testid', 'runs-error');
        container.appendChild(line);
      }
      line.textContent = message;
    };

    // Redraw the block's content — heading, the executed run's steps,
    // the history — around the Execute button: the button keeps its
    // place and its handler, and an earlier press's error line or the
    // failed read's note goes with the rest of the old content.
    const redrawContent = (stepsHtml, runs) => {
      const button = container.querySelector('[data-testid="sequence-execute"]');
      for (const child of Array.from(container.children)) {
        if (child !== button) container.removeChild(child);
      }
      const tmp = document.createElement('div');
      tmp.innerHTML = runsHeading + stepsHtml + this.renderRuns(runs);
      while (tmp.firstChild) {
        container.insertBefore(tmp.firstChild, button);
      }
    };

    // The chosen sequence's runs: read and rendered into the block —
    // the heading, the history and the Execute button for an admin —
    // or, when the read fails, the heading and the failed read's note
    // after it, whose Retry reads this same sequence's runs again, and
    // not its flow.  The read on a choice and the read its note's
    // Retry re-sent are both owned by `token`, the choice that started
    // them, so a later choice still supersedes an earlier read's
    // answer.
    const loadRuns = async (id, token) => {
      // Ask the server for this sequence's runs (its sequence_id,
      // URL-encoded); the client-side filter below stays as a guard.
      const res = await ApiClient.get(
        '/sequence-runs?sequence_id=' + encodeURIComponent(id)
      );
      // A later row selection superseded this response: drop it.
      if (token !== selectionToken) return;
      if (!res.ok) {
        container.innerHTML = runsHeading;
        container.appendChild(this._buildLoadNote(res.error, () => loadRuns(id, token)));
        return;
      }

      const allRuns = Array.isArray(res.data) ? res.data : [];
      // The list may carry a null entry: skip it, or the filter's
      // read of its sequence_id throws.
      const filteredRuns = allRuns.filter(r => r != null && r.sequence_id === id);

      // Render heading + history + execute button (admin-only)
      let html = runsHeading + this.renderRuns(filteredRuns);
      if (Auth.isAdmin()) {
        html += `<button data-testid="sequence-execute" data-requires-role="admin">Execute</button>`;
      }
      container.innerHTML = html;

      // Bind execute click
      const executeBtn = container.querySelector('[data-testid="sequence-execute"]');
      if (!executeBtn) return;

      executeBtn.addEventListener('click', async () => {
        // The created run belongs to the sequence whose runs this
        // button sits under — the row whose choice drew it — not the
        // row chosen last: another row may be chosen while the press
        // is carried out.
        const pressToken = token;
        const history = filteredRuns;

        this._clearPolling();

        if (!Auth.isAdmin()) {
          showRunsError('Could not start a run. Not authorized to execute runs.');
          return;
        }

        // One run per press: the button is off before anything is
        // sent, so a press while a run is being created and started
        // sends nothing.
        executeBtn.disabled = true;

        // Create run
        const createRes = await ApiClient.post('/sequence-runs', {
          name: 'run-' + Date.now(),
          sequence_id: id,
        });

        if (!createRes.ok) {
          if (pressToken === selectionToken) {
            showRunsError('Could not start a run. ' + createRes.error);
          }
          executeBtn.disabled = false;
          return;
        }

        const run = createRes.data;
        const runId = run.id;

        // Execute run
        const execRes = await ApiClient.post(`/sequence-runs/${runId}/execute`);

        if (!execRes.ok) {
          if (pressToken === selectionToken) {
            showRunsError('Could not start a run. ' + execRes.error);
          }
          executeBtn.disabled = false;
          return;
        }

        const finalRun = execRes.data;

        // The run is created and started: the button is on again.
        executeBtn.disabled = false;

        // The selection moved while the press was carried out: the
        // run was created and started, but neither the run nor a
        // refused start's line is drawn into the runs of the row
        // chosen afterwards, and the run is not polled.
        if (pressToken !== selectionToken) return;

        // Render heading + steps + re-render history
        redrawContent(this.renderRunSteps(finalRun.steps || []), history.concat([finalRun]));

        // Poll until terminal
        const effectiveStatus = this._effectiveStatus(finalRun.status);
        if (this.isTerminal(effectiveStatus)) {
          return;
        }

        // One poll of the press's run: a refusal stops polling and
        // adds the failed read's note after the run's steps and
        // history, which stay — the block is not re-parsed — and the
        // note's Retry removes it and polls the run again, at once
        // and then on the same 2 s interval until the run finishes;
        // an answer with the run still running changes nothing; a
        // finished run redraws the block with the run listed at its
        // new status.  A later row selection may have superseded the
        // poll while it was in flight: its answer describes the
        // executed run of the earlier selection and must not
        // overwrite the runs of the row chosen afterwards.  Only the
        // answer is dropped: the selection already stopped this
        // press's interval, and a later press's run may be polling
        // now — its interval must keep running.
        const pollOnce = async () => {
          const pollRes = await ApiClient.get(`/sequence-runs/${runId}`);
          if (pressToken !== selectionToken) return 'stale';
          if (!pollRes.ok) {
            this._clearPolling();
            const note = this._buildLoadNote(pollRes.error, async () => {
              note.remove();
              if ((await pollOnce()) === 'running') startPolling();
            });
            const earlier = container.querySelector('[data-testid="runs-load-error"]');
            if (earlier) earlier.remove();
            container.appendChild(note);
            return 'stopped';
          }

          const polledRun = pollRes.data;
          const polledStatus = this._effectiveStatus(polledRun.status);
          if (!this.isTerminal(polledStatus)) return 'running';

          this._clearPolling();
          // The finished run stays listed, with its new status, after
          // the runs read before the press.
          redrawContent(this.renderRunSteps(polledRun.steps || []), history.concat([polledRun]));
          return 'done';
        };

        // The run's polling: the first poll goes out 2 s after the
        // press, and the note's Retry after a failed poll starts the
        // same interval again.
        const startPolling = () => {
          this._clearPolling();
          this._pollInterval = setInterval(() => {
            pollOnce();
          }, 2000);
        };

        startPolling();
      });
    };

    // Bind delegated click listener for sequence rows (rendered by sequences.js)
    document.addEventListener('click', async (e) => {
      const row = e.target.closest('[data-testid="sequence-row"]');
      if (!row) return;

      const id = row.dataset.id;
      const token = ++selectionToken;
      this._clearPolling();
      loadRuns(id, token);
    });
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SequenceRuns };
}
if (typeof window !== 'undefined') {
  window.SequenceRuns = SequenceRuns;
}
