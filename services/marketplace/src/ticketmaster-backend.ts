import { ProviderError, type EventsBackend, type EventsSearchPage } from './backend.js';
import { calendarDateSchema, eventAvailabilitySchema, type EventAvailability, type EventsSearchCoverage, type EventsSearchSort } from './domain.js';
import { TicketmasterClient, TicketmasterHttpError, TicketmasterResponseTooDeepError, TicketmasterResponseTooLargeError, type TicketmasterClientOptions, type TicketmasterUnderflow } from './ticketmaster.js';
import { runWithDeadline, validateTimeout } from './timeout.js';
import { isoWithOffset, parseDecimalAmount } from './provider-parse.js';

export class TicketmasterEventsBackend implements EventsBackend {
  readonly name = 'ticketmaster';
  private readonly client: TicketmasterClient;
  private readonly requestTimeoutMs: number;

  constructor(client: TicketmasterClient | TicketmasterClientOptions, options: { requestTimeoutMs?: number } = {}) {
    this.client = client instanceof TicketmasterClient ? client : new TicketmasterClient(client);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    validateTimeout(this.requestTimeoutMs, 'requestTimeoutMs');
  }

  async search(input: Parameters<EventsBackend['search']>[0], signal: AbortSignal): Promise<EventsSearchPage> {
    return runWithDeadline(signal, this.requestTimeoutMs, 'Ticketmaster', async (requestSignal) => {
      try {
        // The public `page` shares Discovery's 0-based page index. When the caller omits
        // it, the provider serves its default page 0, so the expected echoed page number
        // is 0 either way and the conflict check below always holds.
        const expectedPageIndex = input.page ?? 0;
        const { payload, underflowed } = await this.client.searchEvents(input.query, {
          ...(input.city !== undefined ? { city: input.city } : {}),
          ...(input.start_date !== undefined ? { startDate: input.start_date } : {}),
          ...(input.end_date !== undefined ? { endDate: input.end_date } : {}),
          ...(input.country_code !== undefined ? { countryCode: input.country_code } : {}),
          ...(input.state_code !== undefined ? { stateCode: input.state_code } : {}),
          ...(input.classification !== undefined ? { classificationName: input.classification } : {}),
          ...(input.sort !== undefined ? { sort: EVENT_SORT.get(input.sort)! } : {}),
          ...(input.page !== undefined ? { pageIndex: input.page } : {}),
          limit: input.limit
        }, requestSignal);
        const envelope = payload as { _embedded?: { events?: unknown }; page?: unknown };
        const pageMeta = readPageMeta(envelope?.page, expectedPageIndex, underflowed);
        const embedded = envelope?._embedded?.events;
        if (Array.isArray(embedded) && embedded.length > 0) {
          const events: EventAvailability[] = [];
          for (const item of embedded) {
            const event = mapEvent(item, underflowed);
            // An unmappable row is schema drift, not a result to skip: silently dropping rows
            // turns a nonempty provider page into a partial or empty success indistinguishable
            // from a genuine no-results search, hiding provider drift from availability
            // decisions (#235). Mirror the fetch path, which rejects an unmappable event.
            if (!event) throw new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster search response contained an unmappable event row.');
            events.push(event);
            if (events.length >= input.limit) break;
          }
          if (pageMeta?.totalElements !== undefined && (pageMeta.totalElements === 0 || embedded.length > pageMeta.totalElements)) {
            throw new ProviderError('UPSTREAM_ERROR', PAGE_METADATA_DRIFT);
          }
          const coverage = coverageFrom(pageMeta);
          return coverage ? { events, coverage } : { events };
        }
        // Discovery omits `_embedded.events`, or serves it empty, on legitimate zero-result
        // responses (page.totalElements: 0). An empty array with a non-zero total is the same
        // zero-event-success trap as a dropped row, so it falls through here too. Anything
        // else is schema drift — a typed error.
        if (pageMeta?.totalElements === 0) {
          const coverage = coverageFrom(pageMeta);
          return coverage ? { events: [], coverage } : { events: [] };
        }
        throw new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster search response was not recognized.');
      } catch (error) { throw mapError(error); }
    });
  }

