"""Turns Verkada audit logs into Cosmos DB documents. No Azure dependencies, so it is easy to test."""
import hashlib
import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

logger = logging.getLogger(__name__)

DEFAULT_INTERESTED_EVENTS = "*"  # store every audit event unless INTERESTED_EVENTS lists names


def ingestion_window(now: datetime, interval_minutes: int = 15,
                     overlap_minutes: int = 5) -> Tuple[int, int]:
    """Return (start, end) Unix seconds.

    end is the most recent interval boundary (as in the original script); start goes back one
    interval plus an overlap so late-arriving logs are caught. Upserts by id make overlap safe.
    """
    now = now.astimezone(timezone.utc).replace(second=0, microsecond=0)
    end = now - timedelta(minutes=now.minute % interval_minutes)
    start = end - timedelta(minutes=interval_minutes + overlap_minutes)
    return int(start.timestamp()), int(end.timestamp())


def daily_chunks(start: int, end: int, chunk_seconds: int = 86400) -> Iterable[Tuple[int, int]]:
    while start < end:
        yield start, min(start + chunk_seconds, end)
        start += chunk_seconds


def parse_interested_events(value: Optional[str]) -> Optional[Set[str]]:
    """Comma-separated event names. '*' or empty keeps every event (returns None)."""
    if value is None:
        value = DEFAULT_INTERESTED_EVENTS
    value = value.strip()
    if value in ("", "*"):
        return None
    return {v.strip() for v in value.split(",") if v.strip()}


def document_id(record: Dict[str, Any]) -> str:
    """Stable id from the record's content: the same log always gets the same id."""
    canonical = json.dumps(record, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def flat_fields(record: Dict[str, Any]) -> Dict[str, Any]:
    """Top-level copies of nested values (details, devices[0]), so watch time and camera/site
    fields can be queried and reported on without unpacking arrays."""
    details = record.get("details") if isinstance(record.get("details"), dict) else {}
    devices = record.get("devices") if isinstance(record.get("devices"), list) else []
    dev = devices[0] if devices and isinstance(devices[0], dict) else {}
    dev_details = dev.get("details") if isinstance(dev.get("details"), dict) else {}
    duration = details.get("duration")
    start = details.get("start_time")
    return {
        "duration_sec": duration if isinstance(duration, (int, float)) else None,
        "footage_start": (datetime.fromtimestamp(start, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                          if isinstance(start, (int, float)) else None),
        "device_count": len(devices),
        "device_id": dev.get("device_id"),
        "device_name": dev.get("device_name"),
        "device_site_name": dev.get("device_site_name"),
        "device_type": dev.get("device_type"),
        "device_detail_name": dev_details.get("name"),
    }


def to_documents(records: Iterable[Dict[str, Any]], ingested_at: str) -> List[Dict[str, Any]]:
    docs = []
    for record in records:
        doc = dict(record)
        doc.update(flat_fields(record))
        if "id" in record:
            doc["sourceId"] = record["id"]
        doc["id"] = document_id(record)
        doc["pk"] = str(record.get("event_name") or "unknown")
        doc["ingestedAt"] = ingested_at
        docs.append(doc)
    return docs


def collect(client, start: int, end: int,
            interested_events: Optional[Set[str]]) -> List[Dict[str, Any]]:
    """Fetch audit logs for [start, end), filter them, and return Cosmos documents."""
    logs = client.get_audit_logs(start_time=start, end_time=end)
    if interested_events is not None:
        logs = [log for log in logs if log.get("event_name") in interested_events]
    docs = to_documents(logs, datetime.now(timezone.utc).isoformat())
    logger.info("Window %s-%s: %d audit logs kept", start, end, len(docs))
    return docs
