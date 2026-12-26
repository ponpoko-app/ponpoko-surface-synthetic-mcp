// node_modules/@ponpoko-app/surface-sdk/protocol.mjs
var BROKER_CHANNEL = "ponpoko.surface.v1";
var READY_CONTROL = "ponpoko.surface.ready";
var HELLO_CONTROL = "ponpoko.host.hello";
var PALETTE_CONTROL = "ponpoko.host.palette";
var DROP_CONTROL = "ponpoko.host.drop";
var PROTOCOL_VERSION = 1;
var HOST_PLATFORM = "host.platform";
var HOST_WORK = "host.work";
var HOST_SURFACE = "host.surface";
var SURFACE_OPERATIONS = ["tool.file", "tool.paste", "backend.call", "backend.cancel", "log.write"];
var NAMESPACES = [HOST_PLATFORM, HOST_WORK, HOST_SURFACE];
var PLATFORM_OPERATIONS = [
  "research.search",
  "ai.request",
  "protocol.info",
  "providers.list",
  "attachments.pick",
  "attachments.read",
  "attachments.paste-image",
  "files.save",
  "files.write-text",
  "preferences.list",
  "settings.open",
  "link.open",
  "storage.get",
  "storage.set",
  "storage.remove"
];
var WORK_OPERATIONS = [
  "list",
  "get",
  "events.subscribe",
  "events.unsubscribe",
  "instruction.append",
  "pause",
  "resume",
  "stop"
];
var OPERATIONS = {
  [HOST_PLATFORM]: PLATFORM_OPERATIONS,
  [HOST_WORK]: WORK_OPERATIONS,
  [HOST_SURFACE]: SURFACE_OPERATIONS
};
function isNamespace(value) {
  return typeof value === "string" && NAMESPACES.includes(value);
}
function isOperation(namespace, operation) {
  return typeof operation === "string" && OPERATIONS[namespace].includes(operation);
}

