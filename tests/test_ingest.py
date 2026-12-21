import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ingest import (collect, daily_chunks, document_id, flat_fields, ingestion_window,  # noqa: E402
                    parse_interested_events, to_documents)
from verkada_client import (VerkadaAuthenticationError, VerkadaClient,  # noqa: E402
                            VerkadaConnectionError)


def test_window_rounds_down_and_adds_overlap():
    now = datetime(2026, 12, 16, 10, 37, 42, tzinfo=timezone.utc)
    start, end = ingestion_window(now, 15, 15)
    assert datetime.fromtimestamp(end, timezone.utc) == datetime(2026, 12, 16, 10, 30, tzinfo=timezone.utc)
    assert end - start == 30 * 60


def test_default_overlap_is_five_minutes():
    now = datetime(2026, 12, 21, 0, 0, 4, tzinfo=timezone.utc)   # the 11:00 Sydney run, a few seconds late
    start, end = ingestion_window(now)
    assert datetime.fromtimestamp(end, timezone.utc) == datetime(2026, 12, 21, 0, 0, tzinfo=timezone.utc)
    assert datetime.fromtimestamp(start, timezone.utc) == datetime(2026, 12, 20, 23, 40, tzinfo=timezone.utc)


def test_daily_chunks_cover_range():
    assert list(daily_chunks(0, 86400 + 10)) == [(0, 86400), (86400, 86410)]


def test_events_filter_parsing():
    assert parse_interested_events("*") is None
    assert parse_interested_events("A, B") == {"A", "B"}
    assert parse_interested_events(None) is None  # default: keep every event
    assert "Live Stream Started" in parse_interested_events("Live Stream Started,User Login")


def test_document_id_is_stable_and_order_independent():
    a = {"event_name": "X", "timestamp": 1, "user": {"a": 1, "b": 2}}
    b = {"user": {"b": 2, "a": 1}, "timestamp": 1, "event_name": "X"}
    assert document_id(a) == document_id(b)
    assert document_id(a) != document_id({**a, "timestamp": 2})


def test_to_documents_adds_required_fields():
    docs = to_documents([{"event_name": "Live Stream Started"}, {}], "2026-12-16T00:00:00+00:00")
    assert docs[0]["pk"] == "Live Stream Started"
    assert docs[1]["pk"] == "unknown"
    assert all(len(d["id"]) == 64 for d in docs)


class FakeResponse:
    def __init__(self, status, body=None):
        self.status_code, self._body, self.reason, self.text = status, body or {}, "", ""

    def json(self):
        return self._body


class FakeSession:
    def __init__(self, responses):
        self.responses, self.calls = list(responses), []

    def request(self, method, url, headers=None, params=None, timeout=None):
        self.calls.append((method, url, dict(headers or {}), dict(params or {})))
        return self.responses.pop(0)


def make_client(responses):
    session = FakeSession(responses)
    return VerkadaClient(api_key="k", session=session, sleep=lambda s: None), session


def test_pagination_collects_all_pages():
    client, session = make_client([
        FakeResponse(200, {"token": "t1"}),
        FakeResponse(200, {"items": [{"n": 1}], "cursor": "Mg"}),
        FakeResponse(200, {"items": [{"n": 2}], "cursor": None}),
    ])
    assert client.get_audit_logs(1797397200, 1797398100) == [{"n": 1}, {"n": 2}]
    first, second = session.calls[1], session.calls[2]
    assert first[1].endswith("/v2/core/audit_logs")
    assert first[3]["start_time"] == "2026-12-16T05:00:00Z"
    assert first[3]["end_time"] == "2026-12-16T05:15:00Z"
    assert "cursor" not in first[3] and second[3]["cursor"] == "Mg"


def test_unexpected_response_shape_fails_loudly():
    client, _ = make_client([FakeResponse(200, {"token": "t"}),
                             FakeResponse(200, {"audit_logs": [], "next_page_token": None})])
    with pytest.raises(VerkadaConnectionError):
        client.get_audit_logs()


def test_each_item_becomes_its_own_document():
    """Shape of a real v2 response: two Live Stream events at the same second, different cameras."""
    item = {"details": {"duration": 1, "event_time": 1797397404, "version": 2},
            "event_name": "Live Stream Started", "timestamp": "2026-12-16T05:03:24Z",
            "user_id": "u1", "devices": [{"device_id": "cam-a", "device_type": "camera"}]}
    other = {**item, "devices": [{"device_id": "cam-b", "device_type": "camera"}]}
    client, _ = make_client([
        FakeResponse(200, {"token": "t"}),
        FakeResponse(200, {"cursor": "Mg", "items": [item]}),
        FakeResponse(200, {"cursor": None, "items": [other, {"event_name": "User Login"}]}),
    ])
    docs = collect(client, 0, 900, None)
    assert len(docs) == 3
    assert len({d["id"] for d in docs}) == 3
    assert docs[0]["devices"][0]["device_id"] == "cam-a"  # nested JSON kept as-is
    assert [d["pk"] for d in docs] == ["Live Stream Started", "Live Stream Started", "User Login"]


def test_401_refreshes_token_and_retries_once():
    client, session = make_client([
        FakeResponse(200, {"token": "old"}), FakeResponse(401),
        FakeResponse(200, {"token": "new"}),
        FakeResponse(200, {"items": [], "cursor": None}),
    ])
    assert client.get_audit_logs() == []
    assert session.calls[-1][2]["x-verkada-auth"] == "new"


def test_server_errors_retry_then_give_up():
    client, _ = make_client([FakeResponse(200, {"token": "t"})] + [FakeResponse(503)] * 3)
    with pytest.raises(VerkadaConnectionError):
        client.get_audit_logs()


def test_bad_api_key_fails_fast():
    client, session = make_client([FakeResponse(409)])
    with pytest.raises(VerkadaAuthenticationError):
        client.get_audit_logs()
    assert len(session.calls) == 1


def test_collect_filters_events():
    client, _ = make_client([
        FakeResponse(200, {"token": "t"}),
        FakeResponse(200, {"items": [{"event_name": "Live Stream Started"},
                                     {"event_name": "User Logged In"}],
                           "cursor": None}),
    ])
    docs = collect(client, 0, 900, {"Live Stream Started"})
    assert [d["event_name"] for d in docs] == ["Live Stream Started"]


def test_flat_fields_copy_nested_values_to_top_level():
    rec = {"details": {"duration": 9, "event_time": 1797395953, "version": 2},
           "devices": [{"details": {"name": "Hikvision", "site_name": "A Verkada ANZ Lab"},
                        "device_id": "bfa9", "device_name": "Hikvision",
                        "device_site_name": "A Verkada ANZ Lab", "device_type": "camera"}],
           "event_name": "Live Stream Started"}
    f = flat_fields(rec)
    assert f["duration_sec"] == 9 and f["device_name"] == "Hikvision" and f["device_detail_name"] == "Hikvision"
    assert f["device_site_name"] == "A Verkada ANZ Lab" and f["device_count"] == 1
    hist = flat_fields({"details": {"start_time": 1794892487}, "devices": None})
    assert hist["footage_start"] == "2026-11-17T05:14:47Z" and hist["device_name"] is None and hist["device_count"] == 0


def test_documents_keep_raw_json_and_add_flat_fields():
    doc = to_documents([{"event_name": "X", "details": {"duration": 5}, "devices": []}], "t")[0]
    assert doc["details"] == {"duration": 5} and doc["duration_sec"] == 5
    assert doc["id"] == document_id({"event_name": "X", "details": {"duration": 5}, "devices": []})
