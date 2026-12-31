import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const componentPath = resolve(__dirname, '../../custom_components/poltava_poweroff/www/poweroff-timeline-card.js');
const componentCode = readFileSync(componentPath, 'utf-8');

// The card font is embedded into the test page (data: URL), the same font the card loads in HA,
// so the snapshots are identical on macOS, Linux and CI.
const fontsDir = resolve(__dirname, '../../custom_components/poltava_poweroff/www/fonts');
const fontFace = (file) => `@font-face {
  font-family: "PoweroffInter";
  font-weight: 100 900;
  src: url(data:font/woff2;base64,${readFileSync(resolve(fontsDir, file)).toString('base64')}) format('woff2');
}`;
const CARD_FONT_CSS = [fontFace('inter-latin-wght-normal.woff2'), fontFace('inter-cyrillic-wght-normal.woff2')].join('\n');

// Helper function to normalize SVG for snapshot testing
function normalizeSvgForSnapshot(svgHtml) {
  let normalized = svgHtml;

  // Remove dynamic dates (replace with placeholder)
  normalized = normalized.replace(/\d{2}\.\d{2}/g, 'DD.MM');

  // Remove dynamic times (replace with placeholder)
  normalized = normalized.replace(/\d{2}:\d{2}/g, 'HH:MM');

  // Normalize opacity values (round to 2 decimals)
  normalized = normalized.replace(/opacity:([\d.]+)/g, (match, value) => {
    const num = parseFloat(value);
    return `opacity:${num.toFixed(2)}`;
  });

  // Remove any dynamic IDs or timestamps
  normalized = normalized.replace(/id="[^"]*"/g, 'id="normalized"');

  // Normalize path data (keep structure but normalize precision)
  normalized = normalized.replace(/d="([^"]*)"/g, (match, pathData) => {
    // Round numbers in path data to 2 decimal places
    const normalizedPath = pathData.replace(/(\d+\.\d{3,})/g, (m) => {
      return parseFloat(m).toFixed(2);
    });
    return `d="${normalizedPath}"`;
  });

  return normalized;
}

class HtmlToPngRenderer {
  constructor() {
    this.browser = undefined;
    this.page = undefined;
  }

  async init() {
    this.browser = await puppeteer.launch({
      ...(process.env.CI ? { args: ['--no-sandbox'] } : {}),
      headless: true,
      defaultViewport: {
        width: 800,
        height: 1000,
        deviceScaleFactor: 2, // Higher resolution for better quality
      },
    });
    this.page = await this.browser.newPage();
  }

  async screenshot(htmlContent) {
    if (!this.page) {
      throw new Error('renderer is not initialized');
    }

    // A page without external resources: 'load' is enough (networkidle0 hung on repeated setContent)
    await this.page.setContent(htmlContent, { waitUntil: 'load' });
    await this.page.evaluate(() => document.fonts && document.fonts.ready);

    return this.page.screenshot({
      type: 'png',
      fullPage: true
    });
  }

  async deinit() {
    await this.browser?.close();
  }
}

const render = new HtmlToPngRenderer();