// node_modules/@ponpoko-app/surface-sdk/host-ai.mjs
var SCHEMA = { "$schema": "https://json-schema.org/draft/2020-12/schema", "$id": "ponpoko.host.ai.v1", "contract_version": 1, "title": "Ponpoko Host AI API", "description": "Provider-neutral inference through registered surface identity. Validation and setup inspection never call a model.", "$defs": { "ModelIo": { "type": "object", "properties": { "inputs": { "type": "array", "minItems": 1, "maxItems": 16, "uniqueItems": true, "items": { "type": "string", "minLength": 1, "maxLength": 32, "pattern": "^[a-z0-9_-]+$" } }, "outputs": { "type": "array", "minItems": 1, "maxItems": 16, "uniqueItems": true, "items": { "type": "string", "minLength": 1, "maxLength": 32, "pattern": "^[a-z0-9_-]+$" } } }, "required": ["inputs", "outputs"], "additionalProperties": false }, "InputPart": { "type": "object", "properties": { "type": { "type": "string", "minLength": 1, "maxLength": 32, "pattern": "^[a-z0-9_-]+$" }, "text": { "type": ["string", "null"] }, "role": { "enum": ["user", "assistant", "system", null] }, "url": { "type": ["string", "null"] }, "data_base64": { "type": ["string", "null"] }, "mime_type": { "type": ["string", "null"] }, "name": { "type": ["string", "null"] }, "value": {} }, "required": ["type"], "additionalProperties": false, "anyOf": [{ "required": ["text"], "properties": { "text": { "type": "string" } } }, { "required": ["url"], "properties": { "url": { "type": "string" } } }, { "required": ["data_base64"], "properties": { "data_base64": { "type": "string" } } }, { "required": ["value"], "properties": { "value": { "not": { "type": "null" } } } }], "allOf": [{ "if": { "properties": { "type": { "const": "text" } } }, "then": { "required": ["text"], "properties": { "text": { "type": "string" } } } }] }, "InferenceOptions": { "type": "object", "properties": { "temperature": { "type": "number" }, "max_tokens": { "type": "number" }, "count": { "type": "number" }, "dimensions": { "type": "number" }, "top_n": { "type": "number" }, "seed": { "type": "number" }, "speed": { "type": "number" }, "duration": { "type": "number" }, "voice": { "type": "string" }, "format": { "type": "string" }, "size": { "type": "string" }, "query": { "type": "string" }, "language": { "type": "string" }, "aspect_ratio": { "type": "string" }, "tools": { "type": "array", "items": { "type": "object" } } }, "required": [], "additionalProperties": false }, "InferenceRequest": { "type": "object", "properties": { "request_id": { "type": "string", "minLength": 1, "maxBytes": 128 }, "io": { "$ref": "#/$defs/ModelIo" }, "input": { "type": "array", "minItems": 1, "maxItems": 256, "items": { "$ref": "#/$defs/InputPart" } }, "options": { "$ref": "#/$defs/InferenceOptions" }, "stream": { "type": "boolean" }, "budget": { "type": "object", "properties": { "seconds": { "type": "integer", "minimum": 1, "maximum": 600 }, "output_bytes": { "type": "integer", "minimum": 1, "maximum": 33554432 } }, "required": ["seconds", "output_bytes"], "additionalProperties": false } }, "required": ["request_id", "io", "input", "budget"], "additionalProperties": false }, "AiEnvelope": { "type": "object", "properties": { "operation": { "enum": ["contract", "validate", "invoke", "invoke_lookup", "invoke_status", "invoke_events", "invoke_stop", "invoke_job_status", "invoke_job_cancel", "slots", "usage"] }, "contract_version": { "const": 1 }, "input": { "$ref": "#/$defs/InferenceRequest" }, "request_id": { "type": "string", "minLength": 1, "maxBytes": 128 }, "after": { "type": "integer", "minimum": 0, "maximum": 9007199254740991 }, "check_setup": { "type": "boolean" } }, "required": ["operation", "contract_version"], "additionalProperties": false, "allOf": [{ "if": { "properties": { "operation": { "enum": ["invoke", "validate"] } } }, "then": { "required": ["input"] } }, { "if": { "properties": { "operation": { "enum": ["invoke_lookup", "invoke_status", "invoke_events", "invoke_stop", "invoke_job_status", "invoke_job_cancel"] } } }, "then": { "required": ["request_id"] } }] }, "OutputPart": { "type": "object", "properties": { "type": { "type": "string" }, "text": { "type": ["string", "null"] }, "url": { "type": ["string", "null"] }, "data_base64": { "type": ["string", "null"] }, "mime_type": { "type": ["string", "null"] }, "value": {}, "index": { "type": ["integer", "null"] } }, "required": ["type"], "additionalProperties": true }, "InferenceResult": { "type": "object", "properties": { "output": { "type": "array", "items": { "$ref": "#/$defs/OutputPart" } }, "usage": {}, "job": { "type": "object", "properties": { "id": { "type": "string" }, "status": { "type": "string" }, "progress": {}, "error": {} }, "required": ["id", "status"], "additionalProperties": false } }, "required": ["output"], "additionalProperties": false } }, "$ref": "#/$defs/AiEnvelope", "examples": [{ "operation": "invoke", "contract_version": 1, "input": { "request_id": "example-lantern", "io": { "inputs": ["text"], "outputs": ["image"] }, "input": [{ "type": "text", "text": "A paper lantern" }], "budget": { "seconds": 120, "output_bytes": 1048576 } } }] };
var CONTRACT = { "version": 1, "schema_sha256": "d7f73a2bf923779ce0612ba2ed918503843a31fc96a8bdd2b2725f9bcda758cd" };
function validateSchema(root, schema, value, path = "$") {
  const fail = (message) => {
    throw Object.assign(new Error(`${path}: ${message}`), { code: "invalid_input", path });
  };
  if (schema.$ref)
    return validateSchema(root, root.$defs[schema.$ref.split("/").at(-1)], value, path);
  const matches = (candidate) => {
    try {
      validateSchema(root, candidate, value, path);
      return true;
    } catch {
      return false;
    }
  };
  if (schema.anyOf && !schema.anyOf.some(matches))
    fail("does not match an allowed shape");
  if (schema.not && matches(schema.not))
    fail("has a disallowed value");
  for (const child of schema.allOf || [])
    validateSchema(root, child, value, path);
  if (schema.if && matches(schema.if) && schema.then)
    validateSchema(root, schema.then, value, path);
  if ("const" in schema && value !== schema.const)
    fail(`must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value))
    fail(`must be one of ${JSON.stringify(schema.enum)}`);
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length && !types.includes(kind) && !(kind === "number" && types.includes("integer") && Number.isSafeInteger(value)))
    fail(`must be ${types.join(" or ")}`);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      fail("must be finite");
    if (schema.minimum !== undefined && value < schema.minimum)
      fail(`must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      fail(`must be at most ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && Array.from(value).length < schema.minLength)
      fail("is too short");
    if (schema.maxLength !== undefined && Array.from(value).length > schema.maxLength)
      fail("is too long");
    if (schema.maxBytes !== undefined && new TextEncoder().encode(value).length > schema.maxBytes)
      fail("exceeds its byte bound");
    if (schema.pattern && !new RegExp(schema.pattern).test(value))
      fail("has an invalid format");
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      fail("has too few items");
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      fail("has too many items");
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length)
      fail("must have unique items");
    if (schema.items)
      value.forEach((item, index) => validateSchema(root, schema.items, item, `${path}[${index}]`));
  } else if (value && typeof value === "object") {
    for (const key of schema.required || [])
      if (!Object.hasOwn(value, key))
        fail(`missing ${key}`);
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(schema.properties || {}, key))
        validateSchema(root, schema.properties[key], value[key], `${path}.${key}`);
      else if (schema.additionalProperties === false)
        fail(`unexpected field ${key}`);
    }
  }
  return value;
}
var TOKENS_PER_MEDIA = 1500;
var DEFAULT_RESERVED_OUTPUT = 8192;
var HARD_INPUT_BYTES = 12 * 1024 * 1024;
var UTF8 = new TextEncoder;
function positiveInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}
function clampRatio(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1 ? value : fallback;
}
function supportsIo(offered, required) {
  if (!offered || !required || !Array.isArray(offered.inputs) || !Array.isArray(offered.outputs))
    return false;
  return required.inputs.every((item) => offered.inputs.includes(item)) && required.outputs.every((item) => offered.outputs.includes(item));
}
function phaseRank(slotPhase, requested) {
  const normalized = slotPhase ?? null;
  if (requested) {
    if (normalized === requested)
      return 0;
    if (normalized === null)
      return 1;
    return 2;
  }
  return normalized === null ? 0 : 1;
}
function ioSize(io) {
  return (io?.inputs?.length ?? 0) + (io?.outputs?.length ?? 0);
}
function computeBudget(source, maxContext, maxBytes, maxOutput, options = {}) {
  const triggerRatio = clampRatio(options.trigger_ratio, 0.75);
  const targetRatio = Math.min(clampRatio(options.target_ratio, 0.5), triggerRatio);
  const resolvedOutput = positiveInt(options.max_output_tokens) ?? maxOutput;
  let safeInput = null;
  let triggerTokens = null;
  let targetTokens = null;
  if (maxContext !== null) {
    const reserved = Math.min(resolvedOutput ?? DEFAULT_RESERVED_OUTPUT, Math.floor(maxContext / 4));
    safeInput = Math.max(1024, maxContext - reserved);
    triggerTokens = Math.max(1024, Math.floor(safeInput * triggerRatio));
    targetTokens = Math.max(512, Math.floor(safeInput * targetRatio));
  }
  const triggerBytes = maxBytes !== null ? Math.max(4096, Math.floor(maxBytes * triggerRatio)) : null;
  const targetBytes = maxBytes !== null ? Math.max(2048, Math.floor(maxBytes * targetRatio)) : null;
  return {
    source,
    max_context_tokens: maxContext,
    max_input_bytes: maxBytes,
    max_output_tokens: resolvedOutput,
    safe_input_tokens: safeInput,
    trigger_tokens: triggerTokens,
    target_tokens: targetTokens,
    trigger_bytes: triggerBytes,
    target_bytes: targetBytes
  };
}
function resolveContextBudget(slots, io, options = {}) {
  const localMatches = (slots?.local ?? []).filter((slot) => supportsIo(slot?.io, io)).sort((a, b) => ioSize(a.io) - ioSize(b.io) || String(a.provider_id).localeCompare(String(b.provider_id)));
  if (localMatches.length > 0) {
    const chosen = localMatches[0];
    return computeBudget("local", positiveInt(chosen.context_length), null, null, options);
  }
  const phase = options.phase ?? null;
  const cloudMatches = (slots?.cloud ?? []).filter((slot) => slot?.enabled && slot?.status === "active" && supportsIo(slot?.io, io) && (!phase || !slot.phase || slot.phase === phase)).sort((a, b) => phaseRank(a.phase, phase) - phaseRank(b.phase, phase) || ioSize(a.io) - ioSize(b.io) || (a.position ?? 0) - (b.position ?? 0) || String(a.slot_id).localeCompare(String(b.slot_id)));
  if (cloudMatches.length > 0) {
    const chosen = cloudMatches[0];
    return computeBudget("cloud", positiveInt(chosen.context_length), positiveInt(chosen.max_input_bytes), positiveInt(chosen.max_output_tokens), options);
  }
  return computeBudget("none", null, null, null, options);
}
function estimateTextTokens(text) {
  if (!text)
    return 0;
  const bytes = UTF8.encode(text);
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0;i < bytes.length; i += 1) {
    if (bytes[i] < 128)
      ascii += 1;
    else
      nonAscii += 1;
  }
  return Math.ceil(ascii / 4) + Math.ceil(nonAscii / 2);
}
function utf8ByteLength(text) {
  return text ? UTF8.encode(text).length : 0;
}
function sliceHeadBytes(text, maxBytes) {
  if (!text || utf8ByteLength(text) <= maxBytes)
    return text ?? "";
  let used = 0;
  let out = "";
  for (const ch of text) {
    const size = utf8ByteLength(ch);
    if (used + size > maxBytes)
      break;
    used += size;
    out += ch;
  }
  return out;
}
function sliceTailBytes(text, maxBytes) {
  if (!text || utf8ByteLength(text) <= maxBytes)
    return text ?? "";
  const chars = Array.from(text);
  let used = 0;
  let start = chars.length;
  for (let i = chars.length - 1;i >= 0; i -= 1) {
    const size = utf8ByteLength(chars[i]);
    if (used + size > maxBytes)
      break;
    used += size;
    start = i;
  }
  return chars.slice(start).join("");
}
function trimPartText(text, cap) {
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= cap)
    return text;
  const head = sliceHeadBytes(text, Math.floor(cap * 2 / 3));
  const tail = sliceTailBytes(text, Math.floor(cap / 4));
  return `${head}

[Compacted from ${totalBytes} bytes to fit the model context budget.]

${tail}`;
}
function estimateInputTokens(input, options = {}) {
  const overheadBytes = positiveInt(options.overhead_bytes) ?? 0;
  const overheadTokens = positiveInt(options.overhead_tokens) ?? Math.ceil(overheadBytes / 3);
  let tokens = overheadTokens;
  let bytes = overheadBytes;
  let images = 0;
  for (const part of Array.isArray(input) ? input : []) {
    if (!part || typeof part !== "object")
      continue;
    tokens += 8;
    bytes += 48;
    if (typeof part.text === "string") {
      tokens += estimateTextTokens(part.text);
      bytes += utf8ByteLength(part.text);
    }
    if (part.type !== "text" && (typeof part.data_base64 === "string" || typeof part.url === "string")) {
      tokens += TOKENS_PER_MEDIA;
      images += 1;
      if (typeof part.data_base64 === "string")
        bytes += part.data_base64.length;
      if (typeof part.url === "string")
        bytes += utf8ByteLength(part.url);
    }
    if (part.value !== undefined && part.value !== null) {
      const encoded = JSON.stringify(part.value);
      tokens += estimateTextTokens(encoded);
      bytes += utf8ByteLength(encoded);
    }
  }
  const lastTokens = positiveInt(options.last_input_tokens);
  const lastBytes = positiveInt(options.last_sent_bytes);
  if (lastTokens !== null && lastBytes !== null) {
    if (bytes >= lastBytes) {
      tokens = Math.max(tokens, lastTokens + Math.ceil((bytes - lastBytes) / 3));
    } else {
      tokens = Math.max(tokens, Math.floor(lastTokens * bytes / lastBytes));
    }
  }
  return { tokens, bytes, images };
}
function summarizeOmitted(omitted, maxBytes, header) {
  let out = `${header || "[Compacted earlier conversation context]"} (${omitted.length} earlier entries summarized)
`;
  const firstUser = omitted.find((part) => part.type === "text" && (part.role ?? "user") === "user" && typeof part.text === "string" && part.text.trim());
  if (firstUser) {
    out += `
Initial request:
${sliceHeadBytes(firstUser.text.trim(), 1200)}
`;
  }
  const notes = [];
  for (const part of omitted) {
    const role = part.role ?? "user";
    if (part.type === "text" && typeof part.text === "string") {
      const compact = part.text.replace(/\s+/g, " ").trim();
      if (compact)
        notes.push(`- ${role}: ${sliceHeadBytes(compact, 240)}`);
    } else {
      notes.push(`- ${role}: [omitted ${part.type} attachment: ${part.name || part.type}]`);
    }
  }
  if (notes.length > 0) {
    out += `
Key earlier turns:
`;
    for (const line of notes.slice(-12))
      out += `${line}
`;
  }
  if (utf8ByteLength(out) > maxBytes) {
    return `${sliceHeadBytes(out, Math.max(256, maxBytes - 80))}
[Summary trimmed to fit model context budget.]`;
  }
  return out;
}
function compactAtLevel(input, level, budget, options) {
  const preserveSystem = options.preserve_system !== false;
  const systemParts = [];
  const bodyParts = [];
  for (const part of input) {
    if (preserveSystem && part?.role === "system")
      systemParts.push(part);
    else
      bodyParts.push(part);
  }
  const defaultKeep = [6, 4, 2, 1, 1][Math.min(level, 4)];
  const keepRecent = positiveInt(options.keep_recent) !== null ? Math.min(options.keep_recent, defaultKeep) : defaultKeep;
  const baseSummaryCap = [16000, 1e4, 6000, 3500, 2000][Math.min(level, 4)];
  const summaryCap = budget.target_tokens ? Math.min(baseSummaryCap, Math.max(1500, Math.floor(budget.target_tokens * 2 / 3))) : baseSummaryCap;
  const partCap = [32000, 16000, 8000, 4000, 2000][Math.min(level, 4)];
  const systemCap = [Infinity, Infinity, 24000, 12000, 6000][Math.min(level, 4)];
  const next = [];
  for (const sys of systemParts) {
    if (typeof sys.text === "string" && utf8ByteLength(sys.text) > systemCap) {
      next.push({ ...sys, text: trimPartText(sys.text, systemCap) });
    } else {
      next.push({ ...sys });
    }
  }
  let omittedParts = 0;
  let kept = bodyParts;
  if (bodyParts.length > keepRecent) {
    const split = bodyParts.length - keepRecent;
    omittedParts = split;
    next.push({ type: "text", role: "user", text: summarizeOmitted(bodyParts.slice(0, split), summaryCap, options.summary_header) });
    kept = bodyParts.slice(split);
  }
  const dropMedia = level >= 2;
  let droppedMedia = 0;
  for (const part of kept) {
    if (part.type !== "text" && dropMedia) {
      droppedMedia += 1;
      continue;
    }
    if (level >= 1 && typeof part.text === "string" && utf8ByteLength(part.text) > partCap) {
      next.push({ ...part, text: trimPartText(part.text, partCap) });
    } else {
      next.push({ ...part });
    }
  }
  if (droppedMedia > 0) {
    next.push({ type: "text", role: "user", text: `[Compaction note: ${droppedMedia} media attachment(s) omitted to fit the model context budget.]` });
  }
  return { input: next, omittedParts: omittedParts + droppedMedia };
}
function compactInputParts(input, budget = {}, options = {}) {
  const parts = Array.isArray(input) ? input : [];
  const normalized = budget && typeof budget === "object" && (budget.trigger_tokens !== undefined || budget.target_tokens !== undefined) ? budget : computeBudget("custom", positiveInt(budget?.max_context_tokens), positiveInt(budget?.max_input_bytes), positiveInt(budget?.max_output_tokens), options);
  const initial = estimateInputTokens(parts, options);
  const overTrigger = initial.bytes > HARD_INPUT_BYTES || normalized.trigger_tokens !== null && initial.tokens >= normalized.trigger_tokens || normalized.trigger_bytes !== null && initial.bytes >= normalized.trigger_bytes;
  const explicitLevel = typeof options.level === "number" && Number.isInteger(options.level) ? Math.max(0, Math.min(4, options.level)) : null;
  if (!options.force && explicitLevel === null && !overTrigger) {
    return { input: parts.map((part) => ({ ...part })), compacted: false, omitted_parts: 0, estimated_tokens: initial.tokens, estimated_bytes: initial.bytes, level: 0 };
  }
  const levels = explicitLevel !== null ? [explicitLevel] : [0, 1, 2, 3, 4];
  let best = { input: parts.map((part) => ({ ...part })), omittedParts: 0 };
  let bestEst = initial;
  let usedLevel = levels[0];
  for (const level of levels) {
    const candidate = compactAtLevel(parts, level, normalized, options);
    const est = estimateInputTokens(candidate.input, options);
    best = candidate;
    bestEst = est;
    usedLevel = level;
    const underTarget = est.bytes <= HARD_INPUT_BYTES && (normalized.target_tokens === null || est.tokens <= normalized.target_tokens) && (normalized.target_bytes === null || est.bytes <= normalized.target_bytes);
    if (underTarget)
      break;
  }
  const compacted = best.omittedParts > 0 || bestEst.bytes < initial.bytes || bestEst.tokens < initial.tokens;
  return {
    input: best.input,
    compacted,
    omitted_parts: best.omittedParts,
    estimated_tokens: bestEst.tokens,
    estimated_bytes: bestEst.bytes,
    level: usedLevel
  };
}
function uncertainAiOperation(operation) {
  return ["invoke", "invoke_stop", "invoke_job_cancel"].includes(operation);
}

class AiRequestError extends Error {
  constructor({ code, message, io }, request_id) {
    super(message);
    this.name = "AiRequestError";
    Object.assign(this, { code, io, request_id });
  }
}
function createHostAi(transport) {
  async function request(operation, payload = {}, options) {
    const envelope = { ...payload, operation, contract_version: CONTRACT.version };
    const requestId = envelope.input?.request_id ?? envelope.request_id;
    try {
      validateSchema(SCHEMA, SCHEMA, envelope);
    } catch (error) {
      throw new AiRequestError(error, requestId);
    }
    if (envelope.input?.input.some((part) => part.type === "text" && typeof part.text !== "string"))
      throw new AiRequestError({ message: "Text input requires text.", code: "invalid_input" }, requestId);
    let answer;
    try {
      answer = await transport(envelope, options);
    } catch (error) {
      if (error && typeof error === "object") {
        error.request_id ??= envelope.input?.request_id ?? envelope.request_id;
      }
      throw error;
    }
    if (answer?.ok === false)
      throw new AiRequestError({ code: "ai_unavailable", ...answer.error, message: answer.error?.message || "Host AI request failed." }, requestId);
    return answer?.ok === true ? answer.result : answer;
  }
  return Object.freeze({
    contractVersion: CONTRACT.version,
    contract: (options) => request("contract", {}, options),
    invoke: (input, options) => request("invoke", { input }, options),
    validate: (input, checkSetup = false, options) => request("validate", { input, check_setup: checkSetup }, options),
    lookup: (request_id, options) => request("invoke_lookup", { request_id }, options),
    status: (request_id, options) => request("invoke_status", { request_id }, options),
    events: (request_id, after = 0, options) => request("invoke_events", { request_id, after }, options),
    stop: (request_id, options) => request("invoke_stop", { request_id }, options),
    jobStatus: (request_id, options) => request("invoke_job_status", { request_id }, options),
    jobCancel: (request_id, options) => request("invoke_job_cancel", { request_id }, options),
    slots: (options) => request("slots", {}, options),
    usage: (options) => request("usage", {}, options),
    contextBudget: async (io, options = {}) => {
      const slots = await request("slots", {}, options);
      return resolveContextBudget(slots, io, options);
    },
    compactInput: async (input, io, options = {}) => {
      const slots = await request("slots", {}, options);
      const budget = resolveContextBudget(slots, io, options);
      return compactInputParts(input, budget, options);
    }
  });
}

// node_modules/@ponpoko-app/surface-sdk/wait.mjs
async function abortable(promise, signal, error) {
  if (!signal)
    return promise;
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(error());
    if (signal.aborted)
      cancel();
    else
      signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
function delay(duration, signal) {
  if (signal.aborted)
    return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, duration);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

// node_modules/@ponpoko-app/surface-sdk/task.mjs
var TASK_STATES = Object.freeze(["idle", "running", "stalled", "error", "cancelled"]);
var CANCELLED_CODES = new Set(["aborted", "cancelled", "canceled"]);
var STALLED_CODES = new Set(["stalled", "idle_timeout", "idle_timeout_exceeded"]);
var TIMEOUT_CODES = new Set(["timeout", "timed_out", "deadline_exceeded"]);
var UNKNOWN_CODES = new Set(["unknown_outcome"]);
var UNAVAILABLE_CODES = new Set([
  "host_unavailable",
  "backend_dead",
  "backend_stopped",
  "backend_restarted",
  "backend_unavailable"
]);
var TERMINAL_OK = new Set(["succeeded", "completed", "complete", "done", "ok"]);
var TERMINAL_FAILED = new Set(["failed", "error", "errored"]);
var TERMINAL_CANCELLED = new Set(["cancelled", "canceled"]);
// node_modules/@ponpoko-app/surface-sdk/theme.mjs
var colors = {
  "canvas": "canvas",
  "sunken": "sunken",
  "surface": "surface",
  "panel": "panel",
  "raised": "raised",
  "floating": "floating",
  "backdrop": "backdrop",
  "text": "text",
  "muted": "muted",
  "subtle": "subtle",
  "disabled": "disabled",
  "link": "link",
  "link-hover": "link-hover",
  "accent": "accent",
  "accent-secondary": "accent-secondary",
  "accent-hover": "accent-hover",
  "accent-active": "accent-active",
  "accent-soft": "accent-soft",
  "accent-border": "accent-border",
  "on-accent": "on-accent",
  "accent-secondary-soft": "accent-secondary-soft",
  "accent-secondary-border": "accent-secondary-border",
  "on-accent-secondary": "on-accent-secondary",
  "control-bg": "control-bg",
  "control-hover": "control-hover",
  "control-active": "control-active",
  "control-border": "control-border",
  "hover": "hover",
  "active": "active",
  "selection": "selection",
  "success": "success",
  "warning": "warning",
  "danger": "danger",
  "info": "info",
  "success-soft": "success-soft",
  "success-border": "success-border",
  "on-success": "on-success",
  "warning-soft": "warning-soft",
  "warning-border": "warning-border",
  "on-warning": "on-warning",
  "danger-soft": "danger-soft",
  "danger-border": "danger-border",
  "on-danger": "on-danger",
  "info-soft": "info-soft",
  "info-border": "info-border",
  "on-info": "on-info",
  "neutral": "neutral",
  "neutral-soft": "neutral-soft",
  "neutral-border": "neutral-border",
  "on-neutral": "on-neutral",
  "cat-1": "cat-1",
  "cat-2": "cat-2",
  "cat-3": "cat-3",
  "cat-4": "cat-4",
  "cat-5": "cat-5",
  "cat-6": "cat-6",
  "cat-7": "cat-7",
  "cat-8": "cat-8",
  "cat-1-soft": "cat-1-soft",
  "cat-2-soft": "cat-2-soft",
  "cat-3-soft": "cat-3-soft",
  "cat-4-soft": "cat-4-soft",
  "cat-5-soft": "cat-5-soft",
  "cat-6-soft": "cat-6-soft",
  "cat-7-soft": "cat-7-soft",
  "cat-8-soft": "cat-8-soft",
  "cat-1-border": "cat-1-border",
  "cat-2-border": "cat-2-border",
  "cat-3-border": "cat-3-border",
  "cat-4-border": "cat-4-border",
  "cat-5-border": "cat-5-border",
  "cat-6-border": "cat-6-border",
  "cat-7-border": "cat-7-border",
  "cat-8-border": "cat-8-border",
  "chart-grid": "chart-grid",
  "chart-axis": "chart-axis",
  "chart-tooltip-bg": "chart-tooltip-bg",
  "diff-add": "diff-add",
  "diff-add-soft": "diff-add-soft",
  "diff-del": "diff-del",
  "diff-del-soft": "diff-del-soft",
  "diff-change": "diff-change",
  "diff-change-soft": "diff-change-soft",
  "syntax-keyword": "syntax-keyword",
  "syntax-string": "syntax-string",
  "syntax-number": "syntax-number",
  "syntax-function": "syntax-function",
  "syntax-type": "syntax-type",
  "syntax-comment": "syntax-comment",
  "syntax-operator": "syntax-operator",
  "syntax-punctuation": "syntax-punctuation",
  "border": "border",
  "ring": "ring",
  "overlay": "overlay",
  "border-subtle": "border-subtle",
  "border-strong": "border-strong",
  "row-alt": "row-alt",
  "mark-bg": "mark-bg",
  "mark-fg": "mark-fg",
  "kbd-bg": "kbd-bg",
  "kbd-border": "kbd-border",
  "scrollbar-thumb": "scrollbar-thumb",
  "scrollbar-thumb-hover": "scrollbar-thumb-hover"
};
var type = { body: "size-body", ui: "size-ui", code: "size-code", font: "font", mono: "font-mono" };
function bindSurfaceTheme(client, root = document.documentElement) {
  const applied = new Set;
  function clear() {
    for (const property of applied)
      root.style.removeProperty(property);
    applied.clear();
    delete root.dataset.ppHostTheme;
  }
  function set(role, value) {
    if (typeof value !== "string" || !value.trim())
      return;
    const property = `--pp-host-${role}`;
    root.style.setProperty(property, value);
    applied.add(property);
  }
  const off = client.onPalette((_tokens, appearance) => {
    clear();
    root.dataset.ppHostTheme = appearance?.theme === "light" || appearance?.theme === "dark" ? appearance.theme : "dark";
    for (const [role, source] of Object.entries(colors)) {
      set(role, appearance?.colors?.[`--color-${source}`]);
    }
    for (const [source, role] of Object.entries(type))
      set(role, appearance?.typography?.[source]);
  });
  return () => {
    off();
    clear();
  };
}

// node_modules/@ponpoko-app/surface-sdk/mount.mjs
var FALLBACK_CODES = new Set(["stale_view", "host_unavailable"]);
// node_modules/@ponpoko-app/surface-sdk/ai-helpers.mjs
var IDLE = new AbortController().signal;
// node_modules/@ponpoko-app/surface-sdk/surface.mjs
var BACKEND_EVENT_TYPES = Object.freeze(["backend.notification", "backend.restarted", "backend.stopped", "backend.dead"]);
var BACKEND_EVENTS = new Set(BACKEND_EVENT_TYPES);
var BACKEND_CANCEL = "host.surface.backend.cancel";
function newRequestId() {
  return globalThis.crypto?.randomUUID?.() ?? `sdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

class HostError extends Error {
  constructor(code, message, { retryable = false, request_id, cursor, snapshot, cloud_request_id, retry } = {}) {
    super(message);
    this.name = "HostError";
    Object.assign(this, { code, retryable, request_id, cursor, snapshot, cloud_request_id, retry });
  }
}
function checkHost(hello, { ai = false } = {}) {
  if (hello?.protocol !== PROTOCOL_VERSION)
    throw new HostError("protocol_mismatch", "The running Host uses a different surface protocol.");
  if (ai && (hello.contracts?.ai?.version !== CONTRACT.version || hello.contracts?.ai?.schema_sha256 !== CONTRACT.schema_sha256)) {
    throw new HostError("ai_contract_mismatch", "Use the SDK matching the running Host AI contract.");
  }
  return { protocol: PROTOCOL_VERSION, ai: ai ? CONTRACT : null, paid_requests: 0, inference: "unmeasured" };
}
function parentTransport(frame = globalThis.window) {
  if (!frame || frame.parent === frame)
    throw new HostError("host_unavailable", "Open the installed surface inside Ponpoko.");
  return {
    post: (value) => frame.parent.postMessage(value, "*"),
    subscribe(handler) {
      const listener = (event) => {
        if (event.source === frame.parent)
          handler(event.data);
      };
      frame.addEventListener("message", listener);
      return () => frame.removeEventListener("message", listener);
    }
  };
}
var PICK_MODES = Object.freeze({
  folder: Object.freeze({ mode: "open", directory: true }),
  file: Object.freeze({ mode: "open", directory: false }),
  save: Object.freeze({ mode: "save", directory: false })
});
function pickPayload(options, fallback) {
  const source = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const requested = typeof source.mode === "string" ? source.mode : fallback;
  let normalized;
  if (requested === "open") {
    normalized = {
      mode: "open",
      directory: typeof source.directory === "boolean" ? source.directory : fallback === "folder"
    };
  } else if (PICK_MODES[requested]) {
    normalized = PICK_MODES[requested];
  } else {
    normalized = PICK_MODES[fallback];
  }
  const { mode: _mode, directory: _directory, ...rest } = source;
  if ((typeof rest.defaultPath !== "string" || !rest.defaultPath.trim()) && typeof rest.name === "string" && rest.name.trim()) {
    rest.defaultPath = rest.name.trim();
  }
  return { ...rest, ...normalized };
}
var READS = new Set([
  "host.platform.protocol.info",
  "host.platform.preferences.list",
  "host.platform.providers.list",
  "host.work.list",
  "host.work.get",
  "host.work.events.subscribe",
  "host.work.events.unsubscribe",
  "host.platform.storage.get"
]);
function createSurfaceClient({ view = new URLSearchParams(globalThis.location ? globalThis.location.search : "").get("view"), transport, timeoutMs = 65000 } = {}) {
  if (typeof view !== "string" || !view.trim())
    throw new HostError("stale_view", "The surface URL has no Host view token.");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    throw new HostError("invalid_input", "timeoutMs must fit a positive timer duration.");
  transport ??= parentTransport();
  const pending = new Map;
  const palettes = new Set;
  const drops = new Set;
  const events = new Set;
  const backendEvents = new Set;
  const lifetime = new AbortController;
  let hello = null;
  let palette = null;
  let appearance;
  let unsubscribe;
  let waiting = null;
  function finishReady(error) {
    if (!waiting)
      return;
    clearTimeout(waiting.timer);
    clearInterval(waiting.repeat);
    if (error)
      waiting.reject(error);
    else
      waiting.resolve(hello);
    waiting = null;
  }
  function ready() {
    if (lifetime.signal.aborted)
      return Promise.reject(new HostError("host_unavailable", "This surface client was disposed."));
    if (hello)
      return Promise.resolve(hello);
    if (waiting)
      return waiting.promise;
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    function announce() {
      try {
        transport.post({ channel: BROKER_CHANNEL, view, control: READY_CONTROL });
      } catch (error) {
        finishReady(new HostError("host_unavailable", String(error)));
      }
    }
    const timer = setTimeout(() => finishReady(new HostError("host_unavailable", "The Host did not complete the handshake.", { retryable: true })), Math.min(timeoutMs, 6000));
    waiting = { promise, resolve, reject, timer, repeat: setInterval(announce, 250) };
    try {
      unsubscribe ??= transport.subscribe(receive);
      announce();
    } catch (error) {
      finishReady(new HostError("host_unavailable", String(error)));
    }
    return promise;
  }
  function receive(message) {
    if (lifetime.signal.aborted || !message || message.channel !== BROKER_CHANNEL || message.view !== view)
      return;
    if (message.control === HELLO_CONTROL) {
      try {
        checkHost(message);
        hello = message;
        finishReady();
      } catch (error) {
        finishReady(error);
      }
    } else if (message.control === PALETTE_CONTROL && message.tokens && typeof message.tokens === "object") {
      palette = Object.fromEntries(Object.entries(message.tokens).filter(([, value]) => typeof value === "string"));
      appearance = message.appearance;
      for (const handler of palettes)
        handler(palette, appearance);
    } else if (message.control === DROP_CONTROL && Array.isArray(message.paths)) {
      const paths = message.paths.filter((path) => typeof path === "string" && path);
      for (const handler of drops)
        handler(paths);
    } else if (typeof message.request_id === "string" && typeof message.ok === "boolean") {
      const held = pending.get(message.request_id);
      if (!held)
        return;
      held.release();
      if (message.ok)
        held.resolve(message.result);
      else if (held.needsConfirmation && message.error?.code === "host_unavailable")
        held.abandon("host_unavailable", message.error.message || "The Host did not confirm the response.");
      else
        held.reject(new HostError(message.error?.code ?? "host_unavailable", message.error?.message ?? "Host request failed.", { ...message.error, request_id: held.identity }));
    } else if (typeof message.event_id === "string" && Number.isSafeInteger(message.seq) && message.type === "providers-changed") {
      for (const handler of events)
        handler(message);
    } else if (typeof message.event_id === "string" && Number.isSafeInteger(message.seq) && BACKEND_EVENTS.has(message.type)) {
      const event = backendEvent(message);
      if (event)
        for (const handler of backendEvents)
          handler(event);
    }
  }
  function backendEvent(message) {
    const base = { event_id: message.event_id, seq: message.seq, timestamp: message.timestamp };
    if (message.type === "backend.notification") {
      const method = typeof message.method === "string" ? message.method : message.payload?.method;
      if (typeof method !== "string" || !method)
        return null;
      const params = message.method !== undefined ? message.params : message.payload?.params;
      return { kind: "notification", method, params, ...base };
    }
    const event = message.event ?? message.payload?.event ?? message.type.slice("backend.".length);
    if (event !== "restarted" && event !== "stopped" && event !== "dead")
      return null;
    const state = message.state ?? message.payload?.state;
    const pid = message.pid ?? message.payload?.pid;
    const reason = message.reason ?? message.payload?.reason;
    return { kind: "lifecycle", event, state, pid, reason, ...base };
  }
  async function call(namespace, operation, payload = {}, { signal, timeoutMs: waitMs, requestId, onAbort } = {}) {
    if (!isNamespace(namespace) || !isOperation(namespace, operation))
      throw new HostError("unknown_operation", "This operation is not in the SDK contract.");
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      throw new HostError("invalid_input", "Payload must be an object.");
    const cancelled = () => new HostError("aborted", "The request was cancelled.");
    if (signal?.aborted)
      throw cancelled();
    const host = await abortable(ready(), signal, cancelled);
    if (lifetime.signal.aborted)
      throw new HostError("host_unavailable", "This surface client was disposed.");
    if (signal?.aborted)
      throw cancelled();
    const door = `${namespace}.${operation}`;
    if (host.doors && !host.doors.includes(door))
      throw new HostError("unknown_operation", `The running Host does not offer ${door}.`);
    const request_id = requestId ?? newRequestId();
    const ai = door === "host.platform.ai.request";
    const identity = ai ? payload.input?.request_id ?? payload.request_id ?? request_id : request_id;
    const uncertain = !(READS.has(door) || ai && !uncertainAiOperation(payload.operation));
    const needsConfirmation = ai || door === "host.platform.storage.set" || door === "host.platform.storage.remove";
    return new Promise((resolve, reject) => {
      function release() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        pending.delete(request_id);
      }
      function abandon(code, message) {
        release();
        reject(new HostError(uncertain ? "unknown_outcome" : code, uncertain ? `${message} Inspect the original request before repeating.` : message, {
          request_id: identity,
          retryable: !uncertain && code === "host_unavailable"
        }));
      }
      function cancel() {
        onAbort?.();
        abandon("aborted", "The SDK stopped waiting for the Host response.");
      }
      const timer = setTimeout(() => abandon("host_unavailable", "The Host response was not confirmed."), waitMs ?? timeoutMs);
      pending.set(request_id, { resolve, reject, release, abandon, identity, needsConfirmation });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        transport.post({ channel: BROKER_CHANNEL, view, request_id, namespace, operation, payload });
      } catch {
        abandon("host_unavailable", "The request could not reach the Host.");
      }
    });
  }
  const checkCompatibility = async (options) => checkHost(await ready(), options);
  const ai = createHostAi(async (payload, options) => {
    const cancelled = () => new HostError("aborted", "The request was cancelled.");
    if (options?.signal?.aborted)
      throw cancelled();
    await abortable(checkCompatibility({ ai: payload.operation !== "contract" }), options?.signal, cancelled);
    return call("host.platform", "ai.request", payload, options);
  });
  function followSignal(signal) {
    return signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  }
  async function* workEvents(work_id, { after = 0, signal, intervalMs = 750 } = {}) {
    signal = followSignal(signal);
    while (!signal.aborted) {
      const page = await call("host.work", "events.subscribe", { work_id, after }, { signal });
      after = page.cursor;
      yield page;
      if (page.exhausted)
        await delay(intervalMs, signal);
    }
  }
  async function* inferenceEvents(requestId, { after = 0, signal, intervalMs = 500 } = {}) {
    signal = followSignal(signal);
    while (!signal.aborted) {
      const receipt = await ai.status(requestId, { signal });
      if (!receipt.found)
        throw new HostError("not_found", "This surface has no inference receipt with that ID.", { request_id: requestId });
      const page = await ai.events(requestId, after, { signal });
      after = page.cursor;
      for (const event of page.events)
        yield event;
      if (page.events.length === 128)
        continue;
      if (receipt.status !== "running")
        return receipt;
      await delay(intervalMs, signal);
    }
  }
  function cancelBackend(requestId) {
    try {
      transport.post({ channel: BROKER_CHANNEL, view, request_id: newRequestId(), namespace: "host.surface", operation: "backend.cancel", payload: { request_id: requestId } });
    } catch {}
  }
  function backendCall(method, params = {}, { signal, timeoutMs: backendTimeoutMs, idleTimeoutMs } = {}) {
    const payload = { method, params };
    if (Number.isFinite(backendTimeoutMs) && backendTimeoutMs > 0)
      payload.timeout_ms = backendTimeoutMs;
    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0)
      payload.idle_timeout_ms = idleTimeoutMs;
    const request_id = newRequestId();
    const extended = Math.max(Number.isFinite(backendTimeoutMs) && backendTimeoutMs > 0 ? backendTimeoutMs + 5000 : 0, Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? idleTimeoutMs + 5000 : 0);
    const waitMs = Math.min(2147483647, Math.max(timeoutMs, extended));
    return call("host.surface", "backend.call", payload, {
      signal,
      timeoutMs: waitMs,
      requestId: request_id,
      onAbort: () => {
        if (hello?.doors?.includes(BACKEND_CANCEL))
          cancelBackend(request_id);
      }
    });
  }
  async function pick(kind, options, callOptions) {
    const result = await call("host.surface", "tool.file", pickPayload(options, kind), callOptions);
    const path = typeof result?.path === "string" && result.path ? result.path : null;
    return { path, canceled: path === null };
  }
  return Object.freeze({
    ready,
    call,
    ai,
    workEvents,
    inferenceEvents,
    pickFile: (options, callOptions) => pick("file", options, callOptions),
    pickFolder: (options, callOptions) => pick("folder", options, callOptions),
    saveFile: (options, callOptions) => pick("save", options, callOptions),
    research: Object.freeze({ search: (input, options) => call("host.platform", "research.search", input, options) }),
    backend: (method, params = {}, options = {}) => backendCall(method, params, options),
    checkCompatibility,
    onPalette(handler) {
      palettes.add(handler);
      if (palette)
        handler(palette, appearance);
      return () => palettes.delete(handler);
    },
    onDrop(handler) {
      drops.add(handler);
      return () => drops.delete(handler);
    },
    onEvent(handler) {
      events.add(handler);
      return () => events.delete(handler);
    },
    onBackendEvent(handler) {
      backendEvents.add(handler);
      return () => backendEvents.delete(handler);
    },
    dispose() {
      lifetime.abort();
      unsubscribe?.();
      unsubscribe = undefined;
      finishReady(new HostError("host_unavailable", "Surface closed during handshake."));
      for (const held of pending.values())
        held.abandon("host_unavailable", "Surface closed before the Host response was confirmed.");
      palettes.clear();
      drops.clear();
      events.clear();
      backendEvents.clear();
      hello = null;
    }
  });
}

