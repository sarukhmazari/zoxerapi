import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';

describe('Media stream proxy', () => {
  const app = createApp();
  const mockEnv = { API_SECRET_KEY: 'test-secret', ENVIRONMENT: 'test' };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('preserves percent-encoded signed URL components', async () => {
    const targetUrl = 'https://cdn.example.test/audio.mp3?token=part%2Fvalue%3D';
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('test-audio', {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      })
    );
    globalThis.fetch = fetchMock;

    const response = await app.request(
      `/api/stream?u=${encodeURIComponent(targetUrl)}`,
      { method: 'GET' },
      mockEnv
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      targetUrl,
      expect.objectContaining({ headers: expect.any(Object) })
    );
    expect(await response.text()).toBe('test-audio');
  });

  it('rejects private network targets without contacting them', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;

    const response = await app.request(
      `/api/stream?u=${encodeURIComponent('http://127.0.0.1:8080/private')}`,
      { method: 'GET' },
      mockEnv
    );

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects non-http protocols', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;

    const response = await app.request(
      `/api/stream?u=${encodeURIComponent('file:///etc/passwd')}`,
      { method: 'GET' },
      mockEnv
    );

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects redirects to private network targets', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { Location: 'http://127.0.0.1:8080/private' },
      })
    );
    globalThis.fetch = fetchMock;

    const response = await app.request(
      `/api/stream?u=${encodeURIComponent('https://cdn.example.test/audio.mp3')}`,
      { method: 'GET' },
      mockEnv
    );

    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('follows validated public redirects', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: 'https://storage.example.test/audio.mp3' },
        })
      )
      .mockResolvedValueOnce(
        new Response('audio', {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        })
      );
    globalThis.fetch = fetchMock;

    const response = await app.request(
      `/api/stream?u=${encodeURIComponent('https://cdn.example.test/audio.mp3')}`,
      { method: 'GET' },
      mockEnv
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('https://storage.example.test/audio.mp3');
    expect(await response.text()).toBe('audio');
  });
});
