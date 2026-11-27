import { Hono } from 'hono';
import { Env } from '../types';
import { validateSafeUrl } from '../utils/url-validator';
import { SafeLogger } from '../utils/logger';

export const streamRoute = new Hono<{ Bindings: Env }>();

streamRoute.get('/', async (c) => {
  const rawUrl = c.req.query('u');
  if (!rawUrl) {
    return c.text('Missing target url query parameter "u"', 400);
  }

  const validation = validateSafeUrl(rawUrl, 8192);
  if (!validation.isValid || !validation.isSafe || !validation.normalizedUrl) {
    return c.text(validation.error || 'Invalid target URL.', 400);
  }

  try {
    const rangeHeader = c.req.header('range');
    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Accept-Encoding': 'identity',
    };

    if (rangeHeader) {
      headers['Range'] = rangeHeader;
    }

    let targetUrl = validation.normalizedUrl;
    let res: Response;
    let redirects = 0;

    while (true) {
      res = await fetch(targetUrl, { headers, redirect: 'manual' });
      if (res.status < 300 || res.status >= 400) {
        break;
      }

      const location = res.headers.get('location');
      if (!location || redirects >= 5) {
        return c.text('Upstream redirect could not be followed safely.', 502);
      }

      let nextUrl: string;
      try {
        nextUrl = new URL(location, targetUrl).toString();
      } catch {
        return c.text('Upstream redirect target is malformed.', 502);
      }

      const redirectValidation = validateSafeUrl(nextUrl, 8192);
      if (!redirectValidation.isValid || !redirectValidation.isSafe || !redirectValidation.normalizedUrl) {
        return c.text('Upstream redirect target is not allowed.', 502);
      }

      targetUrl = redirectValidation.normalizedUrl;
      redirects += 1;
    }

    if (!res.ok && res.status !== 206) {
      return c.text(`Upstream returned status ${res.status}`, 502);
    }

    const responseHeaders = new Headers();
    responseHeaders.set('Content-Type', res.headers.get('content-type') || 'application/octet-stream');
    if (res.headers.has('content-length')) {
      responseHeaders.set('Content-Length', res.headers.get('content-length')!);
    }
    if (res.headers.has('content-range')) {
      responseHeaders.set('Content-Range', res.headers.get('content-range')!);
    }
    if (res.headers.has('accept-ranges')) {
      responseHeaders.set('Accept-Ranges', res.headers.get('accept-ranges')!);
    }
    responseHeaders.set('Cache-Control', 'public, max-age=86400');
    responseHeaders.set('Access-Control-Allow-Origin', '*');

    return new Response(res.body, {
      status: res.status,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    SafeLogger.error('Media stream proxy failed', err);
    return c.text('Stream proxy request failed.', 502);
  }
});
