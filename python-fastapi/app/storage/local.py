# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Local disk storage backend (the original behavior of the app)."""

import logging
import shutil
from pathlib import Path
from typing import BinaryIO

from fastapi import Response
from fastapi.responses import FileResponse

from app.storage import StorageBackend, build_content_disposition

logger = logging.getLogger(__name__)


class LocalStorage(StorageBackend):
    """Stores files under a root directory on local disk.

    Attributes:
        root: Resolved root directory.
    """

    def __init__(self, root: str) -> None:
        """Create the backend and its root directory.

        Args:
            root: Directory that holds all files.
        """
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _path_for(self, key: str) -> Path:
        """Resolve a key to a path inside the root.

        Args:
            key: Server-generated storage key.

        Returns:
            The absolute path.

        Raises:
            ValueError: If the key escapes the root directory.
        """
        path = (self.root / key).resolve()
        if self.root not in path.parents:
            raise ValueError("Storage key resolves outside the storage root")
        return path

    def save(self, fileobj: BinaryIO, key: str, content_type: str) -> None:
        """Copy a file object to disk.

        Args:
            fileobj: Readable binary file positioned at the start.
            key: Server-generated storage key.
            content_type: Media type (unused for local disk).
        """
        path = self._path_for(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "wb") as out:
            shutil.copyfileobj(fileobj, out)

    def download_response(
        self, key: str, filename: str, content_type: str, expires_in: int
    ) -> Response:
        """Stream a file from disk.

        Args:
            key: Storage key.
            filename: Original file name for Content-Disposition.
            content_type: Media type to serve.
            expires_in: Unused for local disk.

        Returns:
            A FileResponse that streams the file.

        Raises:
            FileNotFoundError: If the file is not on disk.
        """
        path = self._path_for(key)
        if not path.is_file():
            raise FileNotFoundError(key)
        return FileResponse(
            path,
            media_type=content_type,
            headers={
                "Content-Disposition": build_content_disposition(filename),
                "X-Content-Type-Options": "nosniff",
            },
        )
