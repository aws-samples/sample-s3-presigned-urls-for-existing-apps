# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Amazon S3 storage backend and presigned URL helpers."""

import logging
import os
from typing import Any, BinaryIO, Dict, List

import boto3
from botocore.config import Config
from fastapi import Response
from fastapi.responses import RedirectResponse

from app.storage import StorageBackend, build_content_disposition

logger = logging.getLogger(__name__)

TAG_KEY = "upload-status"
TAG_PENDING = "pending"
TAG_READY = "ready"
TAG_REJECTED = "rejected"

# Created once per module. Credentials come from the standard AWS credential
# chain (for example an instance or task role). Signing happens locally, so no
# network call is made until a request is sent to S3.
s3_client = boto3.client(
    "s3",
    region_name=os.environ.get("AWS_REGION", "us-east-1"),
    config=Config(signature_version="s3v4"),
)


def tagging_query(status: str) -> str:
    """Build the URL-encoded tag set used in the x-amz-tagging header.

    Args:
        status: Value for the upload-status tag.

    Returns:
        A string such as "upload-status=pending".
    """
    return f"{TAG_KEY}={status}"


def tagging_xml(status: str) -> str:
    """Build the XML tag set used in the presigned POST "tagging" field.

    Args:
        status: Value for the upload-status tag.

    Returns:
        The Tagging XML document as a string.
    """
    return (
        f"<Tagging><TagSet><Tag><Key>{TAG_KEY}</Key>"
        f"<Value>{status}</Value></Tag></TagSet></Tagging>"
    )


