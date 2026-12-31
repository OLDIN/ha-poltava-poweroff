## Fixed

- **The card no longer turns into "Configuration error" when a dashboard is opened while Home Assistant is starting.** The card file was served by the integration itself, so until the integration was loaded the browser got a 404, and the error stayed until the page was reloaded. The integration now copies the card to `config/www/poltava_poweroff/`, which Home Assistant serves from the first second.
- While it waits for its sensor, the card says that Home Assistant is starting, then shows the schedule by itself. An unavailable sensor is no longer shown as a day without outages.

After this update restart Home Assistant. The first restart still uses the old address; from the next one on, the card is there during the start.
