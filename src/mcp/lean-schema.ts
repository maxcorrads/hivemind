import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** Keywords whose value maps names to schemas: their keys are field names, never keywords. */
const NAME_MAPS = new Set(["properties", "patternProperties", "definitions", "$defs"]);
/** Keywords whose value is data, not a schema. */
const DATA = new Set(["enum", "const", "default", "examples"]);

/**
 * A bound on an integer that only says "a safe integer": zod adds it to every `.int()`, and it limits nothing a model
 * would send. On any other schema (a `number`) the same value is a bound someone chose, and it stays.
 */
const safeBound = (node: object, key: string, value: unknown) => "type" in node && node.type === "integer" &&
  ((key === "maximum" && value === Number.MAX_SAFE_INTEGER) || (key === "minimum" && value === Number.MIN_SAFE_INTEGER));
/** `additionalProperties: {}` (or `true`) allows any extra field, which is what leaving it out means. */
const allowsAnything = (key: string, value: unknown) => key === "additionalProperties" &&
  (value === true || (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0));

/**
 * A JSON Schema without the keywords that tell a model nothing it needs to form a call (docs/agent-connection.md,
 * "Size of the tool list"): `$schema`, the dialect; a `pattern` next to a `format`, since zod spells the regex of
 * every UUID out beside `format: "uuid"`; the safe-integer bounds (±2^53 - 1) zod puts on every integer; and an
 * `additionalProperties` that allows anything, as a loose zod object has. Everything else stays,
 * `additionalProperties: false`, a `pattern` on its own and any other bound included. The input is not changed.
 * Validation is not affected: the server's zod schemas check every call.
 */
export function leanSchema(node: unknown, nameMap = false): unknown {
  if (Array.isArray(node)) return node.map(item => leanSchema(item));
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (nameMap) { out[key] = leanSchema(value); continue; }
    if (key === "$schema" || (key === "pattern" && "format" in node) || safeBound(node, key, value) || allowsAnything(key, value)) continue;
    out[key] = DATA.has(key) ? value : leanSchema(value, NAME_MAPS.has(key));
  }
  return out;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A `tools/list` result with every tool's input schema made lean; any other message as it is. The answer is known by
 * its shape, a `result.tools` list of named tools, which no other MCP result has.
 */
export function leanToolList(message: JSONRPCMessage): JSONRPCMessage {
  if (!("result" in message)) return message;
  const result: unknown = message.result;
  if (!isRecord(result)) return message;
  const tools: unknown = result.tools;
  if (!Array.isArray(tools)) return message;
  const listed: unknown[] = tools;
  const named = listed.filter((tool): tool is Record<string, unknown> =>
    isRecord(tool) && typeof tool.name === "string" && isRecord(tool.inputSchema));
  if (named.length !== listed.length) return message;
  const lean = named.map(tool => ({ ...tool, inputSchema: leanSchema(tool.inputSchema) }));
  return { ...message, result: { ...result, tools: lean } } as JSONRPCMessage;
}
