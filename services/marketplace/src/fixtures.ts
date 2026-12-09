import { shoppingFetchInputSchema, shoppingSearchInputSchema, productOfferSchema, eventsFetchInputSchema, eventsSearchInputSchema, eventAvailabilitySchema, MAX_LISTING_DESCRIPTION_LENGTH, MAX_THREADS_REPLY_COUNT, ownListingSchema, ownListingsAccountSchema, sellerSchema, threadsPostSchema, threadsProfileSchema, threadsReplySchema, threadsMentionsListInputSchema, threadsPostsListInputSchema, threadsRepliesListInputSchema, type ConversationMessage, type ConversationThread, type EventAvailability, type EventsSearchSort, type Listing, type OwnListing, type OwnListingsAccount, type ProductOffer, type ThreadsPost, type ThreadsProfile, type ThreadsReply } from './domain.js';
import type { EventsBackend, EventsSearchPage, SellerReputationObservation, ShoppingBackend, ThreadsBackend, ThreadsMentionPage, ThreadsPostPage, ThreadsReplyPage } from './backend.js';
import { canonicalHttpUrl } from './backend.js';

export const FIXTURE_CONVERSATIONS: readonly {
  thread: ConversationThread;
  messages: ConversationMessage[];
}[] = [
  {
    thread: {
      thread_id: 't-synth-0001',
      participants: ['Synthetic Seller'],
      preview: 'Is the bike still available?',
      item_id: 'fixture-bike-001'
    },
    messages: [
      { sender: 'other', sender_name: 'Synthetic Seller', text: 'Is the bike still available?', sent_at: '2025-03-06T10:00:00.000Z' },
      { sender: 'you', text: 'Yes, it is available.', sent_at: '2025-03-06T10:05:00.000Z' },
      { sender: 'other', sender_name: 'Synthetic Seller', text: 'Could I see it this weekend?', sent_at: '2025-03-06T10:10:00.000Z' }
    ]
  },
  {
    thread: {
      thread_id: 't-synth-0002',
      participants: ['Synthetic Buyer'],
      preview: 'Would you consider a lower price?'
    },
    messages: [
      { sender: 'you', text: 'Thanks for your interest.', sent_at: '2025-03-07T14:00:00.000Z' },
      { sender: 'other', sender_name: 'Synthetic Buyer', text: 'Would you consider a lower price?', sent_at: '2025-03-07T14:05:00.000Z' }
    ]
  },
  {
    thread: {
      thread_id: 't-synth-0003',
      participants: ['Synthetic Seller'],
      preview: 'I can pick up the chairs tomorrow.',
      item_id: 'fixture-chair-002'
    },
    messages: [
      { sender: 'other', sender_name: 'Synthetic Seller', text: 'I can pick up the chairs tomorrow.', sent_at: '2025-03-08T09:00:00.000Z' },
      { sender: 'you', text: 'Tomorrow works for me.', sent_at: '2025-03-08T09:10:00.000Z' }
    ]
  }
];

