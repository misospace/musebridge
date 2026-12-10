import { MAX_LISTING_DESCRIPTION_LENGTH } from './domain.js';

export const MARKETPLACE_EXTRACT_LIMITS = {
  maxCards: 60,
  maxCardTextLength: 600,
  maxImages: 8,
  maxHrefs: 12,
  maxAriaLabels: 8,
  maxAncestorLevels: 8
} as const;

export interface ExtractedListingCard {
  itemHref: string;
  hrefs: string[];
  text: string;
  ariaLabels: string[];
  imageUrls: string[];
  headingText: string | null;
  timeDateTime: string | null;
  timeText: string | null;
  profileHref: string | null;
}

export interface ExtractedMarketplaceSignals {
  hasLoginForm: boolean;
  hasCheckpoint: boolean;
  hasCaptcha: boolean;
  /**
   * Whether matched captcha evidence includes something actually rendered: a visible captcha
   * structural element or a visible challenge phrase ("I'm not a robot", "verify you are a
   * human"). On Marketplace the bare word "captcha" in page text is arbitrary feed content, so
   * it never counts as visible evidence. A dormant widget or passing text keeps the page out of
   * `captcha` (issue #168), mirroring the probe's visibility gate in `classifyFacebookSession`
   * (#148). Absent only on hand-built legacy snapshots, where the conservative captcha verdict is
   * kept.
   */
  captchaVisible?: boolean;
  hasRateLimitNotice: boolean;
  hasNoResultsNotice: boolean;
}

export interface ExtractedMarketplacePage {
  url: string;
  signals: ExtractedMarketplaceSignals;
  cards: ExtractedListingCard[];
  /**
   * The number of deduplicated listing card roots the scan observed, before the `maxCards` cap
   * sliced `cards`. When it exceeds `cards.length`, the scan cap dropped listing cards, which the
   * search coverage reports as truncation (#277). A count only — never card content.
   */
  observedCardRoots?: number;
  /** Structural evidence only; never provider text, attributes, or identifiers. */
  diagnostics?: MarketplaceExtractionDiagnostics;
}

export interface MarketplaceExtractionDiagnostics {
  documentReadyComplete: boolean;
  hasMainLandmark: boolean;
  itemAnchorCount: number;
  pageTextChars: number;
  pageTextTruncated: boolean;
  unfilteredTextTruncated: boolean;
  unfilteredHasNoResultsNotice: boolean;
  visibleBodyHasNoResults: boolean;
  visibleMainHasNoResults: boolean;
  englishLocale: boolean;
  radius500Matched: boolean;
}

export interface ExtractMarketplaceOptions {
  itemPath: string;
  limits: Omit<typeof MARKETPLACE_EXTRACT_LIMITS, 'maxCards'> & { maxCards: number };
}

