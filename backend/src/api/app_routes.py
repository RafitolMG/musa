"""What the installed apps ask to find out about new versions, and where they
say which one they run. The releases are public: an app checks before anyone
has signed in, and nothing there is private."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from src import app_releases, db
from src.auth import CurrentUser, current_user

router = APIRouter(prefix="/api/app", tags=["app"])

_CACHE = "public, max-age=300"


def _matches(if_none_match: str | None, etag: str) -> bool:
    if not if_none_match:
        return False
    tags = [t.strip().removeprefix("W/") for t in if_none_match.split(",")]
    return "*" in tags or etag in tags


def _answer(request: Request, got: tuple[bytes, str] | None, conditional: bool = True) -> Response:
    if got is None:
        return JSONResponse({"detail": "releases unavailable"}, status_code=503, headers={"Retry-After": "60"})
    body, etag = got
    headers = {"ETag": etag, "Cache-Control": _CACHE}
    if conditional and _matches(request.headers.get("if-none-match"), etag):
        return Response(status_code=304, headers=headers)
    return Response(body, media_type="application/json", headers=headers)


@router.get("/releases")
def releases(request: Request) -> Response:
    # Always the whole body: the phone apps' fetch goes through CapacitorHttp,
    # whose Response for a 304 throws (only a 204 gets an empty body there), so
    # a check with nothing new said it couldn't check. A few KB is no saving.
    return _answer(request, app_releases.response_body(), conditional=False)


@router.get("/sidestore.json")
def sidestore_source(request: Request) -> Response:
    """Added once to SideStore, which then offers the iPhone app and its updates."""
    return _answer(request, app_releases.source_body())


class ClientReport(BaseModel):
    platform: Literal["web", "android", "ios", "desktop"]
    # [0-9], not \d: that one takes any Unicode digit.
    version: str = Field(max_length=32, pattern=r"^([0-9]+\.[0-9]+\.[0-9]+|dev)$")
    # How the desktop app was installed: linux-appimage, linux, windows, macos.
    variant: str | None = Field(default=None, pattern=r"^[a-z0-9-]{1,32}$")


@router.post("/client", status_code=204)
def report_client(body: ClientReport, user: CurrentUser = Depends(current_user)) -> Response:
    """An app says what it is and which version it runs, once per start and
    after signing in. Kept on the session, which is one device."""
    db.set_session_client(user.session_id, platform=body.platform, version=body.version, variant=body.variant)
    return Response(status_code=204)
