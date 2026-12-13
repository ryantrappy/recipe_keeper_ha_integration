"""Extract safe diagnostic fields without exposing provider payloads."""

import re


def http_status(error: Exception) -> int | None:
    """Read structured status codes or the Skylight client's fixed error prefix."""
    for cause in (error, error.__cause__):
        if cause is None:
            continue
        for obj in (cause, getattr(cause, "response", None)):
            for field in ("status", "status_code"):
                code = getattr(obj, field, None)
                if isinstance(code, int) and 400 <= code <= 599:
                    return int(code)
        match = re.match(r"^(?:GET|POST) /[^ ]+ → ([45]\d{2})(?=:|$)", str(cause))
        if match:
            return int(match[1])
    return None
