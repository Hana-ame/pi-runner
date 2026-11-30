/**
 * @file src/atlasPolicy.js
 * @description Authoritative policy fetcher & input validator for Public Restricted Mode.
 *
 * Security invariant:
 * In Public Restricted Mode, pi-runner NEVER trusts promptTemplate, model, provider, or toolProfile
 * supplied by the browser. It always fetches the room's authoritative BaseBlueprint from Atlas
 * (`GET /api/rooms/:room/blueprint`), verifies `publicEnabled === true`, and enforces the node's
 * `allowedInputPorts` whitelist.
 */

const FETCH_TIMEOUT_MS = 10_000;

function encodeRoomForUrl(room) {
  return room
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
}

function findPiAgentBlock(contents) {
  if (!Array.isArray(contents)) return null;
  for (const item of contents) {
    if (Array.isArray(item)) {
      const nested = findPiAgentBlock(item);
      if (nested) return nested;
    } else if (item && typeof item === 'object' && item.type === 'pi_agent') {
      return item;
    }
  }
  return null;
}

export function extractNodePiPolicy(blueprint, nodeId) {
  if (!blueprint || typeof blueprint !== 'object' || !blueprint.nodes || typeof blueprint.nodes !== 'object') {
    return { ok: false, status: 404, error: 'Room blueprint not found or empty' };
  }
  if (!Object.hasOwn(blueprint.nodes, nodeId)) {
    return { ok: false, status: 404, error: `Node '${nodeId}' not found in authoritative blueprint` };
  }
  const node = blueprint.nodes[nodeId];
  if (!node || typeof node !== 'object') {
    return { ok: false, status: 404, error: `Node '${nodeId}' not found in authoritative blueprint` };
  }

  const defaultVars = node.defaultVars && typeof node.defaultVars === 'object' ? node.defaultVars : {};
  const block = findPiAgentBlock(defaultVars.contents);

  const publicEnabled = Boolean(
    defaultVars.piPublicEnabled ?? (block ? block.publicEnabled : false)
  );
  if (!publicEnabled) {
    return {
      ok: false,
      status: 403,
      error: `Node '${nodeId}' is not enabled for Public Restricted Mode (set piPublicEnabled=true and publish to authoritative blueprint)`,
    };
  }

  const rawAllowedPorts = defaultVars.piAllowedInputPorts ?? (block ? block.allowedInputPorts : null);
  let allowedInputPorts = [];
  if (Array.isArray(rawAllowedPorts)) {
    allowedInputPorts = rawAllowedPorts.map((p) => String(p).trim()).filter(Boolean);
  } else if (typeof rawAllowedPorts === 'string' && rawAllowedPorts.trim()) {
    allowedInputPorts = rawAllowedPorts
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
  }
  if (allowedInputPorts.length === 0) {
    allowedInputPorts = ['prompt'];
  }

  const promptTemplate = String(
    defaultVars.piPromptTemplate ?? (block ? block.promptTemplate : '') ?? ''
  ).trim();
  const provider = String(defaultVars.piProvider ?? (block ? block.provider : '') ?? '').trim();
  const model = String(defaultVars.piModel ?? (block ? block.model : '') ?? '').trim();
  const toolProfile = String(
    defaultVars.piToolProfile ?? (block ? block.toolProfile : 'readonly') ?? 'readonly'
  ).trim();
  const maxInputCharsRaw = Number(defaultVars.piMaxInputChars ?? (block ? block.maxInputChars : 4000));
  const maxInputChars = Number.isFinite(maxInputCharsRaw) && maxInputCharsRaw > 0
    ? Math.min(32000, Math.floor(maxInputCharsRaw))
    : 4000;

  return {
    ok: true,
    policy: {
      nodeId,
      nodeTitle: String(node.title || nodeId),
      publicEnabled: true,
      allowedInputPorts,
      promptTemplate,
      provider,
      model,
      toolProfile,
      maxInputChars,
    },
  };
}

export function validateAndBuildPublicPrompt(policy, rawInputs) {
  if (!rawInputs || typeof rawInputs !== 'object' || Array.isArray(rawInputs)) {
    return { ok: false, status: 400, error: 'Request body must include an `inputs` object' };
  }

  const allowedSet = new Set(policy.allowedInputPorts);
  const sanitized = Object.create(null);
  let totalChars = 0;

  for (const [key, val] of Object.entries(rawInputs)) {
    if (!allowedSet.has(key)) {
      return {
        ok: false,
        status: 403,
        error: `Input port '${key}' is not permitted in Public Restricted Mode (allowed: ${policy.allowedInputPorts.join(', ')})`,
      };
    }
    const strVal = val === null || val === undefined ? '' : String(val);
    totalChars += strVal.length;
    if (totalChars > policy.maxInputChars) {
      return {
        ok: false,
        status: 413,
        error: `Total input length exceeds limit (${policy.maxInputChars} chars)`,
      };
    }
    sanitized[key] = strVal;
  }

  if (Object.keys(sanitized).length === 0) {
    return {
      ok: false,
      status: 400,
      error: `At least one permitted input port must be provided (${policy.allowedInputPorts.join(', ')})`,
    };
  }

  let finalPrompt;
  if (policy.promptTemplate) {
    finalPrompt = policy.promptTemplate.replace(/\{\{\s*([a-zA-Z0-9._-]+)\s*\}\}/g, (_m, k) =>
      Object.hasOwn(sanitized, k) ? sanitized[k] : ''
    );
  } else if (policy.allowedInputPorts.length === 1 && Object.hasOwn(sanitized, policy.allowedInputPorts[0])) {
    finalPrompt = sanitized[policy.allowedInputPorts[0]];
  } else {
    finalPrompt = policy.allowedInputPorts
      .filter((k) => Object.hasOwn(sanitized, k) && sanitized[k] !== '')
      .map((k) => `[${k}]\n${sanitized[k]}`)
      .join('\n\n');
  }

  if (!finalPrompt.trim()) {
    return { ok: false, status: 400, error: 'Rendered prompt is empty' };
  }

  return { ok: true, prompt: finalPrompt, sanitizedInputs: { ...sanitized } };
}

export async function fetchAuthoritativeNodePolicy({
  atlasBaseUrl,
  atlasAgentApiKey,
  room,
  nodeId,
  fetcher = fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
}) {
  const url = `${atlasBaseUrl}/api/rooms/${encodeRoomForUrl(room)}/blueprint`;
  const headers = { Accept: 'application/json' };
  if (atlasAgentApiKey) {
    headers['X-Agent-Api-Key'] = atlasAgentApiKey;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  let resp;
  try {
    resp = await fetcher(url, { method: 'GET', headers, signal: ac.signal });
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || ac.signal.aborted);
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      error: isAbort
        ? `Atlas blueprint lookup timed out after ${timeoutMs}ms`
        : `Failed to reach Atlas blueprint endpoint: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status === 404 ? 404 : 502,
      error: `Atlas blueprint lookup failed with HTTP ${resp.status}`,
    };
  }
  const data = await resp.json().catch(() => null);
  const blueprint = data && typeof data === 'object' ? (data.blueprint ?? data) : null;
  return extractNodePiPolicy(blueprint, nodeId);
}
