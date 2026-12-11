# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""File records and a small SQLite repository (standard library, no ORM)."""

import logging
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional

logger = logging.getLogger(__name__)

STATUS_PENDING = "pending"
STATUS_READY = "ready"
STATUS_CANCELLED = "cancelled"
STATUS_REJECTED = "rejected"

LOCATION_LOCAL = "local"
LOCATION_S3 = "s3"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT,
    storage_key TEXT NOT NULL,
    location TEXT NOT NULL,
    status TEXT NOT NULL,
    upload_method TEXT,
    upload_id TEXT,
    created_at TEXT NOT NULL
)
"""


@dataclass
class FileRecord:
    """Metadata for one stored file.

    Attributes:
        id: Public file ID (UUID).
        owner_id: User ID of the owner.
        filename: Original file name, kept for display and downloads only.
        content_type: Media type declared at upload.
        size: Size in bytes.
        sha256: Base64 SHA-256 declared at upload, if any.
        storage_key: Server-generated key (S3) or relative path (local).
        location: "local" or "s3".
        status: pending, ready, cancelled or rejected.
        upload_method: PUT, POST or MULTIPART for presigned uploads.
        upload_id: S3 multipart upload ID, if any.
        created_at: UTC creation time as an ISO 8601 string.
    """

    id: str
    owner_id: str
    filename: str
    content_type: str
    size: int
    storage_key: str
    location: str
    status: str
    sha256: Optional[str] = None
    upload_method: Optional[str] = None
    upload_id: Optional[str] = None
    created_at: str = ""

    def __post_init__(self) -> None:
        """Fill in the creation time when it is not supplied."""
        if not self.created_at:
            self.created_at = datetime.now(timezone.utc).isoformat()


class FileRepository:
    """SQLite-backed store for FileRecord objects.

    Each call opens its own connection, so the repository is safe to use
    from FastAPI's worker threads.

    Attributes:
        db_path: Path of the SQLite database file.
    """

    def __init__(self, db_path: str) -> None:
        """Create the repository and its table if needed.

        Args:
            db_path: Path of the SQLite database file.
        """
        self.db_path = db_path
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as conn, conn:
            conn.execute(_SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        """Open a connection that returns rows as mappings.

        Returns:
            A new SQLite connection.
        """
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def create(self, record: FileRecord) -> None:
        """Insert a new record.

        Args:
            record: The record to store.
        """
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "INSERT INTO files (id, owner_id, filename, content_type, size, "
                "sha256, storage_key, location, status, upload_method, upload_id, "
                "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    record.id,
                    record.owner_id,
                    record.filename,
                    record.content_type,
                    record.size,
                    record.sha256,
                    record.storage_key,
                    record.location,
                    record.status,
                    record.upload_method,
                    record.upload_id,
                    record.created_at,
                ),
            )

    def get_for_owner(self, file_id: str, owner_id: str) -> Optional[FileRecord]:
        """Fetch a record only if the given user owns it.

        Args:
            file_id: The file ID.
            owner_id: The requesting user's ID.

        Returns:
            The record, or None if it does not exist or belongs to someone else.
        """
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM files WHERE id = ? AND owner_id = ?",
                (file_id, owner_id),
            ).fetchone()
        return FileRecord(**dict(row)) if row else None

    def list_ready_for_owner(self, owner_id: str) -> List[FileRecord]:
        """List a user's files that are ready, newest first.

        Args:
            owner_id: The requesting user's ID.

        Returns:
            Matching records.
        """
        with closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT * FROM files WHERE owner_id = ? AND status = ? "
                "ORDER BY created_at DESC",
                (owner_id, STATUS_READY),
            ).fetchall()
        return [FileRecord(**dict(row)) for row in rows]

    def update_status(self, file_id: str, status: str) -> None:
        """Change a record's status.

        Args:
            file_id: The file ID.
            status: The new status.
        """
        with closing(self._connect()) as conn, conn:
            conn.execute("UPDATE files SET status = ? WHERE id = ?", (status, file_id))
