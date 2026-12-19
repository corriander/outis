// Provider-backed profile authoring for the Cookbook.
//
// Outis owns the authoring experience; the external ProfileService owns the
// profile schema, validation, path resolution, and persistence. Every field
// rendered here is discovered from the service's form document — no profile
// field is named in this file or in its model.
//
// Contract normalization and the pure editor state machine live in
// frontend/cookbookProfileEditorModel.ts. Keep DOM work here.

import {
  applyConflict,
  applyPreview,
  applySaved,
  applyWriteFailure,
  artifactRefFor,
  authorityAccepted,
  beginCopy,
  beginDraft,
  beginEdit,
  canDelete,
  canSubmit,
  clearEditor,
  createEditorState,
  fieldAllowed,
  fieldConstraints,
  fieldItemOptions,
  fieldKind,
  fieldLabel,
  formatFieldValue,
  formLayout,
  isDirty,
  localFieldHints,
  nextPreviewToken,
  parseFormDocument,
  profileFromEnvelope,
  profileSummaries,
  resolveConflictWithLocal,
  resolveConflictWithRemote,
  setFieldValue,
  submissionValues,
  widgetForField,
} from './generated/cookbookProfileEditorModel.js';

export {
  artifactRefFor,
  formLayout,
  parseFormDocument,
  profileSummaries,
  widgetForField,
};

import { nodeHeaders, nodePickerHtml } from './cookbookNodes.js';

const PREFIX = '/api/cookbook/profile-service';
const RUNTIME_PREFIX = '/api/cookbook/runtime-controller';

// Long enough that ordinary typing does not fire a request per keystroke,
// short enough that feedback still feels attached to the edit.
const PREVIEW_DEBOUNCE_MS = 600;

let _available = false;
let _provider = null;
let _applyAvailable = false;
let _service = null;
let _form = null;
let _profiles = [];
let _state = createEditorState();
let _artifactContext = null;
// Describes the artifact the OPEN profile is bound to, which is not the same
// thing as the inventory's current selection and must never be re-derived from
// it: the binding is fixed when the draft is seeded or the profile is read.
let _boundArtifact = null;
// An artifact chosen for an unbound profile, applied by the next save so the
// binding travels through the same ETag-guarded write as every other edit.
let _pendingBind = null;
// The open profile's launch path and the service's derived match for it. The
// path is the one fact that identifies which artifact a profile is about, and
// the match is the service's answer to that question -- neither is guessable
// from the inventory's current selection.
let _openModelPath = null;
let _openMatch = null;
let _loaded = false;
let _busy = false;
let _previewTimer = null;
// Which write was refused, so the conflict offers the right choice: a delete
// has no local edits to weigh against the provider's version.
let _conflictOperation = 'Save';
// Field specs in render order, so a control can be resolved from its index
// without interpolating a provider-supplied id into a DOM id.
let _fieldsByIndex = [];

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function _el(id) {
  return document.getElementById(id);
}

// ── transport ──

async function _request(method, path, { body, ifMatch, fetchImpl = globalThis.fetch } = {}) {
  const headers = { Accept: 'application/json', ...nodeHeaders() };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  // Only ever an explicit expected-version. A wildcard would turn a stale
  // draft into a silent overwrite of someone else's newer profile.
  if (ifMatch) headers['If-Match'] = ifMatch;
  const init = { method, headers, credentials: 'same-origin' };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetchImpl(`${PREFIX}${path}`, init);
  let payload = null;
  try { payload = await response.json(); } catch {}
  return {
    ok: response.ok,
    status: response.status,
    body: payload,
    etag: response.headers?.get?.('ETag') || null,
  };
}

function _transportMessage(error) {
  return error?.message || 'The profile service could not be reached.';
}

// ── rendering ──

function _controlHtml(field, index, value) {
  const widget = widgetForField(field, _form);
  const domId = `cookbook-profile-field-${index}`;
  const describedBy = `${domId}-help ${domId}-feedback`;
  const common = `id="${domId}" data-field-index="${index}" aria-describedby="${esc(describedBy)}"`;
  const nullable = field.nullable !== false;

  if (widget === 'toggle' || fieldKind(field) === 'boolean') {
    return `<input type="checkbox" class="cookbook-profile-toggle" ${common}${value === true ? ' checked' : ''} />`;
  }
  if (widget === 'select' || (fieldKind(field) === 'enum' && fieldAllowed(field).length)) {
    const options = fieldAllowed(field);
    const current = value === null || value === undefined ? '' : String(value);
    const blank = nullable || !options.includes(current)
      ? `<option value=""${current === '' ? ' selected' : ''}>—</option>`
      : '';
    const rendered = options.map(option => (
      `<option value="${esc(option)}"${option === current ? ' selected' : ''}>${esc(option)}</option>`
    )).join('');
    return `<select class="cookbook-profile-select" ${common}>${blank}${rendered}</select>`;
  }
  if (widget === 'chips' || fieldKind(field) === 'list') {
    const selected = (Array.isArray(value) ? value : []).map(item => String(item));
    const options = fieldItemOptions(field);
    if (options.length) {
      const boxes = options.map((option, optionIndex) => `
        <label class="cookbook-profile-chip">
          <input type="checkbox" data-field-index="${index}" data-chip-value="${esc(option)}"
                 id="${domId}-${optionIndex}"${selected.includes(option) ? ' checked' : ''} />
          <span>${esc(option)}</span>
        </label>`).join('');
      // A group of checkboxes is not a labelable control, so it is named by
      // the field's label rather than pointed at by a `for` attribute.
      return `<div class="cookbook-profile-chips" role="group" aria-labelledby="${domId}-label" aria-describedby="${esc(describedBy)}" data-field-index="${index}">${boxes}</div>`;
    }
    return `<input type="text" class="cookbook-profile-input" ${common} value="${esc(selected.join(', '))}" placeholder="comma separated" />`;
  }
  if (widget === 'number' || fieldKind(field) === 'integer') {
    const constraints = fieldConstraints(field);
    const min = constraints.min === undefined ? '' : ` min="${esc(constraints.min)}"`;
    const max = constraints.max === undefined ? '' : ` max="${esc(constraints.max)}"`;
    return `<input type="number" class="cookbook-profile-input" ${common}${min}${max} value="${esc(formatFieldValue(field, value))}" />`;
  }
  // Anything else, including a widget this editor does not recognise, stays
  // editable as text rather than disappearing from a lossy replace.
  return `<input type="text" class="cookbook-profile-input" ${common} value="${esc(formatFieldValue(field, value))}" />`;
}