// src/core/model-catalog.ts
var REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
function isReasoningEffort(value) {
  return typeof value === "string" && REASONING_EFFORTS.includes(value);
}
function recordValue(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}
function positiveInt2(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}
function stringList(value) {
  if (!Array.isArray(value))
    return [];
  return value.filter((item) => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}
function normalizeModelInfo(model) {
  const source = recordValue(model) ?? {};
  const efforts = Array.isArray(source.reasoning_efforts) ? source.reasoning_efforts.filter(isReasoningEffort) : [];
  return {
    id: typeof source.id === "string" ? source.id : "",
    owned_by: typeof source.owned_by === "string" ? source.owned_by : "synthetic",
    context_length: positiveInt2(source.context_length),
    max_output_length: positiveInt2(source.max_output_length),
    supports_vision: Boolean(source.supports_vision),
    supports_reasoning: Boolean(source.supports_reasoning),
    supports_tools: Boolean(source.supports_tools),
    supports_json_mode: Boolean(source.supports_json_mode),
    supports_structured_outputs: Boolean(source.supports_structured_outputs),
    supported_features: stringList(source.supported_features).map((item) => item.toLowerCase()),
    reasoning_efforts: [...new Set(efforts)],
    input_modalities: stringList(source.input_modalities).map((item) => item.toLowerCase()),
    output_modalities: stringList(source.output_modalities).map((item) => item.toLowerCase()),
    supported_parameters: stringList(source.supported_parameters),
    is_infinite: Boolean(source.is_infinite),
    is_fast: Boolean(source.is_fast)
  };
}
function formatModelLimit(model) {
  if (!model)
    return "";
  const normalized = normalizeModelInfo(model);
  const parts = [];
  if (normalized.context_length !== null)
    parts.push(`context ${normalized.context_length.toLocaleString("en-US")}`);
  if (normalized.max_output_length !== null)
    parts.push(`max output ${normalized.max_output_length.toLocaleString("en-US")}`);
  if (normalized.reasoning_efforts.length)
    parts.push(`efforts ${normalized.reasoning_efforts.join("/")}`);
  return parts.join(" · ");
}

// src/core/synthetic-stream.ts
var DEFAULT_MODEL = "syn:large:text";
var DEFAULT_OUTPUT_TOKENS = 65536;
var MAX_OUTPUT_TOKENS = 131072;
var MIN_OUTPUT_TOKENS = 256;
var RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
// src/core/version.ts
var SURFACE_VERSION = "1.20.0";

// src/ui/processCard.ts
function esc(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function formatElapsed(seconds) {
  if (!Number.isFinite(seconds))
    return "unknown";
  const total = Math.max(0, Math.trunc(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const secs = total % 60;
  if (hours > 0)
    return `${hours}h ${minutes}m`;
  if (minutes > 0)
    return `${minutes}m ${secs}s`;
  return `${secs}s`;
}
function renderProcessControls(snapshot) {
  const stalePids = snapshot?.stale_pids ?? [];
  const running = snapshot?.processes ?? [];
  const hasStale = stalePids.length > 0;
  return `
    <span class="pp-status-pill" data-tone="${hasStale ? "warning" : "success"}">server v${esc(snapshot?.server_version ?? "unknown")}</span>
    <button type="button" class="pp-button sm-btn-xs" data-open-processes-modal title="Inspect running surface processes">
      ${hasStale ? `<span class="pp-status-pill" data-tone="warning">${stalePids.length} stale</span>` : `Processes (${running.length})`}
    </button>
    <button type="button" class="pp-button sm-btn-xs" data-variant="primary" data-restart-mcp>Restart MCP servers</button>
  `;
}
function renderProcessesModalBody(snapshot) {
  const running = snapshot?.processes ?? [];
  const stalePids = snapshot?.stale_pids ?? [];
  const backendCount = running.filter((proc) => proc.kind === "backend").length;
  const cliCount = running.filter((proc) => proc.kind === "cli").length;
  return `
    <div class="sm-actions">
      <span class="pp-status-pill" data-tone="${stalePids.length ? "warning" : "success"}">server v${esc(snapshot?.server_version ?? "unknown")}</span>
      <span class="pp-status-pill">backend ${backendCount}</span>
      <span class="pp-status-pill">mcp cli ${cliCount}</span>
      ${stalePids.length ? `<span class="pp-status-pill" data-tone="warning">${stalePids.length} stale</span>` : ""}
    </div>
    <p class="sm-muted-xs" style="margin: 0;">Reconnect and Disconnect close stale copies automatically. Restart MCP servers closes every client's MCP process so the next call spawns the installed binary.</p>
    ${running.length ? `<div class="sm-kv" style="padding: 0.55rem 0.65rem; background: var(--pp-panel); border: 1px solid var(--pp-border); border-radius: 6px;">
            ${running.map((proc) => `
              <span class="sm-kv-label">${esc(proc.kind)}${stalePids.includes(proc.pid) ? " (stale)" : ""}</span>
              <div class="sm-kv-val"><span class="sm-path-line" title="${esc(proc.command)}">pid ${proc.pid} · ${esc(formatElapsed(proc.elapsed_seconds))} · ${esc(proc.command)}</span></div>`).join("")}
          </div>` : '<p class="sm-muted" style="margin: 0;">No surface process is running.</p>'}
  `;
}

// src/ui/renderHistory.ts
function esc2(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function fmtCompact(value) {
  if (typeof value !== "number" || !Number.isFinite(value))
    return "—";
  const v = Math.round(value);
  if (v >= 1e6)
    return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e4)
    return `${(v / 1000).toFixed(1)}k`;
  return v.toLocaleString();
}
function fmtLatency(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms))
    return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}
function fmtTimestamp(iso) {
  if (!iso)
    return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
var TOOL_OPTIONS = [
  ["all", "All Tools"],
  ["synthetic_ask", "synthetic_ask"],
  ["synthetic_summarize", "synthetic_summarize"],
  ["synthetic_review_diff", "synthetic_review_diff"],
  ["synthetic_audit", "synthetic_audit"],
  ["synthetic_triage", "synthetic_triage"],
  ["synthetic_fanout", "synthetic_fanout"],
  ["synthetic_search", "synthetic_search"],
  ["synthetic_embed", "synthetic_embed"],
  ["synthetic_quota", "synthetic_quota"],
  ["synthetic_count_tokens", "synthetic_count_tokens"],
  ["synthetic_memory", "synthetic_memory"]
];
function renderHistoryTable(state) {
  return `
    <div class="sm-toolbar">
      <strong style="font-size: 0.8rem;">Invocation History (${state.history.length})</strong>
      <div class="sm-actions">
        <select id="history-filter" class="pp-input" style="width: auto; height: var(--sm-ctrl-h); min-height: var(--sm-ctrl-h); padding: 0 1.6rem 0 0.5rem; font-size: 0.72rem;">
          ${TOOL_OPTIONS.map(([val, label]) => `<option value="${val}" ${state.historyFilter === val ? "selected" : ""}>${label}</option>`).join("")}
        </select>
        <button id="btn-clear-history" type="button" class="pp-button sm-btn-xs" data-variant="danger">Clear</button>
      </div>
    </div>
    ${state.history.length === 0 ? `<div class="pp-empty"><p>No invocations recorded yet. Tool calls from your MCP client will appear here.</p></div>` : `<div class="sm-table-wrap">
            <table class="pp-table">
              <thead><tr><th>Time</th><th>Tool</th><th>Model</th><th>Status</th><th>Tokens</th><th>Latency</th><th>Preview</th><th></th></tr></thead>
              <tbody>
                ${state.history.map((h) => `<tr>
                  <td class="sm-muted-xs sm-nowrap">${esc2(fmtTimestamp(h.created_at))}</td>
                  <td class="sm-nowrap"><span class="sm-tool-pill">${esc2(h.tool)}</span></td>
                  <td class="sm-mono sm-nowrap">${esc2(h.model)}</td>
                  <td class="sm-nowrap"><span class="pp-status-pill" data-tone="${h.status === "ok" ? "success" : "danger"}">${esc2(h.status)}</span></td>
                  <td class="pp-num sm-nowrap" title="${h.input_tokens.toLocaleString()} in / ${h.output_tokens.toLocaleString()} out">${fmtCompact(h.input_tokens)}/${fmtCompact(h.output_tokens)}</td>
                  <td class="pp-num sm-nowrap">${fmtLatency(h.latency_ms)}</td>
                  <td>
                    <div class="${h.error_message ? "sm-preview-err" : ""}">${esc2((h.error_message || h.response_preview || h.request_preview).slice(0, 72))}</div>
                  </td>
                  <td class="sm-nowrap">
                    <button type="button" class="pp-button sm-btn-compact" data-history-view="${esc2(h.id)}">Inspect</button>
                  </td>
                </tr>`).join("")}
              </tbody>
            </table>
          </div>`}
  `;
}

// src/ui/renderMemory.ts
function esc3(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function repoBasename(path) {
  const cleaned = path.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}
function l1Tone(status) {
  if (status === "completed" || status === "patch_ready")
    return "success";
  if (status === "failed" || status === "cancelled")
    return "danger";
  if (status === "needs_guidance" || status === "needs_review" || status === "interrupted")
    return "warning";
  if (status === "closed")
    return "neutral";
  return "accent";
}
function renderMemoryL1(state) {
  return state.l1.length === 0 ? `<div class="pp-empty"><p>Layer 1 — No sessions recorded yet. Start a fan-out batch to see live worktree sessions here.</p></div>` : `<div class="sm-table-wrap">
        <table class="pp-table" aria-label="Layer 1 sessions">
          <thead><tr><th>ID</th><th>Repo</th><th>Status</th><th>Turns</th><th>Task</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.l1.map((s) => `<tr>
              <td class="sm-mono sm-nowrap" title="${esc3(s.id)}">${esc3(s.id.slice(0, 8))}</td>
              <td class="sm-nowrap" title="${esc3(s.repo_path)}"><strong>${esc3(repoBasename(s.repo_path))}</strong></td>
              <td class="sm-nowrap"><span class="pp-status-pill" data-tone="${l1Tone(s.status)}">${esc3(s.status)}</span></td>
              <td class="pp-num sm-nowrap">${s.turns_used}/${s.max_turns > 0 ? s.max_turns : "∞"}</td>
              <td>
                <div>${esc3(s.task.slice(0, 100))}</div>
                ${s.last_error ? `<div class="sm-muted-xs sm-preview-err">${esc3(s.last_error.slice(0, 90))}</div>` : ""}
              </td>
              <td class="sm-nowrap">
                <div class="sm-cell-actions">
                  ${s.last_diff || s.last_verify_output || s.last_error ? `<button type="button" class="pp-button sm-btn-compact" data-l1-view="${esc3(s.id)}">Diff</button>` : ""}
                  ${s.status !== "closed" ? `<button type="button" class="pp-button sm-btn-compact" data-l1-close="${esc3(s.id)}">Close</button>` : ""}
                  <button type="button" class="pp-button sm-btn-compact" data-variant="danger" data-l1-del="${esc3(s.id)}">Del</button>
                </div>
              </td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
}
function renderMemoryL2(state) {
  return state.l2.entries.length === 0 ? `<div class="pp-empty"><p>Layer 2 — No fixes recorded yet. Proven broken-to-fixed patterns appear here automatically.</p></div>` : `<div class="sm-table-wrap">
        <table class="pp-table" aria-label="Layer 2 fix bank">
          <thead><tr><th>ID</th><th>Scope</th><th>Signature</th><th>Root Cause → Resolution</th><th>Hits</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.l2.entries.map((m) => `<tr class="${m.enabled ? "" : "sm-row-disabled"}">
              <td class="pp-num sm-nowrap">#${m.id}</td>
              <td class="sm-mono sm-nowrap">${esc3(m.scope)}</td>
              <td>
                <strong>${esc3(m.signature)}</strong>
                ${m.promoted_to_l3 ? ' <span class="pp-status-pill" data-tone="accent">Promoted</span>' : ""}
                ${!m.enabled ? ' <span class="pp-status-pill">Off</span>' : ""}
              </td>
              <td><div>${esc3(m.root_cause)}</div><div class="sm-muted-xs">→ ${esc3(m.resolution)}</div></td>
              <td class="pp-num sm-nowrap">${m.occurrences}× (${m.retrieved_count})</td>
              <td class="sm-nowrap">
                <div class="sm-cell-actions">
                  <button type="button" class="pp-button sm-btn-compact" data-l2-edit="${m.id}">Edit</button>
                  <button type="button" class="pp-button sm-btn-compact" data-l2-toggle="${m.id}" data-enabled="${m.enabled ? "0" : "1"}">${m.enabled ? "Off" : "On"}</button>
                  <button type="button" class="pp-button sm-btn-compact" data-variant="danger" data-l2-del="${m.id}">Del</button>
                </div>
              </td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
}
function renderMemoryL3(state, estimateTokens) {
  const maxTok = state.l3.max_tokens || 400;
  const activeVersion = state.l3.versions.find((v) => v.is_active === 1) ?? null;
  const activeContent = activeVersion?.content ?? "";
  const estTok = estimateTokens(activeContent);
  const pct = Math.min(100, Math.round(estTok / maxTok * 100));
  const meterClass = estTok > maxTok ? "sm-progress-danger" : estTok > maxTok * 0.85 ? "sm-progress-warn" : "";
  return `
    <article class="sm-pane">
      <div class="sm-pane-head">
        <div class="sm-pane-title">
          <h2>Layer 3 — Active System Prompt</h2>
          <span class="pp-status-pill" data-tone="success">v${activeVersion?.version ?? 1} Active</span>
          <span class="sm-mono sm-muted-xs">${esc3(activeVersion?.scope || "global")}</span>
        </div>
        <div class="sm-actions">
          <span id="l3-token-count" class="pp-num sm-muted-xs">${estTok} / ${maxTok} tok</span>
        </div>
      </div>
      <div id="l3-token-meter" class="pp-progress ${meterClass}">
        <div id="l3-token-bar" class="pp-progress-bar" style="width: ${pct}%"></div>
      </div>
      <pre class="sm-pre">${esc3(activeContent || "(no active L3 prompt rules)")}</pre>
    </article>

    <details class="sm-disclosure">
      <summary>
        <span class="sm-summary-left">Version history (${state.l3.versions.length})</span>
        <span class="sm-summary-right sm-muted-xs">Compare or roll back</span>
      </summary>
      <div class="sm-disclosure-body" style="padding: 0;">
        <table class="pp-table">
          <thead><tr><th>Version</th><th>Scope</th><th>Tokens</th><th>Note</th><th>Actions</th></tr></thead>
          <tbody>
            ${state.l3.versions.map((v) => `<tr class="${v.is_active ? "sm-row-active" : ""}">
                <td class="sm-nowrap"><strong>v${v.version}</strong> ${v.is_active ? '<span class="pp-status-pill" data-tone="success">Active</span>' : ""}</td>
                <td class="sm-mono sm-nowrap">${esc3(v.scope || "global")}</td>
                <td class="pp-num sm-nowrap">${v.token_count} / ${maxTok}</td>
                <td>${esc3(v.note || "—")}</td>
                <td class="sm-nowrap">
                  <div class="sm-cell-actions">
                    <button type="button" class="pp-button sm-btn-compact" data-l3-view="${v.version}">View</button>
                    ${!v.is_active ? `<button type="button" class="pp-button sm-btn-compact" data-l3-activate="${v.version}">Activate</button>` : ""}
                    ${!v.is_active ? `<button type="button" class="pp-button sm-btn-compact" data-variant="danger" data-l3-del="${v.version}">Del</button>` : ""}
                  </div>
                </td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>
    </details>
  `;
}
function renderMemoryView(state, estimateTokens) {
  const candidates = state.l2.promotion_candidates;
  const activeL3 = state.l3.versions.find((v) => v.is_active === 1)?.version ?? 1;
  const subTab = state.memoryTab ?? "l3";
  const rightAction = subTab === "l3" ? `<button type="button" class="pp-button sm-btn-xs" data-variant="primary" data-l3-new>+ New Version</button>` : subTab === "l2" ? `<button type="button" class="pp-button sm-btn-xs" data-variant="primary" data-l2-new>+ Add Fix</button>` : `<span class="sm-muted-xs">Layer 1 worktree sessions</span>`;
  return `
    ${candidates.length ? `<div class="pp-banner" data-tone="warning" style="padding: 0.35rem 0.65rem; font-size: 0.74rem;">
            <span><strong>${candidates.length} L2 fix(es) ready</strong> for L3 promotion.</span>
            <button type="button" class="pp-button sm-btn-compact" data-memory-tab="l3">Open L3</button>
          </div>` : ""}

    <div class="sm-toolbar">
      <nav class="pp-segmented sm-subtabs" role="tablist" aria-label="Memory layers">
        <button type="button" role="tab" data-memory-tab="l3" aria-selected="${subTab === "l3" ? "true" : "false"}">L3 Prompt (v${activeL3})</button>
        <button type="button" role="tab" data-memory-tab="l2" aria-selected="${subTab === "l2" ? "true" : "false"}">L2 Fixes (${state.l2.entries.length})</button>
        <button type="button" role="tab" data-memory-tab="l1" aria-selected="${subTab === "l1" ? "true" : "false"}">L1 Sessions (${state.l1.length})</button>
      </nav>
      <div class="sm-actions">${rightAction}</div>
    </div>

    ${subTab === "l1" ? renderMemoryL1(state) : subTab === "l2" ? renderMemoryL2(state) : renderMemoryL3(state, estimateTokens)}
  `;
}

// src/ui/render.ts
function esc4(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function fmtCountdown(iso) {
  if (!iso)
    return "Unknown";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms))
    return iso;
  if (ms <= 0)
    return "Refresh for latest";
  const mins = Math.floor(ms / 60000);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return hrs > 0 ? `${hrs}h ${rem}m` : `${rem}m`;
}
function fmtTimestamp2(iso) {
  if (!iso)
    return "Never";
  return iso.replace("T", " ").slice(0, 16);
}
var INT_FMT = new Intl.NumberFormat("en-US");
function fmtInt(n) {
  return INT_FMT.format(Math.round(n ?? 0));
}
function fmtCompact2(n) {
  const v = Math.round(n ?? 0);
  if (v >= 1e6)
    return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e4)
    return `${(v / 1000).toFixed(1)}k`;
  if (v >= 1000)
    return `${(v / 1000).toFixed(2).replace(/\.00$/, "")}k`;
  return String(v);
}
function fmtLatency2(ms) {
  const v = Math.round(ms ?? 0);
  return v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${v} ms`;
}
function estimateTokens(text) {
  const trimmed = text.trim();
  return trimmed ? Math.ceil(trimmed.length / 4) : 0;
}
var ICON_COPY = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
var ICON_GAUGE = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 14 4-4"></path><path d="M3.34 19a10 10 0 1 1 17.32 0"></path></svg>`;
var ICON_REFRESH = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>`;
var ICON_SLIDERS = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line></svg>`;
var ICON_EYE = `<svg class="sm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
function copyBtn(text, label) {
  return `<button type="button" class="pp-icon-button sm-copy-btn" data-copy-text="${esc4(text)}" title="${esc4(label)}" aria-label="${esc4(label)}">${ICON_COPY}</button>`;
}
function clientEmblem(id) {
  const base = (typeof document !== "undefined" && document.body?.dataset?.assetBase) || "";
  const src = id === "antigravity" ? `${base}assets/clients/antigravity.svg` : id === "codex" ? `${base}assets/clients/codex.svg` : `${base}assets/clients/claude.svg`;
  return `<img class="sm-brand-logo" src="${src}" alt="${esc4(id)}" width="28" height="28">`;
}
var STANDARD_MODELS = [
  DEFAULT_MODEL,
  "syn:large:vision",
  "syn:small:vision",
  "syn:small:text",
  "hf:zai-org/GLM-5.3",
  "hf:moonshotai/Kimi-K3.1-Pro",
  "hf:openai/gpt-oss-120b",
  "hf:zai-org/GLM-5.3-Flash",
  "hf:Qwen/Qwen3.8-27B",
  "hf:thinkingmachines/Inkling-2-Mini",
  "syn:large:text"
];
function clientStatusState(c) {
  if (!c.connected)
    return "off";
  if (!c.command_matches || !c.binary_exists)
    return "stale";
  return "ok";
}
function clientStatusLabel(c) {
  if (!c.connected)
    return "Not connected";
  if (!c.binary_exists)
    return "Binary missing";
  if (!c.command_matches)
    return "Path mismatch";
  return "Updated";
}
function renderAuthModalBody(state) {
  const auth = state.auth;
  return `
    <div class="sm-form-stack">
      <div class="sm-actions" style="justify-content: space-between;">
        <span class="sm-muted">Status</span>
        <span class="pp-status-pill" data-tone="${auth?.configured ? "success" : "warning"}">
          ${auth?.configured ? `Configured (${esc4(auth.source)})` : "Not configured"}
        </span>
      </div>
      <div class="sm-field">
        <label for="api-key-input">Synthetic API Key ${auth?.masked ? `<span class="pp-status-pill sm-mono">${esc4(auth.masked)}</span>` : ""}</label>
        <div class="sm-secret-wrap">
          <input id="api-key-input" class="pp-input" type="password" autocomplete="off" placeholder="<YOUR_API_KEY>">
          <button id="btn-toggle-key" type="button" class="pp-icon-button sm-key-btn" aria-pressed="false" title="Show API key" aria-label="Show API key">${ICON_EYE}</button>
        </div>
      </div>
      <div class="sm-kv" style="padding: 0.45rem 0.6rem; background: var(--pp-panel); border: 1px solid var(--pp-border); border-radius: 6px;">
        <span class="sm-kv-label">File</span>
        <div class="sm-kv-val">
          <span class="sm-path-line" title="${esc4(auth?.credentials_path ?? "")}">${esc4(auth?.credentials_path ?? "—")}</span>
          ${auth?.credentials_path ? copyBtn(auth.credentials_path, "Copy credentials path") : ""}
        </div>
      </div>
    </div>
  `;
}
function renderClientModalBody(c) {
  const dot = clientStatusState(c);
  const tone = dot === "ok" ? "success" : dot === "stale" ? "warning" : "neutral";
  return `
    <div class="sm-form-stack">
      <div class="sm-actions" style="justify-content: space-between;">
        <div class="sm-actions">
          <span class="sm-logo-mark" data-brand="${esc4(c.id)}" style="width: 2rem; height: 2rem; border-radius: 6px;">${clientEmblem(c.id)}</span>
          <strong style="font-size: 0.92rem;">${esc4(c.name)}</strong>
        </div>
        <div class="sm-actions">
          <span class="pp-status-pill" data-tone="${tone}">${esc4(clientStatusLabel(c))}</span>
          <span class="pp-status-pill" data-tone="${c.skill_installed ? "success" : "neutral"}">${c.skill_installed ? "Skill Installed" : "No Skill"}</span>
        </div>
      </div>
      <div class="sm-kv" style="padding: 0.55rem 0.65rem; background: var(--pp-panel); border: 1px solid var(--pp-border); border-radius: 6px;">
        <span class="sm-kv-label">Config</span>
        <div class="sm-kv-val"><span class="sm-path-line" title="${esc4(c.config_path)}">${esc4(c.config_path)}</span>${copyBtn(c.config_path, `Copy ${c.name} config path`)}</div>
        <span class="sm-kv-label">Skill</span>
        <div class="sm-kv-val"><span class="sm-path-line" title="${esc4(c.skill_path)}">${esc4(c.skill_path)}</span>${copyBtn(c.skill_path, `Copy ${c.name} skill path`)}</div>
        <span class="sm-kv-label">Binary</span>
        <div class="sm-kv-val"><span class="sm-path-line" title="${esc4(c.expected_command)}">${esc4(c.expected_command)}</span>${copyBtn(c.expected_command, `Copy ${c.name} binary path`)}</div>
      </div>
      ${c.error ? `<div class="pp-banner" data-tone="error">${esc4(c.error)}</div>` : ""}
    </div>
  `;
}
function renderTestStrip(state) {
  const tr = state.testResult;
  if (!tr)
    return "";
  if (!tr.ok) {
    return `<div id="pg-output" class="sm-test-strip" data-ok="false">
      <div class="sm-actions">
        <span class="pp-status-pill" data-tone="danger">Test Failed</span>
        <span class="sm-mono sm-preview-err">${esc4(tr.error || "Request failed")}</span>
      </div>
      <button id="btn-pg-clear" type="button" class="pp-icon-button sm-copy-btn" title="Dismiss" aria-label="Dismiss">×</button>
    </div>`;
  }
  const summary = `${tr.model} · ${fmtLatency2(tr.first_token_ms)} TTFT · ${fmtLatency2(tr.latency_ms)} total · ${tr.input_tokens}/${tr.output_tokens} tok`;
  return `<div id="pg-output" class="sm-test-strip" data-ok="true">
    <div class="sm-actions">
      <span class="pp-status-pill" data-tone="success">OK</span>
      <span class="sm-mono">${esc4(tr.model)}</span>
      <span class="pp-status-pill pp-num">${esc4(fmtLatency2(tr.first_token_ms))} TTFT</span>
      <span class="pp-status-pill pp-num">${esc4(fmtLatency2(tr.latency_ms))}</span>
      <span class="pp-status-pill pp-num">${tr.input_tokens}/${tr.output_tokens} tok${tr.reasoning_tokens ? ` (${tr.reasoning_tokens}r)` : ""}</span>
      ${tr.content ? `<span class="sm-muted-xs">"${esc4(tr.content.slice(0, 48))}"</span>` : ""}
    </div>
    <div class="sm-actions">
      ${copyBtn(summary, "Copy test metrics")}
      <button id="btn-pg-clear" type="button" class="pp-icon-button sm-copy-btn" title="Dismiss" aria-label="Dismiss">×</button>
    </div>
  </div>`;
}
function fmtElapsed(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const seconds = total % 60;
  if (hours > 0)
    return `${hours}h ${minutes}m`;
  if (minutes > 0)
    return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}
function taskProgressSummary(progress) {
  if (!progress)
    return "";
  const activity = typeof progress.activity === "string" ? progress.activity.trim() : "";
  if (activity)
    return activity;
  const shards = Array.isArray(progress.shards) ? progress.shards.filter((shard) => shard.status === "running") : [];
  if (shards.length) {
    return shards.slice(0, 2).map((shard) => {
      const turns = typeof shard.turns_used === "number" ? shard.turns_used : 0;
      const max = typeof shard.max_turns === "number" && shard.max_turns > 0 ? String(shard.max_turns) : "unlimited";
      const shardActivity = typeof shard.activity === "string" && shard.activity ? shard.activity : "running";
      return `${String(shard.id)}: ${shardActivity} (turn ${turns}/${max})`;
    }).join("; ");
  }
  const chunks = typeof progress.chunks_completed === "number" && typeof progress.chunks_total === "number" ? `${progress.chunks_completed}/${progress.chunks_total} chunks` : "";
  if (chunks)
    return chunks;
  const phase = typeof progress.phase === "string" ? progress.phase : "";
  const reasoning = typeof progress.reasoning_chars === "number" ? progress.reasoning_chars : 0;
  const content = typeof progress.content_chars === "number" ? progress.content_chars : 0;
  if (phase)
    return `${phase} (${reasoning} reasoning / ${content} content chars)`;
  const stage = typeof progress.stage === "string" ? progress.stage : "";
  return stage;
}
function renderRunningTasks(state) {
  const tasks = state.tasks ?? [];
  return `<article class="sm-pane" id="running-tasks">
    <div class="sm-pane-head">
      <div class="sm-pane-title">
        ${ICON_GAUGE}<h2>Running Tasks</h2>
        <span class="pp-status-pill" data-tone="${tasks.length ? "warning" : "neutral"}">${tasks.length} running</span>
      </div>
      <div class="sm-actions">
        <button id="btn-refresh-tasks" type="button" class="pp-button sm-btn-compact">Refresh</button>
      </div>
    </div>
    ${tasks.length ? `<div class="sm-task-list">${tasks.map((task) => {
    const progressText = taskProgressSummary(task.progress);
    return `<div class="sm-task-row" data-task-id="${esc4(task.job_id)}">
            <div class="sm-task-main">
              <div class="sm-task-head">
                <strong class="sm-mono sm-task-tool">${esc4(task.tool)}</strong>
                <span class="sm-muted sm-mono sm-muted-xs">${esc4(task.job_id)}</span>
                <span class="pp-num sm-muted-xs">${esc4(fmtElapsed(task.elapsed_ms))}</span>
                ${task.recommend_cancel ? `<span class="pp-status-pill" data-tone="warning">recommend cancel</span>` : ""}
              </div>
              <div class="sm-task-summary">${esc4(task.summary || "(no summary)")}</div>
              ${progressText ? `<div class="sm-muted-xs sm-mono sm-task-progress">${esc4(progressText)}</div>` : ""}
            </div>
            <div class="sm-actions">
              <button type="button" class="pp-button sm-btn-compact" data-variant="danger" data-terminate-task="${esc4(task.job_id)}">Terminate</button>
            </div>
          </div>`;
  }).join("")}</div>` : `<div class="pp-empty"><p>No running tasks.</p></div>`}
  </article>`;
}
function renderOverview(state) {
  const auth = state.auth;
  const weekly = state.quota?.value?.weekly;
  const percentRemaining = weekly?.percent_remaining ?? null;
  const progressClass = percentRemaining !== null && percentRemaining <= 10 ? "sm-progress-danger" : percentRemaining !== null && percentRemaining <= 25 ? "sm-progress-warn" : "";
  const subscription = state.quota?.value?.subscription ?? null;
  const quotaTone = percentRemaining === null ? "neutral" : percentRemaining <= 10 ? "danger" : percentRemaining <= 25 ? "warning" : "success";
  const quotaLabel = percentRemaining === null ? "No data" : percentRemaining <= 10 ? "Critical" : percentRemaining <= 25 ? "Low" : "Healthy";
  const cfg = state.config;
  const models = state.models?.value ?? [];
  const model = cfg?.model ?? DEFAULT_MODEL;
  const effort = cfg?.reasoning_effort ?? "medium";
  const selectedModelInfo = models.find((m) => m.id === model) ?? null;
  const limitHint = formatModelLimit(selectedModelInfo);
  const agentEnabled = cfg?.agent_enabled !== false;
  const effortLabels = {
    none: "none (fastest)",
    low: "low (fast)",
    medium: "medium (recommended)",
    high: "high (slower)",
    xhigh: "xhigh (deep)",
    max: "max (maximum)"
  };
  const modelList = (selected) => {
    const ids = new Set(STANDARD_MODELS);
    if (selected)
      ids.add(selected);
    for (const m of models) {
      if (m.is_fast && cfg?.block_fast_mode !== false)
        continue;
      if (m.is_infinite && cfg?.allow_infinite_mode !== true)
        continue;
      ids.add(m.id);
    }
    return [...ids];
  };
  const modelOptions = (selected, allowInherit = false) => {
    const opts = allowInherit ? `<option value="" ${!selected ? "selected" : ""}>Inherit default (${esc4(model)})</option>` : "";
    return opts + modelList(selected).map((id) => `<option value="${esc4(id)}" ${id === selected ? "selected" : ""}>${esc4(id)}</option>`).join("");
  };
  const overrideCount = [cfg?.worker_model, cfg?.review_model, cfg?.audit_model, cfg?.fallback_model].filter((v) => v?.trim()).length;
  const onboarding = !auth?.configured ? `<div class="sm-onboarding">
        <span><strong>Setup:</strong> 1. Add API key · 2. Connect MCP client · 3. Run jobs</span>
        <div class="sm-actions">
          <button type="button" class="pp-button sm-btn-compact" data-variant="primary" data-open-auth-modal>Add API Key</button>
          <button type="button" class="pp-button sm-btn-compact" data-jump-tab="connect">Connect</button>
        </div>
      </div>` : "";
  return `
    ${onboarding}

    <article class="sm-quota-banner">
      <div class="sm-quota-head">
        <div class="sm-actions">
          <span class="sm-quota-title">${ICON_GAUGE}Weekly Quota</span>
          <span class="pp-status-pill" data-tone="${quotaTone}">${quotaLabel}</span>
        </div>
        <div class="sm-actions">
          <label class="sm-check"><input id="chk-auto-quota" type="checkbox" ${state.autoRefreshQuota ? "checked" : ""}> Auto 60s</label>
          <button id="btn-refresh-quota" type="button" class="pp-button sm-btn-compact">Refresh</button>
        </div>
      </div>
      <div class="sm-quota-meter-row">
        <strong class="pp-num sm-quota-value">${percentRemaining !== null ? `${percentRemaining}% remaining` : "—"}</strong>
        ${percentRemaining !== null ? `<div class="sm-quota-track">
          <div class="pp-progress sm-quota-progress ${progressClass}" role="progressbar" aria-label="Weekly quota remaining" aria-valuenow="${percentRemaining}">
            <div class="pp-progress-bar" style="width: ${Math.min(100, Math.max(0, percentRemaining))}%"></div>
          </div>
          <div class="sm-quota-ticks" aria-hidden="true"><i></i><i></i><i></i></div>
        </div>` : `<span class="sm-muted">No weekly quota data</span>`}
      </div>
      <div class="sm-quota-meta pp-num">
        <span>Next refill: <strong>${esc4(fmtCountdown(weekly?.next_regen_at ?? null))}</strong></span>
        ${subscription ? `<span>Subscription: <strong>${subscription.requests !== null ? fmtInt(subscription.requests) : "—"} / ${subscription.limit !== null ? fmtInt(subscription.limit) : "—"}</strong></span>` : ""}
        <span title="${esc4(state.quota?.updated_at ?? "")}">Updated: ${esc4(fmtTimestamp2(state.quota?.updated_at))}</span>
      </div>
    </article>

    <article class="sm-pane">
      <div class="sm-pane-head">
        <div class="sm-pane-title">
          ${ICON_SLIDERS}<h2>Model &amp; Settings</h2>
          <span id="badge-workers" class="pp-status-pill" data-tone="${agentEnabled ? "success" : "warning"}">${agentEnabled ? "Workers ON" : "Workers OFF"}</span>
        </div>
        <div class="sm-actions">
          <button id="btn-reset-recommended" type="button" class="pp-button sm-btn-compact">Use Recommended</button>
        </div>
      </div>

      <form id="config-form" class="sm-form-stack">
        <div class="sm-grid-2">
          <div class="sm-field">
            <label for="cfg-model">Default Model</label>
            <div class="sm-input-group">
              <select id="cfg-model" class="pp-input" data-autosave="model">${modelOptions(model)}</select>
              <button id="btn-refresh-models" type="button" class="pp-icon-button sm-spin-icon" title="Refresh models (${models.length})" aria-label="Refresh models">${ICON_REFRESH}</button>
              <button id="btn-pg-run" type="button" class="pp-button" title="Run quick 1-shot test on selected model & effort">Test</button>
            </div>
            ${limitHint ? `<span class="sm-field-hint">${esc4(limitHint)}</span>` : ""}
          </div>
          <div class="sm-field">
            <label for="cfg-reasoning-effort">Reasoning Effort</label>
            <select id="cfg-reasoning-effort" class="pp-input" data-autosave="reasoning_effort">
              ${REASONING_EFFORTS.map((value) => `<option value="${value}" ${effort === value ? "selected" : ""}>${effortLabels[value] ?? value}</option>`).join("")}
            </select>
          </div>
        </div>

        ${renderTestStrip(state)}

        <div class="sm-form-grid-3">
          <div class="sm-field">
            <label for="cfg-max-output">Max Output Tokens</label>
            <input id="cfg-max-output" class="pp-input" type="number" min="${MIN_OUTPUT_TOKENS}" max="${MAX_OUTPUT_TOKENS}" value="${cfg?.max_output_tokens ?? DEFAULT_OUTPUT_TOKENS}">
          </div>
          <div class="sm-field">
            <label for="cfg-l2-thresh">L2 Promo Threshold</label>
            <input id="cfg-l2-thresh" class="pp-input" type="number" min="1" max="10" value="${cfg?.l2_promotion_threshold ?? 2}">
          </div>
          <div class="sm-field">
            <label for="cfg-l3-cap">L3 Hard Token Cap</label>
            <input id="cfg-l3-cap" class="pp-input" type="number" min="100" max="1200" value="${cfg?.l3_max_tokens ?? 400}">
          </div>
        </div>

        <details class="sm-disclosure">
          <summary>
            <span class="sm-summary-left">Role overrides &amp; fallback</span>
            <span class="sm-summary-right sm-mono sm-muted-xs">${overrideCount ? `${overrideCount} override(s)` : "default"}</span>
          </summary>
          <div class="sm-disclosure-body">
            <div class="sm-form-grid-2">
              <div class="sm-field">
                <label for="cfg-worker-model">Worker Model (fanout)</label>
                <select id="cfg-worker-model" class="pp-input">${modelOptions(cfg?.worker_model ?? "", true)}</select>
              </div>
              <div class="sm-field">
                <label for="cfg-fallback-model">Fallback Model</label>
                <select id="cfg-fallback-model" class="pp-input">${modelOptions(cfg?.fallback_model ?? "", true)}</select>
              </div>
              <div class="sm-field">
                <label for="cfg-review-model">Review Model</label>
                <select id="cfg-review-model" class="pp-input">${modelOptions(cfg?.review_model ?? "", true)}</select>
              </div>
              <div class="sm-field">
                <label for="cfg-audit-model">Audit Model</label>
                <select id="cfg-audit-model" class="pp-input">${modelOptions(cfg?.audit_model ?? "", true)}</select>
              </div>
            </div>
          </div>
        </details>

        <div class="sm-pane-foot">
          <div class="sm-toggle-row">
            <label class="sm-toggle-pill ${agentEnabled ? "sm-toggle-pill-featured" : "sm-toggle-pill-warn"}">
              <input id="cfg-agent-enabled" type="checkbox" data-autosave-bool="agent_enabled" ${agentEnabled ? "checked" : ""}> Enable agent jobs
            </label>
            <label class="sm-toggle-pill"><input id="cfg-block-fast" type="checkbox" data-autosave-bool="block_fast_mode" ${cfg?.block_fast_mode !== false ? "checked" : ""}> Block <code>fast:*</code></label>
            <label class="sm-toggle-pill"><input id="cfg-allow-infinite" type="checkbox" data-autosave-bool="allow_infinite_mode" ${cfg?.allow_infinite_mode === true ? "checked" : ""}> Allow <code>infinite:*</code></label>
          </div>
          <button id="btn-save-settings" type="submit" class="pp-button sm-btn-xs" data-variant="primary">Save Settings</button>
        </div>
      </form>
    </article>

    ${renderRunningTasks(state)}
  `;
}
function renderConnect(state) {
  const connectedCount = state.clients.filter((c) => c.connected).length;
  const skillCount = state.clients.filter((c) => c.skill_installed).length;
  return `
    <div class="sm-connect-top">
      <div class="sm-connect-heading">
        <img src="${(typeof document !== "undefined" && document.body?.dataset?.assetBase) || ""}assets/icon.png" style="width: 1.5rem; height: 1.5rem; border-radius: 5px; object-fit: cover;" width="24" height="24" alt="Synthetic MCP">
        <h2>MCP &amp; Skill Connector</h2>
        <span class="pp-status-pill" data-tone="${connectedCount > 0 ? "success" : "neutral"}">${connectedCount}/${state.clients.length}</span>
        <span class="pp-status-pill" data-tone="${skillCount > 0 ? "accent" : "neutral"}">${skillCount}/${state.clients.length} skills</span>
      </div>
      <div class="sm-connect-controls">
        ${renderProcessControls(state.processes ?? null)}
      </div>
    </div>

    <div class="sm-logo-grid">
      ${state.clients.length === 0 ? `<div class="pp-empty" style="grid-column: 1 / -1;"><p>No supported MCP clients were detected in this environment.</p></div>` : state.clients.map((c) => {
    const dot = clientStatusState(c);
    return `
        <button type="button" class="sm-logo-card" data-client-open="${esc4(c.id)}" title="${esc4(c.name)} — ${esc4(clientStatusLabel(c))}">
          <span class="sm-status-badge-dot" data-state="${dot}" aria-label="${esc4(clientStatusLabel(c))}"></span>
          <span class="sm-logo-mark" data-brand="${esc4(c.id)}">${clientEmblem(c.id)}</span>
          <span class="sm-logo-name">${esc4(c.name)}</span>
          <span class="sm-logo-sub">${esc4(clientStatusLabel(c))}${c.skill_installed ? " · Skill" : ""}</span>
        </button>`;
  }).join("")}
    </div>

    <div class="sm-legend">
      <span class="sm-legend-item"><span class="sm-legend-dot" data-state="ok"></span> Updated</span>
      <span class="sm-legend-item"><span class="sm-legend-dot" data-state="stale"></span> Connected, update needed</span>
      <span class="sm-legend-item"><span class="sm-legend-dot" data-state="off"></span> Not connected</span>
    </div>
  `;
}
function renderMemory(state) {
  return renderMemoryView(state, estimateTokens);
}
function renderHistory(state) {
  const s = state.stats;
  const totalCalls = s?.total_calls ?? 0;
  const errorCalls = s?.error_calls ?? 0;
  const successRate = totalCalls > 0 ? `${((totalCalls - errorCalls) / totalCalls * 100).toFixed(1)}%` : "—";
  return `
    <div class="sm-stats-grid">
      <div class="pp-stat">
        <span class="pp-stat-label">Total Calls</span>
        <span class="pp-stat-value">${fmtInt(totalCalls)}</span>
        <span class="pp-stat-meta">${fmtInt(errorCalls)} error(s)</span>
      </div>
      <div class="pp-stat">
        <span class="pp-stat-label">Tokens (In / Out)</span>
        <span class="pp-stat-value" title="${fmtInt(s?.input_tokens)} in / ${fmtInt(s?.output_tokens)} out">${fmtCompact2(s?.input_tokens)} / ${fmtCompact2(s?.output_tokens)}</span>
        <span class="pp-stat-meta">Cumulative usage</span>
      </div>
      <div class="pp-stat">
        <span class="pp-stat-label">Avg Latency</span>
        <span class="pp-stat-value">${fmtLatency2(s?.avg_latency_ms)}</span>
        <span class="pp-stat-meta">End-to-end</span>
      </div>
      <div class="pp-stat">
        <span class="pp-stat-label">Success Rate</span>
        <span class="pp-stat-value">${successRate}</span>
        <span class="pp-stat-meta">${fmtInt(totalCalls - errorCalls)} ok</span>
      </div>
    </div>

    ${renderHistoryTable(state)}
  `;
}

// src/ui/connect-actions.ts
function restartToastMessage(outcome) {
  if (outcome.killed_pids.length) {
    return `Closed ${outcome.killed_pids.length} MCP server process(es) · v${outcome.server_version}`;
  }
  return `No MCP server running — clients will spawn v${outcome.server_version} on their next call`;
}
function wireConnectActions(deps, root = document) {
  root.querySelectorAll("[data-client-connect]").forEach((btn) => btn.addEventListener("click", () => {
    deps.runAction("Connecting MCP client…", async () => {
      const surface = deps.client();
      if (!surface)
        return;
      const res = await surface.backend("clients.connect", { id: btn.dataset.clientConnect });
      if (res.killed_pids.length) {
        deps.toast(`Connected · closed ${res.killed_pids.length} stale surface process(es)`, "success");
      } else if (res.kept_pids.length > 1) {
        deps.toast("Connected · already running the newest process", "info");
      }
    });
  }));
  root.querySelectorAll("[data-client-disconnect]").forEach((btn) => btn.addEventListener("click", () => {
    deps.runAction("Disconnecting MCP client…", async () => {
      const surface = deps.client();
      if (!surface)
        return;
      const res = await surface.backend("clients.disconnect", { id: btn.dataset.clientDisconnect });
      if (res.killed_pids.length) {
        deps.toast(`Disconnected · closed ${res.killed_pids.length} surface process(es)`, "success");
      }
    });
  }));
  root.querySelector("[data-restart-mcp]")?.addEventListener("click", () => {
    deps.runAction("Restarting MCP servers…", async () => {
      const surface = deps.client();
      if (!surface)
        return;
      const res = await surface.backend("process.restart");
      deps.toast(restartToastMessage(res), res.killed_pids.length ? "success" : "info");
    });
  });
  root.querySelectorAll("[data-client-skill]").forEach((btn) => btn.addEventListener("click", () => {
    deps.runAction("Installing skill…", async () => {
      await deps.client()?.backend("clients.install_skill", { id: btn.dataset.clientSkill });
    });
  }));
}

// src/ui/taskActions.ts
function wireTaskActions(deps, root = document) {
  root.querySelectorAll("[data-terminate-task]").forEach((btn) => btn.addEventListener("click", () => {
    const jobId = btn.dataset.terminateTask;
    if (!jobId)
      return;
    deps.runAction(`Terminating ${jobId}…`, async () => {
      const surface = deps.client();
      if (!surface)
        return;
      await surface.backend("tasks.terminate", { job_id: jobId });
    }, `Terminated ${jobId}`);
  }));
  const refresh = root.querySelector("#btn-refresh-tasks");
  refresh?.addEventListener("click", () => {
    deps.runAction("Refreshing tasks…", async () => {}, "Tasks refreshed");
  });
}

// src/ui/modal.ts
function openModal(opts) {
  const dialog = document.getElementById("sm-modal");
  const titleEl = document.getElementById("sm-modal-title");
  const bodyEl = document.getElementById("sm-modal-body");
  const footerEl = document.getElementById("sm-modal-footer");
  if (!dialog || !titleEl || !bodyEl || !footerEl)
    return null;
  titleEl.textContent = opts.title;
  bodyEl.innerHTML = opts.bodyHtml;
  if (opts.footerHtml) {
    footerEl.innerHTML = opts.footerHtml;
    footerEl.hidden = false;
  } else {
    footerEl.innerHTML = "";
    footerEl.hidden = true;
  }
  if (!dialog.open)
    dialog.showModal();
  opts.onMount?.(dialog);
  return dialog;
}
function closeModal() {
  const dialog = document.getElementById("sm-modal");
  if (dialog?.open)
    dialog.close();
}
function wireModalChrome() {
  const dialog = document.getElementById("sm-modal");
  if (!dialog)
    return;
  document.getElementById("sm-modal-close")?.addEventListener("click", closeModal);
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog)
      closeModal();
  });
}

// src/ui/memoryEvents.ts
function openL2Modal(deps, existing) {
  const isEdit = Boolean(existing);
  openModal({
    title: isEdit ? `Edit L2 Fix #${existing.id}` : "Add L2 Fix Pattern",
    bodyHtml: `
      <form id="l2-modal-form" class="sm-form-stack">
        <div class="sm-form-grid-2">
          <div class="sm-field"><label for="l2-scope">Scope</label><input id="l2-scope" class="pp-input" value="${esc4(existing?.scope ?? "global")}" placeholder="global or /repo/path"></div>
          <div class="sm-field"><label for="l2-sig">Signature</label><input id="l2-sig" class="pp-input" value="${esc4(existing?.signature ?? "")}" placeholder="Error pattern or file glob" required></div>
        </div>
        <div class="sm-field"><label for="l2-cause">Root Cause</label><input id="l2-cause" class="pp-input" value="${esc4(existing?.root_cause ?? "")}" placeholder="What broke (1 line)" required></div>
        <div class="sm-field"><label for="l2-fix">Resolution</label><input id="l2-fix" class="pp-input" value="${esc4(existing?.resolution ?? "")}" placeholder="How to fix it (1 line)" required></div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="pp-button sm-btn-xs" data-modal-cancel>Cancel</button>
      <button type="submit" form="l2-modal-form" class="pp-button sm-btn-xs" data-variant="primary">${isEdit ? "Update Fix" : "Save Fix"}</button>
    `,
    onMount: (dialog) => {
      dialog.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
      dialog.querySelector("#l2-sig")?.focus();
      dialog.querySelector("#l2-modal-form")?.addEventListener("submit", (e) => {
        e.preventDefault();
        const payload = {
          ...existing ? { id: existing.id } : {},
          scope: dialog.querySelector("#l2-scope").value,
          signature: dialog.querySelector("#l2-sig").value,
          root_cause: dialog.querySelector("#l2-cause").value,
          resolution: dialog.querySelector("#l2-fix").value
        };
        closeModal();
        deps.runAction("Saving L2 fix…", async () => {
          await deps.backendCall("memory.l2_upsert", payload);
        }, isEdit ? "L2 fix updated" : "L2 fix saved");
      });
    }
  });
}
function openL3NewModal(deps) {
  const maxTok = deps.state.l3.max_tokens || 400;
  const activeContent = deps.state.l3.versions.find((v) => v.is_active === 1)?.content ?? "";
  const estTok = deps.estimateTokens(activeContent);
  const pct = Math.min(100, Math.round(estTok / maxTok * 100));
  const meterClass = estTok > maxTok ? "sm-progress-danger" : estTok > maxTok * 0.85 ? "sm-progress-warn" : "";
  openModal({
    title: `New L3 System Prompt (Cap: ${maxTok} tok)`,
    bodyHtml: `
      <form id="l3-modal-form" class="sm-form-stack">
        <div class="sm-field">
          <label for="l3-content">Distilled System Prompt Rules</label>
          <textarea id="l3-content" class="pp-input" rows="10">${esc4(activeContent)}</textarea>
          <div class="sm-token-meter">
            <div class="sm-token-meter-head">
              <span>Estimated token budget</span>
              <span id="l3-modal-token-count" class="pp-num">${estTok} / ${maxTok} tok</span>
            </div>
            <div id="l3-modal-token-meter" class="pp-progress ${meterClass}">
              <div id="l3-modal-token-bar" class="pp-progress-bar" style="width: ${pct}%"></div>
            </div>
          </div>
        </div>
        <div class="sm-field">
          <label for="l3-note">Version Note</label>
          <input id="l3-note" class="pp-input" placeholder="e.g. Promoted #1, #2">
        </div>
      </form>
    `,
    footerHtml: `
      <button type="button" class="pp-button sm-btn-xs" data-modal-cancel>Cancel</button>
      <button type="submit" form="l3-modal-form" class="pp-button sm-btn-xs" data-variant="primary">Save &amp; Activate</button>
    `,
    onMount: (dialog) => {
      dialog.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
      dialog.querySelector("#l3-content")?.addEventListener("input", (e) => {
        const est = deps.estimateTokens(e.target.value);
        const countEl = dialog.querySelector("#l3-modal-token-count");
        if (countEl)
          countEl.textContent = `${est} / ${maxTok} tok`;
        const barEl = dialog.querySelector("#l3-modal-token-bar");
        if (barEl)
          barEl.style.width = `${Math.min(100, Math.round(est / maxTok * 100))}%`;
        const meterEl = dialog.querySelector("#l3-modal-token-meter");
        if (meterEl) {
          meterEl.classList.toggle("sm-progress-danger", est > maxTok);
          meterEl.classList.toggle("sm-progress-warn", est <= maxTok && est > maxTok * 0.85);
        }
      });
      dialog.querySelector("#l3-modal-form")?.addEventListener("submit", (e) => {
        e.preventDefault();
        const content = dialog.querySelector("#l3-content").value;
        const note = dialog.querySelector("#l3-note").value;
        closeModal();
        deps.runAction("Promoting new L3 version…", async () => {
          await deps.backendCall("memory.l3_promote", { content, note });
        }, "L3 version activated");
      });
    }
  });
}
function bindMemoryAndHistoryEvents(deps) {
  const { state, runAction, backendCall, render } = deps;
  document.querySelectorAll("[data-l1-view]").forEach((btn) => btn.addEventListener("click", () => {
    const s = state.l1.find((item) => item.id === btn.dataset.l1View);
    if (!s)
      return;
    openModal({
      title: `Session ${s.id.slice(0, 8)} · ${s.status}`,
      bodyHtml: `
          <div class="sm-muted-xs">${esc4(s.task)}</div>
          ${s.last_error ? `<pre class="sm-pre sm-preview-err">${esc4(s.last_error)}</pre>` : ""}
          ${s.last_diff ? `<div class="sm-field"><label>Diff</label><pre class="sm-pre">${esc4(s.last_diff)}</pre></div>` : ""}
          ${s.last_verify_output ? `<div class="sm-field"><label>Verify Output</label><pre class="sm-pre">${esc4(s.last_verify_output)}</pre></div>` : ""}
        `,
      footerHtml: `<span></span><button type="button" class="pp-button sm-btn-xs" data-modal-cancel>Close</button>`,
      onMount: (d) => d.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal)
    });
  }));
  document.querySelectorAll("[data-l2-new]").forEach((btn) => btn.addEventListener("click", () => openL2Modal(deps)));
  document.querySelectorAll("[data-l2-edit]").forEach((btn) => btn.addEventListener("click", () => {
    const entry = state.l2.entries.find((m) => m.id === Number(btn.dataset.l2Edit));
    if (entry)
      openL2Modal(deps, entry);
  }));
  document.querySelectorAll("[data-l2-toggle]").forEach((btn) => btn.addEventListener("click", () => {
    runAction("Updating L2 entry…", async () => {
      await backendCall("memory.l2_toggle", { id: Number(btn.dataset.l2Toggle), enabled: btn.dataset.enabled === "1" });
    });
  }));
  document.querySelectorAll("[data-l2-del]").forEach((btn) => btn.addEventListener("click", () => {
    runAction("Deleting L2 entry…", async () => {
      await backendCall("memory.l2_delete", { id: Number(btn.dataset.l2Del) });
    });
  }));
  document.querySelectorAll("[data-l3-new]").forEach((btn) => btn.addEventListener("click", () => openL3NewModal(deps)));
  document.querySelectorAll("[data-l3-view]").forEach((btn) => btn.addEventListener("click", () => {
    const v = state.l3.versions.find((item) => item.version === Number(btn.dataset.l3View));
    if (!v)
      return;
    openModal({
      title: `L3 Prompt v${v.version}${v.is_active ? " (Active)" : ""}`,
      bodyHtml: `
          <div class="sm-actions"><span class="sm-mono sm-muted-xs">${esc4(v.scope || "global")}</span><span class="pp-badge">${v.token_count} tok</span><span class="sm-muted-xs">${esc4(v.note || "")}</span></div>
          <pre class="sm-pre">${esc4(v.content)}</pre>
        `,
      footerHtml: `<span></span><button type="button" class="pp-button sm-btn-xs" data-modal-cancel>Close</button>`,
      onMount: (d) => d.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal)
    });
  }));
  document.querySelectorAll("[data-l3-activate]").forEach((btn) => btn.addEventListener("click", () => {
    runAction("Activating L3 version…", async () => {
      await backendCall("memory.l3_activate", { version: Number(btn.dataset.l3Activate) });
    });
  }));
  document.querySelectorAll("[data-l3-del]").forEach((btn) => btn.addEventListener("click", () => {
    runAction("Deleting L3 version…", async () => {
      await backendCall("memory.l3_delete", { version: Number(btn.dataset.l3Del) });
    });
  }));
  document.querySelectorAll("[data-memory-tab]").forEach((btn) => btn.addEventListener("click", () => {
    state.memoryTab = btn.dataset.memoryTab;
    render();
  }));
  document.getElementById("history-filter")?.addEventListener("change", (e) => {
    state.historyFilter = e.target.value;
    runAction("Filtering history…", async () => {});
  });
  document.getElementById("btn-clear-history")?.addEventListener("click", () => {
    runAction("Clearing history…", async () => {
      await backendCall("history.clear");
    });
  });
  document.querySelectorAll("[data-history-view]").forEach((btn) => btn.addEventListener("click", () => {
    const h = state.history.find((item) => item.id === btn.dataset.historyView);
    if (!h)
      return;
    openModal({
      title: `${h.tool} · ${h.status}`,
      bodyHtml: `
          <div class="sm-actions"><span class="sm-mono sm-muted-xs">${esc4(h.model)}</span><span class="pp-badge">${h.input_tokens}/${h.output_tokens} tok</span><span class="pp-badge">${Math.round(h.latency_ms)} ms</span></div>
          ${h.request_preview ? `<div class="sm-field"><label>Request Preview</label><pre class="sm-pre">${esc4(h.request_preview)}</pre></div>` : ""}
          ${h.error_message ? `<div class="sm-field"><label>Error</label><pre class="sm-pre sm-preview-err">${esc4(h.error_message)}</pre></div>` : ""}
          ${h.response_preview ? `<div class="sm-field"><label>Response Preview</label><pre class="sm-pre">${esc4(h.response_preview)}</pre></div>` : ""}
        `,
      footerHtml: `<span></span><button type="button" class="pp-button sm-btn-xs" data-modal-cancel>Close</button>`,
      onMount: (d) => d.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal)
    });
  }));
}

