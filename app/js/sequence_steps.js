'use strict';

const SequenceSteps = {
  _currentId: null,
  _onSaved: null,
  _openId: null,
  _card: null,
  _body: null,
  _draft: [],
  _pipelines: [],
  _told: null,
  _refused: null,
  _generation: 0,
  _saving: false,

  _isAdmin() {
    try {
      return typeof Auth !== 'undefined' && Auth && typeof Auth.isAdmin === 'function' && Auth.isAdmin() === true;
    } catch (_err) {
      return false;
    }
  },

  _container() {
    return typeof document !== 'undefined'
      ? document.querySelector('[data-testid="sequence-steps"]')
      : null;
  },

  _hasId(value) {
    return value !== null && value !== undefined && value !== '';
  },

  _text(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
  },

  _resetState() {
    this._openId = null;
    this._card = null;
    this._body = null;
    this._draft = [];
    this._pipelines = [];
    this._told = null;
    this._refused = null;
    this._saving = false;
  },

  _skeleton() {
    try {
      if (typeof Sequences !== 'undefined' && Sequences && typeof Sequences._skeletonRows === 'function') {
        return Sequences._skeletonRows('sequence-steps-loading');
      }
    } catch (_err) {
      // Fall through to the local skeleton below.
    }
    const wrap = document.createElement('div');
    wrap.className = 'wh-skel-list';
    wrap.setAttribute('data-testid', 'sequence-steps-loading');
    wrap.setAttribute('aria-hidden', 'true');
    for (const barClass of ['wh-skel', 'wh-skel wh-skel-short', 'wh-skel wh-skel-wide']) {
      const bar = document.createElement('div');
      bar.className = barClass;
      wrap.appendChild(bar);
    }
    return wrap;
  },

  _loadNote(apiError, onRetry) {
    try {
      if (typeof Sequences !== 'undefined' && Sequences && typeof Sequences._buildLoadNote === 'function') {
        return Sequences._buildLoadNote(
          'sequence-steps-load-note', 'sequence-steps-error', 'sequence-steps-error-message',
          'sequence-steps-retry', 'Could not load the steps.', apiError, onRetry
        );
      }
    } catch (_err) {
      // Fall through to the local note below.
    }
    const note = document.createElement('div');
    note.className = 'wh-empty wh-err';
    note.setAttribute('data-testid', 'sequence-steps-load-note');
    const line = document.createElement('div');
    line.setAttribute('data-testid', 'sequence-steps-error');
    line.textContent = 'Could not load the steps.';
    note.appendChild(line);
    const text = typeof apiError === 'string' && apiError.trim() !== '' ? apiError : '';
    if (text !== '') {
      const messageEl = document.createElement('div');
      messageEl.setAttribute('data-testid', 'sequence-steps-error-message');
      messageEl.textContent = text;
      note.appendChild(messageEl);
    }
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.setAttribute('data-testid', 'sequence-steps-retry');
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => { onRetry(); });
    note.appendChild(retry);
    return note;
  },

  _parseSteps(data) {
    if (!Array.isArray(data)) return null;
    const steps = [];
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue;
      // A step shows its own label when it has one, else its name (a step
      // added by pipeline is named after it). No step is dropped: Save
      // sends the whole list, so a step missing here would be deleted.
      const id = this._hasId(entry.id) ? entry.id : null;
      const pipelineId = this._hasId(entry.pipeline_id) ? entry.pipeline_id : null;
      if (id === null && pipelineId === null) continue;
      const label = this._text(entry.label);
      const ownName = this._text(entry.name);
      const pipelineName = this._text(entry.pipeline_name);
      let name = label.trim() !== '' ? label : ownName.trim() !== '' ? ownName : pipelineName;
      if (name.trim() === '') name = 'Unnamed step';
      steps.push({ id, pipeline_id: pipelineId, name });
    }
    return steps;
  },

  _parsePipelines(data) {
    if (!Array.isArray(data)) return null;
    const pipelines = [];
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue;
      if (!this._hasId(entry.id)) continue;
      const name = this._text(entry.name);
      if (name.trim() === '') continue;
      pipelines.push({ id: entry.id, name });
    }
    // The picker lists the pipelines by name; GET /pipelines answers
    // with the newest first.
    pipelines.sort((a, b) => a.name.localeCompare(b.name));
    return pipelines;
  },

  show(id, onSaved) {
    const container = this._container();
    if (!container) return;
    if (id === null || id === undefined || String(id) === '') {
      this._generation += 1;
      this._resetState();
      this._currentId = null;
      this._onSaved = null;
      container.innerHTML = '';
      return;
    }
    const key = String(id);
    if (!this._isAdmin()) {
      this._generation += 1;
      this._resetState();
      this._currentId = key;
      this._onSaved = typeof onSaved === 'function' ? onSaved : null;
      container.innerHTML = '';
      return;
    }
    if (this._openId === key && this._card && typeof document !== 'undefined' && document.contains(this._card)) {
      return;
    }
    if (this._currentId === key && !this._openId
        && container.querySelector('[data-testid="sequence-steps-edit"]')) {
      if (typeof onSaved === 'function') this._onSaved = onSaved;
      return;
    }
    this._generation += 1;
    this._currentId = key;
    this._onSaved = typeof onSaved === 'function' ? onSaved : null;
    this._renderButton(key);
  },

  _renderButton(id) {
    const container = this._container();
    if (!container) return;
    this._resetState();
    container.innerHTML = '';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'seq-steps-edit';
    button.setAttribute('data-testid', 'sequence-steps-edit');
    button.setAttribute('data-requires-role', 'admin');
    button.textContent = 'Edit steps';
    button.addEventListener('click', () => { this._open(id); });
    container.appendChild(button);
  },

  _open(id) {
    const container = this._container();
    if (!container || !this._isAdmin()) return;
    const key = String(id);
    if (this._openId === key && this._card && document.contains(this._card)) return;
    this._generation += 1;
    const token = this._generation;
    this._openId = key;
    this._draft = [];
    this._pipelines = [];
    this._told = null;
    this._refused = null;
    this._saving = false;
    container.innerHTML = '';

    const card = document.createElement('div');
    card.className = 'seq-steps-card';
    card.setAttribute('data-testid', 'sequence-steps-card');
    card.setAttribute('role', 'group');
    card.setAttribute('aria-labelledby', 'sequence-steps-heading');
    card.setAttribute('tabindex', '-1');
    card.setAttribute('aria-busy', 'true');

    const heading = document.createElement('h3');
    heading.className = 'seq-steps-heading';
    heading.id = 'sequence-steps-heading';
    heading.textContent = 'Steps';
    card.appendChild(heading);

    const body = document.createElement('div');
    body.className = 'seq-steps-body';
    card.appendChild(body);

    this._card = card;
    this._body = body;
    container.appendChild(card);
    body.appendChild(this._skeleton());
    card.focus();
    this._load(key, token);
  },

  _safeGet(path) {
    try {
      if (typeof ApiClient === 'undefined' || !ApiClient || typeof ApiClient.get !== 'function') {
        return Promise.resolve({ ok: false, error: 'unknown error' });
      }
      return Promise.resolve(ApiClient.get(path)).catch((err) => ({
        ok: false,
        error: err && err.message ? String(err.message) : 'unknown error',
      }));
    } catch (err) {
      return Promise.resolve({
        ok: false,
        error: err && err.message ? String(err.message) : 'unknown error',
      });
    }
  },

  async _load(id, token) {
    const stepsPromise = this._safeGet('/load-sequences/' + encodeURIComponent(id) + '/steps');
    const pipelinesPromise = this._safeGet('/pipelines');
    const results = await Promise.all([stepsPromise, pipelinesPromise]);
    const stepsResult = results[0];
    const pipelinesResult = results[1];
    if (token !== this._generation || this._openId !== id || !this._card
        || typeof document === 'undefined' || !document.contains(this._card) || !this._body) {
      return;
    }
    let failure = null;
    if (!stepsResult || stepsResult.ok !== true) {
      failure = stepsResult && typeof stepsResult.error === 'string' ? stepsResult.error : '';
    } else if (!pipelinesResult || pipelinesResult.ok !== true) {
      failure = pipelinesResult && typeof pipelinesResult.error === 'string' ? pipelinesResult.error : '';
    } else if (!Array.isArray(stepsResult.data) || !Array.isArray(pipelinesResult.data)) {
      failure = '';
    }
    if (failure !== null) {
      this._card.removeAttribute('aria-busy');
      this._body.innerHTML = '';
      this._body.appendChild(this._loadNote(failure, () => { this._retryLoad(id); }));
      return;
    }
    const steps = this._parseSteps(stepsResult.data);
    const pipelines = this._parsePipelines(pipelinesResult.data);
    if (steps === null || pipelines === null) {
      this._card.removeAttribute('aria-busy');
      this._body.innerHTML = '';
      this._body.appendChild(this._loadNote('', () => { this._retryLoad(id); }));
      return;
    }
    this._draft = steps;
    this._pipelines = pipelines;
    this._told = null;
    this._refused = null;
    this._card.removeAttribute('aria-busy');
    this._renderBody();
    this._focusFirst();
  },

  _retryLoad(id) {
    if (this._openId !== String(id) || !this._card || !this._body) return;
    if (typeof document !== 'undefined' && !document.contains(this._card)) return;
    this._generation += 1;
    const token = this._generation;
    this._card.setAttribute('aria-busy', 'true');
    this._body.innerHTML = '';
    this._body.appendChild(this._skeleton());
    this._card.focus();
    this._load(String(id), token);
  },

  _focusFirst() {
    if (!this._body) return;
    const buttons = this._body.querySelectorAll('[data-testid="sequence-steps-row"] button');
    for (const button of buttons) {
      if (!button.disabled) {
        button.focus();
        return;
      }
    }
    const picker = this._body.querySelector('[data-testid="sequence-steps-picker"]');
    if (picker) picker.focus();
  },

  _focusRowButton(index, kind) {
    if (!this._body) return;
    const rows = this._body.querySelectorAll('[data-testid="sequence-steps-row"]');
    const row = rows[index];
    if (!row) {
      const picker = this._body.querySelector('[data-testid="sequence-steps-picker"]');
      if (picker) picker.focus();
      return;
    }
    const testId = kind === 'up' ? 'sequence-steps-up' : kind === 'down' ? 'sequence-steps-down' : 'sequence-steps-remove';
    const wanted = row.querySelector('[data-testid="' + testId + '"]');
    if (wanted && !wanted.disabled) {
      wanted.focus();
      return;
    }
    const buttons = row.querySelectorAll('button');
    for (const button of buttons) {
      if (!button.disabled) {
        button.focus();
        return;
      }
    }
    const picker = this._body.querySelector('[data-testid="sequence-steps-picker"]');
    if (picker) picker.focus();
  },

  _renderBody() {
    if (!this._body || !this._card) return;
    const body = this._body;
    body.innerHTML = '';

    if (this._draft.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'seq-steps-empty';
      empty.setAttribute('data-testid', 'sequence-steps-empty');
      empty.textContent = 'No steps yet. Add the first pipeline.';
      body.appendChild(empty);
    } else {
      const list = document.createElement('ol');
      list.className = 'seq-steps-list';
      this._draft.forEach((entry, index) => {
        const row = document.createElement('li');
        row.className = 'seq-steps-row';
        row.setAttribute('data-testid', 'sequence-steps-row');

        const nameEl = document.createElement('span');
        nameEl.className = 'seq-steps-name';
        nameEl.setAttribute('data-testid', 'sequence-steps-name');
        nameEl.textContent = entry.name;
        row.appendChild(nameEl);

        const makeButton = (testId, label, ariaLabel, disabled) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'seq-steps-' + testId.split('-').pop();
          button.setAttribute('data-testid', testId);
          button.setAttribute('aria-label', ariaLabel);
          button.textContent = label;
          if (disabled) button.disabled = true;
          return button;
        };

        const up = makeButton('sequence-steps-up', 'Up', 'Move ' + entry.name + ' up', index === 0);
        up.addEventListener('click', () => { this._move(index, -1, 'up'); });
        row.appendChild(up);

        const down = makeButton('sequence-steps-down', 'Down', 'Move ' + entry.name + ' down', index === this._draft.length - 1);
        down.addEventListener('click', () => { this._move(index, 1, 'down'); });
        row.appendChild(down);

        const remove = makeButton('sequence-steps-remove', 'Remove', 'Remove ' + entry.name, false);
        remove.addEventListener('click', () => { this._remove(index); });
        row.appendChild(remove);

        list.appendChild(row);
      });
      body.appendChild(list);
    }

    const addWrap = document.createElement('div');
    addWrap.className = 'seq-steps-add';

    const label = document.createElement('label');
    label.className = 'seq-steps-add-label';
    label.setAttribute('for', 'sequence-steps-picker');
    label.textContent = 'Add a pipeline';
    addWrap.appendChild(label);

    const picker = document.createElement('select');
    picker.className = 'seq-steps-picker';
    picker.id = 'sequence-steps-picker';
    picker.setAttribute('data-testid', 'sequence-steps-picker');
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Choose a pipeline';
    picker.appendChild(placeholder);
    for (const pipeline of this._pipelines) {
      const option = document.createElement('option');
      option.value = String(pipeline.id);
      option.textContent = pipeline.name;
      picker.appendChild(option);
    }
    addWrap.appendChild(picker);

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'seq-steps-add-button';
    add.setAttribute('data-testid', 'sequence-steps-add');
    add.textContent = 'Add';
    add.addEventListener('click', () => { this._add(picker); });
    addWrap.appendChild(add);
    body.appendChild(addWrap);

    if (this._told) {
      const told = document.createElement('div');
      told.className = 'seq-steps-told';
      told.setAttribute('data-testid', 'sequence-steps-told');
      told.setAttribute('role', 'status');
      told.textContent = this._told;
      body.appendChild(told);
    }

    if (this._refused) {
      const refused = document.createElement('div');
      refused.className = 'seq-steps-refused';
      refused.setAttribute('data-testid', 'sequence-steps-refused');
      refused.setAttribute('role', 'alert');
      refused.textContent = this._refused;
      body.appendChild(refused);
    }

    const actions = document.createElement('div');
    actions.className = 'seq-steps-actions';

    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'seq-steps-save';
    save.setAttribute('data-testid', 'sequence-steps-save');
    save.textContent = 'Save steps';
    save.addEventListener('click', () => { if (this._openId) this._save(this._openId); });
    actions.appendChild(save);

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'seq-steps-cancel';
    cancel.setAttribute('data-testid', 'sequence-steps-cancel');
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => { this._close(); });
    actions.appendChild(cancel);

    body.appendChild(actions);
  },

  _move(index, direction, kind) {
    if (this._saving || this._openId === null) return;
    const target = index + direction;
    if (target < 0 || target >= this._draft.length) return;
    const entry = this._draft[index];
    this._draft.splice(index, 1);
    this._draft.splice(target, 0, entry);
    this._told = entry.name + ' is now step ' + (target + 1) + ' of ' + this._draft.length + '.';
    this._refused = null;
    this._renderBody();
    this._focusRowButton(target, kind);
  },

  _remove(index) {
    if (this._saving || this._openId === null) return;
    if (index < 0 || index >= this._draft.length) return;
    const entry = this._draft[index];
    this._draft.splice(index, 1);
    this._told = entry.name + ' is removed.';
    this._refused = null;
    this._renderBody();
    if (this._draft.length === 0) {
      const picker = this._body ? this._body.querySelector('[data-testid="sequence-steps-picker"]') : null;
      if (picker) picker.focus();
      return;
    }
    const focusIndex = index < this._draft.length ? index : this._draft.length - 1;
    this._focusRowButton(focusIndex, 'remove');
  },

  _add(picker) {
    if (this._saving || this._openId === null) return;
    const value = picker && typeof picker.value === 'string' ? picker.value : '';
    const pipeline = value === '' ? null : this._pipelines.find((entry) => String(entry.id) === value);
    if (!pipeline) {
      if (picker) picker.focus();
      return;
    }
    this._draft.push({ id: null, pipeline_id: pipeline.id, name: pipeline.name });
    this._told = pipeline.name + ' is now step ' + this._draft.length + ' of ' + this._draft.length + '.';
    this._refused = null;
    this._renderBody();
    const freshPicker = this._body ? this._body.querySelector('[data-testid="sequence-steps-picker"]') : null;
    if (freshPicker) freshPicker.focus();
  },

  async _save(id) {
    if (this._saving || this._openId !== String(id)) return;
    const key = String(id);
    const token = this._generation;
    this._saving = true;
    if (this._card) {
      this._card.querySelectorAll('button, select').forEach((control) => { control.disabled = true; });
    }
    const steps = [];
    for (const entry of this._draft) {
      if (this._hasId(entry.id)) steps.push({ id: entry.id });
      else if (this._hasId(entry.pipeline_id)) steps.push({ pipeline_id: entry.pipeline_id });
    }
    let result;
    try {
      if (typeof ApiClient === 'undefined' || !ApiClient || typeof ApiClient.put !== 'function') {
        throw new Error('unknown error');
      }
      result = await ApiClient.put('/load-sequences/' + encodeURIComponent(key) + '/steps', { steps });
    } catch (err) {
      result = { ok: false, error: err && err.message ? String(err.message) : 'unknown error' };
    }
    if (!result || typeof result !== 'object') result = { ok: false, error: 'unknown error' };
    if (token !== this._generation || this._openId !== key) return;
    if (result.ok) {
      const callback = this._onSaved;
      this._saving = false;
      this._generation += 1;
      this._currentId = key;
      this._onSaved = callback;
      this._renderButton(key);
      const container = this._container();
      const edit = container ? container.querySelector('[data-testid="sequence-steps-edit"]') : null;
      if (edit) edit.focus();
      if (typeof callback === 'function') {
        try { callback(); } catch (_err) { /* the flow re-read is best-effort here */ }
      }
      return;
    }
    this._saving = false;
    const message = typeof result.error === 'string' && result.error.trim() !== '' ? result.error : 'unknown error';
    this._refused = 'Could not save the steps. ' + message;
    this._renderBody();
    const save = this._body ? this._body.querySelector('[data-testid="sequence-steps-save"]') : null;
    if (save) save.focus();
  },

  _close() {
    if (!this._openId) return;
    const key = this._openId;
    this._generation += 1;
    this._currentId = key;
    this._renderButton(key);
    const container = this._container();
    const edit = container ? container.querySelector('[data-testid="sequence-steps-edit"]') : null;
    if (edit) edit.focus();
  },
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SequenceSteps };
}
if (typeof window !== 'undefined') {
  window.SequenceSteps = SequenceSteps;
}
