# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Shared FastAPI dependencies: authentication, repository and storage."""

import hmac
import logging
from typing import Optional

from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.config import AppConfig, get_config
from app.models.file_record import FileRepository
from app.storage.s3 import S3Storage

logger = logging.getLogger(__name__)

_bearer = HTTPBearer(auto_error=False)


def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(_bearer),
    config: AppConfig = Depends(get_config),
) -> str:
    """Resolve the bearer token to a user ID.

    DEVELOPMENT ONLY. The token map lives in configuration so the sample
    stays self-contained. Replace this with your application's real
    authentication (for example a session or an OIDC token verifier). The
    presigned URL code does not depend on how the user is identified.

    Args:
        credentials: Parsed Authorization header, if present.
        config: Application settings holding the token map.

    Returns:
        The user ID for the token.

    Raises:
        HTTPException: 401 if the token is missing or unknown.
    """
    unauthorized = HTTPException(
        status_code=401,
        detail="Missing or invalid bearer token",
        headers={"WWW-Authenticate": "Bearer"},
    )
    if credentials is None:
        raise unauthorized
    presented = credentials.credentials.encode()
    for token, user_id in config.auth_tokens.items():
        if hmac.compare_digest(token.encode(), presented):
            return user_id
    raise unauthorized


def get_repository(config: AppConfig = Depends(get_config)) -> FileRepository:
    """Return the metadata repository.

    Args:
        config: Application settings.

    Returns:
        A FileRepository for the configured database.
    """
    return FileRepository(config.database_path)


def get_s3_storage(config: AppConfig = Depends(get_config)) -> S3Storage:
    """Return the S3 backend for presigned transfers.

    Args:
        config: Application settings.

    Returns:
        An S3Storage for the configured bucket.

    Raises:
        HTTPException: 409 if STORAGE_BACKEND is not "s3".
    """
    if config.storage_backend != "s3":
        raise HTTPException(
            status_code=409,
            detail="Presigned transfers require STORAGE_BACKEND=s3",
        )
    return S3Storage(config.s3_bucket)
