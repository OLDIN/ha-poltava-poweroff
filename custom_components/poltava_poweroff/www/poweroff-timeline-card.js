const CARD_VERSION = '1.8.3';

// The card's own font: the same look on any OS/browser (and identical screenshots in tests).
// Inter (SIL OFL 1.1), Latin + Cyrillic only, ~67 KB. The files live next to the card: www/fonts/.
const FONT_FAMILY = 'PoweroffInter';
const FONT_STACK = `"${FONT_FAMILY}", var(--ha-font-family-body, Roboto), system-ui, sans-serif`;
// config/www first: it is served while HA is still starting. The integration's own path is the fallback.
const FONT_BASES = ['/local/poltava_poweroff/fonts/', '/poltava_poweroff_static/fonts/'];
const FONT_FILES = [
  {
    file: 'inter-latin-wght-normal.woff2',
    unicodeRange: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
  },
  { file: 'inter-cyrillic-wght-normal.woff2', unicodeRange: 'U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116' },
];

/**
 * Browsers ignore @font-face inside shadow DOM (where HA cards live),
 * so the font is registered globally via the FontFace API, once per page.
 */
function loadCardFonts() {
  if (typeof FontFace === 'undefined' || !document.fonts || window.__poweroffFontsLoaded) return;
  window.__poweroffFontsLoaded = true;
  FONT_FILES.forEach(({ file, unicodeRange }) => {
    const face = new FontFace(FONT_FAMILY, FONT_BASES.map((base) => `url(${base}${file}) format('woff2')`).join(', '), {
      weight: '100 900',
      style: 'normal',
      display: 'swap',
      unicodeRange,
    });
    document.fonts.add(face);
    face.load().catch(() => { /* no file: the fallback font from the stack is used */ });
  });
}

// Spiral geometry: shared by the segments and the battery mark (also while it animates).
const SPIRAL = { ARC_WIDTH: 45, INITIAL_RADIUS: 35, RADIUS_STEP: 2.3 };
// The accident hatch: pink like an outage, with darker red diagonal stripes.
const HATCH = { WIDTH: 4, PERIOD: 9 };
// Colours of the ring and of what explains it. `colorblind` tells an outage from power by more than red and green:
// orange and blue stay apart with any common colour blindness.
const PALETTES = {
  default: {
    off: 'rgb(255 182 193)', on: 'rgb(144 238 144)', keptOn: 'rgb(64 224 208)', stripe: '#c62f45',
    battery: '#e53935', charge: '#1e88e5',
  },
  colorblind: {
    off: '#f0a53a', on: '#6cc4f5', keptOn: '#f0e442', stripe: '#6b3500',
    battery: '#d81b60', charge: '#1a3a8f',
  },
};
// Makes the pattern id unique per card: there is no shadow root, so all cards share one id space.
let hatchPatterns = 0;
// How long the battery mark glides to its new spot when the forecast changes.
const BATTERY_MARK_ANIM_MS = 1200;

// A gap in the power sensor shorter than this is a drop-out (a device reconnecting), not an unknown stretch.
const POWER_BLIP_MS = 5 * 60 * 1000;

/** Minutes from local midnight of a moment in ms. */
function minuteOfDay(ms) {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
}

const QUEUES = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];

// Says that a tap opens the text of poe.pl.ua
const POE_ICON = '<ha-icon icon="mdi:information-outline"></ha-icon>';

const CARD_STYLES = `
  poweroff-timeline-card ha-card { overflow: visible; font-family: ${FONT_STACK}; }
  poweroff-timeline-card button { font-family: inherit; }

  .pot-header {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 16px 16px 0;
    width: 100%;
    box-sizing: border-box;
    min-width: 0;
  }

  .pot-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

  .day-switcher {
    display: flex;
    align-items: center;
    gap: 2px;
    background: var(--secondary-background-color, #262626);
    border-radius: 10px;
    padding: 3px;
    min-width: 0;
  }

  .day-switcher-button {
    height: 28px;
    padding: 0 12px;
    border-radius: 8px;
    cursor: pointer;
    transition: all 0.2s ease;
    font-size: 13.5px;
    font-weight: 600;
    white-space: nowrap;
    color: var(--secondary-text-color, #b5b5b5);
    background: transparent;
    border: none;
    margin: 0;
  }

  .day-switcher-button.empty:not(.active) { opacity: 0.55; }
  .day-switcher-button.active { background: var(--primary-color, #03a9f4); color: #fff; }
  .day-switcher-button:hover:not(.active) {
    background: var(--divider-color, rgba(255, 255, 255, 0.1));
    color: var(--primary-text-color);
  }

  .queue-chip {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 34px;
    padding: 0 8px 0 10px;
    border-radius: 10px;
    border: 1px solid var(--divider-color, #3a3a3a);
    background: var(--secondary-background-color, #262626);
    color: var(--primary-text-color);
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .queue-chip[hidden] { display: none; }
  .queue-chip.open { border-color: var(--primary-color, #03a9f4); }
  .queue-chip ha-icon { --mdc-icon-size: 18px; color: var(--secondary-text-color, #9e9e9e); }

  .queue-menu {
    position: absolute;
    top: 56px;
    right: 16px;
    z-index: 10;
    width: 268px;
    box-sizing: border-box;
    padding: 12px;
    border-radius: 14px;
    background: var(--card-background-color, #2a2a2a);
    border: 1px solid var(--divider-color, #3a3a3a);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
  .queue-menu[hidden] { display: none; }
  .queue-menu-caption { font-size: 12px; font-weight: 500; color: var(--secondary-text-color, #a8a8a8); margin-bottom: 8px; }
  .queue-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
  .queue-option {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    height: 44px;
    border-radius: 10px;
    border: 1px solid var(--divider-color, #333);
    background: transparent;
    color: var(--primary-text-color);
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .queue-option.home { border-color: var(--secondary-text-color, #6a6a6a); }
  .queue-option.selected { background: var(--primary-color, #03a9f4); border-color: var(--primary-color, #03a9f4); color: #fff; }
  .queue-option ha-icon { --mdc-icon-size: 14px; }
  .queue-menu-hint { display: flex; align-items: center; gap: 6px; margin-top: 10px; font-size: 12px; color: var(--secondary-text-color, #a8a8a8); }
  .queue-menu-hint ha-icon { --mdc-icon-size: 14px; }

  .spiral-wrapper { display: flex; flex-direction: column; gap: 12px; align-items: center; text-align: center; }
  .spiral-chart { width: 100%; max-width: 520px; }
  .spiral-segment { transition: opacity 0.3s ease; }
  .spiral-hour-label { font-size: 24px; font-weight: 900; fill: #0f3547; text-anchor: middle; dominant-baseline: middle; }
  .spiral-chart text { font-family: ${FONT_STACK}; }
  .spiral-center-text { fill: #b1b1b1; text-anchor: middle; }
  .center-date { font-size: 15px; font-weight: 600; fill: #8f8f8f; }
  .center-state { font-weight: 800; fill: #aab1b6; }
  .center-sub { font-size: 17px; font-weight: 600; fill: #e6e6e6; }
  .center-totals { font-weight: 700; font-variant-numeric: tabular-nums; }
  .center-unit { font-weight: 500; fill: #9b9b9b; }
  .center-loading { font-size: 18px; font-weight: 500; }

  .intervals { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; }
  .interval { padding: 4px 7px; border-radius: 8px; font-size: 12.5px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--primary-text-color); background: var(--secondary-background-color, rgba(127, 127, 127, 0.14)); }
  .interval.past { opacity: 0.45; text-decoration: line-through; }
  .interval.next { outline: 2px solid var(--pot-off); }
  .next-line { font-size: 14px; color: var(--secondary-text-color, #b5b5b5); }
  .next-line b { font-weight: 600; color: var(--primary-text-color); white-space: nowrap; }
  .status-chips { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; width: 100%; }
  .chip { flex: 1 1 130px; min-width: 0; display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 10px; text-align: left; background: var(--secondary-background-color, rgba(127, 127, 127, 0.14)); }
  .chip-bar { flex-shrink: 0; width: 4px; height: 30px; border-radius: 2px; }
  .chip b { display: block; font-size: 14px; font-weight: 600; color: var(--primary-text-color); }
  .chip small { display: block; font-size: 12px; color: var(--secondary-text-color, #b5b5b5); }
  .chip.ok small { color: rgb(144 238 144); }
  .chip.short small { color: #ff7f7c; }

  /* The text of poe.pl.ua: a popup over the chips or the next line, opened like the one of "Графік оновлено" */
  .poe-wrap { position: relative; }
  .poe-more { border: none; font: inherit; color: inherit; cursor: pointer; }
  .poe-more ha-icon { --mdc-icon-size: 14px; vertical-align: -2px; }
  .next-line .poe-more { background: none; padding: 4px 8px; }

  .info-banner, .stale-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    box-sizing: border-box;
    padding: 8px 12px;
    border-radius: 10px;
    font-size: 13px;
    text-align: left;
    color: var(--primary-text-color);
  }
  .info-banner { justify-content: space-between; background: rgba(138, 180, 248, 0.12); border: 1px solid rgba(138, 180, 248, 0.35); }
  .info-banner button {
    border: none;
    background: none;
    color: var(--primary-color, #8ab4f8);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
    padding: 6px 0;
  }
  .stale-banner { align-items: flex-start; background: rgba(255, 167, 38, 0.15); border: 1px solid rgba(255, 167, 38, 0.45); }
  .stale-banner ha-icon { --mdc-icon-size: 18px; color: #ffa726; flex-shrink: 0; }

  .no-data-note { font-size: 13px; color: var(--secondary-text-color, #b5b5b5); }

  .updated-line, .key-button {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    font-size: 12px;
    color: var(--secondary-text-color, #b5b5b5);
    opacity: 0.85;
    cursor: help;
    border: none;
    background: none;
    font-family: inherit;
    padding: 4px 8px;
  }
  .updated-main { display: flex; align-items: center; gap: 6px; }
  .updated-line ha-icon, .key-button ha-icon { --mdc-icon-size: 16px; }

  /* Tooltip above the "Графік оновлено" line: hover/focus on desktop, tap on phones */
  .updated-wrap { position: relative; display: inline-flex; justify-content: center; }
  .updated-tooltip, .poe-tooltip, .key-tooltip {
    position: absolute;
    bottom: calc(100% + 10px);
    left: 50%;
    z-index: 10;
    box-sizing: border-box;
    width: max-content;
    max-width: min(300px, 90vw);
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--secondary-background-color, #2f2f2f);
    border: 1px solid var(--divider-color, #444);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    color: var(--primary-text-color, #e1e1e1);
    font-size: 12px;
    line-height: 1.5;
    text-align: left;
    pointer-events: none;
    opacity: 0;
    visibility: hidden;
    transform: translate(-50%, 4px);
    transition: opacity 0.15s ease, transform 0.15s ease, visibility 0.15s;
  }
  .updated-tooltip::after {
    content: '';
    position: absolute;
    top: 100%;
    left: 50%;
    margin-left: -6px;
    border: 6px solid transparent;
    border-top-color: var(--secondary-background-color, #2f2f2f);
  }
  .updated-wrap:focus-within .updated-tooltip,
  .updated-wrap.open .updated-tooltip,
  .key-wrap:focus-within .key-tooltip,
  .key-wrap.open .key-tooltip {
    opacity: 1;
    visibility: visible;
    transform: translate(-50%, 0);
  }
  /* Not on a touch screen: there the hover stays after a tap and would keep a closed popup shown */
  @media (hover: hover) {
    .updated-wrap:hover .updated-tooltip,
    .key-wrap:hover .key-tooltip { opacity: 1; visibility: visible; transform: translate(-50%, 0); }
  }
  .poe-tooltip { display: grid; gap: 6px; width: 100%; max-width: none; overflow-wrap: anywhere; }
  .poe-more:focus-visible ~ .poe-tooltip,
  .poe-wrap.open .poe-tooltip {
    opacity: 1;
    visibility: visible;
    transform: translate(-50%, 0);
  }
  @media (hover: hover) {
    .poe-more:hover ~ .poe-tooltip { opacity: 1; visibility: visible; transform: translate(-50%, 0); }
  }
  /* The row under everything: when the schedule changed and the key of the ring. The key popup is centred on the row */
  .foot { position: relative; display: flex; align-items: center; justify-content: center; width: 100%; container-type: inline-size; }
  /* Both in one row: where the word does not fit next to the date, the button is its icon alone */
  @container (max-width: 345px) {
    .key-label { display: none; }
    .foot .updated-line, .foot .key-button { padding-left: 4px; padding-right: 4px; }
  }
  .key-wrap { display: inline-flex; }
  .key-button { cursor: pointer; }
  .key-tooltip { display: grid; gap: 7px; font-size: 13px; }
  .key-tooltip .tooltip-sep { margin: 2px -12px; }
  .key-row { display: flex; align-items: center; gap: 8px; }
  .key-colour { flex-shrink: 0; width: 14px; height: 14px; border-radius: 4px; }
  .key-mark { flex-shrink: 0; width: 4px; height: 14px; margin: 0 5px; border-radius: 2px; box-shadow: 0 0 0 1.5px rgba(0, 0, 0, 0.6); }
  .tooltip-row { display: flex; align-items: flex-start; gap: 6px; }
  .tooltip-row ha-icon { flex-shrink: 0; margin-top: 1px; }
  .tooltip-row ha-icon { --mdc-icon-size: 14px; color: var(--secondary-text-color, #a8a8a8); }
  .tooltip-row.ok ha-icon { color: #65a46f; }
  .tooltip-row.error { color: #ffb74d; overflow-wrap: anywhere; }
  .tooltip-row.error ha-icon { color: #ffa726; }
  .tooltip-sep { height: 1px; margin: 9px -12px; background: var(--divider-color, #444); }

  /* The last schedule change in the tooltip: only what changed; green = more light, red = less */
  .diff-day + .diff-day { margin-top: 8px; }
  .diff-title { font-weight: 600; margin-bottom: 2px; }
  .diff-row { display: flex; align-items: center; gap: 6px; }
  .diff-note + .diff-row, .diff-row + .diff-row { margin-top: 4px; }
  .diff-bar { flex-shrink: 0; width: 4px; height: 14px; border-radius: 2px; background: rgb(255 182 193); }
  .diff-bar.faded { opacity: 0.35; }
  .diff-row s { color: var(--secondary-text-color, #9a9a9a); }
  .diff-row mark { padding: 0 2px; border-radius: 3px; font-weight: 700; color: var(--primary-text-color); background: rgba(127, 127, 127, 0.22); }
  .diff-row mark.good { background: rgba(144, 238, 144, 0.16); }
  .diff-row mark.bad { background: rgba(255, 127, 124, 0.2); }
  .diff-note { padding-left: 10px; color: var(--secondary-text-color, #a8a8a8); }
  .diff-note.good { color: rgb(144 238 144); }
  .diff-note.bad { color: #ff7f7c; }
  .pot-light .diff-note.good { color: #2e7d32; }
  .pot-light .diff-note.bad { color: #c62828; }
  .pot-light .diff-row mark.good { background: rgba(46, 125, 50, 0.16); }
  .pot-light .diff-row mark.bad { background: rgba(198, 40, 40, 0.14); }
  .pot-light .diff-bar.faded { opacity: 0.5; }
`;

