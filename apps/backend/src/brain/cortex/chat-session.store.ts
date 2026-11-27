import { Injectable } from '@nestjs/common';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** One persisted chat exchange: user question + visible assistant answer (speech summary already stripped). */
export interface ChatExchangeMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  requestId?: string;
}

interface PersistedChatFile {
  version: 1;
  messages: ChatExchangeMessage[];
}

interface ChatSessionRow {
  session_id: string;
  created_at: number;
  updated_at: number;
  message_count: number;
  last_user_text: string | null;
  last_assistant_text: string | null;
}

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const SUMMARY_LIMIT = 280;

/**
 * Two-layer chat session store, mirroring the agent-session pattern:
 * a `chat_sessions` index table in the shared session.db plus full message
 * bodies under ~/.ai_secretary/chat_session/<sessionId>.json.
 */
@Injectable()
export class ChatSessionStore {
  private readonly sqliteDir: string;
  private readonly sessionDir: string;
  private readonly db: Database.Database;

  constructor() {
    const root = process.env.HUMAN_CHAT_SESSION_ROOT
      ? path.resolve(process.env.HUMAN_CHAT_SESSION_ROOT)
      : path.join(os.homedir(), '.ai_secretary');
    this.sqliteDir = path.join(root, 'sqlite');
    this.sessionDir = path.join(root, 'chat_session');
    fs.mkdirSync(this.sqliteDir, { recursive: true });
    fs.mkdirSync(this.sessionDir, { recursive: true });
    this.db = new Database(path.join(this.sqliteDir, 'session.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 2000');
    this.ensureSchema();
  }

  /** Oldest → newest history for context injection, excluding the turn being asked. */
  recentMessages(sessionId: string, limit: number): ChatExchangeMessage[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.min(200, Math.trunc(limit))) : 0;
    if (!safeLimit) return [];
    const file = this.loadFile(sessionId);
    return file.messages.slice(-safeLimit);
  }

  appendExchange(sessionId: string, user: string, assistant: string, requestId?: string): void {
    const now = Date.now();
    const messages = [
      { role: 'user', content: user, timestamp: now, ...(requestId ? { requestId } : {}) },
      { role: 'assistant', content: assistant, timestamp: now, ...(requestId ? { requestId } : {}) },
    ] satisfies ChatExchangeMessage[];
    const file = this.loadFile(sessionId);
    file.messages.push(...messages);
    this.saveFile(sessionId, file);
    this.db.prepare(
      `INSERT INTO chat_sessions (session_id, created_at, updated_at, message_count, last_user_text, last_assistant_text)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at,
         message_count = excluded.message_count,
         last_user_text = excluded.last_user_text,
         last_assistant_text = excluded.last_assistant_text`,
    ).run(sessionId, now, now, file.messages.length,
      this.shortText(user), this.shortText(assistant));
  }

  getDbPath(): string {
    return path.join(this.sqliteDir, 'session.db');
  }

  getSessionDir(): string {
    return this.sessionDir;
  }

  private ensureSchema(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS chat_sessions (
      session_id TEXT PRIMARY KEY NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      message_count INTEGER NOT NULL CHECK(message_count >= 0),
      last_user_text TEXT,
      last_assistant_text TEXT
    )`);
  }

  private sessionFile(sessionId: string): string {
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
      throw new Error('Invalid chat session id');
    }
    return path.join(this.sessionDir, `${sessionId}.json`);
  }

  private loadFile(sessionId: string): PersistedChatFile {
    const file = this.sessionFile(sessionId);
    if (!fs.existsSync(file)) return { version: 1, messages: [] };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as PersistedChatFile;
    if (parsed?.version !== 1 || !Array.isArray(parsed.messages)) {
      throw new Error('Corrupted chat session file');
    }
    return parsed;
  }

  private saveFile(sessionId: string, file: PersistedChatFile): void {
    const target = this.sessionFile(sessionId);
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(file), 'utf8');
    fs.renameSync(tmp, target);
  }

  private shortText(text: string): string {
    const normalized = text.replace(/\s+/g, ' ').trim();
    return normalized.length > SUMMARY_LIMIT ? `${normalized.slice(0, SUMMARY_LIMIT)}…` : normalized;
  }
}
