-- Admin audit logs — STAGING ONLY.
-- This file mirrors the Prisma schema addition in schema.prisma
-- (AdminAuditLog model, written by the "Login as user" impersonation
-- feature: every impersonation start/stop is recorded here).
-- DO NOT APPLY IT DIRECTLY and NEVER use `prisma db push`.
-- Apply it only through the normal reviewed migration process when
-- the impersonation feature is approved for deploy.

-- CreateTable
CREATE TABLE `admin_audit_logs` (
    `id` VARCHAR(191) NOT NULL,
    `admin_id` VARCHAR(191) NOT NULL,
    `admin_username` VARCHAR(191) NULL,
    `action` VARCHAR(64) NOT NULL,
    `target_user_id` VARCHAR(191) NULL,
    `target_username` VARCHAR(191) NULL,
    `details` VARCHAR(1000) NULL,
    `ip_address` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `admin_audit_logs_admin_id_created_at_idx`(`admin_id`, `created_at`),
    INDEX `admin_audit_logs_action_created_at_idx`(`action`, `created_at`),
    INDEX `admin_audit_logs_created_at_idx`(`created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `admin_impersonation_sessions` (
    `id` VARCHAR(191) NOT NULL,
    `admin_id` VARCHAR(191) NOT NULL,
    `target_user_id` VARCHAR(191) NOT NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `revoked_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX `admin_impersonation_sessions_admin_id_revoked_at_expires_at_idx`(`admin_id`, `revoked_at`, `expires_at`),
    INDEX `admin_impersonation_sessions_target_user_id_created_at_idx`(`target_user_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
