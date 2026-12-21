"""Azure Functions entry points: a 15-minute timer and an on-demand backfill endpoint.

Both write through a Cosmos DB output binding, which upserts by "id", so reruns never duplicate.
VERKADA_API_KEY is a Key Vault reference that Azure resolves before the code reads it.
VERKADA_BASE_URL comes from the Verkada organization region chosen in the Deploy to Azure wizard.
"""
import json
import logging
import os
from datetime import datetime, timezone

import azure.functions as func

from ingest import collect, daily_chunks, ingestion_window, parse_interested_events
from verkada_client import VerkadaClient

app = func.FunctionApp()

DATABASE = "verkada"
CONTAINER = "audit_logs"
COSMOS_CONNECTION = "COSMOS"  # app setting COSMOS__accountEndpoint, signed in by managed identity
MAX_BACKFILL_DAYS = 31

_client = None  # reused on a warm instance, so the Verkada token is cached between runs


def get_client() -> VerkadaClient:
    global _client
    if _client is None:
        _client = VerkadaClient()
    return _client


def _write(out: func.Out[func.DocumentList], docs) -> None:
    if docs:
        out.set(func.DocumentList([func.Document.from_dict(d) for d in docs]))


@app.timer_trigger(schedule="%SCHEDULE%", arg_name="timer", run_on_startup=False, use_monitor=True)
@app.cosmos_db_output(arg_name="out", database_name=DATABASE,
                      container_name=CONTAINER, connection=COSMOS_CONNECTION)
def ingest_audit_logs(timer: func.TimerRequest, out: func.Out[func.DocumentList]) -> None:
    if timer.past_due:
        logging.warning("Timer is past due; running now")
    start, end = ingestion_window(datetime.now(timezone.utc),
                                  overlap_minutes=int(os.environ.get("OVERLAP_MINUTES", "5")))
    docs = collect(get_client(), start, end,
                   parse_interested_events(os.environ.get("INTERESTED_EVENTS")))
    _write(out, docs)


@app.route(route="backfill", methods=["POST"], auth_level=func.AuthLevel.FUNCTION)
@app.cosmos_db_output(arg_name="out", database_name=DATABASE,
                      container_name=CONTAINER, connection=COSMOS_CONNECTION)
def backfill(req: func.HttpRequest, out: func.Out[func.DocumentList]) -> func.HttpResponse:
    """POST /api/backfill?days=7  or  ?start=<unix>&end=<unix>  (max 31 days)."""
    now = int(datetime.now(timezone.utc).timestamp())
    try:
        if req.params.get("start"):
            start = int(req.params["start"])
            end = int(req.params.get("end") or now)
        else:
            start, end = now - int(req.params.get("days", "1")) * 86400, now
    except ValueError:
        return func.HttpResponse("start, end and days must be whole numbers", status_code=400)
    if not 0 <= end - start <= MAX_BACKFILL_DAYS * 86400:
        return func.HttpResponse(f"Range must be 0 to {MAX_BACKFILL_DAYS} days", status_code=400)

    events = parse_interested_events(os.environ.get("INTERESTED_EVENTS"))
    docs = {}
    try:
        for chunk_start, chunk_end in daily_chunks(start, end):
            docs.update({d["id"]: d for d in collect(get_client(), chunk_start, chunk_end, events)})
    except Exception as exc:  # report what went wrong instead of a bare 500 (no secrets in the message)
        logging.exception("Backfill failed while reading from Verkada")
        return func.HttpResponse(json.dumps({"error": f"{type(exc).__name__}: {exc}", "collected_before_error": len(docs)}),
                                 status_code=502, mimetype="application/json")
    _write(out, list(docs.values()))
    return func.HttpResponse(json.dumps({"start": start, "end": end, "audit_logs": len(docs)}),
                             mimetype="application/json")
