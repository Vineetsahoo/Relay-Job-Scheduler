import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';

export const MAX_ERROR_DETAILS = 20;

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Batches are limited to this many jobs (dashboard and /v1). */
export const MAX_BATCH_JOBS = 1000;

/** 400 for an oversized `jobs` array before zod validates (and describes) every element of it. */
export function assertBatchSize(body: unknown): void {
  const jobs = (body as { jobs?: unknown } | null | undefined)?.jobs;
  if (Array.isArray(jobs) && jobs.length > MAX_BATCH_JOBS) {
    throw new ApiError(400, `jobs exceeds ${MAX_BATCH_JOBS} items`);
  }
}

/** Wraps an async route handler so thrown/rejected errors reach errorHandler. */
export function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<any>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
}

export function errorHandler(err: any, req: Request, res: Response, next: NextFunction) {
  if (err instanceof ZodError) {
    return res.status(400).json({
      error: 'Validation failed',
      // Capped: an array of 1000 bad items must not produce a megabyte of error details.
      details: err.errors.slice(0, MAX_ERROR_DETAILS).map((e) => ({ path: e.path.join('.'), message: e.message })),
    });
  }

  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: err.message });
  }

  // body-parser errors carry their own status: oversized body (413) and malformed JSON (400).
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });

  // express.json runs with inflate:false, so a gzip/deflate request body is refused here, not decoded.
  if (err?.type === 'encoding.unsupported') return res.status(415).json({ error: 'Content-Encoding not supported' });

  console.error('Unhandled error:', err);
  return res.status(500).json({ error: 'Internal server error' });
}