// Visual editor (HA's built-in form): labels and hints shown in the card editor
const EDITOR_LABELS = {
  entity: 'Сутність графіка',
  show_queue_switcher: 'Показувати перемикач черг',
  queue_entity: 'Сутність перемикача черг',
  battery_entity: 'Час роботи акумулятора',
  charge_entity: 'Час до повного заряду',
  charge_soc_entity: 'Сенсор заряду, %',
  charge_target: 'Заряджати до, %',
  power_entity: 'Наявність світла',
  auto_tomorrow: 'Автоматично перемикати на «Завтра»',
  palette: 'Палітра',
};
const EDITOR_HELPERS = {
  entity: 'Сенсор стану світла з інтеграції Poltava Power Offline (зазвичай sensor.power_state).',
  queue_entity: 'Можна залишити порожнім: картка знайде select.poweroff_view_queue сама.',
  battery_entity:
    'Необов\'язково. Сенсор із залишком часу роботи акумулятора чи ДБЖ (год, хв, с або «Г:ХХ»). '
    + 'Картка покаже червону лінію, коли він сяде.',
  charge_entity:
    'Необов\'язково. Сенсор із часом до повного заряду (год, хв, с, «Г:ХХ», «0h 29m») '
    + 'або з моментом, коли зарядиться (дата й час, device_class: timestamp). '
    + 'Картка покаже синю лінію, коли акумулятор зарядиться.',
  charge_soc_entity:
    'Потрібен, лише якщо заряджати не до 100%: заряд акумулятора у відсотках. '
    + 'Час до повного заряду буде перераховано до вибраної цілі.',
  charge_target:
    'До скількох відсотків заряджати: сутність, наприклад повзунок input_number. '
    + 'Порожньо: 100. Число можна вказати в YAML (charge_target: 80).',
  power_entity:
    'Необов\'язково. Датчик, який бачить, чи є світло насправді (увімкнено — є). '
    + 'Коли він розходиться з графіком, картка покаже те, що є зараз.',
  auto_tomorrow: 'Коли сьогоднішні відключення минули, показувати графік на завтра.',
  palette: '«Для дальтонізму»: відключення оранжеве, світло блакитне, замість рожевого й зеленого.',
};

/**
 * Remaining time of a state object, in hours: hours by default, or converted from the entity's unit
 * (min, s, d); "H:MM[:SS]" and "Xh Ym" ("0h 29m", "2h", "45m") strings are accepted too. A moment in time
 * (an ISO timestamp, as a `device_class: timestamp` sensor has) counts as the time left until it, from `now`.
 * null when unknown, or when that moment has passed.
 */
function parseDurationHours(obj, now = new Date()) {
  if (!obj) return null;
  const raw = String(obj.state).trim();
  let hours;
  const moment = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw) ? Date.parse(raw.replace(' ', 'T')) : null;
  const clock = raw.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
  const words = raw.match(/^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+(?:\.\d+)?)\s*m(?:in)?)?$/i);
  if (moment !== null) {
    if (Number.isNaN(moment)) return null;
    hours = (moment - now.getTime()) / 3600000;
  } else if (clock) {
    hours = Number(clock[1]) + Number(clock[2]) / 60 + Number(clock[3] || 0) / 3600;
  } else if (words && (words[1] || words[2])) {
    hours = Number(words[1] || 0) + Number(words[2] || 0) / 60;
  } else {
    const value = Number(raw);
    if (raw === '' || !Number.isFinite(value)) return null;
    const unit = String((obj.attributes || {}).unit_of_measurement || 'h').toLowerCase();
    const factor = { s: 1 / 3600, sec: 1 / 3600, min: 1 / 60, m: 1 / 60, d: 24 }[unit] ?? 1;
    hours = value * factor;
  }
  return hours >= 0 ? hours : null;
}

class PowerOffTimelineCard extends HTMLElement {
  /** Default config for the card picker: the integration's state sensor, if there is one. */
  static getStubConfig(hass) {
    const states = (hass && hass.states) || {};
    const found = Object.keys(states).find(
      (id) => id.startsWith('sensor.') && Array.isArray(states[id].attributes?.poweroff_periods_today),
    );
    return { entity: found || 'sensor.power_state' };
  }

  /** Schema for HA's built-in visual editor (no custom editor element needed). */
  static getConfigForm() {
    return {
      schema: [
        { name: 'entity', required: true, selector: { entity: { filter: { integration: 'poltava_poweroff', domain: 'sensor' } } } },
        { name: 'show_queue_switcher', default: true, selector: { boolean: {} } },
        { name: 'queue_entity', selector: { entity: { filter: { integration: 'poltava_poweroff', domain: 'select' } } } },
        { name: 'battery_entity', selector: { entity: { filter: { domain: 'sensor' } } } },
        { name: 'charge_entity', selector: { entity: { filter: { domain: 'sensor' } } } },
        { name: 'charge_soc_entity', selector: { entity: { filter: { domain: 'sensor' } } } },
        { name: 'charge_target', selector: { entity: { filter: { domain: ['input_number', 'number', 'sensor'] } } } },
        { name: 'power_entity', selector: { entity: { filter: { domain: 'binary_sensor' } } } },
        { name: 'auto_tomorrow', default: true, selector: { boolean: {} } },
        {
          name: 'palette',
          default: 'default',
          selector: {
            select: {
              mode: 'dropdown',
              options: [{ value: 'default', label: 'Звичайна' }, { value: 'colorblind', label: 'Для дальтонізму' }],
            },
          },
        },
      ],
      computeLabel: (schema) => EDITOR_LABELS[schema.name],
      computeHelper: (schema) => EDITOR_HELPERS[schema.name],
      assertConfig: (config) => {
        if (config.queue_entity === false) {
          // The old YAML way to hide the switcher; the form cannot show `false` in an entity field
          throw new Error('queue_entity: false — замініть на show_queue_switcher: false, щоб редагувати візуально');
        }
      },
    };
  }

  setConfig(config) {
    if (!config.entity) {
      throw new Error('Please define an entity');
    }
    this.config = config;
    this.selectedTab = 'today'; // 'today' or 'tomorrow'
    this._userPickedTab = false; // after a manual choice the tab is not switched automatically until midnight
    this._lastState = undefined;
    this._lastQueueState = undefined;
    this._lastRenderAt = 0;
    this._menuOpen = false;
    this._localQueue = undefined; // the queue this device shows; read from localStorage on first use
    this._remote = null; // schedule of that queue, asked from the integration
    this._showDetails = false;
    this._showPoe = false; // the popup with the text of poe.pl.ua
    this._showKey = false; // the popup that names the colours and marks of the ring
    this._queueEntityId = null;
    this._lastBatteryState = undefined;
    this._lastPowerState = undefined;
    this._powerHistory = null;
    this._powerHistoryKey = null;
    // In the card editor setConfig is called on every change: redraw the preview right away
    if (this.card && this._hass) this.hass = this._hass;
  }

  /** The "view queue" select entity: from the config or discovered automatically. */
  findQueueEntity(hass) {
    // The result is remembered in _queueEntityId: dataSource() reads the schedule from it
    if (this.config.queue_entity === false || this.config.show_queue_switcher === false) {
      this._queueEntityId = null;
      return null;
    }
    if (this.config.queue_entity) {
      this._queueEntityId = hass.states[this.config.queue_entity] ? this.config.queue_entity : null;
      return this._queueEntityId;
    }
    if (this._queueEntityId && hass.states[this._queueEntityId]) return this._queueEntityId;
    const home = hass.states[this.config.entity]?.attributes?.queue;
    const found = Object.keys(hass.states).find((id) => {
      if (!id.startsWith('select.')) return false;
      const a = hass.states[id].attributes || {};
      return a.home_queue !== undefined && (!home || a.home_queue === home);
    });
    this._queueEntityId = found || null;
    return this._queueEntityId;
  }

