"""Verkada API client, adapted from the original collection script for Azure Functions.

Differences from the original script:
- The API token is cached in memory instead of token.json (the Functions file system is read-only).
- A 401 refreshes the token and retries once (the original looped forever on 401).
- 429 and 5xx responses and network errors are retried; other 4xx errors fail fast.
- Paginated calls return plain lists instead of a MockResponse.
- Uses the v2 audit log endpoint (GET /v2/core/audit_logs): ISO 8601 times, `items` + `cursor` paging.
- MVP: audit logs only (the notifications call is left out).
"""
import logging
import os
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import requests
from requests import exceptions as rex

logger = logging.getLogger(__name__)

DEFAULT_BASE_URL = "https://api.verkada.com"
DEFAULT_TIMEOUT = 30
DEFAULT_PAGE_SIZE = 200  # v2 maximum: fewer calls per window
TOKEN_LIFETIME_SECONDS = 25 * 60  # tokens last 30 minutes; refresh at 25
RETRY_WAIT_TIME = 10
MAX_RETRIES = 3


class VerkadaAuthenticationError(Exception):
    """Bad API key or token."""


class VerkadaTokenExpiredError(Exception):
    """The API token has expired (HTTP 401)."""


class VerkadaConnectionError(Exception):
    """Request failed after all retries."""


class VerkadaClient:
    def __init__(self, api_key: Optional[str] = None, base_url: Optional[str] = None,
                 session: Optional[requests.Session] = None, sleep=time.sleep, clock=time.time):
        self.api_key = api_key or os.environ.get("VERKADA_API_KEY")
        if not self.api_key:
            raise VerkadaAuthenticationError("VERKADA_API_KEY is not set")
        self.base_url = (base_url or os.environ.get("VERKADA_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.session = session or requests.Session()
        self._sleep = sleep
        self._clock = clock
        self._token: Optional[str] = None
        self._token_time = 0.0

    # ---- HTTP with retries -------------------------------------------------
    def _request(self, method: str, path: str, *, headers: Dict[str, str],
                 params: Optional[Dict[str, Any]] = None) -> requests.Response:
        url = f"{self.base_url}{path}"
        last_error: Optional[Exception] = None
        for attempt in range(1, MAX_RETRIES + 1):
            wait = attempt * RETRY_WAIT_TIME
            try:
                logger.info("%s %s (attempt %d/%d)", method, url, attempt, MAX_RETRIES)
                resp = self.session.request(method, url, headers=headers, params=params,
                                            timeout=DEFAULT_TIMEOUT)
            except (rex.ConnectionError, rex.Timeout) as e:
                last_error = VerkadaConnectionError(f"Connection error: {e}")
                logger.warning("Connection error: %s", e)
            except rex.RequestException as e:
                last_error = e
                logger.warning("Request error: %s", e)
            else:
                status = resp.status_code
                if 200 <= status < 300:
                    return resp
                if status == 401:
                    raise VerkadaTokenExpiredError("Token expired")
                if status == 409:
                    raise VerkadaAuthenticationError("Authentication error: bad API key or token")
                if status == 429:
                    wait = RETRY_WAIT_TIME
                    logger.warning("Rate limit hit")
                elif status < 500:
                    raise VerkadaConnectionError(
                        f"Client error {status} {resp.reason or ''} for {method} {url}: {resp.text[:500]}")
                else:
                    logger.warning("Server error %s for %s %s", status, method, url)
                last_error = VerkadaConnectionError(f"HTTP {status} for {method} {url}")
            if attempt < MAX_RETRIES:
                logger.info("Retrying in %d seconds", wait)
                self._sleep(wait)
        raise VerkadaConnectionError(f"Request failed after {MAX_RETRIES} attempts: {last_error}")

    # ---- Auth ---------------------------------------------------------------
    def _get_token(self, force: bool = False) -> str:
        expired = self._clock() - self._token_time > TOKEN_LIFETIME_SECONDS
        if force or not self._token or expired:
            resp = self._request("POST", "/token", headers={
                "x-api-key": self.api_key, "Content-Type": "application/json"})
            self._token = resp.json()["token"]
            self._token_time = self._clock()
            logger.info("Verkada API token refreshed")
        return self._token

    def _authed_get(self, path: str, params: Dict[str, Any]) -> requests.Response:
        for attempt in (1, 2):
            headers = {"x-verkada-auth": self._get_token(force=attempt == 2),
                       "Content-Type": "application/json"}
            try:
                return self._request("GET", path, headers=headers, params=params)
            except VerkadaTokenExpiredError:
                if attempt == 2:
                    raise
                logger.info("Token expired; refreshing and retrying once")
        raise AssertionError("unreachable")

    # ---- Pagination ---------------------------------------------------------
    def get_all_pages(self, path: str, params: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Follow cursor pagination and return every item as one flat list.

        v2 endpoints return {"items": [...], "cursor": "..."}; keep paging while cursor is not null.
        """
        items: List[Dict[str, Any]] = []
        cursor = None
        pages = 0
        while True:
            query = {k: v for k, v in params.items() if v is not None}
            if cursor:
                query["cursor"] = cursor
            body = self._authed_get(path, query).json()
            page_items = body.get("items")
            if page_items is None:
                raise VerkadaConnectionError(
                    f"Unexpected response from {path}: no 'items' list (keys: {sorted(body)})")
            items.extend(page_items)
            pages += 1
            cursor = body.get("cursor")
            if not cursor:
                break
        logger.info("Fetched %d items from %s across %d page(s)", len(items), path, pages)
        return items

    # ---- Endpoints ----------------------------------------------------------
    def get_audit_logs(self, start_time: Optional[int] = None, end_time: Optional[int] = None,
                       limit: int = DEFAULT_PAGE_SIZE) -> List[Dict[str, Any]]:
        """GET /v2/core/audit_logs for [start_time, end_time) given as Unix seconds."""
        return self.get_all_pages("/v2/core/audit_logs", {
            "start_time": _iso(start_time), "end_time": _iso(end_time), "limit": limit})


def _iso(unix_seconds: Optional[int]) -> Optional[str]:
    """Unix seconds -> '2026-12-16T05:00:00Z' (the v2 API takes ISO 8601 UTC)."""
    if unix_seconds is None:
        return None
    return datetime.fromtimestamp(unix_seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