function _isChipGroup(field) {
  const widget = widgetForField(field, _form);
  return (widget === 'chips' || fieldKind(field) === 'list') && fieldItemOptions(field).length > 0;
}

function _fieldHtml(field, index, value) {
  const domId = `cookbook-profile-field-${index}`;
  const help = typeof field.help === 'string' && field.help ? field.help : '';
  const required = field.nullable === false
    ? '<span class="cookbook-profile-required" aria-hidden="true">*</span>'
    : '';
  const naming = _isChipGroup(field) ? '' : ` for="${domId}"`;
  return `
    <div class="cookbook-profile-field" data-field-index="${index}">
      <label class="cookbook-profile-label" id="${domId}-label"${naming}>${esc(fieldLabel(field))}${required}</label>
      ${_controlHtml(field, index, value)}
      <div class="cookbook-profile-help" id="${domId}-help">${esc(help)}</div>
      <div class="cookbook-profile-feedback" id="${domId}-feedback"></div>
    </div>`;
}

function _renderForm() {
  const host = _el('cookbook-profile-form');
  if (!host) return;
  _fieldsByIndex = [];
  if (_state.mode === 'idle' || !_form) {
    host.innerHTML = '';
    return;
  }
  const groups = formLayout(_form);
  let index = 0;
  const sections = groups.map(group => {
    const fields = group.fields.map(field => {
      const html = _fieldHtml(field, index, _state.values[field.id] ?? null);
      _fieldsByIndex.push(field);
      index += 1;
      return html;
    }).join('');
    return `
      <section class="cookbook-profile-group">
        <h3>${esc(group.label)}</h3>
        <div class="cookbook-profile-group-fields">${fields}</div>
      </section>`;
  }).join('');
  host.innerHTML = sections;
  _renderFeedback();
}

function _renderFeedback() {
  const hints = _form ? localFieldHints(_form, _state.values) : {};
  _fieldsByIndex.forEach((field, index) => {
    const node = _el(`cookbook-profile-field-${index}-feedback`);
    if (!node) return;
    // The provider is authoritative: its message replaces the local hint for
    // that field rather than stacking with it.
    const errors = _state.fieldErrors[field.id];
    const messages = errors && errors.length ? errors : (hints[field.id] || []);
    const isError = Boolean(errors && errors.length);
    node.className = `cookbook-profile-feedback${messages.length ? (isError ? ' is-error' : ' is-hint') : ''}`;
    node.textContent = messages.join(' ');
    const control = _el(`cookbook-profile-field-${index}`);
    if (control) control.setAttribute('aria-invalid', isError ? 'true' : 'false');
  });
  _renderBanner();
  _renderActions();
}

function _renderBanner() {
  const host = _el('cookbook-profile-banner');
  if (!host) return;
  const parts = [];
  if (_state.conflict) {
    // A delete conflict has no local edits to weigh, so the choice is only
    // about which version the retry acts on.
    const deleting = _conflictOperation === 'Delete';
    const remoteLabel = deleting ? 'Load their version' : 'Discard my edits, load theirs';
    const localLabel = deleting ? 'Keep mine and retry' : 'Keep my edits and overwrite';
    parts.push(`
      <div class="cookbook-profile-conflict">
        <p>${esc(_state.conflict.message)}</p>
        <div class="cookbook-profile-conflict-actions">
          <button type="button" class="hwfit-gpu-btn" id="cookbook-profile-take-remote">${esc(remoteLabel)}</button>
          <button type="button" class="hwfit-gpu-btn" id="cookbook-profile-take-local">${esc(localLabel)}</button>
        </div>
      </div>`);
  }
  for (const error of _state.formErrors) {
    const where = error.pointer && error.pointer !== '/' ? `${error.pointer}: ` : '';
    parts.push(`<div class="cookbook-profile-message is-error">${esc(where)}${esc(error.message)}</div>`);
  }
  for (const warning of _state.warnings) {
    parts.push(`<div class="cookbook-profile-message is-warning">${esc(warning.message)}</div>`);
  }
  host.innerHTML = parts.join('');
}

function _renderActions() {
  const save = _el('cookbook-profile-save');
  const revert = _el('cookbook-profile-revert');
  const remove = _el('cookbook-profile-delete');
  const apply = _el('cookbook-profile-apply');
  const dirty = isDirty(_state);
  if (save) {
    save.disabled = _busy || !canSubmit(_state);
    save.textContent = _state.mode === 'new' ? 'Create profile' : 'Save';
  }
  if (revert) revert.disabled = _busy || !dirty;
  const copy = _el('cookbook-profile-save-as');
  if (copy) {
    // Hidden while drafting for the same reason delete is: a draft is not yet
    // a profile, so there is nothing to save a copy of.
    copy.hidden = _state.mode !== 'editing';
    copy.disabled = _busy || _state.mode !== 'editing';
  }
  if (remove) {
    // Hidden rather than disabled while drafting: there is nothing persisted
    // for it to act on, so offering it at all would be misleading.
    remove.hidden = _state.mode !== 'editing';
    remove.disabled = _busy || !canDelete(_state);
  }
  if (apply) {
    // Applying acts on the provider's saved profile set. A dirty editor would
    // make it too easy to mistake local, unsaved values for what gets picked up.
    apply.hidden = !_applyAvailable;
    apply.disabled = _busy || dirty || _state.mode !== 'editing';
  }
}

