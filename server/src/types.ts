/** `claimed` is legacy: kept in the union for old rows, never written by v2. */
export type JobStatus =
  | 'scheduled'
  | 'queued'
  | 'claimed'
  | 'running'
  | 'completed'
  | 'failed'
  | 'retrying'
  | 'dead_letter'
  | 'cancelled';

export type RetryStrategy = 'fixed' | 'linear' | 'exponential';

export type ExecutionStatus = 'running' | 'completed' | 'failed' | 'lost' | 'released';

/** Retry policy copied onto each job at creation time. */
export interface RetrySnapshot {
  strategy: RetryStrategy;
  base_delay_seconds: number;
  max_delay_seconds: number;
  max_attempts: number;
}

/** A cron template in the `scheduled_jobs` collection. */
export interface ScheduledJobDoc {
  id: string;
  queue_id: string;
  name: string;
  cron_expression: string;
  /** IANA zone the expression is evaluated in. Missing on pre-v2 rows, which mean UTC. */
  timezone: string;
  job_type: string;
  payload: Record<string, any>;
  /** Overrides the queue priority when set. */
  priority?: number;
  /** Overrides the queue retry policy when set. */
  retry?: RetrySnapshot;
  is_active: boolean;
  last_run_at: Date | null;
  next_run_at: Date;
  created_at: Date;
}

export interface JobDoc {
  id: string;
  queue_id: string;
  scheduled_job_id: string | null;
  batch_id: string | null;
  idempotency_key: string | null;
  type: string;
  payload: Record<string, any>;
  priority: number;
  status: JobStatus;
  run_at: Date;
  attempt_count: number;
  max_attempts: number;
  claimed_by: string | null;
  claimed_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  result: unknown;
  error: string | null;
  created_at: Date;
  updated_at: Date;
  fence: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  retry: RetrySnapshot;
  timeout_ms: number;
  release_count: number;
  last_http_status?: number;
}

export interface QueueDoc {
  id: string;
  project_id: string;
  name: string;
  priority: number;
  concurrency_limit: number;
  is_paused: boolean;
  retry_policy_id: string | null;
  created_at: Date;
  running_count: number;
  default_timeout_seconds: number;
  rate_limit: { max: number; per_seconds: number } | null;
  tokens?: number;
  refilled_at?: Date;
}

export type ClaimedJob = JobDoc & {
  status: 'running';
  fence: number;
  reservation_id: string;
  /** Absent on docs built by the reaper when the execution row is missing. */
  execution_id?: string;
};

export interface AuthedUser {
  id: string;
  email: string;
}

/** The project an API key belongs to, set by requireApiKey on /v1 requests. */
export interface AuthedProject {
  id: string;
  organization_id: string;
}

// Extends Express's Request with the authenticated user (dashboard) or project (/v1), set by auth middleware.
declare global {
  namespace Express {
    interface Request {
      user?: AuthedUser;
      project?: AuthedProject;
      /** sha256 hex of the presented API key: the rate-limit bucket, never the key itself. */
      apiKeyHash?: string;
      /** The dashboard session behind this request (sessions.id). */
      sessionId?: string;
    }
  }
}
