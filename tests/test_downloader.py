import os
import tempfile
import unittest
from unittest.mock import Mock, patch

import app as flask_app
from downloader import MediaDownloader


class MediaDownloaderTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.downloader = MediaDownloader(self.temp_dir.name)

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_base_options_use_default_youtube_clients_without_account_cookies(self):
        with patch.dict(os.environ, {"YOUTUBE_COOKIES_PATH": "unused-cookies.txt"}):
            options = self.downloader._get_base_opts()

        self.assertNotIn("cookiefile", options)
        self.assertNotIn("extractor_args", options)

    def test_direct_urls_reject_private_hosts_and_non_http_protocols(self):
        unsafe_urls = [
            "http://127.0.0.1:8080/private",
            "http://192.168.1.10/media.mp4",
            "http://[::1]/private",
            "http://2130706433/private",
            "http://0x7f.0.0.1/private",
            "http://service.internal/video",
            "ftp://example.com/video.mp4",
        ]
        with patch("downloader.yt_dlp.YoutubeDL") as youtube_dl:
            for url in unsafe_urls:
                with self.subTest(url=url), self.assertRaises(ValueError):
                    self.downloader.search_or_resolve(url)

        youtube_dl.assert_not_called()

    def test_video_format_selection_does_not_fall_back_above_max_height(self):
        metadata = {
            "id": "test-video",
            "title": "Test video",
            "author": "Test channel",
            "url": "https://www.youtube.com/watch?v=test-video",
        }
        with patch.object(self.downloader, "search_or_resolve", return_value=metadata), patch.object(
            self.downloader, "_safe_download"
        ) as safe_download, patch("downloader.glob.glob", return_value=[]):
            with self.assertRaises(FileNotFoundError):
                self.downloader.download_video("Test video", max_height=360)

        format_selector = safe_download.call_args.args[0]["format"]
        self.assertNotRegex(format_selector, r"/best$")
        self.assertIn("best[height<=360]", format_selector)

    @patch("downloader.requests.get")
    def test_public_youtube_oembed_metadata_uses_canonical_video_id(self, mock_get):
        response = Mock(status_code=200)
        response.json.return_value = {
            "title": "Public test video",
            "author_name": "Test channel",
            "thumbnail_url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        }
        mock_get.return_value = response

        result = self.downloader.search_or_resolve(
            "https://youtube.com/shorts/dQw4w9WgXcQ"
        )

        self.assertEqual(result["id"], "dQw4w9WgXcQ")
        self.assertEqual(result["title"], "Public test video")
        mock_get.assert_called_once_with(
            "https://www.youtube.com/oembed",
            params={
                "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                "format": "json",
            },
            timeout=10,
        )

    def test_spotify_search_returns_official_metadata_only(self):
        token_response = Mock(status_code=200)
        token_response.json.return_value = {"access_token": "test-token"}
        track_response = Mock(status_code=200)
        track_response.json.return_value = {
            "tracks": {
                "items": [{
                    "id": "nf-track-id",
                    "name": "The Search",
                    "duration_ms": 248000,
                    "preview_url": None,
                    "external_urls": {
                        "spotify": "https://open.spotify.com/track/nf-track-id"
                    },
                    "artists": [{"name": "NF"}],
                    "album": {
                        "name": "The Search",
                        "images": [{"url": "https://i.scdn.co/image/test-cover"}],
                    },
                }],
            },
        }
        with patch("downloader.requests.post") as mock_post, patch(
            "downloader.requests.get"
        ) as mock_get, patch.dict(
            os.environ,
            {
                "SPOTIFY_CLIENT_ID": "test-client-id",
                "SPOTIFY_CLIENT_SECRET": "test-client-secret",
            },
        ):
            mock_post.return_value = token_response
            mock_get.return_value = track_response
            result = self.downloader.resolve_spotify_meta("NF")

        self.assertEqual(result["title"], "The Search")
        self.assertEqual(result["author"], "NF")
        self.assertEqual(result["duration"], 248)
        self.assertFalse(result["audio_download_available"])
        self.assertEqual(result["spotify_url"], "https://open.spotify.com/track/nf-track-id")
        self.assertNotIn("download_url", result)

    def test_spotify_full_track_download_is_explicitly_unsupported(self):
        with self.assertRaisesRegex(RuntimeError, "does not provide a downloadable"):
            self.downloader.download_spotify("NF")


class MediaApiTests(unittest.TestCase):
    def setUp(self):
        self.client = flask_app.app.test_client()

    def test_spotify_download_returns_422_without_calling_downloader(self):
        with patch.object(flask_app, "downloader") as mocked_downloader:
            response = self.client.post(
                "/api/v1/download",
                json={
                    "url": "https://open.spotify.com/track/example",
                    "format": "spotify",
                },
            )

        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json["code"], "CAPABILITY_UNSUPPORTED")
        mocked_downloader.download_spotify.assert_not_called()

    def test_unknown_download_format_is_rejected_without_downloading_video(self):
        with patch.object(flask_app, "downloader") as mocked_downloader:
            response = self.client.post(
                "/api/v1/download",
                json={"url": "Believer", "format": "document"},
            )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json["code"], "INVALID_REQUEST")
        mocked_downloader.download_video.assert_not_called()

    def test_image_download_is_explicitly_unsupported(self):
        with patch.object(flask_app, "downloader") as mocked_downloader:
            response = self.client.post(
                "/api/v1/download",
                json={"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "format": "image"},
            )

        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json["code"], "CAPABILITY_UNSUPPORTED")
        mocked_downloader.download_video.assert_not_called()

    def test_private_network_url_is_rejected_by_download_api(self):
        response = self.client.post(
            "/api/v1/download",
            json={"url": "http://127.0.0.1:8080/private", "format": "audio"},
        )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json["code"], "SSRF_ATTEMPT_DETECTED")

    def test_legacy_song_endpoint_rejects_non_object_json_body(self):
        response = self.client.post("/api/song", json=["not", "an", "object"])

        self.assertEqual(response.status_code, 400)
        self.assertIn("non-empty string", response.json["error"])

    def test_download_endpoint_supports_byte_range_requests(self):
        with tempfile.TemporaryDirectory() as download_dir:
            file_path = os.path.join(download_dir, "sample.mp3")
            with open(file_path, "wb") as media_file:
                media_file.write(b"0123456789")

            with patch.object(flask_app, "DOWNLOADS_DIR", download_dir):
                response = self.client.get(
                    "/api/download/sample.mp3",
                    headers={"Range": "bytes=2-5"},
                )

            try:
                self.assertEqual(response.status_code, 206)
                self.assertEqual(response.data, b"2345")
                self.assertEqual(response.headers["Content-Range"], "bytes 2-5/10")
            finally:
                response.close()

    def test_spotify_metadata_route_uses_official_track_resolver(self):
        spotify_metadata = {
            "id": "nf-track-id",
            "title": "The Search",
            "author": "NF",
            "album": "The Search",
            "duration": 248,
            "thumbnail": "https://i.scdn.co/image/test-cover",
            "spotify_url": "https://open.spotify.com/track/nf-track-id",
            "preview_url": None,
        }
        with patch.object(
            flask_app.downloader,
            "resolve_spotify_meta",
            return_value=spotify_metadata,
        ) as resolve_spotify, patch.object(
            flask_app.downloader, "search_or_resolve"
        ) as resolve_youtube:
            response = self.client.post(
                "/api/v1/metadata",
                json={"url": "https://open.spotify.com/track/nf-track-id"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["platform"], "spotify")
        self.assertTrue(response.json["metadata_only"])
        self.assertFalse(response.json["audio_download_available"])
        self.assertEqual(response.json["data"]["title"], "The Search")
        resolve_spotify.assert_called_once()
        resolve_youtube.assert_not_called()

    def test_youtube_bot_check_returns_provider_restriction_without_cookie_advice(self):
        with patch.object(flask_app.downloader, "search_or_resolve") as resolve:
            resolve.side_effect = RuntimeError("Sign in to confirm you're not a bot")
            response = self.client.get(
                "/api/v1/metadata?url=https://www.youtube.com/watch?v=dQw4w9WgXcQ"
            )

        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json["code"], "PROVIDER_RESTRICTED")
        self.assertNotIn("cookies", response.json["message"].lower())


if __name__ == "__main__":
    unittest.main()
