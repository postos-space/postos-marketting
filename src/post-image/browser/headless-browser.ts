/**
 * The headless browser the post-image flow needs: screenshots of a public site,
 * and an HTML design rendered to a JPEG. Behind an interface so tests never
 * start Chromium.
 */

export type ScreenshotKind = 'desktop' | 'mobile';

export interface Screenshot {
  kind: ScreenshotKind;
  /** What the shot shows, e.g. "Home, top" — the designer reads it. */
  label: string;
  url: string;
  /** JPEG bytes. */
  bytes: Buffer;
  width: number;
  height: number;
}

export interface SiteCapture {
  /** The page the browser ended on, after redirects. */
  url: string;
  title: string;
  description: string;
  headings: string[];
  /** Visible text of the first page, trimmed. */
  text: string;
  screenshots: Screenshot[];
}

export interface CaptureOptions {
  /** 3–5: the hero, more of the page, the phone view, one more page. */
  maxScreenshots: number;
}

export interface RenderOptions {
  width: number;
  height: number;
  /** JPEG quality, 1–100. */
  quality: number;
}

export interface HeadlessBrowser {
  capture(url: URL, options: CaptureOptions): Promise<SiteCapture>;
  renderHtml(html: string, options: RenderOptions): Promise<Buffer>;
}

export const HEADLESS_BROWSER = Symbol('HEADLESS_BROWSER');

/** The site could not be opened or shot; the message is safe to show the user. */
export class SiteCaptureError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SiteCaptureError';
  }
}
