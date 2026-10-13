import type { Screenshot } from './browser/headless-browser.js';
import { LAYOUT_SLOTS, type Canvas, type Layout, type PostDesign } from './post-image.schemas.js';

/**
 * The fixed templates a design renders through. Pure: a design and its
 * screenshots in, one self-contained HTML page out (screenshots inlined as
 * data URIs; the only network request is the font). Every string from the
 * model is escaped.
 */

export interface ResolvedDesign {
  layout: Layout;
  shots: Screenshot[];
}

/**
 * Fits the model's choice to the screenshots that exist: each slot gets the
 * named shot when its kind fits, else the first unused shot of the right kind.
 * A layout whose slots cannot be filled falls back to a simpler one, and to
 * "statement" when there are no shots at all.
 */
export function resolveDesign(design: Pick<PostDesign, 'layout' | 'screenshots'>, shots: readonly Screenshot[]): ResolvedDesign {
  const order: Layout[] = [design.layout, 'browser_and_phone', 'browser_hero', 'phone_hero', 'screens_stack', 'statement'];
  for (const layout of order) {
    const filled = fillSlots(layout, design.screenshots, shots);
    if (filled) return { layout, shots: filled };
  }
  return { layout: 'statement', shots: [] };
}

function fillSlots(layout: Layout, picks: readonly number[], shots: readonly Screenshot[]): Screenshot[] | null {
  const slots = LAYOUT_SLOTS[layout];
  if (layout === 'statement') return [];
  const used = new Set<number>();
  const chosen: Screenshot[] = [];
  const wanted = picks.map((pick) => pick - 1).filter((index) => index >= 0 && index < shots.length);
  for (const [position, kind] of slots.entries()) {
    const fits = (index: number) => !used.has(index) && (kind === null || shots[index].kind === kind);
    let index = wanted.find(fits);
    if (index === undefined) index = shots.findIndex((_, candidate) => fits(candidate));
    if (index === undefined || index < 0) {
      // A stack needs two cards at least; the third is optional.
      if (layout === 'screens_stack' && position >= 2) break;
      return null;
    }
    used.add(index);
    chosen.push(shots[index]);
  }
  return chosen;
}

// ── Colour ──────────────────────────────────────────────────────────────────

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

