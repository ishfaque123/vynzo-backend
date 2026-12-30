import { prisma } from '../config/prisma';

// Report an Issue (owner order 2026-12-30): one simple page where a
// signed-in user sends a suggestion or a bug report. The table is
// created with additive SQL only (CREATE TABLE IF NOT EXISTS), the
// same safe pattern as ensureModerationSchema. Never prisma db push.
let schemaReady: Promise<void> | null = null;

export function ensureIssueReportSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS issue_reports (
          id VARCHAR(191) NOT NULL,
          user_id VARCHAR(191) NOT NULL,
          type VARCHAR(20) NOT NULL DEFAULT 'bug',
          title VARCHAR(120) NOT NULL,
          message TEXT NOT NULL,
          screenshot_url VARCHAR(500) NULL,
          device VARCHAR(255) NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'new',
          created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          PRIMARY KEY (id),
          INDEX issue_reports_user_created_idx (user_id, created_at),
          INDEX issue_reports_status_created_idx (status, created_at),
          CONSTRAINT issue_reports_user_fk FOREIGN KEY (user_id)
            REFERENCES users (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

export const ISSUE_REPORT_DAILY_LIMIT = 5;
