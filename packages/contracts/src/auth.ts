/** Dashboard sign-up and sign-in bodies (FR-TEN-01/02, LLD 6 §2, ADR-024). */
import { z } from 'zod';

/** NFR-SEC-03: long passwords instead of composition rules; Argon2id makes the cost. */
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

export const signupSchema = z.strictObject({
  company_name: z.string().trim().min(1).max(200),
  email: z.email().max(254),
  password: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
  /** Invoice numbers start with it (LLD 4 §5); derived from the company name when left out. */
  invoice_prefix: z
    .string()
    .regex(/^[A-Z0-9]{2,8}$/, '2 to 8 capital letters or digits')
    .optional(),
});
export type SignupRequest = z.infer<typeof signupSchema>;

/** No length rules here: a wrong password of any length is just a wrong password. */
export const loginSchema = z.strictObject({
  email: z.string().max(254),
  password: z.string().max(PASSWORD_MAX),
});
export type LoginRequest = z.infer<typeof loginSchema>;
