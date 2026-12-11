'use strict';

const Sequences = {
  _esc(str) {
    return HtmlEscape.text(str);
  },

  renderList(sequences) {
    const createBtn = Auth.isAdmin() ? '<button data-testid="sequence-create" data-requires-role="admin">Create sequence</button>' : '';
    const input = '<input data-testid="sequence-name-input" aria-label="Sequence name" placeholder="Sequence name">';
    const emptyNote = '<div data-testid="sequences-empty">No load sequences yet.</div>';
    const items = Array.isArray(sequences) ? sequences : [];
    if (items.length === 0) {
      return input + createBtn + emptyNote;
    }
    let html = '';
    for (let i = 0; i < items.length; i++) {
      const seq = items[i];
      // A null hole in the array is not a sequence: skip it rather than
      // crash reading its id and name.
      if (!seq) continue;
      html += `<div class="wh-seq-row" data-testid="sequence-row" data-id="${this._esc(seq.id)}" tabindex="0">${this._esc(seq.name)}</div>`;
    }
    if (html === '') {
      // Every element was null: the terminal state is the empty note.
      return input + createBtn + emptyNote;
    }
    return input + createBtn + html;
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

    // Find serviceTask elements in document order
    let tasks = doc.getElementsByTagNameNS(bpmnNs, 'serviceTask');
    if (tasks.length === 0) {
      tasks = doc.getElementsByTagName('bpmn:serviceTask');
    }
    if (tasks.length === 0) {
      tasks = doc.getElementsByTagNameNS('*', 'serviceTask');
    }

    // Build vertical flow layout: start → [arrow + step]* → arrow → end
    let html = '<div class="wh-flow">';
    html += '<div class="wh-flow-node" data-testid="flow-start"></div>';

    for (let i = 0; i < tasks.length; i++) {
      const name = tasks[i].getAttribute('name') || '';
      html += '<div class="wh-flow-arrow"></div>';
      html += `<div class="wh-flow-node" data-testid="flow-step">${this._esc(name)}</div>`;
    }

    html += '<div class="wh-flow-arrow"></div>';
    html += '<div class="wh-flow-node" data-testid="flow-end"></div>';
    html += '</div>';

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
  _commitList(rowsEl, headEl, data) {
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
  },

  /** The chosen row carries aria-current="true"; the others lose it. */
  _markCurrent(rowsEl, row) {
    rowsEl
      .querySelectorAll('[data-testid="sequence-row"][aria-current="true"]')
      .forEach((r) => r.removeAttribute('aria-current'));
    if (row) row.setAttribute('aria-current', 'true');
  },

  /**
   * Draw the create refusal's line under the name input in the list's
   * head, as text — the server's message is untrusted.  A line from an
   * earlier refusal is replaced in place; a successful create removes
   * it, even when the re-read that follows it fails.
   */
  _showCreateError(headEl, apiError) {
    if (!headEl) return;
    // A failure whose API error carries no message or detail still
    // says something rather than "undefined" or nothing.
    const message =
      typeof apiError === 'string' && apiError.trim() !== '' ? apiError : 'unknown error';
    let line = headEl.querySelector('[data-testid="sequence-create-error"]');
    if (!line) {
      line = document.createElement('div');
      line.setAttribute('data-testid', 'sequence-create-error');
      const input = headEl.querySelector('[data-testid="sequence-name-input"]');
      if (input) input.insertAdjacentElement('afterend', line);
      else headEl.appendChild(line);
    }
    line.textContent = 'Could not create the sequence — ' + message;
  },

  /** Remove the create refusal's line from the list's head, if it is there. */
  _clearCreateError(headEl) {
    if (!headEl) return;
    const line = headEl.querySelector('[data-testid="sequence-create-error"]');
    if (line) line.remove();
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

    // The one list load: the first read, the read after a Create and
    // the list note's Retry all go through it.  A refusal fills the
    // rows with the failed read's note — the sentence, the server's
    // message when the read carries one, and a Retry that reads the
    // list again — and leaves the head (name input and Create) in
    // place; an answer commits the rows and re-applies the mark to
    // the row of the sequence chosen before, matched by id.
    const loadList = async () => {
      const token = ++listToken;
      const result = await ApiClient.get('/load-sequences');
      // A newer list load superseded this one: drop its answer.
      if (token !== listToken) return;
      if (!result.ok) {
        rowsEl.innerHTML = '';
        rowsEl.appendChild(this._buildLoadNote(
          'sequences-load-error', 'sequences-error', 'sequences-error-message', 'sequences-retry',
          'Could not load sequences.', result.error, loadList
        ));
        return;
      }
      this._commitList(rowsEl, headEl, result.data);
      if (currentId !== null) {
        let chosenRow = null;
        rowsEl.querySelectorAll('[data-testid="sequence-row"]').forEach((r) => {
          if (r.dataset.id === currentId) chosenRow = r;
        });
        this._markCurrent(rowsEl, chosenRow);
      }
    };

    // The chosen sequence's flow: read and rendered into the detail
    // pane, or — when the read fails — the failed read's note, the
    // chosen row staying marked and the download hidden while the note
    // shows.  The note's Retry reads the same sequence's flow again,
    // and not its runs; both reads are owned by `token`, the choice
    // that started them, so a later choice supersedes their answers.
    // The chosen sequence's runs load independently
    // (js/sequence_runs.js).
    const loadFlow = async (id, token) => {
      const res = await ApiClient.get(`/load-sequences/${id}/bpmn`);
      // A later row selection superseded this read: drop its answer.
      if (token !== selectionToken) return;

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

      if (!res.ok) {
        detailEl.innerHTML = '';
        detailEl.appendChild(this._buildLoadNote(
          'flow-load-note', 'flow-load-error', 'flow-error-message', 'flow-retry',
          'Could not load the flow for this sequence.', res.error,
          () => loadFlow(id, token)
        ));
        downloadBtn.hidden = true;
        return;
      }

      const { process_key, bpmn_xml } = res.data;
      detailEl.innerHTML = this.renderFlow(bpmn_xml);
      downloadBtn.hidden = false;

      const blob = new Blob([bpmn_xml], { type: 'application/xml' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = this.downloadName(process_key);

      downloadBtn.onclick = () => {
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      };
    };

    // The rows' and the Create's listeners are bound before the first
    // list read, so a list a Retry has read works at once.

    // Enter or Space on a focused row does what a click on it does: the
    // click reaches both this flow's loader and the run history's own
    // click listener (js/sequence_runs.js), so the sequence's runs load
    // too.  The key's own default action is prevented, so Space does not
    // scroll.  A key pressed in the name field or the Create button is
    // left to that control.
    listPane.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target;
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
      loadFlow(id, ++selectionToken);
    });

    // Bind delegated click handler for create sequence button
    listPane.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-testid="sequence-create"]');
      // A create in flight holds the button off, so a second press
      // meanwhile sends nothing.
      if (!btn || btn.disabled) return;

      const input = listPane.querySelector('[data-testid="sequence-name-input"]');
      const name = input.value.trim();
      if (!name) return;

      // Off until the server answers the create; the redraw after a
      // successful one hands out a fresh button.
      btn.disabled = true;
      let createResult;
      try {
        createResult = await ApiClient.post('/load-sequences', { name });
      } finally {
        btn.disabled = false;
      }
      if (!createResult.ok) {
        this._showCreateError(headEl, createResult.error);
        return;
      }

      // The create landed: an earlier refusal's line goes with it,
      // before the re-read, so a re-read that fails cannot leave it.
      this._clearCreateError(headEl);
      await loadList();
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
