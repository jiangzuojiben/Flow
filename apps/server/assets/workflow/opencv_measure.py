"""Flow worker. One request over stdio. Never open project paths or execute graph code."""
import base64
import json
import os
import sys

MAX_BYTES = 6 * 1024 * 1024
MAX_PIXELS = 9 * 1024 * 1024
MAX_SIDE = 8192
# OpenCV checks these before allocating its decoded Mat.
os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = str(MAX_PIXELS)
os.environ["OPENCV_IO_MAX_IMAGE_WIDTH"] = str(MAX_SIDE)
os.environ["OPENCV_IO_MAX_IMAGE_HEIGHT"] = str(MAX_SIDE)
os.environ["OPENCV_OPENCL_RUNTIME"] = "disabled"
os.environ["OPENBLAS_NUM_THREADS"] = "1"
os.environ["OMP_NUM_THREADS"] = "1"


def reply(**kwargs):
    sys.stdout.buffer.write(json.dumps(kwargs, ensure_ascii=True, separators=(",", ":")).encode("ascii"))


try:
    import cv2 as cv
    import numpy as np

    cv.setNumThreads(1)
    ENGINE = "OpenCV " + cv.__version__ + " / NumPy " + np.__version__
except Exception:
    reply(error="dependencies")
    sys.exit(0)


class Invalid(Exception):
    pass


def dimensions(image):
    height, width = image.shape[:2]
    return {"width": width, "height": height}


def animated(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        offset = 8
        while offset + 12 <= len(data):
            kind = data[offset + 4:offset + 8]
            if kind == b"acTL":
                return True
            if kind in (b"IDAT", b"IEND"):
                break
            offset += 12 + int.from_bytes(data[offset:offset + 4], "big")
    return data[8:16] == b"WEBPVP8X" and len(data) > 20 and bool(data[20] & 2)


def decode(encoded, side):
    data = base64.b64decode(encoded, validate=True)
    if not 0 < len(data) <= MAX_BYTES:
        raise Invalid(side)
    if animated(data):
        raise Invalid("animated")
    if not (data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")) or
            (data[:4] == b"RIFF" and data[8:12] == b"WEBP")):
        raise Invalid(side)
    try:
        image = cv.imdecode(np.frombuffer(data, dtype=np.uint8), cv.IMREAD_UNCHANGED)
    except cv.error:
        raise Invalid(side) from None
    if image is None or image.dtype not in (np.uint8, np.uint16):
        raise Invalid(side)
    h, w = image.shape[:2]
    if w * h > MAX_PIXELS or max(w, h) > MAX_SIDE:
        raise Invalid(side)
    if image.dtype == np.uint16:
        image = cv.convertScaleAbs(image, alpha=1.0 / 257.0)
    if image.ndim == 2:
        return cv.cvtColor(image, cv.COLOR_GRAY2BGRA)
    if image.shape[2] == 3:
        return cv.cvtColor(image, cv.COLOR_BGR2BGRA)
    if image.shape[2] != 4:
        raise Invalid(side)
    # Ignore hidden color under transparent pixels, but still measure opacity.
    alpha = image[:, :, 3]
    for channel in range(3):
        image[:, :, channel] = cv.multiply(image[:, :, channel], alpha, scale=1.0 / 255.0)
    return image


def png(image):
    ok, payload = cv.imencode(".png", image, [cv.IMWRITE_PNG_COMPRESSION, 3])
    if not ok:
        raise Invalid("encode")
    if payload.size > MAX_BYTES:
        return None
    return base64.b64encode(payload).decode("ascii")


def measure(request):
    tolerance = request["tolerance"]
    if type(tolerance) is not int or not 0 <= tolerance <= 254:
        raise Invalid("params")
    rectangles = request["ignore"]
    if not isinstance(rectangles, list) or len(rectangles) > 32:
        raise Invalid("ignore")
    a = decode(request["baseline"], "baseline")
    b = decode(request["candidate"], "candidate")
    info = {"engine": ENGINE, "baseline": dimensions(a), "candidate": dimensions(b),
            "tolerance": tolerance, "ignore": rectangles}
    if a.shape != b.shape:
        # Never rescale, align or report invented pixel counts for different grids.
        return {"metrics": {**info, "status": "size_mismatch"}}
    height, width = a.shape[:2]
    region = np.full((height, width), 255, dtype=np.uint8)
    for rect in rectangles:
        if not isinstance(rect, list) or len(rect) != 4 or any(type(n) is not int for n in rect):
            raise Invalid("ignore")
        x, y, w, h = rect
        if min(x, y) < 0 or min(w, h) < 1 or x + w > width or y + h > height:
            raise Invalid("ignore")
        region[y:y+h, x:x+w] = 0
    compared = cv.countNonZero(region)
    if not compared:
        raise Invalid("empty")
    delta = cv.absdiff(a, b)
    del a
    peak = np.max(delta, axis=2)
    del delta
    cv.bitwise_and(peak, region, dst=peak)
    _, mask = cv.threshold(peak, tolerance, 255, cv.THRESH_BINARY)
    changed = cv.countNonZero(mask)
    bounds = list(cv.boundingRect(mask)) if changed else None
    stats = {**info, "status": "compared", "comparedPixels": compared,
             "ignoredPixels": width * height - compared, "changedPixels": changed,
             "maxDelta": int(peak.max()), "deltaSum": int(peak.sum(dtype=np.uint64)), "bounds": bounds}
    del peak
    # The mask is exact. Only the companion overlay uses an expanded outline.
    mono = cv.cvtColor(b, cv.COLOR_BGRA2GRAY)
    del b
    overlay = cv.cvtColor(cv.convertScaleAbs(mono, alpha=0.48, beta=24), cv.COLOR_GRAY2BGR)
    del mono
    if changed:
        ring = cv.dilate(mask, np.ones((5, 5), dtype=np.uint8))
        overlay[ring != 0] = (41, 196, 255)
        overlay[mask != 0] = (63, 63, 249)
        del ring
    if compared != width * height:
        overlay[region == 0] = (150, 92, 43)
    diff = png(overlay)
    if diff is None:
        # Keep exact dimensions for noisy photographs that exceed the archive budget.
        overlay[mask == 0] = (44, 39, 35)
        overlay[region == 0] = (150, 92, 43)
        diff = png(overlay)
        stats["flatOverlay"] = True
    del overlay
    mask[region == 0] = 127
    binary = png(mask)
    if diff is None or binary is None:
        raise Invalid("encode")
    return {"metrics": stats, "diff": diff, "mask": binary}


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--probe"]:
            # Import alone does not guarantee the required codec is present.
            probe = np.zeros((2, 2, 4), dtype=np.uint8)
            decode(png(probe), "codec")
            reply(engine=ENGINE)
        else:
            payload = sys.stdin.buffer.read(17 * 1024 * 1024 + 1)
            if len(payload) > 17 * 1024 * 1024:
                raise Invalid("params")
            reply(**measure(json.loads(payload)))
    except Invalid as invalid:
        reply(error=str(invalid))
    except Exception:
        # Do not echo arbitrary input or local filesystem paths to the caller.
        reply(error="measure")