function _setStatus(message, kind = '') {
  const node = _el('cookbook-profile-status');
  if (!node) return;
  node.textContent = message;
  node.classList.toggle('is-error', kind === 'error');
  node.classList.toggle('is-empty', kind === 'empty');
}

function _artifactLabel(artifact) {
  return artifact.filename || artifact.logical_path || artifact.id;
}

function _refLabel(ref) {
  if (!ref || typeof ref.artifact_id !== 'string' || !ref.artifact_id) return null;
  return ref.artifact_id;
}

function _addLaunchPath(node) {
  if (!_openModelPath) return;
  // The path is the profile's identity. A name like "gemma" cannot separate
  // two GGUFs of gemma, and every judgement about binding rests on knowing
  // which file is meant, so it is shown rather than kept on the wire.
  const path = document.createElement('span');
  path.className = 'cookbook-profile-path';
  path.title = _openModelPath;
  path.textContent = `Launches: ${_openModelPath}`;
  node.appendChild(path);
}

function _renderContext() {
  const node = _el('cookbook-profile-context');
  const create = _el('cookbook-profile-new');
  if (!node) return;
  // A profile exists to launch one specific artifact, so while one is open the
  // line names the artifact THAT profile is bound to. Showing the inventory's
  // current selection here would misreport the single most load-bearing fact
  // about the draft the moment the operator browsed anywhere else.
  if (_state.mode !== 'idle') {
    node.textContent = '';
    if (_boundArtifact) {
      node.appendChild(document.createTextNode(`Profile for: ${_boundArtifact}`));
    } else if (_pendingBind) {
      node.appendChild(document.createTextNode(`Will bind to ${_pendingBind.label} when saved.`));
    } else {
      node.appendChild(document.createTextNode('This profile records no artifact.'));
      // Profiles authored before artifact identity existed land here. The
      // service derives which artifact the recorded path names, so the offer
      // is one click on a specific file rather than an instruction to go and
      // recognise it in another tab -- which is how the wrong one gets bound.
      if (_openMatch) {
        const bind = document.createElement('button');
        bind.type = 'button';
        bind.className = 'cookbook-profile-bind';
        bind.dataset.bindMatch = '1';
        bind.textContent = `Bind to ${_openMatch.filename}`;
        bind.title = `Matched on the path this profile already launches: ${_openModelPath || ''}`;
        bind.disabled = _busy;
        node.appendChild(bind);
      } else if (_artifactContext) {
        // No match: either the path names nothing this inventory holds, or two
        // artifacts claim it. The inventory selection is the only remaining
        // route, and the service refuses it if the paths disagree.
        const bind = document.createElement('button');
        bind.type = 'button';
        bind.className = 'cookbook-profile-bind';
        bind.dataset.bindArtifact = '1';
        bind.textContent = `Bind to ${_artifactLabel(_artifactContext.artifact)}`;
        bind.disabled = _busy;
        node.appendChild(bind);
      }
    }
    _addLaunchPath(node);
    node.classList.toggle('is-error', !_boundArtifact && !_pendingBind);
    if (create) create.disabled = _busy || !_artifactContext || !_form;
    return;
  }
  if (!_artifactContext || !_form) {
    node.textContent = 'Select an artifact in the Inventory tab to start a profile.';
    node.classList.remove('is-error');
    if (create) create.disabled = true;
    return;
  }
  const { artifact, provider } = _artifactContext;
  const name = artifact.filename || artifact.logical_path || artifact.id;
  const authority = provider?.id || '';
  const accepted = authorityAccepted(_service, authority);
  node.textContent = accepted
    ? `Selected artifact: ${name}`
    : `Selected artifact: ${name} — this service does not list "${authority}" among the authorities it accepts.`;
  node.classList.toggle('is-error', !accepted);
  if (create) create.disabled = _busy;
}

function _renderProfileList() {
  const host = _el('cookbook-profile-list');
  if (!host) return;
  if (!_profiles.length) {
    host.innerHTML = '<div class="cookbook-profile-empty">No profiles yet.</div>';
    return;
  }
  // An unbound profile is one nothing can launch from, and it is invisible
  // unless the list says so -- the same gap the inventory chips close from the
  // other side.
  host.innerHTML = _profiles.map(profile => {
    const unbound = !profile.artifact_ref;
    const title = profile.model_path ? ` title="Launches: ${esc(profile.model_path)}"` : '';
    const mark = unbound
      ? `<span class="cookbook-profile-unbound">${profile.artifact_match ? 'MATCHED' : 'NO ARTIFACT'}</span>`
      : '';
    return `
    <button type="button" class="cookbook-profile-entry${profile.id === _state.profileId ? ' is-active' : ''}"
            data-profile-id="${esc(profile.id)}"${title}>${esc(profile.label)}${mark}</button>`;
  }).join('');
}

function _renderEditorShell() {
  const editor = _el('cookbook-profile-editor');
  const heading = _el('cookbook-profile-editing');
  if (heading) {
    heading.textContent = _state.mode === 'new'
      ? 'New profile'
      : (_state.mode === 'editing' ? `Editing ${_state.profileId}` : '');
  }
  if (editor) editor.hidden = _state.mode === 'idle';
}

/** Profiles the service can bind without anyone having to identify anything. */
function _bindableProfiles() {
  return _profiles.filter(profile => !profile.artifact_ref && profile.artifact_match && profile.etag);
}

function _renderBindAll() {
  const button = _el('cookbook-profile-bind-all');
  if (!button) return;
  const pending = _bindableProfiles().length;
  // An estate that predates artifact identity has dozens of these, and every
  // one of them is a lookup the service has already done. Offering them one at
  // a time is the same work forty times over, so the offer is collective.
  button.hidden = pending === 0;
  button.disabled = _busy;
  button.textContent = `Bind ${pending} profile${pending === 1 ? '' : 's'} to matched artifacts`;
}

