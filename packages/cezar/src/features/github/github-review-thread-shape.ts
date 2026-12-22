import { z } from '@hearsay-tools/squawk/plugin';

/** A deleted account has no author. */
export const reviewAuthorSchema = z.object({ login: z.string() }).nullish();

/** A review thread as GitHub's GraphQL API answers it. The standing PR watch and the review-threads
 *  card read it; each names the comment fields that it asks for. */
export function reviewThreadShape<T extends z.ZodTypeAny>(commentNode: T) {
  return z.object({
    id: z.string().min(1),
    isResolved: z.boolean(),
    isOutdated: z.boolean(),
    comments: z.object({
      totalCount: z.number().int().nonnegative(),
      nodes: z.array(commentNode),
    }),
  });
}
