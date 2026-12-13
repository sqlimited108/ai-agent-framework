import { zodToJsonSchema } from 'zod-to-json-schema';
import type { z } from 'zod';
import type { ToolSpec } from '../types.js';

/** JSON Schema for a tool's zod input, in the plain object form vendor APIs expect. */
export function toolJsonSchema(spec: ToolSpec): Record<string, unknown> {
  const schema = zodToJsonSchema(spec.input as z.ZodType, { target: 'jsonSchema7', $refStrategy: 'none' }) as Record<
    string,
    unknown
  >;
  delete schema.$schema;
  return schema.type === 'object' ? schema : { type: 'object', properties: {}, ...schema };
}

/** Text for any turn payload: strings pass through, everything else becomes JSON. */
export function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2) ?? 'null';
}

/**
 * Interprets a model's final text. A JSON object or array (optionally inside a ```json fence)
 * is parsed so schema auditors can check it; anything else stays a string.
 */
export function parseFinalText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced ? fenced[1]! : trimmed;
  if (body.startsWith('{') || body.startsWith('[')) {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      return text;
    }
  }
  return text;
}