function _renderAll() {
  _renderContext();
  _renderProfileList();
  _renderBindAll();
  _renderEditorShell();
  _renderForm();
}

// ── loading ──

export async function loadProfiles({ force = false, fetchImpl = globalThis.fetch } = {}) {
  if (!_available) {
    _setStatus('Configure an external ProfileService provider to author profiles.', 'empty');
    return null;
  }
  if (_loaded && !force) {
    _renderAll();
    return _form;
  }
  _setStatus('Loading profile service…');
  const refresh = _el('cookbook-profile-refresh');
  refresh?.classList.add('spinning');
  if (refresh) refresh.disabled = true;
  try {
    const service = await _request('GET', '', { fetchImpl });
    if (!service.ok) throw new Error(_envelopeMessage(service.body) || `Discovery failed (HTTP ${service.status})`);
    _service = service.body;

    const form = await _request('GET', '/form', { fetchImpl });
    if (!form.ok) throw new Error(_envelopeMessage(form.body) || `Form request failed (HTTP ${form.status})`);
    const parsed = parseFormDocument(form.body);
    if (!parsed) throw new Error('The profile service returned an unusable form document.');
    _form = parsed;

    await _loadProfileList({ fetchImpl });
    _loaded = true;
    const providerName = _service?.provider_name || _provider;
    const providerNode = _el('cookbook-profile-provider');
    if (providerNode) providerNode.textContent = providerName ? `Provider: ${providerName}` : 'External provider';
    _setStatus(`${_profiles.length} profile${_profiles.length === 1 ? '' : 's'}.`);
    _renderAll();
    return _form;
  } catch (error) {
    _loaded = false;
    _setStatus(_transportMessage(error), 'error');
    return null;
  } finally {
    refresh?.classList.remove('spinning');
    if (refresh) refresh.disabled = !_available;
  }
}

async function _loadProfileList({ fetchImpl = globalThis.fetch } = {}) {
  const listed = await _request('GET', '/profiles', { fetchImpl });
  if (!listed.ok) throw new Error(_envelopeMessage(listed.body) || `Profile list failed (HTTP ${listed.status})`);
  _profiles = profileSummaries(listed.body);
  _renderProfileList();
  _renderBindAll();
  _announceProfileCoverage();
}

/** Tell the Inventory island how many profiles each artifact has.
 *
 * An artifact with no profile is downloaded weight that nothing can launch,
 * and the inventory is where that is noticed or forgotten. The count travels
 * as an event because the two islands stay independent; inventory renders
 * nothing until it hears this, so an unconfigured provider never paints
 * "No profile" over artifacts it knows nothing about.
 */
function _announceProfileCoverage() {
  const counts = {};
  for (const profile of _profiles) {
    const id = _refLabel(profile.artifact_ref);
    if (id) counts[id] = (counts[id] || 0) + 1;
  }
  document.dispatchEvent(new CustomEvent('cookbook:profile-coverage', { detail: { counts } }));
}

function _envelopeMessage(body) {
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  return errors.map(entry => entry?.message).filter(Boolean).join(' ');
}

// ── editing ──

async function _startDraft({ fetchImpl = globalThis.fetch } = {}) {
  if (!_artifactContext || !_form) return;
  // Seeding replaces whatever is open, so it asks first for the same reason
  // switching profiles does.
  if (isDirty(_state) && !(await _confirmDiscard())) return;
  const ref = artifactRefFor(_artifactContext.provider, _artifactContext.artifact);
  if (!ref) {
    _setStatus('That artifact does not carry the identity the service needs.', 'error');
    return;
  }
  _busy = true;
  _renderActions();
  try {
    const draft = await _request('POST', '/draft', { body: { artifact_ref: ref }, fetchImpl });
    if (!draft.ok) {
      _setStatus(_envelopeMessage(draft.body) || `Draft failed (HTTP ${draft.status})`, 'error');
      return;
    }
    _state = beginDraft(_state, _form, draft.body, ref);
    _boundArtifact = _artifactLabel(_artifactContext.artifact);
    _openModelPath = null;
    _openMatch = null;
    _pendingBind = null;
    _setStatus('Draft seeded from the selected artifact. Nothing is saved yet.');
  } catch (error) {
    _setStatus(_transportMessage(error), 'error');
  } finally {
    _busy = false;
    _renderAll();
  }
}

/**
 * Open the values in front of the operator as a new profile ("save as").
 *
 * Copies what is on screen rather than what was last persisted: an operator
 * who tweaked a profile and then decided the tweak deserved its own name
 * meant the tweak to come with it.
 *
 * A bound profile can ask the provider for a draft, whose name steps around
 * the ones already taken, so the copy opens ready to save. An unbound one has
 * no artifact to seed from, so its copy keeps the source's name and the
 * provider's collision refusal is what offers a free spelling.
 */
async function _saveAs({ fetchImpl = globalThis.fetch } = {}) {
  if (_state.mode !== 'editing' || !_form || _busy) return;
  _busy = true;
  _renderActions();
  const source = { values: _state.values, artifact_ref: _state.artifactRef };
  try {
    let draft = null;
    if (_state.artifactRef) {
      const response = await _request('POST', '/draft', {
        body: { artifact_ref: _state.artifactRef },
        fetchImpl,
      });
      // A draft that does not arrive costs the copy its suggested name, not
      // the copy itself.
      if (response.ok) draft = response.body;
    }
    _state = beginCopy(_state, _form, source, draft);
    // The binding the operator lined up was for the profile they were
    // editing; it does not follow the copy into a different save.
    _pendingBind = null;
    // The copy launches the same path as its source, so what the island knows
    // about that path -- its artifact and any match for it -- still holds.
    _setStatus(draft
      ? 'Copied to a new profile, named around the ones already taken. Nothing is saved yet.'
      : 'Copied to a new profile. Give it a free name before saving. Nothing is saved yet.');
  } catch (error) {
    // The copy never happened, so the source is still what is open.
    _setStatus(`${_transportMessage(error)} Your profile is still open.`, 'error');
  } finally {
    _busy = false;
    _renderAll();
  }
}