  set hass(hass) {
    this._hass = hass;

    // hass is set on EVERY state change of any entity in HA. Re-render only when our
    // entities changed, once a minute (so the current-time marker moves), or on a new day: the states
    // written at midnight may come while the clock of this device still says yesterday.
    const stateObj = hass.states[this.config.entity];
    const queueId = this.findQueueEntity(hass);
    const queueObj = queueId ? hass.states[queueId] : undefined;
    const batteryObj = this.config.battery_entity ? hass.states[this.config.battery_entity] : undefined;
    const chargeObjs = this.chargeStates(hass);
    const powerObj = this.config.power_entity ? hass.states[this.config.power_entity] : undefined;
    this.loadPowerHistory(hass, powerObj);
    const starting = this.isStarting(hass);
    if (
      this.card &&
      starting === this._lastStarting &&
      stateObj === this._lastState &&
      queueObj === this._lastQueueState &&
      batteryObj === this._lastBatteryState &&
      powerObj === this._lastPowerState &&
      chargeObjs.length === (this._lastChargeStates || []).length &&
      chargeObjs.every((obj, i) => obj === this._lastChargeStates[i]) &&
      Date.now() - this._lastRenderAt < 60000 &&
      new Date(this._lastRenderAt).toDateString() === new Date().toDateString()
    ) {
      return;
    }
    this._lastState = stateObj;
    this._lastQueueState = queueObj;
    this._lastBatteryState = batteryObj;
    this._lastChargeStates = chargeObjs;
    this._lastPowerState = powerObj;
    this._lastStarting = starting;

    if (!this.card) {
      this.buildSkeleton();
    }

    this.updateTimeline();
  }

  /** State objects the charge mark depends on (sensor, charge level, target when it is an entity), for change detection. */
  chargeStates(hass) {
    const { charge_entity: charge, charge_soc_entity: soc, charge_target: target } = this.config;
    if (!charge) return [];
    return [charge, soc, typeof target === 'string' ? target : undefined].map((id) => (id ? hass.states[id] : undefined));
  }

  /**
   * Today's past states of `power_entity` from the recorder. Asked again only when the sensor or the day
   * changes. Without the recorder the card paints the current state alone.
   */
  loadPowerHistory(hass, powerObj) {
    if (!powerObj || typeof hass.callWS !== 'function') return;
    const id = this.config.power_entity;
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const key = `${id}|${midnight.getTime()}|${powerObj.state}|${powerObj.last_changed}`;
    if (key === this._powerHistoryKey) return;
    this._powerHistoryKey = key;
    hass.callWS({
      type: 'history/history_during_period',
      start_time: midnight.toISOString(),
      entity_ids: [id],
      minimal_response: true,
      no_attributes: true,
    }).then((result) => {
      if (key !== this._powerHistoryKey) return; // an older answer than the latest question
      this._powerHistory = { id, rows: (result && result[id]) || [] };
      this.updateTimeline();
    }).catch(() => {
      // HA is still starting: ask again with the next state change
      if (key === this._powerHistoryKey && this.isStarting(this._hass)) this._powerHistoryKey = null;
    });
  }

