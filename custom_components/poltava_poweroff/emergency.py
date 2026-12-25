"""Emergency outage at the home address: watched while there is no power although the schedule says there should be.

A monitoring "episode" starts when the power sensor is off and the schedule does not explain it (some
moment since the power went off had no scheduled outage), and lasts until the sensor reports on. Only
during an episode is POE asked about the address.

POE registers every outage of the hourly schedule at the address too, and its queues are often switched on a few
minutes late. So right after a scheduled outage such a record is not an emergency yet; a real accident is, at once.
"""

from __future__ import annotations

import logging
from dataclasses import asdict, astuple
from datetime import datetime, timedelta
from typing import Any

from homeassistant.const import STATE_OFF, STATE_ON
from homeassistant.core import CALLBACK_TYPE, Event, HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import (
    EventStateChangedData,
    async_track_state_change_event,
    async_track_time_change,
)
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .const import (
    DOMAIN,
    EVENT_EMERGENCY_CLEARED,
    EVENT_EMERGENCY_END_CHANGED,
    EVENT_EMERGENCY_REGISTERED,
    SWITCHING_TIME,
    signal_emergency,
)
from .coordinator import PoltavaPowerOffCoordinator
from .poe_address import Accident, Address, PoeAddressClient

LOGGER = logging.getLogger(__name__)

REQUEST_INTERVAL = timedelta(seconds=300)
TICK_JITTER = timedelta(seconds=1)  # the minute tick does not fire at exactly the same moment every time
EARLY_SWITCH_OFF = timedelta(minutes=15)  # queues are switched off a bit before the scheduled time
STORAGE_VERSION = 1
HISTORY_WINDOW = timedelta(days=2)  # how far back to look for the moment the power went off


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _to_storage(accident: Accident) -> dict[str, Any]:
    return {**asdict(accident), "start": _iso(accident.start), "expected_end": _iso(accident.expected_end)}


def _from_storage(data: dict[str, Any]) -> Accident:
    end = data["expected_end"]
    return Accident(
        **{
            **data,
            "start": datetime.fromisoformat(data["start"]),
            "expected_end": datetime.fromisoformat(end) if end else None,
        }
    )