export const FIXTURE_OFFERS: readonly ProductOffer[] = [
  {
    provider: 'ebay', id: 'synth-solar-001', product_id: null,
    url: 'https://www.example.com/ebay/item/synth-solar-001', title: 'SYNTHETIC 100W solar panel demo offer',
    price: 42, currency: 'USD', condition: 'new', availability: 'in_stock', shipping_cost: 8, shipping_currency: 'USD',
    location: 'Synthetic warehouse', seller: { id: 'seller-synth-1', name: 'Synthetic Seller' },
    posted_at: '2025-01-01T00:00:00.000Z', updated_at: null, images: [], state: 'active'
  },
  {
    provider: 'ebay', id: 'synth-battery-002', product_id: 'product-synth-2',
    url: 'https://www.example.com/ebay/item/synth-battery-002', title: 'SYNTHETIC 12V battery sample',
    price: 19, currency: 'USD', condition: 'used', availability: 'in_stock', shipping_cost: null, shipping_currency: null,
    location: null, seller: null, posted_at: null, updated_at: null, images: [], state: 'active'
  },
  {
    provider: 'ebay', id: 'synth-meter-003', product_id: null,
    url: 'https://www.example.com/ebay/item/synth-meter-003', title: 'SYNTHETIC digital multimeter example',
    price: 0, currency: 'USD', condition: 'refurbished', availability: 'unknown', shipping_cost: 0, shipping_currency: 'USD',
    location: 'Example location', seller: { name: 'Demo Seller' },
    posted_at: null, updated_at: null, images: [], state: 'unknown'
  },
  {
    provider: 'ebay', id: 'synth-panel-004', product_id: null,
    url: 'https://www.example.com/ebay/item/synth-panel-004', title: 'SYNTHETIC compact solar panel',
    price: null, currency: 'USD', condition: 'unknown', availability: 'out_of_stock', shipping_cost: null, shipping_currency: null,
    location: null, seller: null, posted_at: null, updated_at: null, images: [], state: 'sold'
  },
  {
    provider: 'ebay', id: 'synth-battery-005', product_id: 'product-synth-5',
    url: 'https://www.example.com/ebay/item/synth-battery-005', title: 'SYNTHETIC rechargeable battery pack',
    price: 73, currency: 'USD', condition: 'new', availability: 'preorder', shipping_cost: 4, shipping_currency: 'USD',
    location: 'Demo depot', seller: { name: 'Sample Store' },
    posted_at: null, updated_at: null, images: [], state: 'pending'
  },
  {
    provider: 'ebay', id: 'synth-meter-006', product_id: null,
    url: 'https://www.example.com/ebay/item/synth-meter-006', title: 'SYNTHETIC multimeter calibration unit',
    price: 28, currency: 'USD', condition: 'used', availability: 'in_stock', shipping_cost: 2, shipping_currency: 'USD',
    location: null, seller: null, posted_at: null, updated_at: null, images: [], state: 'active'
  }
].map((offer) => productOfferSchema.parse(offer));

export class FixtureShoppingBackend implements ShoppingBackend {
  readonly name = 'fixture';

  search(input: ReturnType<typeof shoppingSearchInputSchema.parse>, _signal: AbortSignal): ProductOffer[] {
    const query = input.query.toLowerCase();
    return FIXTURE_OFFERS.filter((offer) => {
      const matchesText = offer.title.toLowerCase().includes(query);
      const matchesMin = input.min_price === undefined || (offer.price !== null && offer.price >= input.min_price);
      const matchesMax = input.max_price === undefined || (offer.price !== null && offer.price <= input.max_price);
      return matchesText && matchesMin && matchesMax;
    }).slice(0, input.limit);
  }

  fetch(input: ReturnType<typeof shoppingFetchInputSchema.parse>, _signal: AbortSignal): ProductOffer | null {
    if (input.id !== undefined) return FIXTURE_OFFERS.find((offer) => offer.id === input.id) ?? null;
    const target = canonicalHttpUrl(input.url!);
    return FIXTURE_OFFERS.find((offer) => canonicalHttpUrl(offer.url) === target) ?? null;
  }
}

