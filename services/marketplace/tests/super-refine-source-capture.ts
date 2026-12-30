import { z } from 'zod';

// zod installs the schema methods as lazy getters that bind the implementation to the instance and
// materialize it as an own property on first read, and a `.superRefine` closure is wrapped before
// it is stored, so its source is unreachable through the schema definition. This module must be
// imported before the contract schemas are built: it wraps the superRefine getter and records each
// closure's source, keyed by the schema the call returns, so the snapshot inventory can record it
// like a `.refine` predicate. Only the first superRefine call on an instance is captured — a later
// call on the same instance reads the materialized own property — but every contract site calls it
// once on a fresh schema, and a site the patch misses fails the contract test's coverage
// assertions instead of passing silently.
const sources = new WeakMap<z.ZodType, string>();

type SuperRefineMethod = z.ZodType['superRefine'];

function capture(refined: z.ZodType, fn: unknown): z.ZodType {
  sources.set(refined, String(fn));
  return refined;
}

function patchPrototype(prototype: object): void {
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'superRefine');
  if (descriptor === undefined) return;
  if (typeof descriptor.get === 'function') {
    const originalGet = descriptor.get;
    Object.defineProperty(prototype, 'superRefine', {
      ...descriptor,
      get(this: z.ZodType) {
        const bound = originalGet.call(this) as SuperRefineMethod;
        return (...args: Parameters<SuperRefineMethod>): z.ZodType => {
          const [fn] = args;
          return capture(bound(...args), fn);
        };
      },
    });
  } else if (typeof descriptor.value === 'function') {
    const original = descriptor.value as SuperRefineMethod;
    Object.defineProperty(prototype, 'superRefine', {
      ...descriptor,
      value(this: z.ZodType, ...args: Parameters<SuperRefineMethod>): z.ZodType {
        const [fn] = args;
        return capture(original.apply(this, args), fn);
      },
    });
  }
}

const samples: z.ZodType[] = [
  z.object({}),
  z.string(),
  z.number(),
  z.boolean(),
  z.literal(''),
  z.enum(['a']),
  z.array(z.string()),
  z.union([z.string(), z.number()]),
  z.string().optional(),
  z.string().nullable(),
  z.string().default(''),
  z.string().catch(''),
];

for (const sample of samples) {
  patchPrototype(Object.getPrototypeOf(sample) as object);
}

export function capturedSuperRefineSource(schema: z.ZodType): string | undefined {
  return sources.get(schema);
}