  async fetch(input: Parameters<EventsBackend['fetch']>[0], signal: AbortSignal): Promise<EventAvailability | null> {
    return runWithDeadline(signal, this.requestTimeoutMs, 'Ticketmaster', async (requestSignal) => {
      try {
        const id = input.id ?? eventIdFromUrl(input.url!);
        if (!id) throw new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster event URL does not contain an event id.');
        const { payload, underflowed } = await this.client.getEvent(id, requestSignal);
        const event = mapEvent(payload, underflowed);
        if (!event) throw new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster event could not be mapped to an availability record.');
        return event;
      } catch (error) {
        // A missing event is the house "no result" case: return null and let the tool layer
        // report NOT_FOUND, mirroring the other backends.
        if (error instanceof TicketmasterHttpError && error.status === 404) return null;
        throw mapError(error);
      }
    });
  }

}

function mapError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  // An oversized body is refused before decode, so it never becomes a partial parse or an
  // unbounded audit pass (#367).
  if (error instanceof TicketmasterResponseTooLargeError) {
    return new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster response exceeded the maximum allowed size.');
  }
  // A response nested past the audit's structural budget is refused typed, so its per-container
  // frames and retained descent chain can never grow without bound (#367).
  if (error instanceof TicketmasterResponseTooDeepError) {
    return new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster response nested deeper than allowed.');
  }
  if (error instanceof TicketmasterHttpError) {
    if (error.status === 401 || error.status === 403) return new ProviderError('AUTH_EXPIRED', 'Ticketmaster authentication has expired.');
    if (error.status === 404) return new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster event was not found.');
    if (error.status === 429) return new ProviderError('RATE_LIMITED', 'Ticketmaster rate limit was reached.', error.retryAfter === undefined ? {} : { retry_after: error.retryAfter });
    return new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster request failed.');
  }
  return new ProviderError('UPSTREAM_ERROR', 'The Ticketmaster request failed.');
}

// Public sort names map one-to-one onto the documented Discovery events `sort` wire values.
// A Map, not a plain object, so prototype keys can never resolve to a member (#248 precedent).
const EVENT_SORT = new Map<EventsSearchSort, string>([
  ['date_asc', 'date,asc'],
  ['date_desc', 'date,desc'],
  ['relevance_desc', 'relevance,desc']
]);

const PAGE_METADATA_DRIFT = 'The Ticketmaster search response carried unrecognized page metadata.';

interface PageMeta {
  size?: number;
  totalElements?: number;
  totalPages?: number;
  number?: number;
}

// Discovery echoes a `page` container on paged responses. Each present field must be a safe
// non-negative integer (`size` at least 1). A fully absent container is tolerated as "no
// coverage evidence"; a present-but-unreadable container is schema drift — a paging state we
// cannot read never becomes a success with coverage quietly omitted. An echoed `number` that
// differs from the requested page (a provider clamp or redirect included) is a conflict:
// rows served at one page are never reported as another page.
function readPageMeta(value: unknown, expectedPageIndex: number, underflowed: TicketmasterUnderflow): PageMeta | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new ProviderError('UPSTREAM_ERROR', PAGE_METADATA_DRIFT);
  const record = value as Record<string, unknown>;
  const meta: PageMeta = {};
  for (const field of ['size', 'totalElements', 'totalPages', 'number'] as const) {
    const raw = record[field];
    if (raw === undefined) continue;
    if (underflowed.isUnderflowed(record, field)) throw new ProviderError('UPSTREAM_ERROR', UNDERFLOWED_NUMBER);
    const valid = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && (field !== 'size' || raw >= 1);
    if (!valid) throw new ProviderError('UPSTREAM_ERROR', PAGE_METADATA_DRIFT);
    meta[field] = raw;
  }
  if (meta.number !== undefined && meta.number !== expectedPageIndex) throw new ProviderError('UPSTREAM_ERROR', PAGE_METADATA_DRIFT);
  if (meta.number !== undefined && meta.totalPages !== undefined && meta.totalPages > 0 && meta.number > meta.totalPages - 1) {
    throw new ProviderError('UPSTREAM_ERROR', PAGE_METADATA_DRIFT);
  }
  return meta;
}

// Coverage needs the complete documented quartet; a partial container can ground neither
// `has_more` nor the totals, so coverage stays absent rather than half-claimed.
function coverageFrom(meta: PageMeta | undefined): EventsSearchCoverage | undefined {
  if (!meta || meta.size === undefined || meta.totalElements === undefined || meta.totalPages === undefined || meta.number === undefined) return undefined;
  return {
    page: meta.number,
    page_size: meta.size,
    total_results: meta.totalElements,
    total_pages: meta.totalPages,
    has_more: meta.number + 1 < meta.totalPages
  };
}