async function _confirmDiscard() {
  const message = 'Discard your unsaved changes to this profile?';
  const styled = window.styledConfirm;
  if (styled) return await styled(message, { confirmText: 'Discard', cancelText: 'Keep editing' });
  return window.confirm ? window.confirm(message) : true;
}

async function _openProfile(profileId, { fetchImpl = globalThis.fetch } = {}) {
  if (!_form) return;
  // Switching profiles is the one place a draft can be lost, so it is the one
  // place that asks first.
  if (isDirty(_state) && !(await _confirmDiscard())) return;
  _busy = true;
  _renderActions();
  try {
    const read = await _request('GET', `/profiles/${encodeURIComponent(profileId)}`, { fetchImpl });
    if (!read.ok) {
      _setStatus(_envelopeMessage(read.body) || `Could not read ${profileId} (HTTP ${read.status})`, 'error');
      return;
    }
    const profile = profileFromEnvelope(read.body);
    if (!profile) {
      _setStatus('The profile service returned an unusable profile.', 'error');
      return;
    }
    _state = beginEdit(_state, _form, profile, read.etag);
    _adoptProfileIdentity(profile);
    _pendingBind = null;
    _setStatus(`Editing ${profile.id}.`);
  } catch (error) {
    _setStatus(_transportMessage(error), 'error');
  } finally {
    // Render after clearing the flag, not before: controls rendered while busy
    // are rendered disabled, and _renderActions does not reach the bind button.
    _busy = false;
    _renderAll();
  }
}

/** Adopt what the service says this profile is about: its path and its match. */
function _adoptProfileIdentity(profile) {
  _boundArtifact = _refLabel(profile.artifact_ref);
  _openModelPath = profile.model_path || null;
  _openMatch = profile.artifact_ref ? null : profile.artifact_match;
}

function _forgetOpenProfile() {
  _boundArtifact = null;
  _pendingBind = null;
  _openModelPath = null;
  _openMatch = null;
}

function _schedulePreview() {
  if (_previewTimer) window.clearTimeout(_previewTimer);
  _previewTimer = window.setTimeout(() => { _runPreview(); }, PREVIEW_DEBOUNCE_MS);
}

async function _runPreview({ fetchImpl = globalThis.fetch } = {}) {
  if (_state.mode === 'idle' || !_form) return;
  _state = nextPreviewToken(_state);
  const token = _state.previewToken;
  try {
    const preview = await _request('POST', '/preview', {
      body: { values: submissionValues(_form, _state.values, _state.baseline) },
      fetchImpl,
    });
    // A rejected preview is still a 200 carrying errors; a transport or
    // configuration fault is not preview feedback and must not be rendered
    // as though the user's values caused it.
    if (preview.status !== 200) return;
    _state = applyPreview(_state, token, preview.body);
    _renderFeedback();
  } catch {
    // Validation is a convenience; an unreachable service surfaces on save.
  }
}

async function _save({ fetchImpl = globalThis.fetch, rebind = false } = {}) {
  if (!canSubmit(_state) || !_form || _busy) return;
  _busy = true;
  _renderActions();
  const values = submissionValues(_form, _state.values, _state.baseline);
  try {
    const replaceBody = { values };
    // A pending binding rides the ordinary save so it is covered by the same
    // If-Match as every other edit.
    if (_pendingBind) {
      replaceBody.artifact_ref = _pendingBind.ref;
      if (rebind) replaceBody.rebind = true;
    }
    const response = _state.mode === 'new'
      ? await _request('POST', '/profiles', {
        body: { artifact_ref: _state.artifactRef, values },
        fetchImpl,
      })
      : await _request('PUT', `/profiles/${encodeURIComponent(_state.profileId)}`, {
        body: replaceBody,
        ifMatch: _state.etag,
        fetchImpl,
      });

    if (response.status === 412) {
      await _enterConflict({ fetchImpl });
      return;
    }
    if (!response.ok) {
      // A refused bind is a question, not a failure: the service is reporting
      // that this artifact is a different file from the one the profile
      // launches. Only the operator can say whether that is the intent.
      if (!rebind && _pendingBind && await _confirmRepoint(response.body)) {
        _busy = false;
        await _save({ fetchImpl, rebind: true });
        return;
      }
      _state = applyWriteFailure(_state, response.body);
      _setStatus(_envelopeMessage(response.body) || `Save failed (HTTP ${response.status})`, 'error');
      _renderFeedback();
      return;
    }
    const profile = profileFromEnvelope(response.body);
    _state = applySaved(_state, _form, profile, response.etag);
    _pendingBind = null;
    _adoptProfileIdentity(profile);
    await _loadProfileList({ fetchImpl });
    _setStatus(`Saved ${_state.profileId}.`);
  } catch (error) {
    // The draft is untouched: a provider outage must not cost the user their
    // edits.
    _setStatus(`${_transportMessage(error)} Your draft is still here.`, 'error');
  } finally {
    _busy = false;
    _renderAll();
  }
}

/**
 * Bind every profile whose recorded path already names exactly one artifact.
 *
 * Each write is an ordinary ETag-guarded replace of the profile's own stored
 * values, so this is the same operation the editor performs, repeated -- not a
 * privileged bulk path. Nothing here decides which artifact anything is: a
 * profile without an unambiguous match is left alone, and the service still
 * refuses any binding that would move a profile onto a different file.
 */
