# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Tests for the /api upload and download URL routes."""

import json
import logging

from botocore.exceptions import ClientError

from app.models.file_record import FileRepository
from tests.conftest import ALICE, BOB, MIB, sha256_b64

DIGEST = sha256_b64(b"example")


def _body(**overrides):
    """Build a valid POST /api/uploads body, with optional overrides."""
    body = {
        "filename": "photo.png",
        "content_type": "image/png",
        "size": 1024,
        "sha256": DIGEST,
    }
    body.update(overrides)
    return body


class TestCreateUpload:
    """POST /api/uploads."""

    def test_rejects_disallowed_content_type(self, s3_client_factory):
        """A content type outside the allowlist is refused."""
        client, _, s3 = s3_client_factory()
        response = client.post(
            "/api/uploads", headers=ALICE, json=_body(content_type="text/html")
        )
        assert response.status_code == 415
        s3.generate_presigned_url.assert_not_called()

    def test_rejects_oversize_file(self, s3_client_factory):
        """A file above the configured maximum is refused."""
        client, _, s3 = s3_client_factory(max_upload_size_bytes=2048)
        response = client.post("/api/uploads", headers=ALICE, json=_body(size=4096))
        assert response.status_code == 413
        s3.generate_presigned_url.assert_not_called()

    def test_rejects_path_in_filename(self, s3_client_factory):
        """File names with path separators fail validation."""
        client, _, _ = s3_client_factory()
        response = client.post(
            "/api/uploads", headers=ALICE, json=_body(filename="../x.png")
        )
        assert response.status_code == 422

    def test_put_presign_signs_content_type_and_checksum(self, s3_client_factory):
        """The PUT URL is signed with Content-Type and the SHA-256 checksum."""
        client, _, s3 = s3_client_factory()

        response = client.post("/api/uploads", headers=ALICE, json=_body())

        assert response.status_code == 201
        data = response.json()
        assert data["method"] == "PUT"
        args, kwargs = s3.generate_presigned_url.call_args
        assert args[0] == "put_object"
        params = kwargs["Params"]
        assert params["ContentType"] == "image/png"
        assert params["ChecksumSHA256"] == DIGEST
        assert params["Tagging"] == "upload-status=pending"
        assert params["Bucket"] == "amzn-s3-demo-bucket"
        assert kwargs["ExpiresIn"] == 300
        assert data["headers"] == {
            "Content-Type": "image/png",
            "x-amz-checksum-sha256": DIGEST,
            "x-amz-tagging": "upload-status=pending",
        }

    def test_key_is_server_generated(self, s3_client_factory):
        """The key never contains the client's file name."""
        client, _, s3 = s3_client_factory()
        client.post("/api/uploads", headers=ALICE, json=_body(filename="evil.png"))
        key = s3.generate_presigned_url.call_args.kwargs["Params"]["Key"]
        assert key.startswith("uploads/alice/")
        assert "evil" not in key

    def test_post_presign_limits_size_and_type(self, s3_client_factory):
        """The POST policy pins content-length-range and Content-Type."""
        client, _, s3 = s3_client_factory()

        response = client.post("/api/uploads", headers=ALICE, json=_body(method="POST"))

        assert response.status_code == 201
        assert response.json()["method"] == "POST"
        kwargs = s3.generate_presigned_post.call_args.kwargs
        assert ["content-length-range", 1024, 1024] in kwargs["Conditions"]
        assert {"Content-Type": "image/png"} in kwargs["Conditions"]
        tagging = kwargs["Fields"]["tagging"]
        assert "<Key>upload-status</Key><Value>pending</Value>" in tagging
        assert {"tagging": tagging} in kwargs["Conditions"]
        assert {"x-amz-checksum-sha256": DIGEST} in kwargs["Conditions"]

    def test_multipart_above_threshold(self, s3_client_factory):
        """A file over the threshold gets one presigned URL per part."""
        client, _, s3 = s3_client_factory()  # threshold 10 MiB, part 5 MiB

        response = client.post("/api/uploads", headers=ALICE, json=_body(size=12 * MIB))

        assert response.status_code == 201
        data = response.json()
        assert data["method"] == "MULTIPART"
        assert [p["part_number"] for p in data["parts"]] == [1, 2, 3]
        assert data["part_size"] == 5 * MIB
        s3.create_multipart_upload.assert_called_once()
        create_kwargs = s3.create_multipart_upload.call_args.kwargs
        assert create_kwargs["Tagging"] == "upload-status=pending"
        calls = s3.generate_presigned_url.call_args_list
        assert len(calls) == 3
        assert all(c.args[0] == "upload_part" for c in calls)
        assert calls[0].kwargs["Params"]["UploadId"] == "upload-123"

    def test_local_backend_is_refused(self, make_config, make_client):
        """Presigned uploads need the s3 backend."""
        client = make_client(make_config(storage_backend="local"))
        response = client.post("/api/uploads", headers=ALICE, json=_body())
        assert response.status_code == 409

    def test_requires_authentication(self, s3_client_factory):
        """An anonymous caller gets 401."""
        client, _, _ = s3_client_factory()
        assert client.post("/api/uploads", json=_body()).status_code == 401


