-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('ADMIN', 'DEVELOPER', 'VIEWER');

-- CreateEnum
CREATE TYPE "ProjectStatus" AS ENUM ('IDLE', 'DEPLOYING', 'CANARY_ACTIVE', 'ROLLED_BACK', 'FAILED');

-- CreateEnum
CREATE TYPE "ReleaseTrack" AS ENUM ('V1', 'V2');

-- CreateEnum
CREATE TYPE "ReleaseStatus" AS ENUM ('PENDING', 'BUILDING', 'STARTING', 'HEALTHY', 'CANARY', 'PROMOTED', 'QUARANTINED', 'STOPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "TrafficRuleMode" AS ENUM ('MANUAL', 'AUTO_CANARY', 'FROZEN', 'ROLLBACK_LOCKED');

-- CreateEnum
CREATE TYPE "CanaryState" AS ENUM ('IDLE', 'RAMPING', 'PAUSED', 'PROMOTING', 'PROMOTED', 'ROLLING_BACK', 'ROLLED_BACK');

-- CreateEnum
CREATE TYPE "IncidentSeverity" AS ENUM ('WARNING', 'CRITICAL');

-- CreateEnum
CREATE TYPE "IncidentStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "IncidentTriggerReason" AS ENUM ('ERROR_RATE_SLO', 'P95_LATENCY_SLO', 'MEMORY_SLO', 'CPU_SLO', 'HEALTHCHECK_FAILED', 'MANUAL_EMERGENCY');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('AUTH_LOGIN', 'AUTH_REGISTER', 'AUTH_LOGOUT', 'PROJECT_CREATED', 'PROJECT_UPDATED', 'PROJECT_DELETED', 'RELEASE_CREATED', 'RELEASE_DEPLOYED', 'RELEASE_PROMOTED', 'RELEASE_QUARANTINED', 'RELEASE_STOPPED', 'TRAFFIC_RULE_UPDATED', 'EMERGENCY_ROLLBACK', 'SECRET_CREATED', 'SECRET_UPDATED', 'SECRET_DELETED', 'CANARY_CONFIG_VALIDATED', 'CHAOS_UPDATED', 'LOAD_TEST_TRIGGERED', 'INCIDENT_ACKNOWLEDGED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'VIEWER',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "family_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "replaced_by_token_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "projects" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "repo_path" TEXT,
    "container_port" INTEGER NOT NULL DEFAULT 3000,
    "healthcheck_path" TEXT NOT NULL DEFAULT '/health',
    "status" "ProjectStatus" NOT NULL DEFAULT 'IDLE',
    "canary_config_yaml" TEXT,
    "canary_config_json" JSONB,
    "active_stable_release_id" UUID,
    "active_canary_release_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "releases" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "version" TEXT NOT NULL,
    "track" "ReleaseTrack" NOT NULL DEFAULT 'V2',
    "status" "ReleaseStatus" NOT NULL DEFAULT 'PENDING',
    "image_tag" TEXT,
    "dockerfile_path" TEXT NOT NULL DEFAULT 'Dockerfile',
    "build_context" TEXT NOT NULL DEFAULT '.',
    "container_id" TEXT,
    "container_name" TEXT,
    "host_port" INTEGER,
    "internal_url" TEXT,
    "error_message" TEXT,
    "created_by_id" UUID NOT NULL,
    "started_at" TIMESTAMP(3),
    "promoted_at" TIMESTAMP(3),
    "stopped_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "releases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "traffic_rules" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "stable_weight" INTEGER NOT NULL DEFAULT 100,
    "canary_weight" INTEGER NOT NULL DEFAULT 0,
    "mode" "TrafficRuleMode" NOT NULL DEFAULT 'MANUAL',
    "canary_state" "CanaryState" NOT NULL DEFAULT 'IDLE',
    "force_header_name" TEXT NOT NULL DEFAULT 'X-Canary-Force',
    "sticky_enabled" BOOLEAN NOT NULL DEFAULT true,
    "sticky_cookie_name" TEXT NOT NULL DEFAULT 'cf_canary_track',
    "sticky_ttl_seconds" INTEGER NOT NULL DEFAULT 3600,
    "current_step_index" INTEGER NOT NULL DEFAULT 0,
    "config_version" INTEGER NOT NULL DEFAULT 1,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "traffic_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "secrets" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "description" TEXT,
    "ciphertext" TEXT NOT NULL,
    "iv" TEXT NOT NULL,
    "auth_tag" TEXT NOT NULL,
    "key_version" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "secrets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "incidents" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "release_id" UUID,
    "severity" "IncidentSeverity" NOT NULL DEFAULT 'CRITICAL',
    "status" "IncidentStatus" NOT NULL DEFAULT 'OPEN',
    "trigger_reason" "IncidentTriggerReason" NOT NULL,
    "summary" TEXT NOT NULL,
    "root_cause" TEXT,
    "metrics_snapshot" JSONB NOT NULL,
    "timeline" JSONB NOT NULL,
    "webhook_delivered" BOOLEAN NOT NULL DEFAULT false,
    "webhook_attempts" INTEGER NOT NULL DEFAULT 0,
    "detected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rolled_back_at" TIMESTAMP(3),
    "resolved_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "actor_id" UUID,
    "actor_email" TEXT,
    "actor_role" "UserRole",
    "action" "AuditAction" NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT,
    "metadata" JSONB NOT NULL,
    "ip_address" TEXT,
    "request_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "users_role_idx" ON "users"("role");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "refresh_tokens_user_id_idx" ON "refresh_tokens"("user_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_family_id_idx" ON "refresh_tokens"("family_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_expires_at_idx" ON "refresh_tokens"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "projects_slug_key" ON "projects"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "projects_active_stable_release_id_key" ON "projects"("active_stable_release_id");

-- CreateIndex
CREATE UNIQUE INDEX "projects_active_canary_release_id_key" ON "projects"("active_canary_release_id");

-- CreateIndex
CREATE INDEX "projects_status_idx" ON "projects"("status");

-- CreateIndex
CREATE INDEX "releases_project_id_status_idx" ON "releases"("project_id", "status");

-- CreateIndex
CREATE INDEX "releases_project_id_track_idx" ON "releases"("project_id", "track");

-- CreateIndex
CREATE INDEX "releases_created_by_id_idx" ON "releases"("created_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "releases_project_id_version_key" ON "releases"("project_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "traffic_rules_project_id_key" ON "traffic_rules"("project_id");

-- CreateIndex
CREATE INDEX "traffic_rules_canary_state_idx" ON "traffic_rules"("canary_state");

-- CreateIndex
CREATE INDEX "secrets_project_id_idx" ON "secrets"("project_id");

-- CreateIndex
CREATE INDEX "secrets_created_by_id_idx" ON "secrets"("created_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "secrets_project_id_key_key" ON "secrets"("project_id", "key");

-- CreateIndex
CREATE INDEX "incidents_project_id_detected_at_idx" ON "incidents"("project_id", "detected_at" DESC);

-- CreateIndex
CREATE INDEX "incidents_status_idx" ON "incidents"("status");

-- CreateIndex
CREATE INDEX "incidents_release_id_idx" ON "incidents"("release_id");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at" DESC);

-- CreateIndex
CREATE INDEX "audit_logs_actor_id_idx" ON "audit_logs"("actor_id");

-- CreateIndex
CREATE INDEX "audit_logs_resource_type_resource_id_idx" ON "audit_logs"("resource_type", "resource_id");

-- CreateIndex
CREATE INDEX "audit_logs_action_idx" ON "audit_logs"("action");

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_active_stable_release_id_fkey" FOREIGN KEY ("active_stable_release_id") REFERENCES "releases"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_active_canary_release_id_fkey" FOREIGN KEY ("active_canary_release_id") REFERENCES "releases"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "releases" ADD CONSTRAINT "releases_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "releases" ADD CONSTRAINT "releases_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "traffic_rules" ADD CONSTRAINT "traffic_rules_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "releases"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Engine-level invariant: traffic split weights must be within [0, 100] and sum to 100
ALTER TABLE "traffic_rules"
  ADD CONSTRAINT "traffic_rules_weight_sum_chk"
  CHECK (
    "stable_weight" BETWEEN 0 AND 100
    AND "canary_weight" BETWEEN 0 AND 100
    AND "stable_weight" + "canary_weight" = 100
  );