export const FIXTURE_EVENTS: readonly EventAvailability[] = [
  {
    provider: 'ticketmaster', id: 'synth-event-001',
    url: 'https://example.com/events/synth-event-001', name: 'SYNTHETIC Evening Orchestra',
    starts_at: '2025-06-01T19:30:00.000Z', timezone: 'America/Los_Angeles',
    local_date: '2025-06-01', time_precision: 'instant',
    status: 'on_sale', price_min: 25, price_max: 95, currency: 'USD',
    venue: 'Synthetic Concert Hall', location: 'Portland, US',
    on_sale_start: '2025-03-01T17:00:00.000Z', on_sale_end: '2025-06-01T18:00:00.000Z',
    classifications: ['Music', 'Classical'], images: ['https://example.com/images/synth-event-001-a.jpg', 'https://example.com/images/synth-event-001-b.jpg']
  },
  {
    provider: 'ticketmaster', id: 'synth-event-002',
    url: 'https://example.com/events/synth-event-002', name: 'SYNTHETIC Comedy Night',
    starts_at: null, timezone: null,
    status: 'off_sale', price_min: 30, price_max: null, currency: 'USD',
    venue: 'Synthetic Comedy Club', location: 'Seattle, US',
    on_sale_start: null, on_sale_end: null,
    classifications: ['Arts & Theatre'], images: []
  },
  {
    provider: 'ticketmaster', id: 'synth-event-003',
    url: 'https://example.com/events/synth-event-003', name: 'SYNTHETIC Stadium Final',
    starts_at: '2025-07-15T02:00:00.000Z', timezone: 'America/New_York',
    local_date: '2025-07-14', time_precision: 'instant',
    status: 'sold_out', price_min: null, price_max: null, currency: null,
    venue: null, location: null,
    on_sale_start: null, on_sale_end: null,
    classifications: [], images: []
  },
  {
    provider: 'ticketmaster', id: 'synth-event-004',
    url: 'https://example.com/events/synth-event-004', name: 'SYNTHETIC Cancelled Matinee',
    starts_at: null, timezone: null,
    status: 'cancelled', price_min: null, price_max: null, currency: null,
    venue: 'Synthetic Theatre', location: 'Portland, US',
    on_sale_start: null, on_sale_end: null,
    classifications: [], images: []
  },
  {
    provider: 'ticketmaster', id: 'synth-event-005',
    url: 'https://example.com/events/synth-event-005', name: 'SYNTHETIC Postponed Festival',
    starts_at: '2025-08-20T18:00:00.000Z', timezone: 'America/Chicago',
    status: 'postponed', price_min: 55, price_max: 150, currency: 'USD',
    venue: 'Synthetic Fairgrounds', location: 'Chicago, US',
    on_sale_start: '2025-04-01T15:00:00.000Z', on_sale_end: null,
    classifications: ['Music', 'Festival'], images: ['https://example.com/images/synth-event-005.jpg']
  },
  {
    provider: 'ticketmaster', id: 'synth-event-006',
    url: 'https://example.com/events/synth-event-006', name: 'SYNTHETIC Gallery Opening',
    starts_at: '2025-05-10T23:00:00.000Z', timezone: 'Europe/London',
    status: 'unknown', price_min: null, price_max: null, currency: null,
    venue: null, location: 'London, GB',
    on_sale_start: null, on_sale_end: null,
    classifications: ['Arts & Theatre', 'Fine Art'], images: []
  },
  {
    provider: 'ticketmaster', id: 'synth-event-007',
    url: 'https://example.com/events/synth-event-007', name: 'SYNTHETIC Date-Only Recital',
    starts_at: null, timezone: 'Europe/Berlin',
    local_date: '2025-09-12', time_precision: 'date',
    status: 'on_sale', price_min: 18, price_max: 40, currency: 'EUR',
    venue: 'Synthetic Recital Hall', location: 'Berlin, DE',
    on_sale_start: null, on_sale_end: null,
    classifications: ['Music'], images: []
  }
].map((event) => eventAvailabilitySchema.parse(event));

// Synthetic search-filter metadata for events whose public location string may be null.
// City matching stays on the public location string; this table carries only the region codes.
const FIXTURE_EVENT_REGIONS = new Map<string, { state?: string; country?: string }>([
  ['synth-event-001', { state: 'OR', country: 'US' }],
  ['synth-event-002', { state: 'WA', country: 'US' }],
  ['synth-event-003', { state: 'NJ', country: 'US' }],
  ['synth-event-004', { state: 'OR', country: 'US' }],
  ['synth-event-005', { state: 'IL', country: 'US' }],
  ['synth-event-006', { country: 'GB' }],
  ['synth-event-007', { country: 'DE' }]
]);

// Undated (TBD/TBA) rows sort last in either direction; starts_at is schema-validated ISO with an offset.
// Compare parsed instants, not the ISO strings, so rows with unequal offsets still order correctly.
function sortFixtureEvents(events: EventAvailability[], sort: EventsSearchSort | undefined): EventAvailability[] {
  if (sort !== 'date_asc' && sort !== 'date_desc') return events;
  const direction = sort === 'date_asc' ? 1 : -1;
  return [...events].sort((a, b) => {
    if (a.starts_at === null || b.starts_at === null) return a.starts_at === b.starts_at ? 0 : a.starts_at === null ? 1 : -1;
    return (Date.parse(a.starts_at) - Date.parse(b.starts_at)) * direction;
  });
}