class TestCompleteUpload:
    """POST /api/uploads/{id}/complete."""

    def _start(self, client, **overrides):
        """Create an upload and return its file ID."""
        return client.post(
            "/api/uploads", headers=ALICE, json=_body(**overrides)
        ).json()["file_id"]

    def test_ready_when_head_size_matches(self, s3_client_factory):
        """A matching HeadObject size marks the file ready."""
        client, config, s3 = s3_client_factory()
        file_id = self._start(client)
        s3.head_object.return_value = {"ContentLength": 1024, "ChecksumSHA256": DIGEST}

        response = client.post(
            f"/api/uploads/{file_id}/complete", headers=ALICE, json={}
        )

        assert response.status_code == 200
        assert response.json()["status"] == "ready"
        record = FileRepository(config.database_path).get_for_owner(file_id, "alice")
        assert record.status == "ready"
        tag_kwargs = s3.put_object_tagging.call_args.kwargs
        assert tag_kwargs["Tagging"] == {
            "TagSet": [{"Key": "upload-status", "Value": "ready"}]
        }
        assert tag_kwargs["Key"] == record.storage_key

    def test_not_ready_when_size_differs(self, s3_client_factory):
        """A size mismatch is rejected and the file is not marked ready."""
        client, config, s3 = s3_client_factory()
        file_id = self._start(client)
        s3.head_object.return_value = {"ContentLength": 999}

        response = client.post(
            f"/api/uploads/{file_id}/complete", headers=ALICE, json={}
        )

        assert response.status_code == 422
        record = FileRepository(config.database_path).get_for_owner(file_id, "alice")
        assert record.status == "rejected"
        assert client.get("/files", headers=ALICE).json() == []

    def test_missing_object_returns_409(self, s3_client_factory):
        """If S3 has no object yet, the file stays pending."""
        client, config, s3 = s3_client_factory()
        file_id = self._start(client)
        s3.head_object.side_effect = ClientError(
            {"Error": {"Code": "404", "Message": "Not Found"}}, "HeadObject"
        )

        response = client.post(
            f"/api/uploads/{file_id}/complete", headers=ALICE, json={}
        )

        assert response.status_code == 409
        record = FileRepository(config.database_path).get_for_owner(file_id, "alice")
        assert record.status == "pending"

    def test_multipart_completes_with_etags(self, s3_client_factory):
        """Multipart completion sends the ETags, then verifies the size."""
        client, _, s3 = s3_client_factory()
        file_id = self._start(client, size=12 * MIB)
        s3.head_object.return_value = {"ContentLength": 12 * MIB}

        response = client.post(
            f"/api/uploads/{file_id}/complete",
            headers=ALICE,
            json={
                "parts": [
                    {"part_number": 2, "etag": '"b"'},
                    {"part_number": 1, "etag": '"a"'},
                    {"part_number": 3, "etag": '"c"'},
                ]
            },
        )

        assert response.status_code == 200
        kwargs = s3.complete_multipart_upload.call_args.kwargs
        assert kwargs["UploadId"] == "upload-123"
        assert [p["PartNumber"] for p in kwargs["MultipartUpload"]["Parts"]] == [
            1,
            2,
            3,
        ]

    def test_other_user_cannot_complete(self, s3_client_factory):
        """Completing another user's upload returns 404 and calls nothing."""
        client, _, s3 = s3_client_factory()
        file_id = self._start(client)

        response = client.post(f"/api/uploads/{file_id}/complete", headers=BOB, json={})

        assert response.status_code == 404
        s3.head_object.assert_not_called()