class S3Storage(StorageBackend):
    """Stores files in S3 and issues presigned URLs for them.

    Attributes:
        bucket: Name of the bucket.
    """

    def __init__(self, bucket: str) -> None:
        """Create the backend.

        Args:
            bucket: Name of the bucket.
        """
        self.bucket = bucket

    def save(self, fileobj: BinaryIO, key: str, content_type: str) -> None:
        """Upload a file object through the server (legacy POST /files path).

        Args:
            fileobj: Readable binary file positioned at the start.
            key: Server-generated object key.
            content_type: Media type to store with the object.
        """
        s3_client.upload_fileobj(
            fileobj,
            self.bucket,
            key,
            ExtraArgs={"ContentType": content_type},
        )

    def download_response(
        self, key: str, filename: str, content_type: str, expires_in: int
    ) -> Response:
        """Redirect to a short-lived presigned GET URL.

        Args:
            key: Object key.
            filename: Original file name for Content-Disposition.
            content_type: Media type to serve.
            expires_in: URL lifetime in seconds.

        Returns:
            A 302 redirect that must not be cached.
        """
        url = self.presign_get(key, filename, content_type, expires_in)
        return RedirectResponse(
            url, status_code=302, headers={"Cache-Control": "no-store"}
        )

    def presign_get(
        self, key: str, filename: str, content_type: str, expires_in: int
    ) -> str:
        """Create a presigned GET URL.

        Args:
            key: Object key.
            filename: Original file name for response-content-disposition.
            content_type: Value for response-content-type.
            expires_in: URL lifetime in seconds.

        Returns:
            The presigned URL.
        """
        return s3_client.generate_presigned_url(
            "get_object",
            Params={
                "Bucket": self.bucket,
                "Key": key,
                "ResponseContentDisposition": build_content_disposition(filename),
                "ResponseContentType": content_type,
            },
            ExpiresIn=expires_in,
        )

    def presign_put(
        self, key: str, content_type: str, sha256: str, expires_in: int
    ) -> str:
        """Create a presigned PUT URL that signs Content-Type, checksum and tag.

        The client must send Content-Type, x-amz-checksum-sha256 and
        x-amz-tagging with the same values, or S3 returns
        SignatureDoesNotMatch. The object is tagged upload-status=pending.

        Args:
            key: Object key.
            content_type: Media type to sign.
            sha256: Base64 SHA-256 digest to sign.
            expires_in: URL lifetime in seconds.

        Returns:
            The presigned URL.
        """
        return s3_client.generate_presigned_url(
            "put_object",
            Params={
                "Bucket": self.bucket,
                "Key": key,
                "ContentType": content_type,
                "ChecksumSHA256": sha256,
                "Tagging": tagging_query(TAG_PENDING),
            },
            ExpiresIn=expires_in,
        )

    def presign_post(
        self, key: str, content_type: str, sha256: str, size: int, expires_in: int
    ) -> Dict[str, Any]:
        """Create a presigned POST whose policy pins size, type and checksum.

        Args:
            key: Object key.
            content_type: Media type the form must send.
            sha256: Base64 SHA-256 digest the form must send.
            size: Exact object size in bytes.
            expires_in: Policy lifetime in seconds.

        Returns:
            A dict with "url" and "fields".
        """
        pending_xml = tagging_xml(TAG_PENDING)
        # S3 requires every form field, except x-amz-signature, file, policy and
        # fields that start with x-ignore-, to appear in the policy conditions.
        # That is why tagging and the two checksum fields each have a condition.
        # See https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html
        # Verified against Amazon S3: S3 accepts the exact-match tagging condition
        # and the checksum fields (it answered 204).
        return s3_client.generate_presigned_post(
            Bucket=self.bucket,
            Key=key,
            Fields={
                "Content-Type": content_type,
                "x-amz-checksum-algorithm": "SHA256",
                "x-amz-checksum-sha256": sha256,
                "tagging": pending_xml,
            },
            Conditions=[
                ["content-length-range", size, size],
                {"Content-Type": content_type},
                {"x-amz-checksum-algorithm": "SHA256"},
                {"x-amz-checksum-sha256": sha256},
                {"tagging": pending_xml},
            ],
            ExpiresIn=expires_in,
        )

    def create_multipart(self, key: str, content_type: str) -> str:
        """Start a multipart upload.

        Args:
            key: Object key.
            content_type: Media type to store with the object.

        Returns:
            The multipart upload ID.
        """
        response = s3_client.create_multipart_upload(
            Bucket=self.bucket,
            Key=key,
            ContentType=content_type,
            Tagging=tagging_query(TAG_PENDING),
        )
        return response["UploadId"]

    def presign_part(
        self, key: str, upload_id: str, part_number: int, expires_in: int
    ) -> str:
        """Create a presigned UploadPart URL.

        Args:
            key: Object key.
            upload_id: Multipart upload ID.
            part_number: 1-based part number.
            expires_in: URL lifetime in seconds.

        Returns:
            The presigned URL.
        """
        return s3_client.generate_presigned_url(
            "upload_part",
            Params={
                "Bucket": self.bucket,
                "Key": key,
                "UploadId": upload_id,
                "PartNumber": part_number,
            },
            ExpiresIn=expires_in,
        )

    def complete_multipart(
        self, key: str, upload_id: str, parts: List[Dict[str, Any]]
    ) -> None:
        """Finish a multipart upload.

        Args:
            key: Object key.
            upload_id: Multipart upload ID.
            parts: Parts in S3 format, sorted by PartNumber.
        """
        s3_client.complete_multipart_upload(
            Bucket=self.bucket,
            Key=key,
            UploadId=upload_id,
            MultipartUpload={"Parts": parts},
        )

    def abort_multipart(self, key: str, upload_id: str) -> None:
        """Abort a multipart upload and free its stored parts.

        Args:
            key: Object key.
            upload_id: Multipart upload ID.
        """
        s3_client.abort_multipart_upload(
            Bucket=self.bucket, Key=key, UploadId=upload_id
        )

    def set_status_tag(self, key: str, status: str) -> None:
        """Replace the object's tag set with upload-status=<status>.

        Bucket lifecycle rules expire objects tagged "rejected" and "pending",
        so the signing role does not need s3:DeleteObject.

        Args:
            key: Object key.
            status: "ready" or "rejected".
        """
        s3_client.put_object_tagging(
            Bucket=self.bucket,
            Key=key,
            Tagging={"TagSet": [{"Key": TAG_KEY, "Value": status}]},
        )

    def head(self, key: str) -> Dict[str, Any]:
        """Read object metadata, including the checksum when S3 has one.

        Args:
            key: Object key.

        Returns:
            The HeadObject response.

        Raises:
            botocore.exceptions.ClientError: If the object does not exist.
        """
        return s3_client.head_object(
            Bucket=self.bucket, Key=key, ChecksumMode="ENABLED"
        )