// Trusted Ticketmaster regional host roots. The Discovery API serves the same `url` shape across
// markets, so accepting a search result that points at a regional site and round-tripping it
// through `events_fetch({ url })` must keep working. The list is explicit: a host is allowed only
// if it exactly matches one of these roots or is a subdomain of one. A hostname like
// `ticketmaster.com.evil.example` ends in neither of these, so the strict suffix check rejects
// lookalikes; `ticketmastercom` matches nothing. Subdomains (`www.`, locale portals, …) are
// covered by the suffix branch.
const TICKETMASTER_HOSTS: readonly string[] = [
  'ticketmaster.com',
  'ticketmaster.ca',
  'ticketmaster.co.uk',
  'ticketmaster.com.au',
  'ticketmaster.com.mx',
  'ticketmaster.ie',
  'ticketmaster.nl',
  'ticketmaster.no',
  'ticketmaster.fi',
  'ticketmaster.dk',
  'ticketmaster.de',
  'ticketmaster.es',
  'ticketmaster.it',
  'ticketmaster.fr',
  'ticketmaster.pl',
  'ticketmaster.co.nz',
  'ticketmaster.co.jp',
  'ticketmaster.sg',
  'ticketmaster.co.kr',
  'ticketmaster.co.in',
  'ticketmaster.co.za',
  'ticketmaster.at',
  'ticketmaster.ch',
  'ticketmaster.be',
  'ticketmaster.se'
];

function isTicketmasterHost(host: string): boolean {
  const lower = host.toLowerCase();
  return TICKETMASTER_HOSTS.some((root) => lower === root || lower.endsWith(`.${root}`));
}

function eventIdFromUrl(value: string): string | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  // https-only: the id extracted here gates a credentialed API call, and provider-served
  // event URLs are https-only, so the parser keeps no http allowance — it matches the
  // client's destination policy rather than relying on it downstream.
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!isTicketmasterHost(url.hostname)) return null;
  // Pull the path segment after `event` so the ID boundary is the segment boundary, not the
  // first run of alphanumerics. This rejects lookalike paths like `/event-prefix/...` and
  // never returns a prefix of a longer id.
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
  const eventIndex = segments.indexOf('event');
  const id = eventIndex === -1 ? undefined : segments[eventIndex + 1];
  if (typeof id !== 'string' || id.length === 0) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return null;
  return id;
}

// A date placeholder is never a confirmed calendar date; Set lookup per #248.
const DATE_UNCONFIRMED_STATUS_CODES = new Set(['tbd', 'tba']);

// The provider's confirmed local calendar date, or null: date-TBD/TBA flags or a TBD/TBA
// status code invalidate `localDate`; anything else must pass the leap-aware schema as-is.
function confirmedLocalDate(item: Record<string, any>): string | null {
  const dates = item.dates;
  const start = dates?.start;
  if (!start || typeof start !== 'object') return null;
  if (start.dateTBD === true || start.dateTBA === true) return null;
  const statusCode = dates?.status?.code;
  if (typeof statusCode === 'string' && DATE_UNCONFIRMED_STATUS_CODES.has(statusCode.trim().toLowerCase())) return null;
  const parsed = calendarDateSchema.safeParse(start.localDate);
  return parsed.success ? parsed.data : null;
}

function mapEvent(value: unknown, underflowed: TicketmasterUnderflow): EventAvailability | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, any>;
  const id = typeof item.id === 'string' ? item.id : '';
  const name = item.name;
  const url = item.url;
  if (!id || typeof name !== 'string' || typeof url !== 'string') return null;

  const price = priceFromRanges(item.priceRanges, underflowed);
  const startsAt = isoWithOffset(item.dates?.start?.dateTime);
  const localDate = confirmedLocalDate(item);
  const event = {
    provider: 'ticketmaster', id, url, name,
    // TBD/TBA or a date without a local time has no instant; never fabricate an offset.
    starts_at: startsAt,
    local_date: localDate,
    time_precision: startsAt !== null ? 'instant' as const : localDate !== null ? 'date' as const : 'unknown' as const,
    timezone: typeof item.dates?.timezone === 'string' && item.dates.timezone ? item.dates.timezone : null,
    status: statusFromCode(item.dates?.status?.code),
    price_min: price.min, price_max: price.max, currency: price.currency,
    venue: venueName(item),
    location: venueLocation(item),
    on_sale_start: isoWithOffset(item.sales?.public?.startDateTime),
    on_sale_end: isoWithOffset(item.sales?.public?.endDateTime),
    classifications: classifications(item),
    images: images(item)
  };
  const parsed = eventAvailabilitySchema.safeParse(event);
  return parsed.success ? parsed.data : null;
}

