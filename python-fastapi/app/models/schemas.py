# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Pydantic request and response models for the HTTP API."""

import base64
import binascii
import re
from typing import Dict, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator

_CONTENT_TYPE_PATTERN = re.compile(
    r"^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*$"
)


class FileInfo(BaseModel):
    """Public metadata for a stored file.

    Attributes:
        id: File ID.
        filename: Original file name.
        content_type: Media type.
        size: Size in bytes.
        status: Record status.
        created_at: UTC creation time.
    """

    id: str
    filename: str
    content_type: str
    size: int
    status: str
    created_at: str


class UploadRequest(BaseModel):
    """Request body for POST /api/uploads.

    Attributes:
        filename: Original file name. Used for display only, never as a key.
        content_type: Media type of the file.
        size: File size in bytes.
        sha256: Base64-encoded SHA-256 digest of the file.
        method: PUT or POST. Large files use multipart regardless.
    """

    filename: str = Field(..., min_length=1, max_length=255)
    content_type: str = Field(..., min_length=3, max_length=127)
    size: int = Field(..., gt=0)
    sha256: str = Field(..., description="Base64-encoded SHA-256 digest")
    method: Literal["PUT", "POST"] = "PUT"

    @field_validator("filename")
    @classmethod
    def validate_filename(cls, value: str) -> str:
        """Reject path separators and control characters.

        Args:
            value: The submitted file name.

        Returns:
            The file name unchanged.

        Raises:
            ValueError: If the name contains unsafe characters.
        """
        if any(ch in value for ch in "/\\") or any(ord(ch) < 32 for ch in value):
            raise ValueError(
                "filename must not contain path separators or control characters"
            )
        return value

    @field_validator("content_type")
    @classmethod
    def validate_content_type(cls, value: str) -> str:
        """Normalize and validate the media type.

        Args:
            value: The submitted media type.

        Returns:
            The lowercase media type.

        Raises:
            ValueError: If the value is not a plain type/subtype pair.
        """
        value = value.strip().lower()
        if not _CONTENT_TYPE_PATTERN.match(value):
            raise ValueError(
                "content_type must look like type/subtype with no parameters"
            )
        return value

    @field_validator("sha256")
    @classmethod
    def validate_sha256(cls, value: str) -> str:
        """Check that the value is a base64-encoded 32-byte digest.

        Args:
            value: The submitted digest.

        Returns:
            The digest unchanged.

        Raises:
            ValueError: If the value is not valid base64 of 32 bytes.
        """
        try:
            decoded = base64.b64decode(value, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("sha256 must be base64 encoded") from exc
        if len(decoded) != 32:
            raise ValueError("sha256 must decode to 32 bytes")
        return value


class PartUrl(BaseModel):
    """A presigned URL for one multipart part.

    Attributes:
        part_number: 1-based part number.
        url: Presigned UploadPart URL.
    """

    part_number: int
    url: str


class UploadResponse(BaseModel):
    """Response for POST /api/uploads.

    Attributes:
        file_id: ID of the new pending file record.
        method: PUT, POST or MULTIPART.
        url: Presigned URL (PUT) or form action (POST). Empty for MULTIPART.
        headers: Headers the client must send exactly as given (PUT).
        fields: Form fields to send before the file (POST).
        parts: One presigned URL per part (MULTIPART).
        part_size: Size in bytes of every part except possibly the last.
        expires_at: UTC time the URLs stop working.
    """

    file_id: str
    method: Literal["PUT", "POST", "MULTIPART"]
    url: str = ""
    headers: Optional[Dict[str, str]] = None
    fields: Optional[Dict[str, str]] = None
    parts: Optional[List[PartUrl]] = None
    part_size: Optional[int] = None
    expires_at: str


class CompletedPart(BaseModel):
    """One uploaded part, as reported by the client.

    Attributes:
        part_number: 1-based part number.
        etag: ETag header returned by S3 for the part.
        checksum_sha256: Optional base64 SHA-256 of the part.
    """

    part_number: int = Field(..., ge=1, le=10000)
    etag: str = Field(..., min_length=1)
    checksum_sha256: Optional[str] = None


class CompleteRequest(BaseModel):
    """Request body for POST /api/uploads/{id}/complete.

    Attributes:
        parts: Uploaded parts. Required for multipart, ignored otherwise.
    """

    parts: Optional[List[CompletedPart]] = None


class PartsRequest(BaseModel):
    """Request body for POST /api/uploads/{id}/parts.

    Attributes:
        part_numbers: 1-based part numbers that need fresh URLs.
    """

    part_numbers: List[int] = Field(..., min_length=1, max_length=10000)

    @field_validator("part_numbers")
    @classmethod
    def validate_part_numbers(cls, value: List[int]) -> List[int]:
        """Check the range and remove duplicates.

        Args:
            value: The submitted part numbers.

        Returns:
            Sorted unique part numbers.

        Raises:
            ValueError: If a number is outside 1..10000.
        """
        if any(n < 1 or n > 10000 for n in value):
            raise ValueError("part numbers must be between 1 and 10000")
        return sorted(set(value))


class PartsResponse(BaseModel):
    """Response for POST /api/uploads/{id}/parts.

    Attributes:
        file_id: File ID.
        parts: Fresh presigned URL for each requested part.
        expires_at: UTC time the URLs stop working.
    """

    file_id: str
    parts: List[PartUrl]
    expires_at: str


class StatusResponse(BaseModel):
    """Response for complete and cancel.

    Attributes:
        file_id: File ID.
        status: New record status.
    """

    file_id: str
    status: str


class DownloadUrlResponse(BaseModel):
    """Response for GET /api/files/{id}/download-url.

    Attributes:
        url: Presigned GET URL.
        expires_at: UTC time the URL stops working.
    """

    url: str
    expires_at: str
