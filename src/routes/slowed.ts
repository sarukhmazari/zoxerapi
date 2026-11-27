import { Context, Hono } from 'hono';
import { Env } from '../types';
import { createErrorResponse, ErrorCodes } from '../utils/response';

export const slowedRoute = new Hono<{ Bindings: Env }>();

async function handleSlowed(c: Context<{ Bindings: Env }>) {
  let query: unknown = c.req.query('q') || c.req.query('url') || c.req.query('query');

  if (!query && c.req.method === 'POST') {
    try {
      const body: unknown = await c.req.json();
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const values = body as Record<string, unknown>;
        query = values.q || values.url || values.query;
      }
    } catch {
      return c.json(
        createErrorResponse(ErrorCodes.INVALID_REQUEST, 'Malformed JSON request body.'),
        400
      );
    }
  }

  if (typeof query !== 'string' || !query.trim() || query.length > 2048) {
    return c.json(
      createErrorResponse(
        ErrorCodes.INVALID_REQUEST,
        "A non-empty 'q', 'url', or 'query' value of at most 2048 characters is required."
      ),
      400
    );
  }

  return c.json(
    createErrorResponse(
      ErrorCodes.CAPABILITY_UNSUPPORTED,
      'The Worker API cannot apply audio effects. Use the Flask /api/slowed endpoint for actual slowed + reverb processing.'
    ),
    501
  );
}

slowedRoute.get('/', handleSlowed);
slowedRoute.post('/', handleSlowed);
