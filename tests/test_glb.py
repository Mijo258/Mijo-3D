import json
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
from unittest import TestCase

from PIL import Image

from server.glb import CHUNK, HEADER, bundle_glb


class GLBPackaging(TestCase):
    def test_bundles_sidecars_and_keeps_buffer_views_aligned(self):
        geometry = struct.pack("<9f6f", 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1)
        indices = struct.pack("<3H", 0, 1, 2)
        with TemporaryDirectory() as directory:
            directory = Path(directory)
            source = directory / "textured.glb"
            target = directory / "model.glb"
            (directory / "indices.bin").write_bytes(indices)
            texture = directory / "texture atlas.png"
            Image.new("RGB", (2, 2), (150, 100, 50)).save(texture)
            document = {
                "asset": {"version": "2.0"},
                "scenes": [{"nodes": [0]}],
                "nodes": [{"mesh": 0}],
                "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "TEXCOORD_0": 1}, "indices": 2, "material": 0}]}],
                "accessors": [
                    {"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [1, 1, 0]},
                    {"bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC2"},
                    {"bufferView": 2, "componentType": 5123, "count": 3, "type": "SCALAR"},
                ],
                "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
                "textures": [{"source": 0}],
                "images": [{"uri": "texture%20atlas.png"}],
                "buffers": [{"byteLength": len(geometry)}, {"uri": "indices.bin", "byteLength": len(indices)}],
                "bufferViews": [
                    {"buffer": 0, "byteLength": 36},
                    {"buffer": 0, "byteOffset": 36, "byteLength": 24},
                    {"buffer": 1, "byteLength": len(indices)},
                ],
            }
            metadata = json.dumps(document).encode()
            metadata += b" " * (-len(metadata) % 4)
            total = HEADER.size + 2 * CHUNK.size + len(metadata) + len(geometry)
            source.write_bytes(
                HEADER.pack(b"glTF", 2, total) + CHUNK.pack(len(metadata), b"JSON") + metadata
                + CHUNK.pack(len(geometry), b"BIN\x00") + geometry
            )

            bundle_glb(source, target)

            data = target.read_bytes()
            self.assertEqual(HEADER.unpack_from(data), (b"glTF", 2, len(data)))
            length, kind = CHUNK.unpack_from(data, HEADER.size)
            self.assertEqual(kind, b"JSON")
            start = HEADER.size + CHUNK.size
            bundled = json.loads(data[start:start + length])
            binary = data[start + length + CHUNK.size:]
            self.assertEqual(len(bundled["buffers"]), 1)
            self.assertNotIn("uri", bundled["buffers"][0])
            self.assertEqual(binary[:len(geometry)], geometry)
            faces = bundled["bufferViews"][2]
            self.assertEqual(faces["buffer"], 0)
            self.assertEqual(binary[faces["byteOffset"]:faces["byteOffset"] + faces["byteLength"]], indices)
            image = bundled["images"][0]
            self.assertNotIn("uri", image)
            self.assertEqual(image["mimeType"], "image/png")
            atlas = bundled["bufferViews"][image["bufferView"]]
            self.assertEqual(atlas["byteOffset"] % 4, 0)
            self.assertEqual(binary[atlas["byteOffset"]:atlas["byteOffset"] + atlas["byteLength"]], texture.read_bytes())
