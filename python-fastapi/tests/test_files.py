# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Tests for the existing /files routes."""

from pathlib import Path

from app.models.file_record import FileRecord, FileRepository
from tests.conftest import ALICE, BOB


class TestLocalBackend:
    """GET /files/{id} with STORAGE_BACKEND=local."""

    def test_download_streams_from_disk(self, make_config, make_client):
        """The file bytes are returned directly by the server."""
        client = make_client(make_config(storage_backend="local"))
        created = client.post(
            "/files",
            headers=ALICE,
            files={"file": ("hello.txt", b"hello world", "text/plain")},
        )
        assert created.status_code == 201

        response = client.get(f"/files/{created.json()['id']}", headers=ALICE)

        assert response.status_code == 200
        assert response.content == b"hello world"
        assert "hello.txt" in response.headers["content-disposition"]

    def test_requires_authentication(self, make_config, make_client):
        """A request without a token is rejected before any lookup."""
        client = make_client(make_config())
        assert client.get("/files").status_code == 401

    def test_other_user_gets_404(self, make_config, make_client):
        """A user cannot download or list another user's file."""
        client = make_client(make_config())
        created = client.post(
            "/files",
            headers=ALICE,
            files={"file": ("a.txt", b"secret", "text/plain")},
        ).json()

        assert client.get(f"/files/{created['id']}", headers=BOB).status_code == 404
        assert client.get("/files", headers=BOB).json() == []
        assert len(client.get("/files", headers=ALICE).json()) == 1


class TestS3Backend:
    """GET /files/{id} with STORAGE_BACKEND=s3."""

    def test_download_redirects_to_presigned_url(self, s3_client_factory):
        """An S3-backed file returns a 302 to a presigned URL after auth."""
        client, config, s3 = s3_client_factory()
        created = client.post(
            "/files",
            headers=ALICE,
            files={"file": ("a.txt", b"data", "text/plain")},
        )
        assert created.status_code == 201
        s3.upload_fileobj.assert_called_once()

        response = client.get(
            f"/files/{created.json()['id']}", headers=ALICE, follow_redirects=False
        )

        assert response.status_code == 302
        assert response.headers["location"].startswith("https://")
        params = s3.generate_presigned_url.call_args.kwargs["Params"]
        assert params["Key"].startswith("uploads/alice/")
        assert s3.generate_presigned_url.call_args.kwargs["ExpiresIn"] == 300

    def test_redirect_requires_authentication(self, s3_client_factory):
        """No presigned URL is issued to an unauthenticated caller."""
        client, config, s3 = s3_client_factory()
        response = client.get("/files/abc", follow_redirects=False)
        assert response.status_code == 401
        s3.generate_presigned_url.assert_not_called()

    def test_local_record_still_streams(self, s3_client_factory):
        """A file not yet copied to S3 is streamed from disk."""
        client, config, s3 = s3_client_factory()
        repo = FileRepository(config.database_path)
        local_dir = Path(config.local_storage_dir)
        key = "uploads/alice/legacy-1"
        (local_dir / "uploads" / "alice").mkdir(parents=True)
        (local_dir / key).write_bytes(b"old bytes")
        repo.create(
            FileRecord(
                id="legacy-1",
                owner_id="alice",
                filename="old.txt",
                content_type="text/plain",
                size=9,
                storage_key=key,
                location="local",
                status="ready",
            )
        )

        response = client.get("/files/legacy-1", headers=ALICE, follow_redirects=False)

        assert response.status_code == 200
        assert response.content == b"old bytes"
        s3.generate_presigned_url.assert_not_called()
