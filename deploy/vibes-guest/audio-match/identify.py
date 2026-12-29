"""Optional operator lookup. Only a fingerprint and duration leave the library.
No track uploads, submissions or writes to music. Keep candidates for review.
"""
import ctypes as c
import os
import re
import stat


def key(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError('Key must be a private regular file')
        value = source.read(256).strip()
    if not re.fullmatch(rb'[A-Za-z0-9_-]{8,128}', value):
        raise ValueError('Invalid key file format')
    return value.decode('ascii')


def encode(frames, *, short_clip=False):
    if not (60 if short_clip else 150) <= len(frames) <= 1000:
        raise ValueError('Invalid sample length')
    lib = c.CDLL('libchromaprint.so.1')
    dest, size = c.c_void_p(), c.c_int()
    array = (c.c_uint32 * len(frames))(*frames)
    if not lib.chromaprint_encode_fingerprint(array, len(frames), 1, c.byref(dest), c.byref(size), 1):
        raise ValueError('Could not encode sample')
    try:
        return c.string_at(dest, size.value).decode('ascii')
    finally:
        lib.chromaprint_dealloc(dest)
