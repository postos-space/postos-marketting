import { Logger } from '@nestjs/common';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { HostGuard, UnsafeUrlError } from '../url-safety.js';
import {
  SiteCaptureError,
  type CaptureOptions,
  type HeadlessBrowser,
  type RenderOptions,
  type Screenshot,
  type SiteCapture,
} from './headless-browser.js';

export interface PlaywrightBrowserOptions {
  /** A Chrome/Chromium binary; blank uses Playwright's own Chromium. */
  executablePath: string;
  navigationTimeoutMs: number;
}

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const SHOT_QUALITY = 80;
/** Lazy-loaded sections and entrance animations get this long after a scroll. */
const SETTLE_MS = 600;
const MAX_TEXT = 4000;

/** Cookie and consent banners would cover the shots. */
const HIDE_BANNERS_CSS = `
[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i],
[aria-label*="cookie" i], #onetrust-banner-sdk, #onetrust-consent-sdk, .cc-window,
#CybotCookiebotDialog, [id^="usercentrics"], #intercom-container, .intercom-lightweight-app,
#hubspot-messages-iframe-container, .crisp-client, #tidio-chat
{ display: none !important; visibility: hidden !important; }`;

/** Fonts are the only thing a design may load from the network. */
const RENDER_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);

interface PageFacts {
  title: string;
  description: string;
  headings: string[];
  text: string;
  links: string[];
  height: number;
}

/**
 * Chromium through playwright-core. A browser is launched per request and
 * always closed, so a hung page never outlives its request. Every request the
 * page makes — the link, its redirects, its subresources — goes through the
 * host guard, which refuses anything that resolves to a private address.
 */
export class PlaywrightBrowser implements HeadlessBrowser {
  private readonly logger = new Logger(PlaywrightBrowser.name);

  constructor(private readonly options: PlaywrightBrowserOptions) {}

  async capture(url: URL, options: CaptureOptions): Promise<SiteCapture> {
    const guard = new HostGuard();
    if (!(await guard.allows(url.hostname))) {
      throw new UnsafeUrlError('that host is not on the public internet');
    }

    const browser = await this.launch();
    try {
      const desktop = await this.guardedContext(browser, guard, {
        viewport: DESKTOP,
        deviceScaleFactor: 1,
      });
      const page = await desktop.newPage();
      await this.open(page, url.toString());

      const facts = await readFacts(page);
      const finalUrl = page.url();
      const shots: Screenshot[] = [];
      const max = Math.max(1, Math.min(5, options.maxScreenshots));

      shots.push(await this.shot(page, 'desktop', 'Home, top of the page'));

      // The phone view comes second: a phone mockup is one of the strongest layouts.
      if (shots.length < max) {
        const mobile = await this.guardedContext(browser, guard, {
          viewport: MOBILE,
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const phone = await mobile.newPage();
          await this.open(phone, finalUrl);
          shots.push(await this.shot(phone, 'mobile', 'Home on a phone'));
        } catch (error) {
          this.logger.warn(`Phone view failed: ${safeErrorMessage(error)}`);
        } finally {
          await mobile.close().catch(() => undefined);
        }
      }

      // Further down the first page, one screen at a time.
      for (let screen = 1; shots.length < max - 1 && (screen + 1) * DESKTOP.height <= facts.height; screen++) {
        await page.evaluate(`window.scrollTo(0, ${screen * DESKTOP.height})`);
        await page.waitForTimeout(SETTLE_MS);
        shots.push(await this.shot(page, 'desktop', `Home, section ${screen + 1}`));
        if (screen >= 2) break;
      }

      // One more page from the site's own navigation.
      const next = pickInternalLink(facts.links, finalUrl);
      if (next && shots.length < max) {
        try {
          await this.open(page, next);
          const title = (await page.title()).trim().slice(0, 80);
          const name = title && title !== facts.title.slice(0, 80) ? title : new URL(next).pathname;
          shots.push(await this.shot(page, 'desktop', `${name}, top of the page`));
        } catch (error) {
          this.logger.warn(`Second page failed: ${safeErrorMessage(error)}`);
        }
      }

      return {
        url: finalUrl,
        title: facts.title,
        description: facts.description,
        headings: facts.headings,
        text: facts.text,
        screenshots: shots,
      };
    } catch (error) {
      if (error instanceof UnsafeUrlError || error instanceof SiteCaptureError) throw error;
      throw new SiteCaptureError(`could not open ${url.hostname}: ${safeErrorMessage(error)}`);
    } finally {
      await browser.close().catch(() => undefined);
    }
  }

  async renderHtml(html: string, options: RenderOptions): Promise<Buffer> {
    const browser = await this.launch();
    try {
      const context = await browser.newContext({
        viewport: { width: options.width, height: options.height },
        deviceScaleFactor: 1,
        javaScriptEnabled: false,
      });
      await context.route('**/*', (route) => {
        const target = route.request().url();
        if (target.startsWith('data:')) return route.continue();
        try {
          if (RENDER_HOSTS.has(new URL(target).hostname)) return route.continue();
        } catch {
          // An unparsable URL is refused below.
        }
        return route.abort('blockedbyclient');
      });
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: 'load', timeout: this.options.navigationTimeoutMs });
      await page.evaluate('document.fonts.ready.then(() => true)').catch(() => undefined);
      return await page.screenshot({
        type: 'jpeg',
        quality: options.quality,
        clip: { x: 0, y: 0, width: options.width, height: options.height },
      });
    } finally {
      await browser.close().catch(() => undefined);
    }
  }

  private launch(): Promise<Browser> {
    return chromium.launch({
      headless: true,
      ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
      args: ['--disable-dev-shm-usage', '--no-first-run', '--disable-extensions'],
    });
  }

  private async guardedContext(
    browser: Browser,
    guard: HostGuard,
    options: Parameters<Browser['newContext']>[0],
  ): Promise<BrowserContext> {
    const context = await browser.newContext({
      ...options,
      acceptDownloads: false,
      serviceWorkers: 'block',
    });
    await context.route('**/*', async (route) => {
      const target = route.request().url();
      if (target.startsWith('data:') || target.startsWith('blob:')) return route.continue();
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        return route.abort('blockedbyclient');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return route.abort('blockedbyclient');
      return (await guard.allows(parsed.hostname)) ? route.continue() : route.abort('blockedbyclient');
    });
    return context;
  }

  private async open(page: Page, url: string): Promise<void> {
    const response = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: this.options.navigationTimeoutMs,
    });
    if (response && response.status() >= 400) {
      throw new SiteCaptureError(`${new URL(url).hostname} answered ${response.status()}`);
    }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    await page.addStyleTag({ content: HIDE_BANNERS_CSS }).catch(() => undefined);
    await page.waitForTimeout(SETTLE_MS);
  }

  private async shot(page: Page, kind: Screenshot['kind'], label: string): Promise<Screenshot> {
    const viewport = page.viewportSize() ?? DESKTOP;
    const bytes = await page.screenshot({ type: 'jpeg', quality: SHOT_QUALITY });
    const scale = kind === 'mobile' ? 2 : 1;
    return {
      kind,
      label,
      url: page.url(),
      bytes,
      width: viewport.width * scale,
      height: viewport.height * scale,
    };
  }
}