class TestRefreshParts:
    """POST /api/uploads/{id}/parts."""

    def _multipart(self, client):
        """Start a 3-part multipart upload and return its file ID."""
        return client.post(
            "/api/uploads", headers=ALICE, json=_body(size=12 * MIB)
        ).json()["file_id"]

    def test_returns_fresh_urls_for_requested_parts(self, s3_client_factory):
        """Only the requested parts get new URLs, with the usual expiry."""
        client, _, s3 = s3_client_factory(upload_url_expiry_seconds=120)
        file_id = self._multipart(client)
        s3.generate_presigned_url.reset_mock()

        response = client.post(
            f"/api/uploads/{file_id}/parts",
            headers=ALICE,
            json={"part_numbers": [3, 2, 2]},
        )

        assert response.status_code == 200
        assert [p["part_number"] for p in response.json()["parts"]] == [2, 3]
        calls = s3.generate_presigned_url.call_args_list
        assert [c.kwargs["Params"]["PartNumber"] for c in calls] == [2, 3]
        assert all(c.kwargs["ExpiresIn"] == 120 for c in calls)
        s3.create_multipart_upload.assert_called_once()

    def test_writes_one_audit_line_per_part(self, s3_client_factory, caplog):
        """Each issued part URL is logged."""
        client, _, _ = s3_client_factory()
        file_id = self._multipart(client)
        caplog.clear()
        with caplog.at_level(logging.INFO, logger="app.audit"):
            client.post(
                f"/api/uploads/{file_id}/parts",
                headers=ALICE,
                json={"part_numbers": [1, 2]},
            )
        lines = [
            json.loads(r.getMessage()) for r in caplog.records if r.name == "app.audit"
        ]
        assert [line["operation"] for line in lines] == ["upload_part"] * 2
        assert len({line["link_id"] for line in lines}) == 2

    def test_rejects_part_above_planned_count(self, s3_client_factory):
        """Part 4 of a 3-part upload is refused."""
        client, _, _ = s3_client_factory()
        file_id = self._multipart(client)
        response = client.post(
            f"/api/uploads/{file_id}/parts",
            headers=ALICE,
            json={"part_numbers": [4]},
        )
        assert response.status_code == 422

    def test_rejects_invalid_part_numbers(self, s3_client_factory):
        """Zero, 10001 and an empty list fail validation."""
        client, _, _ = s3_client_factory()
        file_id = self._multipart(client)
        for numbers in ([0], [10001], []):
            response = client.post(
                f"/api/uploads/{file_id}/parts",
                headers=ALICE,
                json={"part_numbers": numbers},
            )
            assert response.status_code == 422

    def test_other_user_gets_404(self, s3_client_factory):
        """Another user cannot get part URLs."""
        client, _, s3 = s3_client_factory()
        file_id = self._multipart(client)
        s3.generate_presigned_url.reset_mock()
        response = client.post(
            f"/api/uploads/{file_id}/parts", headers=BOB, json={"part_numbers": [1]}
        )
        assert response.status_code == 404
        s3.generate_presigned_url.assert_not_called()

    def test_single_request_upload_is_refused(self, s3_client_factory):
        """A PUT upload has no parts."""
        client, _, _ = s3_client_factory()
        file_id = client.post("/api/uploads", headers=ALICE, json=_body()).json()[
            "file_id"
        ]
        response = client.post(
            f"/api/uploads/{file_id}/parts", headers=ALICE, json={"part_numbers": [1]}
        )
        assert response.status_code == 409

    def test_cancelled_upload_is_refused(self, s3_client_factory):
        """A cancelled upload cannot get new URLs."""
        client, _, _ = s3_client_factory()
        file_id = self._multipart(client)
        client.delete(f"/api/uploads/{file_id}", headers=ALICE)
        response = client.post(
            f"/api/uploads/{file_id}/parts", headers=ALICE, json={"part_numbers": [1]}
        )
        assert response.status_code == 409


