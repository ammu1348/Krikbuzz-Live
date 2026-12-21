import bcrypt from "bcryptjs";

// bcryptjs is the pure-JavaScript bcrypt implementation: same algorithm
// and hash format, but no native build tools needed on Windows.
const SALT_ROUNDS = 12;

// bcrypt only uses the first 72 BYTES of a password and silently ignores
// the rest. We reject longer passwords instead, so two different
// passwords can never collide by truncation. The limit is bytes, not
// characters: one Hindi or accented character can take 2-3 UTF-8 bytes.
export const MAX_PASSWORD_BYTES = 72;

export function passwordByteLength(password: string): number {
  return Buffer.byteLength(password, "utf8");
}

export function isPasswordWithinBcryptLimit(password: string): boolean {
  return passwordByteLength(password) <= MAX_PASSWORD_BYTES;
}

export async function hashPassword(password: string): Promise<string> {
  if (!isPasswordWithinBcryptLimit(password)) {
    throw new Error("Password must be at most 72 bytes");
  }
  return bcrypt.hash(password, SALT_ROUNDS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  // An over-long candidate can never be a real password here (signup
  // rejects them), and truncating it could match a stored hash.
  if (!isPasswordWithinBcryptLimit(password)) return false;
  return bcrypt.compare(password, hash);
}