  buildSkeleton() {
    loadCardFonts();
    hatchPatterns += 1;
    this._hatchId = `pot-emergency-hatch-${hatchPatterns}`;
    this.card = document.createElement('ha-card');
    this.appendChild(this.card);

    this.styleEl = document.createElement('style');
    this.styleEl.textContent = CARD_STYLES;
    this.card.appendChild(this.styleEl);

    this.headerContainer = document.createElement('div');
    this.headerContainer.className = 'pot-header';

    // The day switch names the shown day, so the header needs no title
    this.daySwitcher = document.createElement('div');
    this.daySwitcher.className = 'day-switcher';
    this.todayButton = this.makeDayButton('today', 'Сьогодні');
    this.tomorrowButton = this.makeDayButton('tomorrow', 'Завтра');
    this.daySwitcher.appendChild(this.todayButton);
    this.daySwitcher.appendChild(this.tomorrowButton);
    this.headerContainer.appendChild(this.daySwitcher);

    const actions = document.createElement('div');
    actions.className = 'pot-actions';

    // Queue chip (shown only when the select entity exists)
    this.queueChip = document.createElement('button');
    this.queueChip.type = 'button';
    this.queueChip.className = 'queue-chip';
    this.queueChip.setAttribute('aria-haspopup', 'true');
    this.queueChip.setAttribute('aria-expanded', 'false');
    this.queueChip.setAttribute('title', 'Обрати чергу для перегляду');
    this.queueChip.hidden = true;
    this.queueChip.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.setMenuOpen(!this._menuOpen);
    });
    actions.appendChild(this.queueChip);

    this.headerContainer.appendChild(actions);

    // Queue picker menu
    this.queueMenu = document.createElement('div');
    this.queueMenu.className = 'queue-menu';
    this.queueMenu.hidden = true;
    this.queueMenu.addEventListener('click', (ev) => ev.stopPropagation());
    this.queueMenu.innerHTML = `
      <div class="queue-menu-caption">Показати графік черги</div>
      <div class="queue-grid">
        ${QUEUES.map((q) => `<button type="button" class="queue-option" data-queue="${q}">${q}</button>`).join('')}
      </div>
      <div class="queue-menu-hint"><ha-icon icon="mdi:home-outline"></ha-icon><span>ваша черга — сенсори й автоматизації завжди по ній</span></div>`;
    this.queueMenu.querySelectorAll('.queue-option').forEach((btn) => {
      btn.addEventListener('click', () => this.selectQueue(btn.dataset.queue));
    });
    this.headerContainer.appendChild(this.queueMenu);

    this._outsideClick = () => this.setMenuOpen(false);
    // A click anywhere but on a popup's own button closes the popup; the button is handled by the card itself
    this._outsidePopupClick = (ev) => {
      if (ev !== this._popupClick) this.setPopup(null);
    };

    this.card.appendChild(this.headerContainer);

    this.content = document.createElement('div');
    this.content.style.padding = '16px';
    this.content.addEventListener('click', (ev) => {
      const target = ev.target.closest && ev.target.closest('[data-action]');
      if (!target) return;
      if (target.dataset.action === 'go-home') this.selectQueue(this._homeQueue);
      const popup = { 'toggle-details': '_showDetails', 'toggle-key': '_showKey', 'toggle-poe': '_showPoe' }[target.dataset.action];
      if (popup) {
        this._popupClick = ev; // the same click reaches the document next: it must not close what it opened
        this.setPopup(this[popup] ? null : popup);
      }
    });
    this.card.appendChild(this.content);
  }

  makeDayButton(tab, title) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'day-switcher-button';
    button.setAttribute('data-tab', tab);
    button.title = title;
    button.textContent = title;
    button.addEventListener('click', () => {
      this._userPickedTab = true;
      if (this.selectedTab !== tab) {
        this.selectedTab = tab;
        this.updateTimeline();
      }
    });
    return button;
  }

  setMenuOpen(open) {
    this._menuOpen = open;
    if (!this.queueMenu) return;
    this.queueMenu.hidden = !open;
    this.queueChip.classList.toggle('open', open);
    this.queueChip.setAttribute('aria-expanded', String(open));
    if (open) {
      document.addEventListener('click', this._outsideClick);
    } else {
      document.removeEventListener('click', this._outsideClick);
    }
  }

  /** Opens the popup kept in the flag `name` (`_showDetails`, `_showKey` or `_showPoe`) and closes the others; null closes all. */
  setPopup(name) {
    const flags = ['_showDetails', '_showKey', '_showPoe'];
    const changed = flags.some((flag) => this[flag] !== (flag === name));
    flags.forEach((flag) => { this[flag] = flag === name; });
    if (name) {
      document.addEventListener('click', this._outsidePopupClick);
    } else {
      document.removeEventListener('click', this._outsidePopupClick);
    }
    if (changed) this.updateTimeline();
  }

  disconnectedCallback() {
    if (this._outsidePopupClick) document.removeEventListener('click', this._outsidePopupClick);
    if (this._outsideClick) document.removeEventListener('click', this._outsideClick);
  }

  selectQueue(queue) {
    this.setMenuOpen(false);
    if (!this._queueEntityId || !queue) return;
    // The choice is kept on this device only: the select entity is shared by everyone in the household
    this._localQueue = queue === this._homeQueue ? null : queue;
    this.storeLocalQueue(this._localQueue);
    this.updateTimeline();
  }

  localQueueKey() {
    return `poltava_poweroff.view_queue.${this.config.entity}`;
  }

  /** The queue chosen on this device, or null for the home queue. */
  localQueue() {
    if (this._localQueue === undefined) {
      let saved = null;
      try {
        saved = window.localStorage.getItem(this.localQueueKey());
      } catch (err) {
        saved = null;
      }
      this._localQueue = QUEUES.includes(saved) ? saved : null;
    }
    return this._localQueue;
  }

  storeLocalQueue(queue) {
    try {
      if (queue) window.localStorage.setItem(this.localQueueKey(), queue);
      else window.localStorage.removeItem(this.localQueueKey());
    } catch (err) {
      /* private mode: the choice lasts until the page is closed */
    }
  }

  /**
   * Asks the integration for another queue's schedule; asked again when it is older than five minutes
   * or was asked for yesterday: its "today" and "tomorrow" are one day off since midnight.
   * The clock of this device may be ahead of Home Assistant, so its day (`haDay`) must be the same too.
   */
  ensureRemote(queue, sensor) {
    // The service is not there yet: the failure would be kept as a day without outages
    if (this.isStarting(this._hass)) return;
    const at = Date.now();
    const midnight = new Date().setHours(0, 0, 0, 0);
    const haDay = sensor && sensor.last_updated ? new Date(sensor.last_updated).toDateString() : null;
    const last = this._remote;
    const known = last && last.queue === queue && last.at >= midnight && last.haDay === haDay ? last : null;
    if (known && (known.pending || at - known.at < 5 * 60 * 1000)) return;
    const asked = { queue, attrs: known ? known.attrs : null, at, haDay, pending: true };
    this._remote = asked;
    const settle = (attrs) => {
      if (this._remote !== asked) return; // another queue was picked meanwhile, or a new day has begun
      this._remote = { ...asked, attrs, pending: false };
      this.updateTimeline();
    };
    this._hass
      .callWS({
        type: 'call_service',
        domain: 'poltava_poweroff',
        service: 'get_queue_schedule',
        service_data: { queue, entity_id: this._queueEntityId },
        return_response: true,
      })
      .then((result) => settle((result && result.response) || result))
      .catch((err) => {
        const old = this._remote && this._remote.queue === queue ? this._remote.attrs : null;
        settle({
          poweroff_periods_today: [],
          poweroff_periods_tomorrow: [],
          ...(old || {}),
          data_stale: true,
          last_error: String((err && err.message) || err),
        });
      });
  }

  /** Where the schedule comes from: the select (view queue) or the sensor itself (old behaviour). */
  dataSource() {
    const sensor = this._hass.states[this.config.entity];
    const queueObj = this._queueEntityId ? this._hass.states[this._queueEntityId] : undefined;
    const home = queueObj ? queueObj.attributes.home_queue : sensor && sensor.attributes.queue;
    const local = queueObj ? this.localQueue() : null;
    if (local && local !== home) {
      // Another queue, chosen on this device: its schedule comes from the integration
      this.ensureRemote(local, sensor);
      const remote = this._remote && this._remote.queue === local ? this._remote : null;
      const attrs = { ...((remote && remote.attrs) || {}), queue: local, loading: !(remote && remote.attrs) };
      return { sensor, queueObj, source: { attributes: attrs }, viewQueue: local, home };
    }
    return { sensor, queueObj, source: sensor, viewQueue: home, home };
  }

  /** The card file is served before the integrations are loaded, so the card may be drawn without its entities. */
  isStarting(hass) {
    const state = hass.config && hass.config.state;
    return Boolean(state) && state !== 'RUNNING';
  }

  updateTimeline() {
    this._lastRenderAt = Date.now();
    const data = this.dataSource();
    const { queueObj, viewQueue, home } = data;
    const starting = this.isStarting(this._hass);
    // Without the sensor there is no schedule: an empty one would read as "no outages today"
    const noData = !data.sensor || !data.source ? starting : data.sensor.state === 'unavailable';
    const note = noData ? (starting ? 'Home Assistant запускається…' : 'Графік зараз недоступний') : '';
    const sensor = noData ? { state: 'unavailable', attributes: {} } : data.sensor;
    const entity = noData ? { attributes: { loading: true } } : data.source;
    if (!sensor || !entity) {
      this.content.innerHTML = '<div>Entity not found</div>';
      return;
    }

    const attrs = entity.attributes || {};
    this._homeQueue = home;
    const loading = Boolean(attrs.loading);
    const shownQueue = viewQueue;

    const todayPeriods = loading ? [] : attrs.poweroff_periods_today || [];
    const tomorrowPeriods = loading ? [] : attrs.poweroff_periods_tomorrow || [];
    const nextOff = attrs.next_off;
    const nextOn = attrs.next_on;
    const now = new Date();

    // What the home really has had today and has now; the sensor knows nothing about other queues.
    const isHome = !loading && shownQueue === this._homeQueue;
    const grid = isHome ? this.gridState() : null;
    const powerRuns = isHome ? this.powerRuns(now) : [];
    if (grid) {
      // After a drop-out or a restart `last_changed` is late: the history knows when this stretch began.
      // One that reaches back to midnight began at an unknown time.
      const run = powerRuns[powerRuns.length - 1];
      if (run) grid.since = run.from > new Date(now).setHours(0, 0, 0, 0) ? new Date(run.from).toISOString() : null;
      const nowSlot = now.getHours() * 2 + (now.getMinutes() >= 30 ? 1 : 0);
      grid.scheduledOff = this.buildPattern(todayPeriods)[nowSlot] === '0';
      grid.scheduleKnown = attrs.today_known !== false;
    }
    const emergency = isHome ? this.emergencyState(sensor, now, grid, powerRuns) : null;
    // A scheduled outage has just ended and the queues are being switched: the power is due any minute
    const switching = grid && !grid.on && !grid.scheduledOff && !emergency ? new Date(attrs.switching_until || NaN) : null;
    const switchingUntil = switching && switching > now ? switching : null;
    if (grid) grid.switchingUntil = switchingUntil;
    if (!emergency) this._showPoe = false;

    // At midnight the day shown as "tomorrow" becomes today, and a tab picked by hand was about yesterday
    const dayShown = now.toDateString();
    if (this._dayShown && this._dayShown !== dayShown) {
      this._userPickedTab = false;
      this.selectedTab = 'today';
    }
    this._dayShown = dayShown;

    // Show tomorrow automatically when today's outages are over (or there are none)
    // and tomorrow has a schedule. A shown accident or power that is still to return keeps today.
    // Once the user picked a tab manually, leave it alone.
    if (!this._userPickedTab && this.config.auto_tomorrow !== false && !loading) {
      const nowHours = now.getHours() + now.getMinutes() / 60;
      const hasFutureToday = todayPeriods.some((period) => {
        const end = Number(period.end) === 0 ? 24 : Number(period.end);
        return end > nowHours;
      });
      const stayToday = tomorrowPeriods.length === 0 || hasFutureToday || emergency || switchingUntil;
      this.selectedTab = stayToday ? 'today' : 'tomorrow';
    }

    const periods = this.selectedTab === 'today' ? todayPeriods : tomorrowPeriods;
    const displayDate = new Date(now);
    if (this.selectedTab === 'tomorrow') {
      displayDate.setDate(displayDate.getDate() + 1);
    }

    const pattern = this.buildPattern(periods);
    const currentIndex = this.selectedTab === 'today'
      ? (now.getHours() * 2 + (now.getMinutes() >= 30 ? 1 : 0))
      : -1;

    // Short title: on a narrow card it shares the row with the queue chip and day switcher
    const isTodayTab = this.selectedTab === 'today';
    const tomorrowEmpty = !loading && attrs.tomorrow_known === false;
    this.tomorrowButton.classList.toggle('empty', tomorrowEmpty);
    this.tomorrowButton.title = tomorrowEmpty ? 'Графіка на завтра ще немає' : 'Завтра';
    this.todayButton.classList.toggle('active', this.selectedTab === 'today');
    this.tomorrowButton.classList.toggle('active', this.selectedTab === 'tomorrow');

    // Queue chip and menu
    this.queueChip.hidden = !queueObj || noData;
    if (queueObj && !noData) {
      const isHome = shownQueue === this._homeQueue;
      this.queueChip.innerHTML = `${isHome ? '<ha-icon icon="mdi:home-outline"></ha-icon>' : ''}<span>${this.escape(shownQueue)}</span><ha-icon icon="mdi:chevron-down"></ha-icon>`;
      this.queueMenu.querySelectorAll('.queue-option').forEach((btn) => {
        const q = btn.dataset.queue;
        btn.classList.toggle('selected', q === shownQueue);
        btn.classList.toggle('home', q === this._homeQueue);
        btn.setAttribute('aria-pressed', String(q === shownQueue));
        btn.setAttribute('aria-label', `Черга ${q}${q === this._homeQueue ? ', ваша' : ''}`);
        btn.innerHTML = `${q === this._homeQueue ? '<ha-icon icon="mdi:home-outline"></ha-icon>' : ''}${q}`;
      });
    }

    const returnAt = emergency ? emergency.ret : switchingUntil;
    // Off against the schedule: nothing says when the power returns, unless an accident or the switching gives a time.
    const returnUnknown = emergency ? !returnAt : Boolean(grid && !grid.on && !grid.scheduledOff && !switchingUntil);
    const powerBackAt = returnAt ? returnAt.toISOString() : (sensor.attributes || {}).next_on;

    // The battery powers the home, so it is shown only for the home queue.
    const battery = !loading && shownQueue === this._homeQueue
      ? this.batteryForecast(now, returnUnknown ? null : powerBackAt)
      : null;
    if (battery) battery.returnUnknown = returnUnknown;
    // The "battery empty" mark goes on the tab of the day the battery runs out.
    const batteryMark = battery && battery.until.toDateString() === displayDate.toDateString() ? battery : null;
    // Charging: the blue mark goes on the tab of the day it finishes; the "light until" comparison needs the power on.
    // While an accident is shown the schedule saying "on" means nothing
    const powerOn = !emergency && (grid ? grid.on : /^(on|power on)$/i.test(String(sensor.state).trim()));
    const charge = !loading && this.config.charge_entity && shownQueue === this._homeQueue
      ? this.chargeForecast(now, (sensor.attributes || {}).next_off, powerOn)
      : null;
    const chargeMark = charge && charge.done.toDateString() === displayDate.toDateString() ? charge : null;

    const viewEntity = { ...entity, attributes: { ...attrs, queue: shownQueue } };
    const center = note && !starting ? { state: 'Немає', tone: 'none', sub: 'даних', totals: null } : loading ? null : this.centerState(this.selectedTab, attrs, pattern, nextOff, nextOn, grid, emergency);
    this.content.innerHTML = `
      <div class="spiral-wrapper">
        ${noData ? '' : this.renderViewBanner(queueObj, shownQueue)}
        ${loading ? '' : this.renderStaleBanner(entity)}
        ${this.renderSpiral(pattern, currentIndex, displayDate, viewEntity, this.selectedTab, loading, batteryMark, chargeMark, powerRuns, emergency, center)}
        ${loading ? '' : this.renderNoDataNote(entity)}
        ${this.renderIntervals(periods, this.selectedTab, now, loading)}
        ${battery || charge
          ? this.renderStatusChips(nextOff, nextOn, battery, charge, grid, emergency)
          : this.renderNextLine(nextOff, nextOn, loading, grid, emergency)}
        <div class="foot">
          ${loading ? this.renderLoadingLine(shownQueue, note) : this.renderUpdatedLine(entity)}
          ${this.renderKey()}
        </div>
      </div>
    `;
    this.updateTone();
    this.animateBatteryMark();
  }

  palette() {
    return PALETTES[this.config.palette] || PALETTES.default;
  }

  /** Hours as people write them here: "10", "6,5". */
  formatHours(hours) {
    return String(hours).replace('.', ',');
  }

  /**
   * What the centre of the ring says, as { state, tone, sub, totals }: the power now and how long it stays so
   * on the today tab, and the hours of the day without and with power on both tabs. `tone` is `on`, `off`
   * or `none`. A time that an interval under the ring or the line below already gives is not repeated:
   * `sub` then says how long is left.
   */
  centerState(tab, attrs, pattern, nextOff, nextOn, grid, emergency) {
    const off = (pattern.match(/0/g) || []).length / 2;
    const known = attrs[tab === 'today' ? 'today_known' : 'tomorrow_known'] !== false;
    const totals = off && (known || tab !== 'today')
      ? { off: this.formatHours(off), on: this.formatHours(24 - off) }
      : null;
    const plain = (state, tone = 'none', sub = '') => ({ state, tone, sub, totals: null });
    if (tab !== 'today') {
      if (totals) return { ...plain(''), totals };
      return attrs.tomorrow_known === false ? plain('Ще немає', 'none', 'графіка') : plain('Без відключень', 'on');
    }
    if (attrs.today_known === false && !grid && !emergency) return plain('Немає', 'none', 'графіка');
    const { kind } = this.nextEvent(nextOff, nextOn, grid, emergency);
    const date = (value) => {
      const d = value ? new Date(value) : null;
      return d && !Number.isNaN(d.getTime()) ? d : null;
    };
    const powered = kind === 'off' || kind === 'back';
    let until = null;
    if (kind === 'off') until = date(nextOff);
    if (kind === 'on') until = date(nextOn);
    if (kind === 'emergency') until = emergency.ret || null;
    if (kind === 'switching') until = grid.switchingUntil;
    // Today's time is the edge of the outlined interval; an accident and switching name theirs in the line below
    const shownBelow = until && (kind === 'emergency' || kind === 'switching' || !this.isTomorrow(until));
    let sub = '';
    if (until) sub = shownBelow && until > new Date() ? `ще ${this.formatSpan(until - new Date())}` : `до ${this.formatWhen(until)}`;
    else if (kind === 'off') sub = 'відключень немає';
    else if (!powered) sub = 'час невідомий';
    return { state: powered ? 'Світло є' : 'Світла немає', tone: powered ? 'on' : 'off', sub, totals };
  }

  /** The outages of the shown day as text: the exact times are hard to read from the ring. */
  renderIntervals(periods, tab, now, loading) {
    if (loading || !periods.length) return '';
    const nowHours = now.getHours() + now.getMinutes() / 60;
    const clock = (hours) => `${String(Math.floor(hours)).padStart(2, '0')}:${String(Math.round((hours % 1) * 60)).padStart(2, '0')}`;
    let nextFound = false;
    const items = periods
      .map((period) => {
        const end = Number(period.end);
        return { start: Number(period.start), end: end === 0 || end >= 24 ? 24 : end };
      })
      .sort((a, b) => a.start - b.start)
      .map(({ start, end }) => {
        const past = tab === 'today' && end <= nowHours;
        const next = tab === 'today' && !past && !nextFound;
        if (next) nextFound = true;
        const classes = ['interval', past && 'past', next && 'next', next && start <= nowHours && 'now'].filter(Boolean);
        return `<span class="${classes.join(' ')}">${clock(start)}–${clock(end)}</span>`;
      });
    return `<div class="intervals" style="--pot-off:${this.palette().off}">${items.join('')}</div>`;
  }

  buildPattern(periods) {
    const slots = Array(48).fill('1');
    periods.forEach((period) => {
      const startHour = Number(period.start);
      let endHour = Number(period.end);
      // end == 0 means the end of the day (24:00)
      if (endHour === 0 || endHour >= 24) {
        endHour = 24;
      }
      const start = Math.max(0, Math.min(48, Math.floor(startHour * 2)));
      const end = Math.max(start, Math.min(48, Math.ceil(endHour * 2)));
      for (let i = start; i < end; i += 1) {
        slots[i] = '0';
      }
    });
    return slots.join('');
  }

  /**
   * Battery runtime from `battery_entity`: hours by default, or converted from the
   * entity's unit (min, s, d); "H:MM[:SS]" strings are accepted too. null when unknown.
   */
  batteryHours() {
    const id = this.config.battery_entity;
    return parseDurationHours(id && this._hass.states[id]);
  }

  /** What `power_entity` reports: { on, since }, or null when not set, unavailable or unknown. */
  gridState() {
    const id = this.config.power_entity;
    const obj = id && this._hass.states[id];
    if (!obj || (obj.state !== 'on' && obj.state !== 'off')) return null;
    return { on: obj.state === 'on', since: obj.last_changed };
  }

  /**
   * Stretches of today with a known power state, [{ on, from, to }] in ms: the recorded ones,
   * then the current one. A short drop-out of the sensor does not break a stretch.
   */
  powerRuns(now) {
    const id = this.config.power_entity;
    const obj = id && this._hass.states[id];
    const changed = obj ? Date.parse(obj.last_changed) : NaN;
    if (Number.isNaN(changed)) return [];

    const rows = this._powerHistory && this._powerHistory.id === id ? this._powerHistory.rows : [];
    const points = rows.map((r) => ({ state: r.s, t: r.lu * 1000 })).filter((p) => p.t < changed);
    points.push({ state: obj.state, t: changed });

    const known = (p) => Boolean(p) && (p.state === 'on' || p.state === 'off');
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const runs = [];
    points.forEach((point, i) => {
      const next = points[i + 1];
      const from = Math.max(point.t, midnight);
      const to = Math.min(next ? next.t : now.getTime(), now.getTime());
      const last = runs[runs.length - 1];
      const adjacent = last && last.to >= from;
      if (known(point)) {
        const on = point.state === 'on';
        if (adjacent && last.on === on) last.to = to;
        else runs.push({ on, from, to });
      } else if (adjacent && known(next) && next.t - point.t < POWER_BLIP_MS) {
        last.to = to;
      }
    });
    return runs;
  }

  /** Whether a stretch of `runs` had the power on during an outage of `pattern` (today's half-hour slots). */
  keptOnDuringOutage(pattern, runs) {
    return runs.some((run) => {
      const from = minuteOfDay(run.from);
      const to = minuteOfDay(run.to);
      if (!run.on || to <= from) return false;
      for (let i = Math.floor(from / 30); i * 30 < to; i += 1) {
        if (pattern[i] === '0') return true;
      }
      return false;
    });
  }

  /**
   * The registered accident of the home queue (`emergency_*` attributes of the config sensor, never of the
   * view select), or null when there is none or `power_entity` says the power is on.
   * `since` is when the power went off; `from` is the same in ms for the spiral (midnight when it began earlier).
   * `ret` is the expected return, only while it is still ahead.
   */
  emergencyState(sensor, now, grid, powerRuns) {
    const attrs = sensor.attributes || {};
    const date = (iso) => {
      const d = iso ? new Date(iso) : null;
      return d && !Number.isNaN(d.getTime()) ? d : null;
    };
    const start = date(attrs.emergency_start);
    if (!start || (grid && grid.on)) return null;
    // The power sensor knows best when the power went off; the start POE registered is the fallback
    const since = (grid && date(grid.since)) || start;
    const run = grid ? powerRuns[powerRuns.length - 1] : null;
    const ret = date(attrs.emergency_return);
    return {
      since,
      from: run ? run.from : since.getTime(),
      end: date(attrs.emergency_end),
      ret: ret && ret > now ? ret : null,
      // POE registered an outage of the hourly schedule that runs longer, not a breakdown
      scheduled: attrs.emergency_scheduled === true,
      // Set when the record promises a later time than the schedule: POE may not have updated it
      scheduleEnd: date(attrs.emergency_schedule_end),
      message: attrs.emergency_message,
    };
  }

  /** Percent the battery is charged to: `charge_target` (number or entity), 100 when missing or invalid. */
  chargeTarget() {
    const cfg = this.config.charge_target;
    if (cfg === undefined || cfg === null || cfg === '') return 100;
    let value = Number(cfg);
    if (Number.isNaN(value) && typeof cfg === 'string') {
      const obj = this._hass.states[cfg];
      value = obj ? Number(String(obj.state).trim() || NaN) : NaN;
    }
    return Number.isFinite(value) && value > 0 && value <= 100 ? value : 100;
  }

  /**
   * When charging finishes, from `charge_entity` (time to full). A target below 100% scales it by
   * the remaining percent, which needs `charge_soc_entity`. null when there is nothing to show:
   * no/unavailable sensor, zero time, a "time to empty" label (discharging) or already at the target.
   * `until` is the next power-off, used only while the power is on; `ok` says whether charging ends before it.
   */
  chargeForecast(now, nextOffIso, powerOn) {
    const states = this._hass.states;
    const id = this.config.charge_entity;
    const obj = id && states[id];
    if (!obj || /empty/i.test(String((obj.attributes || {}).label ?? ''))) return null;
    const toFull = parseDurationHours(obj, now);
    if (toFull === null || toFull <= 0) return null;

    let target = this.chargeTarget();
    let hours = toFull;
    if (target < 100) {
      const socObj = this.config.charge_soc_entity && states[this.config.charge_soc_entity];
      const raw = socObj ? String(socObj.state).trim() : '';
      const soc = raw === '' ? NaN : Number(raw);
      if (Number.isFinite(soc)) {
        if (soc >= target) return null;
        hours = (toFull * (target - soc)) / (100 - soc);
      } else {
        target = 100; // no readable charge level: the sensor's own time (to 100%) is all we have
      }
    }

    const done = new Date(now.getTime() + hours * 3600000);
    const off = nextOffIso ? new Date(nextOffIso) : null;
    const until = powerOn && off && !Number.isNaN(off.getTime()) && off > now ? off : null;
    return { hours, done, target, until, ok: until ? done <= until : null };
  }

  /** Until when the battery lasts and whether that covers the next power-on (end of the next/current outage). */
  batteryForecast(now, nextOnIso) {
    const hours = this.batteryHours();
    if (hours === null) return null;
    const until = new Date(now.getTime() + hours * 3600000);
    const target = nextOnIso ? new Date(nextOnIso) : null;
    const validTarget = target && !Number.isNaN(target.getTime()) && target > now ? target : null;
    return { hours, now, until, target: validTarget, ok: !validTarget || until >= validTarget };
  }

  /** Coordinates of the battery mark at `hours` (0..24) on the spiral. */
  batteryMarkGeometry(hours) {
    const { ARC_WIDTH, INITIAL_RADIUS, RADIUS_STEP } = SPIRAL;
    // Same geometry as the segments: two 12-hour turns, the band's inner radius grows by RADIUS_STEP per half hour
    const angle = (hours * Math.PI * 2) / 12;
    const inner = INITIAL_RADIUS + hours * 2 * RADIUS_STEP + ARC_WIDTH - 4;
    const outer = inner + ARC_WIDTH + 8;
    const x = (r) => (r * Math.sin(angle)).toFixed(2);
    const y = (r) => (r * -Math.cos(angle)).toFixed(2);
    return { x1: x(inner), y1: y(inner), x2: x(outer), y2: y(outer) };
  }

  /** Red radial line across the spiral band at the moment the battery runs out. */
  renderBatteryMark(until) {
    const hours = until.getHours() + until.getMinutes() / 60;
    const g = this.batteryMarkGeometry(hours);
    const line = `x1="${g.x1}" y1="${g.y1}" x2="${g.x2}" y2="${g.y2}" stroke-linecap="round"`;
    return `
      <g class="battery-mark" data-hours="${hours.toFixed(4)}">
        <line ${line} stroke="rgba(0,0,0,0.55)" stroke-width="8"></line>
        <line ${line} stroke="${this.palette().battery}" stroke-width="4"></line>
        <circle cx="${g.x2}" cy="${g.y2}" r="5" fill="${this.palette().battery}" stroke="rgba(0,0,0,0.55)" stroke-width="2"></circle>
      </g>
    `;
  }

  /** Blue radial line across the spiral band at the moment the battery finishes charging. */
  renderChargeMark(done) {
    const g = this.batteryMarkGeometry(done.getHours() + done.getMinutes() / 60);
    const line = `x1="${g.x1}" y1="${g.y1}" x2="${g.x2}" y2="${g.y2}" stroke-linecap="round"`;
    return `
      <g class="charge-mark">
        <line ${line} stroke="rgba(0,0,0,0.55)" stroke-width="8"></line>
        <line ${line} stroke="${this.palette().charge}" stroke-width="4"></line>
        <circle cx="${g.x2}" cy="${g.y2}" r="5" fill="${this.palette().charge}" stroke="rgba(0,0,0,0.55)" stroke-width="2"></circle>
      </g>
    `;
  }

  /**
   * The card re-renders via innerHTML, so a CSS transition can't move the mark, and it
   * travels along a spiral anyway (not a circle). Instead: draw it at the previously shown
   * spot and glide the hour value to the new one, recomputing the geometry every frame.
   */
  animateBatteryMark() {
    if (this._markAnim) cancelAnimationFrame(this._markAnim);
    this._markAnim = null;
    const mark = this.content.querySelector('.battery-mark');
    if (!mark) {
      this._markHours = null;
      return;
    }
    const target = Number(mark.dataset.hours);
    const from = this._markHours;
    const canAnimate =
      typeof requestAnimationFrame === 'function' &&
      !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (from == null || !canAnimate || Math.abs(target - from) < 0.01) {
      this._markHours = target;
      return;
    }

    const lines = mark.querySelectorAll('line');
    const dot = mark.querySelector('circle');
    const place = (hours) => {
      const g = this.batteryMarkGeometry(hours);
      lines.forEach((l) => {
        l.setAttribute('x1', g.x1); l.setAttribute('y1', g.y1);
        l.setAttribute('x2', g.x2); l.setAttribute('y2', g.y2);
      });
      dot.setAttribute('cx', g.x2); dot.setAttribute('cy', g.y2);
      this._markHours = hours;
    };
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const start = performance.now();
    place(from);
    const step = (ts) => {
      const t = Math.min(1, (ts - start) / BATTERY_MARK_ANIM_MS);
      place(from + (target - from) * ease(t));
      this._markAnim = t < 1 ? requestAnimationFrame(step) : null;
    };
    this._markAnim = requestAnimationFrame(step);
  }

  /** "45 хв", "2 год", "1 год 30 хв": a span of time, rounded to minutes. */
  formatSpan(ms) {
    const total = Math.round(Math.abs(ms) / 60000);
    if (total < 60) return `${total} хв`;
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    return minutes ? `${hours} год ${minutes} хв` : `${hours} год`;
  }

  /**
   * Chips under the ring when a battery or charge sensor is set: when charging finishes and when the battery
   * runs out, and the next event when the centre and the intervals do not say it (an accident, switching).
   * The coloured bar of a chip is the key for its mark on the spiral.
   * The small line says whether it fits: green with a margin, red with how much is missing.
   */
  renderStatusChips(nextOff, nextOn, battery, charge, grid = null, emergency = null) {
    const next = this.nextEvent(nextOff, nextOn, grid, emergency);
    const poe = this.renderPoeTooltip(emergency);
    const chip = (kind, color, big, small, state = '') =>
      `<div class="chip chip-${kind}${state ? ` ${state}` : ''}"><i class="chip-bar" style="background:${color}"></i><div><b>${big}</b><small>${small}</small></div></div>`;
    const powerColor = next.kind === 'on' || next.kind === 'back' ? this.palette().on : this.palette().off;
    // A plain outage of the schedule is the outlined interval above
    const chips = next.kind === 'on' || next.kind === 'off' ? [] : [poe
      ? `<button ${this.poeButtonAttributes()} class="chip chip-next poe-more"><i class="chip-bar" style="background:${powerColor}"></i><div><b>${next.value}</b><small>${next.label} ${POE_ICON}</small></div></button>`
      : chip('next', powerColor, next.value, next.label)];
    if (charge) {
      const small = charge.ok === null
        ? 'зарядка'
        : charge.ok
          ? `запас ${this.formatSpan(charge.until - charge.done)}`
          : `не вистачає ${this.formatSpan(charge.done - charge.until)}`;
      const state = charge.ok === null ? '' : charge.ok ? 'ok' : 'short';
      chips.push(chip('charge', this.palette().charge, `${Math.round(charge.target)}% о ${this.formatWhen(charge.done)}`, small, state));
    }
    if (battery) {
      if (battery.hours >= 24 && battery.ok) {
        chips.push(chip('battery', this.palette().battery, 'понад добу', 'заряду вистачить', 'ok'));
      } else {
        const big = `сяде о ${this.formatWhen(battery.until)}`;
        if (battery.returnUnknown) {
          chips.push(chip('battery', this.palette().battery, big, 'коли увімкнуть, невідомо'));
        } else if (!battery.target) {
          chips.push(chip('battery', this.palette().battery, big, 'заряду вистачить', 'ok'));
        } else if (battery.ok) {
          chips.push(chip('battery', this.palette().battery, big, `запас ${this.formatSpan(battery.until - battery.target)}`, 'ok'));
        } else {
          chips.push(chip('battery', this.palette().battery, big, `не вистачає ${this.formatSpan(battery.target - battery.until)}`, 'short'));
        }
      }
    }
    return `<div class="status-chips${poe ? ` ${this.poeWrapClass()}` : ''}">${chips.join('')}${poe}</div>`;
  }

  /** "HH:MM", with "завтра" (tomorrow) in front when the moment is not today. */
  formatWhen(date) {
    return `${this.isTomorrow(date) ? 'завтра ' : ''}${this.formatTime(date.toISOString())}`;
  }

  renderSpiral(pattern, currentIndex, displayDate, entity, selectedTab, loading = false, battery = null, charge = null, powerRuns = [], emergency = null, center = null) {
    const palette = this.palette();
    const SEGMENT_COLORS = {
      0: palette.off, // pink: outage
      1: palette.on, // light green: power on
      2: '#ffee5f', // yellow: transitions
    };
    const { ARC_WIDTH, INITIAL_RADIUS, RADIUS_STEP } = SPIRAL;
    const ANGLE_STEP = (Math.PI * 2) / 24;
    const now = new Date();

    // The stretches of today the power sensor vouches for, in minutes from midnight: they are painted
    // as it really was, the rest is the schedule.
    const minutes = minuteOfDay;
    const live = selectedTab === 'today' && !loading
      ? powerRuns.map((run) => ({ from: minutes(run.from), to: minutes(run.to), slot: Number(run.on) }))
      : [];
    // A path over any stretch of the day; a half-hour slot is the usual one. `grow` widens the band.
    const arc = (fromMin, toMin, grow = 0) => {
      const radius = (min) => INITIAL_RADIUS + (min / 30) * RADIUS_STEP + ARC_WIDTH - grow;
      const angle = (min) => (min / 30) * ANGLE_STEP;
      return this.createSpiralPath(radius(fromMin), radius(toMin), ARC_WIDTH + grow * 2, angle(fromMin), angle(toMin));
    };

    // Past hours are dimmed only for today; for tomorrow everything is still ahead
    const dimmed = (i) => (selectedTab === 'today' && Math.floor(i / 2) < now.getHours() ? 0.65 : 1);

    const segments = Array.from({length: 48}, (_, i) => {
      const slot = parseInt(pattern[i], 10);
      const color = SEGMENT_COLORS[slot] || SEGMENT_COLORS[1];
      const isCurrent = selectedTab === 'today' && i === currentIndex && !loading;
      const opacity = loading ? 0.3 : dimmed(i);
      const path = (d, fill, extra = '') => `<path d="${d}" class="spiral-segment" style="fill:${fill};opacity:${opacity};" ${extra}></path>`;

      const start = i * 30;
      const end = start + 30;
      // Cut the slot where the sensor disagrees with the schedule: [from, to, colour, painted by the sensor]
      const parts = [];
      let cursor = start;
      live.forEach((run) => {
        const from = Math.max(cursor, run.from);
        const to = Math.min(end, run.to);
        if (to <= from || SEGMENT_COLORS[run.slot] === color) return;
        const fill = run.slot === 1 && slot === 0 ? palette.keptOn : SEGMENT_COLORS[run.slot];
        if (from > cursor) parts.push([cursor, from, color]);
        parts.push([from, to, fill, true]);
        cursor = to;
      });
      if (parts.length) {
        if (end > cursor) parts.push([cursor, end, color]);
        // A stroke would spill over the neighbouring minutes, so the current slot is widened instead
        const grow = isCurrent ? 2.5 : 0;
        return parts
          .map(([from, to, fill, isLive]) => path(arc(from, to, grow), fill, isLive ? `data-live="${to - from}"` : ''))
          .join('');
      }
      const stroke = isCurrent ? `stroke="${SEGMENT_COLORS[slot] || palette.on}" stroke-width="5"` : '';
      return path(arc(start, end), color, stroke);
    }).join('');

    // The accident on the shown day, to the expected end (to now when it is overdue or unknown),
    // cut into the same half-hour arcs as the segments under it
    let hatch = '';
    if (emergency) {
      const dayStart = new Date(displayDate).setHours(0, 0, 0, 0);
      const dayEnd = new Date(dayStart).setHours(24, 0, 0, 0);
      const onDay = (ms) => {
        if (ms <= dayStart) return 0;
        return ms >= dayEnd ? 1440 : minutes(ms);
      };
      const from = onDay(emergency.from);
      const to = onDay((emergency.end > now && !emergency.scheduleEnd ? emergency.end : now).getTime());
      const pieces = [];
      for (let i = Math.floor(from / 30); i * 30 < to; i += 1) {
        const start = Math.max(from, i * 30);
        const end = Math.min(to, i * 30 + 30);
        const grow = selectedTab === 'today' && i === currentIndex ? 2.5 : 0;
        if (end > start) {
          pieces.push(`<path d="${arc(start, end, grow)}" class="emergency-hatch" style="fill:url(#${this._hatchId});opacity:${dimmed(i)};" data-from="${start}" data-to="${end}"></path>`);
        }
      }
      if (pieces.length) hatch = this.renderHatchPattern() + pieces.join('');
    }

    const hourLabels = Array.from({length: 24}, (_, hour) => {
      const index = hour * 2;
      const angle = ANGLE_STEP * index;
      const radius = INITIAL_RADIUS + index * RADIUS_STEP + ARC_WIDTH * 1.2 + 10;
      const x = radius * Math.sin(angle);
      const y = radius * -Math.cos(angle);
      return `<text class="spiral-hour-label" x="${x}" y="${y}">${hour}</text>`;
    }).join('');

    const centerCircle = '<circle r="120" fill="rgba(22,22,22,0.8)"></circle>';
    // Without the queue chip in the header nothing else names the queue
    const shown = entity.attributes.queue || entity.attributes.group || (loading ? '' : '1.1');
    const queue = shown && this.queueChip && this.queueChip.hidden ? ` · черга ${shown}` : '';
    const dateStr = displayDate.toLocaleDateString('uk', {weekday: 'short', day: '2-digit', month: '2-digit'}) + queue;

    // The hole of the ring is narrow: a longer state is set smaller
    const size = (text) => (text.length <= 8 ? 34 : 23);
    const tone = center && center.tone !== 'none' ? ` style="fill:${palette[center.tone]}"` : '';
    const text = (name, y, value, attrs = '') => (
      value ? `<text class="spiral-center-text center-${name}" x="0" y="${y}"${attrs}>${this.escape(value)}</text>` : ''
    );
    // Hours of the day without and with power, in the colours of the ring: they name the colours too
    const totals = (y, fontSize) => (center && center.totals
      ? `<text class="spiral-center-text center-totals" x="0" y="${y}" font-size="${fontSize}">`
        + `<tspan class="off" style="fill:${palette.off}">−${center.totals.off}</tspan>`
        + `<tspan class="on" dx="10" style="fill:${palette.on}">+${center.totals.on}</tspan>`
        + '<tspan class="center-unit" dx="6">год</tspan></text>'
      : '');
    let state = '<text class="spiral-center-text center-loading" x="0" y="10">оновлюю…</text>';
    let dateY = -34;
    if (center && !center.state) {
      state = totals(8, 22);
    } else if (center) {
      // With the totals there are four lines: the block moves up to stay in the middle
      const up = center.totals ? 12 : 0;
      dateY -= up;
      state = `${text(`state ${center.tone}`, -up, center.state, ` font-size="${size(center.state)}"${tone}`)}
          ${text('sub', 28 - up, center.sub)}
          ${totals(62 - up, 17)}`;
    }

    return `
      <svg class="spiral-chart" viewBox="0 0 470 470" preserveAspectRatio="xMidYMid meet">
        <g transform="translate(235,235)">
          ${centerCircle}
          ${segments}
          ${hatch}
          ${hourLabels}
          ${battery ? this.renderBatteryMark(battery.until) : ''}
          ${charge ? this.renderChargeMark(charge.done) : ''}
          ${selectedTab === 'today' && !loading ? this.renderNowMark(now) : ''}
          <text class="spiral-center-text center-date" x="0" y="${dateY}">${this.escape(dateStr)}</text>
          ${state}
        </g>
      </svg>
    `;
  }

  /** A white hand across the band at the current time. */
  renderNowMark(now) {
    const { ARC_WIDTH, INITIAL_RADIUS, RADIUS_STEP } = SPIRAL;
    const slots = (now.getHours() * 60 + now.getMinutes()) / 30;
    const angle = slots * ((Math.PI * 2) / 24);
    const inner = INITIAL_RADIUS + slots * RADIUS_STEP + ARC_WIDTH - 5;
    const outer = inner + ARC_WIDTH + 10;
    const at = (radius) => [radius * Math.sin(angle), radius * -Math.cos(angle)];
    const [x1, y1] = at(inner);
    const [x2, y2] = at(outer);
    const line = `x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke-linecap="round"`;
    return `
      <g class="now-mark">
        <line ${line} stroke="rgba(0,0,0,0.7)" stroke-width="7"></line>
        <line ${line} stroke="#fff" stroke-width="3.5"></line>
        <circle cx="${x2}" cy="${y2}" r="5.5" fill="#fff" stroke="rgba(0,0,0,0.7)" stroke-width="2"></circle>
      </g>`;
  }

  renderHatchPattern() {
    const { WIDTH, PERIOD } = HATCH;
    const { off: BASE, stripe: STRIPE } = this.palette();
    return `<defs><pattern id="${this._hatchId}" patternUnits="userSpaceOnUse" width="${PERIOD}" height="${PERIOD}" patternTransform="rotate(45)">`
      + `<rect width="${PERIOD}" height="${PERIOD}" fill="${BASE}"></rect>`
      + `<rect width="${WIDTH}" height="${PERIOD}" fill="${STRIPE}"></rect></pattern></defs>`;
  }

  /**
   * The "Позначки" button and its popup: what the colours and the marks of the ring mean. It is not on the
   * card itself, where it would be read once and then stay in the way. A colour or a mark that needs an
   * option is listed only when the option is set.
   */
  renderKey() {
    const palette = this.palette();
    const { WIDTH, PERIOD } = HATCH;
    const stripes = `repeating-linear-gradient(45deg, ${palette.stripe} 0 ${WIDTH}px, ${palette.off} ${WIDTH}px ${PERIOD}px)`;
    const row = (kind, name, background, text) => (
      `<div class="key-row key-${name}"><i class="key-${kind}" style="background:${background}"></i><span>${text}</span></div>`
    );
    const { power_entity: power, battery_entity: battery, charge_entity: charge } = this.config;
    const rows = [
      row('colour', 'off', palette.off, 'Відключення за графіком'),
      row('colour', 'on', palette.on, 'Світло є'),
      power ? row('colour', 'kept-on', palette.keptOn, 'Не вимкнули, хоч за графіком мали') : '',
      row('colour', 'emergency', stripes, 'Аварія або довше за графік'),
      '<div class="tooltip-sep"></div>',
      row('mark', 'now', '#fff', 'Зараз'),
      battery ? row('mark', 'battery', palette.battery, 'Батарея сяде') : '',
      charge ? row('mark', 'charge', palette.charge, 'Зарядка закінчиться') : '',
    ];
    return `
      <div class="key-wrap${this._showKey ? ' open' : ''}">
        <button type="button" class="key-button" data-action="toggle-key" aria-label="Позначки" aria-describedby="pot-key-tooltip" aria-expanded="${this._showKey}">
          <span class="updated-main"><ha-icon icon="mdi:information-outline"></ha-icon><span class="key-label">Позначки</span></span>
        </button>
        <div class="key-tooltip" id="pot-key-tooltip" role="tooltip">${rows.join('')}</div>
      </div>`;
  }

  /** What the hatch is called: a breakdown, or an outage of the schedule that runs longer. */
  emergencyName(emergency) {
    return emergency.scheduled ? 'Довше за графік' : 'Аварія';
  }

  /** What poe.pl.ua says about the address, word for word, and a remark when its time may be outdated. */
  renderPoeTooltip(emergency) {
    if (!emergency || !emergency.message) return '';
    const { scheduleEnd, ret } = emergency;
    const remark = scheduleEnd && ret
      ? `<div>За графіком відключення було до ${this.formatPast(scheduleEnd)}. Обленерго часто оновлює цей запис із запізненням, тож час може бути неточним.</div>`
      : '';
    return `<div class="poe-tooltip" id="pot-poe-tooltip" role="tooltip"><div>Полтаваобленерго: ${this.escape(emergency.message)}</div> ${remark}</div>`;
  }

  poeWrapClass() {
    return `poe-wrap${this._showPoe ? ' open' : ''}`;
  }

  poeButtonAttributes() {
    return `type="button" data-action="toggle-poe" aria-describedby="pot-poe-tooltip" aria-expanded="${this._showPoe}"`;
  }

  createSpiralPath(startRadius, endRadius, width, startAngle, endAngle) {
    const x1 = startRadius * Math.sin(startAngle);
    const y1 = startRadius * -Math.cos(startAngle);
    const x2 = (startRadius + width) * Math.sin(startAngle);
    const y2 = (startRadius + width) * -Math.cos(startAngle);
    const x3 = endRadius * Math.sin(endAngle);
    const y3 = endRadius * -Math.cos(endAngle);
    const x4 = (endRadius + width) * Math.sin(endAngle);
    const y4 = (endRadius + width) * -Math.cos(endAngle);

    return `
      M ${x1},${y1}
      L ${x2},${y2}
      A ${startRadius},${startRadius} 1 0 1 ${x4},${y4}
      L ${x3},${y3}
      A ${startRadius},${startRadius} 0 0 0 ${x1},${y1}
    `;
  }

  /**
   * One line instead of two:
   *   "Наступне відключення: 09:00 – 11:00" (next outage) while power is on;
   *   "Світло з'явиться о 11:00" (power returns at) while it is off;
   *   "завтра" (tomorrow) before the time when the event is not today.
   * With `grid` (the real power sensor) a disagreement with the schedule is said instead,
   * and with `emergency` (a registered accident) what it promises.
   */
  renderNextLine(nextOff, nextOn, loading, grid = null, emergency = null) {
    if (loading) {
      return '';
    }
    const { line, kind } = this.nextEvent(nextOff, nextOn, grid, emergency);
    // The centre of the ring already says the plain cases; the line is for what does not fit there
    if (kind === 'on' || kind === 'off') return '';
    const poe = this.renderPoeTooltip(emergency);
    return poe
      ? `<div class="next-line ${this.poeWrapClass()}"><button ${this.poeButtonAttributes()} class="poe-more">${line} ${POE_ICON}</button>${poe}</div>`
      : `<div class="next-line">${line}</div>`;
  }

  /** The next event as { kind, label, value, line }: `line` is the sentence, `label` and `value` feed a chip. */
  nextEvent(nextOff, nextOn, grid = null, emergency = null) {
    const off = nextOff ? new Date(nextOff) : null;
    let on = nextOn ? new Date(nextOn) : null;
    const valid = (d) => d && !Number.isNaN(d.getTime());
    const when = (d) => this.formatWhen(d);
    // `line` is `value` and `label` in one sentence
    const actual = (kind, value, label) => (
      { kind, label, value, line: `<b>${value}</b> · ${label.charAt(0).toLowerCase()}${label.slice(1)}` }
    );
    if (emergency) {
      const { since, end, ret, scheduled, scheduleEnd } = emergency;
      const off = `Світла немає з ${this.formatPast(since)}`;
      const name = this.emergencyName(emergency);
      if (ret && scheduleEnd) return actual('emergency', `Увімкнуть до ${when(ret)}`, `${name}, можуть і раніше`);
      if (ret) {
        const scheduleFollows = end && end.getTime() !== ret.getTime();
        const until = scheduled ? 'Продовжили до' : 'Аварія до';
        const label = scheduleFollows ? `${until} ${this.formatPast(end)}, далі графік` : `${name}, ${off.toLowerCase()}`;
        return actual('emergency', `Увімкнуть о ${when(ret)}`, label);
      }
      const label = end ? `${name}, обіцяли о ${this.formatPast(end)}` : `${name}, час увімкнення невідомий`;
      return actual('emergency', off, label);
    }
    if (grid) {
      const now = new Date();
      const ahead = valid(on) && on > now ? on : null;
      if (!grid.on && !(grid.scheduledOff && ahead)) {
        const since = new Date(grid.since);
        const from = valid(since) && since.toDateString() === now.toDateString() ? ` з ${this.formatTime(grid.since)}` : '';
        if (grid.switchingUntil) {
          return actual('switching', `Увімкнуть до ${when(grid.switchingUntil)}`, `Йде перемикання, світла немає${from}`);
        }
        let label = grid.scheduledOff ? 'Час увімкнення невідомий' : 'За графіком світло є';
        if (!grid.scheduleKnown) label = 'Графіка на сьогодні немає';
        return actual('unplanned', `Світла немає${from}`, label);
      }
      if (grid.on && grid.scheduledOff) {
        const label = ahead ? `За графіком відключення до ${when(ahead)}` : 'За графіком зараз відключення';
        return actual('back', 'Світло є', label);
      }
      // Power is on as scheduled: a return time left over from the last poll means nothing
      if (grid.on) on = ahead;
    }
    if (valid(on) && (!valid(off) || on < off)) {
      return { kind: 'on', label: 'Світло з\'явиться', value: when(on), line: `Світло з'явиться о <b>${when(on)}</b>` };
    }
    if (valid(off) && valid(on)) {
      const sameDay = off.toDateString() === on.toDateString();
      const value = `${when(off)} – ${sameDay ? this.formatTime(on.toISOString()) : when(on)}`;
      return { kind: 'off', label: 'Наступне відключення', value, line: `Наступне відключення: <b>${value}</b>` };
    }
    if (valid(off)) {
      return { kind: 'off', label: 'Наступне відключення', value: when(off), line: `Наступне відключення: <b>${when(off)}</b>` };
    }
    return { kind: 'off', label: 'Найближчі відключення', value: 'немає', line: 'Найближчих відключень немає' };
  }

  /** Like formatWhen, for a moment that may be behind: "вчора" (yesterday) or the date in front then. */
  formatPast(date) {
    const today = new Date().setHours(0, 0, 0, 0);
    if (date.getTime() >= today) return this.formatWhen(date);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const day = date >= yesterday ? 'вчора' : date.toLocaleDateString('uk', {day: '2-digit', month: '2-digit'});
    return `${day} ${this.formatTime(date.toISOString())}`;
  }

  isTomorrow(date) {
    const t = new Date();
    t.setDate(t.getDate() + 1);
    return date.toDateString() === t.toDateString();
  }

  renderViewBanner(queueObj, shownQueue) {
    if (!queueObj || !this._homeQueue || shownQueue === this._homeQueue) {
      return '';
    }
    return `
      <div class="info-banner">
        <span>Перегляд черги ${this.escape(shownQueue)} · ваша — ${this.escape(this._homeQueue)}</span>
        <button type="button" data-action="go-home">Повернутись</button>
      </div>`;
  }

  renderStaleBanner(entity) {
    const attrs = entity.attributes || {};
    if (!attrs.data_stale) {
      return '';
    }
    const checked = this.formatTime(attrs.last_attempt_at);
    const ok = this.formatDateTime(attrs.last_success_at);
    return `
      <div class="stale-banner" title="${this.escape(attrs.last_error || '')}">
        <ha-icon icon="mdi:cloud-off-outline"></ha-icon>
        <div>Сайт графіків зараз недоступний — показано збережений графік.
          Остання вдала перевірка ${ok}, спроба о ${checked}.</div>
      </div>`;
  }

  renderNoDataNote(entity) {
    const attrs = entity.attributes || {};
    const key = this.selectedTab === 'today' ? 'today_known' : 'tomorrow_known';
    if (attrs[key] !== false) {
      return '';
    }
    const text = this.selectedTab === 'today'
      ? 'Графіка на сьогодні немає на сайті'
      : 'Графік на завтра ще не опубліковано';
    return `<div class="no-data-note">${text}</div>`;
  }

  renderLoadingLine(queue, note = '') {
    return `
      <div class="updated-line">
        <span class="updated-main"><ha-icon icon="mdi:sync"></ha-icon><span>${note || `Завантажую графік черги ${this.escape(queue)}…`}</span></span>
      </div>`;
  }

  /**
   * "Графік оновлено …" (schedule updated): when the schedule last CHANGED.
   * The tooltip (hover / focus / tap) shows what that change was, the last successful site check,
   * the last attempt and the error.
   */
  renderUpdatedLine(entity) {
    const attrs = entity.attributes || {};
    const changed = attrs.schedule_changed_at;
    if (!changed) {
      return '';
    }
    const rows = [
      `<div class="tooltip-row ok"><ha-icon icon="mdi:cloud-check-outline"></ha-icon><span>Дані з сайту отримано: ${this.formatDateTime(attrs.last_success_at)}</span></div>`,
    ];
    if (attrs.last_attempt_at && attrs.last_attempt_at !== attrs.last_success_at) {
      rows.push(`<div class="tooltip-row"><ha-icon icon="mdi:history"></ha-icon><span>Остання спроба: ${this.formatDateTime(attrs.last_attempt_at)}</span></div>`);
    }
    if (attrs.last_error) {
      rows.push(`<div class="tooltip-row error"><ha-icon icon="mdi:alert-circle-outline"></ha-icon><span>${this.escape(attrs.last_error)}</span></div>`);
    }
    const diff = this.renderScheduleDiff(attrs.schedule_last_change);
    if (diff) {
      rows.unshift(`${diff}<div class="tooltip-sep"></div>`);
    }
    return `
      <div class="updated-wrap${this._showDetails ? ' open' : ''}">
        <button type="button" class="updated-line" data-action="toggle-details" aria-describedby="pot-updated-tooltip" aria-expanded="${this._showDetails}">
          <span class="updated-main"><ha-icon icon="mdi:calendar-sync"></ha-icon><span>Графік оновлено ${this.formatDateTime(changed)}</span></span>
        </button>
        <div class="updated-tooltip" id="pot-updated-tooltip" role="tooltip">${rows.join('')}</div>
      </div>`;
  }

  /**
   * The last schedule change (attribute schedule_last_change), day by day. A published day lists its
   * outages; a changed day shows only the outages that moved, were cancelled or added.
   */
  renderScheduleDiff(changes) {
    if (!Array.isArray(changes)) {
      return '';
    }
    // Whole minutes: hours come as h + m/60 floats, and float noise must not read as a change
    const minutes = (list) =>
      (Array.isArray(list) ? list : [])
        .map((p) => [Number(p?.start), Number(p?.end) === 0 ? 24 : Number(p?.end)])
        .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end))
        .map(([start, end]) => [Math.round(start * 60), Math.round(end * 60)]);
    return changes
      .map((change) => {
        const label = this.diffDayLabel(change?.date);
        if (!label) {
          return '';
        }
        const after = minutes(change.after);
        if (change.type === 'published') {
          const rows = after.length
            ? after.map((p) => this.diffRow(this.formatRange(p))).join('')
            : '<div class="diff-note">без відключень</div>';
          return `<div class="diff-day"><div class="diff-title">${label}: графік опубліковано</div>${rows}</div>`;
        }
        const rows = this.diffSegments(minutes(change.before), after).map((seg) => this.renderDiffSegment(seg)).join('');
        return rows ? `<div class="diff-day"><div class="diff-title">${label}</div>${rows}</div>` : '';
      })
      .join('');
  }

  /**
   * Outages that differ between two lists of [start, end] minutes, grouped by overlap:
   * shift (one became one), added, removed, regroup (split / merge). Identical outages are dropped.
   */
  diffSegments(before, after) {
    const same = (a, b) => a[0] === b[0] && a[1] === b[1];
    const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1];
    const old = before.filter((a) => !after.some((b) => same(a, b)));
    const neu = after.filter((b) => !before.some((a) => same(a, b)));
    const usedOld = new Set();
    const usedNew = new Set();
    const groups = [];
    const collect = (group, side, index) => {
      if (side === 'old') {
        group.before.push(old[index]);
        neu.forEach((n, j) => {
          if (!usedNew.has(j) && overlaps(old[index], n)) {
            usedNew.add(j);
            collect(group, 'new', j);
          }
        });
      } else {
        group.after.push(neu[index]);
        old.forEach((o, k) => {
          if (!usedOld.has(k) && overlaps(o, neu[index])) {
            usedOld.add(k);
            collect(group, 'old', k);
          }
        });
      }
    };
    old.forEach((_, i) => {
      if (!usedOld.has(i)) {
        usedOld.add(i);
        const group = { before: [], after: [] };
        collect(group, 'old', i);
        groups.push(group);
      }
    });
    neu.forEach((n, j) => {
      if (!usedNew.has(j)) {
        groups.push({ before: [], after: [n] });
      }
    });
    const byStart = (a, b) => a[0] - b[0];
    return groups
      .map(({ before: b, after: a }) => {
        b.sort(byStart);
        a.sort(byStart);
        let kind = 'regroup';
        if (!b.length) kind = 'added';
        else if (!a.length) kind = 'removed';
        else if (b.length === 1 && a.length === 1) kind = 'shift';
        return { kind, before: b, after: a };
      })
      .sort((x, y) => Math.min(...[...x.before, ...x.after].map((p) => p[0])) - Math.min(...[...y.before, ...y.after].map((p) => p[0])));
  }

  renderDiffSegment({ kind, before, after }) {
    const length = (list) => list.reduce((sum, [start, end]) => sum + (end - start), 0);
    const delta = length(after) - length(before); // minutes without light added (+) or given back (-)
    const tone = delta > 0 ? 'bad' : delta < 0 ? 'good' : '';
    const span = (min) => this.formatSpan(Math.abs(min) * 60000);
    const note = (text, cls) => `<div class="diff-note${cls ? ` ${cls}` : ''}">${text}</div>`;
    const mark = (text, cls) => `<mark${cls ? ` class="${cls}"` : ''}>${text}</mark>`;
    const range = (list) => list.map((p) => this.formatRange(p)).join(', ');
    if (kind === 'added') {
      return this.diffRow(mark(range(after), 'bad')) + note('нове відключення', 'bad');
    }
    if (kind === 'removed') {
      return this.diffRow(`<s>${range(before)}</s>`, true) + note('скасовано', 'good');
    }
    if (kind === 'shift') {
      const [[s0, e0]] = before;
      const [[s1, e1]] = after;
      const hm = (min) => this.formatMinutes(min);
      let text = `<s>${range(before)}</s> → ${mark(range(after), tone)}`;
      if (e0 === e1) text = `<s>${hm(s0)}</s> → ${mark(hm(s1), tone)}–${hm(e1)}`;
      else if (s0 === s1) text = `${hm(s0)}–<s>${hm(e0)}</s> → ${mark(hm(e1), tone)}`;
      const parts = [];
      if (s0 !== s1) parts.push(`почнеться на ${span(s1 - s0)} ${s1 > s0 ? 'пізніше' : 'раніше'}`);
      if (e0 !== e1) parts.push(`закінчиться на ${span(e1 - e0)} ${e1 > e0 ? 'пізніше' : 'раніше'}`);
      return this.diffRow(text) + note(parts.join(', '), tone);
    }
    const summary = delta ? `без світла на ${span(delta)} ${delta > 0 ? 'більше' : 'менше'}` : 'змінено';
    return this.diffRow(`<s>${range(before)}</s> → ${mark(range(after), tone)}`) + note(summary, tone);
  }

  diffRow(html, faded = false) {
    return `<div class="diff-row"><i class="diff-bar${faded ? ' faded' : ''}"></i><span>${html}</span></div>`;
  }

  /** "Сьогодні, 14.12" / "Завтра, 15.12" / "Вчора, 13.12" / "16.12" for a YYYY-MM-DD date, relative to now. */
  diffDayLabel(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ''));
    if (!match) {
      return '';
    }
    const [, y, m, d] = match;
    const day = new Date(Number(y), Number(m) - 1, Number(d));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const offset = Math.round((day - today) / 86400000); // round: DST days are 23 or 25 hours
    const name = { '-1': 'Вчора', 0: 'Сьогодні', 1: 'Завтра' }[offset];
    return name ? `${name}, ${d}.${m}` : `${d}.${m}`;
  }

  /** Minutes since midnight as HH:MM; the end of the day stays "24:00". */
  formatMinutes(total) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
  }

  formatRange([start, end]) {
    return `${this.formatMinutes(start)}–${this.formatMinutes(end)}`;
  }

  /**
   * Pastel green/red text is unreadable on a light background: darker shades when the tooltip is light.
   * Judged by the tooltip's real colour, because HA reports darkMode=false for a dark theme without modes.
   */
  updateTone() {
    const tooltip = this.content?.querySelector('.updated-tooltip');
    const background = tooltip ? window.getComputedStyle(tooltip).backgroundColor : '';
    this.classList.toggle('pot-light', this.isLightColor(background));
  }

  /** True for an opaque rgb()/rgba() colour lighter than the middle grey (relative luminance > 0.18). */
  isLightColor(css) {
    const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?/.exec(String(css || ''));
    if (!match) {
      return false;
    }
    if (match[4] !== undefined && parseFloat(match[4]) === 0) {
      return false; // transparent: the colour says nothing
    }
    const linear = (c) => {
      const v = Number(c) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    const [r, g, b] = match.slice(1, 4).map(linear);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18;
  }

  formatDateTime(value) {
    if (!value) {
      return '—';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return '—';
    }
    const time = this.formatTime(value);
    const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);
    if (days === 0) return `сьогодні о ${time}`;
    if (days === 1) return `вчора о ${time}`;
    const dm = date.toLocaleDateString('uk', {day: '2-digit', month: '2-digit'});
    return `${dm} о ${time}`;
  }

  escape(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  }

  formatTime(value) {
    if (!value) {
      return '—';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return '—';
    }
    return date.toLocaleTimeString('uk', {hour: '2-digit', minute: '2-digit'});
  }

  getCardSize() {
    return 3;
  }
}

if (!customElements.get('poweroff-timeline-card')) {
  customElements.define('poweroff-timeline-card', PowerOffTimelineCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: 'poweroff-timeline-card',
    name: 'Power Off Timeline Card',
    description: 'Відображає графік відключень електроенергії',
    preview: true,
    documentationURL: 'https://github.com/OLDIN/ha-poltava-poweroff',
  });
  console.info(
    `%c POWEROFF-TIMELINE-CARD %c Version ${CARD_VERSION} `,
    'color: white; background: #3a3a38; font-weight: 700;',
    'color: #3a3a38; background: white; font-weight: 700;'
  );
}
