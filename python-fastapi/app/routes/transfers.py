# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Presigned upload and download routes under /api.

Clients send file bytes directly to S3 with the URLs returned here.

URL retry rule: if S3 reports that a URL expired or rejected the request
(HTTP 403, for example ExpiredToken, AccessDenied or SignatureDoesNotMatch),
the client must ask this API for a new URL. It must never retry the same URL.
"""

import logging
import math
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List

from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, HTTPException, Request

from app.audit import get_request_id, log_url_issued
from app.config import MAX_MULTIPART_PARTS, AppConfig, get_config
from app.models.file_record import (
    LOCATION_S3,
    STATUS_CANCELLED,
    STATUS_PENDING,
    STATUS_READY,
    STATUS_REJECTED,
    FileRecord,
    FileRepository,
)
from app.models.schemas import (
    CompleteRequest,
    DownloadUrlResponse,
    PartsRequest,
    PartsResponse,
    PartUrl,
    StatusResponse,
    UploadRequest,
    UploadResponse,
)
from app.routes.dependencies import get_current_user, get_repository, get_s3_storage
from app.storage.s3 import (
    TAG_READY,
    TAG_REJECTED,
    S3Storage,
    tagging_query,
    TAG_PENDING,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["transfers"])


def _get_pending(repo: FileRepository, file_id: str, user_id: str) -> FileRecord:
    """Fetch a pending upload owned by the caller.

    Args:
        repo: Metadata repository.
        file_id: The file ID.
        user_id: Authenticated user.

    Returns:
        The pending record.

    Raises:
        HTTPException: 404 if missing or owned by someone else, 409 if the
            upload is no longer pending.
    """
    record = repo.get_for_owner(file_id, user_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Upload not found")
    if record.status != STATUS_PENDING:
        raise HTTPException(
            status_code=409, detail=f"Upload is already {record.status}"
        )
    return record


def _issue_part_urls(
    storage: S3Storage,
    record: FileRecord,
    part_numbers: List[int],
    expires_in: int,
    expires_at: datetime,
    request_id: str,
) -> List[PartUrl]:
    """Presign UploadPart URLs and write one audit line per URL.

    Args:
        storage: S3 backend.
        record: The multipart upload record.
        part_numbers: Part numbers to sign.
        expires_in: URL lifetime in seconds.
        expires_at: Matching expiry time for the audit log.
        request_id: ID of the current API request.

    Returns:
        One PartUrl per part number.
    """
    parts = []
    for number in part_numbers:
        url = storage.presign_part(
            record.storage_key, record.upload_id, number, expires_in
        )
        log_url_issued(
            user_id=record.owner_id,
            key=record.storage_key,
            operation="upload_part",
            expires_at=expires_at,
            request_id=request_id,
        )
        parts.append(PartUrl(part_number=number, url=url))
    return parts


@router.post("/uploads", response_model=UploadResponse, status_code=201)
def create_upload(
    body: UploadRequest,
    request: Request,
    user_id: str = Depends(get_current_user),
    config: AppConfig = Depends(get_config),
    repo: FileRepository = Depends(get_repository),
    storage: S3Storage = Depends(get_s3_storage),
) -> UploadResponse:
    """Create a pending upload and return presigned upload details.

    Files larger than the multipart threshold always use multipart upload.
    Otherwise the client picks PUT (default) or POST with `method`.

    Args:
        body: Upload description.
        request: The current request.
        user_id: Authenticated user.
        config: Application settings.
        repo: Metadata repository.
        storage: S3 backend.

    Returns:
        Presigned details for the chosen method.

    Raises:
        HTTPException: 415 for a disallowed content type, 413 if the file
            is over the size limit.
    """
    if body.content_type not in config.allowed_content_types:
        raise HTTPException(status_code=415, detail="Content type not allowed")
    if body.size > config.max_upload_size_bytes:
        raise HTTPException(status_code=413, detail="File too large")

    file_id = str(uuid.uuid4())
    # The key is built by the server. The client's file name is stored as
    # metadata only and never becomes part of the key.
    key = f"uploads/{user_id}/{file_id}"
    expires_in = config.upload_url_expiry_seconds
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=expires_in)
    request_id = get_request_id(request)

    record = FileRecord(
        id=file_id,
        owner_id=user_id,
        filename=body.filename,
        content_type=body.content_type,
        size=body.size,
        sha256=body.sha256,
        storage_key=key,
        location=LOCATION_S3,
        status=STATUS_PENDING,
    )

    if body.size > config.multipart_threshold_bytes:
        part_size = config.multipart_part_size_bytes
        part_count = math.ceil(body.size / part_size)
        if part_count > MAX_MULTIPART_PARTS:
            raise HTTPException(status_code=413, detail="File too large")
        record.upload_method = "MULTIPART"
        record.upload_id = storage.create_multipart(key, body.content_type)
        try:
            parts = _issue_part_urls(
                storage,
                record,
                list(range(1, part_count + 1)),
                expires_in,
                expires_at,
                request_id,
            )
            repo.create(record)
        except Exception:
            storage.abort_multipart(key, record.upload_id)
            raise
        # If a part URL expires or is rejected, the client must not retry it.
        # It asks POST /api/uploads/{id}/parts for fresh URLs for the parts
        # it has not uploaded yet and keeps the parts already uploaded.
        return UploadResponse(
            file_id=file_id,
            method="MULTIPART",
            parts=parts,
            part_size=part_size,
            expires_at=expires_at.isoformat(),
        )

    if body.method == "POST":
        record.upload_method = "POST"
        presigned = storage.presign_post(
            key, body.content_type, body.sha256, body.size, expires_in
        )
        repo.create(record)
        log_url_issued(
            user_id=user_id,
            key=key,
            operation="upload_post",
            expires_at=expires_at,
            request_id=request_id,
        )
        # If S3 rejects or the policy expires, the client requests a new form
        # with POST /api/uploads. It must not resubmit the old one.
        return UploadResponse(
            file_id=file_id,
            method="POST",
            url=presigned["url"],
            fields=presigned["fields"],
            expires_at=expires_at.isoformat(),
        )

    record.upload_method = "PUT"
    url = storage.presign_put(key, body.content_type, body.sha256, expires_in)
    repo.create(record)
    log_url_issued(
        user_id=user_id,
        key=key,
        operation="upload_put",
        expires_at=expires_at,
        request_id=request_id,
    )
    # If S3 returns 403 for this URL (expired, or SignatureDoesNotMatch), the
    # client requests a new URL with POST /api/uploads. Never retry this URL.
    return UploadResponse(
        file_id=file_id,
        method="PUT",
        url=url,
        headers={
            "Content-Type": body.content_type,
            "x-amz-checksum-sha256": body.sha256,
            "x-amz-tagging": tagging_query(TAG_PENDING),
        },
        expires_at=expires_at.isoformat(),
    )


def _reject(repo: FileRepository, storage: S3Storage, record: FileRecord) -> None:
    """Mark a record rejected and tag its object for lifecycle expiry.

    The signing role cannot delete objects. The bucket lifecycle rule expires
    objects tagged upload-status=rejected after one day.

    Args:
        repo: Metadata repository.
        storage: S3 backend.
        record: The record that failed verification.
    """
    repo.update_status(record.id, STATUS_REJECTED)
    try:
        storage.set_status_tag(record.storage_key, TAG_REJECTED)
    except ClientError as exc:
        # The record is already rejected. The pending tag still expires the
        # object after the pending lifetime.
        logger.error("Could not tag %s as rejected: %s", record.storage_key, exc)


@router.post("/uploads/{file_id}/complete", response_model=StatusResponse)
def complete_upload(
    file_id: str,
    body: CompleteRequest,
    user_id: str = Depends(get_current_user),
    repo: FileRepository = Depends(get_repository),
    storage: S3Storage = Depends(get_s3_storage),
) -> StatusResponse:
    """Verify an upload in S3 and mark the file ready.

    For multipart uploads the server first calls CompleteMultipartUpload.
    For every upload the server calls HeadObject and compares the size,
    and the checksum when S3 returns one for a single-request upload.

    Args:
        file_id: The file ID.
        body: Part ETags for multipart uploads.
        user_id: Authenticated user.
        repo: Metadata repository.
        storage: S3 backend.

    Returns:
        The file ID and its new status.

    Raises:
        HTTPException: 404 if not the caller's upload, 409 if not pending or
            the object is not in S3 yet, 422 if parts are missing or the
            object does not match what was declared.
    """
    record = _get_pending(repo, file_id, user_id)

    if record.upload_method == "MULTIPART":
        if not body.parts:
            raise HTTPException(status_code=422, detail="parts are required")
        s3_parts: List[Dict[str, Any]] = []
        for part in sorted(body.parts, key=lambda p: p.part_number):
            item: Dict[str, Any] = {"ETag": part.etag, "PartNumber": part.part_number}
            if part.checksum_sha256:
                item["ChecksumSHA256"] = part.checksum_sha256
            s3_parts.append(item)
        try:
            storage.complete_multipart(record.storage_key, record.upload_id, s3_parts)
        except ClientError as exc:
            # NoSuchUpload means an earlier call already completed the upload,
            # so fall through to the HeadObject check. Anything else is fatal.
            if exc.response.get("Error", {}).get("Code") != "NoSuchUpload":
                logger.warning("CompleteMultipartUpload failed: %s", exc)
                raise HTTPException(status_code=422, detail="Could not complete upload")

    try:
        head = storage.head(record.storage_key)
    except ClientError as exc:
        logger.info("HeadObject failed for %s: %s", record.storage_key, exc)
        raise HTTPException(status_code=409, detail="Object not found in S3 yet")

    if head.get("ContentLength") != record.size:
        _reject(repo, storage, record)
        raise HTTPException(status_code=422, detail="Uploaded size does not match")
    # Multipart objects carry a composite checksum, so only compare it for
    # single-request uploads.
    stored_checksum = head.get("ChecksumSHA256")
    if (
        record.upload_method != "MULTIPART"
        and stored_checksum
        and stored_checksum != record.sha256
    ):
        _reject(repo, storage, record)
        raise HTTPException(status_code=422, detail="Uploaded checksum does not match")

    try:
        storage.set_status_tag(record.storage_key, TAG_READY)
    except ClientError as exc:
        logger.error("Could not tag %s as ready: %s", record.storage_key, exc)
        raise HTTPException(status_code=502, detail="Could not update object tag")
    repo.update_status(record.id, STATUS_READY)
    return StatusResponse(file_id=record.id, status=STATUS_READY)


@router.post("/uploads/{file_id}/parts", response_model=PartsResponse)
def refresh_part_urls(
    file_id: str,
    body: PartsRequest,
    request: Request,
    user_id: str = Depends(get_current_user),
    config: AppConfig = Depends(get_config),
    repo: FileRepository = Depends(get_repository),
    storage: S3Storage = Depends(get_s3_storage),
) -> PartsResponse:
    """Issue fresh presigned URLs for parts of a pending multipart upload.

    Use this when part URLs expired or were rejected. Parts that were already
    uploaded stay in S3, so only the missing parts need new URLs.

    Args:
        file_id: The file ID.
        body: Part numbers that need fresh URLs.
        request: The current request.
        user_id: Authenticated user.
        config: Application settings.
        repo: Metadata repository.
        storage: S3 backend.

    Returns:
        Fresh URLs and their expiry time.

    Raises:
        HTTPException: 404 if not the caller's upload, 409 if the upload is
            not pending or not multipart, 422 if a part number is above the
            planned part count.
    """
    record = _get_pending(repo, file_id, user_id)
    if record.upload_method != "MULTIPART" or not record.upload_id:
        raise HTTPException(status_code=409, detail="Upload is not multipart")
    part_count = math.ceil(record.size / config.multipart_part_size_bytes)
    if body.part_numbers[-1] > part_count:
        raise HTTPException(
            status_code=422, detail=f"part numbers must not exceed {part_count}"
        )
    expires_in = config.upload_url_expiry_seconds
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=expires_in)
    parts = _issue_part_urls(
        storage,
        record,
        body.part_numbers,
        expires_in,
        expires_at,
        get_request_id(request),
    )
    return PartsResponse(
        file_id=record.id, parts=parts, expires_at=expires_at.isoformat()
    )


@router.delete("/uploads/{file_id}", response_model=StatusResponse)
def cancel_upload(
    file_id: str,
    user_id: str = Depends(get_current_user),
    repo: FileRepository = Depends(get_repository),
    storage: S3Storage = Depends(get_s3_storage),
) -> StatusResponse:
    """Cancel a pending upload.

    Args:
        file_id: The file ID.
        user_id: Authenticated user.
        repo: Metadata repository.
        storage: S3 backend.

    Returns:
        The file ID and the status "cancelled".

    Raises:
        HTTPException: 404 if not the caller's upload, 409 if not pending.
    """
    record = _get_pending(repo, file_id, user_id)
    if record.upload_method == "MULTIPART" and record.upload_id:
        storage.abort_multipart(record.storage_key, record.upload_id)
    repo.update_status(record.id, STATUS_CANCELLED)
    return StatusResponse(file_id=record.id, status=STATUS_CANCELLED)


@router.get("/files/{file_id}/download-url", response_model=DownloadUrlResponse)
def get_download_url(
    file_id: str,
    request: Request,
    user_id: str = Depends(get_current_user),
    config: AppConfig = Depends(get_config),
    repo: FileRepository = Depends(get_repository),
    storage: S3Storage = Depends(get_s3_storage),
) -> DownloadUrlResponse:
    """Return a short-lived presigned download URL.

    Args:
        file_id: The file ID.
        request: The current request.
        user_id: Authenticated user.
        config: Application settings.
        repo: Metadata repository.
        storage: S3 backend.

    Returns:
        The URL and its expiry time.

    Raises:
        HTTPException: 404 if the file is not the caller's or not ready, 409
            if the file is still on local disk (use GET /files/{id}).
    """
    record = repo.get_for_owner(file_id, user_id)
    if record is None or record.status != STATUS_READY:
        raise HTTPException(status_code=404, detail="File not found")
    if record.location != LOCATION_S3:
        raise HTTPException(
            status_code=409,
            detail="File is not in S3 yet; download it with GET /files/{id}",
        )
    expires_in = config.download_url_expiry_seconds
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=expires_in)
    url = storage.presign_get(
        record.storage_key, record.filename, record.content_type, expires_in
    )
    log_url_issued(
        user_id=user_id,
        key=record.storage_key,
        operation="download",
        expires_at=expires_at,
        request_id=get_request_id(request),
    )
    # If this URL expires or is rejected, call this endpoint again for a new
    # one. Never retry the same URL.
    return DownloadUrlResponse(url=url, expires_at=expires_at.isoformat())