export function extractMarketplacePage(options: ExtractMarketplaceOptions): ExtractedMarketplacePage {
  const itemPath = options.itemPath;
  const limits = options.limits;
  const boundedLimit = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const maxCards = boundedLimit(limits.maxCards);
  const maxCardTextLength = boundedLimit(limits.maxCardTextLength);
  const maxImages = boundedLimit(limits.maxImages);
  const maxHrefs = boundedLimit(limits.maxHrefs);
  const maxAriaLabels = boundedLimit(limits.maxAriaLabels);
  const maxAncestorLevels = boundedLimit(limits.maxAncestorLevels);
  const boundedHref = (value: string): string => value.slice(0, 2048);
  const escapedItemPath = itemPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const itemIdPattern = new RegExp(`${escapedItemPath}(\\d{5,20})(?=\\/|$)`);
  const normalisedLines = (element: Element): string => {
    const innerText = (element as HTMLElement).innerText;
    const raw = typeof innerText === 'string' && innerText.length > 0 ? innerText : (element.textContent ?? '');
    return raw.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  };
  const itemIdFromHref = (href: string): string | null => {
    let pathname: string;
    try {
      const baseUrl = /^https?:\/\//i.test(location.href) ? location.href : 'https://www.facebook.com/';
      pathname = new URL(href, baseUrl).pathname;
    } catch {
      return null;
    }
    const match = pathname.match(itemIdPattern);
    return match?.[1] ?? null;
  };
  const itemIdCounts = new WeakMap<Element, number>();
  const distinctItemIds = (element: Element): number => {
    const cached = itemIdCounts.get(element);
    if (cached !== undefined) return cached;

    const ids = new Set<string>();
    if (element.matches('a[href]')) {
      const ownId = itemIdFromHref((element as HTMLAnchorElement).href);
      if (ownId) ids.add(ownId);
    }
    for (const anchor of element.querySelectorAll('a[href]')) {
      const id = itemIdFromHref((anchor as HTMLAnchorElement).href);
      if (id) ids.add(id);
    }
    itemIdCounts.set(element, ids.size);
    return ids.size;
  };

  // Card policy: take the highest bounded ancestor containing one distinct item id, then deduplicate roots in document order.
  const cardRoots: Element[] = [];
  const seenRoots = new Set<Element>();
  const anchors = document.querySelectorAll('a[href]');
  for (const anchor of anchors) {
    if (!itemIdFromHref((anchor as HTMLAnchorElement).href)) continue;
    let current: Element | null = anchor;
    let selected: Element = anchor;
    let belongsToKnownRoot = false;
    for (let level = 0; level < maxAncestorLevels && current; level += 1) {
      if (seenRoots.has(current)) {
        belongsToKnownRoot = true;
        break;
      }
      if (current.matches('main, body, html')) break;
      if (distinctItemIds(current) === 1) selected = current;
      current = current.parentElement;
    }
    if (belongsToKnownRoot || seenRoots.has(selected)) continue;
    seenRoots.add(selected);
    cardRoots.push(selected);
  }

  const cards: ExtractedListingCard[] = cardRoots.slice(0, maxCards).map((root) => {
    const anchors: HTMLAnchorElement[] = [];
    if (root.matches('a[href]')) anchors.push(root as HTMLAnchorElement);
    anchors.push(...Array.from(root.querySelectorAll('a[href]')) as HTMLAnchorElement[]);
    const itemAnchors = anchors.filter((anchor) => itemIdFromHref(anchor.href) !== null);
    let itemAnchor = itemAnchors[0];
    for (const anchor of itemAnchors.slice(1)) {
      if ((anchor.textContent ?? '').length > (itemAnchor?.textContent ?? '').length) itemAnchor = anchor;
    }

    const hrefs = maxHrefs > 0 ? anchors.slice(0, maxHrefs).map((anchor) => boundedHref(anchor.href)) : [];
    const text = normalisedLines(root).slice(0, maxCardTextLength);
    const ariaLabels: string[] = [];
    const seenLabels = new Set<string>();
    const ariaElements: Element[] = [root, ...root.querySelectorAll('[aria-label]')];
    for (const element of ariaElements) {
      const label = element.getAttribute('aria-label')?.trim();
      if (maxAriaLabels > 0 && label && !seenLabels.has(label)) {
        seenLabels.add(label);
        ariaLabels.push(label.slice(0, maxCardTextLength));
        if (ariaLabels.length >= maxAriaLabels) break;
      }
    }

    const imageUrls: string[] = [];
    const seenImages = new Set<string>();
    for (const image of root.querySelectorAll('img[src]')) {
      if (maxImages <= 0) break;
      const src = (image as HTMLImageElement).src;
      if (!src || src.toLowerCase().startsWith('data:') || seenImages.has(src)) continue;
      seenImages.add(src);
      imageUrls.push(boundedHref(src));
      if (imageUrls.length >= maxImages) break;
    }

    const heading = root.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]');
    const headingText = heading ? normalisedLines(heading).slice(0, maxCardTextLength) || null : null;
    const time = root.querySelector('time');
    const dateTime = time?.getAttribute('datetime')?.trim().slice(0, maxCardTextLength) ?? '';
    const timeTextValue = time ? normalisedLines(time).slice(0, maxCardTextLength) : '';
    let profileHref: string | null = null;
    for (const anchor of anchors) {
      try {
        if (anchor.pathname.includes('/marketplace/profile/') || anchor.pathname.includes('/profile.php')) {
          profileHref = boundedHref(anchor.href);
          break;
        }
      } catch {
        // Ignore malformed hrefs; the browser normally resolves anchor.href before it reaches this point.
      }
    }

    return {
      itemHref: boundedHref(itemAnchor?.href ?? ''),
      hrefs,
      text,
      ariaLabels,
      imageUrls,
      headingText,
      timeDateTime: dateTime || null,
      timeText: timeTextValue || null,
      profileHref
    };
  });

  const cardRootSet = new Set(cardRoots);
  const visibility = new WeakMap<Element, boolean>();
  const participatesInLayout = (element: Element): boolean => {
    const cached = visibility.get(element);
    if (cached !== undefined) return cached;
    const style = getComputedStyle(element);
    const rendered = !element.matches('script, style, template, noscript, [hidden]')
      && style.display !== 'none'
      && (!element.parentElement || participatesInLayout(element.parentElement));
    visibility.set(element, rendered);
    return rendered;
  };
  const isRendered = (element: Element): boolean => {
    const style = getComputedStyle(element);
    // Visibility is inherited, but a child may override a hidden ancestor.
    return participatesInLayout(element) && style.visibility !== 'hidden' && style.visibility !== 'collapse';
  };
  // If the results grid is itself main/body/html, only that boundary can contain each item link, so card prose remains in signal text.
  const pageTextParts: string[] = [];
  const unfilteredTextParts: string[] = [];
  const textWalker = document.createTreeWalker(document.body ?? document.documentElement, 4);
  let textNode: Node | null = textWalker.nextNode();
  while (textNode) {
    let ancestor = textNode.parentElement;
    let insideCard = false;
    while (ancestor) {
      if (cardRootSet.has(ancestor)) {
        insideCard = true;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    if (!insideCard && textNode.textContent) unfilteredTextParts.push(textNode.textContent);
    if (!insideCard && textNode.parentElement && isRendered(textNode.parentElement) && textNode.textContent) pageTextParts.push(textNode.textContent);
    textNode = textWalker.nextNode();
  }
  const unboundedBodyText = pageTextParts.join(' ').replace(/\s+/g, ' ');
  const bodyText = unboundedBodyText.slice(0, 20000);
  const unfilteredBodyText = unfilteredTextParts.join(' ').replace(/\s+/g, ' ');
  // Captcha visibility gate (#168): a dormant widget or passing feed text is not a challenge.
  // Mirrors hasVisibleCaptchaEvidence + observeSignal in src/facebook.ts; an in-page function
  // cannot close over module scope, so the rule is deliberately restated here. Structural captcha
  // markup counts only when rendered, and on Marketplace only the challenge phrases (never the
  // bare word "captcha") can be visible text evidence.
  const isVisiblyRendered = (element: Element): boolean => {
    // Playwright's visible check requires a non-empty bounding box, so a zero-sized captcha
    // placeholder is never a rendered challenge, exactly as locator visible:true sees it.
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return false;
    for (let current: Element | null = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      // opacity:0 stands in for Playwright's visible-but-transparent gap in src/facebook.ts:
      // a fully transparent element is never a rendered challenge.
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
    }
    return true;
  };
  const captchaEvidenceVisible = (): boolean => {
    for (const element of document.querySelectorAll('iframe[src*="captcha" i], [id*="captcha" i], [data-testid*="captcha" i]')) {
      if (isVisiblyRendered(element)) return true;
    }
    const challengePhrase = /i'?m\s+not\s+a\s+robot|verify\s+you\s+are\s+a\s+human/gi;
    // A challenge phrase can be split across inline elements ("I'm not" + "a robot"), so the
    // phrase is matched over the page's rendered text instead of one text node at a time. The
    // stream is the document's text in document order with no separator inserted — exactly how the
    // probe assembles an element's text — so a phrase matches only where it is rendered inside
    // one element's text, never where unrelated text merely sits close together. Each part keeps
    // the element that renders it, and a match is visible evidence only when every part it covers
    // is rendered.
    const parts: { start: number; end: number; element: Element }[] = [];
    let stream = '';
    const walker = document.createTreeWalker(document.body ?? document.documentElement, 4);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.matches('script, style, template, noscript, [hidden]')) {
        // Content that is not rendered never renders a challenge, and it breaks the stream so the
        // text around it cannot be read as one phrase.
        stream += '\u0000';
        continue;
      }
      // Card prose is seller copy and stays out of page-level interstitial signals in both
      // directions, exactly as it does for the hasCaptcha text scan above.
      let ancestor: Element | null = parent;
      let insideCard = false;
      while (ancestor) {
        if (cardRootSet.has(ancestor)) {
          insideCard = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (insideCard) {
        stream += '\u0000';
        continue;
      }
      const chunk = node as CharacterData;
      // The scan reads the first 20000 characters of the page text, so a text node is read within
      // that budget and never materializes whole.
      const room = 20000 - stream.length;
      const value = chunk.substringData(0, Math.min(chunk.length, room));
      if (!value) continue;
      if (stream.length >= 20000) break;
      parts.push({ start: stream.length, end: stream.length + value.length, element: parent });
      stream += value;
    }
    let match = challengePhrase.exec(stream);
    let cursor = 0;
    while (match !== null) {
      const start = match.index;
      const end = start + match[0].length;
      while (cursor < parts.length) {
        const part = parts[cursor];
        if (!part || part.end <= start) {
          cursor += 1;
          continue;
        }
        break;
      }
      let covered = 0;
      let rendered = true;
      for (let index = cursor; index < parts.length; index += 1) {
        const part = parts[index];
        if (!part || part.start >= end) break;
        covered += 1;
        if (!isVisiblyRendered(part.element)) {
          rendered = false;
          break;
        }
      }
      if (covered > 0 && rendered) return true;
      if (match[0].length === 0) challengePhrase.lastIndex += 1;
      match = challengePhrase.exec(stream);
    }
    return false;
  };
  const captchaVisible = captchaEvidenceVisible();
  const signals: ExtractedMarketplaceSignals = {
    hasLoginForm: document.querySelector('input[type="password"], form[action*="/login"], input[name="pass"]') !== null,
    hasCheckpoint: document.querySelector('form[action*="checkpoint"], [data-testid*="checkpoint"]') !== null
      || /security check|confirm your identity|unusual activity/i.test(bodyText),
    hasCaptcha: document.querySelector('iframe[src*="captcha" i], [id*="captcha" i], [data-testid*="captcha" i]') !== null
      || /captcha|i'?m not a robot|verify you are a human/i.test(bodyText),
    captchaVisible,
    // Rate-limit detection is deliberately conservative and text-based.
    hasRateLimitNotice: /you'?re temporarily blocked|temporarily blocked|we limit how often|too many requests|try again later|please try again later/i.test(bodyText),
    hasNoResultsNotice: /no results|no listings|no items found|nothing found|try a different search|no marketplace listings/i.test(bodyText)
  };

  const noResultsPattern = /no results|no listings|no items found|nothing found|try a different search|no marketplace listings/i;
  const visibleBody = document.body?.innerText ?? '';
  const main = document.querySelector('main, [role="main"]');
  const visibleMain = main ? (main as HTMLElement).innerText ?? '' : '';
  const diagnostics: MarketplaceExtractionDiagnostics = {
    documentReadyComplete: document.readyState === 'complete',
    hasMainLandmark: main !== null,
    itemAnchorCount: Array.from(anchors).filter((anchor) => itemIdFromHref((anchor as HTMLAnchorElement).href) !== null).length,
    pageTextChars: bodyText.length,
    pageTextTruncated: unboundedBodyText.length > bodyText.length,
    unfilteredTextTruncated: unfilteredBodyText.length > 20000,
    unfilteredHasNoResultsNotice: noResultsPattern.test(unfilteredBodyText.slice(0, 20000)),
    visibleBodyHasNoResults: noResultsPattern.test(visibleBody),
    visibleMainHasNoResults: noResultsPattern.test(visibleMain),
    englishLocale: /^en(?:-|$)/i.test(document.documentElement.lang),
    radius500Matched: /within 500 kilometers/i.test(visibleBody)
  };
  return { url: location.href.slice(0, 2048), signals, cards, observedCardRoots: cardRoots.length, diagnostics };
}

export const MARKETPLACE_ITEM_EXTRACT_LIMITS = {
  maxImages: 6,
  maxTextLength: 600,
  maxBodyTextLength: 20000,
  // Shares the domain schema bound so the extractor cap and the listing contract cannot drift.
  maxDescriptionLength: MAX_LISTING_DESCRIPTION_LENGTH
} as const;

export interface ExtractedMarketplaceItem {
  url: string;
  signals: ExtractedMarketplaceSignals;
  hasUnavailableNotice: boolean;
  title: string | null;
  priceText: string | null;
  locationText: string | null;
  descriptionText: string | null;
  /** The observed description was longer than the kept slice; decided before slicing. */
  descriptionTruncated: boolean;
  /** A collapse affordance observed structurally: a rendered element whose entire text is the toggle phrase. */
  descriptionToggle: 'see_more' | 'see_less' | null;
  /** Verbatim visible text beside the "Condition" label inside the label's own row; never inferred from prose (#276). */
  conditionText: string | null;
  /** True when the page visibly rendered a "Condition" label, even if no visible value sat beside it (#276). */
  conditionObserved: boolean;
  stateText: string | null;
  bodyText: string;
  imageUrls: string[];
  sellerHref: string | null;
  sellerName: string | null;
  timeDateTime: string | null;
}

export interface ExtractMarketplaceItemOptions {
  limits: { maxImages: number; maxTextLength: number; maxBodyTextLength: number; maxDescriptionLength: number };
}

export function extractMarketplaceItem(options: ExtractMarketplaceItemOptions): ExtractedMarketplaceItem {
  const limits = options.limits;
  const boundedLimit = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const maxImages = boundedLimit(limits.maxImages);
  const maxTextLength = boundedLimit(limits.maxTextLength);
  const maxBodyTextLength = boundedLimit(limits.maxBodyTextLength);
  const maxDescriptionLength = boundedLimit(limits.maxDescriptionLength);
  const text = (element: Element | null, maximum = maxTextLength): string | null => {
    if (!element) return null;
    const innerText = (element as HTMLElement).innerText;
    const raw = typeof innerText === 'string' && innerText.length > 0 ? innerText : (element.textContent ?? '');
    const normalized = raw.replace(/\s+/g, ' ').trim().slice(0, maximum);
    return normalized || null;
  };
  // The captcha visibility gate (#168) is restated here exactly as in extractMarketplacePage:
  // dormant markup or arbitrary page text mentioning captcha is never a visible challenge. The same
  // Playwright-style rendered check (non-empty box, no hidden or fully transparent ancestor) gates
  // the description collapse affordance, so a hidden "See more" is never a provider toggle.
  const isVisiblyRendered = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return false;
    for (let current: Element | null = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
    }
    return true;
  };
  const lastH1s = document.querySelectorAll('h1');
  const heading = lastH1s.length > 0 ? lastH1s[lastH1s.length - 1] ?? null : null;
  let priceElement = heading?.nextElementSibling ?? null;
  if (!priceElement) priceElement = document.querySelector('h1 + *');
  const title = text(heading);
  const priceText = text(priceElement);
  const bodyRoot = document.body ?? document.documentElement;
  const bodyInnerText = (bodyRoot as HTMLElement).innerText;
  const rawBodyText = typeof bodyInnerText === 'string' && bodyInnerText.length > 0 ? bodyInnerText : (bodyRoot.textContent ?? '');
  const bodyText = rawBodyText.replace(/\s+/g, ' ').trim().slice(0, maxBodyTextLength);
  const bodyLines = rawBodyText.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);

  let locationText: string | null = null;
  const locationPhrase = /location is approximate/ig;
  for (const span of document.querySelectorAll('span')) {
    if (!/location is approximate/i.test(span.textContent ?? '')) continue;
    let current: Element | null = span;
    for (let level = 0; level < 10 && current; level += 1) {
      const candidate = (current.textContent ?? '').replace(locationPhrase, '').replace(/·/g, ' ').replace(/\s+/g, ' ').trim();
      if (candidate) {
        locationText = candidate.slice(0, maxTextLength);
        break;
      }
      current = current.parentElement;
    }
    if (locationText) break;
  }
  if (!locationText) {
    const locationPattern = /^[A-Za-z .'-]+,\s*[A-Z]{2}$/;
    locationText = bodyLines.find((line) => locationPattern.test(line))?.slice(0, maxTextLength) ?? null;
  }

  // Toggle labels are short: an element whose text exceeds this budget can never be one.
  const TOGGLE_TEXT_BUDGET = 32;
  // The marker that separates rendered lines before the description text is assembled.
  const LINE_BOUNDARY = '\u0001';
  // The whole text of a subtree, read with a hard character budget so an oversized provider
  // description never materializes whole; overflow says the subtree held more text.
  const rawTextWithin = (element: Element, budget: number): { text: string; overflow: boolean } => {
    let text = '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const chunk = node as CharacterData;
      const room = budget - text.length;
      if (chunk.length > room) {
        text += chunk.substringData(0, Math.max(room, 0));
        return { text, overflow: true };
      }
      text += chunk.substringData(0, chunk.length);
    }
    return { text, overflow: false };
  };
  // The text of a subtree that fits the budget, or null when it does not.
  const boundedText = (element: Element, budget: number): string | null => {
    const read = rawTextWithin(element, budget);
    return read.overflow ? null : read.text;
  };
  const togglePhraseText = (raw: string | null): 'see_more' | 'see_less' | null => {
    if (raw === null) return null;
    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (/^see more$/i.test(normalized)) return 'see_more';
    if (/^see less$/i.test(normalized)) return 'see_less';
    return null;
  };
  // The phrase counts only as the whole text of its own element, so the element's own text decides:
  // a label split across child elements ("See" + "more") is matched on the element's whole text.
  const togglePhrase = (element: Element): 'see_more' | 'see_less' | null => togglePhraseText(boundedText(element, TOGGLE_TEXT_BUDGET));
  // A block-level child renders on its own line, so its edges are line boundaries; inline children flow.
  const isBlockLevel = (element: Element): boolean => !/^(?:inline|contents|none)/.test(getComputedStyle(element).display);
  // Whether an element takes part in layout: an element that is not rendered contributes no
  // rendered text, the way innerText drops it, so dormant markup never leaks into the description.
  const isRendered = (element: Element): boolean => {
    for (let current: Element | null = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
    }
    return true;
  };
  // The rendered text of a subtree, read with a hard character budget. Whitespace runs collapse the
  // way a rendered line does, and a block box is a line boundary.
  const renderedText = (element: Element, budget: number): { text: string; overflow: boolean } => {
    let text = '';
    let overflow = false;
    const append = (chunk: string): void => {
      if (overflow) return;
      const room = budget - text.length;
      if (chunk.length > room) {
        text += chunk.slice(0, Math.max(room, 0));
        overflow = true;
        return;
      }
      text += chunk;
    };
    if (!isRendered(element)) {
      // Dormant markup renders no text, so an unrendered subtree contributes none (and no overflow).
      return { text: '', overflow: false };
    }
    const walk = (node: Node): void => {
      if (overflow) return;
      if (node.nodeType === 3) {
        const chunk = node as CharacterData;
        const toRead = Math.min(chunk.length, budget);
        append(chunk.substringData(0, toRead).replace(/\s+/g, ' '));
        if (chunk.length > toRead) overflow = true;
        return;
      }
      if (node.nodeType !== 1) return;
      const child = node as Element;
      if (!isRendered(child)) return;
      if (child.tagName.toLowerCase() === 'br') {
        append(LINE_BOUNDARY);
        return;
      }
      const block = isBlockLevel(child);
      if (block) append(LINE_BOUNDARY);
      for (const grandchild of Array.from(child.childNodes)) walk(grandchild);
      if (block) append(LINE_BOUNDARY);
    };
    for (const child of Array.from(element.childNodes)) walk(child);
    return { text: text.replace(/ {2,}/g, ' '), overflow };
  };
  interface ObservedDescription { text: string; truncated: boolean; toggle: 'see_more' | 'see_less' | null }
  // A visible element whose whole text is the toggle phrase is a collapse affordance wherever it
  // sits. Every candidate element is read with the toggle budget, so a split label is matched on
  // the element's whole text and an oversized subtree is never read whole.
  const nestedVisibleToggle = (root: Element): 'see_more' | 'see_less' | null => {
    for (const element of Array.from(root.querySelectorAll('*'))) {
      const candidate = togglePhrase(element);
      if (candidate !== null && isVisiblyRendered(element)) return candidate;
    }
    return null;
  };
  // The toggle phrase is a provider affordance only as the whole rendered text of its own element;
  // other occurrences survive verbatim, so the text is built per child. Content past the cap is
  // observed but never retained: the cap plus one character is enough to decide truncation.
  // The toggle belongs to the observation it was found in, so a candidate that is later discarded
  // can never mislabel the coverage of the candidate that was chosen.
  const buildDescription = (element: Element): ObservedDescription => {
    const budget = maxDescriptionLength + 1;
    const parts: string[] = [];
    let kept = 0;
    let overflowHasText = false;
    let toggle: 'see_more' | 'see_less' | null = null;
    for (const child of Array.from(element.childNodes)) {
      let raw = '';
      let block = false;
      let overflow = false;
      if (child.nodeType === 1) {
        const elementChild = child as Element;
        const childToggle = togglePhrase(elementChild);
        if (childToggle && isVisiblyRendered(elementChild)) {
          toggle = childToggle;
          continue;
        }
        if (childToggle === null && nestedVisibleToggle(elementChild) !== null) {
          // A toggle buried below the immediate children still hides text after it, so rebuild
          // this subtree: its label is dropped, its text and coverage stay this candidate's.
          const buried = buildDescription(elementChild);
          if (buried.toggle !== null) toggle = buried.toggle;
          if (buried.truncated) overflowHasText = true;
          raw = buried.text;
          overflow = buried.truncated;
        } else {
          // The rendered text is read with the remaining budget, so an oversized child never
          // materializes whole; what did not fit is observed but never retained.
          const room = Math.max(budget - kept, 0);
          const rendered = renderedText(elementChild, room);
          raw = rendered.text;
          overflow = rendered.overflow;
        }
        block = isBlockLevel(elementChild);
      } else if (child.nodeType === 3) {
        // A text child keeps its own line breaks, so a description written as separate lines
        // stays readable; only the prefix that fits the budget is read.
        const chunk = child as CharacterData;
        const room = Math.max(budget - kept, 0);
        raw = chunk.substringData(0, Math.min(chunk.length, room));
        overflow = chunk.length > raw.length;
      }
      // A read that overflowed holds unread content even when this child retained nothing (the
      // budget was already spent), so it must be recorded before the empty-slice skip could hide it.
      if (overflow) overflowHasText = true;
      if (raw.length === 0) continue;
      const room = budget - kept;
      if (room <= 0) {
        if (/\S/.test(raw)) overflowHasText = true;
        continue;
      }
      if (block) parts.push(LINE_BOUNDARY);
      parts.push(raw.slice(0, room));
      kept += Math.min(raw.length, room);
      if (raw.length > room && /\S/.test(raw.slice(room))) overflowHasText = true;
      if (block) parts.push(LINE_BOUNDARY);
    }
    // oxlint-disable-next-line no-control-regex -- \u0001 is the LINE_BOUNDARY sentinel folded into newlines
    const text = parts.join('').replace(/\r\n?/g, '\n').replace(/[\s\u0001]*\u0001[\s\u0001]*/g, '\n').trim();
    return { text, truncated: text.length > maxDescriptionLength || overflowHasText, toggle };
  };
  // A toggle element is never description text: a visible one is the collapse affordance of the
  // description it sits in, and a hidden one proves nothing. Its label travels with the candidate
  // so only the selected description's own toggle can affect the coverage claim.
  const descriptionCandidate = (element: Element): ObservedDescription | null => {
    if (togglePhrase(element)) return null;
    const observed = buildDescription(element);
    return observed.text ? observed : null;
  };
  let observedDescription: ObservedDescription | null = null;
  let conditionText: string | null = null;
  let conditionObserved = false;
  // The label is not span-stable on the live page, so every element kind is a candidate, but only
  // inside the item region (the same `main` root the image scan uses) so unrelated page chrome, like
  // a filter caption reading exactly "Condition", cannot fake an observed row where absence is true.
  // A match must also be visibly rendered: a dormant filter option collapsed out of view beside the
  // item is page chrome too, and rendering it hidden means the page did not show a condition row.
  // Only matches nested inside the first match can narrow it (to the innermost node whose own
  // siblings hold the row's value), so the scan stops at the end of that subtree instead of reading
  // textContent across the whole document.
  const conditionRoot = document.querySelector('main') ?? document;
  let conditionLabel: Element | null = null;
  for (const element of conditionRoot.querySelectorAll('*')) {
    if (conditionLabel && !conditionLabel.contains(element)) break;
    // The label text is short, so a bounded read excludes an oversized subtree without reading it
    // whole; a longer element is never the label.
    if (boundedText(element, TOGGLE_TEXT_BUDGET)?.trim() !== 'Condition') continue;
    if (!isVisiblyRendered(element)) continue;
    conditionLabel = element;
  }
  if (conditionLabel) {
    conditionObserved = true;
    // The value is the visibly rendered text beside the label inside the label's own row, kept
    // verbatim here and normalized only on the Node side. Text reachable only by climbing out of
    // the row is outside it and never becomes a condition value, so a value-less label reports no
    // text (the mapper turns the observation into 'unknown') instead of letting arbitrary prose
    // normalize as a condition.
    const rowSiblings: { element: Element; text: string }[] = [];
    let rowSibling = conditionLabel.nextElementSibling;
    while (rowSibling && rowSiblings.length < 2) {
      // The value must be visibly rendered like the label: text() falls back to textContent, which
      // would read dormant hidden markup that was never on screen beside the label (#276).
      const rowSiblingText = isVisiblyRendered(rowSibling) ? text(rowSibling) : null;
      if (rowSiblingText) rowSiblings.push({ element: rowSibling, text: rowSiblingText });
      rowSibling = rowSibling.nextElementSibling;
    }
    conditionText = rowSiblings[0]?.text ?? null;
    // The description is the row's second text slot, or the first text-bearing sibling found by a
    // short climb out of the label's own row. Both slots are read as structured candidates (#284),
    // so meaningful newlines survive and a collapse affordance inside the description belongs to it.
    observedDescription = rowSiblings[1] ? descriptionCandidate(rowSiblings[1].element) : null;
    if (!observedDescription) {
      // Below the row, position is the only discriminator: text in a sibling of the label's own
      // container reads identically whether it is a misplaced value or prose, and neither is
      // reclaimable as a condition value (#276). The climb stays within a few levels of the row so
      // a distant page block cannot become the description; deeper shapes stay unverified.
      let ancestor: Element | null = conditionLabel.parentElement;
      for (let level = 0; level < 4 && ancestor && !observedDescription; level += 1) {
        let sibling = ancestor.nextElementSibling;
        while (sibling && !observedDescription) {
          observedDescription = descriptionCandidate(sibling);
          sibling = sibling.nextElementSibling;
        }
        ancestor = ancestor.parentElement;
      }
    }
  }
  // Truncation is decided on the full observed text before the slice, so the flag cannot lie.
  const descriptionTruncated = observedDescription !== null && observedDescription.truncated;
  const descriptionText = observedDescription === null
    ? null
    : (descriptionTruncated ? observedDescription.text.slice(0, maxDescriptionLength) : observedDescription.text) || null;

  const sellerAnchors = Array.from(document.querySelectorAll('a[href*="/marketplace/profile"]'));
  const fallbackSellerAnchors = sellerAnchors.length > 0 ? [] : Array.from(document.querySelectorAll('a[href*="/profile"]'));
  const seller = (sellerAnchors.length > 0 ? sellerAnchors : fallbackSellerAnchors).at(-1) ?? null;
  const sellerHref = seller?.getAttribute('href')?.slice(0, 2048) ?? null;
  const sellerName = text(seller);
  const imageRoot = document.querySelector('main') ?? document;
  const imageUrls: string[] = [];
  const seenImages = new Set<string>();
  for (const image of imageRoot.querySelectorAll('img[src]')) {
    if (maxImages <= 0) break;
    const src = (image as HTMLImageElement).src.trim();
    if (!src || /^data:/i.test(src) || seenImages.has(src)) continue;
    seenImages.add(src);
    imageUrls.push(src.slice(0, 2048));
    if (imageUrls.length >= maxImages) break;
  }
  const timeDateTime = document.querySelector('time[datetime]')?.getAttribute('datetime')?.trim().slice(0, maxTextLength) ?? null;
  const stateElement = heading?.parentElement ?? null;
  const stateInnerText = stateElement ? (stateElement as HTMLElement).innerText : null;
  const stateRawText = typeof stateInnerText === 'string' && stateInnerText.length > 0
    ? stateInnerText
    : (stateElement?.textContent ?? '');
  const stateText = stateRawText.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, maxTextLength) || null;
  // The captcha selectors stay aligned with the search/session probe; this page function cannot use module scope.
  const captchaEvidenceVisible = (): boolean => {
    for (const element of document.querySelectorAll('iframe[src*="captcha" i], [id*="captcha" i], [data-testid*="captcha" i]')) {
      if (isVisiblyRendered(element)) return true;
    }
    const challengePhrase = /i'?m\s+not\s+a\s+robot|verify\s+you\s+are\s+a\s+human/gi;
    // A challenge phrase can be split across inline elements ("I'm not" + "a robot"), so the
    // phrase is matched over the page's rendered text instead of one text node at a time. The
    // stream is the document's text in document order with no separator inserted — exactly how the
    // probe assembles an element's text — so a phrase matches only where it is rendered inside
    // one element's text, never where unrelated text merely sits close together. Each part keeps
    // the element that renders it, and a match is visible evidence only when every part it covers
    // is rendered.
    const parts: { start: number; end: number; element: Element }[] = [];
    let stream = '';
    const walker = document.createTreeWalker(document.body ?? document.documentElement, 4);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.matches('script, style, template, noscript, [hidden]')) {
        // Content that is not rendered never renders a challenge, and it breaks the stream so the
        // text around it cannot be read as one phrase.
        stream += '\u0000';
        continue;
      }
      const chunk = node as CharacterData;
      // The scan reads the first 20000 characters of the page text, so a text node is read within
      // that budget: an oversized node never materializes whole.
      const room = 20000 - stream.length;
      const value = chunk.substringData(0, Math.min(chunk.length, room));
      if (!value) continue;
      if (stream.length >= 20000) break;
      parts.push({ start: stream.length, end: stream.length + value.length, element: parent });
      stream += value;
    }
    let match = challengePhrase.exec(stream);
    let cursor = 0;
    while (match !== null) {
      const start = match.index;
      const end = start + match[0].length;
      while (cursor < parts.length) {
        const part = parts[cursor];
        if (!part || part.end <= start) {
          cursor += 1;
          continue;
        }
        break;
      }
      let covered = 0;
      let rendered = true;
      for (let index = cursor; index < parts.length; index += 1) {
        const part = parts[index];
        if (!part || part.start >= end) break;
        covered += 1;
        if (!isVisiblyRendered(part.element)) {
          rendered = false;
          break;
        }
      }
      if (covered > 0 && rendered) return true;
      if (match[0].length === 0) challengePhrase.lastIndex += 1;
      match = challengePhrase.exec(stream);
    }
    return false;
  };
  // Rate-limit signals are attributed to provider chrome, never to the listing's own prose. Mirror
  // the search extractor's card-prose boundary: a visibly rendered heading on a page that also
  // renders listing evidence — a parsed location, a visible Condition row, a parsed description,
  // or a currency marker beside a digit in the price element — marks the listing content region,
  // and the landmark carrying it is excluded from the scan. Seller copy such as "try again later"
  // or "too many requests" can then never turn a live listing into a block, not even when the
  // listing's own title contains that wording.
  // A page that renders no listing evidence keeps its whole visible body in scope: provider blocks
  // carry their wording in plain headings and paragraphs as often as in alert regions, so a heading
  // alone must not carve out a seller region, and an ambiguous layout fails closed toward
  // `rate_limited` instead of a doomed item parse. One attribution survives inside an established
  // listing region: a visible [role="alert"]/["status"] region is provider chrome, not seller copy.
  // Only visibly rendered text is ever considered, so dormant or hidden markup cannot fabricate a
  // limit.
  const RATE_LIMIT_PHRASE = /you'?re temporarily blocked|temporarily blocked|we limit how often|too many requests|try again later|please try again later/i;
  // Restates the marker adjacency the price parser requires (parseMarketplacePrice) at evidence
  // granularity only — a marker touching a digit, with the parser's letter guards on word-form
  // symbols — because this page function cannot close over module scope. The full grammar stays in
  // src/facebook-marketplace-parse.ts.
  const ISO_CODE = String.raw`\b(?:USD|CAD|AUD|NZD|GBP|EUR|JPY|INR|MXN|BRL|CHF|HKD|SGD|KRW|SEK|NOK|DKK|PLN|TRY|ZAR)\b`;
  const CURRENCY_SYMBOL = String.raw`US\$|CA\$|A\$|NZ\$|HK\$|S\$|R\$|MX\$|C\$|\$|€|£|¥|₹`;
  const WORD_CURRENCY = String.raw`(?<![A-Za-z])(?:zł|kr)(?![A-Za-z])`;
  const priceMarker = new RegExp(`(?:${CURRENCY_SYMBOL}|${WORD_CURRENCY}|${ISO_CODE})[\\s\\u00a0]*\\d|\\d[\\s\\u00a0,.]*(?:${WORD_CURRENCY}|€|£|¥|₹|${ISO_CODE})`);
  const hasListingEvidence = locationText !== null || conditionObserved || descriptionText !== null
    || (priceText !== null && priceMarker.test(priceText));
  const sellerContentRoot = heading && hasListingEvidence && isVisiblyRendered(heading)
    ? heading.closest('main, section, article, [role="main"]') ?? heading.parentElement
    : null;
  const providerTextParts: string[] = [];
  let providerTextChars = 0;
  const rateLimitTextWalker = document.createTreeWalker(document.body ?? document.documentElement, 4);
  for (let node = rateLimitTextWalker.nextNode(); node; node = rateLimitTextWalker.nextNode()) {
    const parent = node.parentElement;
    if (!parent) continue;
    if (parent.matches('script, style, template, noscript, [hidden]')) continue;
    if (sellerContentRoot && sellerContentRoot.contains(parent) && parent.closest('[role="alert"], [role="status"]') === null) continue;
    if (!isVisiblyRendered(parent)) continue;
    const value = node.textContent ?? '';
    if (!value) continue;
    if (providerTextChars >= maxBodyTextLength) break;
    providerTextParts.push(value);
    providerTextChars += value.length;
  }
  const providerText = providerTextParts.join(' ').replace(/\s+/g, ' ').slice(0, maxBodyTextLength);
  const signals: ExtractedMarketplaceSignals = {
    hasLoginForm: document.querySelector('input[type="password"], form[action*="/login"], input[name="pass"]') !== null,
    hasCheckpoint: document.querySelector('form[action*="checkpoint"], [data-testid*="checkpoint"]') !== null
      || /security check|confirm your identity|unusual activity/i.test(bodyText),
    hasCaptcha: document.querySelector('iframe[src*="captcha" i], [id*="captcha" i], [data-testid*="captcha" i]') !== null
      || /captcha|i'?m not a robot|verify you are a human/i.test(bodyText),
    captchaVisible: captchaEvidenceVisible(),
    // Scoped to provider chrome outside the listing region (see above), not the full body text.
    hasRateLimitNotice: RATE_LIMIT_PHRASE.test(providerText),
    hasNoResultsNotice: /no results|no listings|no items found|nothing found|try a different search|no marketplace listings/i.test(bodyText)
  };

  return {
    url: location.href.slice(0, 2048),
    signals,
    hasUnavailableNotice: /no longer available|isn't available|is not available|content not found|listing was removed|listing (?:has )?expired/i.test(bodyText),
    title,
    priceText,
    locationText,
    descriptionText,
    descriptionTruncated,
    // Only the selected description's own toggle is an affordance for the returned text.
    descriptionToggle: observedDescription?.toggle ?? null,
    conditionText,
    conditionObserved,
    stateText,
    bodyText,
    imageUrls,
    sellerHref,
    sellerName,
    timeDateTime
  };
}
