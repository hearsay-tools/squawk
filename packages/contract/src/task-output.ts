import { z } from 'zod';

export const OUTPUT_LINES_MAX = 3;
export const OUTPUT_LINE_MAX = 160;

/** The latest agent output at a turn boundary. Reasoning advances the clock without a line. */
export const lastOutputSchema = z.strictObject({
  at: z.iso.datetime(),
  lines: z.array(z.string().max(OUTPUT_LINE_MAX).regex(/^[^\r\n\u2028\u2029]*$/).regex(/\S/)).max(OUTPUT_LINES_MAX),
});