async function _bindAllMatched({ fetchImpl = globalThis.fetch } = {}) {
  const pending = _bindableProfiles();
  if (!pending.length || _busy) return;
  _busy = true;
  _renderBindAll();
  let bound = 0;
  const failures = [];
  try {
    for (const profile of pending) {
      try {
        const response = await _request('PUT', `/profiles/${encodeURIComponent(profile.id)}`, {
          body: { values: profile.values, artifact_ref: profile.artifact_match.artifact_ref },
          ifMatch: profile.etag,
          fetchImpl,
        });
        if (response.ok) bound += 1;
        else failures.push(`${profile.id}: ${_envelopeMessage(response.body) || `HTTP ${response.status}`}`);
      } catch (error) {
        failures.push(`${profile.id}: ${_transportMessage(error)}`);
      }
    }
    await _loadProfileList({ fetchImpl });
    // Partial success is the honest report: the ones that landed are bound,
    // and re-running only retries what is still unbound.
    _setStatus(
      failures.length
        ? `Bound ${bound}. ${failures.length} refused — ${failures[0]}`
        : `Bound ${bound} profile${bound === 1 ? '' : 's'}.`,
      failures.length ? 'error' : '',
    );
  } catch (error) {
    _setStatus(_transportMessage(error), 'error');
  } finally {
    _busy = false;
    _renderAll();
  }
}

/** Ask before moving a profile onto a different file from the one it launches. */
async function _confirmRepoint(body) {
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const mismatch = errors.find(entry => entry?.code === 'artifact_path_mismatch');
  if (!mismatch) return false;
  const meta = mismatch.meta || {};
  const message = [
    'That artifact is not the file this profile launches.',
    `Now: ${meta.current_model_path || 'unknown'}`,
    `Offered: ${meta.offered_model_path || 'unknown'}`,
    'Binding it changes which model this profile runs.',
  ].join('\n');
  const styled = window.styledConfirm;
  if (styled) {
    return await styled(message, { confirmText: 'Re-point profile', cancelText: 'Cancel' });
  }
  return window.confirm ? window.confirm(message) : false;
}

/**
 * A refused precondition, for either write.
 *
 * Resolving the conflict is what adopts the version just read, so the retry --
 * whether a save or a delete -- then acts on a version the user has seen.
 */
async function _enterConflict({ fetchImpl = globalThis.fetch, operation = 'Save' } = {}) {
  _conflictOperation = operation;
  let remote = null;
  try {
    const read = await _request('GET', `/profiles/${encodeURIComponent(_state.profileId)}`, { fetchImpl });
    if (read.ok) {
      const profile = profileFromEnvelope(read.body);
      if (profile) remote = { ...profile, etag: read.etag || profile.etag };
    }
  } catch {
    // Fall through: the conflict is still reportable without their version.
  }
  const kept = operation === 'Delete'
    ? 'Nothing was removed.'
    : 'Your edits are kept below.';
  _state = applyConflict(
    _state,
    remote
      ? `This profile changed since you loaded it. ${kept}`
      : `This profile changed since you loaded it, and the current version could not be read. ${kept}`,
    remote,
  );
  _setStatus(`${operation} refused: the profile changed since you loaded it.`, 'error');
  _renderFeedback();
}

async function _delete({ fetchImpl = globalThis.fetch } = {}) {
  if (!canDelete(_state) || _busy) return;
  const profileId = _state.profileId;
  const message = `Delete the profile "${profileId}"? The service removes it; this cannot be undone from here.`;
  const styled = window.styledConfirm;
  const confirmed = styled
    ? await styled(message, { confirmText: 'Delete', cancelText: 'Cancel' })
    : (window.confirm ? window.confirm(message) : false);
  if (!confirmed) return;
  _busy = true;
  _renderActions();
  try {
    const response = await _request('DELETE', `/profiles/${encodeURIComponent(profileId)}`, {
      ifMatch: _state.etag,
      fetchImpl,
    });
    if (response.status === 412) {
      await _enterConflict({ fetchImpl, operation: 'Delete' });
      return;
    }
    if (response.status !== 204) {
      _setStatus(_envelopeMessage(response.body) || `Delete failed (HTTP ${response.status})`, 'error');
      return;
    }
    _state = clearEditor(_state);
    _forgetOpenProfile();
    await _loadProfileList({ fetchImpl });
    _setStatus(`Deleted ${profileId}.`);
    _renderAll();
  } catch (error) {
    _setStatus(_transportMessage(error), 'error');
  } finally {
    _busy = false;
    _renderActions();
  }
}

function _revert() {
  if (!_form) return;
  _state = { ..._state, values: { ..._state.baseline }, fieldErrors: {}, formErrors: [] };
  _renderForm();
  _setStatus('Reverted to the last loaded version.');
}

function _runtimeMessage(body) {
  return _envelopeMessage(body) || 'The runtime controller refused the request.';
}

export function runtimeEvictionConflict(status, body) {
  if (status !== 409 || !Array.isArray(body?.errors)) return null;
  return body.errors.find(error => error?.code === 'would_evict') || null;
}

export function runtimeApplySummary(body) {
  const data = body?.data || {};
  const warnings = Array.isArray(body?.warnings) ? body.warnings : [];
  const details = [
    data.configuration ? `Configuration ${data.configuration}.` : null,
    data.state ? `Runtime ${data.state}.` : null,
    Array.isArray(data.evicted) && data.evicted.length
      ? `Evicted: ${data.evicted.join(', ')}.`
      : null,
    warnings[0]?.message || null,
  ].filter(Boolean).join(' ');
  return `Saved profiles applied.${details ? ` ${details}` : ''}`;
}