// src/ui/surfaceModals.ts
function wireCopyButtons(toast, root = document) {
  root.querySelectorAll("[data-copy-text]").forEach((btn) => btn.addEventListener("click", async () => {
    const text = btn.dataset.copyText ?? "";
    if (!text)
      return;
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied to clipboard", "success");
    } catch {
      toast("Clipboard unavailable", "error");
    }
  }));
}
function openAuthModal(deps) {
  deps.setActiveModal({ type: "none" });
  openModal({
    title: "API Key & Auth",
    bodyHtml: renderAuthModalBody(deps.state),
    footerHtml: `
      <div class="sm-actions">
        <button id="btn-clear-key" type="button" class="pp-button sm-btn-xs" data-variant="danger">Clear</button>
        <button id="btn-test-key" type="button" class="pp-button sm-btn-xs">Test</button>
      </div>
      <div class="sm-actions">
        <button type="button" class="pp-button sm-btn-xs" data-modal-cancel>Close</button>
        <button id="btn-save-key" type="button" class="pp-button sm-btn-xs" data-variant="primary">Save Key</button>
      </div>
    `,
    onMount: (dialog) => {
      wireCopyButtons(deps.toast, dialog);
      dialog.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
      dialog.querySelector("#btn-toggle-key")?.addEventListener("click", () => {
        const input = dialog.querySelector("#api-key-input");
        const btn = dialog.querySelector("#btn-toggle-key");
        if (!input || !btn)
          return;
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        btn.setAttribute("aria-pressed", show ? "true" : "false");
        btn.setAttribute("title", show ? "Hide API key" : "Show API key");
      });
      dialog.querySelector("#btn-save-key")?.addEventListener("click", () => {
        const key = dialog.querySelector("#api-key-input")?.value.trim() ?? "";
        if (!key)
          return;
        closeModal();
        deps.runAction("Saving API key…", async () => {
          await deps.client().backend("auth.save", { api_key: key });
        }, "API key saved");
      });
      dialog.querySelector("#btn-test-key")?.addEventListener("click", () => {
        deps.runAction("Testing Synthetic connection…", async () => {
          await deps.client().backend("auth.test");
        }, "Connection OK");
      });
      dialog.querySelector("#btn-clear-key")?.addEventListener("click", () => {
        closeModal();
        deps.runAction("Clearing stored API key…", async () => {
          await deps.client().backend("auth.clear");
        }, "API key cleared");
      });
      dialog.querySelector("#api-key-input")?.focus();
    }
  });
}
function openClientModal(deps, clientId) {
  const c = deps.state.clients.find((item) => item.id === clientId);
  if (!c)
    return;
  deps.setActiveModal({ type: "client", id: clientId });
  const needsBoth = !c.connected && !c.skill_installed;
  openModal({
    title: c.name,
    bodyHtml: renderClientModalBody(c),
    footerHtml: `
      <div class="sm-actions">
        ${c.connected ? `<button type="button" class="pp-button sm-btn-xs" data-variant="danger" data-client-disconnect="${c.id}">Disconnect</button>` : ""}
      </div>
      <div class="sm-actions">
        ${needsBoth ? `<button type="button" class="pp-button sm-btn-xs" data-client-connect="${c.id}">Connect Only</button>
               <button type="button" class="pp-button sm-btn-xs" data-variant="primary" data-client-both="${c.id}">Connect &amp; Install Skill</button>` : `<button type="button" class="pp-button sm-btn-xs" data-client-skill="${c.id}">${c.skill_installed ? "Update Skill" : "Install Skill"}</button>
               <button type="button" class="pp-button sm-btn-xs" data-variant="primary" data-client-connect="${c.id}">${c.connected ? "Reconnect" : "Connect"}</button>`}
      </div>
    `,
    onMount: (dialog) => {
      wireCopyButtons(deps.toast, dialog);
      wireConnectActions({ client: deps.client, runAction: deps.runAction, toast: deps.toast }, dialog);
      dialog.querySelector("[data-client-both]")?.addEventListener("click", () => {
        deps.runAction("Connecting MCP & installing skill…", async () => {
          await deps.client().backend("clients.connect", { id: c.id });
          await deps.client().backend("clients.install_skill", { id: c.id });
        }, `${c.name} connected & skill installed`);
      });
    }
  });
}
function openProcessesModal(deps) {
  deps.setActiveModal({ type: "processes" });
  openModal({
    title: "Running Surface Processes",
    bodyHtml: renderProcessesModalBody(deps.state.processes ?? null),
    footerHtml: `
      <button type="button" class="pp-button sm-btn-xs" data-modal-cancel>Close</button>
      <button type="button" class="pp-button sm-btn-xs" data-variant="primary" data-restart-mcp>Restart MCP servers</button>
    `,
    onMount: (dialog) => {
      dialog.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
      wireConnectActions({ client: deps.client, runAction: deps.runAction, toast: deps.toast }, dialog);
    }
  });
}

