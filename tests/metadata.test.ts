import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createApp } from '../src/app';
import { Env } from '../src/types';

describe('Metadata & Download Service Endpoints', () => {
  const mockEnv: Env = {
    API_SECRET_KEY: 'test-secret',
    ENVIRONMENT: 'development',
    REQUEST_TIMEOUT_MS: 5000,
  };

  const app = createApp();
  const authHeaders = {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer test-secret',
  };

  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('POST /api/v1/metadata', () => {
    it('successfully retrieves YouTube metadata via oEmbed mock', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          title: 'Never Gonna Give You Up',
          author_name: 'Rick Astley',
          author_url: 'https://www.youtube.com/@RickAstleyYT',
          thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        }),
      } as unknown as Response);

      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.platform).toBe('youtube');
      expect(data.data.title).toBe('Never Gonna Give You Up');
      expect(data.data.author.name).toBe('Rick Astley');
      expect(data.data.capabilities.metadata).toBe(true);
      expect(data.data.capabilities.direct_download).toBe(true);
    });

    it('successfully retrieves TikTok metadata via oEmbed mock', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          title: 'Cute dancing dog video #viral',
          author_name: 'DogLover',
          author_unique_id: 'doglover123',
          author_url: 'https://www.tiktok.com/@doglover123',
          thumbnail_url: 'https://p16.tiktokcdn.com/obj/test-thumb.jpeg',
        }),
      } as unknown as Response);

      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://www.tiktok.com/@doglover123/video/7123456789' }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.platform).toBe('tiktok');
      expect(data.data.title).toBe('Cute dancing dog video #viral');
      expect(data.data.author.username).toBe('doglover123');
    });

    it('does not report success when TikTok oEmbed returns no usable metadata', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({}),
      } as unknown as Response);

      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://www.tiktok.com/@creator/video/7712755951727693078' }),
      }, mockEnv);

      expect(res.status).toBe(502);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('PROVIDER_ERROR');
    });

    it('resolves an Instagram share redirect to a public Reel before metadata lookup', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('/share/')) {
          return {
            ok: false,
            status: 302,
            url: urlStr,
            headers: { get: () => '/reel/C0XYZ123abc/' },
          };
        }
        if (urlStr.includes('graph.facebook.com/v21.0/instagram_oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: 'Public Reel',
              author_name: 'Creator',
              author_url: 'https://www.instagram.com/creator/',
              thumbnail_url: 'https://cdn.example.test/reel.jpg',
            }),
          };
        }
        throw new Error(`Unexpected Instagram request: ${urlStr}`);
      });

      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://www.instagram.com/share/EO2xttPZ' }),
      }, {
        ...mockEnv,
        INSTAGRAM_ACCESS_TOKEN: 'test-meta-token',
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.data.canonical_url).toBe('https://www.instagram.com/reel/C0XYZ123abc/');
      expect(data.data.title).toBe('Public Reel');
    });

    it('returns 422 when an Instagram share link does not resolve to a public post', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        url: 'https://www.instagram.com/share/EO2xttPZ',
        text: async () => '<html><body>Sign in</body></html>',
      } as unknown as Response);

      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://www.instagram.com/share/EO2xttPZ' }),
      }, mockEnv);

      expect(res.status).toBe(422);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('UNSUPPORTED_URL');
    });

    it('returns 503 instead of fabricated Instagram metadata without Meta oEmbed credentials', async () => {
      globalThis.fetch = vi.fn();
      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://www.instagram.com/reel/C0XYZ123abc/' }),
      }, mockEnv);

      expect(res.status).toBe(503);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('returns 404 PROVIDER_NOT_FOUND when external provider returns 404', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
      } as unknown as Response);

      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      }, mockEnv);

      expect(res.status).toBe(404);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('PROVIDER_NOT_FOUND');
    });

    it('returns 504 PROVIDER_TIMEOUT when external provider request is aborted', async () => {
      globalThis.fetch = vi.fn().mockImplementation(() => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        return Promise.reject(err);
      });

      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
      }, mockEnv);

      expect(res.status).toBe(504);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('PROVIDER_TIMEOUT');
    });

    it('returns 422 UNSUPPORTED_URL for an unsupported domain', async () => {
      const res = await app.request('/api/v1/metadata', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://unsupportedplatform.org/media/123' }),
      }, mockEnv);

      expect(res.status).toBe(422);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('UNSUPPORTED_URL');
    });
  });

  describe('POST /api/v1/download', () => {
    it('successfully processes direct YouTube media download', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('youtube?url=')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: true,
              title: 'Never Gonna Give You Up',
              author: 'Rick Astley',
              thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
              mp4: 'https://vidsnap.proxy.test/video.mp4',
              mp3: 'https://vidsnap.proxy.test/audio.mp3',
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            title: 'Never Gonna Give You Up',
            author_name: 'Rick Astley',
            thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
          }),
        };
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          format: 'video',
          quality: 'best',
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.data.media.download_url).toBe('https://vidsnap.proxy.test/video.mp4');
      expect(data.data.media.type).toBe('video');
    });

    it('successfully processes direct YouTube audio download', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('youtube?url=')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: true,
              title: 'Test Song',
              author: 'Test Artist',
              mp3: 'https://media.example.test/audio.mp3',
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            title: 'Test Song',
            author_name: 'Test Artist',
            thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
          }),
        };
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          format: 'audio',
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.data.media.download_url).toBe('https://media.example.test/audio.mp3');
      expect(data.data.media.type).toBe('audio');
      expect(data.data.media.format).toBe('mp3');
    });

    it('rejects YouTube media when the resolver title does not match the requested video', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('youtube.com/oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: 'Requested Video',
              author_name: 'Creator',
              thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
            }),
          };
        }
        if (urlStr.includes('backend1.tioo.eu.org/youtube')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: true,
              title: 'Different Video',
              mp4: 'https://media.example.test/wrong-video.mp4',
            }),
          };
        }
        throw new Error(`Unexpected YouTube request: ${urlStr}`);
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          format: 'video',
        }),
      }, mockEnv);

      expect(res.status).toBe(502);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.message).toContain('does not match');
    });

    it('returns 504 when the YouTube stream resolver times out', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('youtube.com/oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ title: 'Requested Video', author_name: 'Creator' }),
          };
        }
        const error = new Error('request aborted');
        error.name = 'AbortError';
        throw error;
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          format: 'video',
        }),
      }, mockEnv);

      expect(res.status).toBe(504);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('PROVIDER_TIMEOUT');
    });

    it('does not return an audio stream for a YouTube video download request', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('youtube.com/oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ title: 'Requested Video', author_name: 'Creator' }),
          };
        }
        if (urlStr.includes('backend1.tioo.eu.org/youtube')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: true, title: 'Requested Video', mp3: 'https://media.example.test/audio.mp3' }),
          };
        }
        throw new Error(`Unexpected YouTube request: ${urlStr}`);
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          format: 'video',
        }),
      }, mockEnv);

      expect(res.status).toBe(502);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
    });

    it('successfully processes direct Instagram video download', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('graph.facebook.com/v21.0/instagram_oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: 'Public Reel',
              author_name: 'Creator',
              thumbnail_url: 'https://cdn.example.test/reel.jpg',
            }),
          };
        }
        if (urlStr.includes('/api/userverify')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ token: 'test-token' }),
          };
        }
        if (urlStr.includes('/api/ajaxSearch')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: 'success',
              data: '<a href="https://media.example.test/instagram.mp4">Download Video</a>',
            }),
          };
        }
        return { ok: false, status: 404 };
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.instagram.com/reel/C0XYZ123abc/',
          format: 'video',
        }),
      }, {
        ...mockEnv,
        INSTAGRAM_ACCESS_TOKEN: 'test-meta-token',
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.platform).toBe('instagram');
      expect(data.data.media.download_url).toBe('https://media.example.test/instagram.mp4');
      expect(data.data.media.type).toBe('video');
    });

    it('returns authorized thumbnail image for TikTok when format is image', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          title: 'Viral dance',
          author_name: 'Creator',
          thumbnail_url: 'https://p16.tiktokcdn.com/test-thumb.jpg',
        }),
      } as unknown as Response);

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.tiktok.com/@creator/video/7123456789',
          format: 'image',
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.data.media.type).toBe('image');
      expect(data.data.media.download_url).toBe('https://p16.tiktokcdn.com/test-thumb.jpg');
    });

    it('successfully processes direct TikTok video download', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('tiktok.com/oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: 'Viral dance',
              author_name: 'Creator',
              thumbnail_url: 'https://p16.tiktokcdn.com/test-thumb.jpg',
            }),
          };
        }
        if (urlStr.includes('backend1.tioo.eu.org/ttdl')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: true,
              id: '7123456789',
              title: 'Viral dance',
              video: ['https://media.example.test/tiktok.mp4'],
            }),
          };
        }
        return { ok: false, status: 404 };
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.tiktok.com/@creator/video/7123456789',
          format: 'video',
        }),
      }, mockEnv);

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.platform).toBe('tiktok');
      expect(data.data.media.download_url).toBe('https://media.example.test/tiktok.mp4');
      expect(data.data.media.type).toBe('video');
    });

    it('rejects TikTok media when resolver post ID differs from the requested post', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('tiktok.com/oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: 'Viral dance',
              author_name: 'Creator',
              thumbnail_url: 'https://p16.tiktokcdn.com/test-thumb.jpg',
            }),
          };
        }
        if (urlStr.includes('snaptik.app/api/token')) {
          return { ok: false, status: 404 };
        }
        if (urlStr.includes('backend1.tioo.eu.org/ttdl')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: true,
              id: '9999999999',
              title: 'Viral dance',
              video: ['https://media.example.test/tiktok-wrong-post.mp4'],
            }),
          };
        }
        throw new Error(`Unexpected TikTok request: ${urlStr}`);
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.tiktok.com/@creator/video/7123456789',
          format: 'video',
        }),
      }, mockEnv);

      expect(res.status).toBe(502);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.message).toContain('did not verify');
    });

    it('rejects TikTok media without a resolver source ID even when titles match', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('tiktok.com/oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: 'Viral dance',
              author_name: 'Creator',
              thumbnail_url: 'https://p16.tiktokcdn.com/test-thumb.jpg',
            }),
          };
        }
        if (urlStr.includes('snaptik.app/api/token')) {
          return { ok: false, status: 404 };
        }
        if (urlStr.includes('backend1.tioo.eu.org/ttdl')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: true,
              title: 'Viral dance',
              video: ['https://media.example.test/tiktok-unknown-post.mp4'],
            }),
          };
        }
        throw new Error(`Unexpected TikTok request: ${urlStr}`);
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.tiktok.com/@creator/video/7123456789',
          format: 'video',
        }),
      }, mockEnv);

      expect(res.status).toBe(502);
      const data = await res.json() as any;
      expect(data.error.message).toContain('did not verify');
    });

    it('does not report a thumbnail as a successful TikTok video download', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('tiktok.com/oembed')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: 'Viral dance',
              author_name: 'Creator',
              thumbnail_url: 'https://p16.tiktokcdn.com/test-thumb.jpg',
            }),
          };
        }
        return { ok: false, status: 404 };
      });

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://www.tiktok.com/@creator/video/7123456789',
          format: 'video',
        }),
      }, mockEnv);

      expect(res.status).toBe(502);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
    });

    it('rejects full-track Spotify downloads as unsupported', async () => {
      globalThis.fetch = vi.fn();

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'https://open.spotify.com/track/1234567890',
          format: 'spotify',
        }),
      }, mockEnv);

      expect(res.status).toBe(422);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('does not resolve a regular audio stream for slowed + reverb download requests', async () => {
      globalThis.fetch = vi.fn();

      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: 'Test Song',
          format: 'slowed',
        }),
      }, mockEnv);

      expect(res.status).toBe(501);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  describe('Dedicated audio endpoints', () => {
    it('returns official Spotify track metadata without claiming an audio download', async () => {
      globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if (urlStr.includes('accounts.spotify.com/api/token')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'test-access-token' }),
          };
        }
        if (urlStr.includes('api.spotify.com/v1/search')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              tracks: {
                items: [{
                  id: 'nf-track-id',
                  name: 'The Search',
                  duration_ms: 248000,
                  preview_url: 'https://p.scdn.co/mp3-preview/test',
                  external_urls: { spotify: 'https://open.spotify.com/track/nf-track-id' },
                  artists: [{ name: 'NF' }],
                  album: {
                    name: 'The Search',
                    images: [{ url: 'https://i.scdn.co/image/test-cover' }],
                  },
                }],
              },
            }),
          };
        }
        throw new Error(`Unexpected Spotify request: ${urlStr}`);
      });

      const res = await app.request('/api/spotify?q=NF', {
        method: 'GET',
        headers: authHeaders,
      }, {
        ...mockEnv,
        SPOTIFY_CLIENT_ID: 'test-client-id',
        SPOTIFY_CLIENT_SECRET: 'test-client-secret',
      });

      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.success).toBe(true);
      expect(data.metadata_only).toBe(true);
      expect(data.platform).toBe('spotify');
      expect(data.title).toBe('The Search');
      expect(data.author).toBe('NF');
      expect(data.album).toBe('The Search');
      expect(data.duration).toBe(248);
      expect(data.audio_download_available).toBe(false);
      expect(data.download_url).toBeNull();
    });

    it('returns 503 when official Spotify credentials are not configured', async () => {
      globalThis.fetch = vi.fn();
      const res = await app.request('/api/spotify?q=NF', {
        method: 'GET',
        headers: authHeaders,
      }, mockEnv);

      expect(res.status).toBe(503);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('does not call Spotify or media providers for unsupported full-track downloads', async () => {
      globalThis.fetch = vi.fn();
      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'NF', format: 'spotify' }),
      }, mockEnv);

      expect(res.status).toBe(422);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('does not label an unprocessed audio stream as slowed + reverb', async () => {
      globalThis.fetch = vi.fn();
      const res = await app.request('/api/slowed?q=Test%20Track', {
        method: 'GET',
        headers: authHeaders,
      }, mockEnv);

      expect(res.status).toBe(501);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('does not resolve a regular audio stream for slowed + reverb download requests', async () => {
      globalThis.fetch = vi.fn();
      const res = await app.request('/api/v1/download', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'Test Track', format: 'slowed' }),
      }, mockEnv);

      expect(res.status).toBe(501);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/v1/status/:jobId', () => {
    it('does not report a fabricated completion for a nonexistent async job', async () => {
      const res = await app.request('/api/v1/status/job-12345', {
        method: 'GET',
        headers: authHeaders,
      }, mockEnv);

      expect(res.status).toBe(501);
      const data = await res.json() as any;
      expect(data.success).toBe(false);
      expect(data.error.code).toBe('CAPABILITY_UNSUPPORTED');
    });

    it('rejects invalid job IDs', async () => {
      const res = await app.request('/api/v1/status/invalid@job$id!', {
        method: 'GET',
        headers: authHeaders,
      }, mockEnv);

      expect(res.status).toBe(400);
    });
  });
});