async function _applyProfiles({ allowEviction = false, fetchImpl = globalThis.fetch } = {}) {
  if (!_applyAvailable || _busy || _state.mode !== 'editing' || isDirty(_state)) return;
  _busy = true;
  _renderActions();
  _setStatus(allowEviction ? 'Applying profiles and replacing loaded work…' : 'Applying saved profiles…');
  try {
    const response = await fetchImpl(`${RUNTIME_PREFIX}/apply`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...nodeHeaders() },
      credentials: 'same-origin',
      body: JSON.stringify({ allow_eviction: allowEviction }),
    });
    let body = null;
    try { body = await response.json(); } catch {}
    const wouldEvict = runtimeEvictionConflict(response.status, body);
    if (wouldEvict && !allowEviction) {
      const models = Array.isArray(wouldEvict.meta?.models) ? wouldEvict.meta.models : [];
      const loaded = models.length ? `\n\nLoaded: ${models.join(', ')}` : '';
      const message = `Applying profiles will evict loaded work and may interrupt requests.${loaded}`;
      const styled = window.styledConfirm;
      const confirmed = styled
        ? await styled(message, { confirmText: 'Continue', cancelText: 'Wait' })
        : (window.confirm ? window.confirm(message) : false);
      if (confirmed) {
        _busy = false;
        await _applyProfiles({ allowEviction: true, fetchImpl });
      } else {
        _setStatus('Apply deferred. Nothing was changed.');
      }
      return;
    }
    if (!response.ok) {
      _setStatus(_runtimeMessage(body), 'error');
      return;
    }
    _setStatus(runtimeApplySummary(body));
  } catch (error) {
    _setStatus(error?.message || 'The runtime controller could not be reached.', 'error');
  } finally {
    _busy = false;
    _renderActions();
  }
}

// ── wiring ──

function _fieldAt(index) {
  const position = Number(index);
  return Number.isInteger(position) ? _fieldsByIndex[position] ?? null : null;
}

function _chipValues(index) {
  const boxes = document.querySelectorAll(
    `.cookbook-profile-chips[data-field-index="${index}"] input[type="checkbox"]`,
  );
  return [...boxes].filter(box => box.checked).map(box => box.dataset.chipValue);
}

function _onFieldInput(event) {
  const target = event.target;
  const index = target?.dataset?.fieldIndex;
  if (index === undefined) return;
  const field = _fieldAt(index);
  if (!field) return;
  const raw = target.dataset.chipValue !== undefined
    ? _chipValues(index)
    : (target.type === 'checkbox' ? target.checked : target.value);
  _state = setFieldValue(_state, field, raw);
  // Invalidate any preview already in flight: its reply describes values the
  // user has since typed past.
  _state = nextPreviewToken(_state);
  _renderFeedback();
  _schedulePreview();
}

export function profilesPanelHtml({
  available = false,
  provider = null,
  applyAvailable = false,
  runtimeProvider = null,
} = {}) {
  const providerText = provider ? `Provider: ${esc(provider)}` : 'No external ProfileService configured';
  return `
    <div class="cookbook-group hidden" data-backend-group="Profiles">
      <div class="admin-card cookbook-profile-card">
        <div class="cookbook-profile-heading">
          <div>
            <h2>Profiles</h2>
            <p class="memory-desc doclib-desc">Runtime profiles authored against an external service. The service owns the schema and validation.</p>
          </div>
          <button type="button" class="hwfit-gpu-btn" id="cookbook-profile-refresh" title="Reload form and profiles" aria-label="Reload form and profiles"${available ? '' : ' disabled'}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 4v6h6"/><path d="M23 20v-6h-6"/><path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10"/><path d="M3.51 15a9 9 0 0 0 14.85 3.36L23 14"/></svg>
          </button>
        </div>
        <div class="cookbook-profile-toolbar">
          <span id="cookbook-profile-context" class="cookbook-profile-context">Select an artifact in the Inventory tab to start a profile.</span>
          <button type="button" class="hwfit-gpu-btn" id="cookbook-profile-new" disabled>New profile</button>
          <button type="button" class="hwfit-gpu-btn cookbook-profile-bind-all" id="cookbook-profile-bind-all" hidden></button>
          ${nodePickerHtml()}
          <span id="cookbook-profile-provider">${providerText}</span>
          <span class="cookbook-profile-provider" id="cookbook-profile-runtime-provider"${applyAvailable ? '' : ' hidden'}>${applyAvailable ? `Runtime: ${esc(runtimeProvider || 'external controller')}` : ''}</span>
        </div>
        <div id="cookbook-profile-status" class="cookbook-profile-status">${available ? 'Open this tab to load the profile service.' : 'Configure an external ProfileService provider to author profiles.'}</div>
        <div class="cookbook-profile-body">
          <div id="cookbook-profile-list" class="cookbook-profile-list"></div>
          <div id="cookbook-profile-editor" class="cookbook-profile-editor" hidden>
            <div class="cookbook-profile-editor-heading">
              <h3 id="cookbook-profile-editing"></h3>
              <div class="cookbook-profile-actions">
                <button type="button" class="hwfit-gpu-btn cookbook-profile-danger" id="cookbook-profile-delete" hidden disabled>Delete</button>
                <button type="button" class="hwfit-gpu-btn" id="cookbook-profile-revert" disabled>Revert</button>
                <button type="button" class="hwfit-gpu-btn" id="cookbook-profile-save-as" hidden disabled>Save as…</button>
                <button type="button" class="hwfit-gpu-btn" id="cookbook-profile-save" disabled>Save</button>
                <button type="button" class="hwfit-gpu-btn" id="cookbook-profile-apply"${applyAvailable ? '' : ' hidden'} disabled>Apply profiles</button>
              </div>
            </div>
            <div id="cookbook-profile-banner" class="cookbook-profile-banner"></div>
            <div id="cookbook-profile-form" class="cookbook-profile-form"></div>
          </div>
        </div>
      </div>
    </div>`;
}