class TestCancelUpload:
    """DELETE /api/uploads/{id}."""

    def test_cancel_aborts_multipart(self, s3_client_factory):
        """Cancelling a multipart upload calls AbortMultipartUpload."""
        client, config, s3 = s3_client_factory()
        file_id = client.post(
            "/api/uploads", headers=ALICE, json=_body(size=12 * MIB)
        ).json()["file_id"]

        response = client.delete(f"/api/uploads/{file_id}", headers=ALICE)

        assert response.status_code == 200
        assert response.json()["status"] == "cancelled"
        kwargs = s3.abort_multipart_upload.call_args.kwargs
        assert kwargs["UploadId"] == "upload-123"
        assert kwargs["Bucket"] == "amzn-s3-demo-bucket"

    def test_other_user_cannot_cancel(self, s3_client_factory):
        """Another user's upload cannot be cancelled and nothing is aborted."""
        client, _, s3 = s3_client_factory()
        file_id = client.post(
            "/api/uploads", headers=ALICE, json=_body(size=12 * MIB)
        ).json()["file_id"]

        response = client.delete(f"/api/uploads/{file_id}", headers=BOB)

        assert response.status_code == 404
        s3.abort_multipart_upload.assert_not_called()

    def test_cancel_single_upload_skips_abort(self, s3_client_factory):
        """A PUT upload is only marked cancelled."""
        client, _, s3 = s3_client_factory()
        file_id = client.post("/api/uploads", headers=ALICE, json=_body()).json()[
            "file_id"
        ]
        assert (
            client.delete(f"/api/uploads/{file_id}", headers=ALICE).status_code == 200
        )
        s3.abort_multipart_upload.assert_not_called()


class TestDownloadUrl:
    """GET /api/files/{id}/download-url."""

    def _ready_file(self, client, s3):
        """Create and complete an upload for alice, returning its ID."""
        file_id = client.post("/api/uploads", headers=ALICE, json=_body()).json()[
            "file_id"
        ]
        s3.head_object.return_value = {"ContentLength": 1024}
        client.post(f"/api/uploads/{file_id}/complete", headers=ALICE, json={})
        return file_id

    def test_returns_url_with_response_overrides(self, s3_client_factory):
        """The URL sets the download name and content type."""
        client, _, s3 = s3_client_factory(download_url_expiry_seconds=120)
        file_id = self._ready_file(client, s3)

        response = client.get(f"/api/files/{file_id}/download-url", headers=ALICE)

        assert response.status_code == 200
        assert set(response.json()) == {"url", "expires_at"}
        args, kwargs = s3.generate_presigned_url.call_args
        assert args[0] == "get_object"
        assert kwargs["ExpiresIn"] == 120
        assert "photo.png" in kwargs["Params"]["ResponseContentDisposition"]
        assert kwargs["Params"]["ResponseContentType"] == "image/png"

    def test_other_user_cannot_get_url(self, s3_client_factory):
        """Another user's file returns 404 and no URL is signed."""
        client, _, s3 = s3_client_factory()
        file_id = self._ready_file(client, s3)
        s3.generate_presigned_url.reset_mock()

        response = client.get(f"/api/files/{file_id}/download-url", headers=BOB)

        assert response.status_code == 404
        s3.generate_presigned_url.assert_not_called()

    def test_pending_file_has_no_url(self, s3_client_factory):
        """A file that has not been completed cannot be downloaded."""
        client, _, _ = s3_client_factory()
        file_id = client.post("/api/uploads", headers=ALICE, json=_body()).json()[
            "file_id"
        ]
        response = client.get(f"/api/files/{file_id}/download-url", headers=ALICE)
        assert response.status_code == 404


class TestAuditLog:
    """Audit log lines for issued URLs."""

    def test_line_has_expected_fields(self, s3_client_factory, caplog):
        """Issuing a URL writes one JSON line with all audit fields."""
        client, _, _ = s3_client_factory()
        with caplog.at_level(logging.INFO, logger="app.audit"):
            response = client.post("/api/uploads", headers=ALICE, json=_body())

        lines = [
            json.loads(r.getMessage()) for r in caplog.records if r.name == "app.audit"
        ]
        assert len(lines) == 1
        line = lines[0]
        assert set(line) == {
            "user_id",
            "key",
            "operation",
            "expires_at",
            "link_id",
            "request_id",
        }
        assert line["user_id"] == "alice"
        assert line["operation"] == "upload_put"
        assert line["key"].startswith("uploads/alice/")
        assert line["request_id"] == response.headers["x-request-id"]
