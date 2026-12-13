const Wizard = {
  _selectedDefinitionId: null,
  _generatedXml: null,
  _generatedSvg: null,
  _processKey: null,

  _esc(str) {
    return str == null ? '' : HtmlEscape.text(str);
  },

  // A list read may hold a row the server left null; it is not data, so
  // it is dropped rather than drawn.
  _rows(data) {
    const list = Array.isArray(data) ? data : [];
    return list.filter((row) => row != null);
  },

  // An id comes from the read as a number or a string, while a card's
  // own id comes back from its dataset as a string, so two ids match
  // when their text forms do.
  _sameId(a, b) {
    if (a == null || b == null) return false;
    return String(a) === String(b);
  },

  _notice(msg) {
    const el = document.getElementById('wizard-notice');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
    setTimeout(() => { el.style.display = 'none'; }, 3000);
  },

  _toast(msg, isError = false) {
    const el = document.getElementById('wizard-toast');
    if (!el) return;
    el.textContent = msg;
    el.className = isError ? 'toast-error' : 'toast-success';
    el.style.display = 'block';
    setTimeout(() => { el.style.display = 'none'; }, 3000);
  },

  async init() {
    const container = document.getElementById('wizard-definitions');
    if (!container) return;
    // Before a definition is chosen, the steps and flows regions hold
    // their "No definition chosen" empty state from the start of the
    // boot: both lists belong to the chosen definition.
    this._renderUnchosen();
    await Auth.init();
    this._applyAdminGating();
    this._bindEvents();
    await this.loadDefinitions();
  },

  _applyAdminGating() {
    if (Auth.isAdmin()) return;
    // The admin-only controls (each block's authoring form, the
    // Generate block, a row's Delete button) carry the mark, so the
    // gate takes every marked element out of the panel — removed,
    // never hidden — and no marked element is left bound or visible.
    const panel = document.querySelector('[data-panel="wizard"]');
    if (!panel) return;
    panel.querySelectorAll('[data-requires-role="admin"]').forEach((el) => el.remove());
  },

  _bindEvents() {
    // The create-definition control comes on with its handler: the
    // page's initial HTML leaves it off until then.
    const defBtn = document.getElementById('wizard-create-def-btn');
    if (defBtn) {
      defBtn.addEventListener('click', () => this.createDefinition());
      defBtn.disabled = false;
    }
    document.getElementById('wizard-create-step-btn')?.addEventListener('click', () => this.createStep());
    document.getElementById('wizard-create-flow-btn')?.addEventListener('click', () => this.createFlow());
    document.getElementById('wizard-generate')?.addEventListener('click', () => this.generate());
    document.getElementById('wizard-download-xml')?.addEventListener('click', () => this.downloadXml());
    document.getElementById('wizard-download-svg')?.addEventListener('click', () => this.downloadSvg());
  },

  async refresh() {
    if (this._selectedDefinitionId) {
      await this.loadSteps();
      await this.loadFlows();
    } else {
      await this.loadDefinitions();
    }
  },

  // A card takes focus, so the list is walkable from the keyboard; a card
  // drawn while its definition is still the chosen one carries the chosen
  // marks (the "selected" class beside aria-current="true").
  _renderDefinitionCard(def) {
    const chosen = this._sameId(def.id, this._selectedDefinitionId);
    return `
      <div class="wizard-card${chosen ? ' selected' : ''}" data-id="${this._esc(def.id)}" tabindex="0"${chosen ? ' aria-current="true"' : ''}>
        <h3>${this._esc(def.name)}</h3>
        <p><strong>Key:</strong> ${this._esc(def.process_key)}</p>
        <p><strong>Version:</strong> ${this._esc(def.version)}</p>
        <p><strong>Status:</strong> ${this._esc(def.status)}</p>
      </div>
    `;
  },

  // The wizard's list regions each end in one of three states: the rows,
  // an empty state, or an error note with a Retry that re-reads the list.
  // The empty state's sentence is role-aware: an admin is pointed at the
  // form above and gets the link that focuses its first field, anyone
  // else is told the rows wait for an admin.
  _listMessages: {
    definitions: {
      error: 'Could not load process definitions.',
      title: 'No process definitions yet',
      copy: {
        admin: 'Definitions appear here as you create them with the form above.',
        user: 'Process definitions appear here once an admin creates one.',
      },
      start: { label: 'Create a definition', href: '#wizard-def-name' },
    },
    steps: {
      error: 'Could not load steps.',
      title: 'No steps yet',
      copy: {
        admin: "This definition's steps appear here as you add them with the form above.",
        user: "This definition's steps appear here once an admin adds them.",
      },
      start: { label: 'Add a step', href: '#wizard-step-name' },
    },
    flows: {
      error: 'Could not load flows.',
      title: 'No flows yet',
      copy: {
        admin: "Flows appear here as you connect this definition's steps with the form above.",
        user: "This definition's flows appear here once an admin connects its steps.",
      },
      start: { label: 'Add a flow', href: '#wizard-flow-name' },
    },
  },

  _renderListError(container, list, message, reload) {
    const notes = this._listMessages[list];
    container.innerHTML = `
      <div class="wh-empty wh-err" data-testid="wizard-${list}-error">
        <p>${notes.error}</p>
        <p>${this._esc(message)}</p>
        <button type="button" class="btn" data-testid="wizard-${list}-retry">Retry</button>
      </div>
    `;
    container.querySelector(`[data-testid="wizard-${list}-retry"]`)
      .addEventListener('click', () => { reload(); });
  },

  _renderListEmpty(container, list) {
    const notes = this._listMessages[list];
    const copy = Auth.isAdmin() ? notes.copy.admin : notes.copy.user;
    const start = Auth.isAdmin()
      ? ` <a class="btn btn-secondary" href="${notes.start.href}" data-testid="wizard-${list}-start">${notes.start.label}</a>`
      : '';
    container.innerHTML = `
      <div class="wh-empty-state" data-testid="wizard-${list}-empty">
        <h3 class="wh-empty-state-title">${notes.title}</h3>
        <p class="wh-empty-state-copy">${copy}</p>${start}
      </div>
    `;
    // Pressing the link moves the focus to the form's first field (the
    // href); the hash navigation it would name is prevented.
    const link = container.querySelector(`[data-testid="wizard-${list}-start"]`);
    if (link) {
      link.addEventListener('click', (event) => {
        event.preventDefault();
        const field = document.querySelector(notes.start.href);
        if (field) field.focus();
      });
    }
  },

  // Before a definition is chosen, the steps and flows regions hold
  // this empty state: there is nothing to read until one is.
  _unchosenMessages: {
    steps: "A definition's steps appear here once you choose it above.",
    flows: "A definition's flows appear here once you choose it above.",
  },

  _renderUnchosen() {
    ['steps', 'flows'].forEach((list) => {
      const container = document.getElementById('wizard-' + list);
      if (!container) return;
      container.innerHTML = `
        <div class="wh-empty-state" data-testid="wizard-${list}-unchosen">
          <h3 class="wh-empty-state-title">No definition chosen</h3>
          <p class="wh-empty-state-copy">${this._unchosenMessages[list]}</p>
        </div>
      `;
    });
  },

  // While a list's read is out, its region is marked busy; with no rows
  // on screen it also holds a skeleton in the list's shape (a
  // definition's card is three bars, a step's or a flow's row is one)
  // so the region never empties and refills.  Rows on screen stay until
  // the read answers.
  _skeletonRows(list) {
    if (list === 'definitions') {
      const card = `<div class="wh-skel-card">
        <div class="wh-skel wh-skel-wide"></div>
        <div class="wh-skel"></div>
        <div class="wh-skel wh-skel-short"></div>
      </div>`;
      return `<div class="wh-skel-list" data-testid="wizard-${list}-loading" aria-hidden="true">${card}${card}${card}</div>`;
    }
    return `<div class="wh-skel-list" data-testid="wizard-${list}-loading" aria-hidden="true">
      <div class="wh-skel"></div>
      <div class="wh-skel wh-skel-short"></div>
      <div class="wh-skel wh-skel-wide"></div>
    </div>`;
  },

  _showListLoading(container, list) {
    container.setAttribute('aria-busy', 'true');
    if (!container.querySelector('.wizard-card, .wizard-row')) {
      container.innerHTML = this._skeletonRows(list);
    }
  },

  _hideListLoading(container) {
    container.removeAttribute('aria-busy');
  },

  async loadDefinitions() {
    const container = document.getElementById('wizard-definitions');
    if (!container) return;
    this._showListLoading(container, 'definitions');
    const res = await ApiClient.get('/process-definitions');
    this._hideListLoading(container);
    if (!res.ok) return this._renderListError(container, 'definitions', res.error, () => this.loadDefinitions());
    const defs = this._rows(res.data);
    if (!defs.length) return this._renderListEmpty(container, 'definitions');
    let html = '';
    for (const def of defs) {
      html += this._renderDefinitionCard(def);
    }
    container.innerHTML = html;
    // Enter or Space on a focused card does what a click on it does; the
    // key's own default action is prevented, so Space does not scroll.
    container.querySelectorAll('.wizard-card').forEach((card) => {
      card.addEventListener('click', () => this.selectDefinition(card.dataset.id));
      card.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        this.selectDefinition(card.dataset.id);
      });
    });
  },

  async createDefinition() {
    const nameEl = document.getElementById('wizard-def-name');
    const keyEl = document.getElementById('wizard-def-key');
    const name = nameEl.value.trim();
    const processKey = keyEl ? keyEl.value.trim() : null;
    if (!name) return this._toast('Name is required', true);

    const res = await ApiClient.post('/process-definitions', { name, process_key: processKey });
    if (res.ok) {
      nameEl.value = '';
      if (keyEl) keyEl.value = '';
      this._notice('Definition created');
      await this.loadDefinitions();
    } else {
      this._toast(res.error || 'Failed to create definition', true);
    }
  },

  selectDefinition(id) {
    // A card the server gave no id (an empty string) selects nothing:
    // refresh would treat it as unchosen and re-read the definitions,
    // leaving the detail regions to hold their skeletons.
    if (!id) return;
    // The step, flow and generate controls belong to a chosen
    // definition: they come on with the choice, off until then.
    ['wizard-create-step-btn', 'wizard-create-flow-btn', 'wizard-generate'].forEach((btnId) => {
      const btn = document.getElementById(btnId);
      if (btn) btn.disabled = false;
    });
    const changed = !this._sameId(id, this._selectedDefinitionId);
    this._selectedDefinitionId = id;
    document.querySelectorAll('.wizard-card').forEach((card) => {
      const chosen = this._sameId(card.dataset.id, id);
      card.classList.toggle('selected', chosen);
      if (chosen) card.setAttribute('aria-current', 'true');
      else card.removeAttribute('aria-current');
    });
    // A diagram on screen is the last chosen definition's, not the
    // chosen one's: the region is emptied, the downloads turn off, and
    // the staged artifacts are dropped so a later press cannot save
    // the last definition's bytes.
    if (changed) {
      this._generatedXml = null;
      this._generatedSvg = null;
      this._processKey = null;
      const region = document.getElementById('wizard-svg');
      if (region) region.innerHTML = '';
      this._syncDownloadButtons();
    }
    // The last definition's rows are not the chosen one's: both detail
    // regions go to their skeletons at once, before either read is out.
    ['steps', 'flows'].forEach((list) => {
      const container = document.getElementById('wizard-' + list);
      if (container) {
        container.setAttribute('aria-busy', 'true');
        container.innerHTML = this._skeletonRows(list);
      }
    });
    this.refresh();
  },

  _renderStepRow(step) {
    return `
      <div class="wizard-row" data-id="${this._esc(step.id)}">
        <span>${this._esc(step.ordinal)}</span>
        <span>${this._esc(step.name)}</span>
        <span>${this._esc(step.step_key)}</span>
        <span>${this._esc(step.step_type)}</span>
        <button type="button" class="btn btn-secondary btn-sm delete-step-btn" data-requires-role="admin" data-id="${this._esc(step.id)}">Delete</button>
      </div>
    `;
  },

  async loadSteps() {
    const container = document.getElementById('wizard-steps');
    if (!container) return;
    this._showListLoading(container, 'steps');
    const res = await ApiClient.get('/process-steps');
    this._hideListLoading(container);
    if (!res.ok) return this._renderListError(container, 'steps', res.error, () => this.loadSteps());
    const steps = this._rows(res.data)
      .filter(s => this._sameId(s.process_definition_id, this._selectedDefinitionId));
    // The flow form offers the chosen definition's steps: none when it has none.
    this._refreshFlowSelects(steps);
    if (!steps.length) return this._renderListEmpty(container, 'steps');
    let html = '';
    for (const step of steps) {
      html += this._renderStepRow(step);
    }
    container.innerHTML = html;
    // A row's Delete button is admin-only: for a user without the
    // role it leaves the panel before any handler is bound to it.
    this._applyAdminGating();
    container.querySelectorAll('.delete-step-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.deleteStep(btn.dataset.id));
    });
  },

  _refreshFlowSelects(steps) {
    const sourceEl = document.getElementById('wizard-flow-source');
    const targetEl = document.getElementById('wizard-flow-target');
    if (!sourceEl || !targetEl) return;
    const options = steps.map(s => `<option value="${this._esc(s.step_key)}">${this._esc(s.step_key)}</option>`).join('');
    sourceEl.innerHTML = '<option value="">Select source</option>' + options;
    targetEl.innerHTML = '<option value="">Select target</option>' + options;
  },

  async createStep() {
    const name = document.getElementById('wizard-step-name').value.trim();
    const stepKey = document.getElementById('wizard-step-key').value.trim();
    const ordinalInput = document.getElementById('wizard-step-ordinal').value;
    const stepType = document.getElementById('wizard-step-type').value;
    const serviceImpl = document.getElementById('wizard-step-service-impl')?.value.trim() || null;
    const groups = document.getElementById('wizard-step-groups')?.value.trim() || null;
    const formKey = document.getElementById('wizard-step-form-key')?.value.trim() || null;

    if (!name || !stepKey) return this._toast('Name and key are required', true);

    const payload = {
      process_definition_id: this._selectedDefinitionId,
      name,
      step_key: stepKey,
      ordinal: Number(ordinalInput),
      step_type: stepType,
      service_impl: serviceImpl,
      candidate_groups: groups,
      form_key: formKey,
    };

    const res = await ApiClient.post('/process-steps', payload);
    if (res.ok) {
      document.getElementById('wizard-step-name').value = '';
      document.getElementById('wizard-step-key').value = '';
      document.getElementById('wizard-step-ordinal').value = '';
      this._notice('Step created');
      await this.loadSteps();
    } else {
      this._toast(res.error || 'Failed to create step', true);
    }
  },

  async deleteStep(id) {
    const res = await ApiClient.delete(`/process-steps/${id}`);
    if (res.ok) {
      this._notice('Step deleted');
      await this.loadSteps();
    } else {
      this._toast(res.error || 'Failed to delete step', true);
    }
  },

  _renderFlowRow(flow) {
    const defaultMarker = flow.is_default ? ' [DEFAULT]' : '';
    return `
      <div class="wizard-row" data-id="${this._esc(flow.id)}">
        <span>${this._esc(flow.name)}</span>
        <span>${this._esc(flow.flow_key)}</span>
        <span>${this._esc(flow.source_step)} → ${this._esc(flow.target_step)}</span>
        <span>${defaultMarker}</span>
        <button type="button" class="btn btn-secondary btn-sm delete-flow-btn" data-requires-role="admin" data-id="${this._esc(flow.id)}">Delete</button>
      </div>
    `;
  },

  async loadFlows() {
    const container = document.getElementById('wizard-flows');
    if (!container) return;
    this._showListLoading(container, 'flows');
    const res = await ApiClient.get('/sequence-flows');
    this._hideListLoading(container);
    if (!res.ok) return this._renderListError(container, 'flows', res.error, () => this.loadFlows());
    const flows = this._rows(res.data)
      .filter(f => this._sameId(f.process_definition_id, this._selectedDefinitionId));
    if (!flows.length) return this._renderListEmpty(container, 'flows');
    let html = '';
    for (const flow of flows) {
      html += this._renderFlowRow(flow);
    }
    container.innerHTML = html;
    // A row's Delete button is admin-only: for a user without the
    // role it leaves the panel before any handler is bound to it.
    this._applyAdminGating();
    container.querySelectorAll('.delete-flow-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.deleteFlow(btn.dataset.id));
    });
  },

  async createFlow() {
    const name = document.getElementById('wizard-flow-name').value.trim();
    const flowKey = document.getElementById('wizard-flow-key').value.trim();
    const sourceStep = document.getElementById('wizard-flow-source').value;
    const targetStep = document.getElementById('wizard-flow-target').value;
    const conditionExpression = document.getElementById('wizard-flow-condition')?.value.trim() || null;
    const isDefault = document.getElementById('wizard-flow-default')?.checked || false;

    if (!name || !flowKey) return this._toast('Name and key are required', true);

    const payload = {
      process_definition_id: this._selectedDefinitionId,
      name,
      flow_key: flowKey,
      source_step: sourceStep,
      target_step: targetStep,
      condition_expression: conditionExpression,
      is_default: isDefault,
    };

    const res = await ApiClient.post('/sequence-flows', payload);
    if (res.ok) {
      document.getElementById('wizard-flow-name').value = '';
      document.getElementById('wizard-flow-key').value = '';
      this._notice('Flow created');
      await this.loadFlows();
    } else {
      this._toast(res.error || 'Failed to create flow', true);
    }
  },

  async deleteFlow(id) {
    const res = await ApiClient.delete(`/sequence-flows/${id}`);
    if (res.ok) {
      this._notice('Flow deleted');
      await this.loadFlows();
    } else {
      this._toast(res.error || 'Failed to delete flow', true);
    }
  },

  // The press belongs to the definition chosen at the moment of the
  // press: the read goes to that definition, and an answer arriving
  // after another definition was chosen changes nothing — the diagram
  // region and the downloads belong to the chosen definition now.
  async generate() {
    const definitionId = this._selectedDefinitionId;
    const res = await ApiClient.post(`/process-definitions/${definitionId}/generate`);
    if (!this._sameId(definitionId, this._selectedDefinitionId)) return;
    if (!res.ok) {
      this._toast(res.error || 'Generation failed', true);
      return;
    }
    this._generatedXml = res.data.bpmn_xml;
    this._generatedSvg = res.data.svg;
    this._processKey = res.data.process_key;
    document.getElementById('wizard-svg').innerHTML = this._generatedSvg;
    this._syncDownloadButtons();
  },

  // The downloads save the diagram on screen, so they are on exactly
  // while the diagram region holds one and off while it does not.
  _syncDownloadButtons() {
    const region = document.getElementById('wizard-svg');
    const on = !!region && region.innerHTML.trim() !== '';
    const xmlBtn = document.getElementById('wizard-download-xml');
    const svgBtn = document.getElementById('wizard-download-svg');
    if (xmlBtn) xmlBtn.disabled = !on;
    if (svgBtn) svgBtn.disabled = !on;
  },

  // A press saves the diagram on screen as one file named after its
  // process key: the key is captured with the bytes at the press, so a
  // later generate for another definition cannot rename the artifact.
  downloadXml() {
    const xml = this._generatedXml;
    const processKey = this._processKey;
    if (!xml || !processKey) return;
    this._saveFile(`${processKey}.bpmn`, xml, 'application/xml');
  },

  downloadSvg() {
    const svg = this._generatedSvg;
    const processKey = this._processKey;
    if (!svg || !processKey) return;
    this._saveFile(`${processKey}.svg`, svg, 'image/svg+xml');
  },

  _saveFile(filename, content, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },

  _stepTypeOptions() {
    return `
      <option value="start">Start</option>
      <option value="end">End</option>
      <option value="user">User</option>
      <option value="service">Service</option>
      <option value="gateway">Gateway</option>
    `;
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Wizard };
}