export function initProfiles({
  available = false,
  provider = null,
  applyAvailable = false,
} = {}) {
  if (_provider !== (provider || null)) {
    _form = null;
    _service = null;
    _profiles = [];
    _state = createEditorState();
    _forgetOpenProfile();
    _loaded = false;
  }
  _available = available === true;
  _provider = provider || null;
  _applyAvailable = applyAvailable === true;

  _el('cookbook-profile-refresh')?.addEventListener('click', () => loadProfiles({ force: true }));
  _el('cookbook-profile-new')?.addEventListener('click', () => { _startDraft(); });
  _el('cookbook-profile-bind-all')?.addEventListener('click', () => { _bindAllMatched(); });
  _el('cookbook-profile-save')?.addEventListener('click', () => { _save(); });
  _el('cookbook-profile-save-as')?.addEventListener('click', () => { _saveAs(); });
  _el('cookbook-profile-revert')?.addEventListener('click', _revert);
  _el('cookbook-profile-delete')?.addEventListener('click', () => { _delete(); });
  _el('cookbook-profile-apply')?.addEventListener('click', () => { _applyProfiles(); });

  const list = _el('cookbook-profile-list');
  list?.addEventListener('click', event => {
    const entry = event.target?.closest?.('[data-profile-id]');
    if (entry) _openProfile(entry.dataset.profileId);
  });

  const form = _el('cookbook-profile-form');
  form?.addEventListener('input', _onFieldInput);
  form?.addEventListener('change', _onFieldInput);

  const banner = _el('cookbook-profile-banner');
  banner?.addEventListener('click', event => {
    if (event.target?.id === 'cookbook-profile-take-remote') {
      _state = resolveConflictWithRemote(_state, _form);
      _setStatus('Loaded the provider’s current version.');
      _renderAll();
    }
    if (event.target?.id === 'cookbook-profile-take-local') {
      _state = resolveConflictWithLocal(_state);
      _setStatus('Kept your edits. Save again to overwrite the provider’s version.');
      _renderAll();
    }
  });

  const context = _el('cookbook-profile-context');
  if (context && !context._bindWired) {
    context._bindWired = true;
    context.addEventListener('click', event => {
      if (event.target?.closest?.('[data-bind-match]')) {
        if (!_openMatch) return;
        _pendingBind = { ref: _openMatch.artifact_ref, label: _openMatch.filename };
        _setStatus('Artifact will be bound when you save.');
        _renderAll();
        return;
      }
      if (!event.target?.closest?.('[data-bind-artifact]')) return;
      if (!_artifactContext) return;
      const ref = artifactRefFor(_artifactContext.provider, _artifactContext.artifact);
      if (!ref) {
        _setStatus('That artifact does not carry the identity the service needs.', 'error');
        return;
      }
      _pendingBind = { ref, label: _artifactLabel(_artifactContext.artifact) };
      _setStatus('Artifact will be bound when you save.');
      _renderAll();
    });
  }

  // The Inventory island announces a selection; this panel only records it as
  // context. Seeding a draft stays an explicit gesture so browsing the
  // inventory can never discard an in-progress draft.
  if (!document._cookbookProfileSelectionBound) {
    document._cookbookProfileSelectionBound = true;
    document.addEventListener('cookbook:artifact-selected', event => {
      const detail = event?.detail || {};
      if (!detail.artifact) return;
      _artifactContext = { provider: detail.provider || null, artifact: detail.artifact };
      _renderContext();
    });
  }

  // The Inventory island can also ask for a draft outright. Selecting an
  // artifact and then hunting for it again on another tab is the flow this
  // replaces, so this one gesture records the context, moves the operator, and
  // seeds the draft.
  if (!document._cookbookProfileCreateBound) {
    document._cookbookProfileCreateBound = true;
    document.addEventListener('cookbook:create-profile-for', async event => {
      const detail = event?.detail || {};
      if (!detail.artifact) return;
      _artifactContext = { provider: detail.provider || null, artifact: detail.artifact };
      document.querySelector('.cookbook-tab[data-backend="Profiles"]')?.click();
      await loadProfiles();
      await _startDraft();
    });
  }

  _renderAll();
}

/** Whether switching provider nodes would discard unsaved profile edits. */
export function profilesDirty() {
  return isDirty(_state);
}

/** Re-point the editor at another provider node. Profiles, form, discovery and
 * any open draft belong to the node they came from, so all of it is dropped. */
export function switchProfilesNode({
  available = false,
  provider = null,
  applyAvailable = false,
  runtimeProvider = null,
} = {}) {
  _form = null;
  _service = null;
  _profiles = [];
  _state = createEditorState();
  _forgetOpenProfile();
  _artifactContext = null;
  _pendingBind = null;
  _loaded = false;
  _available = available === true;
  _provider = provider || null;
  _applyAvailable = applyAvailable === true;
  const providerNode = _el('cookbook-profile-provider');
  if (providerNode) {
    providerNode.textContent = _provider ? `Provider: ${_provider}` : 'No external ProfileService configured';
  }
  const runtimeNode = _el('cookbook-profile-runtime-provider');
  if (runtimeNode) {
    runtimeNode.hidden = !_applyAvailable;
    runtimeNode.textContent = _applyAvailable ? `Runtime: ${runtimeProvider || 'external controller'}` : '';
  }
  const refresh = _el('cookbook-profile-refresh');
  if (refresh) refresh.disabled = !_available;
  _renderAll();
  const group = document.querySelector('[data-backend-group="Profiles"]');
  if (group && !group.classList.contains('hidden')) return loadProfiles({ force: true });
  if (!_available) _setStatus('This node has no ProfileService.', 'empty');
  return Promise.resolve(null);
}

export function activateProfiles() {
  return loadProfiles();
}

/** Fetch just enough to tell the Inventory island which artifacts have profiles.
 *
 * The coverage chips are the reason to open the Inventory tab at all, so they
 * cannot wait for the operator to visit Profiles first -- an artifact would
 * read as unprofiled purely because nobody had asked yet. Coverage is
 * advisory, so a failure here leaves the chips absent rather than wrong.
 */
export async function refreshProfileCoverage({ fetchImpl = globalThis.fetch } = {}) {
  if (!_available) return;
  try {
    await _loadProfileList({ fetchImpl });
  } catch {
    /* no chips is the honest state when the service cannot be reached */
  }
}