export class FixtureEventsBackend implements EventsBackend {
  readonly name = 'fixture';

  search(input: ReturnType<typeof eventsSearchInputSchema.parse>, _signal: AbortSignal): EventsSearchPage {
    const query = input.query.toLowerCase();
    const city = input.city?.toLowerCase();
    const classification = input.classification?.toLowerCase();
    const matching = FIXTURE_EVENTS.filter((event) => {
      const matchesText = event.name.toLowerCase().includes(query);
      const matchesCity = city === undefined || (event.location !== null && event.location.toLowerCase().includes(city));
      // String compare orders instants because starts_at is schema-validated ISO with an
      // offset and the date inputs are regex-validated YYYY-MM-DD. Undated (TBD/TBA) events
      // are excluded from any date-bounded search; they stay visible unbounded and via events_fetch.
      const startsOn = event.starts_at === null ? null : event.starts_at.slice(0, 10);
      const matchesStart = input.start_date === undefined || (startsOn !== null && startsOn >= input.start_date);
      const matchesEnd = input.end_date === undefined || (startsOn !== null && startsOn <= input.end_date);
      const region = FIXTURE_EVENT_REGIONS.get(event.id);
      const matchesCountry = input.country_code === undefined || region?.country === input.country_code;
      const matchesState = input.state_code === undefined || region?.state === input.state_code;
      const matchesClassification = classification === undefined || event.classifications.some((name) => name.toLowerCase() === classification);
      return matchesText && matchesCity && matchesStart && matchesEnd && matchesCountry && matchesState && matchesClassification;
    });
    const page = input.page ?? 0;
    const totalResults = matching.length;
    const totalPages = Math.ceil(totalResults / input.limit);
    // The fixture holds the exhaustive synthetic set, so it can always ground a coverage claim.
    return {
      events: sortFixtureEvents(matching, input.sort).slice(page * input.limit, page * input.limit + input.limit),
      coverage: { page, page_size: input.limit, total_results: totalResults, total_pages: totalPages, has_more: page + 1 < totalPages }
    };
  }

  fetch(input: ReturnType<typeof eventsFetchInputSchema.parse>, _signal: AbortSignal): EventAvailability | null {
    if (input.id !== undefined) return FIXTURE_EVENTS.find((event) => event.id === input.id) ?? null;
    const target = canonicalHttpUrl(input.url!);
    return FIXTURE_EVENTS.find((event) => canonicalHttpUrl(event.url) === target) ?? null;
  }
}

// Repeated synthetic sentence trimmed to exactly the documented fetch bound (#284):
// an at-cap description must exercise the "exactly at the cap is not truncated" boundary.
const exactCapSentence = 'Synthetic fixture filler sentence toward the documented fetch bound. ';
const exactCapDescription = exactCapSentence
  .repeat(Math.ceil(MAX_LISTING_DESCRIPTION_LENGTH / exactCapSentence.length))
  .slice(0, MAX_LISTING_DESCRIPTION_LENGTH);

