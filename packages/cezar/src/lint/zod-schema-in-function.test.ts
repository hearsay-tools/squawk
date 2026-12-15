import { ruleCases } from './ast-rule.testkit.ts';
import { zodSchemaInFunction } from './zod-schema-in-function.ts';

const zod = "import { z } from 'zod';\n";
const plugin = "import { z, type UiEvent } from '@hearsay-tools/squawk/plugin';\n";

ruleCases(zodSchemaInFunction, {
  file: 'packages/cezar/src/core/acp/events.ts',
  valid: [
    `${zod}const schema = z.object({ id: z.union([z.string(), z.number()]) });\nexport function f(v: unknown) { return schema.parse(v); }`,
    `${plugin}const schema = z.string().min(1);\nexport const f = (v: unknown) => schema.safeParse(v).success;`,
    `${zod}const date = z.coerce.date();\nclass B { static accessor schema = z.string(); }`,
    `${zod}class A { static schema = z.string(); parse(v: unknown) { return A.schema.parse(v); } }`,
    `${zod}export function f(error: unknown) { return error instanceof z.ZodError ? z.prettifyError(error) : ''; }`,
    `${zod}const schema = z.string();\nexport function f(v: unknown) { return z.safeParse(schema, v).success && z.parse(schema, v) === z.decode(schema, v); }`,
    `${zod}const schema = z.object({});\nexport function f() { z.config({ jitless: true }); return z.toJSONSchema(schema); }`,
    `${plugin}const schema = z.string();\nexport function f(v: unknown) { return z.safeParseAsync(schema, v); }`,
    `${zod}export function f(v: string) { return z.regexes.uuid().test(v); }`,
    `${zod}type T = z.infer<typeof schema>; const schema = z.object({});`,
    "import { z } from './local.ts';\nexport function f(v: unknown) { return z.object({}).parse(v); }",
    "const z = { object: (v: object) => v };\nexport function f() { return z.object({}); }",
  ],
  invalid: [
    `${zod}export function f(v: unknown) { return z.object({ type: z.string() }).parse(v); }`,
    `${plugin}export const f = (v: unknown) => z.union([z.string(), z.number()]).parse(v);`,
    `${zod}class A { m(v: unknown) { return z.array(z.object({ status: z.unknown() })).parse(v); } }`,
    `${zod}class A { schema = z.string(); }`,
    "import { z as zod } from 'zod';\nexport function f(v: unknown) { return zod.string().min(1).parse(v); }",
    "import * as zod from 'zod';\nexport function f(v: unknown) { return zod.string().parse(v); }",
    `${zod}export function f(v: unknown) { return z.coerce.number().parse(v); }`,
    `${plugin}export const f = (v: unknown) => z.iso.date().safeParse(v).success;`,
    `export function f(v: unknown) { return z.object({ id: z.string() }).parse(v); }\n${zod}`,
    `${zod}export function f(json: object) { return z.fromJSONSchema(json); }`,
    `${zod}const base = z.string();\nexport function f() { return z.exactOptional(base); }`,
    `${zod}class A { accessor schema = z.string(); }`,
    { code: `${zod}export function f(v: unknown) { z.string().parse(v); return z.number().parse(v); }`, errors: 2 },
  ],
});
