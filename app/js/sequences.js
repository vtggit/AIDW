'use strict';

const Sequences = {
  _esc(str) {
    return HtmlEscape.text(str);
  },

  renderList(sequences) {
    const createBtn = Auth.isAdmin() ? '<button data-testid="sequence-create" data-requires-role="admin">Create sequence</button>' : '';
    const input = '<input data-testid="sequence-name-input" aria-label="Sequence name" placeholder="Sequence name">';
    const emptyState = this._emptyState();
    const items = Array.isArray(sequences) ? sequences : [];
    if (items.length === 0) {
      return input + createBtn + emptyState;
    }
    let html = '';
    for (let i = 0; i < items.length; i++) {
      const seq = items[i];
      // A null hole in the array is not a sequence: skip it rather than
      // crash reading its id and name.
      if (!seq) continue;
      let when = null;
      let rowHtml = '';
      if (typeof seq.schedule_cadence === 'string' && seq.schedule_cadence.trim() !== ''
          && typeof SequenceSchedule !== 'undefined' && SequenceSchedule
          && typeof SequenceSchedule.describe === 'function') {
        try {
          const described = SequenceSchedule.describe(seq, Date.now());
          if (described && typeof described.words === 'string') when = described.words;
        } catch (_err) {
          when = null;
        }
      }
      if (when !== null) {
        rowHtml = `<div class="wh-seq-row" data-testid="sequence-row" data-id="${this._esc(seq.id)}" tabindex="0"><span class="wh-seq-name">${this._esc(seq.name)}</span><span class="wh-seq-when" data-testid="sequence-when">${this._esc(when)}</span></div>`;
      } else {
        rowHtml = `<div class="wh-seq-row" data-testid="sequence-row" data-id="${this._esc(seq.id)}" tabindex="0"><span class="wh-seq-name">${this._esc(seq.name)}</span></div>`;
      }
      if (seq !== null && typeof seq === 'object' && seq.last_run !== undefined
          && typeof SequenceLastRun !== 'undefined' && SequenceLastRun
          && typeof SequenceLastRun.line === 'function') {
        try {
          const lineEl = SequenceLastRun.line(seq.last_run);
          if (lineEl) {
            const wrap = document.createElement('div');
            wrap.innerHTML = rowHtml;
            const rowEl = wrap.firstElementChild;
            if (rowEl) {
              rowEl.appendChild(lineEl);
              rowHtml = rowEl.outerHTML;
            }
          }
        } catch (_err) {
          // A line that cannot be drawn leaves the row without one.
        }
      }
      html += rowHtml;
    }
    if (html === '') {
      // Every element was null: the terminal state is the empty state.
      return input + createBtn + emptyState;
    }
    return input + createBtn + html;
  },

  /**
   * The list's empty state: one .wh-empty-state element (data-testid
   * "sequences-empty") holding the h3.wh-empty-state-title "No load
   * sequences yet" and the p.wh-empty-state-copy's one sentence, role-
   * aware — an admin is told the sequences appear as they create them,
   * anyone else that an admin creates one — and, for an admin only,
   * the "Create a sequence" button (data-testid "sequences-start");
   * nothing else in it is to press.  Styled by the shared empty state
   * alone.
   */
  _emptyState() {
    const copy = Auth.isAdmin()
      ? 'Sequences appear here as you create them above; each runs its pipelines in step order.'
      : 'Sequences appear here once an admin creates one; each runs its pipelines in step order.';
    const start = Auth.isAdmin()
      ? ' <button type="button" class="btn btn-secondary" data-testid="sequences-start" data-requires-role="admin">Create a sequence</button>'
      : '';
    return '<div class="wh-empty-state" data-testid="sequences-empty">'
      + '<h3 class="wh-empty-state-title">No load sequences yet</h3>'
      + '<p class="wh-empty-state-copy">' + copy + '</p>'
      + start
      + '</div>';
  },

  renderFlow(bpmnXml) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(bpmnXml, 'application/xml');

    // Check for parse errors: a failed parse yields an error document
    // whose ROOT element is <parsererror>.  Check the root only, so a
    // <parsererror> element inside the (valid) user content is not
    // mistaken for a parse failure.
    const root = doc.documentElement;
    if (!root || root.localName === 'parsererror') {
      return '<div data-testid="flow-error">Could not render the flow diagram.</div>';
    }

    // Find process elements using namespace-aware lookup
    const bpmnNs = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
    let processes = doc.getElementsByTagNameNS(bpmnNs, 'process');

    // Fallback: try prefixed name or any namespace
    if (processes.length === 0) {
      processes = doc.getElementsByTagName('bpmn:process');
    }
    if (processes.length === 0) {
      processes = doc.getElementsByTagNameNS('*', 'process');
    }

    if (processes.length === 0) {
      return '<div data-testid="flow-error">Could not render the flow diagram.</div>';
    }

    // The diagram is the first process's: a document holding several
    // processes renders the first one's steps only, never the others'.
    const process = processes[0];

    // Find that process's serviceTask elements in document order
    let tasks = process.getElementsByTagNameNS(bpmnNs, 'serviceTask');
    if (tasks.length === 0) {
      tasks = process.getElementsByTagName('bpmn:serviceTask');
    }
    if (tasks.length === 0) {
      tasks = process.getElementsByTagNameNS('*', 'serviceTask');
    }

    // Build horizontal flow layout: start → [arrow + step]* → arrow → end,
    // wrapping to the next line when the pane runs out of room.
    let html = '<div class="wh-flow">';
    html += '<div class="wh-flow-node" data-testid="flow-start">Start</div>';

    for (let i = 0; i < tasks.length; i++) {
      const name = tasks[i].getAttribute('name') || '';
      html += '<div class="wh-flow-arrow"></div>';
      html += `<div class="wh-flow-node" data-testid="flow-step">${this._esc(name)}</div>`;
    }

    html += '<div class="wh-flow-arrow"></div>';
    html += '<div class="wh-flow-node" data-testid="flow-end">End</div>';
    html += '</div>';
    if (tasks.length === 0) {
      html += '<div data-testid="flow-empty">This sequence has no steps yet.</div>';
    }

    return html;
  },

  downloadName(processKey) {
    return processKey + '.bpmn';
  },

  /**
   * While the shell shows the tool's section, mark main.wh-main so
   * css/sequences.css can lock the tool to the viewport height
   * (desktop): the document and the main .aidw-scroll region must not
   * scroll — only the list pane's rows and the detail pane do. The
   * shell toggles the section's hidden attribute when switching tools;
   * the observer follows it.
   */
  _bindFit(section) {
    if (!section || !section.closest) return;
    const main = section.closest('main.wh-main');
    if (!main) return;
    const sync = () => main.classList.toggle('sequences-open', !section.hidden);
    sync();
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(sync);
    observer.observe(section, { attributes: true, attributeFilter: ['hidden'] });
  },

  /**
   * Render the list into the pane: the name input and the Create button
   * (renderList emits them first) move into the fixed head, and the
   * rows — or the empty/error note — go into the rows area that scrolls
   * on its own below them.
   */
  _commitList(rowsEl, headEl, data, createInfo) {
    // The head and the rows are about to be replaced: remember what a
    // person had typed and where the keyboard was, so a re-read does
    // not lose either.  A successful create has emptied the field
    // already when it still held the name that was sent, so a field
    // that is empty, or still holds that name, means nobody went on
    // and the new row takes the keyboard.  A newer name typed
    // meanwhile stays, with the keyboard.
    const oldInput = headEl ? headEl.querySelector('[data-testid="sequence-name-input"]') : null;
    const oldInputValue = oldInput ? oldInput.value : null;
    const oldActive = document.activeElement;
    const inputHadFocus = !!(oldInput && oldActive === oldInput);
    const buttonHadFocus = !!(oldActive && typeof oldActive.matches === 'function'
      && oldActive.matches('[data-testid="sequence-create"]'));
    let activeRowId = null;
    if (oldActive && typeof oldActive.matches === 'function'
        && oldActive.matches('[data-testid="sequence-row"]')
        && oldActive.dataset && oldActive.dataset.id !== undefined) {
      activeRowId = oldActive.dataset.id;
    }
    const tmp = document.createElement('div');
    tmp.innerHTML = this.renderList(data);
    if (headEl) {
      headEl.textContent = '';
      const input = tmp.querySelector('[data-testid="sequence-name-input"]');
      const createBtn = tmp.querySelector('[data-testid="sequence-create"]');
      if (input) headEl.appendChild(input);
      if (createBtn) headEl.appendChild(createBtn);
    }
    rowsEl.innerHTML = '';
    Array.from(tmp.children).forEach((child) => {
      if (child.matches('[data-testid="sequence-name-input"], [data-testid="sequence-create"]')) return;
      rowsEl.appendChild(child);
    });
    const newInput = headEl ? headEl.querySelector('[data-testid="sequence-name-input"]') : null;
    if (newInput && oldInputValue !== null) {
      const sentName = createInfo && typeof createInfo.name === 'string' ? createInfo.name : null;
      const nobodyWentOn = oldInputValue === '' || oldInputValue.trim() === sentName;
      if (sentName !== null && nobodyWentOn) {
        newInput.value = '';
        if ((inputHadFocus || buttonHadFocus) && activeRowId === null) {
          let targetRow = null;
          if (createInfo.id !== undefined && createInfo.id !== null && createInfo.id !== '') {
            rowsEl.querySelectorAll('[data-testid="sequence-row"]').forEach((r) => {
              if (!targetRow && r.dataset && String(r.dataset.id) === String(createInfo.id)) targetRow = r;
            });
          }
          if (!targetRow) {
            rowsEl.querySelectorAll('[data-testid="sequence-row"]').forEach((r) => {
              if (targetRow) return;
              const nameEl = r.querySelector('.wh-seq-name');
              if (nameEl && nameEl.textContent.trim() === sentName) targetRow = r;
            });
          }
          if (targetRow) targetRow.focus();
          else newInput.focus();
        }
      } else {
        newInput.value = oldInputValue;
        if (inputHadFocus) newInput.focus();
        else if (buttonHadFocus) {
          const newCreateBtn = headEl.querySelector('[data-testid="sequence-create"]');
          if (newCreateBtn) newCreateBtn.focus();
        }
      }
    }
    if (activeRowId !== null) {
      let targetRow = null;
      rowsEl.querySelectorAll('[data-testid="sequence-row"]').forEach((r) => {
        if (!targetRow && r.dataset && String(r.dataset.id) === String(activeRowId)) targetRow = r;
      });
      if (targetRow) targetRow.focus();
    }
    // The empty state's start control is bound when the state is
    // rendered, so every re-render — a repeated empty state among
    // them — hands out a working control: the press moves the focus
    // to the Sequence name field in the list's head.
    const startBtn = rowsEl.querySelector('[data-testid="sequences-start"]');
    if (startBtn) {
      startBtn.addEventListener('click', () => {
        const nameInput = (headEl
          ? headEl.querySelector('[data-testid="sequence-name-input"]')
          : null)
          || document.querySelector('[data-testid="sequence-name-input"]');
        if (nameInput) nameInput.focus();
      });
    }
  },

  /** The chosen row carries aria-current="true"; the others lose it. */
  _markCurrent(rowsEl, row) {
    rowsEl
      .querySelectorAll('[data-testid="sequence-row"][aria-current="true"]')
      .forEach((r) => r.removeAttribute('aria-current'));
    if (row) row.setAttribute('aria-current', 'true');
  },

  /**
   * The create error's one line in the list's head: the server's
   * refusal and the blank name's alert share it, so a line from an
   * earlier one is replaced in place and the head never holds a
   * second.  Created when absent, it sits directly under the name
   * input (in the head when the input is not in it) and carries the
   * alert role and its id — the name field's described-by points at
   * it.
   */
  _createErrorLine(headEl, input) {
    if (!headEl) return null;
    const line = headEl.querySelector('[data-testid="sequence-create-error"]');
    if (line) return line;
    const created = document.createElement('div');
    created.setAttribute('data-testid', 'sequence-create-error');
    created.setAttribute('role', 'alert');
    created.setAttribute('id', 'sequence-create-error');
    if (input && headEl.contains(input)) input.insertAdjacentElement('afterend', created);
    else headEl.appendChild(created);
    return created;
  },

  /**
   * Draw the create refusal's line under the name input in the list's
   * head, as text — the server's message is untrusted.  A line from an
   * earlier refusal is replaced in place; a successful create removes
   * it, even when the re-read that follows it fails.
   */
  _showCreateError(headEl, apiError) {
    if (!headEl) return;
    const line = this._createErrorLine(
      headEl, headEl.querySelector('[data-testid="sequence-name-input"]'));
    if (!line) return;
    // A failure whose API error carries no message or detail still
    // says something rather than "undefined" or nothing.
    const message =
      typeof apiError === 'string' && apiError.trim() !== '' ? apiError : 'unknown error';
    line.textContent = 'Could not create the sequence — ' + message;
  },

  /**
   * The blank name's alert in the list's head: the fixed sentence in
   * the create error's line, the invalid mark and the described-by on
   * the name field pointing at the line's id, and the focus moved to
   * the field.
   */
  _showNameRequiredError(headEl, input) {
    const line = this._createErrorLine(headEl, input);
    if (!line) return;
    line.setAttribute('role', 'alert');
    line.setAttribute('id', 'sequence-create-error');
    line.textContent = 'Enter a sequence name.';
    if (input) {
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', 'sequence-create-error');
      input.focus();
    }
  },

  /**
   * Remove the create error's line from the list's head, if it is
   * there, and lift the name field's invalid mark and described-by
   * that pointed at it.
   */
  _clearCreateError(headEl) {
    if (!headEl) return;
    const line = headEl.querySelector('[data-testid="sequence-create-error"]');
    if (line) line.remove();
    const input = headEl.querySelector('[data-testid="sequence-name-input"]');
    if (input) {
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
    }
  },

  /**
   * The region's skeleton rows while a read is out and the region
   * holds nothing of its own: one .wh-skel-list element (the given
   * test id, aria-hidden) holding three .wh-skel bars and no text, so
   * the region never empties and refills.  It carries no control.
   */
  _skeletonRows(testId) {
    const wrap = document.createElement('div');
    wrap.className = 'wh-skel-list';
    wrap.setAttribute('data-testid', testId);
    wrap.setAttribute('aria-hidden', 'true');
    for (const barClass of ['wh-skel', 'wh-skel wh-skel-short', 'wh-skel wh-skel-wide']) {
      const bar = document.createElement('div');
      bar.className = barClass;
      wrap.appendChild(bar);
    }
    return wrap;
  },

  /**
   * The failed read's note (class "wh-empty wh-err"): the sentence in
   * its own element — the test id and the text the read's failure
   * line has now — the read's message, the ApiClient's error, as text
   * in its own element when the read carries one (nothing otherwise),
   * and a Retry button (type "button") that runs `onRetry`.  The
   * message is assigned as text, so a payload of markup renders
   * literally instead of becoming elements.
   */
  _buildLoadNote(noteTestId, sentenceTestId, messageTestId, retryTestId, sentence, apiError, onRetry) {
    const note = document.createElement('div');
    note.className = 'wh-empty wh-err';
    note.setAttribute('data-testid', noteTestId);

    const line = document.createElement('div');
    line.setAttribute('data-testid', sentenceTestId);
    line.textContent = sentence;
    note.appendChild(line);

    const text = typeof apiError === 'string' && apiError.trim() !== '' ? apiError : '';
    if (text !== '') {
      const messageEl = document.createElement('div');
      messageEl.setAttribute('data-testid', messageTestId);
      messageEl.textContent = text;
      note.appendChild(messageEl);
    }

    const retry = document.createElement('button');
    retry.type = 'button';
    retry.setAttribute('data-testid', retryTestId);
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => { onRetry(); });
    note.appendChild(retry);
    return note;
  },

  async init() {
    const rowsEl = document.querySelector('[data-panel="sequences"]');
    if (!rowsEl) return;

    const listPane = rowsEl.closest('.seq-list-pane') || rowsEl;
    const headEl = listPane.querySelector('[data-testid="seq-list-head"]');
    const section = rowsEl.closest('section.wh-panel');
    const detailPane = section ? section.querySelector('[data-testid="seq-detail-pane"]') : null;

    this._bindFit(section);

    // A monotonically increasing token per row selection: an in-flight
    // answer of an earlier choice — its flow read, or the read the
    // flow note's Retry re-sent — must not overwrite the detail of a
    // row chosen afterwards.
    let selectionToken = 0;
    // A monotonically increasing token per list load: an in-flight
    // answer of an earlier load — the first read, the one a Retry
    // sent, or the read after a Create — must not overwrite the rows
    // or the note a later load has already committed.
    let listToken = 0;
    // The id of the row currently chosen (null before the first choice):
    // whenever the list is redrawn the mark is re-applied to the row
    // carrying this id.
    let currentId = null;
    // The id of the sequence whose flow the detail shows (null while
    // it holds nothing, the skeleton rows, the flow's error line or
    // the flow note's error):
    // a re-read of the same sequence — its row re-chosen — keeps the
    // flow and the download on screen until the answer; any other
    // read holds the skeleton rows and hides the download.
    let flowOnScreenId = null;
    // The object URL of the flow the download button saves (null
    // while it saves none): a new flow's URL revokes the old one, and
    // no save revokes it, so the button saves on every click.
    let flowDownloadUrl = null;

    // The sequences of the last list answer, so a chosen row's line
    // can be drawn without another read.
    let lastSequences = [];
    // A create that is out, and the one a successful create is
    // re-reading the list for: the re-read clears the field only
    // when it still holds the name that was sent, and hands the
    // keyboard to the new row unless a person has gone on meanwhile.
    let createInFlight = false;
    let pendingCreate = null;

    const showSchedule = (seq) => {
      if (typeof SequenceSchedule === 'undefined' || !SequenceSchedule
          || typeof SequenceSchedule.show !== 'function') return;
      try {
        SequenceSchedule.show(seq || null, loadList);
      } catch (_err) {
        // A schedule line that cannot be drawn leaves the flow alone.
      }
    };

    // The one list load: the first read, the read after a Create and
    // the list note's Retry all go through it.  A refusal fills the
    // rows with the failed read's note — the sentence, the server's
    // message when the read carries one, and a Retry that reads the
    // list again — and leaves the head (name input and Create) in
    // place; an answer commits the rows and re-applies the mark to
    // the row of the sequence chosen before, matched by id.
    // While a read is out the rows area is busy, and with no sequence
    // row on screen (nothing yet, the empty line or the error note)
    // it holds the skeleton rows; rows already on screen (a re-read
    // after a Create) stay until the answer, the chosen row keeping
    // its mark.  The latest answer removes the busy mark whatever it
    // is; an answer a newer load superseded changes nothing.
    const loadList = async (createInfoOverride) => {
      const token = ++listToken;
      rowsEl.setAttribute('aria-busy', 'true');
      if (!rowsEl.querySelector('[data-testid="sequence-row"]')) {
        rowsEl.innerHTML = '';
        rowsEl.appendChild(this._skeletonRows('sequences-loading'));
      }
      const result = await ApiClient.get('/load-sequences');
      // A newer list load superseded this one: drop its answer — the
      // rows, the note and the busy mark stay as they are.
      if (token !== listToken) return;
      rowsEl.removeAttribute('aria-busy');
      if (!result.ok) {
        rowsEl.innerHTML = '';
        rowsEl.appendChild(this._buildLoadNote(
          'sequences-load-error', 'sequences-error', 'sequences-error-message', 'sequences-retry',
          'Could not load sequences.', result.error, loadList
        ));
        return;
      }
      this._commitList(rowsEl, headEl, result.data,
        createInfoOverride !== undefined ? createInfoOverride : pendingCreate);
      lastSequences = Array.isArray(result.data) ? result.data : [];
      if (currentId !== null) {
        let chosenRow = null;
        rowsEl.querySelectorAll('[data-testid="sequence-row"]').forEach((r) => {
          if (r.dataset.id === currentId) chosenRow = r;
        });
        this._markCurrent(rowsEl, chosenRow);
      }
      showSchedule(currentId !== null
        ? lastSequences.find((entry) => entry && String(entry.id) === String(currentId)) || null
        : null);
    };

    // The chosen sequence's flow: read and rendered into the detail
    // pane, or — when the read fails — the failed read's note, the
    // chosen row staying marked and the download hidden while the note
    // shows.  While a read is out the detail is busy; with no flow of
    // the read's sequence on screen it holds the skeleton rows, and
    // the download stays hidden until an answer shows a flow, so it
    // never saves the flow of a sequence no longer chosen.  The
    // latest answer removes the busy mark whatever it is; an answer a
    // later choice superseded changes nothing — it neither fills the
    // detail nor clears its busy mark.  The note's Retry reads the
    // same sequence's flow again, and not its runs; both reads are
    // owned by `token`, the choice that started them, so a later
    // choice supersedes their answers.  The chosen sequence's runs
    // load independently (js/sequence_runs.js).
    const loadFlow = async (id, token) => {
      let detailEl = detailPane ? detailPane.querySelector('[data-testid="sequence-detail"]') : null;
      if (!detailEl) {
        detailEl = document.createElement('div');
        detailEl.setAttribute('data-testid', 'sequence-detail');
        (detailPane || section || listPane).appendChild(detailEl);
      }

      // The BPMN download control — copy wizard.js downloadXml idiom.
      let downloadBtn = detailPane ? detailPane.querySelector('[data-testid="bpmn-download"]') : null;
      if (!downloadBtn) {
        downloadBtn = document.createElement('button');
        downloadBtn.setAttribute('data-testid', 'bpmn-download');
        downloadBtn.textContent = 'Download BPMN';
        (detailPane || section || listPane).appendChild(downloadBtn);
      }

      detailEl.setAttribute('aria-busy', 'true');
      const sameFlow = flowOnScreenId !== null && flowOnScreenId === id;
      if (!sameFlow) {
        // From this moment the detail shows no flow of a sequence, so
        // a re-choice of the displaced one reads it again.
        flowOnScreenId = null;
        detailEl.innerHTML = '';
        detailEl.appendChild(this._skeletonRows('flow-loading'));
        downloadBtn.hidden = true;
      }

      const res = await ApiClient.get(`/load-sequences/${encodeURIComponent(id)}/bpmn`);
      // A later row selection superseded this read: drop its answer —
      // it neither fills the detail nor clears its busy mark.
      if (token !== selectionToken) return;
      detailEl.removeAttribute('aria-busy');

      if (!res.ok) {
        flowOnScreenId = null;
        detailEl.innerHTML = '';
        detailEl.appendChild(this._buildLoadNote(
          'flow-load-note', 'flow-load-error', 'flow-error-message', 'flow-retry',
          'Could not load the flow for this sequence.', res.error,
          () => loadFlow(id, token)
        ));
        downloadBtn.hidden = true;
        return;
      }

      // The answer's body is hostile: a 200 may carry a null or a
      // non-object body, and then there is no flow to render.
      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const processKey = typeof data.process_key === 'string' ? data.process_key : '';
      const bpmnXml = typeof data.bpmn_xml === 'string' ? data.bpmn_xml : '';
      const html = this.renderFlow(bpmnXml);
      detailEl.innerHTML = html;

      // Only a flow the XML actually renders earns the download;
      // unrenderable XML ends on the flow's error line with it
      // hidden, and the detail holds no flow to keep on a re-choice.
      if (html.indexOf('data-testid="flow-start"') === -1) {
        flowOnScreenId = null;
        downloadBtn.hidden = true;
        return;
      }
      flowOnScreenId = id;
      downloadBtn.hidden = false;

      const blob = new Blob([bpmnXml], { type: 'application/xml' });
      if (flowDownloadUrl) URL.revokeObjectURL(flowDownloadUrl);
      flowDownloadUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = flowDownloadUrl;
      a.download = this.downloadName(processKey || 'flow');

      downloadBtn.onclick = () => {
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      };
    };

    const showSteps = (id) => {
      if (typeof SequenceSteps === 'undefined' || !SequenceSteps
          || typeof SequenceSteps.show !== 'function') return;
      try {
        SequenceSteps.show(id, () => loadFlow(id, ++selectionToken));
      } catch (_err) {
        // A steps editor that cannot be drawn leaves the flow alone.
      }
    };

    // The rows' and the Create's listeners are bound before the first
    // list read, so a list a Retry has read works at once.

    // A Create attempt, shared by the button and by Enter in the
    // name field.  While one is out the button carries
    // aria-disabled (not disabled, so it keeps the keyboard) and a
    // second attempt sends nothing; a refusal leaves the name and
    // the keyboard where they are and works the button again.
    const attemptCreate = async () => {
      if (createInFlight) return;
      const btn = listPane.querySelector('[data-testid="sequence-create"]');
      if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return;
      const input = listPane.querySelector('[data-testid="sequence-name-input"]');
      if (!input) return;
      const name = typeof input.value === 'string' ? input.value.trim() : '';
      if (!name) {
        this._showNameRequiredError(headEl, input);
        return;
      }
      createInFlight = true;
      btn.removeAttribute('disabled');
      btn.disabled = false;
      btn.setAttribute('aria-disabled', 'true');
      let createResult = null;
      try {
        createResult = await ApiClient.post('/load-sequences', { name });
      } catch (_err) {
        createResult = { ok: false, error: 'Network error' };
      }
      if (!createResult || !createResult.ok) {
        btn.removeAttribute('aria-disabled');
        createInFlight = false;
        this._showCreateError(headEl, createResult ? createResult.error : undefined);
        return;
      }
      const createdId = createResult.data && typeof createResult.data === 'object'
        ? createResult.data.id : undefined;
      const createInfo = { name, id: createdId };
      pendingCreate = createInfo;
      this._clearCreateError(headEl);
      // The create has landed: the field is emptied now, unless another
      // name stands in it by then, so the next name can be typed while
      // the list is read again.
      const field = listPane.querySelector('[data-testid="sequence-name-input"]');
      if (field && field.value.trim() === name) field.value = '';
      // The create itself is done: the button works again while the
      // re-read is out, so a second create can go out before the
      // first re-read answers.  The re-read carries its own create
      // info, so a later create does not rewrite this one's commit.
      createInFlight = false;
      btn.removeAttribute('aria-disabled');
      try {
        await loadList(createInfo);
      } finally {
        if (pendingCreate === createInfo) pendingCreate = null;
      }
    };

    // Enter or Space on a focused row does what a click on it does: the
    // click reaches both this flow's loader and the run history's own
    // click listener (js/sequence_runs.js), so the sequence's runs load
    // too.  The key's own default action is prevented, so Space does not
    // scroll.  Enter in the name field does what the Create button
    // does, except an Enter that ends the input of a character.
    listPane.addEventListener('keydown', (event) => {
      const target = event.target;
      if (target && typeof target.matches === 'function'
          && target.matches('[data-testid="sequence-name-input"]')) {
        if (event.key !== 'Enter' || event.isComposing) return;
        if (!listPane.querySelector('[data-testid="sequence-create"]')) return;
        event.preventDefault();
        attemptCreate();
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (!target || typeof target.closest !== 'function') return;
      const row = target.closest('[data-testid="sequence-row"]');
      if (!row || target !== row) return;
      event.preventDefault();
      row.click();
    });

    // A row click marks the row the moment it is chosen — before any
    // response arrives — and reads the row's flow.
    listPane.addEventListener('click', async (e) => {
      const row = e.target.closest('[data-testid="sequence-row"]');
      if (!row) return;

      const id = row.dataset.id;
      currentId = id;
      this._markCurrent(rowsEl, row);
      showSchedule(lastSequences.find((entry) => entry && String(entry.id) === String(id)) || null);
      showSteps(id);
      loadFlow(id, ++selectionToken);
    });

    // Bind delegated click handler for create sequence button
    listPane.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-testid="sequence-create"]');
      if (!btn) return;
      attemptCreate();
    });

    // A name typed into the invalid field clears the head's alert the
    // moment the field is no longer blank: the press that drew the
    // line is already answered, so the clear is local to the head and
    // sends nothing.
    listPane.addEventListener('input', (event) => {
      const input = event.target;
      if (!input || typeof input.matches !== 'function') return;
      if (!input.matches('[data-testid="sequence-name-input"]')) return;
      if (input.getAttribute('aria-invalid') !== 'true') return;
      if (typeof input.value !== 'string' || input.value.trim() === '') return;
      this._clearCreateError(headEl);
    });

    // The first read goes through the one list load like every other.
    await loadList();
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Sequences };
}
if (typeof window !== 'undefined') {
  window.Sequences = Sequences;
}
