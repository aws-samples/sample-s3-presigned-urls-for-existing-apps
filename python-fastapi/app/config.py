# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Application configuration loaded from environment variables."""

import json
import logging
import os
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Mapping, Tuple

logger = logging.getLogger(__name__)

MAX_PRESIGNED_EXPIRY_SECONDS = 604800  # 7 days, the SigV4 presigned URL limit
MIN_PART_SIZE_BYTES = 5 * 1024 * 1024  # S3 minimum size for all but the last part
MAX_MULTIPART_PARTS = 10000  # S3 limit on parts per multipart upload
VALID_BACKENDS = ("local", "s3")

DEFAULT_CONTENT_TYPES = "image/png,image/jpeg,image/gif,application/pdf,text/plain"


class ConfigurationError(Exception):
    """Raised when an environment variable holds an invalid value."""


@dataclass(frozen=True)
class AppConfig:
    """Immutable application settings.

    Attributes:
        storage_backend: Either "local" or "s3".
        local_storage_dir: Directory for files stored on local disk.
        database_path: SQLite database file for file metadata.
        s3_bucket: Bucket name. Required when storage_backend is "s3".
        upload_url_expiry_seconds: Lifetime of presigned upload URLs.
        download_url_expiry_seconds: Lifetime of presigned download URLs.
        max_upload_size_bytes: Largest file the API accepts.
        allowed_content_types: Lowercase media types the API accepts.
        multipart_threshold_bytes: Files larger than this use multipart upload.
        multipart_part_size_bytes: Size of each multipart part.
        auth_tokens: DEVELOPMENT ONLY map of bearer token to user ID. This
            stand-in for real authentication is not suitable for production.
    """

    storage_backend: str = "local"
    local_storage_dir: str = "./data/files"
    database_path: str = "./data/app.db"
    s3_bucket: str = ""
    upload_url_expiry_seconds: int = 300
    download_url_expiry_seconds: int = 300
    max_upload_size_bytes: int = 1024 * 1024 * 1024
    allowed_content_types: Tuple[str, ...] = tuple(DEFAULT_CONTENT_TYPES.split(","))
    multipart_threshold_bytes: int = 100 * 1024 * 1024
    multipart_part_size_bytes: int = 16 * 1024 * 1024
    auth_tokens: Mapping[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        """Validate the settings.

        Raises:
            ConfigurationError: If any setting is invalid.
        """
        if self.storage_backend not in VALID_BACKENDS:
            raise ConfigurationError(
                f"STORAGE_BACKEND must be one of {VALID_BACKENDS}, "
                f"got {self.storage_backend!r}"
            )
        if self.storage_backend == "s3" and not self.s3_bucket:
            raise ConfigurationError("S3_BUCKET_NAME is required when using s3")
        for name, value in (
            ("UPLOAD_URL_EXPIRY_SECONDS", self.upload_url_expiry_seconds),
            ("DOWNLOAD_URL_EXPIRY_SECONDS", self.download_url_expiry_seconds),
        ):
            if not 1 <= value <= MAX_PRESIGNED_EXPIRY_SECONDS:
                raise ConfigurationError(
                    f"{name} must be between 1 and {MAX_PRESIGNED_EXPIRY_SECONDS} "
                    f"seconds (7 days), got {value}"
                )
        if self.max_upload_size_bytes < 1:
            raise ConfigurationError("MAX_UPLOAD_SIZE_BYTES must be positive")
        if self.multipart_threshold_bytes < 1:
            raise ConfigurationError("MULTIPART_THRESHOLD_BYTES must be positive")
        if self.multipart_part_size_bytes < MIN_PART_SIZE_BYTES:
            raise ConfigurationError(
                f"MULTIPART_PART_SIZE_BYTES must be at least {MIN_PART_SIZE_BYTES}"
            )
        max_parts = -(-self.max_upload_size_bytes // self.multipart_part_size_bytes)
        if max_parts > MAX_MULTIPART_PARTS:
            raise ConfigurationError(
                "MAX_UPLOAD_SIZE_BYTES / MULTIPART_PART_SIZE_BYTES exceeds "
                f"{MAX_MULTIPART_PARTS} parts"
            )

    @classmethod
    def from_env(cls) -> "AppConfig":
        """Build a configuration from environment variables.

        Returns:
            A validated AppConfig.

        Raises:
            ConfigurationError: If a variable cannot be parsed or is invalid.
        """
        defaults = cls()
        content_types = os.environ.get("ALLOWED_CONTENT_TYPES", DEFAULT_CONTENT_TYPES)
        return cls(
            storage_backend=os.environ.get("STORAGE_BACKEND", "local").lower(),
            local_storage_dir=os.environ.get(
                "LOCAL_STORAGE_DIR", defaults.local_storage_dir
            ),
            database_path=os.environ.get("DATABASE_PATH", defaults.database_path),
            s3_bucket=os.environ.get("S3_BUCKET_NAME", ""),
            upload_url_expiry_seconds=_env_int(
                "UPLOAD_URL_EXPIRY_SECONDS", defaults.upload_url_expiry_seconds
            ),
            download_url_expiry_seconds=_env_int(
                "DOWNLOAD_URL_EXPIRY_SECONDS", defaults.download_url_expiry_seconds
            ),
            max_upload_size_bytes=_env_int(
                "MAX_UPLOAD_SIZE_BYTES", defaults.max_upload_size_bytes
            ),
            allowed_content_types=tuple(
                item.strip().lower()
                for item in content_types.split(",")
                if item.strip()
            ),
            multipart_threshold_bytes=_env_int(
                "MULTIPART_THRESHOLD_BYTES", defaults.multipart_threshold_bytes
            ),
            multipart_part_size_bytes=_env_int(
                "MULTIPART_PART_SIZE_BYTES", defaults.multipart_part_size_bytes
            ),
            auth_tokens=_env_tokens(),
        )


def _env_int(name: str, default: int) -> int:
    """Read an integer environment variable.

    Args:
        name: Environment variable name.
        default: Value to use when the variable is unset.

    Returns:
        The parsed integer.

    Raises:
        ConfigurationError: If the value is not an integer.
    """
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        return int(raw)
    except ValueError as exc:
        raise ConfigurationError(f"{name} must be an integer, got {raw!r}") from exc


def _env_tokens() -> Mapping[str, str]:
    """Read the development-only token map from DEV_AUTH_TOKENS.

    DEVELOPMENT ONLY. Replace this with a real identity provider before
    using the pattern in production. With no tokens configured, every
    request is rejected.

    Returns:
        A map of bearer token to user ID.

    Raises:
        ConfigurationError: If the value is not a JSON object of strings.
    """
    raw = os.environ.get("DEV_AUTH_TOKENS", "")
    if not raw:
        logger.warning("DEV_AUTH_TOKENS is empty; all requests will be rejected")
        return {}
    try:
        tokens = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ConfigurationError("DEV_AUTH_TOKENS must be valid JSON") from exc
    if not isinstance(tokens, dict) or not all(
        isinstance(k, str) and isinstance(v, str) and v for k, v in tokens.items()
    ):
        raise ConfigurationError("DEV_AUTH_TOKENS must map token strings to user IDs")
    return tokens


@lru_cache(maxsize=1)
def get_config() -> AppConfig:
    """Return the cached application configuration.

    Returns:
        The AppConfig built from the environment on first call.

    Raises:
        ConfigurationError: If the environment is invalid.
    """
    return AppConfig.from_env()
