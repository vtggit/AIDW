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

  /** A reason as text: missing, null and blank values count as none. */
  _reason(value) {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return text.trim() === '' ? '' : text;
  },

  /** "label value" with the label alone when the value is empty. */
  _agePhrase(label, value) {
    return value === '' ? label : label + ' ' + value;
  },

  /**
   * The run's time cells for the runs table: `{ started, finished,
   * took }`, the three `<td>` elements a row holds after its name and
   * status cells.  The Started cell holds the readable start stamp
   * (the server's original value in its title), the Finished cell the
   * readable finish stamp, and the Took cell the run's age while it
   * has not finished ("running for" from its start, "waiting for"
   * from its creation, the label alone when it carries no created
   * time), and otherwise the span between the two stamps, with no
   * "took" before it.  A cell with nothing to show reads an em dash
   * (—): Started with no start, Finished with no finish, Took for a
   * finished run without both stamps, and Took when both stamps exist
   * but the computed span is empty.  Without TimeFormat loaded,
   * Started and Finished hold the server's raw values as text inside
   * their run-started and run-finished spans (testids and titles
   * kept), and Took an em dash.
   */
  _timeCells(run, effectiveStatus, now) {
    // The em dash is a constant of this method alone: every Studio
    // script shares one global scope, so a name at the top of this
    // script would collide with another script's.
    const EM_DASH = '\u2014';
    const startedAt = run.started_at;
    const finishedAt = run.finished_at;
    const hasTimeFormat = typeof TimeFormat !== 'undefined' && TimeFormat !== null;

    const stampCell = (testId, value) => {
      if (!this._hasValue(value)) {
        return '<td><span data-testid="' + testId + '">' + EM_DASH + '</span></td>';
      }
      const text = hasTimeFormat ? this._esc(TimeFormat.stamp(value)) : this._esc(value);
      return '<td><span data-testid="' + testId + '" title="' + this._esc(value) + '">'
        + text + '</span></td>';
    };

    let took;
    if (!hasTimeFormat) {
      took = '<td>' + EM_DASH + '</td>';
    } else if (effectiveStatus === 'running' || effectiveStatus === 'pending') {
      let ageValue = '';
      let label = 'waiting for';
      if (this._hasValue(startedAt)) {
        label = 'running for';
        ageValue = TimeFormat.age(startedAt, now);
      } else if (this._hasValue(run.created_at)) {
        ageValue = TimeFormat.age(run.created_at, now);
      }
      took = '<td><span data-testid="run-age">'
        + this._esc(this._agePhrase(label, ageValue)) + '</span></td>';
    } else if (this._hasValue(startedAt) && this._hasValue(finishedAt)) {
      const duration = TimeFormat.span(startedAt, finishedAt);
      took = duration === ''
        ? '<td>' + EM_DASH + '</td>'
        : '<td><span data-testid="run-duration">' + this._esc(duration) + '</span></td>';
    } else {
      took = '<td>' + EM_DASH + '</td>';
    }
    return {
      started: stampCell('run-started', startedAt),
      finished: stampCell('run-finished', finishedAt),
      took,
    };
  },

  /**
   * The run history: one .wh-runs-region element (data-testid
   * "runs-region") holding one .wh-runs-table element (data-testid
   * "runs-table") — a header row naming the five columns (Run, Status,
   * Started, Finished, Took) and one .wh-run-row element (data-testid
   * "run-row") per run, in the order given, its cells the run's name
   * (td data-testid "run-name"), its status pill and the time cells
   * `_timeCells` returns.
   * A run with a reason marks its row has-error and puts the reason
   * in a row of its own (tr.wh-run-error-row) right after the run's
   * row: one td.wh-run-error (data-testid "run-error", colspan "5")
   * whose one div holds the reason as text.
   * With no runs the history's empty state: one .wh-empty-state
   * element (data-testid "runs-empty") holding the
   * h3.wh-empty-state-title "No runs yet" and the
   * p.wh-empty-state-copy's one sentence, with nothing in it to
   * press.  Styled by the shared empty state alone.
   */
  renderRuns(runs) {
    if (!Array.isArray(runs) || runs.length === 0) {
      return '<div class="wh-empty-state" data-testid="runs-empty">'
        + '<h3 class="wh-empty-state-title">No runs yet</h3>'
        + '<p class="wh-empty-state-copy">Each run of this sequence appears here, whether an admin presses Execute or its schedule starts it.</p>'
        + '</div>';
    }
    const now = new Date();
    let rows = '';
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i] || {};
      const effectiveStatus = this._effectiveStatus(run.status);
      const cells = this._timeCells(run, effectiveStatus, now);
      const reason = this._reason(run.error_detail);

      rows += `<tr class="wh-run-row${reason !== '' ? ' has-error' : ''}" data-testid="run-row" data-id="${this._esc(run.id)}">`;
      rows += `<td data-testid="run-name">${this._esc(run.name)}</td>`;
      rows += `<td><span data-testid="run-status" data-status="${this._esc(effectiveStatus)}">${this._esc(effectiveStatus)}</span></td>`;
      rows += cells.started;
      rows += cells.finished;
      rows += cells.took;
      rows += `</tr>`;
      if (reason !== '') {
        rows += '<tr class="wh-run-error-row">'
          + '<td class="wh-run-error" data-testid="run-error" colspan="5"><div>'
          + this._esc(reason) + '</div></td></tr>';
      }
    }
    return '<div class="wh-runs-region" data-testid="runs-region">'
      + '<table class="wh-runs-table" data-testid="runs-table">'
      + '<thead><tr>'
      + '<th scope="col">Run</th>'
      + '<th scope="col">Status</th>'
      + '<th scope="col">Started</th>'
      + '<th scope="col">Finished</th>'
      + '<th scope="col">Took</th>'
      + '</tr></thead>'
      + '<tbody>' + rows + '</tbody>'
      + '</table>'
      + '</div>';
  },

  /**
   * The run's steps: one row per step, carrying the step status the
   * API sent (`running`, `success`, `failed`, `skipped`) in
   * `data-status`.  With none recorded the line depends on the run
   * `runStatus` describes: a run that has not finished waits for its
   * first step, a finished one has nothing to show.
   * A step with a reason puts it in a line under its name
   * (div.wh-run-step-why, data-testid "run-step-why") inside the
   * step's row, prefixed "Failed: " for a failed step and
   * "Skipped: " for a skipped one, the reason alone for any other
   * status.
   * A steps payload that is not a list is no steps — iterating it
   * would draw a row per character of it.
   */
  renderRunSteps(steps, runStatus) {
    const list = Array.isArray(steps) ? steps : [];
    if (list.length === 0) {
      return this.isTerminal(this._effectiveStatus(runStatus))
        ? '<div data-testid="run-steps-empty">No steps recorded</div>'
        : '<div data-testid="run-steps-waiting">Waiting for the first step to start.</div>';
    }
    let html = '';
    for (let i = 0; i < list.length; i++) {
      // The list may carry a null entry: it draws a row of no label and
      // no recorded status, the row `_drawnShape` counts for it.
      const step = list[i] || {};
      const effectiveStatus = this._effectiveStatus(step.status);
      const label = step.label || step.name || '';
      const reason = this._reason(step.error_detail);

      html += `<div data-testid="run-step-row" data-status="${this._esc(effectiveStatus)}">`;
      html += `${this._esc(label)}`;
      if (reason !== '') {
        const prefix = effectiveStatus === 'failed'
          ? 'Failed: '
          : effectiveStatus === 'skipped' ? 'Skipped: ' : '';
        html += `<div class="wh-run-step-why" data-testid="run-step-why">${this._esc(prefix + reason)}</div>`;
      }
      html += `</div>`;
    }
    return html;
  },

  /**
   * What the block shows for one run: its effective status and its
   * reason, and per step its effective status, label and reason.
   * Two runs with the same shape draw the same rows, so an answer
   * whose shape is the one already on screen needs no redraw.
   */
  _drawnShape(run) {
    const safeRun = run || {};
    const steps = Array.isArray(safeRun.steps) ? safeRun.steps : [];
    return JSON.stringify([
      this._effectiveStatus(safeRun.status),
      this._reason(safeRun.error_detail),
      steps.map(step => [
        this._effectiveStatus(step ? step.status : null),
        step ? (step.label || step.name || '') : '',
        step ? this._reason(step.error_detail) : '',
      ]),
    ]);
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

  /**
   * The block's skeleton rows while a runs read is out and no runs of
   * the read's sequence are on screen: one .wh-skel-list element (the
   * given test id, aria-hidden) holding three .wh-skel bars and no
   * text, so the block never empties and refills.  It carries no
   * control.
   */
  _skeletonRows(testId) {
    return '<div class="wh-skel-list" data-testid="' + testId + '" aria-hidden="true">'
      + '<div class="wh-skel"></div>'
      + '<div class="wh-skel wh-skel-short"></div>'
      + '<div class="wh-skel wh-skel-wide"></div>'
      + '</div>';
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

    // The id of the sequence whose run rows are on screen, or null
    // (the pre-selection prompt, the skeleton rows, the "No runs yet"
    // empty state or the failed read's note): a read of that same sequence's
    // runs keeps the rows — with their Execute button — on screen
    // until the answer; any other read goes to the heading and the
    // skeleton rows.
    let runsOnScreenId = null;

    // The shape the block shows for the run whose poll is active — see
    // `_drawnShape` — or null while no run of a press is being polled.
    // A row choice and a new press both set it, so a poll's answer is
    // never compared against a shape drawn for another sequence or
    // another run.
    let drawnShape = null;

    // The sequence the latest row choice selected, or null before any
    // choice.  A press of an Execute button belongs to the sequence
    // whose runs drew that button: what it starts is drawn while that
    // sequence is still chosen — a re-choice of its row keeps the block
    // — and not at all after another row took the block over.
    let activeSequenceId = null;

    // Identifies the poll whose answers may draw the block: a row
    // choice and a press that takes the block over both move it on, so
    // the answer of an earlier run's poll, still in flight, draws
    // nothing and stops the current run's polling no more than the
    // other way round, and a runs read that went out before the press
    // drops its answer rather than overwriting the run the press drew.
    let pollGeneration = 0;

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

    // Redraw one sequence's last-run line from a run, when the
    // module that draws it is loaded.  It touches only that
    // sequence's row, so a run started for a sequence no longer
    // chosen still updates its own row.
    const followLast = (sequenceId, run) => {
      try {
        if (typeof SequenceLastRun !== 'undefined' && SequenceLastRun
            && typeof SequenceLastRun.follow === 'function') {
          SequenceLastRun.follow(sequenceId, run);
        }
      } catch (_err) {
        // A line that cannot be redrawn keeps the one it already shows.
      }
    };

    // The chosen sequence's runs: read and rendered into the block —
    // the heading, the history and the Execute button for an admin —
    // or, when the read fails, the heading and the failed read's note
    // after it, whose Retry reads this same sequence's runs again, and
    // not its flow.  While a read is out the block carries
    // aria-busy="true", set only for the latest selection token; with
    // no runs of the read's sequence on screen — the prompt, another
    // sequence's runs, the empty state or the note — it holds the
    // heading and the skeleton rows, and the same sequence's runs
    // stay, with their Execute button, until the answer.  The answer
    // to the latest read removes the busy mark whatever it is; the
    // read on a choice and the read its note's Retry re-sent are both
    // owned by `token`, the choice that started them, so a later
    // choice still supersedes an earlier read's answer.
    const loadRuns = async (id, token) => {
      // The block's loading state: the busy mark goes on only for the
      // latest selection token, and the heading with the skeleton
      // rows replace everything that is not the read's sequence's
      // runs already on screen, which stay until the answer.
      if (token === selectionToken) {
        container.setAttribute('aria-busy', 'true');
        const sameRunsOnScreen =
          runsOnScreenId !== null &&
          runsOnScreenId === id &&
          container.querySelector('[data-testid="run-row"]') !== null;
        if (!sameRunsOnScreen) {
          container.innerHTML = runsHeading + this._skeletonRows('runs-loading');
        }
      }
      // Ask the server for this sequence's runs (its sequence_id,
      // URL-encoded); the client-side filter below stays as a guard.
      const generationAtSend = pollGeneration;
      const res = await ApiClient.get(
        '/sequence-runs?sequence_id=' + encodeURIComponent(id)
      );
      // A later row selection superseded this response: drop it — it
      // neither fills the block nor clears its busy mark.
      if (token !== selectionToken) return;
      // A press of this block's Execute button took the block over
      // while the read was out: its answer's list predates the run the
      // press drew, so it must not overwrite it.
      if (generationAtSend !== pollGeneration) return;
      // The answer to the latest read removes the busy mark, whatever
      // the answer is.
      container.removeAttribute('aria-busy');
      if (!res.ok) {
        runsOnScreenId = null;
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
      // The "No runs yet" empty state is not the sequence's runs on screen:
      // a re-read of it goes to the skeleton rows.
      runsOnScreenId = filteredRuns.length > 0 ? id : null;
      followLast(id, filteredRuns.length > 0 ? filteredRuns[0] : null);

      // Bind execute click
      const executeBtn = container.querySelector('[data-testid="sequence-execute"]');
      if (!executeBtn) return;

      executeBtn.addEventListener('click', async () => {
        // The created run belongs to the sequence whose runs this
        // button sits under — the row whose choice drew it — not the
        // row chosen last: another row may be chosen while the press
        // is carried out.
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
          if (activeSequenceId === id) {
            showRunsError('Could not start a run. ' + createRes.error);
          }
          executeBtn.disabled = false;
          return;
        }

        // The create may answer with no run: nothing to execute, so
        // the press stops with the failed-press line and the button on
        // again, and the block keeps what it shows.
        const run = createRes.data;
        if (run == null || run.id == null || run.id === '') {
          if (activeSequenceId === id) {
            showRunsError('Could not start a run. '
              + (createRes.error || 'The server did not return a run.'));
          }
          executeBtn.disabled = false;
          return;
        }
        const runId = run.id;

        // Execute run
        const execRes = await ApiClient.post(`/sequence-runs/${runId}/execute`);

        if (!execRes.ok) {
          if (activeSequenceId === id) {
            showRunsError('Could not start a run. ' + execRes.error);
          }
          executeBtn.disabled = false;
          return;
        }

        const finalRun = execRes.data;

        // The started run is the newest of its sequence whether or
        // not the block still shows this sequence: its row's line
        // follows it even when the press's block is dropped below.
        if (finalRun && typeof finalRun === 'object') {
          followLast(id, finalRun);
        }

        // The run is created and started: the button is on again.
        executeBtn.disabled = false;

        // Another row was chosen while the press was carried out: the
        // run was created and started, but neither the run nor a
        // refused start's line is drawn into the runs of the row
        // chosen afterwards, and the run is not polled.  Choosing the
        // sequence whose button was pressed again keeps this block, so
        // its run is drawn and polled like any other press.
        if (activeSequenceId !== id) return;

        // The block shows this press's run from here on: the answer of
        // an earlier press's poll, still in flight, finds its
        // generation superseded and draws nothing.
        const generation = ++pollGeneration;
        // The block is drawn, not loading: the busy mark the re-read
        // that is still out set for it goes off with the draw.
        container.removeAttribute('aria-busy');

        // Render heading + steps + re-render history
        drawnShape = this._drawnShape(finalRun);
        redrawContent(
          this.renderRunSteps(finalRun.steps || [], finalRun.status),
          history.concat([finalRun])
        );
        runsOnScreenId = id;

        // Poll until terminal
        const effectiveStatus = this._effectiveStatus(finalRun.status);
        if (this.isTerminal(effectiveStatus)) {
          return;
        }

        // One poll of the press's run: a refusal stops polling and
        // adds the failed read's note after the run's steps and
        // history, which stay — the block is not re-parsed — and the
        // note's Retry removes it and polls the run again, at once
        // and then on the same 2 s interval until the run finishes; an
        // answer that shows the run and its steps as the block already
        // shows them leaves every element in place, and any other
        // answer redraws the block with them — a finished run with the
        // run listed at its new status.  A later row selection may
        // have superseded the poll while it was in flight: its answer
        // describes the executed run of the earlier selection and must
        // not overwrite the runs of the row chosen afterwards.  The
        // same holds for a newer press of this block's own Execute
        // button, which took the block over: only the answer is
        // dropped, and the run the block shows now keeps polling.
        const pollOnce = async () => {
          const pollRes = await ApiClient.get(`/sequence-runs/${runId}`);
          if (generation !== pollGeneration) return 'stale';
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
          const terminal = this.isTerminal(polledStatus);
          const shape = this._drawnShape(polledRun);
          // Nothing new to show: the steps and the run's row already
          // on screen are what the answer describes, so they stay —
          // no element is replaced — and the polling goes on.
          if (shape === drawnShape && !terminal) return 'running';

          if (terminal) this._clearPolling();
          drawnShape = shape;
          // The finished run stays listed, with its new status, after
          // the runs read before the press.
          redrawContent(
            this.renderRunSteps(polledRun.steps || [], polledRun.status),
            history.concat([polledRun])
          );
          followLast(id, polledRun);
          runsOnScreenId = id;
          return terminal ? 'done' : 'running';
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
      activeSequenceId = id;
      // The choice ends the poll of an earlier press: what its own poll
      // may later be compared against starts fresh, and its answer no
      // longer draws anything — a press of this sequence's Execute
      // button takes ownership of the block again.
      drawnShape = null;
      pollGeneration += 1;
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
