/** API key management bodies (FR-TEN-03/05, LLD 6 §2): dashboard sessions only. */
import { z } from 'zod';

export const createApiKeySchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  scope: z.enum(['ingest', 'admin']),
});
export type CreateApiKeyRequest = z.infer<typeof createApiKeySchema>;

/** FR-TEN-05: the old key keeps working for 1 hour to 7 days. */
export const rotateApiKeySchema = z.strictObject({
  overlap_hours: z.int().min(1).max(168),
});
