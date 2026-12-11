# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""FastAPI application entry point.

Run locally (loopback only):
    uvicorn app.main:app --host 127.0.0.1 --port 8000
"""

import logging
import uuid
from contextlib import asynccontextmanager
from typing import Awaitable, Callable

from fastapi import FastAPI, Request, Response

from app.config import get_config
from app.routes import files, transfers

logging.basicConfig(level=logging.INFO, format="%(message)s")
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Validate configuration when the server starts.

    Args:
        app: The application.

    Yields:
        Control to the running application.

    Raises:
        ConfigurationError: If the environment is invalid.
    """
    config = get_config()
    logger.info("Starting with storage backend %s", config.storage_backend)
    yield


def create_app() -> FastAPI:
    """Create the FastAPI application.

    Returns:
        The configured application.
    """
    app = FastAPI(title="Presigned URL sample", lifespan=lifespan)

    @app.middleware("http")
    async def add_request_id(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        """Assign a request ID, used in audit logs, and return it in a header.

        Args:
            request: The incoming request.
            call_next: The next handler.

        Returns:
            The response with an X-Request-ID header.
        """
        request.state.request_id = str(uuid.uuid4())
        response = await call_next(request)
        response.headers["X-Request-ID"] = request.state.request_id
        return response

    app.include_router(files.router)
    app.include_router(transfers.router)
    return app


app = create_app()
