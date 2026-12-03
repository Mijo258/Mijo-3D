"""Bundle OpenMVS's geometry and texture sidecars into one glTF 2.0 file."""

from base64 import b64decode
import json
from pathlib import Path
import struct
from urllib.parse import unquote, unquote_to_bytes, urlsplit


HEADER = struct.Struct("<4sII")
CHUNK = struct.Struct("<I4s")


def read_resource(uri: str, directory: Path) -> bytes:
    if uri.startswith("data:"):
        descriptor, separator, payload = uri.partition(",")
        if not separator:
            raise ValueError("Malformed data URI")
        if descriptor.endswith(";base64"):
            return b64decode(unquote_to_bytes(payload), validate=True)
        return unquote_to_bytes(payload)

    parts = urlsplit(uri)
    relative = Path(unquote(parts.path))
    if parts.scheme or parts.netloc or parts.query or parts.fragment or relative.is_absolute():
        raise ValueError("Unexpected GLB resource address")
    path = (directory / relative).resolve()
    if not path.is_relative_to(directory):
        raise ValueError("GLB resource is outside the reconstruction workspace")
    return path.read_bytes()


def bundle_glb(source: Path, target: Path):
    data = source.read_bytes()
    if HEADER.unpack_from(data) != (b"glTF", 2, len(data)):
        raise ValueError("Invalid GLB header")
    json_length, kind = CHUNK.unpack_from(data, HEADER.size)
    start = HEADER.size + CHUNK.size
    end = start + json_length
    if kind != b"JSON" or end > len(data) or json_length % 4:
        raise ValueError("Invalid GLB JSON chunk")
    document = json.loads(data[start:end])
    if not document["meshes"] or not document["textures"] or not document["images"]:
        raise ValueError("The export does not contain a textured surface")
    embedded = memoryview(data)[0:0]
    if end < len(data):
        length, kind = CHUNK.unpack_from(data, end)
        start = end + CHUNK.size
        if kind != b"BIN\x00" or start + length != len(data) or length % 4:
            raise ValueError("Invalid GLB binary chunk")
        embedded = memoryview(data)[start:start + length]

    directory = source.parent.resolve()
    payload = bytearray()

    def append(blob):
        payload.extend(b"\x00" * (-len(payload) % 4))
        offset = len(payload)
        payload.extend(blob)
        return offset

    offsets = []
    buffers = document["buffers"]
    for index, buffer in enumerate(buffers):
        if "uri" in buffer:
            blob = read_resource(buffer["uri"], directory)
        elif index == 0:
            blob = embedded
        else:
            raise ValueError("Missing GLB buffer")
        length = buffer["byteLength"]
        if length <= 0 or len(blob) < length:
            raise ValueError("Incomplete GLB buffer")
        offsets.append(append(blob[:length]))

    views = document["bufferViews"]
    for view in views:
        index = view["buffer"]
        offset = view.get("byteOffset", 0)
        if index < 0 or offset < 0 or offset + view["byteLength"] > buffers[index]["byteLength"]:
            raise ValueError("GLB buffer view extends outside its buffer")
        view["byteOffset"] = offsets[index] + offset
        view["buffer"] = 0

    for image in document["images"]:
        if "uri" not in image:
            if not 0 <= image["bufferView"] < len(views):
                raise ValueError("Missing texture buffer view")
            continue
        blob = read_resource(image.pop("uri"), directory)
        if blob.startswith(b"\x89PNG\r\n\x1a\n"):
            mime = "image/png"
        elif blob.startswith(b"\xff\xd8\xff"):
            mime = "image/jpeg"
        else:
            raise ValueError("Unexpected OpenMVS texture format")
        offset = append(blob)
        image.update(bufferView=len(views), mimeType=mime)
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(blob)})

    document["buffers"] = [{"byteLength": len(payload)}]
    payload.extend(b"\x00" * (-len(payload) % 4))
    metadata = json.dumps(document, separators=(",", ":"), allow_nan=False).encode("utf-8")
    metadata += b" " * (-len(metadata) % 4)
    total = HEADER.size + 2 * CHUNK.size + len(metadata) + len(payload)
    temporary = target.with_suffix(".glb.tmp")
    with temporary.open("wb") as file:
        file.write(HEADER.pack(b"glTF", 2, total))
        file.write(CHUNK.pack(len(metadata), b"JSON"))
        file.write(metadata)
        file.write(CHUNK.pack(len(payload), b"BIN\x00"))
        file.write(payload)
    temporary.replace(target)
