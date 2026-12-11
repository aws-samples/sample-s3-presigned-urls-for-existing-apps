# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Storage interface and backend selection."""

import re
from abc import ABC, abstractmethod
from typing import BinaryIO
from urllib.parse import quote

from fastapi import Response

from app.config import AppConfig


class StorageBackend(ABC):
    """Interface implemented by the local and S3 backends."""

    @abstractmethod
    def save(self, fileobj: BinaryIO, key: str, content_type: str) -> None:
        """Store the contents of a file object under a key.

        Args:
            fileobj: Readable binary file positioned at the start.
            key: Server-generated storage key.
            content_type: Media type of the file.
        """

    @abstractmethod
    def download_response(
        self, key: str, filename: str, content_type: str, expires_in: int
    ) -> Response:
        """Build the HTTP response that serves a stored file.

        Args:
            key: Storage key.
            filename: Original file name for Content-Disposition.
            content_type: Media type to serve.
            expires_in: Lifetime in seconds for backends that issue URLs.

        Returns:
            A streaming response (local) or a 302 redirect (S3).

        Raises:
            FileNotFoundError: If the file is missing from the backend.
        """


def build_content_disposition(filename: str) -> str:
    """Build an attachment Content-Disposition header value.

    Args:
        filename: Original file name.

    Returns:
        A header value with an ASCII fallback and an RFC 5987 UTF-8 name.
    """
    ascii_name = re.sub(r"[^A-Za-z0-9._ -]", "_", filename) or "download"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}"


def get_storage(location: str, config: AppConfig) -> StorageBackend:
    """Return the backend for a storage location.

    Args:
        location: "local" or "s3".
        config: Application settings.

    Returns:
        The matching backend.

    Raises:
        ValueError: If the location is unknown.
    """
    # Imported here so the S3 module (and its boto3 client) loads only when used.
    if location == "local":
        from app.storage.local import LocalStorage

        return LocalStorage(config.local_storage_dir)
    if location == "s3":
        from app.storage.s3 import S3Storage

        return S3Storage(config.s3_bucket)
    raise ValueError(f"Unknown storage location: {location!r}")
