import { DatabaseSync } from 'node:sqlite';
import { redactString, redactUnknown } from '../security/redactor.js';

export type AuditStatus = 'success' | 'failure' | 'warning' | 'info';

export interface AuditLogInput {
  category: 'imap' | 'smtp' | 'gemini' | 'workflow' | 'crm' | 'followup' | 'security' | 'system';
  action: string;
  entityType?: string;
  entityId?: string | number;
  status: AuditStatus;
  message: string;
  details?: Record<string, unknown>;
  errorCode?: string;
  durationMs?: number;
}

export class AuditLogger {
  constructor(
    private readonly db: DatabaseSync,
    private readonly silentConsole = false
  ) {}

  public log(entry: AuditLogInput): void {
    const safeMessage = redactString(entry.message);
    const safeDetails = entry.details ? redactUnknown(entry.details) : {};
    const safeErrorCode = entry.errorCode ? redactString(entry.errorCode) : null;
    const timestamp = new Date().toISOString();

    try {
      const stmt = this.db.prepare(`
        INSERT INTO audit_logs (
          timestamp, category, action, entity_type, entity_id,
          status, message, details_json, error_code, duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        timestamp,
        entry.category,
        entry.action,
        entry.entityType ?? null,
        entry.entityId !== undefined ? String(entry.entityId) : null,
        entry.status,
        safeMessage,
        JSON.stringify(safeDetails),
        safeErrorCode,
        entry.durationMs ?? null
      );
    } catch (err) {
      if (!this.silentConsole) {
        console.error('[AuditLogger] Failed to persist log:', redactString(String(err)));
      }
    }

    if (!this.silentConsole) {
      const levelTag = entry.status.toUpperCase();
      const line = `[${timestamp}] [${levelTag}] [${entry.category}:${entry.action}] ${safeMessage}`;
      if (entry.status === 'failure') {
        console.error(line);
      } else if (entry.status === 'warning') {
        console.warn(line);
      } else {
        console.log(line);
      }
    }
  }
}
