import ipaddress
import os
import re
import glob
import time
import shutil
import logging
import subprocess
from urllib.parse import urlparse
from typing import Dict, Any, Optional
import requests
import yt_dlp

logger = logging.getLogger("MediaDownloader")

DOWNLOADS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "downloads")
os.makedirs(DOWNLOADS_DIR, exist_ok=True)

def sanitize_filename(name: str) -> str:
    """Sanitize string to be safe for filenames across OS and WhatsApp."""
    clean = re.sub(r'[\\/*?:"<>|]', "", name)
    clean = re.sub(r"\s+", " ", clean).strip()
    return clean[:80] if clean else "media"

def find_cookies_path() -> Optional[str]:
    """Find cookies.txt if available for YouTube authentication."""
    candidates = [
        os.environ.get("YOUTUBE_COOKIES_PATH"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "cookies.txt"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "cookies", "cookies.txt"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "cookies.txt"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "Zoxer Md", "cookies.txt"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "zoxerbot", "cookies.txt"),
    ]
    for c in candidates:
        if c and os.path.isfile(c) and os.path.getsize(c) > 20:
            return os.path.abspath(c)
    return None

class MediaDownloader:
    def __init__(self, download_dir: str = DOWNLOADS_DIR):
        self.download_dir = download_dir
        os.makedirs(self.download_dir, exist_ok=True)

    def _get_base_opts(self) -> Dict[str, Any]:
        opts = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "geo_bypass": True,
            "cachedir": False,
            "retries": 3,
            "fragment_retries": 3,
            "remote_components": ["ejs:github"],
            "extractor_args": {
                "youtube": {
                    "player_client": ["android", "web"]
                }
            }
        }
        cookies = find_cookies_path()
        if cookies:
            logger.info(f"Using cookies from: {cookies}")
            opts["cookiefile"] = cookies

        # Provide Deno or Node JS runtime to solve YouTube challenge scripts
        deno_paths = [
            os.path.expanduser("~/.deno/bin/deno"),
            "/usr/bin/deno",
            "/usr/local/bin/deno",
            "/opt/deno/bin/deno",
        ]
        for dp in deno_paths:
            if os.path.isfile(dp):
                opts["js_runtimes"] = {"deno": {"path": dp}}
                break
        else:
            # Fallback to Node for JS-based challenge solving
            node_paths = [
                "/usr/bin/node",
                "/usr/local/bin/node",
                "/opt/node/bin/node",
            ]
            for np in node_paths:
                if os.path.isfile(np):
                    opts["js_runtimes"] = {"node": {"path": np}}
                    break

        return opts

    def _safe_download(self, opts: Dict[str, Any], url: str) -> None:
        """Download with automatic fallback without cookies if session cookies fail."""
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.download([url])
        except Exception as e:
            if "cookiefile" in opts:
                logger.warning(f"Download with cookies failed ({e}). Retrying without cookies...")
                retry_opts = dict(opts)
                retry_opts.pop("cookiefile", None)
                with yt_dlp.YoutubeDL(retry_opts) as ydl:
                    ydl.download([url])
            else:
                raise

    @staticmethod
    def _validate_direct_url(url: str) -> str:
        """Reject malformed or local-network URL targets before passing them to yt-dlp."""
        if len(url) > 2048 or re.search(r"[\r\n\t\0]", url):
            raise ValueError("INVALID_URL: URL is malformed or exceeds the 2048 character limit.")

        try:
            parsed = urlparse(url)
            hostname = parsed.hostname
        except ValueError as error:
            raise ValueError("INVALID_URL: The URL is malformed.") from error

        if parsed.scheme.lower() not in {"http", "https"} or not hostname:
            raise ValueError("INVALID_URL: Only public HTTP and HTTPS URLs are supported.")
        if parsed.username or parsed.password:
            raise ValueError("INVALID_URL: URLs containing credentials are not supported.")

        hostname = hostname.rstrip(".").lower()
        try:
            address = ipaddress.ip_address(hostname)
        except ValueError:
            if re.fullmatch(r"(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+))*", hostname, re.IGNORECASE):
                raise ValueError("SSRF_ATTEMPT_DETECTED: Non-standard numeric IP addresses are not supported.")
            if (
                hostname in {
                    "localhost",
                    "localhost.localdomain",
                    "broadcasthost",
                    "metadata",
                    "metadata.google.internal",
                }
                or hostname.endswith((".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".test", ".invalid"))
            ):
                raise ValueError("SSRF_ATTEMPT_DETECTED: Local and internal hosts are not supported.")
        else:
            if not address.is_global:
                raise ValueError("SSRF_ATTEMPT_DETECTED: Non-public IP addresses are not supported.")

        return parsed.geturl()

    def _youtube_oembed_metadata(self, url: str) -> Optional[Dict[str, Any]]:
        if not re.match(r"^https?://(?:(?:www|m)\.)?(?:youtube\.com|youtu\.be)/", url, re.IGNORECASE):
            return None

        match = re.search(
            r"(?:youtu\.be/|youtube\.com/(?:watch\?[^#]*?v=|shorts/|embed/|v/))([A-Za-z0-9_-]{11})",
            url,
            re.IGNORECASE,
        )
        if not match:
            return None

        video_id = match.group(1)
        canonical_url = f"https://www.youtube.com/watch?v={video_id}"
        response = requests.get(
            "https://www.youtube.com/oembed",
            params={"url": canonical_url, "format": "json"},
            timeout=10,
        )
        if response.status_code == 404:
            raise ValueError("YouTube video not found, removed, or unavailable.")
        if response.status_code != 200:
            return None

        data = response.json()
        title = data.get("title")
        if not isinstance(title, str) or not title.strip():
            return None

        return {
            "id": video_id,
            "title": title.strip(),
            "author": data.get("author_name") or "Unknown Artist",
            "duration": None,
            "url": canonical_url,
            "thumbnail": data.get("thumbnail_url"),
            "is_url": True,
        }

    def search_or_resolve(self, query_or_url: str) -> Dict[str, Any]:
        """Resolve a direct URL or search query using yt-dlp."""
        clean_input = query_or_url.strip()
        if not clean_input:
            raise ValueError("A search query or media URL is required.")

        is_url = bool(re.match(r"^https?://", clean_input, re.IGNORECASE))
        if re.match(r"^[a-z][a-z0-9+.-]*://", clean_input, re.IGNORECASE) and not is_url:
            raise ValueError("INVALID_URL: Only HTTP and HTTPS URLs are supported.")

        target = self._validate_direct_url(clean_input) if is_url else f"ytsearch1:{clean_input}"

        if is_url:
            oembed_meta = self._youtube_oembed_metadata(target)
            if oembed_meta:
                return oembed_meta

        opts = self._get_base_opts()
        opts["extract_flat"] = "in_playlist"

        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(target, download=False)
        except Exception as e:
            if "cookiefile" in opts:
                logger.warning(f"Resolve with cookies failed ({e}). Retrying without cookies...")
                retry_opts = dict(opts)
                retry_opts.pop("cookiefile", None)
                with yt_dlp.YoutubeDL(retry_opts) as ydl:
                    info = ydl.extract_info(target, download=False)
            else:
                raise

        if not info:
            raise ValueError("No media found for the given query.")

        if "entries" in info and info["entries"]:
            entry = info["entries"][0]
        else:
            entry = info

        video_id = entry.get("id")
        title = entry.get("title") or "Unknown Title"
        author = entry.get("uploader") or entry.get("channel") or "Unknown Artist"
        duration = entry.get("duration") or 0
        webpage_url = entry.get("webpage_url") or (f"https://www.youtube.com/watch?v={video_id}" if video_id else query_or_url)
        thumbnail = entry.get("thumbnail") or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg" if video_id else None

        return {
            "id": video_id,
            "title": title,
            "author": author,
            "duration": duration,
            "url": webpage_url,
            "thumbnail": thumbnail,
            "is_url": is_url
        }

    def download_audio(self, query_or_url: str) -> Dict[str, Any]:
        """Download and convert audio to high-quality MP3 using FFmpeg."""
        meta = self.search_or_resolve(query_or_url)
        video_id = meta["id"] or str(int(time.time()))
        safe_title = sanitize_filename(meta["title"])
        filename = f"{video_id}_{safe_title}.mp3"
        target_path = os.path.join(self.download_dir, filename)

        # Check if already cached on disk
        if os.path.exists(target_path) and os.path.getsize(target_path) > 1024:
            logger.info(f"Using cached audio: {filename}")
            return {
                **meta,
                "file_path": target_path,
                "filename": filename,
                "format": "mp3",
                "type": "audio",
                "filesize": os.path.getsize(target_path),
                "cached": True
            }

        outtmpl = os.path.join(self.download_dir, f"{video_id}_{safe_title}.%(ext)s")
        opts = self._get_base_opts()
        opts.update({
            "format": "ba/b",
            "outtmpl": outtmpl,
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                },
                {
                    "key": "FFmpegMetadata",
                    "add_metadata": True,
                }
            ],
            # 80MB max audio limit
            "max_filesize": 80 * 1024 * 1024,
        })

        self._safe_download(opts, meta["url"])

        if not os.path.exists(target_path):
            # Fallback search for any mp3 matching the video_id
            matched = glob.glob(os.path.join(self.download_dir, f"{video_id}_*.mp3"))
            if matched:
                target_path = matched[0]
                filename = os.path.basename(target_path)
            else:
                raise FileNotFoundError(f"Audio file failed to generate: {filename}")

        return {
            **meta,
            "file_path": target_path,
            "filename": filename,
            "format": "mp3",
            "type": "audio",
            "filesize": os.path.getsize(target_path),
            "cached": False
        }

    def download_video(self, query_or_url: str, max_height: int = 720) -> Dict[str, Any]:
        """Download and merge best video + audio into MP4 using FFmpeg."""
        meta = self.search_or_resolve(query_or_url)
        video_id = meta["id"] or str(int(time.time()))
        safe_title = sanitize_filename(meta["title"])
        filename = f"{video_id}_{safe_title}.mp4"
        target_path = os.path.join(self.download_dir, filename)

        # Check if already cached on disk
        if os.path.exists(target_path) and os.path.getsize(target_path) > 1024:
            logger.info(f"Using cached video: {filename}")
            return {
                **meta,
                "file_path": target_path,
                "filename": filename,
                "format": "mp4",
                "type": "video",
                "filesize": os.path.getsize(target_path),
                "cached": True
            }

        outtmpl = os.path.join(self.download_dir, f"{video_id}_{safe_title}.%(ext)s")
        opts = self._get_base_opts()
        opts.update({
            "format": f"bestvideo[height<={max_height}][vcodec^=avc1]+bestaudio[ext=m4a]/bestvideo[height<={max_height}][ext=mp4]+bestaudio[ext=m4a]/best[height<={max_height}][ext=mp4]/best",
            "outtmpl": outtmpl,
            "merge_output_format": "mp4",
            "postprocessors": [
                {
                    "key": "FFmpegVideoConvertor",
                    "preferedformat": "mp4",
                }
            ],
            # 100MB max video limit for WhatsApp compatibility
            "max_filesize": 100 * 1024 * 1024,
        })

        self._safe_download(opts, meta["url"])

        if not os.path.exists(target_path):
            matched = glob.glob(os.path.join(self.download_dir, f"{video_id}_*.mp4"))
            if matched:
                target_path = matched[0]
                filename = os.path.basename(target_path)
            else:
                raise FileNotFoundError(f"Video file failed to generate: {filename}")

        return {
            **meta,
            "file_path": target_path,
            "filename": filename,
            "format": "mp4",
            "type": "video",
            "filesize": os.path.getsize(target_path),
            "cached": False
        }

    def resolve_spotify_meta(self, query_or_url: str) -> Dict[str, Any]:
        """Resolve real Spotify track metadata using Spotify oEmbed or Web API."""
        clean_input = query_or_url.strip()
        track_match = re.search(
            r"open\.spotify\.com/(?:intl-[a-z]+/)?track/([a-zA-Z0-9]+)",
            clean_input,
            re.IGNORECASE,
        )

        client_id = os.environ.get("SPOTIFY_CLIENT_ID")
        client_secret = os.environ.get("SPOTIFY_CLIENT_SECRET")
        if not client_id or not client_secret:
            # Fallback to official Spotify oEmbed API for track links
            if track_match:
                oembed_url = f"https://open.spotify.com/oembed?url={clean_input}"
                try:
                    resp = requests.get(oembed_url, timeout=10)
                    if resp.status_code == 200:
                        data = resp.json()
                        title = data.get("title", "Spotify Track")
                        return {
                            "id": track_match.group(1),
                            "title": title,
                            "author": "Spotify Artist",
                            "album": None,
                            "thumbnail": data.get("thumbnail_url"),
                            "spotify_url": f"https://open.spotify.com/track/{track_match.group(1)}",
                            "duration": 0,
                            "preview_url": None,
                            "audio_download_available": False,
                            "is_spotify_url": True,
                        }
                except Exception as ex:
                    logger.warning(f"Spotify oEmbed fallback failed: {ex}")
            raise RuntimeError("Spotify search requires configured Spotify API credentials or a direct track link.")

        token_response = requests.post(
            "https://accounts.spotify.com/api/token",
            data={"grant_type": "client_credentials"},
            auth=(client_id, client_secret),
            timeout=10,
        )
        if token_response.status_code != 200:
            raise RuntimeError(f"Spotify authentication provider error: HTTP {token_response.status_code}.")
        access_token = token_response.json().get("access_token")
        if not access_token:
            raise RuntimeError("Spotify authentication provider returned no access token.")

        headers = {"Authorization": f"Bearer {access_token}"}
        track_match = re.search(
            r"open\.spotify\.com/(?:intl-[a-z]+/)?track/([a-zA-Z0-9]+)",
            clean_input,
            re.IGNORECASE,
        )
        if track_match:
            track_response = requests.get(
                f"https://api.spotify.com/v1/tracks/{track_match.group(1)}",
                headers=headers,
                timeout=10,
            )
            if track_response.status_code != 200:
                raise RuntimeError(f"Spotify track provider error: HTTP {track_response.status_code}.")
            track = track_response.json()
        else:
            search_response = requests.get(
                "https://api.spotify.com/v1/search",
                params={"q": clean_input, "type": "track", "limit": 10},
                headers=headers,
                timeout=10,
            )
            if search_response.status_code != 200:
                raise RuntimeError(f"Spotify search provider error: HTTP {search_response.status_code}.")
            tracks = search_response.json().get("tracks", {}).get("items", [])
            normalized_query = clean_input.casefold()
            track = next(
                (
                    item for item in tracks
                    if any(artist.get("name", "").casefold() == normalized_query for artist in item.get("artists", []))
                ),
                tracks[0] if tracks else None,
            )

        if not track or not track.get("id") or not track.get("name") or not track.get("artists"):
            raise ValueError("Spotify did not return a matching public track.")

        album_data = track.get("album") or {}
        artists = [artist.get("name") for artist in track.get("artists", []) if artist.get("name")]
        return {
            "id": track["id"],
            "title": track["name"],
            "author": ", ".join(artists),
            "album": album_data.get("name"),
            "thumbnail": next(
                (image.get("url") for image in album_data.get("images", []) if image.get("url")),
                None,
            ),
            "spotify_url": (track.get("external_urls") or {}).get("spotify")
            or f"https://open.spotify.com/track/{track['id']}",
            "duration": round((track.get("duration_ms") or 0) / 1000),
            "preview_url": track.get("preview_url"),
            "audio_download_available": False,
            "is_spotify_url": bool(track_match),
        }

    def download_spotify(self, query_or_url: str) -> Dict[str, Any]:
        """Spotify's public API provides metadata, not downloadable full-track audio."""
        raise RuntimeError(
            "Spotify does not provide a downloadable full-track audio stream. "
            "Use resolve_spotify_meta() for track metadata."
        )

    def download_slowed(self, query_or_url: str) -> Dict[str, Any]:
        """Download audio and process with FFmpeg slowed + dreamy reverb filter."""
        clean_input = query_or_url.strip()
        is_spotify = bool(re.search(r"open\.spotify\.com/(intl-[a-z]+/)?track/([a-zA-Z0-9]+)", clean_input, re.IGNORECASE))
        
        if is_spotify:
            raise RuntimeError(
                "Spotify does not provide a downloadable full-track audio stream."
            )
        else:
            meta = self.search_or_resolve(clean_input)

        video_id = meta["id"] or str(int(time.time()))
        safe_title = sanitize_filename(meta["title"])
        filename = f"slowed_{video_id}_{safe_title}.mp3"
        slowed_path = os.path.join(self.download_dir, filename)

        if os.path.exists(slowed_path) and os.path.getsize(slowed_path) > 1024:
            logger.info(f"Using cached slowed audio: {filename}")
            return {
                **meta,
                "title": f"{meta['title']} (Slowed + Reverb)",
                "duration": round(meta.get("duration", 0) / 0.88) if meta.get("duration") else 0,
                "file_path": slowed_path,
                "filename": filename,
                "format": "mp3",
                "type": "audio",
                "style": "slowed_reverb",
                "filesize": os.path.getsize(slowed_path),
                "cached": True
            }

        # Obtain base MP3
        base_res = self.download_audio(meta["url"] if meta.get("url") else query_or_url)
        source_path = base_res["file_path"]

        # Run FFmpeg slowed + reverb filter
        ffmpeg_cmd = [
            "ffmpeg", "-y",
            "-i", source_path,
            "-af", "asetrate=44100*0.88,aresample=44100,aecho=0.8:0.88:60:0.4",
            "-b:a", "192k",
            slowed_path
        ]
        proc = subprocess.run(ffmpeg_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if proc.returncode != 0 or not os.path.exists(slowed_path):
            error_msg = proc.stderr.decode('utf-8', errors='ignore') if proc.stderr else 'FFmpeg filter failed'
            raise RuntimeError(f"FFmpeg Slowed+Reverb processing failed: {error_msg}")

        slowed_duration = round(meta.get("duration", 0) / 0.88) if meta.get("duration") else 0
        return {
            **meta,
            "title": f"{meta['title']} (Slowed + Reverb)",
            "duration": slowed_duration,
            "file_path": slowed_path,
            "filename": filename,
            "format": "mp3",
            "type": "audio",
            "style": "slowed_reverb",
            "filesize": os.path.getsize(slowed_path),
            "cached": False
        }

    def cleanup_old_files(self, max_age_seconds: int = 3600) -> int:
        """Clean up downloads older than max_age_seconds (default 1 hour)."""
        now = time.time()
        removed = 0
        for fname in os.listdir(self.download_dir):
            fpath = os.path.join(self.download_dir, fname)
            if os.path.isfile(fpath):
                try:
                    if now - os.path.getmtime(fpath) > max_age_seconds:
                        os.remove(fpath)
                        removed += 1
                except Exception as e:
                    logger.warning(f"Failed to remove {fpath}: {e}")
        return removed
