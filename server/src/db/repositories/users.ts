import { randomUUID } from "node:crypto";
import type { QueryFn } from "../pool.js";
import type { Role } from "../../../../shared/types.js";

export interface UserRecord {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  role: Role;
}

export interface UserRepository {
  create(input: { name: string; email: string; passwordHash: string }): Promise<UserRecord>;
  findByEmail(email: string): Promise<UserRecord | null>;
  upsertAdmin(input: { name: string; email: string; passwordHash: string }): Promise<UserRecord>;
}

export class DuplicateEmailError extends Error {
  constructor() {
    super("Email already registered");
    this.name = "DuplicateEmailError";
  }
}

function toRecord(row: any): UserRecord {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    passwordHash: row.password_hash,
    role: row.role
  };
}

export function createUserRepository(query: QueryFn): UserRepository {
  return {
    async create(input) {
      try {
        const result = await query(
          `INSERT INTO users (id, name, email, password_hash, role)
           VALUES ($1, $2, $3, $4, 'fan')
           RETURNING id, name, email, password_hash, role`,
          [randomUUID(), input.name, input.email, input.passwordHash]
        );
        return toRecord(result.rows[0]);
      } catch (error: any) {
        // 23505 = unique_violation. The database, not app code, is the
        // final guard against duplicate emails under concurrency.
        if (error?.code === "23505") throw new DuplicateEmailError();
        throw error;
      }
    },

    async findByEmail(email) {
      const result = await query(
        "SELECT id, name, email, password_hash, role FROM users WHERE email = $1",
        [email]
      );
      return result.rows[0] ? toRecord(result.rows[0]) : null;
    },

    async upsertAdmin(input) {
      const result = await query(
        `INSERT INTO users (id, name, email, password_hash, role)
         VALUES ($1, $2, $3, $4, 'admin')
         ON CONFLICT (email) DO UPDATE
           SET name = EXCLUDED.name,
               password_hash = EXCLUDED.password_hash,
               role = 'admin'
         RETURNING id, name, email, password_hash, role`,
        [randomUUID(), input.name, input.email, input.passwordHash]
      );
      return toRecord(result.rows[0]);
    }
  };
}