export function contrastRatio(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** The colour as given when it reads on every background stop, else near-white or near-black, whichever reads better. */
export function readableOn(color: string, backgrounds: readonly string[], minimum = 4.5): string {
  if (backgrounds.every((background) => contrastRatio(color, background) >= minimum)) return color;
  const worst = (candidate: string) => Math.min(...backgrounds.map((background) => contrastRatio(candidate, background)));
  return worst('#FFFFFF') >= worst('#111111') ? '#FFFFFF' : '#111111';
}

// ── HTML ────────────────────────────────────────────────────────────────────

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A Google Fonts family name, or null when the brand's font is not a plain name. */
function fontFamilyName(font: string | null | undefined): string | null {
  const name = font?.trim();
  return name && /^[A-Za-z0-9 ]{2,40}$/.test(name) ? name : null;
}

function dataUri(shot: Screenshot): string {
  return `data:image/jpeg;base64,${shot.bytes.toString('base64')}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function headlineSize(headline: string, layout: Layout): number {
  const length = headline.length;
  if (layout === 'statement') return length <= 24 ? 132 : length <= 44 ? 108 : 88;
  return length <= 24 ? 92 : length <= 44 ? 78 : 64;
}

function browserFrame(shot: Screenshot, className: string): string {
  return `<div class="browser ${className}">
  <div class="browser-bar"><span></span><span></span><span></span><div class="browser-url">${escapeHtml(hostOf(shot.url))}</div></div>
  <img src="${dataUri(shot)}" alt="">
</div>`;
}

function phoneFrame(shot: Screenshot, className: string): string {
  return `<div class="phone ${className}"><div class="phone-notch"></div><img src="${dataUri(shot)}" alt=""></div>`;
}

function card(shot: Screenshot, className: string): string {
  return shot.kind === 'mobile' ? phoneFrame(shot, className) : browserFrame(shot, className);
}

function visual(resolved: ResolvedDesign, landscape: boolean): string {
  const [first, second, third] = resolved.shots;
  switch (resolved.layout) {
    case 'browser_hero':
      return `<div class="visual">${browserFrame(first, 'hero-browser')}</div>`;
    case 'phone_hero':
      return `<div class="visual">${phoneFrame(first, landscape ? 'hero-phone side' : 'hero-phone')}</div>`;
    case 'browser_and_phone':
      return `<div class="visual">${browserFrame(first, 'duo-browser')}${phoneFrame(second, 'duo-phone')}</div>`;
    case 'screens_stack':
      return `<div class="visual stack">${[first, second, third]
        .filter((shot): shot is Screenshot => Boolean(shot))
        .map((shot, index, all) => card(shot, `stack-card stack-${all.length}-${index}`))
        .join('')}</div>`;
    case 'statement':
      return '';
  }
}

export function buildPostHtml(input: {
  canvas: Canvas;
  design: PostDesign;
  resolved: ResolvedDesign;
  fontFamily?: string | null;
}): string {
  const { canvas, design, resolved } = input;
  const { width: W, height: H } = canvas;
  const landscape = W > H;
  // Every size below is designed on a 1080-wide canvas.
  const s = W / 1080;
  const px = (value: number) => `${Math.round(value * s)}px`;

  const { background, backgroundEnd, accent } = design.palette;
  const text = readableOn(design.palette.text, [background, backgroundEnd]);
  const onAccent = readableOn(text, [accent]);
  const family = fontFamilyName(input.fontFamily);
  const fontStack = `${family ? `'${family}', ` : ''}'Inter', -apple-system, 'Helvetica Neue', Arial, sans-serif`;
  const fontLink = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family ?? 'Inter')}:wght@500;700;800&family=Inter:wght@500;700;800&display=block`;
  const statement = resolved.layout === 'statement';
  const sideBySide = landscape && resolved.layout === 'phone_hero';

  const copy = `<div class="copy">
  ${design.eyebrow ? `<div class="eyebrow">${escapeHtml(design.eyebrow)}</div>` : ''}
  <h1>${escapeHtml(design.headline)}</h1>
  ${design.subtext ? `<p class="subtext">${escapeHtml(design.subtext)}</p>` : ''}
  ${design.cta ? `<div class="cta">${escapeHtml(design.cta)}</div>` : ''}
</div>`;

  return `<!doctype html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="${fontLink}">
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { width: ${W}px; height: ${H}px; overflow: hidden; }
body {
  font-family: ${fontStack};
  color: ${text};
  background: linear-gradient(160deg, ${background} 0%, ${backgroundEnd} 100%);
  position: relative;
  display: flex;
  flex-direction: ${sideBySide ? 'row' : 'column'};
  ${statement ? 'justify-content: center;' : ''}
  -webkit-font-smoothing: antialiased;
}
body::before {
  content: ''; position: absolute; width: ${px(900)}; height: ${px(900)}; border-radius: 50%;
  right: ${px(-300)}; top: ${px(-300)};
  background: radial-gradient(circle, ${accent}55 0%, ${accent}00 70%);
}
.copy { position: relative; z-index: 2; padding: ${px(statement ? 96 : 80)} ${px(80)} ${px(statement ? 96 : 40)}; ${sideBySide ? 'width: 52%; align-self: center;' : ''} }
.eyebrow {
  display: inline-block; font-size: ${px(26)}; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase;
  color: ${accent}; margin-bottom: ${px(28)};
}
h1 {
  font-size: ${px(headlineSize(design.headline, resolved.layout))}; font-weight: 800; line-height: 1.04;
  letter-spacing: -0.025em; text-wrap: balance;
}
.subtext { margin-top: ${px(28)}; font-size: ${px(statement ? 40 : 34)}; font-weight: 500; line-height: 1.3; opacity: 0.86; max-width: ${px(900)}; }
.cta {
  display: inline-block; margin-top: ${px(36)}; padding: ${px(18)} ${px(36)}; border-radius: 999px;
  background: ${accent}; color: ${onAccent}; font-size: ${px(30)}; font-weight: 700;
}
${statement ? `.copy::before { content: ''; display: block; width: ${px(120)}; height: ${px(12)}; border-radius: ${px(6)}; background: ${accent}; margin-bottom: ${px(48)}; }` : ''}
.visual { position: relative; flex: 1; z-index: 1; }
.browser {
  position: absolute; background: #fff; border-radius: ${px(22)}; overflow: hidden;
  box-shadow: 0 ${px(40)} ${px(90)} rgba(0,0,0,0.35);
}
.browser-bar { height: ${px(54)}; background: #f1f1f3; display: flex; align-items: center; padding: 0 ${px(22)}; gap: ${px(12)}; }
.browser-bar span { width: ${px(16)}; height: ${px(16)}; border-radius: 50%; background: #d4d4d8; }
.browser-bar span:nth-child(1) { background: #ff5f57; } .browser-bar span:nth-child(2) { background: #febc2e; } .browser-bar span:nth-child(3) { background: #28c840; }
.browser-url { margin-left: ${px(18)}; flex: 1; height: ${px(32)}; border-radius: ${px(16)}; background: #fff; color: #555; font-size: ${px(20)}; display: flex; align-items: center; padding: 0 ${px(18)}; font-family: -apple-system, 'Helvetica Neue', Arial, sans-serif; }
.browser img { display: block; width: 100%; height: calc(100% - ${px(54)}); object-fit: cover; object-position: top; }
.phone {
  position: absolute; background: #0b0b0c; border-radius: ${px(64)}; padding: ${px(16)};
  box-shadow: 0 ${px(40)} ${px(90)} rgba(0,0,0,0.4);
}
.phone img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top; border-radius: ${px(50)}; }
.phone-notch { position: absolute; top: ${px(30)}; left: 50%; transform: translateX(-50%); width: ${px(110)}; height: ${px(30)}; border-radius: ${px(15)}; background: #0b0b0c; z-index: 2; }
.hero-browser { left: 6%; right: 6%; top: ${px(10)}; bottom: ${px(-80)}; }
.hero-phone { left: 50%; transform: translateX(-50%); top: ${px(10)}; width: ${px(470)}; bottom: ${px(-140)}; }
.hero-phone.side { left: auto; right: ${px(60)}; transform: none; top: ${px(80)}; width: ${px(420)}; bottom: ${px(-100)}; }
.duo-browser { left: 6%; right: 16%; top: ${px(10)}; bottom: ${px(-60)}; }
.duo-phone { right: 5%; width: ${px(300)}; height: ${px(620)}; bottom: ${px(-60)}; border-radius: ${px(48)}; padding: ${px(12)}; }
.duo-phone img { border-radius: ${px(38)}; }
.stack-card { width: 74%; height: ${px(560)}; left: 13%; }
.stack-card.phone { width: ${px(300)}; height: ${px(620)}; left: calc(50% - ${px(150)}); }
.stack-2-0 { top: ${px(10)}; transform: rotate(-5deg) translateX(-8%); }
.stack-2-1 { top: ${px(120)}; transform: rotate(4deg) translateX(8%); z-index: 2; }
.stack-3-0 { top: ${px(0)}; transform: rotate(-7deg) translateX(-12%); }
.stack-3-1 { top: ${px(70)}; transform: rotate(0deg); z-index: 2; }
.stack-3-2 { top: ${px(150)}; transform: rotate(7deg) translateX(12%); z-index: 3; }
</style></head>
<body>
${copy}
${visual(resolved, landscape)}
</body></html>`;
}
