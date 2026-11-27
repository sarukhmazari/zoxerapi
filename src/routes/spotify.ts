import { Hono } from 'hono';
import { Env } from '../types';
import { createErrorResponse, ErrorCodes } from '../utils/response';
import { SafeLogger } from '../utils/logger';

export const spotifyRoute = new Hono<{ Bindings: Env }>();

interface SpotifyTrack {
  id: string;
  name: string;
  duration_ms: number;
  preview_url: string | null;
  external_urls?: { spotify?: string };
  artists: Array<{ name: string }>;
  album: {
    name: string;
    images?: Array<{ url: string }>;
  };
}

async function getSpotifyAccessToken(env: Env, signal: AbortSignal): Promise<string> {
  const clientId = env.SPOTIFY_CLIENT_ID;
  const clientSecret = env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('Spotify search requires configured Spotify API credentials.');
  }

  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    signal,
    headers: {
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
  });

  if (!response.ok) {
    throw new Error(`Spotify authentication provider error: HTTP ${response.status}.`);
  }

  const result = await response.json() as { access_token?: string };
  if (!result.access_token) {
    throw new Error('Spotify authentication provider returned no access token.');
  }
  return result.access_token;
}

async function resolveSpotifyTrack(query: string, env: Env) {
  const trackMatch = query.match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?track\/([a-zA-Z0-9]+)/i);
  const timeoutMs = Number(env.REQUEST_TIMEOUT_MS) || 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const token = await getSpotifyAccessToken(env, controller.signal);
    let spotifyResponse: Response;

    if (trackMatch) {
      spotifyResponse = await fetch(
        `https://api.spotify.com/v1/tracks/${trackMatch[1]}`,
        { signal: controller.signal, headers: { Authorization: `Bearer ${token}` } }
      );
    } else {
      const params = new URLSearchParams({ q: query, type: 'track', limit: '10' });
      spotifyResponse = await fetch(
        `https://api.spotify.com/v1/search?${params.toString()}`,
        { signal: controller.signal, headers: { Authorization: `Bearer ${token}` } }
      );
    }

    if (!spotifyResponse.ok) {
      throw new Error(`Spotify track provider error: HTTP ${spotifyResponse.status}.`);
    }

    const result = await spotifyResponse.json() as
      | SpotifyTrack
      | { tracks?: { items?: SpotifyTrack[] } };
    const tracks = trackMatch
      ? [result as SpotifyTrack]
      : ((result as { tracks?: { items?: SpotifyTrack[] } }).tracks?.items || []);
    const normalizedQuery = query.toLocaleLowerCase();
    const track = tracks.find(item =>
      item.artists?.some(artist => artist.name.toLocaleLowerCase() === normalizedQuery)
    ) || tracks[0];

    if (!track?.id || !track.name || !track.artists?.length) {
      throw new Error('Spotify did not return a matching public track.');
    }

    return {
      success: true,
      metadata_only: true,
      type: 'metadata',
      platform: 'spotify',
      title: track.name,
      author: track.artists.map(artist => artist.name).join(', '),
      album: track.album?.name || null,
      thumbnail: track.album?.images?.[0]?.url || null,
      spotify_url: track.external_urls?.spotify || `https://open.spotify.com/track/${track.id}`,
      track_id: track.id,
      duration: Math.round(track.duration_ms / 1000),
      preview_url: track.preview_url || null,
      audio_download_available: false,
      audio_download_reason: 'Spotify does not provide a downloadable full-track audio stream.',
      download_url: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function handleSpotify(c: any) {
  let query = c.req.query('q') || c.req.query('url') || c.req.query('query');
  if (!query) {
    try {
      const body = await c.req.json();
      query = body?.q || body?.url || body?.query;
    } catch (_) {}
  }

  if (!query || typeof query !== 'string') {
    return c.json(
      createErrorResponse(
        ErrorCodes.INVALID_REQUEST,
        "Query or Spotify URL parameter 'q'/'url' is required."
      ),
      400
    );
  }

  try {
    return c.json(await resolveSpotifyTrack(query.trim(), c.env));
  } catch (err: unknown) {
    SafeLogger.error('Spotify metadata lookup failed', err);
    const message = err instanceof Error ? err.message : 'Spotify lookup failed.';
    const status = /requires configured spotify api credentials/i.test(message)
      ? 503
      : /aborted|timeout/i.test(message)
        ? 504
        : /not found|no matching public track/i.test(message)
          ? 404
          : 502;
    const code = status === 404 ? ErrorCodes.PROVIDER_NOT_FOUND : ErrorCodes.PROVIDER_ERROR;

    return c.json(createErrorResponse(code, message), status);
  }
}

spotifyRoute.get('/', handleSpotify);
spotifyRoute.post('/', handleSpotify);
