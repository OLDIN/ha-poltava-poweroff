"""Constants for the Poltava Power Offline integration."""

import os
from datetime import timedelta
from enum import StrEnum

DOMAIN = "poltava_poweroff"

POWEROFF_GROUP_CONF = "poweroff_group"
# Which schedule source the entry uses (an id from sources.SOURCES)
CONF_SOURCE = "source"

UPDATE_INTERVAL = 300  # 5 minutes: balance between freshness and load on the site

# POE keeps the half hour after every scheduled outage for switching the queues ("gpv-s3" in its table):
# the power is usually back within minutes, but may be off until the end of it
SWITCHING_TIME = timedelta(minutes=30)

# Site base URL. Can be overridden via an environment variable (dev/e2e against a mock server).
BASE_URL = os.environ.get("POLTAVA_POWEROFF_BASE_URL", "https://energy-ua.info").rstrip("/")

# On-disk schedule cache (.storage/poltava_poweroff.<entry_id>)
STORAGE_VERSION = 1
STORAGE_KEY = f"{DOMAIN}"

# How many past days to keep in the cache
CACHE_KEEP_DAYS = 2

# Event entity: event types fired when the home queue schedule changes
EVENT_SCHEDULE_PUBLISHED = "published"  # a day that was unknown got a schedule (e.g. tomorrow)
EVENT_SCHEDULE_CHANGED = "changed"  # a known day's outages changed


def signal_schedule_changed(entry_id: str) -> str:
    """Dispatcher signal carrying the list of schedule changes of one config entry."""
    return f"{DOMAIN}_schedule_changed_{entry_id}"


# Event entity: what happens to the emergency outage at the home address
EVENT_EMERGENCY_REGISTERED = "registered"
EVENT_EMERGENCY_END_CHANGED = "end_changed"
EVENT_EMERGENCY_CLEARED = "cleared"  # the power returned or POE dropped the record

# Options of an entry; emergency monitoring exists only when all of them are set
CONF_POWER_ENTITY = "power_entity"  # binary_sensor, "on" = the home has power
CONF_FILIAL_ID = "filial_id"
CONF_CITY_ID = "city_id"
CONF_STREET_ID = "street_id"
CONF_HOUSE = "house"
EMERGENCY_OPTIONS = (CONF_POWER_ENTITY, CONF_FILIAL_ID, CONF_CITY_ID, CONF_STREET_ID, CONF_HOUSE)


def signal_emergency(entry_id: str) -> str:
    """Dispatcher signal carrying (event type, data) of one config entry's emergency outage."""
    return f"{DOMAIN}_emergency_{entry_id}"


STATE_ON = "Power ON"
STATE_OFF = "Power OFF"


class PowerOffGroup(StrEnum):
    """PowerOff groups in Poltava oblast."""

    OneOne = "1-1"
    OneTwo = "1-2"
    TwoOne = "2-1"
    TwoTwo = "2-2"
    ThreeOne = "3-1"
    ThreeTwo = "3-2"
    FourOne = "4-1"
    FourTwo = "4-2"
    FiveOne = "5-1"
    FiveTwo = "5-2"
    SixOne = "6-1"
    SixTwo = "6-2"


def group_display(group: str) -> str:
    """'4-1' -> '4.1' (as shown by the site and the card)."""
    return str(group).replace("-", ".")