export const FIXTURE_LISTINGS: readonly Listing[] = [
  {
    id: 'fixture-bike-001',
    url: 'https://example.com/marketplace/listing/fixture-bike-001',
    title: 'Vintage road bike',
    price: 240,
    currency: 'USD',
    location: 'Portland, OR',
    posted_at: '2025-03-04T10:00:00.000Z',
    updated_at: '2025-03-05T12:30:00.000Z',
    description: 'Steel frame road bike, tuned and ready to ride. Synthetic fixture listing.',
    images: ['https://example.com/images/fixture-bike-001.jpg'],
    seller: { id: 'fixture-seller-01', name: 'Fixture Seller' },
    state: 'active',
    condition: 'used_good'
  },
  {
    id: 'fixture-chair-002',
    url: 'https://example.com/marketplace/listing/fixture-chair-002',
    title: 'Pair of oak dining chairs',
    price: 80,
    currency: 'USD',
    location: 'Seattle, WA',
    posted_at: '2025-02-10T09:15:00.000Z',
    updated_at: null,
    description: 'Two solid oak chairs with a few marks from use. Synthetic fixture listing.',
    images: ['https://example.com/images/fixture-chair-002.jpg'],
    seller: null,
    state: 'pending',
    condition: 'used_fair'
  },
  {
    id: 'fixture-camera-003',
    url: 'https://example.com/marketplace/listing/fixture-camera-003',
    title: '35mm film camera',
    price: null,
    currency: 'USD',
    location: 'Portland, OR',
    posted_at: '2025-01-28T16:45:00.000Z',
    updated_at: null,
    description: 'Mechanical film camera; message for details. Synthetic fixture listing.',
    images: [],
    seller: null,
    state: 'unknown'
  },
  {
    id: 'fixture-lamp-004',
    url: 'https://example.com/marketplace/listing/fixture-lamp-004',
    title: 'Mid-century desk lamp',
    price: 35,
    currency: 'USD',
    location: 'Portland, OR',
    posted_at: '2024-12-12T08:00:00.000Z',
    updated_at: '2025-01-03T14:00:00.000Z',
    seller: null,
    description: 'Small brass desk lamp in working condition. Synthetic fixture listing.',
    images: ['https://example.com/images/fixture-lamp-004.jpg'],
    state: 'sold',
    condition: 'refurbished'
  },
  {
    id: 'fixture-shelf-005',
    url: 'https://example.com/marketplace/listing/fixture-shelf-005',
    title: 'Pine bookshelf',
    price: 55,
    currency: 'USD',
    location: 'Tacoma, WA',
    posted_at: '2025-03-11T11:20:00.000Z',
    updated_at: null,
    description: 'Five-shelf pine bookcase with adjustable shelves. Synthetic fixture listing.',
    images: ['https://example.com/images/fixture-shelf-005.jpg'],
    seller: { name: 'Example Seller', url: 'https://example.com/sellers/fixture-seller-05' },
    state: 'active'
  },
  {
    id: 'fixture-sofa-006',
    url: 'https://example.com/marketplace/listing/fixture-sofa-006',
    title: 'Blue two-seat sofa',
    price: 325,
    currency: 'USD',
    location: 'Eugene, OR',
    posted_at: '2025-03-18T13:00:00.000Z',
    updated_at: null,
    seller: null,
    description: 'Compact blue fabric sofa, smoke-free home. Synthetic fixture listing.',
    images: [],
    state: 'removed'
  },
  {
    id: 'fixture-desk-007',
    url: 'https://example.com/marketplace/listing/fixture-desk-007',
    title: 'SYNTHETIC drafting desk',
    price: 145,
    currency: 'USD',
    location: 'Bend, OR',
    posted_at: '2025-04-02T10:00:00.000Z',
    updated_at: null,
    description: `SYNTHETIC fixture listing: a solid-wood drafting desk with three drawers, a tilt top, and a steel crank mechanism tested through its full synthetic range of motion.
The laminate work surface was refinished in a licensed demo shop and shows even wear consistent with staged display use, with a matching tone across every panel and edge.
Drawers slide smoothly on their original metal runners, each one seats flush when closed, and the frame is square with tight joints and intact leveling feet.
Seller note: there is a hairline crack near the back left corner of the top panel; it is sealed, stable, and reflected in the asking price.`,
    images: ['https://example.com/images/fixture-desk-007.jpg'],
    seller: { name: 'Example Seller' },
    state: 'active'
  },
  {
    id: 'fixture-frame-008',
    url: 'https://example.com/marketplace/listing/fixture-frame-008',
    title: 'SYNTHETIC oversized picture frame',
    price: 18,
    currency: 'USD',
    location: 'Salem, OR',
    posted_at: '2025-04-05T09:30:00.000Z',
    updated_at: null,
    description: exactCapDescription,
    images: [],
    seller: null,
    state: 'active'
  },
  {
    id: 'fixture-stool-009',
    url: 'https://example.com/marketplace/listing/fixture-stool-009',
    title: 'SYNTHETIC bar stool',
    price: 22,
    currency: 'USD',
    location: 'Spokane, WA',
    posted_at: '2025-04-07T15:45:00.000Z',
    updated_at: null,
    description: '',
    images: [],
    seller: null,
    state: 'unknown'
  }
];

