"""Durable file writes shared by every maintenance step."""
import os
from pathlib import Path
import tempfile


def atomic(path, data, mode=0o600):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as f:
            os.fchmod(fd, mode)
            f.write(data)
            f.flush()
            os.fsync(fd)
        os.replace(name, path)
        flush(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def flush(directory):
    fd = os.open(directory, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