describe('PowerOffTimelineCard', () => {
  let dom;
  let card;
  let mockHass;
  const VIEW_KEY = 'poltava_poweroff.view_queue.sensor.power_state';
  /** This device views another queue: its choice is saved and the integration's answer is already here. */
  const viewOther = (queue, attrs = {}) => {
    dom.window.localStorage.setItem(VIEW_KEY, queue);
    card._remote = {
      queue,
      attrs: { poweroff_periods_today: [], poweroff_periods_tomorrow: [], queue, ...attrs },
      at: Date.now(),
      haDay: null, // the mock states have no last_updated
      pending: false,
    };
  };

  beforeEach(() => {
    dom.window.localStorage.clear(); // the choice of a queue lives in the browser: tests must not share it
  });

  beforeAll(async () => {
    // Create DOM once for all tests
    dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      url: 'http://localhost',
      pretendToBeVisual: true,
      runScripts: 'dangerously',
    });

    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.customElements = dom.window.customElements;
    global.Element = dom.window.Element;
    global.Node = dom.window.Node;

    // Mock Home Assistant elements
    class MockHaCard extends dom.window.HTMLElement {}
    class MockHaIcon extends dom.window.HTMLElement {}

    if (!dom.window.customElements.get('ha-card')) {
      dom.window.customElements.define('ha-card', MockHaCard);
    }
    if (!dom.window.customElements.get('ha-icon')) {
      dom.window.customElements.define('ha-icon', MockHaIcon);
    }

    // Execute component code
    const script = dom.window.document.createElement('script');
    script.textContent = componentCode;
    dom.window.document.body.appendChild(script);
  });

  afterAll(async () => {
    await render.deinit();
  });

  beforeEach(async () => {
    // Wait for component to be defined if not already
    if (!dom.window.customElements.get('poweroff-timeline-card')) {
      await new Promise((resolve) => {
        dom.window.customElements.whenDefined('poweroff-timeline-card').then(resolve);
      });
    }

    // Create fresh card instance for each test
    card = dom.window.document.createElement('poweroff-timeline-card');
    dom.window.document.body.appendChild(card);

    // Mock Home Assistant state
    mockHass = {
      states: {
        'sensor.power_state': {
          entity_id: 'sensor.power_state',
          state: 'on',
          attributes: {
            poweroff_periods_today: [
              { start: 6.5, end: 9.0, today: true },
              { start: 12.5, end: 15.0, today: true },
              { start: 18.5, end: 20.0, today: true },
            ],
            poweroff_periods_tomorrow: [
              { start: 0.0, end: 2.0, today: false },
              { start: 5.5, end: 10.0, today: false },
            ],
            next_off: new Date(Date.now() + 3600000).toISOString(),
            next_on: new Date(Date.now() + 7200000).toISOString(),
            queue: '1.1',
            group: '1.1',
          },
        },
      },
    };
  });

  describe('Component Initialization', () => {
    it('should throw error if entity is not defined', () => {
      expect(() => {
        card.setConfig({});
      }).toThrow('Please define an entity');
    });

    it('should accept valid config with entity', () => {
      expect(() => {
        card.setConfig({ entity: 'sensor.power_state' });
      }).not.toThrow();
      expect(card.config.entity).toBe('sensor.power_state');
      expect(card.selectedTab).toBe('today');
    });
  });

  describe('UI Rendering', () => {
    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = mockHass;
    });

    it('should render card structure', () => {
      expect(card.card).toBeDefined();
      expect(card.headerContainer).toBeDefined();
      expect(card.content).toBeDefined();
    });

    it('names the shown day on the day switch', () => {
      // After today's last outage the card switches to tomorrow by itself; pin today here
      card._userPickedTab = true;
      card.selectedTab = 'today';
      card.updateTimeline();
      expect(card.headerContainer.querySelector('.day-switcher-button.active').textContent).toBe('Сьогодні');
    });

    it('should render day switcher buttons', () => {
      expect(card.todayButton).toBeDefined();
      expect(card.tomorrowButton).toBeDefined();
      expect(card.todayButton.getAttribute('data-tab')).toBe('today');
      expect(card.tomorrowButton.getAttribute('data-tab')).toBe('tomorrow');
    });

    it('should render spiral chart SVG', () => {
      const svg = card.content.querySelector('svg.spiral-chart');
      expect(svg).toBeDefined();
      expect(svg.getAttribute('viewBox')).toBe('0 0 470 470');
    });

    it('should render no legend for the two colours the centre names', () => {
      expect(card.content.querySelector('.legend')).toBeNull();
    });

    it('says in the centre until when the power is on', () => {
      // next_off = +1 h, next_on = +2 h
      expect(card.content.querySelector('.center-state').textContent).toBe('Світло є');
      expect(card.content.querySelector('.center-sub').textContent).toMatch(/^(ще 1 год|до завтра \d{2}:\d{2})$/);
      expect(card.content.querySelector('.next-line')).toBeNull();
    });

    it('says when power returns if it is off now', () => {
      const attrs = mockHass.states['sensor.power_state'].attributes;
      attrs.next_on = new Date(Date.now() + 1800000).toISOString();
      attrs.next_off = new Date(Date.now() + 7200000).toISOString();
      card.hass = { states: { 'sensor.power_state': { ...mockHass.states['sensor.power_state'], attributes: { ...attrs } } } };
      expect(card.content.querySelector('.center-state').textContent).toBe('Світла немає');
      expect(card.content.querySelector('.center-sub').textContent).toMatch(/^(ще 30 хв|до завтра \d{2}:\d{2})$/);
    });

    it('says there are no upcoming outages', () => {
      const attrs = { ...mockHass.states['sensor.power_state'].attributes, next_on: null, next_off: null };
      card.hass = { states: { 'sensor.power_state': { ...mockHass.states['sensor.power_state'], attributes: attrs } } };
      expect(card.content.querySelector('.center-sub').textContent).toBe('відключень немає');
    });
  });

  describe('Spiral Pattern Building', () => {
    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
    });

    it('should build correct pattern for empty periods', () => {
      const pattern = card.buildPattern([]);
      expect(pattern).toBe('1'.repeat(48)); // All slots should be '1' (power on)
    });

    it('should build pattern for single period', () => {
      const periods = [{ start: 6.0, end: 9.0, today: true }];
      const pattern = card.buildPattern(periods);

      // 6:00 = slot 12, 9:00 = slot 18
      // Slots 12-17 should be '0' (power off)
      expect(pattern.substring(12, 18)).toBe('000000');
    });

    it('should build pattern for multiple periods', () => {
      const periods = [
        { start: 6.5, end: 9.0, today: true },
        { start: 12.5, end: 15.0, today: true },
      ];
      const pattern = card.buildPattern(periods);

      // 6.5 = slot 13, 9.0 = slot 18
      expect(pattern.substring(13, 18)).toBe('00000');

      // 12.5 = slot 25, 15.0 = slot 30
      expect(pattern.substring(25, 30)).toBe('00000');
    });

    it('should handle period ending at midnight (0.0)', () => {
      const periods = [{ start: 22.0, end: 0.0, today: true }];
      const pattern = card.buildPattern(periods);

      // 22:00 = slot 44, end=0.0 is treated as 24:00 = slot 48
      // So slots 44-48 (22:00 to 24:00) should be off
      expect(pattern.substring(44, 48)).toBe('0000');
    });

    it('should handle period with end < start (wrapping not supported)', () => {
      // Note: The current implementation doesn't support periods that wrap to next day
      // end=2.0 is treated as 2:00 of the same day, not next day
      const periods = [{ start: 22.0, end: 2.0, today: true }];
      const pattern = card.buildPattern(periods);

      // Since end=2.0 < start=22.0, the loop doesn't execute
      // This is expected behavior - wrapping periods need special handling
      expect(pattern.substring(44, 48)).toBe('1111'); // No slots marked as off
    });
  });

  describe('Tab Switching', () => {
    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
      // An outage until the end of the day, so "today" has future periods whenever the tests run
      mockHass.states['sensor.power_state'].attributes.poweroff_periods_today.push({ start: 23.5, end: 0.0 });
      card.hass = mockHass;
    });

    it('should start with today tab active', () => {
      expect(card.selectedTab).toBe('today');
      expect(card.todayButton.classList.contains('active')).toBe(true);
      expect(card.tomorrowButton.classList.contains('active')).toBe(false);
    });

    it('should switch to tomorrow tab on button click', () => {
      card.tomorrowButton.click();

      expect(card.selectedTab).toBe('tomorrow');
      expect(card.tomorrowButton.classList.contains('active')).toBe(true);
      expect(card.todayButton.classList.contains('active')).toBe(false);
    });

    it('should switch back to today tab on button click', () => {
      card.tomorrowButton.click();
      card.todayButton.click();

      expect(card.selectedTab).toBe('today');
      expect(card.todayButton.classList.contains('active')).toBe(true);
    });

    it('should mark the picked day on the switch', () => {
      expect(card.todayButton.classList.contains('active')).toBe(true);

      card.tomorrowButton.click();
      expect(card.tomorrowButton.classList.contains('active')).toBe(true);
      expect(card.todayButton.classList.contains('active')).toBe(false);
    });

    it('should update spiral chart when switching tabs', () => {
      const svgBefore = card.content.querySelector('svg.spiral-chart');
      const textBefore = svgBefore.textContent;

      card.tomorrowButton.click();

      const svgAfter = card.content.querySelector('svg.spiral-chart');
      const textAfter = svgAfter.textContent;

      // Content should change (different date/periods)
      expect(textAfter).not.toBe(textBefore);
    });
  });

  describe('Spiral Rendering', () => {
    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = mockHass;
    });

    it('should render 48 segments for 24 hours', () => {
      const segments = card.content.querySelectorAll('path.spiral-segment');
      expect(segments.length).toBe(48);
    });

    it('should render 24 hour labels', () => {
      const labels = card.content.querySelectorAll('text.spiral-hour-label');
      expect(labels.length).toBe(24);

      // Check that labels contain hour numbers
      const labelTexts = Array.from(labels).map(label => label.textContent);
      expect(labelTexts).toContain('0');
      expect(labelTexts).toContain('12');
      expect(labelTexts).toContain('23');
    });

    it('should render center circle', () => {
      const circle = card.content.querySelector('circle');
      expect(circle).toBeDefined();
      expect(circle.getAttribute('r')).toBe('120');
    });

    it('should render queue number in center', () => {
      const centerText = card.content.textContent;
      expect(centerText).toContain('черга 1.1');
    });

    it('should render date in center', () => {
      const centerText = card.content.textContent;
      // Date should be in Ukrainian format
      expect(centerText).toMatch(/\d{2}\.\d{2}/);
    });

    it('should count the hours of the day in the centre', () => {
      // 06:30–09:00, 12:30–15:00, 18:30–20:00
      expect(card.content.querySelector('.center-totals').textContent).toBe('−6,5+17,5год');
    });

    it('should apply correct colors to segments', () => {
      const segments = card.content.querySelectorAll('path.spiral-segment');
      const colors = Array.from(segments).map(seg => seg.getAttribute('style'));

      // Should have both power off (pink) and power on (green) segments
      const hasPink = colors.some(style => style.includes('rgb(255 182 193)'));
      const hasGreen = colors.some(style => style.includes('rgb(144 238 144)'));

      expect(hasPink).toBe(true);
      expect(hasGreen).toBe(true);
    });
  });

  describe('Image Snapshot Tests', () => {
    const snapshotDir = resolve(__dirname, '__snapshots__');
    // Allowed share of differing pixels. The font is the same everywhere (bundled Inter)
    // and pixelmatch ignores anti-aliased pixels anyway; this leaves room for tiny rendering differences.
    const MAX_DIFF_RATIO = 0.005;
    let RealDate;

    beforeAll(async () => {
      try {
        await render.init();
      } catch (err) {
        console.warn('Puppeteer is not available, image snapshot tests are skipped:', err.message);
      }
    }, 60000);

    beforeEach((ctx) => {
      if (!render.page) ctx.skip();
      // Frozen clock: dimming of past hours and "now" don't depend on when the tests run
      RealDate = dom.window.Date;
      const fixed = new RealDate('2026-10-27T12:10:00').getTime();
      dom.window.Date = class extends RealDate {
        constructor(...args) {
          if (args.length === 0) super(fixed);
          else super(...args);
        }
        static now() { return fixed; }
      };
    });

    afterEach(() => {
      if (RealDate) dom.window.Date = RealDate;
    });

    // Ensure snapshot directory exists
    if (!existsSync(snapshotDir)) {
      mkdirSync(snapshotDir, { recursive: true });
    }

    async function compareImageSnapshot(actualPng, snapshotName) {
      const snapshotPath = resolve(snapshotDir, `${snapshotName}.png`);

      if (!existsSync(snapshotPath)) {
        // First run: save snapshot
        writeFileSync(snapshotPath, actualPng);
        return { match: true, isNew: true };
      }

      // Compare with existing snapshot
      const expected = PNG.sync.read(readFileSync(snapshotPath));
      const actual = PNG.sync.read(Buffer.from(actualPng));
      if (expected.width !== actual.width || expected.height !== actual.height) {
        writeFileSync(resolve(snapshotDir, `${snapshotName}-actual-diff.png`), actualPng);
        return { match: false, isNew: false };
      }
      const diff = new PNG({ width: expected.width, height: expected.height });
      const changed = pixelmatch(expected.data, actual.data, diff.data, expected.width, expected.height, { threshold: 0.1 });
      const match = changed / (expected.width * expected.height) <= MAX_DIFF_RATIO;
      if (!match) {
        writeFileSync(resolve(snapshotDir, `${snapshotName}-actual-diff.png`), actualPng);
        writeFileSync(resolve(snapshotDir, `${snapshotName}-diff.png`), PNG.sync.write(diff));
      }
      return { match, isNew: false };
    }

    function createHtmlForScreenshot(cardElement) {
      // Get the entire card structure (ha-card with all children)
      let cardHtml = '';

      if (cardElement.card) {
        // Get all content from ha-card including header and content div
        cardHtml = cardElement.card.innerHTML;
      } else {
        // Fallback: get header and content separately
        if (cardElement.headerContainer) {
          cardHtml += cardElement.headerContainer.outerHTML;
        }
        if (cardElement.content) {
          cardHtml += cardElement.content.innerHTML;
        }
      }

      // Get inline styles from the card content
      const cardStyles = cardElement.content?.querySelector('style')?.textContent || '';

      // Normalize only dates/times for snapshot consistency
      // Only text between tags, not attributes (otherwise the spiral path coordinates break)
      const normalized = cardHtml.replace(/>([^<]*)</g, (m, text) =>
        '>' + text.replace(/\d{2}\.\d{2}/g, 'DD.MM').replace(/\d{2}:\d{2}/g, 'HH:MM') + '<');

      // Create HTML page with the full card structure and all styles
      return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    ${CARD_FONT_CSS}
    :root {
      --card-background-color: #1e1e1e;
      --primary-text-color: #ffffff;
      --secondary-text-color: #b5b5b5;
      --primary-color: #03a9f4;
      --divider-color: rgba(255, 255, 255, 0.1);
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      margin: 0;
      padding: 20px;
      background: #1e1e1e;
      color: #ffffff;
      font-family: "PoweroffInter", sans-serif;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    ha-card {
      background: var(--card-background-color, #1e1e1e);
      border-radius: 12px;
      padding: 0;
      display: block;
      overflow: hidden;
      width: 100%;
      max-width: 600px;
      margin: 0 auto;
    }
    ha-icon {
      display: inline-block;
      width: 24px;
      height: 24px;
    }
    ha-icon svg {
      width: 100%;
      height: 100%;
      display: block;
      fill: currentColor;
    }
    svg {
      display: block;
    }
    svg.spiral-chart {
      width: 470px;
      height: 470px;
      max-width: 520px;
    }
    svg.spiral-chart g {
      transform-origin: center;
    }
    svg.spiral-chart path {
      vector-effect: non-scaling-stroke;
    }
    svg.spiral-chart text {
      font-family: "PoweroffInter", sans-serif;
    }
    button {
      cursor: pointer;
      border: none;
      background: transparent;
    }
    ${cardStyles}
  </style>
</head>
<body>
  <ha-card>
    ${normalized}
  </ha-card>
</body>
</html>
      `.trim();
    }

    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = mockHass;
    });

    it('should match image snapshot for today tab with periods', async () => {
      card.selectedTab = 'today';
      card.updateTimeline();

      const htmlContent = createHtmlForScreenshot(card);
      const screenshot = await render.screenshot(htmlContent);

      const result = await compareImageSnapshot(screenshot, 'today-tab-with-periods');

      if (result.isNew) {
        console.log('Created new snapshot: today-tab-with-periods.png');
      }
      expect(result.match).toBe(true);
    }, 30000);

    it('should match image snapshot for tomorrow tab with periods', async () => {
      card.selectedTab = 'tomorrow';
      card._userPickedTab = true; // otherwise auto tab selection switches back to today (it has future outages)
      card.updateTimeline();
      expect(card.tomorrowButton.classList.contains('active')).toBe(true);

      const htmlContent = createHtmlForScreenshot(card);
      const screenshot = await render.screenshot(htmlContent);

      const result = await compareImageSnapshot(screenshot, 'tomorrow-tab-with-periods');

      if (result.isNew) {
        console.log('Created new snapshot: tomorrow-tab-with-periods.png');
      }
      expect(result.match).toBe(true);
    }, 30000);

    it('should match image snapshot for empty periods', async () => {
      const emptyHass = {
        states: {
          'sensor.power_state': {
            entity_id: 'sensor.power_state',
            state: 'on',
            attributes: {
              poweroff_periods_today: [],
              poweroff_periods_tomorrow: [],
              next_off: null,
              next_on: null,
              queue: '1.1',
              group: '1.1',
            },
          },
        },
      };

      card.hass = emptyHass;
      card.updateTimeline();

      const htmlContent = createHtmlForScreenshot(card);
      const screenshot = await render.screenshot(htmlContent);

      const result = await compareImageSnapshot(screenshot, 'empty-periods');

      if (result.isNew) {
        console.log('Created new snapshot: empty-periods.png');
      }
      expect(result.match).toBe(true);
    }, 30000);

    it('should match image snapshot for full day power off', async () => {
      const fullDayOffHass = {
        states: {
          'sensor.power_state': {
            entity_id: 'sensor.power_state',
            state: 'off',
            attributes: {
              poweroff_periods_today: [{ start: 0.0, end: 24.0, today: true }],
              poweroff_periods_tomorrow: [],
              next_off: null,
              next_on: null,
              queue: '1.1',
              group: '1.1',
            },
          },
        },
      };

      card.hass = fullDayOffHass;
      card.updateTimeline();

      const htmlContent = createHtmlForScreenshot(card);
      const screenshot = await render.screenshot(htmlContent);

      const result = await compareImageSnapshot(screenshot, 'full-day-power-off');

      if (result.isNew) {
        console.log('Created new snapshot: full-day-power-off.png');
      }
      expect(result.match).toBe(true);
    }, 30000);

    it('should match image snapshot for battery runout mark', async () => {
      // Clock is frozen at 12:10; outage 12:30–15:00; 2.5 h of battery -> empty at 14:40, before power returns
      card.setConfig({ entity: 'sensor.power_state', battery_entity: 'sensor.battery_runtime' });
      card.hass = {
        states: {
          ...mockHass.states,
          'sensor.power_state': {
            ...mockHass.states['sensor.power_state'],
            attributes: {
              ...mockHass.states['sensor.power_state'].attributes,
              next_off: '2026-10-27T12:30:00',
              next_on: '2026-10-27T15:00:00',
            },
          },
          'sensor.battery_runtime': { state: '2.5', attributes: { unit_of_measurement: 'h' } },
        },
      };
      card.selectedTab = 'today';
      card.updateTimeline();

      const screenshot = await render.screenshot(createHtmlForScreenshot(card));
      const result = await compareImageSnapshot(screenshot, 'battery-runout-mark');
      if (result.isNew) {
        console.log('Created new snapshot: battery-runout-mark.png');
      }
      expect(result.match).toBe(true);
    }, 30000);

    it('should match image snapshot for charge-complete mark', async () => {
      // Clock is frozen at 12:10; 2 h to full, charged to 80% from 50% -> 1.2 h -> done at 13:22, before the outage at 18:30
      card.setConfig({
        entity: 'sensor.power_state',
        charge_entity: 'sensor.charge_time',
        charge_soc_entity: 'sensor.soc',
        charge_target: 80,
      });
      card.hass = {
        states: {
          ...mockHass.states,
          'sensor.power_state': {
            ...mockHass.states['sensor.power_state'],
            state: 'Power ON',
            attributes: {
              ...mockHass.states['sensor.power_state'].attributes,
              next_off: '2026-10-27T18:30:00',
              next_on: '2026-10-27T20:30:00',
            },
          },
          'sensor.charge_time': { state: '2h', attributes: { label: 'Time to full' } },
          'sensor.soc': { state: '50', attributes: {} },
        },
      };
      card.selectedTab = 'today';
      card.updateTimeline();

      const screenshot = await render.screenshot(createHtmlForScreenshot(card));
      const result = await compareImageSnapshot(screenshot, 'charge-complete-mark');
      if (result.isNew) {
        console.log('Created new snapshot: charge-complete-mark.png');
      }
      expect(result.match).toBe(true);
    }, 30000);
  });

  describe('Time Formatting', () => {
    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
    });

    it('should format valid date correctly', () => {
      const date = new Date('2024-01-15T14:30:00Z');
      const formatted = card.formatTime(date.toISOString());
      expect(formatted).toMatch(/\d{2}:\d{2}/);
    });

    it('should return dash for null value', () => {
      expect(card.formatTime(null)).toBe('—');
    });

    it('should return dash for undefined value', () => {
      expect(card.formatTime(undefined)).toBe('—');
    });

    it('should return dash for invalid date', () => {
      expect(card.formatTime('invalid-date')).toBe('—');
    });
  });

  describe('Edge Cases', () => {
    it('should handle missing entity gracefully', () => {
      card.setConfig({ entity: 'sensor.nonexistent' });
      card.hass = { states: {} };

      expect(card.content.innerHTML).toContain('Entity not found');
    });

    describe('before the integration is loaded', () => {
      const text = () => { // without the key, which names every colour
        const copy = card.content.cloneNode(true);
        copy.querySelectorAll('.key-tooltip').forEach((el) => el.remove());
        return copy.textContent;
      };
      const ready = {
        state: 'Power ON',
        attributes: { queue: '1.1', poweroff_periods_today: [], poweroff_periods_tomorrow: [], today_known: true },
      };

      it.each([
        ['missing', undefined],
        ['restored as unavailable', { state: 'unavailable', attributes: { restored: true } }],
      ])('says that HA is starting while the sensor is %s, then shows the schedule', (_name, sensor) => {
        const states = sensor ? { 'sensor.power_state': sensor } : {};
        card.setConfig({ entity: 'sensor.power_state' });
        card.hass = { states, config: { state: 'STARTING' } };
        expect(text()).toContain('Home Assistant запускається…');
        expect(text()).not.toContain('Світло є');
        expect(text()).not.toContain('undefined');
        expect(text()).not.toContain('черга');

        card.hass = { states: { 'sensor.power_state': ready }, config: { state: 'RUNNING' } };
        expect(text()).toContain('Світло є');
        expect(text()).not.toContain('запускається');
      });

      it('names a missing sensor once HA is running', () => {
        card.setConfig({ entity: 'sensor.nonexistent' });
        card.hass = { states: {}, config: { state: 'STARTING' } };
        card.hass = { states: {}, config: { state: 'RUNNING' } };
        expect(card.content.innerHTML).toContain('Entity not found');
      });

      it('does not call an unavailable sensor a day without outages', () => {
        card.setConfig({ entity: 'sensor.power_state' });
        card.hass = { states: { 'sensor.power_state': { state: 'unavailable', attributes: {} } }, config: { state: 'RUNNING' } };
        expect(text()).toContain('Графік зараз недоступний');
        expect(text()).not.toContain('Світло є');
      });
    });

    it('should handle empty periods arrays', () => {
      const emptyHass = {
        states: {
          'sensor.power_state': {
            entity_id: 'sensor.power_state',
            state: 'on',
            attributes: {
              poweroff_periods_today: [],
              poweroff_periods_tomorrow: [],
              next_off: null,
              next_on: null,
              queue: '1.1',
            },
          },
        },
      };

      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = emptyHass;

      // Should still render the card
      expect(card.content.querySelector('svg')).toBeDefined();
    });

    it('should auto-switch to tomorrow if no today periods', () => {
      const tomorrowOnlyHass = {
        states: {
          'sensor.power_state': {
            entity_id: 'sensor.power_state',
            state: 'on',
            attributes: {
              poweroff_periods_today: [],
              poweroff_periods_tomorrow: [
                { start: 0.0, end: 2.0, today: false },
              ],
              next_off: null,
              next_on: null,
              queue: '1.1',
            },
          },
        },
      };

      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = tomorrowOnlyHass;

      // Should switch to tomorrow tab
      expect(card.selectedTab).toBe('tomorrow');
    });
  });

  describe('Spiral Path Generation', () => {
    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
    });

    it('should generate valid SVG path', () => {
      const path = card.createSpiralPath(35, 37.3, 45, 0, Math.PI / 12);
      expect(path).toContain('M');
      expect(path).toContain('L');
      expect(path).toContain('A');
    });

    it('should generate different paths for different angles', () => {
      const path1 = card.createSpiralPath(35, 37.3, 45, 0, Math.PI / 12);
      const path2 = card.createSpiralPath(35, 37.3, 45, Math.PI / 12, Math.PI / 6);

      expect(path1).not.toBe(path2);
    });
  });

  describe('Freshness & resilience UI', () => {
    const withAttrs = (extra) => ({
      states: {
        'sensor.power_state': {
          ...mockHass.states['sensor.power_state'],
          attributes: { ...mockHass.states['sensor.power_state'].attributes, ...extra },
        },
      },
    });

    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
    });

    it('shows when the schedule was last changed', () => {
      card.hass = withAttrs({ schedule_changed_at: new Date().toISOString() });
      const line = card.content.querySelector('.updated-line');
      expect(line).not.toBeNull();
      expect(line.textContent).toContain('Графік оновлено сьогодні о');
    });

    it('opens the key of the ring from the "Позначки" button', () => {
      card.hass = mockHass;
      const wrap = () => card.content.querySelector('.key-wrap');
      expect(wrap().classList.contains('open')).toBe(false);
      expect(wrap().querySelector('.key-button').textContent.trim()).toBe('Позначки');
      wrap().querySelector('.key-button').click();
      expect(wrap().classList.contains('open')).toBe(true);
      expect(wrap().querySelector('.key-button').getAttribute('aria-expanded')).toBe('true');
      const rows = [...wrap().querySelectorAll('.key-row')].map((el) => el.textContent);
      expect(rows).toEqual(['Відключення за графіком', 'Світло є', 'Аварія або довше за графік', 'Зараз']);
    });

    it('lists in the key the colour and the marks of the options that are set', () => {
      card.setConfig({
        entity: 'sensor.power_state', power_entity: 'binary_sensor.grid', battery_entity: 'sensor.battery', charge_entity: 'sensor.charge',
      });
      card.hass = mockHass;
      const rows = [...card.content.querySelectorAll('.key-row')].map((el) => el.textContent);
      expect(rows).toEqual([
        'Відключення за графіком', 'Світло є', 'Не вимкнули, хоч за графіком мали', 'Аварія або довше за графік',
        'Зараз', 'Батарея сяде', 'Зарядка закінчиться',
      ]);
    });

    it('hides updated line when attribute is missing (old integration version)', () => {
      card.hass = mockHass;
      expect(card.content.querySelector('.updated-line')).toBeNull();
    });

    it('shows stale banner when the site is down but keeps the spiral', () => {
      card.hass = withAttrs({
        data_stale: true,
        last_error: 'HTTP 502',
        last_success_at: new Date(Date.now() - 3600000).toISOString(),
        last_attempt_at: new Date().toISOString(),
      });
      const banner = card.content.querySelector('.stale-banner');
      expect(banner).not.toBeNull();
      expect(banner.textContent).toContain('показано збережений графік');
      expect(card.content.querySelectorAll('path.spiral-segment').length).toBe(48);
    });

    it('notes that tomorrow schedule is not published yet', () => {
      card.hass = withAttrs({ poweroff_periods_tomorrow: [], tomorrow_known: false });
      card.tomorrowButton.click();
      expect(card.content.textContent).toContain('Графік на завтра ще не опубліковано');
    });

    it('uses queue attribute from the integration', () => {
      card.hass = withAttrs({ queue: '4.1', group: undefined });
      expect(card.content.textContent).toContain('черга 4.1');
    });

    it('keeps manual tab choice after hass updates', () => {
      const lateHass = withAttrs({ poweroff_periods_today: [{ start: 0.0, end: 0.5 }] });
      card.hass = lateHass;
      card.todayButton.click();
      card.hass = withAttrs({ poweroff_periods_today: [{ start: 0.0, end: 0.5 }], next_on: null });
      expect(card.selectedTab).toBe('today');
    });

    it('skips re-render when unrelated entities change', () => {
      card.hass = mockHass;
      const before = card.content.firstElementChild;
      card.hass = { states: { ...mockHass.states, 'light.kitchen': { state: 'on' } } };
      expect(card.content.firstElementChild).toBe(before);
    });
  });

  describe('Schedule diff tooltip', () => {
    const day = (offset) => {
      const d = new Date();
      d.setDate(d.getDate() + offset);
      const p = (n) => String(n).padStart(2, '0');
      return { iso: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, label: `${p(d.getDate())}.${p(d.getMonth() + 1)}` };
    };
    const P = (start, end) => ({ start, end });
    const changed = (before, after, offset = 0) => [{ date: day(offset).iso, type: 'changed', before, after }];
    const now = new Date().toISOString(); // one timestamp, so tooltips compare equal
    const show = (changes) => {
      const base = mockHass.states['sensor.power_state'];
      card.hass = {
        states: {
          'sensor.power_state': {
            ...base,
            attributes: {
              ...base.attributes,
              schedule_changed_at: now,
              last_success_at: now,
              last_attempt_at: now,
              ...(changes === undefined ? {} : { schedule_last_change: changes }),
            },
          },
        },
      };
      return card.content.querySelector('.updated-tooltip');
    };
    const note = (tooltip, text) => [...tooltip.querySelectorAll('.diff-note')].find((el) => el.textContent === text);

    beforeEach(() => {
      card.setConfig({ entity: 'sensor.power_state' });
    });

    it('shows only the moved start, as good news', () => {
      const tip = show(changed([P(9, 11.5), P(20, 22.5)], [P(9, 11.5), P(20.5, 22.5)]));
      expect(tip.textContent).toContain(`Сьогодні, ${day(0).label}`);
      expect(tip.textContent).toContain('20:00');
      expect(tip.textContent).toContain('20:30–22:30');
      expect(tip.textContent).not.toContain('09:00'); // the unchanged outage is not listed
      expect(note(tip, 'почнеться на 30 хв пізніше').classList.contains('good')).toBe(true);
      expect(tip.textContent).toMatch(/Дані з сайту отримано/); // freshness rows stay
    });

    it('a later end is bad news, a shift of the same length is neutral', () => {
      let tip = show(changed([P(20, 22.5)], [P(20, 23)]));
      expect(note(tip, 'закінчиться на 30 хв пізніше').classList.contains('bad')).toBe(true);
      tip = show(changed([P(20, 22)], [P(21, 23)]));
      const shifted = note(tip, 'почнеться на 1 год пізніше, закінчиться на 1 год пізніше');
      expect(shifted.classList.contains('good')).toBe(false);
      expect(shifted.classList.contains('bad')).toBe(false);
    });

    it('shows cancelled and new outages; an end at midnight is 24:00', () => {
      let tip = show(changed([P(9, 11.5), P(14, 16)], [P(14, 16), P(23.5, 0)]));
      expect(tip.textContent).toContain('09:00–11:30');
      expect(note(tip, 'скасовано').classList.contains('good')).toBe(true);
      expect(tip.textContent).toContain('23:30–24:00');
      expect(note(tip, 'нове відключення').classList.contains('bad')).toBe(true);
      expect(tip.textContent).not.toContain('14:00');
      tip = show(changed([P(22, 0)], [P(22.5, 0)]));
      expect(note(tip, 'почнеться на 30 хв пізніше').classList.contains('good')).toBe(true);
    });

    it('sums up a split outage', () => {
      const tip = show(changed([P(20, 23)], [P(20, 21), P(22, 23)]));
      expect(tip.textContent).toContain('20:00–21:00, 22:00–23:00');
      expect(note(tip, 'без світла на 1 год менше').classList.contains('good')).toBe(true);
    });

    it('tells a published day from a changed one', () => {
      let tip = show([{ date: day(1).iso, type: 'published', before: [], after: [P(1, 4), P(15, 18.5)] }]);
      expect(tip.textContent).toContain(`Завтра, ${day(1).label}: графік опубліковано`);
      expect(tip.textContent).toContain('01:00–04:00');
      expect(tip.textContent).toContain('15:00–18:30');
      tip = show([{ date: day(1).iso, type: 'published', before: [], after: [] }]);
      expect(note(tip, 'без відключень')).toBeDefined();
    });

    it('labels the day from its date at render time', () => {
      expect(show(changed([P(20, 22)], [P(20, 21)], -1)).textContent).toContain(`Вчора, ${day(-1).label}`);
      const later = show(changed([P(20, 22)], [P(20, 21)], 3)).textContent;
      expect(later).toContain(day(3).label);
      expect(later).not.toMatch(/Сьогодні|Завтра|Вчора/);
    });

    it('uses darker green and red when the tooltip background is light', () => {
      show(changed([P(20, 22)], [P(20, 21)]));
      expect(card.classList.contains('pot-light')).toBe(false); // jsdom has no computed colour: as in a dark theme
      expect(card.isLightColor('rgb(229, 229, 229)')).toBe(true);
      expect(card.isLightColor('rgb(47, 47, 47)')).toBe(false); // also a dark theme that says darkMode=false
      expect(card.isLightColor('rgba(255, 255, 255, 0)')).toBe(false);
      expect(card.isLightColor('')).toBe(false);
      const real = dom.window.getComputedStyle.bind(dom.window);
      const spy = vi.spyOn(dom.window, 'getComputedStyle').mockImplementation((el) =>
        el.classList?.contains('updated-tooltip') ? { backgroundColor: 'rgb(240, 240, 240)' } : real(el));
      try {
        show(changed([P(20, 22)], [P(20, 21.5)]));
        expect(card.classList.contains('pot-light')).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it('odd minutes do not make float noise look like a change', () => {
      let tip = show(changed([P(0, 10 / 60)], [P(5 / 60, 15 / 60)]));
      const shifted = note(tip, 'почнеться на 5 хв пізніше, закінчиться на 5 хв пізніше');
      expect(shifted.classList.contains('good') || shifted.classList.contains('bad')).toBe(false);
      tip = show(changed([P(10 + 10 / 60, 12 + 10 / 60), P(14 + 10 / 60, 16 + 10 / 60)], [P(11 + 10 / 60, 15 + 10 / 60)]));
      expect(tip.textContent).toContain('10:10–12:10, 14:10–16:10');
      expect(note(tip, 'змінено')).toBeDefined();
    });

    it('without a change the tooltip is as before', () => {
      const plain = show(undefined);
      expect(plain.querySelector('.tooltip-sep')).toBeNull();
      const text = plain.textContent;
      expect(show([]).textContent).toBe(text);
      expect(show('junk').textContent).toBe(text);
    });
  });

  describe('Midnight', () => {
    let RealDate;
    let now;
    const evening = [{ start: 12.0, end: 16.0 }, { start: 18.0, end: 22.0 }]; // over by 23:58
    const nextDay = [{ start: 0.0, end: 5.0 }, { start: 7.0, end: 11.0 }];
    const show = (today, tomorrow) => {
      const base = mockHass.states['sensor.power_state'];
      const attributes = { ...base.attributes, poweroff_periods_today: today, poweroff_periods_tomorrow: tomorrow };
      card.hass = { states: { 'sensor.power_state': { ...base, attributes } } };
    };

    beforeEach(() => {
      RealDate = dom.window.Date;
      now = new Date(2026, 11, 30, 23, 58).getTime();
      dom.window.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [now])); }

        static now() { return now; }
      };
      card.setConfig({ entity: 'sensor.power_state' });
      show(evening, nextDay);
    });
    afterEach(() => { dom.window.Date = RealDate; });

    it('goes back to today after showing tomorrow by itself in the evening', () => {
      expect(card.selectedTab).toBe('tomorrow');
      expect(card.content.textContent).toContain('31.12');
      now = new Date(2026, 11, 31, 0, 0, 1).getTime();
      show(nextDay, []); // the schedule for 01.01 is not published yet
      expect(card.selectedTab).toBe('today');
      expect(card.content.textContent).toContain('31.12');
    });

    it('goes back to today when tomorrow was picked by hand: that day is today now', () => {
      card.headerContainer.querySelector('[data-tab="tomorrow"]').click();
      now = new Date(2026, 11, 31, 0, 0, 1).getTime();
      show(nextDay, []);
      expect(card.selectedTab).toBe('today');
      expect(card.content.textContent).toContain('31.12');
    });

    it('draws the new day at once when the clock of the device is behind Home Assistant', () => {
      now = new Date(2026, 11, 30, 23, 59, 59, 800).getTime();
      show(nextDay, []); // written by Home Assistant at its midnight
      now += 700;
      card.hass = { states: { ...card._hass.states } }; // some other entity has changed
      expect(card.selectedTab).toBe('today');
      expect(card.content.textContent).toContain('31.12');
      expect(card.content.textContent).not.toContain('30.12');
    });

    it('recovers when the card is drawn between midnight and the new schedule', () => {
      show([], nextDay);
      now = new Date(2026, 11, 31, 0, 0, 0).getTime();
      card.updateTimeline(); // still yesterday's attributes
      now += 500;
      show(nextDay, []);
      expect(card.selectedTab).toBe('today');
    });
  });

  describe('Layout: the state in the centre, intervals under the ring', () => {
    let RealDate;
    let now;
    const day = [{ start: 0, end: 4 }, { start: 7, end: 9 }, { start: 13, end: 15 }, { start: 19, end: 21.5 }];
    const text = (selector) => {
      const el = card.content.querySelector(selector);
      return el ? el.textContent.replace(/\s+/g, ' ').trim() : null;
    };
    const show = (extra = {}, config = {}) => {
      const base = mockHass.states['sensor.power_state'];
      const at = (h, m = 0) => new RealDate(2026, 11, 31, h, m).toISOString();
      const attributes = {
        ...base.attributes,
        poweroff_periods_today: day,
        poweroff_periods_tomorrow: [],
        today_known: true,
        tomorrow_known: false,
        next_off: at(13),
        next_on: at(15),
        ...extra,
      };
      card.setConfig({ entity: 'sensor.power_state', ...config });
      card.hass = { states: { 'sensor.power_state': { ...base, attributes } } };
    };
    const clock = (h, m = 0) => { now = new RealDate(2026, 11, 31, h, m).getTime(); };

    beforeEach(() => {
      RealDate = dom.window.Date;
      clock(11, 20);
      dom.window.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [now])); }

        static now() { return now; }
      };
    });
    afterEach(() => { dom.window.Date = RealDate; });

    it('says in the centre that the power is on and how long is left', () => {
      show();
      expect(text('.center-date')).toBe('чт, 31.12 · черга 1.1'); // no queue chip here to name it
      expect(text('.center-state')).toBe('Світло є');
      expect(card.content.querySelector('.center-state').classList.contains('on')).toBe(true);
      expect(text('.center-sub')).toBe('ще 1 год 40 хв'); // 13:00 itself is the outlined interval
      expect(card.content.textContent).not.toContain('до 13:00');
    });

    it('says in the centre that the power is off and how long is left', () => {
      clock(13, 30);
      show({ next_off: new RealDate(2026, 11, 31, 19).toISOString() });
      expect(text('.center-state')).toBe('Світла немає');
      expect(card.content.querySelector('.center-state').classList.contains('off')).toBe(true);
      expect(text('.center-sub')).toBe('ще 1 год 30 хв');
    });

    it('says that there are no outages ahead', () => {
      show({ poweroff_periods_today: [], next_off: null, next_on: null });
      expect(text('.center-state')).toBe('Світло є');
      expect(text('.center-sub')).toBe('відключень немає');
      expect(text('.center-totals')).toBeNull();
      expect(card.content.querySelector('.intervals')).toBeNull();
    });

    it('does not repeat the centre in a line under the ring', () => {
      show();
      expect(card.content.querySelector('.next-line')).toBeNull();
    });

    it('sums up tomorrow in the centre', () => {
      show({ poweroff_periods_tomorrow: [{ start: 1, end: 3 }, { start: 15, end: 19.5 }], tomorrow_known: true });
      card.tomorrowButton.click();
      expect(text('.center-date')).toBe('пт, 01.01 · черга 1.1');
      expect(text('.center-state')).toBeNull();
      expect(text('.center-totals')).toBe('−6,5+17,5год');
      expect(text('.center-sub')).toBeNull();
    });

    it('says that tomorrow is not published yet', () => {
      show();
      card.tomorrowButton.click();
      expect(text('.center-state')).toBe('Ще немає');
      expect(text('.center-sub')).toBe('графіка');
      expect(text('.center-totals')).toBeNull();
      expect(card.content.querySelector('.intervals')).toBeNull();
    });

    it('lists the outages of the day: the past ones crossed out, the next one marked', () => {
      show();
      const items = [...card.content.querySelectorAll('.interval')];
      expect(items.map((el) => el.textContent)).toEqual(['00:00–04:00', '07:00–09:00', '13:00–15:00', '19:00–21:30']);
      expect(items.map((el) => el.className.replace('interval', '').trim())).toEqual(['past', 'past', 'next', '']);
    });

    it('marks the outage that is going on now', () => {
      clock(13, 30);
      show();
      const items = [...card.content.querySelectorAll('.interval')];
      expect(items.map((el) => el.className.replace('interval', '').trim())).toEqual(['past', 'past', 'next now', '']);
    });

    it('writes an outage to the end of the day as 24:00 and marks nothing on the tomorrow tab', () => {
      show({ poweroff_periods_tomorrow: [{ start: 22, end: 0 }], tomorrow_known: true });
      card.tomorrowButton.click();
      const items = [...card.content.querySelectorAll('.interval')];
      expect(items.map((el) => el.textContent)).toEqual(['22:00–24:00']);
      expect(items[0].className).toBe('interval');
    });

    it('gives the hours of the day in the centre, in the colours of the ring, instead of a legend', () => {
      show();
      const parts = [...card.content.querySelectorAll('.center-totals tspan')];
      expect(parts.map((el) => el.textContent)).toEqual(['−10,5', '+13,5', 'год']);
      expect(parts[0].getAttribute('style')).toContain('255 182 193');
      expect(parts[1].getAttribute('style')).toContain('144 238 144');
      expect(card.content.querySelector('.legend')).toBeNull();
    });

    it('names a time the intervals do not show: an outage that comes tomorrow', () => {
      show({ next_off: new RealDate(2027, 0, 1, 1).toISOString(), next_on: new RealDate(2027, 0, 1, 3).toISOString() });
      clock(21, 40);
      card.updateTimeline();
      expect(text('.center-sub')).toBe('до завтра 01:00');
    });

    it('draws a hand at the current time, on the today tab only', () => {
      show({ poweroff_periods_tomorrow: [{ start: 1, end: 3 }], tomorrow_known: true });
      const line = card.content.querySelector('.now-mark line');
      // 11:20 is 340° of the first turn: up and slightly to the left
      const angle = (Math.atan2(Number(line.getAttribute('x2')), -Number(line.getAttribute('y2'))) * 180) / Math.PI;
      expect(angle).toBeCloseTo(-20, 5);
      card.tomorrowButton.click();
      expect(card.content.querySelector('.now-mark')).toBeNull();
    });

    it('names the days on the switch and dims tomorrow until it is published', () => {
      show();
      expect(card.todayButton.textContent).toBe('Сьогодні');
      expect(card.tomorrowButton.textContent).toBe('Завтра');
      expect(card.tomorrowButton.classList.contains('empty')).toBe(true);
      expect(card.tomorrowButton.title).toBe('Графіка на завтра ще немає');
      expect(card.headerContainer.querySelector('.pot-title')).toBeNull();
      show({ poweroff_periods_tomorrow: [{ start: 1, end: 3 }], tomorrow_known: true });
      expect(card.tomorrowButton.classList.contains('empty')).toBe(false);
      expect(card.tomorrowButton.title).toBe('Завтра');
    });

    describe('Palette for colour blindness', () => {
      const fills = () => [...card.content.querySelectorAll('path.spiral-segment')].map((el) => el.getAttribute('style'));

      it('paints outages orange and power blue', () => {
        show({}, { palette: 'colorblind' });
        expect(fills()[0]).toContain('#f0a53a'); // 00:00, outage
        expect(fills()[10]).toContain('#6cc4f5'); // 05:00, power
        expect(fills().join()).not.toMatch(/255 182 193|144 238 144/);
        const totals = [...card.content.querySelectorAll('.center-totals tspan')].map((el) => el.getAttribute('style'));
        expect(totals[0]).toContain('#f0a53a');
        expect(totals[1]).toContain('#6cc4f5');
      });

      it('keeps pink and green by default and for an unknown name', () => {
        show();
        expect(fills()[0]).toContain('255 182 193');
        show({}, { palette: 'rainbow' });
        expect(fills()[0]).toContain('255 182 193');
        expect(fills()[10]).toContain('144 238 144');
      });

      it('colours the state in the centre like the ring', () => {
        show({}, { palette: 'colorblind' });
        expect(card.content.querySelector('.center-state').getAttribute('style')).toContain('#6cc4f5');
      });
    });
  });

  describe('Queue switcher (select entity)', () => {
    let calls;
    let wsCalls;
    let wsReply; // what the integration answers to get_queue_schedule
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const selectState = (option, extra = {}) => ({
      entity_id: 'select.poweroff_view_queue',
      state: option,
      attributes: {
        ...mockHass.states['sensor.power_state'].attributes,
        queue: option,
        home_queue: '4.1',
        loading: false,
        poweroff_periods_today: [{ start: 1.0, end: 3.0 }],
        schedule_changed_at: new Date().toISOString(),
        last_success_at: new Date().toISOString(),
        ...extra,
      },
    });
    const makeHass = (select) => ({
      states: {
        'sensor.power_state': {
          ...mockHass.states['sensor.power_state'],
          // At home the card reads the sensor: the schedule details of these tests ride on it
          attributes: {
            ...mockHass.states['sensor.power_state'].attributes,
            ...(select.state === '4.1' ? select.attributes : {}),
            queue: '4.1',
          },
        },
        'select.poweroff_view_queue': select,
      },
      callService: (...args) => calls.push(args),
      callWS: (msg) => {
        wsCalls.push(msg);
        return wsReply(msg);
      },
    });

    beforeEach(() => {
      calls = [];
      wsCalls = [];
      wsReply = () => new Promise(() => {}); // never answers
      card.setConfig({ entity: 'sensor.power_state' });
    });

    it('hides the chip when there is no select entity (old integration)', () => {
      card.hass = mockHass;
      expect(card.queueChip.hidden).toBe(true);
    });

    it('auto-discovers the select and shows the queue chip with home icon', () => {
      card.hass = makeHass(selectState('4.1'));
      expect(card.queueChip.hidden).toBe(false);
      expect(card.queueChip.textContent).toContain('4.1');
      expect(card.queueChip.querySelector('ha-icon[icon="mdi:home-outline"]')).not.toBeNull();
      expect(card.content.querySelector('.info-banner')).toBeNull();
    });

    it('asks for the saved queue only after Home Assistant has started', async () => {
      dom.window.localStorage.setItem(VIEW_KEY, '2.1');
      card.hass = { ...makeHass(selectState('4.1')), config: { state: 'STARTING' } };
      await flush();
      expect(wsCalls).toEqual([]);

      card.hass = { ...makeHass(selectState('4.1')), config: { state: 'RUNNING' } };
      expect(wsCalls).toHaveLength(1);
    });

    it('shows the queue saved on this device with the schedule from the integration', async () => {
      dom.window.localStorage.setItem(VIEW_KEY, '2.1');
      wsReply = () =>
        Promise.resolve({
          response: { queue: '2.1', home_queue: '4.1', poweroff_periods_today: [{ start: 1.0, end: 3.0 }], loading: false },
        });
      card.hass = makeHass(selectState('4.1'));
      expect(wsCalls).toEqual([
        {
          type: 'call_service',
          domain: 'poltava_poweroff',
          service: 'get_queue_schedule',
          service_data: { queue: '2.1', entity_id: 'select.poweroff_view_queue' },
          return_response: true,
        },
      ]);
      await flush();
      const fills = Array.from(card.content.querySelectorAll('path.spiral-segment')).map((p) => p.getAttribute('style'));
      expect(fills[2]).toContain('255 182 193'); // 01:00: outage of queue 2.1, not of the sensor
      expect(card.queueChip.textContent).toContain('2.1');
      expect(card.content.querySelector('.center-date').textContent).not.toContain('черга'); // the chip names it
      expect(card.content.textContent).toContain('Перегляд черги 2.1 · ваша — 4.1');
    });

    it('asks for the saved queue again at midnight: its tomorrow has become today', async () => {
      const RealDate = dom.window.Date;
      let now = new Date(2026, 11, 30, 23, 58, 41).getTime();
      dom.window.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [now])); }

        static now() { return now; }
      };
      try {
        dom.window.localStorage.setItem(VIEW_KEY, '2.1');
        const reply = (today, tomorrow) => () =>
          Promise.resolve({
            response: { queue: '2.1', poweroff_periods_today: today, poweroff_periods_tomorrow: tomorrow },
          });
        card._userPickedTab = true; // stay on "today"
        wsReply = reply([{ start: 12.0, end: 16.0 }], [{ start: 1.0, end: 3.0 }]);
        card.hass = makeHass(selectState('4.1'));
        await flush();
        expect(wsCalls).toHaveLength(1);

        now = new Date(2026, 11, 31, 0, 0, 1).getTime();
        wsReply = reply([{ start: 1.0, end: 3.0 }], []);
        card.hass = makeHass(selectState('4.1')); // the integration writes its states at midnight
        await flush();
        expect(wsCalls).toHaveLength(2);
        const fills = Array.from(card.content.querySelectorAll('path.spiral-segment')).map((p) => p.getAttribute('style'));
        expect(fills[2]).toContain('255 182 193'); // 01:00
        expect(fills[24]).not.toContain('255 182 193'); // 12:00 was yesterday's outage
      } finally {
        dom.window.Date = RealDate;
      }
    });

    it('asks again after the midnight of Home Assistant when the clock of the device is ahead', async () => {
      const RealDate = dom.window.Date;
      let now = new Date(2026, 11, 30, 23, 58, 41).getTime();
      dom.window.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [now])); }

        static now() { return now; }
      };
      const homeWritten = (...date) => {
        const hass = makeHass(selectState('4.1'));
        hass.states['sensor.power_state'].last_updated = new RealDate(...date).toISOString();
        return hass;
      };
      try {
        dom.window.localStorage.setItem(VIEW_KEY, '2.1');
        const reply = (today, tomorrow) => () =>
          Promise.resolve({
            response: { queue: '2.1', poweroff_periods_today: today, poweroff_periods_tomorrow: tomorrow },
          });
        wsReply = reply([{ start: 12.0, end: 16.0 }], [{ start: 1.0, end: 3.0 }]);
        card.hass = homeWritten(2026, 11, 30, 23, 58, 41);
        await flush();

        now = new Date(2026, 11, 31, 0, 0, 0, 100).getTime(); // still 30.12 in Home Assistant: the old answer
        card.hass = homeWritten(2026, 11, 30, 23, 58, 41);
        await flush();
        expect(wsCalls).toHaveLength(2);

        now += 300;
        wsReply = reply([{ start: 1.0, end: 3.0 }], []);
        card.hass = homeWritten(2026, 11, 31, 0, 0, 0, 20);
        await flush();
        expect(wsCalls).toHaveLength(3);
        const fills = Array.from(card.content.querySelectorAll('path.spiral-segment')).map((p) => p.getAttribute('style'));
        expect(fills[2]).toContain('255 182 193'); // 01:00
        expect(fills[24]).not.toContain('255 182 193'); // 12:00 was yesterday's outage

        card.hass = homeWritten(2026, 11, 31, 0, 0, 5);
        await flush();
        expect(wsCalls).toHaveLength(3); // the same day: nothing to ask again
      } finally {
        dom.window.Date = RealDate;
      }
    });

    it('does not touch the shared select: the choice stays on this device', async () => {
      card.hass = makeHass(selectState('4.1'));
      card.queueChip.click();
      expect(card.queueMenu.hidden).toBe(false);
      card.queueMenu.querySelector('[data-queue="5.2"]').click();
      expect(calls).toEqual([]); // no select.select_option: other people's view is not changed
      expect(dom.window.localStorage.getItem(VIEW_KEY)).toBe('5.2');
      expect(card.queueMenu.hidden).toBe(true);
      expect(wsCalls[0].service_data.queue).toBe('5.2');
      expect(card.content.textContent).toContain('Завантажую графік черги 5.2');
      expect(card.content.textContent).toContain('оновлюю');

      wsReply = () => Promise.resolve({ response: { queue: '5.2', poweroff_periods_today: [] } });
      card._remote = null;
      card.hass = makeHass(selectState('4.1', { last_success_at: new Date().toISOString() }));
      await flush();
      expect(card.content.textContent).not.toContain('Завантажую');
      expect(card.content.textContent).toContain('Перегляд черги 5.2 · ваша — 4.1');
    });

    it('a view saved by someone else in the shared select does not change this device', () => {
      card.hass = makeHass(selectState('2.1')); // an older integration state, or another dashboard
      expect(wsCalls).toEqual([]);
      expect(card.content.querySelector('.info-banner')).toBeNull();
    });

    it('"Повернутись" switches back to home queue and forgets the saved choice', () => {
      viewOther('2.1');
      card.hass = makeHass(selectState('4.1'));
      expect(card.content.querySelector('.info-banner')).not.toBeNull();
      card.content.querySelector('[data-action="go-home"]').click();
      expect(dom.window.localStorage.getItem(VIEW_KEY)).toBeNull();
      expect(card.content.querySelector('.info-banner')).toBeNull();
      expect(calls).toEqual([]);
    });

    it('keeps the home queue when the integration cannot be asked', async () => {
      dom.window.localStorage.setItem(VIEW_KEY, '2.1');
      wsReply = () => Promise.reject(new Error('Service not found'));
      card.hass = makeHass(selectState('4.1'));
      await flush();
      expect(card.content.textContent).toContain('Перегляд черги 2.1');
      expect(card.content.textContent).not.toContain('Завантажую');
    });

    it('closes the menu on outside click', () => {
      card.hass = makeHass(selectState('4.1'));
      card.queueChip.click();
      dom.window.document.body.click();
      expect(card.queueMenu.hidden).toBe(true);
    });

    it('shows last successful fetch in a tooltip (hover via CSS, tap toggles)', () => {
      const success = new Date(Date.now() - 5 * 60000).toISOString();
      card.hass = makeHass(selectState('4.1', { last_success_at: success, last_attempt_at: success }));
      const tooltip = card.content.querySelector('.updated-tooltip[role="tooltip"]');
      expect(tooltip.textContent).toMatch(/Дані з сайту отримано: (сьогодні|вчора) о \d{2}:\d{2}/);
      expect(tooltip.textContent).not.toContain('Остання спроба'); // same timestamp: not duplicated
      expect(card.content.querySelector('.updated-line').hasAttribute('title')).toBe(false);
      expect(card.content.querySelector('.updated-wrap').classList.contains('open')).toBe(false);
      card.content.querySelector('.updated-line').click();
      expect(card.content.querySelector('.updated-wrap').classList.contains('open')).toBe(true);
    });

    it('closes the "Графік оновлено" tooltip on a click outside it or on its line again', () => {
      const success = new Date(Date.now() - 5 * 60000).toISOString();
      card.hass = makeHass(selectState('4.1', { last_success_at: success, last_attempt_at: success }));
      const open = () => card.content.querySelector('.updated-wrap').classList.contains('open');
      card.content.querySelector('.updated-line').click();
      expect(open()).toBe(true);
      card.content.querySelector('svg.spiral-chart').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      expect(open()).toBe(false);
      card.content.querySelector('.updated-line').click();
      expect(open()).toBe(true);
      dom.window.document.body.click();
      expect(open()).toBe(false);
      card.content.querySelector('.updated-line').click();
      card.content.querySelector('.updated-line').click();
      expect(open()).toBe(false);
    });

    it('keeps one popup open at a time and closes the key on a click outside', () => {
      const success = new Date(Date.now() - 5 * 60000).toISOString();
      card.hass = makeHass(selectState('4.1', { last_success_at: success, last_attempt_at: success }));
      const open = (wrap) => card.content.querySelector(wrap).classList.contains('open');
      card.content.querySelector('.updated-line').click();
      card.content.querySelector('.key-button').click();
      expect([open('.updated-wrap'), open('.key-wrap')]).toEqual([false, true]);
      dom.window.document.body.click();
      expect(open('.key-wrap')).toBe(false);
    });

    it('tooltip shows failed attempt and error when site is down', () => {
      const success = new Date(Date.now() - 3600000).toISOString();
      card.hass = makeHass(selectState('4.1', {
        last_success_at: success, last_attempt_at: new Date().toISOString(), last_error: 'HTTP 502', data_stale: true,
      }));
      const tooltip = card.content.querySelector('.updated-tooltip');
      expect(tooltip.textContent).toContain('Остання спроба');
      expect(tooltip.textContent).toContain('HTTP 502');
    });
  });

  describe('Card font', () => {
    it('uses the bundled Inter font for all text, including the spiral', () => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = mockHass;
      const css = card.styleEl.textContent;
      expect(css).toContain('ha-card { overflow: visible; font-family: "PoweroffInter"');
      expect(css).toContain('.spiral-chart text { font-family: "PoweroffInter"');
      expect(css).not.toContain('TT Firs Neue');
    });

    it('ships the font files next to the card', () => {
      for (const file of ['inter-latin-wght-normal.woff2', 'inter-cyrillic-wght-normal.woff2', 'OFL-Inter.txt']) {
        expect(existsSync(resolve(fontsDir, file))).toBe(true);
      }
    });
  });

  describe('Battery runout mark', () => {
    const HOUR = 3600000;
    const makeHass = (battery, nextOnInHours = 2) => ({
      states: {
        'sensor.power_state': {
          ...mockHass.states['sensor.power_state'],
          attributes: {
            ...mockHass.states['sensor.power_state'].attributes,
            next_on: new Date(Date.now() + nextOnInHours * HOUR).toISOString(),
          },
        },
        ...(battery ? { 'sensor.battery_runtime': battery } : {}),
      },
    });
    const withBattery = () => card.setConfig({ entity: 'sensor.power_state', battery_entity: 'sensor.battery_runtime' });
    const showDayOf = (date) => {
      card._userPickedTab = true;
      card.selectedTab = date.toDateString() === new Date().toDateString() ? 'today' : 'tomorrow';
      card.updateTimeline();
    };

    it('shows nothing without battery_entity', () => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = makeHass({ state: '3', attributes: { unit_of_measurement: 'h' } });
      expect(card.content.querySelector('.battery-mark')).toBeNull();
      expect(card.content.querySelector('.chip-battery')).toBeNull();
    });

    it('draws a red line on the spiral at the moment the battery runs out', () => {
      withBattery();
      card.hass = makeHass({ state: '3', attributes: { unit_of_measurement: 'h' } });
      showDayOf(new Date(Date.now() + 3 * HOUR));
      expect(card.content.querySelector('.battery-mark line')).not.toBeNull();
      expect(card.content.querySelector('.chip-battery .chip-bar')).not.toBeNull();
      expect(card.content.querySelector('.legend-battery')).toBeNull();
    });

    it('glides the line to its new spot instead of jumping when the forecast changes', () => {
      const at = (h) => {
        const d = new Date(Date.now() + h * HOUR);
        return d.getHours() + d.getMinutes() / 60;
      };
      const [from, to] = [at(0.25), at(0.5)];
      if (to < from) return; // the half hour crosses midnight: the mark moves to another tab
      const frames = [];
      const { requestAnimationFrame: raf, cancelAnimationFrame: caf } = dom.window;
      dom.window.requestAnimationFrame = (cb) => frames.push(cb);
      dom.window.cancelAnimationFrame = () => {};
      const t0 = dom.window.performance.now();
      try {
        withBattery();
        card.hass = makeHass({ state: '0.25', attributes: { unit_of_measurement: 'h' } });
        showDayOf(new Date());
        expect(card._markHours).toBeCloseTo(from, 1); // first render: no animation
        card.hass = makeHass({ state: '0.5', attributes: { unit_of_measurement: 'h' } });
        expect(frames.length).toBe(1);
        expect(card._markHours).toBeCloseTo(from, 1); // still at the old spot
        frames.shift()(t0 + 600); // halfway
        expect(card._markHours).toBeGreaterThan(from + 0.01);
        expect(card._markHours).toBeLessThan(to - 0.01);
        frames.shift()(t0 + 5000); // past the end
        expect(card._markHours).toBeCloseTo(to, 1);
        const line = card.content.querySelector('.battery-mark line');
        expect(line.getAttribute('x1')).toBe(card.batteryMarkGeometry(card._markHours).x1);
      } finally {
        dom.window.requestAnimationFrame = raf;
        dom.window.cancelAnimationFrame = caf;
      }
    });

    it('puts the line only on the tab of the day the battery runs out', () => {
      withBattery();
      card.hass = makeHass({ state: '30', attributes: { unit_of_measurement: 'h' } }, 40);
      card._userPickedTab = true;
      card.selectedTab = 'today';
      card.updateTimeline();
      expect(card.content.querySelector('.battery-mark')).toBeNull(); // 30 h from now is never today
      expect(card.content.querySelector('.chip-battery')).not.toBeNull();
    });

    it('says the charge is enough when it lasts until power returns', () => {
      withBattery();
      card.hass = makeHass({ state: '3', attributes: { unit_of_measurement: 'h' } }, 2);
      const line = card.content.querySelector('.chip-battery');
      expect(line.classList.contains('ok')).toBe(true);
      expect(line.textContent).toContain('сяде о');
      expect(line.textContent).toContain('запас');
    });

    it('warns when the battery runs out before power returns', () => {
      withBattery();
      card.hass = makeHass({ state: '0.5', attributes: { unit_of_measurement: 'h' } }, 2);
      const line = card.content.querySelector('.chip-battery');
      expect(line.classList.contains('ok')).toBe(false);
      expect(line.textContent).toContain('сяде о');
      expect(line.textContent).toContain('не вистачає');
    });

    it('converts minutes, seconds and H:MM values to hours', () => {
      withBattery();
      card.hass = makeHass({ state: '90', attributes: { unit_of_measurement: 'min' } });
      expect(card.batteryHours()).toBeCloseTo(1.5);
      card.hass = makeHass({ state: '5400', attributes: { unit_of_measurement: 's' } });
      expect(card.batteryHours()).toBeCloseTo(1.5);
      card.hass = makeHass({ state: '1:30', attributes: {} });
      expect(card.batteryHours()).toBeCloseTo(1.5);
    });

    it('hides the battery when its entity is unavailable or missing', () => {
      withBattery();
      card.hass = makeHass({ state: 'unavailable', attributes: {} });
      expect(card.content.querySelector('.chip-battery')).toBeNull();
      card.hass = makeHass(null);
      expect(card.content.querySelector('.chip-battery')).toBeNull();
    });

    it('re-renders when only the battery entity changes', () => {
      withBattery();
      const hass = makeHass({ state: '3', attributes: { unit_of_measurement: 'h' } }, 2);
      card.hass = hass;
      expect(card.content.querySelector('.chip-battery').classList.contains('ok')).toBe(true);
      card.hass = { states: { ...hass.states, 'sensor.battery_runtime': { state: '0.5', attributes: { unit_of_measurement: 'h' } } } };
      expect(card.content.querySelector('.chip-battery').classList.contains('ok')).toBe(false);
    });
  });

  describe('Charge mark', () => {
    const HOUR = 3600000;
    const full = (state, attributes = { label: 'Time to full' }) => ({ state, attributes });
    // Power is on, next outage in `nextOffInHours`
    const makeHass = (extra, { nextOffInHours = 3, power = 'on' } = {}) => ({
      states: {
        'sensor.power_state': {
          ...mockHass.states['sensor.power_state'],
          state: power,
          attributes: {
            ...mockHass.states['sensor.power_state'].attributes,
            next_off: new Date(Date.now() + nextOffInHours * HOUR).toISOString(),
          },
        },
        ...extra,
      },
    });
    const config = (extra = {}) => card.setConfig({ entity: 'sensor.power_state', charge_entity: 'sensor.charge_time', ...extra });
    const forecast = (hass, nextOffIso = null, powerOn = true) => {
      card.hass = hass;
      return card.chargeForecast(new Date(), nextOffIso, powerOn);
    };
    const showDayOf = (date) => {
      card._userPickedTab = true;
      card.selectedTab = date.toDateString() === new Date().toDateString() ? 'today' : 'tomorrow';
      card.updateTimeline();
    };

    it('parses "0h 29m", "2h", "45m" and keeps the old formats', () => {
      config();
      expect(forecast(makeHass({ 'sensor.charge_time': full('0h 29m') })).hours).toBeCloseTo(29 / 60);
      expect(forecast(makeHass({ 'sensor.charge_time': full('2h') })).hours).toBeCloseTo(2);
      expect(forecast(makeHass({ 'sensor.charge_time': full('45m') })).hours).toBeCloseTo(0.75);
      expect(forecast(makeHass({ 'sensor.charge_time': full('1:30', {}) })).hours).toBeCloseTo(1.5);
      expect(forecast(makeHass({ 'sensor.charge_time': full('90', { unit_of_measurement: 'min' }) })).hours).toBeCloseTo(1.5);
    });

    it('accepts an ISO timestamp (device_class: timestamp) as the moment it is full', () => {
      config();
      const at = (h) => new Date(Date.now() + h * HOUR);
      const ts = { device_class: 'timestamp' };
      expect(forecast(makeHass({ 'sensor.charge_time': full(at(2).toISOString(), ts) })).hours).toBeCloseTo(2, 1);
      // an offset form, as HA prints it, and a space instead of "T"
      const offset = at(1.5).toISOString().replace('Z', '+00:00');
      expect(forecast(makeHass({ 'sensor.charge_time': full(offset, ts) })).hours).toBeCloseTo(1.5, 1);
      const local = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
        + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:00`;
      expect(forecast(makeHass({ 'sensor.charge_time': full(local(at(3)), {}) })).hours).toBeCloseTo(3, 0);
    });

    it('scales a timestamp to the target like a duration', () => {
      config({ charge_soc_entity: 'sensor.soc', charge_target: 80 });
      const f = forecast(makeHass({
        'sensor.charge_time': full(new Date(Date.now() + 2 * HOUR).toISOString(), { device_class: 'timestamp' }),
        'sensor.soc': { state: '50', attributes: {} },
      }));
      expect(f.hours).toBeCloseTo(1.2, 1);
    });

    it('has no forecast for a timestamp in the past or a date without a time', () => {
      config();
      const past = new Date(Date.now() - HOUR).toISOString();
      expect(forecast(makeHass({ 'sensor.charge_time': full(past, { device_class: 'timestamp' }) }))).toBeNull();
      expect(forecast(makeHass({ 'sensor.charge_time': full('2099-01-01', {}) }))).toBeNull();
    });

    it('accepts a timestamp for battery_entity too', () => {
      card.setConfig({ entity: 'sensor.power_state', battery_entity: 'sensor.battery_runtime' });
      card.hass = makeHass({ 'sensor.battery_runtime': { state: new Date(Date.now() + 1.5 * HOUR).toISOString(), attributes: { device_class: 'timestamp' } } });
      expect(card.batteryHours()).toBeCloseTo(1.5, 1);
    });

    it('scales the time to the target percent', () => {
      config({ charge_soc_entity: 'sensor.soc', charge_target: 80 });
      const f = forecast(makeHass({ 'sensor.charge_time': full('2h'), 'sensor.soc': { state: '50', attributes: {} } }));
      expect(f.target).toBe(80);
      expect(f.hours).toBeCloseTo(1.2, 2); // 2 h × (80 − 50) / (100 − 50)
    });

    it('reads the target from an entity', () => {
      config({ charge_soc_entity: 'sensor.soc', charge_target: 'input_number.target' });
      const f = forecast(makeHass({
        'sensor.charge_time': full('2h'),
        'sensor.soc': { state: '50', attributes: {} },
        'input_number.target': { state: '90', attributes: {} },
      }));
      expect(f.target).toBe(90);
      expect(f.hours).toBeCloseTo(1.6, 2);
    });

    it('treats an invalid or missing target as 100', () => {
      const states = { 'sensor.charge_time': full('2h'), 'sensor.soc': { state: '50', attributes: {} } };
      [undefined, 'abc', 150, -5, 0, 'input_number.gone'].forEach((charge_target) => {
        config({ charge_soc_entity: 'sensor.soc', charge_target });
        const f = forecast(makeHass(states));
        expect(f.target).toBe(100);
        expect(f.hours).toBeCloseTo(2);
      });
      config({ charge_soc_entity: 'sensor.soc', charge_target: 'input_number.t' });
      const f = forecast(makeHass({ ...states, 'input_number.t': { state: 'unavailable', attributes: {} } }));
      expect(f.target).toBe(100);
    });

    it('ignores a target below 100 when there is no usable soc', () => {
      config({ charge_target: 80 });
      expect(forecast(makeHass({ 'sensor.charge_time': full('2h') })).hours).toBeCloseTo(2);
      config({ charge_soc_entity: 'sensor.soc', charge_target: 80 });
      expect(forecast(makeHass({ 'sensor.charge_time': full('2h'), 'sensor.soc': { state: 'unavailable', attributes: {} } })).hours).toBeCloseTo(2);
    });

    it('has no forecast when it is discharging, empty, unavailable or already at the target', () => {
      config();
      expect(forecast(makeHass({ 'sensor.charge_time': full('0h 29m', { label: 'Time to empty' }) }))).toBeNull();
      expect(forecast(makeHass({ 'sensor.charge_time': full('0h 0m') }))).toBeNull();
      expect(forecast(makeHass({ 'sensor.charge_time': full('unavailable', {}) }))).toBeNull();
      expect(forecast(makeHass({}))).toBeNull();
      config({ charge_soc_entity: 'sensor.soc', charge_target: 80 });
      expect(forecast(makeHass({ 'sensor.charge_time': full('1h'), 'sensor.soc': { state: '85', attributes: {} } }))).toBeNull();
    });

    it('compares the end of charging with the next power-off only while the power is on', () => {
      config();
      const states = { 'sensor.charge_time': full('1h') };
      const off = new Date(Date.now() + 3 * HOUR).toISOString();
      expect(forecast(makeHass(states), off, true).ok).toBe(true);
      expect(forecast(makeHass({ 'sensor.charge_time': full('4h') }), off, true).ok).toBe(false);
      expect(forecast(makeHass(states), off, false).ok).toBeNull();
      expect(forecast(makeHass(states), null, true).ok).toBeNull();
    });

    it('shows nothing without charge_entity', () => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = makeHass({ 'sensor.charge_time': full('1h') });
      expect(card.content.querySelector('.charge-mark')).toBeNull();
      expect(card.content.querySelector('.chip-charge')).toBeNull();
      expect(card.content.querySelector('.status-chips')).toBeNull();
    });

    it('draws a blue line at the charge-complete time and a legend item', () => {
      config();
      card.hass = makeHass({ 'sensor.charge_time': full('1h') });
      showDayOf(new Date(Date.now() + HOUR));
      expect(card.content.querySelector('.charge-mark line')).not.toBeNull();
      expect(card.content.querySelector('.charge-mark line[stroke="#1e88e5"]')).not.toBeNull();
      expect(card.content.querySelector('.chip-charge .chip-bar')).not.toBeNull();
      expect(card.content.querySelector('.legend-charge')).toBeNull();
    });

    it('puts the line only on the tab of the day the charge ends', () => {
      config();
      // Always ends around noon tomorrow: a fixed 30 h reaches the day after when run in the evening
      const noon = new Date();
      noon.setDate(noon.getDate() + 1);
      noon.setHours(12, 0, 0, 0);
      const hours = Math.round((noon - Date.now()) / HOUR);
      card.hass = makeHass({ 'sensor.charge_time': full(`${hours}h`) }, { nextOffInHours: hours + 10 });
      card._userPickedTab = true;
      card.selectedTab = 'today';
      card.updateTimeline();
      expect(card.content.querySelector('.charge-mark')).toBeNull(); // tomorrow, never today
      expect(card.content.querySelector('.chip-charge')).not.toBeNull();
      expect(card.content.querySelector('.chip-charge').textContent).toContain('завтра');
    });

    it('says it fits when charging ends before the next outage', () => {
      config();
      card.hass = makeHass({ 'sensor.charge_time': full('1h') }, { nextOffInHours: 3 }); // state: "on"
      const line = card.content.querySelector('.chip-charge');
      expect(line.classList.contains('ok')).toBe(true);
      expect(line.textContent).toContain('100% о');
      expect(line.textContent).toContain('запас');
    });

    it('warns when charging ends after the next outage', () => {
      config();
      card.hass = makeHass({ 'sensor.charge_time': full('4h') }, { nextOffInHours: 3, power: 'Power ON' });
      const line = card.content.querySelector('.chip-charge');
      expect(line.classList.contains('short')).toBe(true);
      expect(line.classList.contains('ok')).toBe(false);
    });

    it('shows no comparison while the power is off', () => {
      config();
      card.hass = makeHass({ 'sensor.charge_time': full('1h') }, { power: 'Power OFF' });
      const line = card.content.querySelector('.chip-charge');
      expect(line).not.toBeNull();
      expect(line.classList.contains('ok')).toBe(false);
      expect(line.classList.contains('short')).toBe(false);
      expect(line.textContent).not.toContain('запас');
      expect(line.textContent).not.toContain('не вистачає');
    });

    it('names the scaled target in the line', () => {
      config({ charge_soc_entity: 'sensor.soc', charge_target: 80 });
      card.hass = makeHass({ 'sensor.charge_time': full('2h'), 'sensor.soc': { state: '50', attributes: {} } });
      expect(card.content.querySelector('.chip-charge').textContent).toContain('80% о');
    });

    it('hides everything while the sensor reports discharging', () => {
      config();
      card.hass = makeHass({ 'sensor.charge_time': full('0h 29m', { label: 'Time to empty' }) });
      expect(card.content.querySelector('.charge-mark')).toBeNull();
      expect(card.content.querySelector('.chip-charge')).toBeNull();
    });

    it('re-renders when only the charge, soc or target entity changes', () => {
      config({ charge_soc_entity: 'sensor.soc', charge_target: 'input_number.target' });
      const states = {
        'sensor.charge_time': full('2h'),
        'sensor.soc': { state: '50', attributes: {} },
        'input_number.target': { state: '80', attributes: {} },
      };
      const hass = makeHass(states, { nextOffInHours: 3 });
      card.hass = hass;
      expect(card.content.querySelector('.chip-charge').textContent).toContain('80% о');
      card.hass = { states: { ...hass.states, 'input_number.target': { state: '90', attributes: {} } } };
      expect(card.content.querySelector('.chip-charge').textContent).toContain('90% о');
      card.hass = { states: { ...hass.states, 'sensor.soc': { state: '60', attributes: {} } } };
      expect(card.content.querySelector('.chip-charge').textContent).toContain('80% о');
      card.hass = { states: { ...hass.states, 'sensor.charge_time': full('5h') } };
      expect(card.content.querySelector('.chip-charge').classList.contains('short')).toBe(true);
    });

    it('can show the red and the blue line together', () => {
      card.setConfig({ entity: 'sensor.power_state', battery_entity: 'sensor.battery_runtime', charge_entity: 'sensor.charge_time' });
      card.hass = makeHass({
        'sensor.battery_runtime': { state: '1', attributes: { unit_of_measurement: 'h' } },
        'sensor.charge_time': full('0h 30m'),
      });
      showDayOf(new Date());
      expect(card.content.querySelector('.chip-battery')).not.toBeNull();
      expect(card.content.querySelector('.chip-charge')).not.toBeNull();
    });
  });

  describe('Status chips', () => {
    const HOUR = 3600000;
    const makeHass = (extra, { nextOffInHours = 3, nextOnInHours = 5 } = {}) => ({
      states: {
        'sensor.power_state': {
          ...mockHass.states['sensor.power_state'],
          state: 'on',
          attributes: {
            ...mockHass.states['sensor.power_state'].attributes,
            next_off: new Date(Date.now() + nextOffInHours * HOUR).toISOString(),
            next_on: new Date(Date.now() + nextOnInHours * HOUR).toISOString(),
          },
        },
        ...extra,
      },
    });
    const full = (state) => ({ state, attributes: { label: 'Time to full' } });
    const charging = () => card.setConfig({ entity: 'sensor.power_state', charge_entity: 'sensor.charge_time' });

    it('shows no chips when there is no battery or charge option: the centre says it all', () => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = makeHass({});
      expect(card.content.querySelector('.status-chips')).toBeNull();
      expect(card.content.querySelector('.center-state').textContent).toBe('Світло є');
    });

    it('does not repeat a plain outage of the schedule in a chip or a line', () => {
      charging();
      card.hass = makeHass({ 'sensor.charge_time': full('1h') });
      expect(card.content.querySelector('.next-line')).toBeNull();
      expect(card.content.querySelector('.chip-next')).toBeNull();
      expect(card.content.querySelector('.chip-charge')).not.toBeNull();
      expect(card.content.querySelector('.legend')).toBeNull();
    });

    it('shows the margin in hours and minutes when charging ends before the outage', () => {
      charging();
      card.hass = makeHass({ 'sensor.charge_time': full('1h') }, { nextOffInHours: 3 });
      expect(card.content.querySelector('.chip-charge').textContent).toContain('запас 2 год');
      card.hass = makeHass({ 'sensor.charge_time': full('1h') }, { nextOffInHours: 1.5 });
      expect(card.content.querySelector('.chip-charge').textContent).toContain('запас 30 хв');
      card.hass = makeHass({ 'sensor.charge_time': full('1h') }, { nextOffInHours: 2.5 });
      expect(card.content.querySelector('.chip-charge').textContent).toContain('запас 1 год 30 хв');
    });

    it('shows the shortfall when charging ends after the outage', () => {
      charging();
      card.hass = makeHass({ 'sensor.charge_time': full('4h') }, { nextOffInHours: 3 });
      const chip = card.content.querySelector('.chip-charge');
      expect(chip.classList.contains('short')).toBe(true);
      expect(chip.textContent).toContain('не вистачає 1 год');
    });

    it('shows how much the battery lacks until the power returns, and when it is plenty', () => {
      card.setConfig({ entity: 'sensor.power_state', battery_entity: 'sensor.battery_runtime' });
      const rt = (h) => ({ 'sensor.battery_runtime': { state: String(h), attributes: { unit_of_measurement: 'h' } } });
      card.hass = makeHass(rt(2), { nextOnInHours: 5 });
      expect(card.content.querySelector('.chip-battery').textContent).toContain('не вистачає 3 год');
      card.hass = makeHass(rt(30), { nextOnInHours: 5 });
      expect(card.content.querySelector('.chip-battery').textContent).toContain('понад добу');
    });

    it('shows both the charge and the battery chip together', () => {
      card.setConfig({ entity: 'sensor.power_state', battery_entity: 'sensor.battery_runtime', charge_entity: 'sensor.charge_time' });
      card.hass = makeHass({
        'sensor.battery_runtime': { state: '1', attributes: { unit_of_measurement: 'h' } },
        'sensor.charge_time': full('0h 30m'),
      });
      expect(card.content.querySelectorAll('.status-chips .chip').length).toBe(2);
    });
  });

  describe('Actual power sensor', () => {
    const HOUR = 3600000;
    const WHOLE_DAY = [{ start: 0, end: 24 }];
    const config = (extra = {}) => card.setConfig({ entity: 'sensor.power_state', power_entity: 'binary_sensor.grid', ...extra });
    const makeHass = ({ grid, since = new Date().toISOString(), outageNow = false, nextOff = 3, nextOn = 5, extra = {}, attrs = {} }) => ({
      states: {
        'sensor.power_state': {
          ...mockHass.states['sensor.power_state'],
          state: outageNow ? 'Power OFF' : 'Power ON',
          attributes: {
            ...mockHass.states['sensor.power_state'].attributes,
            poweroff_periods_today: outageNow ? WHOLE_DAY : [],
            poweroff_periods_tomorrow: [],
            next_off: new Date(Date.now() + nextOff * HOUR).toISOString(),
            next_on: new Date(Date.now() + nextOn * HOUR).toISOString(),
            ...attrs,
          },
        },
        ...(grid === undefined ? {} : {
          'binary_sensor.grid': { state: grid, last_changed: since, attributes: {} },
        }),
        ...extra,
      },
    });
    const text = (selector) => card.content.querySelector(selector).textContent.replace(/\s+/g, ' ').trim();
    // The parts of the spiral painted by the power sensor: their colour and length in minutes
    const painted = () => [...card.content.querySelectorAll('.spiral-segment[data-live]')];
    const paintedMinutes = () => painted().reduce((sum, el) => sum + Number(el.dataset.live), 0);
    const paintedColors = () => [...new Set(painted().map((el) => el.style.fill))];
    const PINK = 'rgb(255 182 193)';
    const TURQUOISE = 'rgb(64 224 208)';
    // `minutes` ago, but not before today's midnight: how long today's part of the outage is
    const ago = (minutes) => {
      const now = new Date();
      const length = Math.min(minutes, now.getHours() * 60 + now.getMinutes());
      return { since: new Date(now.getTime() - length * 60000).toISOString(), length };
    };
    const battery = { 'sensor.battery_runtime': { state: '6', attributes: { unit_of_measurement: 'h' } } };

    it('says the power is off when the schedule says it should be on', () => {
      config();
      card.hass = makeHass({ grid: 'off' });
      expect(text('.next-line')).toMatch(/^Світла немає з \d{2}:\d{2} · за графіком світло є$/);
    });

    it('does not promise a margin while the return time is unknown', () => {
      config({ battery_entity: 'sensor.battery_runtime' });
      card.hass = makeHass({ grid: 'off', extra: battery });
      expect(text('.chip-next')).toContain('Світла немає з');
      expect(text('.chip-next')).toContain('За графіком світло є');
      const chip = card.content.querySelector('.chip-battery');
      expect(chip.textContent).toContain('сяде о');
      expect(chip.textContent).toContain('коли увімкнуть, невідомо');
      expect(chip.textContent).not.toMatch(/запас|не вистачає/);
      expect(chip.classList.contains('ok')).toBe(false);
    });

    it('does not claim a schedule when there is none for today', () => {
      config();
      card.hass = makeHass({ grid: 'off', attrs: { today_known: false, next_off: null, next_on: null } });
      expect(text('.next-line')).toMatch(/^Світла немає з \d{2}:\d{2} · графіка на сьогодні немає$/);
    });

    it('says the power is on during a scheduled outage that did not happen', () => {
      config();
      card.hass = makeHass({ grid: 'on', outageNow: true, nextOff: 6, nextOn: 2 });
      expect(text('.next-line')).toMatch(/^Світло є · за графіком відключення до (завтра )?\d{2}:\d{2}$/);
    });

    it('keeps the usual return time during a scheduled outage', () => {
      config({ battery_entity: 'sensor.battery_runtime' });
      card.hass = makeHass({ grid: 'off', outageNow: true, nextOff: 6, nextOn: 2, extra: battery });
      expect(text('.center-state')).toBe('Світла немає');
      expect(card.content.querySelector('.chip-next')).toBeNull(); // the centre and the outlined interval say it
      expect(text('.chip-battery')).toContain('запас 4 год');
    });

    it('does not show a return time that has already passed while the power is on', () => {
      config();
      card.hass = makeHass({ grid: 'on', nextOff: 3, nextOn: -0.02 });
      expect(text('.center-state')).toBe('Світло є');
    });

    it('treats the power as back for the charge chip', () => {
      config({ charge_entity: 'sensor.charge_time' });
      const charge = { 'sensor.charge_time': { state: '1h', attributes: {} } };
      card.hass = makeHass({ grid: 'on', outageNow: true, nextOff: 3, extra: charge });
      expect(text('.chip-charge')).toContain('запас 2 год');
      card.hass = makeHass({ grid: 'off', extra: charge });
      expect(text('.chip-charge')).toContain('зарядка');
    });

    it.each(['unavailable', 'unknown', undefined])('follows the schedule when the sensor is %s', (grid) => {
      config();
      card.hass = makeHass({ grid, since: ago(45).since });
      expect(text('.center-state')).toBe('Світло є');
      expect(painted()).toHaveLength(0);
    });

    it('re-renders as soon as the sensor changes', () => {
      config();
      const hass = makeHass({ grid: 'on' });
      card.hass = hass;
      expect(text('.center-state')).toBe('Світло є');
      const grid = { state: 'off', last_changed: new Date().toISOString(), attributes: {} };
      card.hass = { states: { ...hass.states, 'binary_sensor.grid': grid } };
      expect(text('.next-line')).toContain('Світла немає');
    });

    it('ignores the sensor while another queue is shown', () => {
      config();
      const hass = makeHass({ grid: 'off', since: ago(45).since });
      hass.states['select.poweroff_view_queue'] = {
        entity_id: 'select.poweroff_view_queue',
        state: '1.1',
        attributes: { ...hass.states['sensor.power_state'].attributes, queue: '1.1', home_queue: '1.1' },
      };
      viewOther('2.1', { next_off: new Date(Date.now() + 3600000).toISOString() });
      card.hass = hass;
      expect(text('.center-state')).toBe('Світло є');
      expect(painted()).toHaveLength(0);
    });

    it('paints the spiral only from the moment the power changed until now, minute by minute', () => {
      config();
      const { since, length } = ago(47);
      card.hass = makeHass({ grid: 'off', since });
      expect(paintedMinutes()).toBe(length);
      expect(paintedColors()).toEqual(length ? [PINK] : []);
    });

    it('paints turquoise over a scheduled outage that did not happen', () => {
      config();
      const { since, length } = ago(20);
      card.hass = makeHass({ grid: 'on', since, outageNow: true });
      expect(paintedMinutes()).toBe(length);
      expect(paintedColors()).toEqual(length ? [TURQUOISE] : []);
    });

    it('paints from midnight when the power changed on an earlier day', () => {
      config();
      card.hass = makeHass({ grid: 'off', since: new Date(Date.now() - 48 * HOUR).toISOString() });
      const now = new Date();
      expect(paintedMinutes()).toBe(now.getHours() * 60 + now.getMinutes());
    });

    describe('history of the day', () => {
      // The card's clock is fixed at 18:30 on 2026-12-14
      const at = (h, m = 0, s = 0) => new Date(2026, 11, 14, h, m, s);
      const row = (state, date) => ({ s: state, lu: date.getTime() / 1000 });
      const settle = () => new Promise((done) => setTimeout(done, 0));
      let realDate;

      beforeEach(() => {
        realDate = dom.window.Date;
        const now = at(18, 30).getTime();
        dom.window.Date = class extends realDate {
          constructor(...args) { super(...(args.length ? args : [now])); }

          static now() { return now; }
        };
        config();
      });
      afterEach(() => { dom.window.Date = realDate; });

      const hassWith = (grid, since, callWS) => ({
        ...makeHass({
          grid,
          since: since.toISOString(),
          attrs: { next_off: at(20).toISOString(), next_on: at(22, 30).toISOString() },
        }),
        callWS,
      });
      const show = async (rows, grid, since) => {
        const callWS = vi.fn().mockResolvedValue({ 'binary_sensor.grid': rows });
        card.hass = hassWith(grid, since, callWS);
        await settle();
        return callWS;
      };

      it('asks the recorder for today', async () => {
        const callWS = await show([], 'on', at(9));
        expect(callWS).toHaveBeenCalledWith({
          type: 'history/history_during_period',
          start_time: at(0).toISOString(),
          entity_ids: ['binary_sensor.grid'],
          minimal_response: true,
          no_attributes: true,
        });
      });

      it('keeps a finished outage on the spiral after the power is back', async () => {
        await show([row('on', at(0)), row('off', at(9, 10)), row('on', at(9, 40))], 'on', at(9, 40));
        expect(paintedMinutes()).toBe(30);
        expect(paintedColors()).toEqual([PINK]);
        expect(text('.center-state')).toBe('Світло є');
      });

      it('shows earlier outages together with the current one', async () => {
        await show([row('on', at(0)), row('off', at(9, 10)), row('on', at(9, 40)), row('off', at(18, 8))], 'off', at(18, 8));
        expect(paintedMinutes()).toBe(30 + 22);
        expect(text('.next-line')).toContain('Світла немає з 18:08');
      });

      it('does not let a short drop-out of the sensor restart the outage', async () => {
        const rows = [row('on', at(0)), row('off', at(18)), row('unavailable', at(18, 20)), row('off', at(18, 20, 1))];
        await show(rows, 'off', at(18, 20, 1));
        expect(paintedMinutes()).toBe(30);
        expect(text('.next-line')).toContain('Світла немає з 18:00');
      });

      it('leaves a long unknown stretch as scheduled', async () => {
        const rows = [row('on', at(0)), row('off', at(10)), row('unavailable', at(10, 10)), row('on', at(11))];
        await show(rows, 'on', at(11));
        expect(paintedMinutes()).toBe(10);
      });

      it('gives no start time for an outage that began before today', async () => {
        const rows = [row('off', at(0)), row('unavailable', at(12)), row('off', at(12, 1))];
        await show(rows, 'off', at(12, 1));
        expect(paintedMinutes()).toBe(18 * 60 + 30);
        expect(text('.next-line')).toMatch(/^Світла немає · /);
      });

      it('keeps the past outages while the sensor is unavailable', async () => {
        await show([row('on', at(0)), row('off', at(9)), row('on', at(10))], 'unavailable', at(18));
        expect(paintedMinutes()).toBe(60);
      });

      it('asks again only when the sensor changes', async () => {
        const callWS = vi.fn().mockResolvedValue({});
        const hass = hassWith('on', at(9), callWS);
        card.hass = hass;
        card.hass = { ...hass, states: { ...hass.states } };
        expect(callWS).toHaveBeenCalledTimes(1);
        card.hass = hassWith('off', at(18, 8), callWS);
        expect(callWS).toHaveBeenCalledTimes(2);
        await settle();
      });

      it('paints the current state alone when there is no history', async () => {
        card.hass = hassWith('off', at(18, 8), vi.fn().mockRejectedValue(new Error('no recorder')));
        await settle();
        expect(paintedMinutes()).toBe(22);
      });

      describe('power that stayed on through a scheduled outage', () => {
        const showWith = async (periods, rows, grid, since) => {
          card.hass = {
            ...makeHass({
              grid,
              since: since.toISOString(),
              attrs: { poweroff_periods_today: periods, next_off: at(20).toISOString(), next_on: at(22, 30).toISOString() },
            }),
            callWS: vi.fn().mockResolvedValue({ 'binary_sensor.grid': rows }),
          };
          await settle();
        };
        const keptOnMinutes = () => painted()
          .filter((el) => el.style.fill === TURQUOISE)
          .reduce((sum, el) => sum + Number(el.dataset.live), 0);

        it('paints it turquoise, so the scheduled outage is still told apart from planned power', async () => {
          // Off by the schedule 17:00-20:00: the power stayed on until 18:10, then went off as planned
          await showWith([{ start: 17, end: 20 }], [row('on', at(0)), row('off', at(18, 10))], 'off', at(18, 10));
          expect(keptOnMinutes()).toBe(70);
          expect(paintedColors()).toEqual([TURQUOISE]);
        });

        it('names the colour in the key, not under the ring', async () => {
          await showWith([{ start: 17, end: 20 }], [row('on', at(0))], 'on', at(0));
          expect(text('.key-kept-on')).toBe('Не вимкнули, хоч за графіком мали');
          expect(card.content.querySelector('.key-kept-on .key-colour').getAttribute('style')).toContain(TURQUOISE);
          expect(card.content.querySelector('.legend')).toBeNull();
        });

        it('paints pink when the power only went off against the schedule', async () => {
          await showWith([{ start: 20, end: 22.5 }], [row('on', at(0)), row('off', at(9, 10)), row('on', at(9, 40))], 'on', at(9, 40));
          expect(paintedColors()).toEqual([PINK]);
        });

        it('does not show the colour on tomorrow', async () => {
          await showWith([{ start: 17, end: 20 }], [row('on', at(0))], 'on', at(0));
          card.tomorrowButton.click();
          expect(painted()).toHaveLength(0);
        });
      });
    });

    it('keeps tomorrow as scheduled', () => {
      config();
      card.hass = makeHass({ grid: 'off', since: ago(45).since });
      card.tomorrowButton.click();
      expect(painted()).toHaveLength(0);
    });
  });

  describe('Emergency outage', () => {
    // The card's clock is fixed at 19:30 on 2026-12-14; hours past 23 roll over to the next day
    const at = (h, m = 0) => new Date(2026, 11, 14, h, m);
    const iso = (h, m = 0) => at(h, m).toISOString();
    let realDate;

    beforeEach(() => {
      realDate = dom.window.Date;
      const now = at(19, 30).getTime();
      dom.window.Date = class extends realDate {
        constructor(...args) { super(...(args.length ? args : [now])); }

        static now() { return now; }
      };
    });
    afterEach(() => { dom.window.Date = realDate; });

    const config = (extra = {}) => card.setConfig({ entity: 'sensor.power_state', power_entity: 'binary_sensor.grid', ...extra });
    const accident = (extra = {}) => ({
      emergency_start: iso(18, 1), emergency_end: iso(22, 9), emergency_return: iso(22, 9), ...extra,
    });
    const makeHass = ({ emergency = accident(), grid = 'off', since = at(18, 4), extra = {}, attrs = {} } = {}) => ({
      states: {
        'sensor.power_state': {
          ...mockHass.states['sensor.power_state'],
          state: 'Power ON',
          attributes: {
            ...mockHass.states['sensor.power_state'].attributes,
            poweroff_periods_today: [],
            poweroff_periods_tomorrow: [],
            next_off: iso(23, 30),
            next_on: iso(25),
            ...attrs,
            ...emergency,
          },
        },
        'binary_sensor.grid': { state: grid, last_changed: since.toISOString(), attributes: {} },
        ...extra,
      },
    });
    const viewSelect = (state) => ({
      'select.poweroff_view_queue': {
        entity_id: 'select.poweroff_view_queue',
        state,
        // The view queue never carries the emergency attributes: they are on the home sensor only
        attributes: { poweroff_periods_today: [], poweroff_periods_tomorrow: [], queue: state, home_queue: '1.1' },
      },
    });
    const battery = (hours) => ({ 'sensor.battery_runtime': { state: String(hours), attributes: { unit_of_measurement: 'h' } } });
    const hatch = () => [...card.content.querySelectorAll('.emergency-hatch')];
    // [from, to] of the hatched stretch in minutes from midnight; the pieces must follow each other without gaps
    const hatched = () => {
      const pieces = hatch().map((el) => [Number(el.dataset.from), Number(el.dataset.to)]);
      if (!pieces.length) return null;
      pieces.slice(1).forEach((piece, i) => expect(piece[0]).toBe(pieces[i][1]));
      return [pieces[0][0], pieces[pieces.length - 1][1]];
    };
    const text = (selector) => card.content.querySelector(selector).textContent.replace(/\s+/g, ' ').trim();
    /** What the card says without opening the key, which always names the hatch. */
    const shown = () => {
      const copy = card.content.cloneNode(true);
      copy.querySelectorAll('.key-tooltip').forEach((el) => el.remove());
      return copy.textContent.toLowerCase();
    };
    const chip = () => [text('.chip-next b'), text('.chip-next small')];

    it('hatches the accident from the moment the power went off to the expected end', () => {
      config();
      card.hass = makeHass();
      expect(hatched()).toEqual([18 * 60 + 4, 22 * 60 + 9]);
      // Half-hour arcs, like the segments: 18:04-18:30, seven whole slots, 22:00-22:09
      expect(hatch()).toHaveLength(9);
      const pattern = card.content.querySelector('pattern');
      expect(hatch().every((el) => el.getAttribute('style').includes(`url(#${pattern.id})`))).toBe(true);
      expect([...pattern.querySelectorAll('rect')].map((r) => [r.getAttribute('width'), r.getAttribute('fill')]))
        .toEqual([['9', 'rgb(255 182 193)'], ['4', '#c62f45']]);
    });

    it('names an accident in the line under the ring, without a legend', () => {
      config();
      card.hass = makeHass();
      expect(card.content.querySelector('.legend')).toBeNull();
      expect(shown()).toContain('аварія');
    });

    it('calls an outage registered under the schedule "Довше за графік", not "Аварія"', () => {
      config();
      card.hass = makeHass({ emergency: accident({ emergency_scheduled: true }) });
      expect(shown()).toContain('довше за графік');
      expect(shown()).not.toContain('аварія');
    });

    it('draws the hatch above the segments and below the hour labels and the battery mark', () => {
      config({ battery_entity: 'sensor.battery_runtime' });
      card.hass = makeHass({ extra: battery(1) });
      const nodes = [...card.content.querySelectorAll('.spiral-chart > g > *')];
      const indexes = (selector) => nodes.map((n, i) => (n.matches(selector) ? i : -1)).filter((i) => i >= 0);
      expect(Math.min(...indexes('.emergency-hatch'))).toBeGreaterThan(Math.max(...indexes('.spiral-segment')));
      expect(Math.max(...indexes('.emergency-hatch'))).toBeLessThan(Math.min(...indexes('.spiral-hour-label')));
      expect(Math.max(...indexes('.spiral-hour-label'))).toBeLessThan(indexes('.battery-mark')[0]);
    });

    it('widens the hatch of the current half hour like its segment', () => {
      config();
      card.hass = makeHass();
      // Distance of a path's first point from the centre is its inner radius
      const radius = (from) => {
        const d = hatch().find((el) => Number(el.dataset.from) === from).getAttribute('d');
        return Math.hypot(...d.match(/M\s*(-?[\d.e-]+),(-?[\d.e-]+)/).slice(1).map(Number));
      };
      const plain = (from) => 35 + (from / 30) * 2.3 + 45;
      expect(radius(19 * 60)).toBeCloseTo(plain(19 * 60), 5);
      expect(radius(19 * 60 + 30)).toBeCloseTo(plain(19 * 60 + 30) - 2.5, 5);
    });

    it.each([
      ['the sensor says the power is on', { grid: 'on' }],
      ['the attributes are null', { emergency: { emergency_start: null, emergency_end: null, emergency_return: null } }],
      ['there are no attributes', { emergency: {} }],
    ])('shows nothing when %s', (_, options) => {
      config();
      card.hass = makeHass(options);
      expect(hatch()).toHaveLength(0);
      expect(card.content.querySelector('pattern')).toBeNull();
      expect(shown()).not.toContain('аварія');
    });

    it('shows nothing while another queue is viewed', () => {
      config();
      viewOther('2.1');
      card.hass = makeHass({ extra: viewSelect('1.1') });
      expect(hatch()).toHaveLength(0);
      expect(shown()).not.toContain('аварія');
    });

    it('reads the accident from the home sensor when the queue switcher shows the home queue', () => {
      config();
      card.hass = makeHass({ extra: viewSelect('1.1') });
      expect(hatched()).toEqual([18 * 60 + 4, 22 * 60 + 9]);
      expect(text('.next-line')).toContain('Увімкнуть о 22:09');
    });

    it.each(['unavailable', 'unknown'])('starts at the accident time when the sensor is %s', (grid) => {
      config();
      card.hass = makeHass({ grid });
      expect(hatched()).toEqual([18 * 60 + 1, 22 * 60 + 9]);
      expect(text('.next-line')).toContain('світла немає з 18:01');
    });

    it('works without a power sensor in the card', () => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = makeHass();
      expect(hatched()).toEqual([18 * 60 + 1, 22 * 60 + 9]);
    });

    it.each([
      ['overdue', { emergency_end: iso(19), emergency_return: null }],
      ['unknown', { emergency_end: null, emergency_return: null }],
    ])('hatches up to now when the end is %s', (_, extra) => {
      config();
      card.hass = makeHass({ emergency: accident(extra) });
      expect(hatched()).toEqual([18 * 60 + 4, 19 * 60 + 30]);
    });

    it.each([
      ['the return is the end of the accident', {}, 'Увімкнуть о 22:09', 'Аварія, світла немає з 18:04'],
      ['a scheduled outage follows', { emergency_return: iso(22, 30) }, 'Увімкнуть о 22:30', 'Аварія до 22:09, далі графік'],
      ['the promised time has passed', { emergency_end: iso(19), emergency_return: null }, 'Світла немає з 18:04', 'Аварія, обіцяли о 19:00'],
      ['the return in the attributes has just passed', { emergency_end: iso(19, 29), emergency_return: iso(19, 29) }, 'Світла немає з 18:04', 'Аварія, обіцяли о 19:29'],
      ['there is no estimate', { emergency_end: null, emergency_return: null }, 'Світла немає з 18:04', 'Аварія, час увімкнення невідомий'],
      ['an outage under the schedule ran longer', { emergency_scheduled: true }, 'Увімкнуть о 22:09', 'Довше за графік, світла немає з 18:04'],
      ['it ran longer and a scheduled outage follows', { emergency_scheduled: true, emergency_return: iso(22, 30) }, 'Увімкнуть о 22:30', 'Продовжили до 22:09, далі графік'],
      ['it ran longer and the promised time has passed', { emergency_scheduled: true, emergency_end: iso(19), emergency_return: null }, 'Світла немає з 18:04', 'Довше за графік, обіцяли о 19:00'],
      ['it ran longer with no estimate', { emergency_scheduled: true, emergency_end: null, emergency_return: null }, 'Світла немає з 18:04', 'Довше за графік, час увімкнення невідомий'],
    ])('says it in the next line and the first chip when %s', (_, extra, value, label) => {
      config();
      const hass = makeHass({ emergency: accident(extra) });
      card.hass = hass;
      expect(text('.next-line')).toBe(`${value} · ${label.charAt(0).toLowerCase()}${label.slice(1)}`);
      config({ battery_entity: 'sensor.battery_runtime' });
      card.hass = makeHass({ emergency: accident(extra), extra: battery(1) });
      expect(chip()).toEqual([value, label]);
    });

    it('counts the battery reserve against the return from the accident, not the schedule', () => {
      config({ battery_entity: 'sensor.battery_runtime' });
      const emergency = accident({ emergency_return: iso(22, 30) });
      card.hass = makeHass({ emergency, extra: battery(1) });
      expect(text('.chip-battery small')).toBe('не вистачає 2 год');
      card.hass = makeHass({ emergency, extra: battery(4) });
      expect(text('.chip-battery small')).toBe('запас 1 год');
    });

    it('does not promise a margin against the schedule while the accident has no return time', () => {
      config({ battery_entity: 'sensor.battery_runtime' });
      card.hass = makeHass({
        grid: 'unavailable',
        emergency: accident({ emergency_end: null, emergency_return: null }),
        extra: battery(8),
      });
      expect(text('.chip-battery small')).toBe('коли увімкнуть, невідомо');
    });

    it('does not treat the power as on for the charge chip while the accident is shown', () => {
      config({ charge_entity: 'sensor.charge_time' });
      card.hass = makeHass({ grid: 'unavailable', extra: { 'sensor.charge_time': { state: '1h', attributes: {} } } });
      expect(text('.chip-charge small')).toBe('зарядка');
    });

    it('gives the date for an accident older than yesterday', () => {
      config();
      card.hass = makeHass({ since: at(-25), emergency: accident({ emergency_start: iso(-25, 10) }) });
      expect(text('.next-line')).toContain('світла немає з 12.12 23:10');
    });

    it('does not switch to tomorrow by itself while an accident is shown, but keeps a tab the user picked', () => {
      config();
      const attrs = { poweroff_periods_tomorrow: [{ start: 5, end: 10 }] };
      // Today is over, so without an accident the card moves on to tomorrow...
      card.hass = makeHass({ emergency: {}, attrs });
      expect(card.selectedTab).toBe('tomorrow');
      // ...and comes back as soon as one is shown
      card.hass = makeHass({ attrs });
      expect(card.selectedTab).toBe('today');
      expect(hatch().length).toBeGreaterThan(0);
      card.tomorrowButton.click();
      card.hass = makeHass({ attrs });
      expect(card.selectedTab).toBe('tomorrow');
    });

    it('splits an accident over midnight between the two tabs', () => {
      config();
      card.hass = makeHass({ emergency: accident({ emergency_end: iso(25, 30), emergency_return: iso(25, 30) }) });
      expect(hatched()).toEqual([18 * 60 + 4, 24 * 60]);
      expect(text('.next-line')).toContain('Увімкнуть о завтра 01:30');
      card.tomorrowButton.click();
      expect(hatched()).toEqual([0, 90]);
      expect(shown()).toContain('аварія');
    });

    it('hatches from midnight and says "вчора" for an accident that began yesterday', () => {
      config();
      card.hass = makeHass({ since: at(-1), emergency: accident({ emergency_start: iso(-1, 10) }) });
      expect(hatched()).toEqual([0, 22 * 60 + 9]);
      expect(text('.next-line')).toContain('світла немає з вчора 23:10');
    });

    it('shows the text of poe.pl.ua as it is, escaped', () => {
      config();
      const message = 'зареєстрована перерва <b>внаслідок</b> застосування графіку';
      card.hass = makeHass({ emergency: accident({ emergency_message: message }) });
      expect(text('.poe-tooltip')).toBe(`Полтаваобленерго: ${message}`);
      expect(card.content.querySelector('.poe-tooltip b')).toBeNull();
    });

    it.each([
      ['the next line', {}, '.next-line .poe-more'],
      ['the first chip', { battery_entity: 'sensor.battery_runtime' }, 'button.chip-next.poe-more'],
    ])('keeps that text in a popup, opened and closed by a tap on %s', (_, extra, selector) => {
      config(extra);
      card.hass = makeHass({ emergency: accident({ emergency_message: 'перерва' }), extra: battery(1) });
      const open = () => card.content.querySelector('.poe-wrap').classList.contains('open');
      const button = () => card.content.querySelector(selector);
      expect(open()).toBe(false);
      expect(button().getAttribute('aria-describedby')).toBe(card.content.querySelector('.poe-tooltip').id);
      button().click();
      expect(open()).toBe(true);
      expect(button().getAttribute('aria-expanded')).toBe('true');
      button().click();
      expect(open()).toBe(false);
    });

    it('starts closed again at the next outage', () => {
      config();
      const emergency = accident({ emergency_message: 'перерва' });
      card.hass = makeHass({ emergency });
      card.content.querySelector('.poe-more').click();
      card.hass = makeHass({ grid: 'on', emergency: {} });
      card.hass = makeHass({ emergency });
      expect(card.content.querySelector('.poe-wrap').classList.contains('open')).toBe(false);
    });

    it.each([
      ['there is no text', { emergency: accident({ emergency_message: null }) }],
      ['the power is back', { grid: 'on', emergency: accident({ emergency_message: 'перерва' }) }],
    ])('shows no text of poe.pl.ua when %s', (_, options) => {
      config();
      card.hass = makeHass(options);
      expect(card.content.querySelector('.poe-tooltip')).toBeNull();
    });

    describe('a record that was not updated when the schedule was cut short', () => {
      const outdated = (extra = {}) => accident({
        emergency_scheduled: true,
        emergency_schedule_end: iso(19),
        emergency_message: 'зареєстрована перерва',
        ...extra,
      });

      it('gives its time as the latest one and says why', () => {
        config();
        card.hass = makeHass({ emergency: outdated() });
        expect(text('.next-line .poe-more')).toBe('Увімкнуть до 22:09 · довше за графік, можуть і раніше');
        expect(text('.poe-tooltip')).toBe(
          'Полтаваобленерго: зареєстрована перерва За графіком відключення було до 19:00. Обленерго часто оновлює цей запис із запізненням, тож час може бути неточним.',
        );
      });

      it('says the same when a scheduled outage covers that time', () => {
        config();
        card.hass = makeHass({ emergency: outdated({ emergency_return: iso(22, 30) }) });
        expect(text('.next-line .poe-more')).toBe('Увімкнуть до 22:30 · довше за графік, можуть і раніше');
      });

      it('hatches only up to now', () => {
        config();
        card.hass = makeHass({ emergency: outdated() });
        expect(hatched()).toEqual([18 * 60 + 4, 19 * 60 + 30]);
      });

      it('no longer doubts the time once it has passed', () => {
        config();
        card.hass = makeHass({ emergency: outdated({ emergency_end: iso(19, 20), emergency_return: null }) });
        expect(text('.next-line .poe-more')).toBe('Світла немає з 18:04 · довше за графік, обіцяли о 19:20');
      });
    });

    describe('switching after a scheduled outage', () => {
      // The clock is 19:30; the outage was cut short to 19:15, so the switching lasts until 19:45
      const switching = { poweroff_periods_today: [{ start: 18, end: 19 }], switching_until: iso(19, 45) };

      it('says until when the power should return instead of calling it off against the schedule', () => {
        config();
        card.hass = makeHass({ emergency: {}, attrs: switching });
        expect(text('.next-line')).toBe('Увімкнуть до 19:45 · йде перемикання, світла немає з 18:04');
        config({ battery_entity: 'sensor.battery_runtime' });
        card.hass = makeHass({ emergency: {}, attrs: switching, extra: battery(1) });
        expect(chip()).toEqual(['Увімкнуть до 19:45', 'Йде перемикання, світла немає з 18:04']);
        expect(text('.chip-battery small')).toBe('запас 45 хв');
      });

      it('needs no fresh attributes: they may still be from before the end of the outage', () => {
        config({ battery_entity: 'sensor.battery_runtime' });
        // Polled at 18:58, the outage ended at 19:00 and the clock is 19:30
        const polled = { ...switching, next_off: iso(23, 30), next_on: iso(19) };
        card.hass = makeHass({ emergency: {}, attrs: polled, extra: battery(1) });
        expect(chip()).toEqual(['Увімкнуть до 19:45', 'Йде перемикання, світла немає з 18:04']);
        expect(text('.chip-battery small')).toBe('запас 45 хв');
      });

      it('says nothing about switching while the scheduled outage lasts', () => {
        config();
        const attrs = { poweroff_periods_today: [{ start: 18, end: 20 }], next_on: iso(20), switching_until: iso(20, 30) };
        card.hass = makeHass({ emergency: {}, attrs });
        expect(text('.center-state')).toBe('Світла немає');
        expect(text('.center-sub')).toMatch(/^ще /);
        expect(card.content.querySelector('.next-line')).toBeNull();
      });

      it('returns to "За графіком світло є" once the switching time is over', () => {
        config();
        card.hass = makeHass({ emergency: {}, attrs: { ...switching, switching_until: iso(19, 30) } });
        expect(text('.next-line')).toBe('Світла немає з 18:04 · за графіком світло є');
      });

      it('says nothing about switching when the power is back', () => {
        config();
        card.hass = makeHass({ grid: 'on', since: at(19, 20), emergency: {}, attrs: switching });
        expect(text('.center-state')).toBe('Світло є');
      });

      it('leaves an accident that is already known on the card', () => {
        config();
        card.hass = makeHass({ attrs: switching });
        expect(text('.next-line')).toContain('Увімкнуть о 22:09');
      });

      it('does not move on to tomorrow while the power has not returned', () => {
        config();
        const attrs = { ...switching, poweroff_periods_tomorrow: [{ start: 5, end: 10 }] };
        card.hass = makeHass({ emergency: {}, attrs });
        expect(card.selectedTab).toBe('today');
        card.hass = makeHass({ grid: 'on', since: at(19, 20), emergency: {}, attrs });
        expect(card.selectedTab).toBe('tomorrow');
      });
    });

    it('gives every card its own hatch pattern', () => {
      config();
      card.hass = makeHass();
      const other = dom.window.document.createElement('poweroff-timeline-card');
      dom.window.document.body.appendChild(other);
      other.setConfig({ entity: 'sensor.power_state' });
      other.hass = makeHass();
      const id = (c) => c.content.querySelector('pattern').id;
      expect(id(other)).not.toBe(id(card));
      other.remove();
    });
  });

  describe('Visual editor', () => {
    const Card = () => dom.window.customElements.get('poweroff-timeline-card');
    const withSelect = () => ({
      states: {
        ...mockHass.states,
        'select.poweroff_view_queue': {
          entity_id: 'select.poweroff_view_queue',
          state: '1.1',
          attributes: { ...mockHass.states['sensor.power_state'].attributes, home_queue: '1.1' },
        },
      },
    });

    it('describes the options for the built-in form editor', () => {
      const form = Card().getConfigForm();
      expect(form.schema.map((f) => f.name)).toEqual([
        'entity', 'show_queue_switcher', 'queue_entity', 'battery_entity',
        'charge_entity', 'charge_soc_entity', 'charge_target', 'power_entity', 'auto_tomorrow', 'palette',
      ]);
      expect(form.schema[0].required).toBe(true);
      expect(form.schema[0].selector.entity.filter).toEqual({ integration: 'poltava_poweroff', domain: 'sensor' });
      expect(form.computeLabel({ name: 'battery_entity' })).toBe('Час роботи акумулятора');
      expect(form.computeHelper({ name: 'battery_entity' })).toContain('червону лінію');
      expect(form.computeLabel({ name: 'charge_entity' })).toBe('Час до повного заряду');
      expect(form.computeLabel({ name: 'charge_soc_entity' })).toBe('Сенсор заряду, %');
      expect(form.computeLabel({ name: 'charge_target' })).toBe('Заряджати до, %');
      expect(form.computeHelper({ name: 'charge_entity' })).toContain('синю лінію');
      expect(form.computeHelper({ name: 'charge_target' })).toContain('100');
      expect(form.computeLabel({ name: 'power_entity' })).toBe('Наявність світла');
    });

    it('refuses the visual editor for the old queue_entity: false', () => {
      const { assertConfig } = Card().getConfigForm();
      expect(() => assertConfig({ entity: 'sensor.power_state', queue_entity: false })).toThrow('show_queue_switcher');
      expect(() => assertConfig({ entity: 'sensor.power_state' })).not.toThrow();
    });

    it('suggests the integration sensor in the card picker', () => {
      expect(Card().getStubConfig(mockHass)).toEqual({ entity: 'sensor.power_state' });
      expect(Card().getStubConfig({ states: {} })).toEqual({ entity: 'sensor.power_state' });
    });

    it('hides the queue switcher with show_queue_switcher: false', () => {
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = withSelect();
      expect(card.queueChip.hidden).toBe(false);
      card.setConfig({ entity: 'sensor.power_state', show_queue_switcher: false });
      expect(card.queueChip.hidden).toBe(true); // redrawn right away, as in the editor preview
    });

    it('keeps the switcher when queue_entity is set explicitly', () => {
      card.setConfig({ entity: 'sensor.power_state', queue_entity: 'select.poweroff_view_queue' });
      card.hass = withSelect();
      expect(card.queueChip.hidden).toBe(false);
    });

    it('does not switch to tomorrow by itself with auto_tomorrow: false', () => {
      const hass = {
        states: {
          'sensor.power_state': {
            ...mockHass.states['sensor.power_state'],
            attributes: { ...mockHass.states['sensor.power_state'].attributes, poweroff_periods_today: [] },
          },
        },
      };
      card.setConfig({ entity: 'sensor.power_state' });
      card.hass = hass;
      expect(card.selectedTab).toBe('tomorrow');
      card.setConfig({ entity: 'sensor.power_state', auto_tomorrow: false });
      card.hass = hass;
      expect(card.selectedTab).toBe('today');
    });
  });
});
