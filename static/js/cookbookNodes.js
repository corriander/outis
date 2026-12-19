// Provider-node selection for the Cookbook's provider-backed tabs.
//
// A deployment may configure further provider nodes beside its default one.
// The browser learns only opaque keys, labels, declared roles and a live
// status from /api/cookbook/nodes, and selects a node by sending its key back
// in the X-Outis-Node header. URLs, credentials and runtime targets never
// reach the browser. With only the default node, no picker is rendered and no
// header is sent, so single-node deployments behave exactly as before.

export const NODE_HEADER = 'X-Outis-Node';
export const DEFAULT_NODE_KEY = 'default';
const STORAGE_KEY = 'cookbook-provider-node';
const SELECTABLE = new Set(['ok', 'unknown']);
export const NODE_CHANGED_EVENT = 'cookbook:provider-node-changed';

let _document = null;
let _selected = DEFAULT_NODE_KEY;
let _notice = '';

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function _storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export function parseNodeDocument(payload) {
  if (!payload || payload.schema_version !== 1 || !Array.isArray(payload.nodes)) return null;
  const nodes = payload.nodes
    .filter(node => node && typeof node.key === 'string' && node.key)
    .map(node => ({
      key: node.key,
      label: typeof node.label === 'string' && node.label ? node.label : node.key,
      default: node.default === true,
      roles: node.roles && typeof node.roles === 'object' ? { ...node.roles } : {},
      status: typeof node.status === 'string' ? node.status : 'unknown',
    }));
  if (!nodes.some(node => node.key === DEFAULT_NODE_KEY)) return null;
  return { nodes };
}

export function nodeSelectable(node) {
  return !!node && (node.default || SELECTABLE.has(node.status));
}

export function nodeStatusLabel(status) {
  switch (status) {
    case 'unreachable': return 'unreachable';
    case 'unauthorized': return 'token rejected';
    case 'invalid': return 'unsupported';
    default: return '';
  }
}

/** Choose the effective node: the stored one while selectable, else the default. */
export function resolveSelection(document, stored) {
  if (!document) return { key: DEFAULT_NODE_KEY, notice: '' };
  const wanted = document.nodes.find(node => node.key === stored);
  if (!stored || stored === DEFAULT_NODE_KEY || !wanted) {
    return { key: DEFAULT_NODE_KEY, notice: '' };
  }
  if (nodeSelectable(wanted)) return { key: wanted.key, notice: '' };
  const reason = nodeStatusLabel(wanted.status) || 'unavailable';
  return {
    key: DEFAULT_NODE_KEY,
    notice: `${wanted.label} is ${reason}; showing the default node.`,
  };
}

export function hasNodeChoice() {
  return !!_document && _document.nodes.length > 1;
}

export function selectedNodeKey() {
  return _selected;
}

export function selectedNode() {
  return _document?.nodes.find(node => node.key === _selected) || null;
}

/** Headers to attach to provider-backed Cookbook requests. */
export function nodeHeaders() {
  return _selected && _selected !== DEFAULT_NODE_KEY ? { [NODE_HEADER]: _selected } : {};
}

export async function loadNodes(fetchImpl = globalThis.fetch) {
  _document = null;
  _notice = '';
  _selected = DEFAULT_NODE_KEY;
  if (typeof fetchImpl !== 'function') return _document;
  try {
    const response = await fetchImpl('/api/cookbook/nodes', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    _document = parseNodeDocument(await response.json());
  } catch {
    // Node discovery is optional: without it the default node is used.
    _document = null;
  }
  const { key, notice } = resolveSelection(_document, _storage()?.getItem(STORAGE_KEY));
  _selected = key;
  _notice = notice;
  return _document;
}

export function nodePickerHtml() {
  if (!hasNodeChoice()) return '';
  const options = _document.nodes.map(node => {
    const selectable = nodeSelectable(node);
    const suffix = selectable ? '' : ` (${nodeStatusLabel(node.status) || 'unavailable'})`;
    return `<option value="${esc(node.key)}"${node.key === _selected ? ' selected' : ''}${selectable ? '' : ' disabled'}>${esc(node.label)}${esc(suffix)}</option>`;
  }).join('');
  const notice = _notice ? `<span class="cookbook-node-notice">${esc(_notice)}</span>` : '';
  return `<label class="cookbook-node-picker"><span>Node</span><select class="cookbook-node-select" aria-label="Provider node">${options}</select></label>${notice}`;
}

export function selectNode(key, { dispatch = true } = {}) {
  const node = _document?.nodes.find(candidate => candidate.key === key);
  if (!node || !nodeSelectable(node) || key === _selected) return false;
  _selected = key;
  _notice = '';
  const storage = _storage();
  try {
    if (key === DEFAULT_NODE_KEY) storage?.removeItem(STORAGE_KEY);
    else storage?.setItem(STORAGE_KEY, key);
  } catch {}
  if (typeof document !== 'undefined') {
    document.querySelectorAll('.cookbook-node-select').forEach(select => { select.value = key; });
    document.querySelectorAll('.cookbook-node-notice').forEach(notice => notice.remove());
    if (dispatch) document.dispatchEvent(new CustomEvent(NODE_CHANGED_EVENT, { detail: { node } }));
  }
  return true;
}

/** Test seam: install a parsed document without a network call. */
export function _setNodeStateForTest(document, selected = DEFAULT_NODE_KEY, notice = '') {
  _document = document;
  _selected = selected;
  _notice = notice;
}

/**
 * Narrow the capability-derived UI policy to the selected node.
 *
 * The capability document reports a provider-backed group as available when
 * any node implements it; which tabs actually work depends on the node chosen.
 * With no node document (single-node deployments) the policy is unchanged.
 */
export function nodeProviderPolicy(policy, node) {
  if (!node) return policy;
  const roles = node.roles || {};
  if (node.default) {
    return {
      ...policy,
      inventory: policy.inventory && roles.artifact_store === true,
      profileEditor: policy.profileEditor && roles.profile_service === true,
      profileApply: policy.profileApply && roles.runtime_controller === true,
    };
  }
  const inventory = policy.inventory && roles.artifact_store === true;
  const profileEditor = policy.profileEditor && roles.profile_service === true;
  const profileApply = policy.profileApply && roles.runtime_controller === true;
  return {
    ...policy,
    inventory,
    inventoryProvider: inventory ? node.label : null,
    profileEditor,
    profileProvider: profileEditor ? node.label : null,
    profileApply,
    runtimeProvider: profileApply ? node.label : null,
  };
}