class EmergencyMonitor:
    """State of the emergency outage at one address."""

    def __init__(
        self,
        hass: HomeAssistant,
        coordinator: PoltavaPowerOffCoordinator,
        client: PoeAddressClient,
        address: Address,
        power_entity: str,
    ) -> None:
        self.hass = hass
        self.coordinator = coordinator
        self.client = client
        self.address = address
        self.power_entity = power_entity
        self.active = False
        self._episode = 0  # an answer to a request made in another episode is dropped
        self._requesting = False
        self._off_since: datetime | None = None  # when the power went off; a flapping sensor keeps it
        self._unsubscribe: list[CALLBACK_TYPE] = []
        # The accident sent as "registered" and not cleared yet; kept across restarts
        self._announced: Accident | None = None
        self._store: Store[dict[str, Any]] = Store(
            hass, STORAGE_VERSION, f"{DOMAIN}.{coordinator.config_entry.entry_id}.emergency"
        )
        self._reset()

    def _reset(self) -> None:
        self._record: Accident | None = None  # the latest answer of POE
        self.accident: Accident | None = None  # the same, once it counts as an emergency
        self.known = False  # False = POE has not answered in this episode
        self.stale = False  # the last request failed
        self.checked_at: datetime | None = None  # last answer of POE
        self._requested_at: datetime | None = None
        self._published_return: datetime | None = None

    # ------------------------------------------------------------- lifecycle

    async def async_load(self) -> None:
        """Recall what happened before a restart.

        The announced accident: not to register it twice, and to clear it. The moment the power went off:
        after a restart the sensor's last change is the restart itself.
        """
        self._off_since = await self._async_off_since_from_history()
        data = await self._store.async_load()
        try:
            if data and data["accident"] and data["address"] == list(astuple(self.address)):
                self._announced = _from_storage(data["accident"])
        except (KeyError, TypeError, ValueError):
            LOGGER.warning("Ignoring the saved emergency outage: it cannot be read")

    async def _async_off_since_from_history(self) -> datetime | None:
        """The first "off" after the last "on" the recorder has; None if it can't tell."""
        if "recorder" not in self.hass.config.components:
            return None
        from homeassistant.components.recorder import get_instance, history

        try:
            changes = await get_instance(self.hass).async_add_executor_job(
                history.state_changes_during_period,
                self.hass,
                dt_util.utcnow() - HISTORY_WINDOW,
                None,
                self.power_entity,
            )
        except Exception:  # noqa: BLE001 - without the history the monitor still works from now on
            LOGGER.warning("Cannot read the history of the power sensor", exc_info=True)
            return None
        since = None
        for state in changes.get(self.power_entity.lower(), []):
            if state.state == STATE_ON:
                since = None
            elif state.state == STATE_OFF and since is None:
                since = state.last_changed
        return since

    @callback
    def _announce(self, accident: Accident | None) -> None:
        self._announced = accident
        data = {"address": list(astuple(self.address)), "accident": _to_storage(accident) if accident else None}
        self.hass.async_create_task(self._store.async_save(data), f"{DOMAIN}_emergency_save")

    @callback
    def async_start(self) -> None:
        self._unsubscribe = [
            async_track_state_change_event(self.hass, [self.power_entity], self._power_changed),
            async_track_time_change(self.hass, self._minute_passed, second=0),
        ]
        self._check()

    @callback
    def async_stop(self) -> None:
        for unsubscribe in self._unsubscribe:
            unsubscribe()
        self._unsubscribe = []
        self._episode += 1
        self.active = False
        self._reset()

    @callback
    def _power_changed(self, event: Event[EventStateChangedData]) -> None:
        self._check()

    @callback
    def _minute_passed(self, now: datetime) -> None:
        self._check()

    # ------------------------------------------------------------ monitoring

    @callback
    def _check(self) -> None:
        """Start or stop the episode and ask POE when it is time to."""
        state = self.hass.states.get(self.power_entity)
        power = state.state if state else None
        if power == STATE_ON:
            self._off_since = None
            if self.active or self._announced:  # announced but not active: power returned during a restart
                self._finish()
            return
        if not self.active:
            # unavailable / unknown neither starts nor stops an episode
            if state is None or power != STATE_OFF:
                return
            self._off_since = self._off_since or state.last_changed
            if self._off_by_schedule(self._off_since):
                return
            self._episode += 1
            self._reset()
            self.active = True
            self._publish()
        elif self._record and not self.accident and not self._is_switching(self._record):
            self._apply()  # the switching time is over and the power is still off
        elif self.return_at() != self._published_return:
            self._publish()  # the estimate passed or the schedule changed
        self._request_if_due()

    def _off_by_schedule(self, went_off: datetime, switching: timedelta = timedelta()) -> bool:
        """Scheduled outages, each longer by `switching`, cover all the time from the power going off until now."""
        covered_until = went_off
        for start, end in sorted(self.coordinator.intervals(self.coordinator.home)):
            if start - EARLY_SWITCH_OFF <= covered_until < end + switching:
                covered_until = end + switching
        return covered_until > dt_util.now()

    def _is_switching(self, record: Accident) -> bool:
        """The record is only the scheduled outage that has just ended, and the queues are still being switched."""
        if self._announced and self._announced.accident_id == record.accident_id:
            return False  # already told about: a schedule extended later does not take it back
        return (
            record.scheduled and self._off_since is not None and self._off_by_schedule(self._off_since, SWITCHING_TIME)
        )

    @callback
    def _finish(self) -> None:
        """The power is back."""
        previous = self._announced
        self._episode += 1
        self.active = False
        self._reset()
        self._publish()
        if previous:
            self._announce(None)
            self._send(EVENT_EMERGENCY_CLEARED, previous)

    @callback
    def _request_if_due(self) -> None:
        if self._requesting:
            return
        now = dt_util.utcnow()
        if self._requested_at and now - self._requested_at < REQUEST_INTERVAL - TICK_JITTER:
            return
        self._requesting = True
        self._requested_at = now
        # A background task: a slow site must not delay the start of Home Assistant
        self.coordinator.config_entry.async_create_background_task(
            self.hass, self._request(self._episode), f"{DOMAIN}_emergency"
        )

    async def _request(self, episode: int) -> None:
        try:
            accident = await self.client.status(self.address)
        except Exception as err:  # noqa: BLE001 - whatever it is, the state is unknown, never "no accident"
            if episode == self._episode:
                if not self.stale:
                    # The type only: the text of an unexpected error could contain the address
                    LOGGER.warning("Cannot check for an emergency outage on poe.pl.ua (%s)", type(err).__name__)
                self.stale = True
                self._publish()
        else:
            if episode == self._episode:
                self._record = accident
                self.known = True
                self.stale = False
                self.checked_at = dt_util.now()
                self._apply()
        finally:
            self._requesting = False
            if episode != self._episode and self.active:
                self._request_if_due()  # a new episode started while this request was open

    @callback
    def _apply(self) -> None:
        """Show what POE answered and send the events that follow from it."""
        previous = self._announced
        accident = None if self._record and self._is_switching(self._record) else self._record
        self.accident = accident
        self._publish()
        if accident is None:
            if previous:
                self._announce(None)
                self._send(EVENT_EMERGENCY_CLEARED, previous)
        elif previous is None or previous.accident_id != accident.accident_id:
            self._announce(accident)
            self._send(EVENT_EMERGENCY_REGISTERED, accident)
        elif previous.expected_end != accident.expected_end:
            self._announce(accident)
            self._send(EVENT_EMERGENCY_END_CHANGED, accident)

    @callback
    def _publish(self) -> None:
        self._published_return = self.return_at()
        self.coordinator.async_update_listeners()

    @callback
    def _send(self, event_type: str, accident: Accident) -> None:
        async_dispatcher_send(
            self.hass,
            signal_emergency(self.coordinator.config_entry.entry_id),
            event_type,
            self.attributes(accident),
        )

    # ------------------------------------------------------------------ data

    def return_at(self) -> datetime | None:
        """When the power should be back: the estimate of POE, or later if a scheduled outage covers it."""
        if self.accident is None or self.accident.expected_end is None:
            return None
        now = dt_util.now()
        estimate = result = self.accident.expected_end
        for start, end in self.coordinator.intervals(self.coordinator.home):
            # covering the estimate, or (when the estimate is overdue) running now
            if start <= estimate < end or (estimate <= now and start <= now < end):
                result = max(result, end)
        return result if result > now else None

    def _schedule_end(self, record: Accident | None) -> datetime | None:
        """When the outage should have ended by the schedule, if the record promises a later time; else None.

        POE is slow to update the record of an outage it cuts short: the time in it is then the old end of the
        outage with its switching time.
        """
        if record is None or not record.scheduled or record.expected_end is None:
            return None
        schedule = self.coordinator.home.schedule
        for start, end in self.coordinator.intervals(self.coordinator.home):
            if start - EARLY_SWITCH_OFF <= record.start < end and end + SWITCHING_TIME < record.expected_end:
                # Midnight is the real end only when the next day is known
                cut_off = end == dt_util.start_of_local_day(end) and end.date().isoformat() not in schedule
                return None if cut_off else end
        return None

    def attributes(self, accident: Accident | None = None) -> dict[str, Any]:
        """Data of the binary sensor and the event; `accident` for one that is already gone."""
        accident = accident or self.accident
        return {
            "start": _iso(accident.start) if accident else None,
            "expected_end": _iso(accident.expected_end) if accident else None,
            "return_at": _iso(self.return_at()),
            "message": accident.message if accident else None,
            "queue_info": accident.queue_info if accident else None,
            "planned_message": accident.planned_message if accident else None,
            "scheduled": accident.scheduled if accident else None,
            "schedule_end": _iso(self._schedule_end(accident)),
            "monitoring": self.active,
            "last_checked": _iso(self.checked_at),
            "data_stale": self.stale,
        }

    def contract_attributes(self) -> dict[str, str | bool | None]:
        """What the card reads from the home queue attributes."""
        accident = self.accident
        return {
            "emergency_start": _iso(accident.start) if accident else None,
            "emergency_end": _iso(accident.expected_end) if accident else None,
            "emergency_return": _iso(self.return_at()),
            "emergency_scheduled": accident.scheduled if accident else None,
            "emergency_schedule_end": _iso(self._schedule_end(accident)),
            "emergency_message": accident.message if accident else None,
        }