// Discovery exposes event-level on-sale state, not seat-level inventory, so it can never
// prove `sold_out`; that status is fixture-only. Unrecognized codes stay `unknown`.
// The lookup is a Map, not a plain object: a plain-object index resolved inherited
// prototype keys like `constructor` and `__proto__` to truthy members, so `?? 'unknown'`
// never fired and such a code mapped to a prototype value instead of the documented
// fallback (#248). A Map only answers with the explicit documented codes.
const EVENT_STATUS = new Map<string, EventAvailability['status']>([
  ['onsale', 'on_sale'],
  ['offsale', 'off_sale'],
  ['cancelled', 'cancelled'],
  ['postponed', 'postponed'],
  ['rescheduled', 'rescheduled']
]);

function statusFromCode(value: unknown): EventAvailability['status'] {
  if (typeof value !== 'string') return 'unknown';
  return EVENT_STATUS.get(value.trim().toLowerCase()) ?? 'unknown';
}

const MALFORMED_PRICE_BOUND = 'The Ticketmaster event carried a malformed price range bound.';
const UNDERFLOWED_NUMBER = 'The Ticketmaster response carried a number that underflowed to zero.';

// A price-range bound states an amount or nothing at all. A bound that states something the
// decimal grammar cannot read is provider drift, and refusing the event beats publishing a
// coerced amount the provider never stated (#367). A bound the client marked as underflowed is
// refused here, where the mapper examines an applicable bound, so an underflowed bound never
// passes for a genuine zero (#367).
function readPriceBound(value: unknown, parent: object, key: string, underflowed: TicketmasterUnderflow): number | null {
  if (underflowed.isUnderflowed(parent, key)) {
    throw new ProviderError('UPSTREAM_ERROR', UNDERFLOWED_NUMBER);
  }
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    // A blank bound states no amount; a stated amount must read as a plain decimal.
    if (value.trim() === '') return null;
    const amount = parseDecimalAmount(value);
    if (amount !== null) return amount;
  } else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    // Normalize negative zero so a published bound is never a signed zero.
    return value === 0 ? 0 : value;
  }
  throw new ProviderError('UPSTREAM_ERROR', MALFORMED_PRICE_BOUND);
}

function priceFromRanges(value: unknown, underflowed: TicketmasterUnderflow): { min: number | null; max: number | null; currency: string | null } {
  if (!Array.isArray(value)) return { min: null, max: null, currency: null };
  let selected: { min: number | null; max: number | null; currency: string } | null = null;
  for (const range of value) {
    if (!range || typeof range !== 'object') continue;
    const record = range as Record<string, any>;
    if (typeof record.currency !== 'string' || !record.currency) continue;
    // Every currency-carrying range is read: a malformed bound in a later range refuses the
    // event even when an earlier range already supplied usable bounds.
    const min = readPriceBound(record.min, record, 'min', underflowed);
    const max = readPriceBound(record.max, record, 'max', underflowed);
    if (selected === null && (min !== null || max !== null)) selected = { min, max, currency: record.currency };
  }
  return selected ?? { min: null, max: null, currency: null };
}

function venueName(item: Record<string, any>): string | null {
  const name = item._embedded?.venues?.[0]?.name;
  return typeof name === 'string' && name ? name : null;
}

function venueLocation(item: Record<string, any>): string | null {
  const venue = item._embedded?.venues?.[0];
  if (!venue || typeof venue !== 'object') return null;
  const city = venue.city?.name;
  const country = venue.country?.countryCode;
  const cityName = typeof city === 'string' && city ? city : null;
  const countryCode = typeof country === 'string' && country ? country : null;
  if (cityName && countryCode) return `${cityName}, ${countryCode}`;
  return cityName ?? countryCode;
}

function classifications(item: Record<string, any>): string[] {
  if (!Array.isArray(item.classifications)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of item.classifications) {
    if (!entry || typeof entry !== 'object') continue;
    for (const field of ['segment', 'genre', 'subGenre'] as const) {
      const name = entry[field]?.name;
      if (typeof name === 'string' && name && !seen.has(name)) {
        seen.add(name);
        result.push(name);
        if (result.length >= 6) return result;
      }
    }
  }
  return result;
}

function images(item: Record<string, any>): string[] {
  if (!Array.isArray(item.images)) return [];
  return item.images.map((image: any) => image?.url).filter((url): url is string => typeof url === 'string').slice(0, 6);
}