// Saved-listing discovery (#279). Synthetic save order for the caller's own bookmarks: listing ids
// referring to FIXTURE_LISTINGS (canonical ids reused, never re-derived), one deliberate repeat to
// exercise deduplication, and an id with no match in the catalog — a saved-but-unavailable bookmark
// the reference implementation must report in `unavailable_ids`. The fixture holds this whole set
// by construction, which is the proof behind its 'complete' coverage.
export const FIXTURE_SAVED_LISTINGS: readonly string[] = [
  'fixture-bike-001',
  'fixture-sofa-006',
  'fixture-bike-001',
  'fixture-gone-404',
  'fixture-camera-003',
  'fixture-lamp-004'
];

// Own-listings discovery (#222). The operator's OWN seller-management listings, synthetic and
// distinct from the public catalog and the saved bookmarks: every seller-facing status is represented
// (two active, one pending, one sold, one unpublished draft with a null url), so the status filter
// and pagination are exercised end to end. Ids carry the `fixture-own-` prefix to make clear these
// are seller-side records, not the `marketplace_fetch` catalog. Parsed through `ownListingSchema` so
// the fixtures cannot drift from the contract.
export const FIXTURE_OWN_LISTINGS_ACCOUNT: OwnListingsAccount = ownListingsAccountSchema.parse({
  id: 'fixture-account-self',
  name: 'Fixture Seller Account'
});

export const FIXTURE_OWN_LISTINGS: readonly OwnListing[] = [
  {
    id: 'fixture-own-bike-001',
    status: 'active',
    title: 'Vintage road bike',
    price: 240,
    currency: 'USD',
    location: 'Portland, OR',
    url: 'https://example.com/marketplace/listing/fixture-own-bike-001',
    posted_at: '2025-03-04T10:00:00.000Z',
    updated_at: '2025-03-05T12:30:00.000Z'
  },
  {
    id: 'fixture-own-chair-002',
    status: 'pending',
    title: 'Pair of oak dining chairs',
    price: 80,
    currency: 'USD',
    location: 'Seattle, WA',
    url: 'https://example.com/marketplace/listing/fixture-own-chair-002',
    posted_at: '2025-03-09T09:15:00.000Z',
    updated_at: null
  },
  {
    id: 'fixture-own-lamp-003',
    status: 'sold',
    title: 'Mid-century desk lamp',
    price: 35,
    currency: 'USD',
    location: 'Portland, OR',
    url: 'https://example.com/marketplace/listing/fixture-own-lamp-003',
    posted_at: '2024-12-12T08:00:00.000Z',
    updated_at: '2025-01-03T14:00:00.000Z'
  },
  {
    id: 'fixture-own-draft-004',
    status: 'draft',
    title: 'Unpublished kayak draft',
    price: 120,
    currency: 'USD',
    location: 'Bend, OR',
    url: null,
    posted_at: null,
    updated_at: '2025-03-20T16:00:00.000Z'
  },
  {
    id: 'fixture-own-shelf-005',
    status: 'active',
    title: 'Pine bookshelf',
    price: 55,
    currency: 'USD',
    location: 'Tacoma, WA',
    url: 'https://example.com/marketplace/listing/fixture-own-shelf-005',
    posted_at: '2025-03-11T11:20:00.000Z',
    updated_at: null
  }
].map((listing) => ownListingSchema.parse(listing));

