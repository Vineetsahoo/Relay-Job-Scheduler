import { Request } from 'express';
import { ApiError } from '../middleware/errors';

/**
 * Query-string values that reach a Mongo filter are always plain strings (spec S1, S5).
 *
 * Express's default "extended" parser turns `?id[$ne]=x` into an object, which a route that only
 * casts it (`as string`) would pass straight into a query as an operator. createApp switches to the
 * "simple" parser, so nesting is impossible, and these helpers are the second layer: a value that
 * is not a single plain string (a repeated key gives an array) is a 400, never a filter. An empty
 * string counts as absent.
 */

export function queryString(req: Request, name: string): string | undefined {
  const v: unknown = req.query[name];
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string') throw new ApiError(400, `${name} query param must be a single string`);
  return v;
}

export function requiredQueryString(req: Request, name: string): string {
  const v = queryString(req, name);
  if (v === undefined) throw new ApiError(400, `${name} query param is required`);
  return v;
}