// main.ts
var state = {
  tab: (typeof document !== "undefined" && document.body?.dataset?.initialTab) || new URLSearchParams(location.search).get("tab") || "overview",
  memoryTab: "l3",
  auth: null,
  quota: null,
  models: null,
  config: null,
  clients: [],
  processes: null,
  tasks: [],
  stats: null,
  l1: [],
  l2: { entries: [], promotion_candidates: [] },
  l3: { versions: [], max_tokens: 400 },
  history: [],
  historyFilter: "all",
  autoRefreshQuota: false,
  playgroundOutput: "",
  testResult: null
};
var client = null;
var autoTimer = null;
var toastTimer = null;
var activeModal = { type: "none" };
var modalDeps = {
  state,
  client: () => client,
  runAction,
  toast: showToast,
  setActiveModal: (kind) => {
    activeModal = kind;
  }
};
function setStatus(text, stateOrError = false) {
  const mode = typeof stateOrError === "boolean" ? stateOrError ? "error" : "ok" : stateOrError;
  const el = document.getElementById("host-status");
  if (el) {
    el.textContent = text;
    el.dataset.state = mode === "error" ? "error" : "ok";
  }
  const dot = document.getElementById("host-status-dot");
  if (dot)
    dot.dataset.state = mode;
}
function showToast(message, tone = "info") {
  const toast = document.getElementById("sm-toast");
  if (!toast)
    return;
  toast.textContent = message;
  toast.dataset.tone = tone;
  toast.hidden = false;
  if (toastTimer)
    clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2400);
}
function paintVersion() {
  const badge = document.getElementById("app-version");
  if (badge)
    badge.textContent = `v${SURFACE_VERSION}`;
  const footer = document.getElementById("footer-version");
  if (footer)
    footer.textContent = `v${SURFACE_VERSION}`;
}
function showBanner(message) {
  const banner = document.getElementById("host-banner");
  if (!banner)
    return;
  banner.textContent = message;
  banner.hidden = !message;
}
paintVersion();
function renderHeader() {
  for (const btn of document.querySelectorAll("[data-tab]")) {
    btn.setAttribute("aria-selected", btn.dataset.tab === state.tab ? "true" : "false");
  }
  const quotaPill = document.getElementById("header-quota-pill");
  if (quotaPill) {
    const weekly = state.quota?.value?.weekly?.percent_remaining;
    if (weekly != null) {
      quotaPill.textContent = `${weekly}%`;
      quotaPill.hidden = false;
      quotaPill.dataset.tone = weekly <= 10 ? "danger" : weekly <= 25 ? "warning" : "success";
    } else {
      quotaPill.hidden = true;
    }
  }
  const compound = document.getElementById("header-model-compound");
  const headerModel = document.getElementById("header-model-pill");
  const headerEffort = document.getElementById("header-effort-pill");
  if (compound && headerModel && headerEffort) {
    const m = state.config?.model;
    const eff = state.config?.reasoning_effort;
    if (m) {
      headerModel.textContent = m;
      headerEffort.textContent = eff ?? "medium";
      compound.title = `${m} · reasoning: ${eff ?? "medium"}`;
      compound.hidden = false;
    } else {
      compound.hidden = true;
    }
  }
  const keyDot = document.getElementById("header-key-dot");
  if (keyDot)
    keyDot.dataset.state = state.auth?.configured ? "ok" : "missing";
  const connectMeta = document.querySelector('[data-tab-meta="connect"]');
  if (connectMeta) {
    if (state.clients.length > 0) {
      connectMeta.textContent = `${state.clients.filter((c) => c.connected).length}/${state.clients.length}`;
      connectMeta.hidden = false;
    } else {
      connectMeta.hidden = true;
    }
  }
  const memoryMeta = document.querySelector('[data-tab-meta="memory"]');
  if (memoryMeta)
    memoryMeta.hidden = state.l2.promotion_candidates.length === 0;
  const historyMeta = document.querySelector('[data-tab-meta="history"]');
  if (historyMeta) {
    const total = state.stats?.total_calls ?? 0;
    historyMeta.textContent = String(total);
    historyMeta.hidden = total <= 0;
  }
}
function render() {
  renderHeader();
  const panels = {
    overview: ["tab-overview", () => renderOverview(state)],
    connect: ["tab-connect", () => renderConnect(state)],
    memory: ["tab-memory", () => renderMemory(state)],
    history: ["tab-history", () => renderHistory(state)]
  };
  for (const [key, [elId, fn]] of Object.entries(panels)) {
    const el = document.getElementById(elId);
    if (!el)
      continue;
    const isActive = key === state.tab;
    el.hidden = !isActive;
    if (isActive)
      el.innerHTML = fn();
  }
  wireHandlers();
  const modal = document.getElementById("sm-modal");
  if (modal?.open) {
    if (activeModal.type === "client")
      openClientModal(modalDeps, activeModal.id);
    else if (activeModal.type === "processes")
      openProcessesModal(modalDeps);
  }
}
async function refreshProcesses() {
  if (!client)
    return;
  try {
    const processes = await client.backend("process.status");
    state.processes = processes;
    render();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showToast(`Failed to refresh processes: ${msg}`, "error");
  }
}
async function loadAll() {
  if (!client)
    return;
  const [auth, quota, models, config, clients, processes, tasks, stats, l1, l2, l3, history] = await Promise.all([
    client.backend("auth.status"),
    client.backend("quota.get"),
    client.backend("models.list"),
    client.backend("config.get"),
    client.backend("clients.status"),
    client.backend("process.status"),
    client.backend("tasks.running"),
    client.backend("stats.summary"),
    client.backend("memory.l1_list"),
    client.backend("memory.l2_list"),
    client.backend("memory.l3_list"),
    client.backend("history.list", { limit: 60, tool: state.historyFilter })
  ]);
  Object.assign(state, { auth, quota, models, config, clients, processes, tasks: tasks.jobs, stats, l1, l2, l3, history });
  render();
}
async function runAction(label, fn, successToast) {
  if (!client) {
    showBanner("Ponpoko Host bridge is not connected (standalone preview).");
    setStatus("Standalone preview", "error");
    return;
  }
  showBanner("");
  setStatus(label, "busy");
  try {
    await fn();
    await loadAll();
    setStatus("Ready", "ok");
    if (successToast)
      showToast(successToast, "success");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setStatus(msg, "error");
    showBanner(msg);
  }
}
function markSettingsDirty() {
  const btn = document.getElementById("btn-save-settings");
  if (!btn || btn.dataset.dirty === "true")
    return;
  btn.dataset.dirty = "true";
  btn.innerHTML = `<span class="sm-dirty-dot" aria-hidden="true"></span> Save Settings`;
}
function wireHandlers() {
  wireCopyButtons(showToast, document);
  document.querySelectorAll("[data-open-auth-modal]").forEach((el) => el.addEventListener("click", () => openAuthModal(modalDeps)));
  document.querySelectorAll("[data-client-open]").forEach((el) => el.addEventListener("click", () => {
    if (el.dataset.clientOpen)
      openClientModal(modalDeps, el.dataset.clientOpen);
  }));
  document.querySelectorAll("[data-open-processes-modal]").forEach((el) => el.addEventListener("click", () => {
    openProcessesModal(modalDeps);
    refreshProcesses();
  }));
  document.querySelectorAll("[data-jump-tab]").forEach((el) => el.addEventListener("click", () => {
    const target = el.dataset.jumpTab;
    if (!target)
      return;
    state.tab = target;
    render();
  }));
  document.getElementById("btn-refresh-quota")?.addEventListener("click", () => {
    runAction("Refreshing quota…", async () => {
      await client.backend("quota.refresh");
    });
  });
  document.getElementById("chk-auto-quota")?.addEventListener("change", (e) => {
    state.autoRefreshQuota = e.target.checked;
    if (autoTimer) {
      clearInterval(autoTimer);
      autoTimer = null;
    }
    if (state.autoRefreshQuota) {
      autoTimer = setInterval(() => {
        runAction("Auto-refreshing quota…", async () => {
          await client.backend("quota.refresh");
        });
      }, 60000);
    }
  });
  document.getElementById("btn-refresh-models")?.addEventListener("click", (e) => {
    const btn = e.currentTarget;
    btn.setAttribute("aria-busy", "true");
    runAction("Refreshing model catalog…", async () => {
      await client.backend("models.refresh");
    }, "Models refreshed").finally(() => btn.removeAttribute("aria-busy"));
  });
  document.getElementById("btn-reset-recommended")?.addEventListener("click", () => {
    runAction("Applying recommended settings…", async () => {
      await client.backend("config.set", {
        model: DEFAULT_MODEL,
        max_output_tokens: DEFAULT_OUTPUT_TOKENS,
        reasoning_effort: "medium"
      });
    }, "Recommended settings applied");
  });
  document.querySelectorAll("[data-autosave]").forEach((sel) => sel.addEventListener("change", () => {
    const key = sel.dataset.autosave;
    runAction("Saving…", async () => {
      await client.backend("config.set", { [key]: sel.value });
    }, "Saved");
  }));
  document.querySelectorAll("[data-autosave-bool]").forEach((chk) => chk.addEventListener("change", () => {
    const key = chk.dataset.autosaveBool;
    const checked = chk.checked;
    runAction("Saving…", async () => {
      await client.backend("config.set", { [key]: checked });
    }, key === "agent_enabled" ? checked ? "Coding workers enabled" : "Coding workers disabled" : "Saved");
  }));
  for (const id of ["cfg-max-output", "cfg-l2-thresh", "cfg-l3-cap", "cfg-worker-model", "cfg-fallback-model", "cfg-review-model", "cfg-audit-model"]) {
    document.getElementById(id)?.addEventListener("input", markSettingsDirty);
    document.getElementById(id)?.addEventListener("change", markSettingsDirty);
  }
  wireTaskActions({ client: () => client, runAction });
  document.getElementById("config-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    runAction("Saving settings…", async () => {
      await client.backend("config.set", {
        model: document.getElementById("cfg-model").value,
        max_output_tokens: Number(document.getElementById("cfg-max-output").value),
        reasoning_effort: document.getElementById("cfg-reasoning-effort").value,
        l2_promotion_threshold: Number(document.getElementById("cfg-l2-thresh").value),
        l3_max_tokens: Number(document.getElementById("cfg-l3-cap").value),
        worker_model: document.getElementById("cfg-worker-model")?.value ?? "",
        fallback_model: document.getElementById("cfg-fallback-model")?.value ?? "",
        review_model: document.getElementById("cfg-review-model")?.value ?? "",
        audit_model: document.getElementById("cfg-audit-model")?.value ?? "",
        block_fast_mode: document.getElementById("cfg-block-fast").checked,
        allow_infinite_mode: document.getElementById("cfg-allow-infinite").checked,
        agent_enabled: document.getElementById("cfg-agent-enabled").checked
      });
    }, "Settings saved");
  });
  document.getElementById("btn-pg-run")?.addEventListener("click", () => {
    const selectedModel = document.getElementById("cfg-model")?.value || state.config?.model || DEFAULT_MODEL;
    const selectedEffort = document.getElementById("cfg-reasoning-effort")?.value || state.config?.reasoning_effort || "medium";
    runAction(`Testing ${selectedModel}…`, async () => {
      try {
        const res = await client.backend("playground.run", {
          prompt: 'Reply with just "OK".',
          model: selectedModel,
          reasoning_effort: selectedEffort,
          max_tokens: 32
        });
        state.testResult = {
          ok: true,
          model: res.model,
          effort: selectedEffort,
          first_token_ms: res.first_token_ms,
          latency_ms: res.latency_ms,
          input_tokens: res.usage.input_tokens,
          output_tokens: res.usage.output_tokens,
          reasoning_tokens: res.usage.reasoning_tokens,
          content: res.content.trim()
        };
      } catch (err) {
        state.testResult = {
          ok: false,
          model: selectedModel,
          effort: selectedEffort,
          first_token_ms: 0,
          latency_ms: 0,
          input_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
          content: "",
          error: err instanceof Error ? err.message : String(err)
        };
        throw err;
      }
    }, "Model test OK");
  });
  document.getElementById("btn-pg-clear")?.addEventListener("click", () => {
    state.testResult = null;
    render();
  });
  wireConnectActions({ client: () => client, runAction, toast: showToast });
  document.querySelectorAll("[data-l1-close]").forEach((btn) => btn.addEventListener("click", () => {
    runAction("Closing session…", async () => {
      await client.backend("memory.l1_close", { id: btn.dataset.l1Close, cleanup_worktree: true });
    });
  }));
  document.querySelectorAll("[data-l1-del]").forEach((btn) => btn.addEventListener("click", () => {
    runAction("Deleting L1 session…", async () => {
      await client.backend("memory.l1_delete", { id: btn.dataset.l1Del });
    });
  }));
  bindMemoryAndHistoryEvents({
    state,
    estimateTokens,
    runAction,
    backendCall: (method, params) => client.backend(method, params),
    render
  });
}
async function boot() {
  wireModalChrome();
  document.getElementById("sm-modal")?.addEventListener("close", () => {
    activeModal = { type: "none" };
  });
  document.querySelectorAll("[data-tab]").forEach((btn) => btn.addEventListener("click", () => {
    state.tab = btn.dataset.tab;
    render();
  }));
  const hosted = window.parent !== window && new URLSearchParams(location.search).has("view");
  if (!hosted) {
    setStatus("Standalone preview (no Ponpoko Host bridge)");
    document.documentElement.dataset.ppReady = "true";
    render();
    return;
  }
  client = createSurfaceClient();
  const unbindTheme = bindSurfaceTheme(client);
  addEventListener("pagehide", () => {
    if (autoTimer)
      clearInterval(autoTimer);
    unbindTheme();
    client?.dispose();
  }, { once: true });
  try {
    await client.ready();
    await loadAll();
    setStatus("Ready");
    document.documentElement.dataset.ppReady = "true";
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to connect to Ponpoko Host.";
    setStatus(msg, true);
    showBanner(msg);
    document.documentElement.dataset.ppReady = "error";
  }
}
boot();