/** Runs in the page, so it is a string: this project compiles without the DOM types. */
const READ_FACTS = `(() => {
  const clean = (value) => (value || '').replace(/\\s+/g, ' ').trim();
  const meta = (selector) => clean(document.querySelector(selector)?.getAttribute('content'));
  const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
    .map((element) => clean(element.textContent).slice(0, 120))
    .filter(Boolean)
    .slice(0, 15);
  const links = Array.from(document.querySelectorAll('header a[href], nav a[href], a[href]'))
    .map((anchor) => anchor.href)
    .slice(0, 200);
  return {
    title: clean(document.title).slice(0, 200),
    description: (meta('meta[name="description"]') || meta('meta[property="og:description"]')).slice(0, 300),
    headings,
    text: clean(document.body ? document.body.innerText : '').slice(0, ${MAX_TEXT}),
    links,
    height: document.documentElement.scrollHeight,
  };
})()`;

async function readFacts(page: Page): Promise<PageFacts> {
  return (await page.evaluate(READ_FACTS));
}

/** The first same-site page in the navigation that is not the page itself (no anchors, files or auth pages). */
export function pickInternalLink(links: readonly string[], current: string): string | null {
  let base: URL;
  try {
    base = new URL(current);
  } catch {
    return null;
  }
  const here = base.pathname.replace(/\/+$/, '') || '/';
  for (const link of links) {
    let url: URL;
    try {
      url = new URL(link, base);
    } catch {
      continue;
    }
    if (url.origin !== base.origin) continue;
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path === here || path === '/') continue;
    if (/\.(pdf|zip|png|jpe?g|gif|svg|webp|mp4|mov|dmg|exe)$/i.test(path)) continue;
    if (/(login|log-in|signin|sign-in|signup|sign-up|register|logout|cart|checkout|account|privacy|terms|cookie)/i.test(path)) {
      continue;
    }
    url.hash = '';
    return url.toString();
  }
  return null;
}
