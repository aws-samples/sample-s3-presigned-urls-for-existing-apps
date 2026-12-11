# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Audit logging for presigned URL issuance."""

import json
import logging
import uuid
from datetime import datetime
from typing import Optional

from fastapi import Request

logger = logging.getLogger(__name__)

# TODO: link_id cannot be matched exactly to an S3 or CloudTrail event, because the
# app signs every URL with its own credentials. For an exact join, sign each
# issuance with its own STS role session and record the signing session ARN here.
# See "Matching issuance to use" in docs/faq.md and
# https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html


def get_request_id(request: Request) -> str:
    """Return the request ID assigned by the middleware.

    Args:
        request: The current request.

    Returns:
        The request ID, or "unknown" if the middleware did not set one.
    """
    return getattr(request.state, "request_id", "unknown")


def log_url_issued(
    *,
    user_id: str,
    key: str,
    operation: str,
    expires_at: datetime,
    request_id: str,
    link_id: Optional[str] = None,
) -> str:
    """Write one JSON audit line for a presigned URL that was issued.

    Args:
        user_id: User the URL was issued to.
        key: Object key the URL grants access to.
        operation: One of upload_put, upload_post, upload_part, download.
        expires_at: Time the URL stops working.
        request_id: ID of the API request that issued the URL.
        link_id: Optional link ID. A new UUID is generated if omitted.

    Returns:
        The link ID written to the log.
    """
    link_id = link_id or str(uuid.uuid4())
    logger.info(
        json.dumps(
            {
                "user_id": user_id,
                "key": key,
                "operation": operation,
                "expires_at": expires_at.isoformat(),
                "link_id": link_id,
                "request_id": request_id,
            }
        )
    )
    return link_id
