import { Request } from 'express';

export interface PageParams {
  limit: number;
  offset: number;
  page: number;
}

/** Parses a query string integer with a fallback and clamps to [min, max]. */
function parseQueryInt(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = parseInt(String(raw ?? fallback), 10);
  const value = Number.isNaN(parsed) ? fallback : parsed;
  return Math.min(max, Math.max(min, value));
}

/** Reads ?page=&limit= from the query string with sane bounds. */
export function getPageParams(req: Request): PageParams {
  const page = parseQueryInt(req.query.page, 1, 1, Infinity);
  const limit = parseQueryInt(req.query.limit, 20, 1, 100);
  return { page, limit, offset: (page - 1) * limit };
}

export function paginatedResponse<T>(rows: T[], total: number, params: PageParams) {
  return {
    data: rows,
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      total_pages: Math.ceil(total / params.limit),
    },
  };
}
