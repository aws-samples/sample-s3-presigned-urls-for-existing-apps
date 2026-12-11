# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Shared fixtures. No test calls AWS; boto3 is mocked."""

import base64
import hashlib
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.config import AppConfig, get_config
from app.main import create_app

ALICE = {"Authorization": "Bearer test-token-alice"}
BOB = {"Authorization": "Bearer test-token-bob"}
MIB = 1024 * 1024


def sha256_b64(data: bytes) -> str:
    """Return the base64 SHA-256 digest of data.

    Args:
        data: Bytes to hash.

    Returns:
        The base64-encoded digest.
    """
    return base64.b64encode(hashlib.sha256(data).digest()).decode()


@pytest.fixture
def make_config(tmp_path):
    """Return a factory that builds an AppConfig using temporary paths."""

    def _make(**overrides) -> AppConfig:
        values = dict(
            local_storage_dir=str(tmp_path / "files"),
            database_path=str(tmp_path / "app.db"),
            s3_bucket="amzn-s3-demo-bucket",
            auth_tokens={"test-token-alice": "alice", "test-token-bob": "bob"},
            multipart_threshold_bytes=10 * MIB,
            multipart_part_size_bytes=5 * MIB,
        )
        values.update(overrides)
        return AppConfig(**values)

    return _make


@pytest.fixture
def make_client():
    """Return a factory that builds a TestClient for a given config."""

    def _make(config: AppConfig) -> TestClient:
        app = create_app()
        app.dependency_overrides[get_config] = lambda: config
        return TestClient(app)

    return _make


@pytest.fixture
def s3_mock():
    """Replace the module-level boto3 S3 client with a MagicMock."""
    with patch("app.storage.s3.s3_client") as client:
        client.generate_presigned_url.return_value = (
            "https://amzn-s3-demo-bucket.s3.amazonaws.com/signed"
        )
        client.generate_presigned_post.return_value = {
            "url": "https://amzn-s3-demo-bucket.s3.amazonaws.com/",
            "fields": {"key": "k", "policy": "p"},
        }
        client.create_multipart_upload.return_value = {"UploadId": "upload-123"}
        yield client


@pytest.fixture
def s3_client_factory(make_config, make_client, s3_mock):
    """Return a TestClient using the s3 backend, plus its config and mock."""

    def _make(**overrides):
        config = make_config(storage_backend="s3", **overrides)
        return make_client(config), config, s3_mock

    return _make
