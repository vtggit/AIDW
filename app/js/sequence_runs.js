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
      let displayName = run.name;
      if (run.triggered_by === 'schedule') displayName = 'By schedule';
      else if (typeof run.name === 'string' && /^run-\d+$/.test(run.name)) displayName = 'By hand';

      rows += `<tr class="wh-run-row${reason !== '' ? ' has-error' : ''}" data-testid="run-row" data-id="${this._esc(run.id)}">`;
      rows += `<td data-testid="run-name">${this._esc(displayName)}</td>`;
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
    return '<div class="wh-runs-region" data-testid="runs-region" tabindex="0">'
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

  /** The word beside a step, or '' for a status with no word here. */
  _stepStateWord(status) {
    if (status === 'running') return 'Running';
    if (status === 'success' || status === 'completed') return 'Done';
    if (status === 'failed') return 'Failed';
    if (status === 'skipped') return 'Skipped';
    return '';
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
   * A step without a reason carries its state word in an element of
   * its own (data-testid "run-step-state") beside its row.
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

      html += `<div class="wh-run-step-line">`;
      html += `<div data-testid="run-step-row" data-status="${this._esc(effectiveStatus)}">`;
      html += `${this._esc(label)}`;
      if (reason !== '') {
        const prefix = effectiveStatus === 'failed'
          ? 'Failed: '
          : effectiveStatus === 'skipped' ? 'Skipped: ' : '';
        html += `<div class="wh-run-step-why" data-testid="run-step-why">${this._esc(prefix + reason)}</div>`;
      }
      html += `</div>`;
      if (reason === '') {
        const word = this._stepStateWord(effectiveStatus);
        if (word !== '') {
          html += `<div data-testid="run-step-state">${this._esc(word)}</div>`;
        }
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

    // The runs the block shows, in display order, and the sequence
    // whose runs drew the Execute button.  The block's own drawing
    // updates both, so a press uses the runs on screen rather than a
    // list captured when a button was drawn.
    let shownRuns = [];
    let buttonSequenceId = null;
    // The run whose steps stand above the history, and the shape
    // those steps were drawn from: an answer that draws the same
    // steps leaves their rows in place.
    let stepsRunId = null;
    let stepsShape = null;
    // Followed runs, by id: one interval each, stopped for one run
    // alone when its question is refused.  `failedPolls` holds the
    // runs in that bounded failure state until their Retry, and
    // `pollInFlight` keeps a run to one question at a time.
    const followed = new Map();
    const failedPolls = new Set();
    const pollInFlight = new Set();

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

    // The heading and the Execute button share the block's first line,
    // with the button ending it; notes and error lines go right below
    // that line, above the steps and the history.
    const headerAnchor = () => container.querySelector('[data-testid="sequence-execute"]')
      || container.querySelector('[data-testid="runs-heading"]');
    const insertBelowHeader = (node) => {
      const anchor = headerAnchor();
      if (anchor && anchor.nextSibling) container.insertBefore(node, anchor.nextSibling);
      else container.appendChild(node);
    };
    const clearRunsError = () => {
      container.querySelectorAll('[data-testid="runs-error"]').forEach((el) => {
        if (!el.closest('[data-testid="runs-load-error"]')) el.remove();
      });
    };
    const clearLoadNote = () => {
      container.querySelectorAll('[data-testid="runs-load-error"]').forEach((el) => el.remove());
    };

    // The runs block's one error line: the message is set as text (the
    // server's message is untrusted) and an earlier press's line is
    // replaced, right below the heading's line.  The block is not
    // rewritten, so the Execute button keeps its place and handler.
    const showRunsError = (message) => {
      clearRunsError();
      const line = document.createElement('div');
      line.setAttribute('data-testid', 'runs-error');
      line.setAttribute('role', 'alert');
      line.textContent = message;
      insertBelowHeader(line);
    };
    const showLoadNote = (apiError, onRetry) => {
      clearLoadNote();
      insertBelowHeader(this._buildLoadNote(apiError, onRetry));
    };

    // Draw the history in place: an existing runs-region keeps its
    // element, its scroll, and the keyboard; the steps and the
    // Execute button are not touched.  An empty history replaces it.
    const updateHistory = (runs) => {
      shownRuns = Array.isArray(runs) ? runs.slice() : [];
      const tmp = document.createElement('div');
      tmp.innerHTML = this.renderRuns(shownRuns);
      const newNode = tmp.firstElementChild;
      if (!newNode) return;
      const existing = container.querySelector('[data-testid="runs-region"]');
      const existingEmpty = container.querySelector('[data-testid="runs-empty"]');
      if (newNode.getAttribute('data-testid') === 'runs-region' && existing) {
        const top = existing.scrollTop;
        const left = existing.scrollLeft;
        existing.innerHTML = newNode.innerHTML;
        existing.scrollTop = top;
        existing.scrollLeft = left;
        return;
      }
      const anchor = existing || existingEmpty;
      if (anchor) {
        anchor.replaceWith(newNode);
      } else {
        const stepsHolder = container.querySelector('.seq-run-steps');
        if (stepsHolder) container.insertBefore(newNode, stepsHolder.nextSibling);
        else container.appendChild(newNode);
      }
    };

    const clearSteps = () => {
      stepsRunId = null;
      stepsShape = null;
      const holder = container.querySelector('.seq-run-steps');
      if (holder) holder.remove();
    };

    // Draw a run's steps above the history.  The holder keeps its
    // element while a run's steps change, and an answer drawing the
    // same steps leaves every step row in place.
    const updateStepsForRun = (run) => {
      if (!run || typeof run !== 'object') return;
      const shape = this._drawnShape(run);
      if (stepsRunId !== null && String(stepsRunId) === String(run.id)
          && stepsShape === shape && container.querySelector('.seq-run-steps')) return;
      stepsRunId = run.id;
      stepsShape = shape;
      let holder = container.querySelector('.seq-run-steps');
      if (!holder) {
        holder = document.createElement('div');
        holder.className = 'seq-run-steps';
        const historyNode = container.querySelector(
          '[data-testid="runs-region"], [data-testid="runs-empty"]');
        if (historyNode) container.insertBefore(holder, historyNode);
        else container.appendChild(holder);
      }
      holder.innerHTML = this.renderRunSteps(run.steps || [], run.status);
    };

    // The reason a refused start shows: the string `detail` of the
    // JSON error body when present, otherwise the HTTP status line.
    const startReason = (result) => {
      const body = result && result._responseBody;
      if (body && typeof body.detail === 'string' && body.detail !== '') return body.detail;
      if (result && typeof result.status === 'number') {
        return 'Request failed (HTTP ' + result.status + ').';
      }
      if (result && typeof result.error === 'string' && result.error !== '') return result.error;
      return 'Request failed.';
    };

    const isHidden = () => {
      if (document.hidden) return true;
      const section = container.closest ? container.closest('section.wh-panel') : null;
      if (section && (section.hidden || (section.hasAttribute
          && section.hasAttribute('hidden')))) return true;
      return false;
    };

    const stopFollowingRun = (runId) => {
      const key = String(runId);
      if (followed.has(key)) {
        clearInterval(followed.get(key));
        followed.delete(key);
      }
    };
    const stopAllPolling = () => {
      followed.forEach((interval) => clearInterval(interval));
      followed.clear();
      failedPolls.clear();
    };
    const startFollowingRun = (runId) => {
      const key = String(runId);
      if (followed.has(key)) return;
      followed.set(key, setInterval(() => { pollRun(runId, { checkHidden: true }); }, 2000));
    };

    // One question for one run.  A tick while the tab or the tool is
    // hidden, or while a question for this run is still out, asks
    // nothing.  A refusal stops this run alone, in the bounded
    // failure state its note's Retry restarts; an answer refreshes
    // the history (so ages go on) and, for the run whose steps are
    // shown, its steps when they have changed.
    const pollRun = async (runId, opts) => {
      const checkHidden = !!(opts && opts.checkHidden);
      if (checkHidden && isHidden()) return 'skipped';
      const key = String(runId);
      if (pollInFlight.has(key)) return 'in-flight';
      pollInFlight.add(key);
      const generationAtSend = pollGeneration;
      const sequenceAtSend = activeSequenceId;
      try {
        const pollRes = await ApiClient.get('/sequence-runs/' + encodeURIComponent(runId));
        if (generationAtSend !== pollGeneration || sequenceAtSend !== activeSequenceId) {
          return 'stale';
        }
        if (!pollRes.ok) {
          stopFollowingRun(runId);
          failedPolls.add(key);
          showLoadNote(pollRes.error, retryFailedPolls);
          return 'stopped';
        }
        const polledRun = pollRes.data;
        if (!polledRun || typeof polledRun !== 'object' || polledRun.id == null
            || polledRun.id === '') {
          stopFollowingRun(runId);
          failedPolls.add(key);
          showLoadNote(null, retryFailedPolls);
          return 'stopped';
        }
        const index = shownRuns.findIndex((r) => r && String(r.id) === String(polledRun.id));
        if (index >= 0) shownRuns[index] = polledRun;
        else shownRuns.unshift(polledRun);
        if (stepsRunId !== null && String(stepsRunId) === String(polledRun.id)) {
          updateStepsForRun(polledRun);
        }
        updateHistory(shownRuns);
        if (index === 0) followLast(sequenceAtSend, polledRun);
        if (this.isTerminal(this._effectiveStatus(polledRun.status))) {
          stopFollowingRun(runId);
          return 'done';
        }
        return 'running';
      } catch (_err) {
        stopFollowingRun(runId);
        failedPolls.add(key);
        showLoadNote(null, retryFailedPolls);
        return 'stopped';
      } finally {
        pollInFlight.delete(key);
      }
    };

    const retryFailedPolls = async () => {
      const failed = Array.from(failedPolls);
      failedPolls.clear();
      clearLoadNote();
      for (const runId of failed) {
        const result = await pollRun(runId, { checkHidden: false });
        if (result === 'running') startFollowingRun(runId);
      }
    };

    // Follow the unfinished runs standing before the first finished
    // one of a list: each is asked every 2 s, and the first one's
    // steps are asked for at once, with nothing said of them until
    // the answer comes.
    const setupFollowing = (runs) => {
      stopAllPolling();
      clearSteps();
      const followedRuns = [];
      for (const run of runs) {
        if (!run || typeof run !== 'object') continue;
        if (this.isTerminal(this._effectiveStatus(run.status))) break;
        followedRuns.push(run);
      }
      if (followedRuns.length === 0) return;
      stepsRunId = followedRuns[0].id;
      stepsShape = null;
      followedRuns.forEach((run) => startFollowingRun(run.id));
      pollRun(followedRuns[0].id, { checkHidden: false });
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
        buttonSequenceId = null;
        shownRuns = [];
        clearSteps();
        clearRunsError();
        container.innerHTML = runsHeading;
        insertBelowHeader(this._buildLoadNote(res.error, () => loadRuns(id, token)));
        return;
      }

      const allRuns = Array.isArray(res.data) ? res.data : [];
      // The list may carry a null entry: skip it, or the filter's
      // read of its sequence_id throws.
      const filteredRuns = allRuns.filter(r => r != null && r.sequence_id === id);

      // Render heading + history + execute button (admin-only),
      // keeping an Execute button already on screen in its element:
      // the heading stays first, the button ends its line.
      const existingBtn = container.querySelector('[data-testid="sequence-execute"]');
      if (existingBtn) existingBtn.remove();
      container.innerHTML = runsHeading;
      clearSteps();
      clearRunsError();
      if (Auth.isAdmin()) {
        const btn = existingBtn || document.createElement('button');
        btn.setAttribute('data-testid', 'sequence-execute');
        btn.setAttribute('data-requires-role', 'admin');
        btn.textContent = 'Execute';
        btn.removeAttribute('disabled');
        btn.removeAttribute('aria-disabled');
        container.appendChild(btn);
      }
      buttonSequenceId = id;
      updateHistory(filteredRuns);
      // The "No runs yet" empty state is not the sequence's runs on screen:
      // a re-read of it goes to the skeleton rows.
      runsOnScreenId = filteredRuns.length > 0 ? id : null;
      followLast(id, filteredRuns.length > 0 ? filteredRuns[0] : null);
      setupFollowing(filteredRuns);
    };

    // Execute, delegated so a button kept across a re-read still
    // works: the run belongs to the sequence whose runs drew the
    // button, not the row chosen while the press is carried out.
    container.addEventListener('click', async (e) => {
      const executeBtn = e.target.closest('[data-testid="sequence-execute"]');
      if (!executeBtn) return;
      if (e.detail > 1) return;
      if (executeBtn.disabled || executeBtn.getAttribute('aria-disabled') === 'true') return;
      if (!Auth.isAdmin()) {
        showRunsError('Could not start a run. Not authorized to execute runs.');
        return;
      }
      const id = buttonSequenceId || activeSequenceId;
      if (!id) return;
      executeBtn.removeAttribute('disabled');
      executeBtn.disabled = false;
      executeBtn.setAttribute('aria-disabled', 'true');
      try {
        const createRes = await ApiClient.post('/sequence-runs', {
          name: 'run-' + Date.now(),
          sequence_id: id,
        });
        if (!createRes.ok) {
          if (activeSequenceId === id) {
            showRunsError('Could not start a run. ' + startReason(createRes));
          }
          return;
        }
        const run = createRes.data;
        if (run == null || typeof run !== 'object' || run.id == null || run.id === '') {
          if (activeSequenceId === id) {
            showRunsError('Could not start a run. '
              + (createRes.error || 'The server did not return a run.'));
          }
          return;
        }
        const execRes = await ApiClient.post(
          '/sequence-runs/' + encodeURIComponent(run.id) + '/execute');
        if (!execRes.ok) {
          if (activeSequenceId === id) {
            showRunsError('Could not start a run. ' + startReason(execRes));
          }
          return;
        }
        const finalRun = execRes.data;
        if (finalRun && typeof finalRun === 'object') {
          followLast(id, finalRun);
        }
        if (activeSequenceId !== id) return;
        // A run without a usable id cannot be drawn or followed.
        if (!finalRun || typeof finalRun !== 'object' || finalRun.id == null
            || finalRun.id === '') return;
        pollGeneration += 1;
        container.removeAttribute('aria-busy');
        clearRunsError();
        clearLoadNote();
        updateStepsForRun(finalRun);
        updateHistory([finalRun].concat(
          shownRuns.filter((r) => r && String(r.id) !== String(finalRun.id))));
        // The run that was started comes first, so the history goes to
        // its top, where that run stands.
        const region = container.querySelector('[data-testid="runs-region"]');
        if (region) region.scrollTop = 0;
        runsOnScreenId = id;
        if (!this.isTerminal(this._effectiveStatus(finalRun.status))) {
          startFollowingRun(finalRun.id);
        }
      } catch (_err) {
        if (activeSequenceId === id) {
          showRunsError('Could not start a run. Request failed.');
        }
      } finally {
        executeBtn.removeAttribute('aria-disabled');
      }
    });

    // Bind delegated click listener for sequence rows (rendered by sequences.js)
    document.addEventListener('click', async (e) => {
      const row = e.target.closest('[data-testid="sequence-row"]');
      if (!row) return;

      const id = row.dataset.id;
      const token = ++selectionToken;
      activeSequenceId = id;
      // The choice ends polling: what its own poll may later be
      // compared against starts fresh, and its answer no longer
      // draws anything — a press of this sequence's Execute button
      // takes ownership of the block again.
      pollGeneration += 1;
      stopAllPolling();
      clearRunsError();
      clearLoadNote();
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
