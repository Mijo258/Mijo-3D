from io import BytesIO
from threading import Event
from unittest import TestCase
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image, PngImagePlugin

from server.app import app
from server.pipeline import PipelineError


API = "/api/reconstructions"
HEADER = {"X-Mijo-Request": "reconstruct"}


def photo(index, comment=""):
    image = Image.new("RGB", (256, 256), (index, 85, 150))
    metadata = PngImagePlugin.PngInfo()
    metadata.add_text("Description", comment)
    output = BytesIO()
    image.save(output, format="PNG", pnginfo=metadata)
    return output.getvalue()


def photos(count):
    return [("photos", (f"{index}.png", photo(index), "image/png")) for index in range(count)]


class ReconstructionAPI(TestCase):
    def test_minimum_is_enforced_without_starting_worker(self):
        with TestClient(app) as client, patch("server.app.resolve_tools") as resolve:
            result = client.post(API, files=photos(11), headers=HEADER)
            self.assertEqual(result.status_code, 422)
            self.assertIn("at least 12", result.json()["detail"])
            resolve.assert_not_called()

    def test_reencoded_identical_pixels_do_not_raise_the_count(self):
        files = photos(11) + [("photos", ("renamed.png", photo(0, "different metadata"), "image/png"))]
        self.assertNotEqual(files[0][1][1], files[-1][1][1])
        with TestClient(app) as client:
            result = client.post(API, files=files, headers=HEADER)
            self.assertEqual(result.status_code, 422)
            self.assertIn("Only 11 distinct", result.json()["detail"])

    def test_file_contents_are_decoded_instead_of_trusting_the_type(self):
        files = photos(11) + [("photos", ("12.png", b"corrupt", "image/png"))]
        with TestClient(app) as client:
            result = client.post(API, files=files, headers=HEADER)
            self.assertEqual(result.status_code, 422)
            self.assertIn("Photo 12 could not be decoded", result.json()["detail"])

    def test_exactly_twelve_start_an_isolated_job(self):
        entered, release = Event(), Event()

        def worker(directory, tools, stage):
            self.assertEqual(len(list((directory / "work" / "photos").glob("*.jpg"))), 12)
            stage("poses")
            entered.set()
            release.wait(timeout=5)
            raise PipelineError("Insufficient camera overlap.")

        with (
            TestClient(app) as client,
            patch("server.app.resolve_tools", return_value={}),
            patch("server.app.reconstruct", side_effect=worker),
        ):
            try:
                created = client.post(API, files=photos(12), headers=HEADER)
                self.assertEqual(created.status_code, 202)
                self.assertTrue(entered.wait(timeout=5))
                url = f"{API}/{created.json()['id']}"
                status = client.get(url)
                self.assertEqual(status.json()["stage"], "poses")
                self.assertIsNone(status.json()["modelUrl"])
                self.assertEqual(client.get(f"{url}/model").status_code, 409)
                self.assertEqual(client.post(API, files=photos(12), headers=HEADER).status_code, 409)
            finally:
                release.set()
            app.state.jobs.worker.submit(lambda: None).result(timeout=5)
            failed = client.get(url).json()
            self.assertEqual(failed["stage"], "failed")
            self.assertEqual(failed["error"], "Insufficient camera overlap.")
            self.assertIsNone(app.state.jobs.active)
