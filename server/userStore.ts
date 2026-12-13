/**
 * audioMONASTRY · Simple User Management (DB-004)
 * ================================================
 * 4 test accounts for E2E testing.
 * Roles: dj, producer, engineer, admin
 * Password: same as username (in production, would be hashed).
 */
import { randomBytes } from 'node:crypto';

export type UserRole = 'dj' | 'producer' | 'engineer' | 'admin';
export type SessionId = string & { readonly __brand: unique symbol };

export interface User {
  id: string;
  username: string;
  role: UserRole;
  password: string; // Plain for test (in production: bcrypt hash)
}

interface Session {
  id: SessionId;
  userId: string;
  username: string;
  role: UserRole;
  createdAt: number;
  expiresAt: number;
}

// 4 test accounts
const TEST_USERS: User[] = [
  { id: 'user-1', username: 'dj', role: 'dj', password: 'dj' },
  { id: 'user-2', username: 'producer', role: 'producer', password: 'producer' },
  { id: 'user-3', username: 'engineer', role: 'engineer', password: 'engineer' },
  { id: 'user-4', username: 'admin', role: 'admin', password: 'admin' },
];

const TEST_SESSIONS: Map<string, Session> = new Map();
const SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes

export function findUser(username: string, password: string): User | undefined {
  return TEST_USERS.find((u) => u.username === username && u.password === password);
}

export function createSession(userId: string, username: string, role: UserRole): SessionId {
  const id = `sess_${randomBytes(12).toString('hex')}` as SessionId;
  const now = Date.now();
  const session: Session = {
    id,
    userId,
    username,
    role,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };
  TEST_SESSIONS.set(id, session);
  return id;
}

