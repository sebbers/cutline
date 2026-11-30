from __future__ import annotations

from typing import Literal

from cutline_core.models.common import ApiModel


class Health(ApiModel):
    status: Literal["ok", "degraded"]
    database: Literal["ok", "unavailable"]