// Seller reputation observations (#278). Synthetic sanitized seller-page readings whose seller
// identities reuse the FIXTURE_LISTINGS sellers, so the lookup's source-to-seller identity check
// is exercised end to end: a full observation for the bike's seller (rating attributes bounded
// by the verified count) and a verified-empty one for the shelf's seller — the observed "no
// ratings yet" state, rating null with a verified zero count and no attributes, never a guessed
// zero average. The seller shape is schema-parsed so a fixture cannot drift from the listing
// contract. Contradictory readings (mismatched seller, ambiguous rating, unverified zero) are
// constructed in tests, not stored here.
export const FIXTURE_SELLER_REPUTATION_OBSERVATIONS: readonly SellerReputationObservation[] = [
  {
    listing_id: 'fixture-bike-001',
    seller: { id: 'fixture-seller-01', name: 'Fixture Seller' },
    rating: 4.8,
    rating_count: 26,
    feedback: [{ label: 'Positive', count: 25 }, { label: 'Negative', count: 1 }]
  },
  {
    listing_id: 'fixture-shelf-005',
    seller: { name: 'Example Seller', url: 'https://example.com/sellers/fixture-seller-05' },
    rating: null,
    rating_count: 0,
    feedback: []
  }
].map((observation) => ({ ...observation, seller: sellerSchema.parse(observation.seller) }));

// Threads (Meta) social surface (#84). Read-only fixture data — synthetic identifiers,
// synthetic timestamps, no real Threads content. The shape mirrors the live contract
// (`threadsPostSchema` / `threadsReplySchema`) and is re-parsed through the schema so
// fixtures cannot drift away from the documented contract.
export const FIXTURE_THREADS_POSTS: readonly ThreadsPost[] = [
  {
    provider: 'threads',
    id: 'synth-thread-001',
    threads_user_id: 'synth-owner-id-1001',
    permalink: 'https://www.threads.net/@synth_user/post/synth-thread-001',
    text: 'Synthetic fixture thread: short text post about a sun lamp.',
    media_type: 'TEXT_POST',
    media_urls: [],
    reply_count: 4,
    like_count: 22,
    posted_at: '2025-04-01T09:30:00.000Z'
  },
  {
    provider: 'threads',
    id: 'synth-thread-002',
    threads_user_id: 'synth-owner-id-1001',
    permalink: 'https://www.threads.net/@synth_user/post/synth-thread-002',
    text: 'Synthetic fixture thread: image post with no caption counts.',
    media_type: 'IMAGE',
    media_urls: ['https://www.threads.net/synth-image-002.jpg'],
    reply_count: null,
    like_count: null,
    posted_at: '2025-04-02T17:15:00.000Z'
  },
  {
    provider: 'threads',
    id: 'synth-thread-003',
    threads_user_id: 'synth-owner-id-1001',
    permalink: 'https://www.threads.net/@synth_user/post/synth-thread-003',
    text: 'Synthetic fixture thread: video post with bounded media list.',
    media_type: 'VIDEO',
    media_urls: ['https://www.threads.net/synth-video-003.mp4', 'https://www.threads.net/synth-thumbnail-003.jpg'],
    reply_count: 0,
    like_count: 5,
    posted_at: null
  },
  {
    provider: 'threads',
    id: 'synth-thread-004',
    threads_user_id: 'synth-owner-id-1001',
    permalink: 'https://www.threads.net/@synth_user/post/synth-thread-004',
    text: 'Synthetic fixture thread: repost facade with unknown media type.',
    media_type: 'REPOST_FACADE',
    media_urls: [],
    reply_count: 2,
    like_count: 8,
    posted_at: '2025-04-04T08:00:00.000Z'
  }
].map((post) => threadsPostSchema.parse(post));

export const FIXTURE_THREADS_REPLIES: readonly ThreadsReply[] = [
  {
    provider: 'threads',
    id: 'synth-reply-001',
    media_id: 'synth-thread-001',
    permalink: 'https://www.threads.net/@synth_user/reply/synth-reply-001',
    threads_user_id: 'synth-owner-id-2001',
    text: 'Synthetic fixture reply: this is the first reply on synth-thread-001.',
    media_type: 'TEXT_POST',
    media_urls: [],
    posted_at: '2025-04-01T10:00:00.000Z'
  },
  {
    provider: 'threads',
    id: 'synth-reply-002',
    media_id: 'synth-thread-001',
    permalink: 'https://www.threads.net/@synth_friend/post/synth-reply-002',
    threads_user_id: 'synth-owner-id-2002',
    text: 'Synthetic fixture reply: image reply with one media url.',
    media_type: 'IMAGE',
    media_urls: ['https://www.threads.net/synth-reply-image-002.jpg'],
    posted_at: '2025-04-01T10:30:00.000Z'
  }
].map((reply) => threadsReplySchema.parse(reply));

