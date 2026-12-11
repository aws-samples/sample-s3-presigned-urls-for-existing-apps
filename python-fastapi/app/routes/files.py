# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Existing file routes (POST /files, GET /files/{id}, GET /files).

These routes keep their original paths and behavior. Only the storage
backend behind them changes.
"""

import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import List

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import Response

from app.audit import get_request_id, log_url_issued
from app.config import AppConfig, get_config
from app.models.file_record import (
    LOCATION_S3,
    STATUS_READY,
    FileRecord,
    FileRepository,
)
from app.models.schemas import FileInfo
from app.routes.dependencies import get_current_user, get_repository
from app.storage import get_storage

logger = logging.getLogger(__name__)

router = APIRouter(tags=["files"])


def _to_info(record: FileRecord) -> FileInfo:
    """Convert a record to its public representation.

    Args:
        record: The stored record.

    Returns:
        The public FileInfo.
    """
    return FileInfo(
        id=record.id,
        filename=record.filename,
        content_type=record.content_type,
        size=record.size,
        status=record.status,
        created_at=record.created_at,
    )


@router.post("/files", response_model=FileInfo, status_code=201)
def upload_file(
    request: Request,
    file: UploadFile = File(...),
    user_id: str = Depends(get_current_user),
    config: AppConfig = Depends(get_config),
    repo: FileRepository = Depends(get_repository),
) -> FileInfo:
    """Upload a file through the server (multipart/form-data).

    With the s3 backend the server forwards the bytes to S3. For large
    files, prefer POST /api/uploads so bytes go straight to S3.

    Args:
        request: The current request.
        file: The uploaded file.
        user_id: Authenticated user.
        config: Application settings.
        repo: Metadata repository.

    Returns:
        Metadata of the stored file.

    Raises:
        HTTPException: 415 for a disallowed type, 413 for an oversize file.
    """
    content_type = (file.content_type or "").lower()
    if content_type not in config.allowed_content_types:
        raise HTTPException(status_code=415, detail="Content type not allowed")
    file.file.seek(0, 2)
    size = file.file.tell()
    file.file.seek(0)
    if size > config.max_upload_size_bytes:
        raise HTTPException(status_code=413, detail="File too large")

    file_id = str(uuid.uuid4())
    key = f"uploads/{user_id}/{file_id}"
    backend = config.storage_backend
    get_storage(backend, config).save(file.file, key, content_type)
    record = FileRecord(
        id=file_id,
        owner_id=user_id,
        filename=file.filename or "upload",
        content_type=content_type,
        size=size,
        storage_key=key,
        location=backend,
        status=STATUS_READY,
    )
    repo.create(record)
    return _to_info(record)


@router.get("/files", response_model=List[FileInfo])
def list_files(
    user_id: str = Depends(get_current_user),
    repo: FileRepository = Depends(get_repository),
) -> List[FileInfo]:
    """List the caller's ready files.

    Args:
        user_id: Authenticated user.
        repo: Metadata repository.

    Returns:
        The caller's files, newest first.
    """
    return [_to_info(r) for r in repo.list_ready_for_owner(user_id)]


@router.get("/files/{file_id}")
def download_file(
    file_id: str,
    request: Request,
    user_id: str = Depends(get_current_user),
    config: AppConfig = Depends(get_config),
    repo: FileRepository = Depends(get_repository),
) -> Response:
    """Download a file.

    Authentication and the ownership check run first. Files stored in S3
    are served with a 302 redirect to a short-lived presigned URL. Files
    still on local disk are streamed by the server.

    Args:
        file_id: The file ID.
        request: The current request.
        user_id: Authenticated user.
        config: Application settings.
        repo: Metadata repository.

    Returns:
        A redirect (S3) or a streaming response (local).

    Raises:
        HTTPException: 404 if the file does not exist, is not ready, or
            belongs to another user.
    """
    record = repo.get_for_owner(file_id, user_id)
    if record is None or record.status != STATUS_READY:
        raise HTTPException(status_code=404, detail="File not found")

    expires_in = config.download_url_expiry_seconds
    backend = get_storage(record.location, config)
    try:
        response = backend.download_response(
            record.storage_key, record.filename, record.content_type, expires_in
        )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="File not found")

    if record.location == LOCATION_S3:
        # If the browser reports that this URL expired or was rejected, it
        # must call GET /files/{id} again for a new redirect. Never retry the
        # same URL.
        log_url_issued(
            user_id=user_id,
            key=record.storage_key,
            operation="download",
            expires_at=datetime.now(timezone.utc) + timedelta(seconds=expires_in),
            request_id=get_request_id(request),
        )
    return response
