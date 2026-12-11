# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

"""Tests for configuration loading and validation."""

from unittest.mock import patch

import pytest

from app.config import AppConfig, ConfigurationError, get_config


class TestAppConfig:
    """AppConfig.from_env and validation."""

    def test_defaults(self):
        """Defaults are 300 second expiry and the local backend."""
        with patch.dict("os.environ", {}, clear=True):
            config = AppConfig.from_env()
        assert config.storage_backend == "local"
        assert config.upload_url_expiry_seconds == 300
        assert config.download_url_expiry_seconds == 300
        assert config.auth_tokens == {}

    def test_rejects_expiry_above_seven_days(self):
        """604801 seconds is over the 7 day cap."""
        env = {"UPLOAD_URL_EXPIRY_SECONDS": "604801"}
        with patch.dict("os.environ", env, clear=True):
            with pytest.raises(ConfigurationError):
                AppConfig.from_env()

    def test_rejects_download_expiry_above_seven_days(self):
        """The cap applies to download URLs too."""
        env = {"DOWNLOAD_URL_EXPIRY_SECONDS": "700000"}
        with patch.dict("os.environ", env, clear=True):
            with pytest.raises(ConfigurationError):
                AppConfig.from_env()

    def test_accepts_exactly_seven_days(self):
        """604800 seconds is allowed."""
        env = {"UPLOAD_URL_EXPIRY_SECONDS": "604800"}
        with patch.dict("os.environ", env, clear=True):
            assert AppConfig.from_env().upload_url_expiry_seconds == 604800

    def test_rejects_non_integer(self):
        """Non-numeric values raise ConfigurationError."""
        with patch.dict(
            "os.environ", {"UPLOAD_URL_EXPIRY_SECONDS": "soon"}, clear=True
        ):
            with pytest.raises(ConfigurationError):
                AppConfig.from_env()

    def test_s3_backend_requires_bucket(self):
        """STORAGE_BACKEND=s3 without a bucket is an error."""
        with patch.dict("os.environ", {"STORAGE_BACKEND": "s3"}, clear=True):
            with pytest.raises(ConfigurationError):
                AppConfig.from_env()

    def test_rejects_unknown_backend(self):
        """Only local and s3 are valid."""
        with patch.dict("os.environ", {"STORAGE_BACKEND": "gcs"}, clear=True):
            with pytest.raises(ConfigurationError):
                AppConfig.from_env()

    def test_reads_dev_tokens(self):
        """DEV_AUTH_TOKENS is parsed as a JSON object."""
        env = {"DEV_AUTH_TOKENS": '{"t1": "alice"}'}
        with patch.dict("os.environ", env, clear=True):
            assert AppConfig.from_env().auth_tokens == {"t1": "alice"}

    def test_get_config_is_cached(self):
        """get_config returns the same object until the cache is cleared."""
        get_config.cache_clear()
        with patch.dict("os.environ", {}, clear=True):
            assert get_config() is get_config()
        get_config.cache_clear()