// Mentions fixture (#189): posts by synthetic OTHER profiles that tagged the operator.
// The author ids deliberately differ from the operator's `synth-owner-id-1001` so tests
// can assert a mention's `threads_user_id` is the author, never the operator.
export const FIXTURE_THREADS_MENTIONS: readonly ThreadsPost[] = [
  {
    provider: 'threads',
    id: 'synth-mention-001',
    threads_user_id: 'synth-owner-id-3001',
    permalink: 'https://www.threads.net/@synth_friend_a/post/synth-mention-001',
    text: 'Synthetic fixture mention: @synth_user should see this sun lamp thread.',
    media_type: 'TEXT_POST',
    media_urls: [],
    reply_count: 1,
    like_count: 3,
    posted_at: '2025-04-03T12:00:00.000Z'
  },
  {
    provider: 'threads',
    id: 'synth-mention-002',
    threads_user_id: 'synth-owner-id-3002',
    permalink: 'https://www.threads.net/@synth_friend_b/post/synth-mention-002',
    text: null,
    media_type: 'IMAGE',
    media_urls: ['https://www.threads.net/synth-mention-image-002.jpg'],
    reply_count: null,
    like_count: null,
    posted_at: '2025-04-05T18:30:00.000Z'
  }
].map((mention) => threadsPostSchema.parse(mention));

// Own profile fixture (#283): the synthetic account the fixture posts and mentions belong to.
// The id matches the posts' `synth-owner-id-1001` so downstream anchoring reads the same.
export const FIXTURE_THREADS_PROFILE: ThreadsProfile = threadsProfileSchema.parse({
  provider: 'threads',
  id: 'synth-owner-id-1001',
  username: 'synth_user',
  display_name: 'Synthetic Fixture User',
  biography: 'Synthetic fixture profile biography for the own-account lookup.',
  profile_picture_url: 'https://www.threads.net/synth-profile-picture.jpg',
  is_verified: false
});

export class FixtureThreadsBackend implements ThreadsBackend {
  readonly name = 'fixture';

  listOwnPosts(input: ReturnType<typeof threadsPostsListInputSchema.parse>, _signal: AbortSignal): ThreadsPostPage {
    const since = input.since;
    // Calendar-date compare is safe because `posted_at` is schema-validated ISO 8601 with an
    // offset and `since` is regex-validated YYYY-MM-DD. Posts with no timestamp are excluded
    // from a bounded query rather than assumed recent.
    const matching = since === undefined
      ? [...FIXTURE_THREADS_POSTS]
      : FIXTURE_THREADS_POSTS.filter((post) => post.posted_at !== null && post.posted_at.slice(0, 10) >= since);
    const posts = matching.slice(0, input.limit);
    return { posts, truncated: matching.length > posts.length };
  }

  listReplies(input: ReturnType<typeof threadsRepliesListInputSchema.parse>, _signal: AbortSignal): ThreadsReplyPage {
    const matching = FIXTURE_THREADS_REPLIES.filter((reply) => reply.media_id === input.media_id);
    const replies = matching.slice(0, MAX_THREADS_REPLY_COUNT);
    return { replies, truncated: matching.length > replies.length };
  }

  listMentions(input: ReturnType<typeof threadsMentionsListInputSchema.parse>, _signal: AbortSignal): ThreadsMentionPage {
    const since = input.since;
    // Same calendar-date compare as listOwnPosts; mentions without a timestamp are
    // excluded from a bounded query rather than assumed recent.
    const matching = since === undefined
      ? [...FIXTURE_THREADS_MENTIONS]
      : FIXTURE_THREADS_MENTIONS.filter((mention) => mention.posted_at !== null && mention.posted_at.slice(0, 10) >= since);
    const mentions = matching.slice(0, input.limit);
    return { mentions, truncated: matching.length > mentions.length };
  }

  getOwnProfile(_signal: AbortSignal): ThreadsProfile {
    return FIXTURE_THREADS_PROFILE;
  }
}
