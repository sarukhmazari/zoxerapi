import { PlatformAdapter, DownloadOptions } from './platform.interface';
import { Env, MetadataResult, MediaInfo, DownloadResult, PlatformCapabilities, PlatformType } from '../types';
import { resolveInstagramDownload } from '../utils/media-resolver';
import { validateSafeUrl } from '../utils/url-validator';

export class InstagramAdapter implements PlatformAdapter {
  readonly platform: PlatformType = 'instagram';

  private isInstagramHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return host === 'instagram.com' ||
      host.endsWith('.instagram.com') ||
      host === 'instagr.am';
  }

  private canonicalPostUrl(rawUrl: string): string | null {
    const parsed = new URL(rawUrl);
    if (!this.isInstagramHost(parsed.hostname)) return null;
    const match = parsed.pathname.match(/\/(p|reel|reels|tv)\/([a-zA-Z0-9_-]+)/i);
    return match
      ? `https://www.instagram.com/${match[1].toLowerCase()}/${match[2]}/`
      : null;
  }

  detect(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    const isInstagramHost =
      host === 'instagram.com' ||
      host === 'www.instagram.com' ||
      host === 'instagr.am';

    if (!isInstagramHost) return false;

    return /\/(?:p|reel|reels|tv|share)\/[a-zA-Z0-9_-]+/i.test(url.pathname);
  }

  extractShortcode(url: URL): string | null {
    const match = url.pathname.match(/\/(?:p|reel|reels|tv)\/([a-zA-Z0-9_-]+)/i);
    return match ? match[1] : null;
  }

  private async resolveShareUrl(rawUrl: string, signal: AbortSignal): Promise<string> {
    let currentUrl = rawUrl;

    for (let redirects = 0; redirects <= 5; redirects++) {
      const response = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { Accept: 'text/html' },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error('Instagram share link returned a redirect without a target.');
        }

        const nextUrl = new URL(location, currentUrl);
        const validation = validateSafeUrl(nextUrl.toString());
        if (!validation.isValid || !validation.isSafe || !this.isInstagramHost(nextUrl.hostname)) {
          throw new Error('Instagram share link redirected to an unsupported destination.');
        }

        const canonical = this.canonicalPostUrl(nextUrl.toString());
        if (canonical) return canonical;
        currentUrl = validation.normalizedUrl || nextUrl.toString();
        continue;
      }

      if (!response.ok) {
        throw new Error(`Instagram share link provider error: HTTP ${response.status}.`);
      }

      const finalUrl = response.url || currentUrl;
      const finalCanonical = this.canonicalPostUrl(finalUrl);
      if (finalCanonical) return finalCanonical;

      const html = await response.text();
      const tags = html.match(/<(?:link|meta)\b[^>]*>/gi) || [];
      for (const tag of tags) {
        const isCanonical = /rel=["']canonical["']/i.test(tag);
        const isOgUrl = /property=["']og:url["']/i.test(tag);
        if (!isCanonical && !isOgUrl) continue;

        const candidate = tag.match(/(?:href|content)=["']([^"']+)["']/i)?.[1];
        if (!candidate) continue;
        const resolved = new URL(candidate, finalUrl);
        const validation = validateSafeUrl(resolved.toString());
        if (!validation.isValid || !validation.isSafe || !this.isInstagramHost(resolved.hostname)) {
          continue;
        }
        const canonical = this.canonicalPostUrl(resolved.toString());
        if (canonical) return canonical;
      }

      throw new Error('Instagram share link did not resolve to a public Reel or Post URL.');
    }

    throw new Error('Instagram share link redirected too many times.');
  }

  getCapabilities(): PlatformCapabilities {
    return {
      metadata: true,
      direct_download: true,
      requires_official_token: true,
    };
  }

  async getMetadata(rawUrl: string, env: Env): Promise<MetadataResult> {
    const initialUrl = new URL(rawUrl);
    const timeoutMs = Number(env.REQUEST_TIMEOUT_MS) || 10000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let canonicalInput = rawUrl;
    try {
      if (/^\/share\//i.test(initialUrl.pathname)) {
        canonicalInput = await this.resolveShareUrl(rawUrl, controller.signal);
      }

      const parsed = new URL(canonicalInput);
      const shortcode = this.extractShortcode(parsed);
      const canonicalUrl = this.canonicalPostUrl(canonicalInput) || canonicalInput;
      if (!shortcode) {
        throw new Error('Instagram URL does not identify a public Reel or Post.');
      }

      const accessToken = env.INSTAGRAM_ACCESS_TOKEN;
      if (!accessToken) {
        throw new Error('Official Meta oEmbed access is required for Instagram metadata.');
      }

      const oembedUrl = `https://graph.facebook.com/v21.0/instagram_oembed?url=${encodeURIComponent(canonicalUrl)}`;
      const res = await fetch(oembedUrl, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
      });

      if (!res.ok) {
        if (res.status === 404) {
          throw new Error('Instagram post not found, removed, or account is private.');
        }
        if (res.status === 401 || res.status === 403) {
          throw new Error('Meta Graph API token is invalid or lacks oEmbed permissions.');
        }
        throw new Error(`Instagram oEmbed provider error: HTTP ${res.status}`);
      }

      const oembed = await res.json() as {
        title?: string;
        author_name?: string;
        author_url?: string;
        thumbnail_url?: string;
      };

      if (!oembed.title?.trim() && !oembed.author_name?.trim()) {
        throw new Error('Instagram oEmbed returned no usable metadata.');
      }

      return {
        id: shortcode,
        title: oembed.title?.trim() || `Instagram post by ${oembed.author_name}`,
        description: oembed.title?.trim() || null,
        thumbnail: oembed.thumbnail_url || null,
        author: {
          name: oembed.author_name || null,
          url: oembed.author_url || null,
        },
        duration: null,
        canonical_url: canonicalUrl,
        capabilities: this.getCapabilities(),
        available_media: await this.getAvailableMedia(canonicalUrl, env),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async getAvailableMedia(rawUrl: string, _env: Env): Promise<MediaInfo[]> {
    return [
      {
        type: 'video',
        format: 'mp4',
        quality: 'restricted_by_terms',
        download_url: null,
        requires_external_downloader: true,
      },
      {
        type: 'image',
        format: 'jpeg',
        quality: 'high',
        download_url: null,
        requires_external_downloader: false,
      },
    ];
  }

  async download(url: string, options: DownloadOptions, env: Env): Promise<DownloadResult> {
    const meta = await this.getMetadata(url, env);
    const timeoutMs = Number(env.REQUEST_TIMEOUT_MS) || 15000;

    const resolved = await resolveInstagramDownload(meta.canonical_url, timeoutMs);
    if (resolved && resolved.download_url) {
      return {
        title: resolved.title || meta.title,
        thumbnail: resolved.thumbnail || meta.thumbnail,
        author: meta.author,
        duration: meta.duration,
        media: {
          type: resolved.type,
          format: resolved.format,
          quality: 'hd',
          download_url: resolved.download_url,
          requires_external_downloader: false,
        },
      };
    }

    if (options.format === 'image' && meta.thumbnail) {
      return {
        title: meta.title,
        thumbnail: meta.thumbnail,
        author: meta.author,
        duration: meta.duration,
        media: {
          type: 'image',
          format: 'jpeg',
          quality: 'best',
          download_url: meta.thumbnail,
          requires_external_downloader: false,
        },
      };
    }

    throw new Error('Unable to extract direct Instagram media stream at this moment. Please retry.');
  }
}
