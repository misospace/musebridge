import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { FixtureBackend, type ConversationBackend, type EventsBackend, type MautrixMetaBackend, type MarketplaceBackend, type ShoppingBackend, type ThreadsBackend } from './backend.js';
import { FixtureEventsBackend, FixtureShoppingBackend, FixtureThreadsBackend } from './fixtures.js';
import { EbayClient, validateEbayDeliveryDestination, type EbayDeliveryDestination } from './ebay.js';
import { EbayShoppingBackend } from './ebay-backend.js';
import { ebayMarketplace, isEbayMarketplaceId, parseEbayMarketplaceId, type EbayMarketplaceId } from './ebay-market.js';
import { TicketmasterClient } from './ticketmaster.js';
import { TicketmasterEventsBackend } from './ticketmaster-backend.js';
import { ThreadsClient } from './threads.js';
import { ThreadsApiBackend } from './threads-backend.js';
import { FacebookMarketplaceBackend } from './facebook-marketplace-backend.js';
import { FacebookMessengerBackend } from './facebook-messenger-backend.js';
import { MautrixMetaClient, isLoopbackTransportHost, isValidMautrixMetaServiceToken } from './mautrix-meta.js';
import { MautrixMetaApiBackend } from './mautrix-meta-backend.js';
import { FacebookLoginCircuitBreaker } from './facebook-login-circuit-breaker.js';
import type { FacebookMarket } from './facebook-marketplace-url.js';
import { backendNameSchema, SERVICE_VERSION } from './domain.js';
import { BrowserSessionManager, canonicalProfileDirIdentity } from './browser.js';
import { FACEBOOK_MESSENGER_INBOX_PATH, FACEBOOK_ORIGIN, FacebookSessionProbe, toProviderSessionAssessment } from './facebook.js';
import { DenyAllAuthorizer, HmacGrantAuthorizer, type ActionAuthorizer, type ActionRequest } from './authorization.js';
import { FileGrantConsumptionStore, type GrantConsumptionStore } from './grant-state.js';
import {
  FACEBOOK_LOGIN_WAIT_DEFAULT_MS,
  FacebookCredentialLogin,
  facebookCredentialsFromEnv,
  type FacebookCredentials
} from './facebook-login.js';
import { registerMarketplaceTools } from './tools.js';
import { ReauthManager, ProcessReauthRuntime, REAUTH_LEASE_DEFAULT_MS, REAUTH_LEASE_MAX_MS, type ReauthRuntime } from './reauth.js';
import { createReauthAdminServer, type ReauthAdminServer } from './admin.js';
import { buildSourceOffer, buildSourceOfferInstructions, SOURCE_OFFER_ROUTE } from './source-offer.js';

const MAX_REQUEST_BODY_SIZE = 64 * 1024;
const REAUTH_SHUTDOWN_TIMEOUT_MS = 10_000;
const BODY_ERROR = Symbol('body-error');

export interface ServiceOptions {
  backend?: MarketplaceBackend;
  backendKind?: 'fixture' | 'facebook';
  shoppingBackendKind?: 'fixture' | 'ebay';
  shopping?: ShoppingBackend;
  /**
   * Optional operator-configured eBay buyer destination (#287), deployment-scoped. The
   * `EBAY_DELIVERY_COUNTRY` (ISO 3166-1 alpha-2) and `EBAY_DELIVERY_POSTAL_CODE` environment
   * variables are the environment form; these seams are the test/injection form. They are sent
   * only to eBay's Browse API and are never logged, echoed in status/tool output, or inferred from
   * a listing or memory. Absent (the default) preserves the prior origin-side behavior.
   */
  ebayDeliveryCountry?: string;
  ebayDeliveryPostalCode?: string;
  /** Deployment-scoped eBay Browse marketplace (#286); environment form `EBAY_MARKETPLACE_ID`. Defaults to EBAY_US/USD. */
  ebayMarketplaceId?: EbayMarketplaceId;
  eventsBackendKind?: 'fixture' | 'ticketmaster';
  events?: EventsBackend;
  threadsBackendKind?: 'fixture' | 'threads';
  threads?: ThreadsBackend;
  /** Explicit operator acknowledgement that the live Threads backend was validated against the current Meta reference; the live backend is refused unless this is true (or THREADS_LIVE_VALIDATED=1). */
  threadsLiveValidated?: boolean;
  facebookMarkets?: readonly FacebookMarket[];
  host?: string;
  port?: number;
  logger?: Pick<Console, 'error'>;
  backendTimeoutMs?: number;
  browser?: BrowserSessionManager;
  browserProfileDir?: string;
  reauth?: ReauthManager;
  adminPort?: number;
  reauthLeaseMs?: number;
  reauthViewerPort?: number;
  /** Internal dependency/test seams; not environment variables or tool inputs. */
  reauthTargetUrl?: string;
  reauthRuntime?: ReauthRuntime;
  /** Internal dependency/test seam; not an environment variable or tool input. */
  facebookBaseUrl?: string;
  /** Internal dependency/test seam; not an environment variable or tool input. */
  facebookCredentials?: FacebookCredentials;
  facebookLoginWaitMs?: number;
  /** Internal dependency/test seams for the isolated Messenger surface. */
  messengerEnabled?: boolean;
  messengerProbeOnly?: boolean;
  messengerProfileDir?: string;
  messengerBrowser?: BrowserSessionManager;
  messengerProbe?: FacebookSessionProbe;
  messengerBaseUrl?: string;
  /** Internal dependency/test seams for the messenger scope's interactive reauth loop. */
  messengerReauthRuntime?: ReauthRuntime;
  /** Internal dependency/test seam for the messenger scope's interactive reauth loop. When omitted, the loop lands on the messenger inbox path (same landing as the messenger session probe); this override takes precedence, and its side effects are the operator's responsibility. */
  messengerReauthTargetUrl?: string;
  messengerReauthAdminPort?: number;
  messengerReauthViewerPort?: number;
  /**
   * Messenger conversation transport selection (#195). Defaults to `'browser'`, the shipped
   * browser-backed path; `process.env.MESSENGER_TRANSPORT` is the environment form.
   * `'mautrix-meta'` selects the experimental, disabled-by-default transport and is refused
   * unless the operator has also explicitly acknowledged the Meta account-risk boundary
   * (the `mautrixMetaRiskAcknowledged` seam or `MAUTRIX_META_RISK_ACK=1`).
   */
  messengerTransport?: 'browser' | 'mautrix-meta';
  /** Explicit operator acknowledgement that the `mautrix-meta` transport presents Meta with an unofficial client carrying account risk; the experimental transport refuses to start without it (or `MAUTRIX_META_RISK_ACK=1`). */
  mautrixMetaRiskAcknowledged?: boolean;
  /**
   * Service credential for Musebridge's own `mautrix-meta` transport service; it is never a
   * Meta credential. Environment-only (`MAUTRIX_META_SERVICE_TOKEN`), read at assembly time,
   * and never logged, never returned in tool output, and never persisted. A non-loopback
   * transport destination requires it, and a loopback destination needs none.
   */
  mautrixMetaServiceToken?: string;
  /** Internal dependency/test seam for the read-only `mautrix-meta` provider boundary. When omitted and the transport is selected, the service constructs the HTTP backend over `MAUTRIX_META_BASE_URL`. Supplying it requires `messengerTransport: 'mautrix-meta'`. */
  metaConversations?: MautrixMetaBackend;
  /** Per-call host seam for approval grants; receives the validated action request (including the payload digest) so a host can correlate it with its own approval records. Grants must come from the host, never from tool arguments; this service does not issue grants. */
  approvalGrant?: (request: ActionRequest) => unknown;
  /**
   * Write-action authorizer for `send` tools. When omitted, the service
   * installs the production HMAC grant verifier when a non-empty grant-issuer
   * secret (seam or GRANT_ISSUER_SECRET) is configured AND durable grant
   * consumption state is available (the `grantConsumptionStore` seam or the
   * GRANT_STATE_PATH directory); a configured secret without durable state
   * installs the fail-closed deny-all authorizer (with one warning), as does a
   * secret-less deployment.
   */
  authorizer?: ActionAuthorizer;
  /** Shared grant-issuer secret seam for the production HMAC grant verifier; not an environment variable or tool input. Read at assembly time. */
  grantIssuerSecret?: string;
  /**
   * Durable single-use grant consumption state for the production HMAC grant
   * verifier; not an environment variable or tool input. When omitted and
   * GRANT_STATE_PATH names a directory, the service constructs a
   * FileGrantConsumptionStore over that directory. The verifier requires an
   * explicit store and never falls back to in-memory state; an in-memory store
   * is process-local and replayable across a restart or a second replica, so
   * it is for tests/dev only.
   */
  grantConsumptionStore?: GrantConsumptionStore;
  /**
   * Exact revision the running build was made from, used by the AGPL source offer; the
   * environment form is SOURCE_REVISION, read at assembly time. Not a tool input.
   */
  sourceRevision?: string;
  /**
   * Repository that holds the source of this deployment's build, used by the AGPL source offer;
   * the environment form is SOURCE_REPOSITORY_URL, read at assembly time. A fork sets it to its
   * own repository; unconfigured means the offer claims no source location. Not a tool input.
   */
  sourceRepositoryUrl?: string;
}

export interface MarketplaceService {
  readonly server: HttpServer;
  readonly host: string;
  readonly port: number;
  readonly browser: BrowserSessionManager;
  readonly facebook: FacebookSessionProbe;
  readonly loginGate: FacebookLoginCircuitBreaker;
  readonly reauth: ReauthManager;
  readonly admin: ReauthAdminServer;
  readonly messengerBrowser?: BrowserSessionManager;
  readonly messengerProbe?: FacebookSessionProbe;
  readonly messengerReauth?: ReauthManager;
  readonly messengerAdmin?: ReauthAdminServer;
  readonly shopping: ShoppingBackend;
  readonly events: EventsBackend;
  readonly threads: ThreadsBackend;
  /** Present only when the experimental mautrix-meta transport passed its two-part gate (#195). */
  readonly metaConversations?: MautrixMetaBackend;
  close(): Promise<void>;
  address(): ReturnType<HttpServer['address']>;
}

export function createMarketplaceService(options: ServiceOptions = {}): MarketplaceService {
  // Read here at assembly time rather than at module load: a malformed value fails this call, not the import (#298).
  const host = options.host ?? parseHost(process.env.HOST);
  const port = options.port ?? parseConfiguredPort(process.env.PORT, 'PORT', 8080);
  const backendTimeoutMs = options.backendTimeoutMs ?? parseBackendTimeout(process.env.BACKEND_TIMEOUT_MS);
  const adminPort = options.adminPort ?? parseConfiguredPort(process.env.REAUTH_ADMIN_PORT, 'REAUTH_ADMIN_PORT', 8787);
  const viewerPort = options.reauthViewerPort ?? parseConfiguredPort(process.env.REAUTH_VIEWER_PORT, 'REAUTH_VIEWER_PORT', 6080);
  const leaseMs = options.reauthLeaseMs ?? parseReauthLease(process.env.REAUTH_LEASE_MS);
  const messengerReauthAdminPort = options.messengerReauthAdminPort ?? parseConfiguredPort(process.env.MESSENGER_REAUTH_ADMIN_PORT, 'MESSENGER_REAUTH_ADMIN_PORT', 8788);
  const messengerReauthViewerPort = options.messengerReauthViewerPort ?? parseConfiguredPort(process.env.MESSENGER_REAUTH_VIEWER_PORT, 'MESSENGER_REAUTH_VIEWER_PORT', 0);
  if (options.backend !== undefined && options.backendKind === 'facebook') {
    throw new TypeError('backend and backendKind cannot both select a backend');
  }
  if (options.facebookCredentials !== undefined &&
      (!options.facebookCredentials.username.trim() || !options.facebookCredentials.password.trim())) {
    throw new TypeError('FACEBOOK_USERNAME and FACEBOOK_PASSWORD must be set together');
  }
  const selectedBackendKind = options.backendKind ?? parseBackendKind(process.env.MARKETPLACE_BACKEND);
  const shoppingBackendKind = options.shoppingBackendKind ?? parseShoppingBackendKind(process.env.SHOPPING_BACKEND);
  if (options.shopping !== undefined && options.shoppingBackendKind !== undefined) {
    throw new TypeError('shopping and shoppingBackendKind cannot both select a backend');
  }
  // The marketplace is resolved even when a host injects the backend, so an invalid
  // EBAY_MARKETPLACE_ID fails startup the same way regardless of assembly path (#286).
  // The seam carries no runtime type, so it is allowlist-checked before use as well.
  if (options.ebayMarketplaceId !== undefined && !isEbayMarketplaceId(options.ebayMarketplaceId)) {
    throw new RangeError('ebayMarketplaceId must be one of: EBAY_US, EBAY_CA');
  }
  const ebayMarketplaceId = options.ebayMarketplaceId ?? parseEbayMarketplaceId(process.env.EBAY_MARKETPLACE_ID);
  const shopping = options.shopping ?? (shoppingBackendKind === 'ebay'
    ? new EbayShoppingBackend(new EbayClient({
      clientId: requiredEnv('EBAY_CLIENT_ID'),
      clientSecret: requiredEnv('EBAY_CLIENT_SECRET'),
      destination: resolveEbayDestination(options),
      marketplaceId: ebayMarketplaceId
    }))
    : new FixtureShoppingBackend());
  const eventsBackendKind = options.eventsBackendKind ?? parseEventsBackendKind(process.env.EVENTS_BACKEND);
  if (options.events !== undefined && options.eventsBackendKind !== undefined) {
    throw new TypeError('events and eventsBackendKind cannot both select a backend');
  }
  const events = options.events ?? (eventsBackendKind === 'ticketmaster'
    ? new TicketmasterEventsBackend(new TicketmasterClient({ apiKey: requiredEnv('TICKETMASTER_API_KEY') }))
    : new FixtureEventsBackend());
  const threadsBackendKind = options.threadsBackendKind ?? parseThreadsBackendKind(process.env.THREADS_BACKEND);
  if (options.threads !== undefined && options.threadsBackendKind !== undefined) {
    throw new TypeError('threads and threadsBackendKind cannot both select a backend');
  }
  // The live Threads backend is gated on two parts, in order: (1) both THREADS_ACCESS_TOKEN
  // and THREADS_USER_ID must be non-empty — a missing pair is a typed RangeError, not a
  // silent empty success (#84), and this is checked first so a half-configured deployment
  // still reports the missing credential; (2) the operator must explicitly acknowledge that
  // the connector was validated against the current Meta reference (THREADS_LIVE_VALIDATED=1
  // or the seam), because the endpoints and field shapes are documented but unverified.
  // The fixture backend stays default, and the gate value is only parsed on the live path.
  const liveThreadsBackend = (): ThreadsApiBackend => {
    const client = new ThreadsClient({
      accessToken: requiredEnv('THREADS_ACCESS_TOKEN'),
      threadsUserId: requiredEnv('THREADS_USER_ID')
    });
    const threadsLiveValidated = options.threadsLiveValidated ?? parseThreadsLiveValidated(process.env.THREADS_LIVE_VALIDATED);
    if (!threadsLiveValidated) {
      throw new RangeError('THREADS_LIVE_VALIDATED=1 is required to select the live Threads backend; complete the operator live-validation checklist first.');
    }
    return new ThreadsApiBackend(client);
  };
  const threads = options.threads ?? (threadsBackendKind === 'threads'
    ? liveThreadsBackend()
    : new FixtureThreadsBackend());
  // The experimental mautrix-meta Messenger transport (#195), installed only through a
  // two-part gate, checked in order, mirroring the live-Threads gate: (1) explicit provider
  // selection — `MESSENGER_TRANSPORT=mautrix-meta` or the seam; unset keeps the browser
  // transport exactly as shipped and starts nothing here; (2) explicit operator
  // acknowledgement of the Meta account-risk boundary — `MAUTRIX_META_RISK_ACK=1` or the
  // seam, whose absence is a typed `RangeError` naming the variable. The acknowledgement is
  // parsed on the experimental path only; a browser deployment never touches it. The gate
  // value is checked before the base URL so a half-configured deployment reports the missing
  // acknowledgement first. After the destination, the live path checks the service
  // credential: a transport service that is not on loopback must be authenticated, and a
  // loopback sidecar needs no credential. The credential is a secret between Musebridge and
  // its own transport service, so it is never logged and never echoed in an error.
  const messengerTransport = options.messengerTransport ?? parseMessengerTransport(process.env.MESSENGER_TRANSPORT);
  if (options.metaConversations !== undefined && messengerTransport !== 'mautrix-meta') {
    throw new TypeError('metaConversations requires messengerTransport "mautrix-meta"');
  }
  let metaConversations: MautrixMetaBackend | undefined;
  if (messengerTransport === 'mautrix-meta') {
    const mautrixMetaRiskAcknowledged = options.mautrixMetaRiskAcknowledged ?? parseMautrixMetaRiskAck(process.env.MAUTRIX_META_RISK_ACK);
    if (!mautrixMetaRiskAcknowledged) {
      throw new RangeError('MAUTRIX_META_RISK_ACK=1 is required to select the experimental mautrix-meta Messenger transport; it presents Meta with an unofficial client carrying account risk (docs/mautrix-meta-transport-evaluation.md §6). Enable it only with deliberate operator acknowledgement.');
    }
    // The service credential gate: the destination is checked before the client exists, so a
    // transport service that leaves the host never starts an unauthenticated client. Only the
    // live path has a destination and a credential; an injected boundary backend has neither.
    if (options.metaConversations === undefined) {
      const metaBaseUrl = requiredEnv('MAUTRIX_META_BASE_URL');
      const metaServiceToken = readMautrixMetaServiceToken(options.mautrixMetaServiceToken, process.env.MAUTRIX_META_SERVICE_TOKEN);
      if (metaServiceToken !== undefined && !isValidMautrixMetaServiceToken(metaServiceToken)) {
        throw new RangeError('MAUTRIX_META_SERVICE_TOKEN must be 1 to 512 printable ASCII characters (0x21 to 0x7E)');
      }
      if (!isLoopbackTransportHost(metaBaseUrl) && metaServiceToken === undefined) {
        throw new RangeError('MAUTRIX_META_SERVICE_TOKEN is required when MAUTRIX_META_BASE_URL points at a destination that is not loopback; the experimental transport refuses to start without it');
      }
      metaConversations = new MautrixMetaApiBackend({
        client: new MautrixMetaClient({
          baseUrl: metaBaseUrl,
          ...(metaServiceToken === undefined ? {} : { serviceToken: metaServiceToken })
        })
      });
    } else {
      metaConversations = options.metaConversations;
    }
  }
  const loginWaitMs = options.facebookLoginWaitMs ?? parseLoginWaitMs(process.env.FACEBOOK_LOGIN_WAIT_SECONDS);
  if (!Number.isSafeInteger(loginWaitMs) || loginWaitMs <= 0) {
    throw new RangeError('facebookLoginWaitMs must be a positive safe integer');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError('port must be an integer between 0 and 65535');
  }
  if (!host.trim()) throw new Error('host must not be empty');
  if (!Number.isSafeInteger(backendTimeoutMs) || backendTimeoutMs <= 0 || backendTimeoutMs >= 60_000) {
    throw new RangeError('backendTimeoutMs must be a positive integer below 60000');
  }
  const logger = options.logger ?? console;
  const sourceOffer = buildSourceOffer({
    revision: options.sourceRevision ?? process.env.SOURCE_REVISION,
    repositoryUrl: options.sourceRepositoryUrl ?? process.env.SOURCE_REPOSITORY_URL
  });
  const browser = options.browser ?? new BrowserSessionManager({
    ...(options.browserProfileDir !== undefined ? { profileDir: options.browserProfileDir } : {}),
    logger
  });
  const facebook = new FacebookSessionProbe({
    browser,
    ...(options.facebookBaseUrl !== undefined ? { baseUrl: options.facebookBaseUrl } : {}),
    logger
  });
  const messengerEnabled = options.messengerEnabled ?? parseMessengerEnabled(process.env.MARKETPLACE_MESSENGER);
  const messengerBrowser = selectedBackendKind === 'facebook' && messengerEnabled && options.backend === undefined
    ? (options.messengerBrowser ?? new BrowserSessionManager({
      profileDir: options.messengerProfileDir ?? process.env.MESSENGER_PROFILE_DIR ?? join(homedir(), '.marketplace', 'browser-profile-messenger'),
      logger
    }))
    : undefined;
  if (messengerBrowser !== undefined && canonicalProfileDirIdentity(messengerBrowser.profileDir) === canonicalProfileDirIdentity(browser.profileDir)) {
    // Session isolation is the point of the second scope: two scopes sharing one profile would
    // share cookies and one session assessment, so the conflict fails startup rather than the
    // first conversation call. Canonical on-disk identity (real path, including symlinks and
    // not-yet-created directories) is what must differ, not the configured spelling.
    throw new Error('The messenger scope must not share the marketplace browser profile directory; set MESSENGER_PROFILE_DIR (or messengerProfileDir) to a distinct path.');
  }
  // One Messenger transport per account (#195): when the experimental mautrix-meta transport is
  // selected, the browser messenger scope must not also start. Two concurrent Messenger clients
  // on one account multiply request volume against the same session — the exact risk the
  // acknowledgement is scoped to — and the fallback story stays simple: unset
  // MESSENGER_TRANSPORT and restart to return to the browser path.
  if (metaConversations !== undefined && messengerBrowser !== undefined) {
    throw new RangeError('MESSENGER_TRANSPORT=mautrix-meta cannot run alongside the browser messenger scope (MARKETPLACE_MESSENGER=1 with the Facebook backend); choose one Messenger transport.');
  }
  const messengerProbe = messengerBrowser === undefined
    ? undefined
    : (options.messengerProbe ?? new FacebookSessionProbe({
      browser: messengerBrowser,
      surface: 'messenger',
      ...(options.messengerBaseUrl !== undefined ? { baseUrl: options.messengerBaseUrl } : options.facebookBaseUrl !== undefined ? { baseUrl: options.facebookBaseUrl } : {}),
      logger
    }));
  // Read here rather than at module load, and only when the Facebook backend can actually use it:
  // a fixture service has no business touching the secret, and must not fail on a half-configured
  // pair. A half-configured pair still fails loudly once the Facebook backend is selected.
  const credentials = selectedBackendKind === 'facebook' && options.backend === undefined
    ? (options.facebookCredentials ?? facebookCredentialsFromEnv(process.env))
    : undefined;
  const login = credentials === undefined
    ? undefined
    : new FacebookCredentialLogin({
      browser,
      username: credentials.username,
      password: credentials.password,
      ...(options.facebookBaseUrl !== undefined ? { baseUrl: options.facebookBaseUrl } : {}),
      waitMs: loginWaitMs,
      logger
    });
  const loginGate = new FacebookLoginCircuitBreaker();
  const messengerLogin = credentials === undefined || messengerBrowser === undefined
    ? undefined
    : new FacebookCredentialLogin({
      browser: messengerBrowser,
      username: credentials.username,
      password: credentials.password,
      ...(options.messengerBaseUrl !== undefined
        ? { baseUrl: options.messengerBaseUrl }
        : options.facebookBaseUrl !== undefined ? { baseUrl: options.facebookBaseUrl } : {}),
      surface: 'messenger',
      waitMs: loginWaitMs,
      logger
    });
  const backend = options.backend ?? (selectedBackendKind === 'facebook'
    ? new FacebookMarketplaceBackend({
      browser,
      probe: facebook,
      ...(login !== undefined ? { login } : {}),
      loginGate,
      ...(options.facebookMarkets !== undefined ? { markets: options.facebookMarkets } : {}),
      logger
    })
    : new FixtureBackend());
  const backendName = backendNameSchema.parse(backend.name);
  const conversations: ConversationBackend | undefined = messengerBrowser !== undefined && messengerProbe !== undefined
    ? new FacebookMessengerBackend({
      browser: messengerBrowser,
      probe: messengerProbe,
      ...(messengerLogin !== undefined ? { login: messengerLogin } : {}),
      loginGate,
      probeOnly: options.messengerProbeOnly ?? parseMessengerProbeOnly(process.env.FACEBOOK_MESSENGER_PROBE_ONLY),
      logger
    })
    : options.backend === undefined && selectedBackendKind === 'facebook'
      ? undefined
      : isConversationBackend(backend) ? backend : undefined;
  validateServicePort(adminPort, 'adminPort');
  validateServicePort(viewerPort, 'reauthViewerPort');
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || leaseMs > REAUTH_LEASE_MAX_MS) {
    throw new RangeError(`reauthLeaseMs must be a positive safe integer no greater than ${REAUTH_LEASE_MAX_MS}`);
  }
  // Both reauth scopes log the same way: errors surface, phase transitions stay silent.
  const reauthLogger: Pick<Console, 'error' | 'info'> = {
    error: (...args: Parameters<Console['error']>) => logger.error(...args),
    info: () => undefined
  };
  const reauth = options.reauth ?? new ReauthManager({
    browser,
    runtime: options.reauthRuntime ?? new ProcessReauthRuntime(),
    ...(options.reauthTargetUrl !== undefined ? { targetUrl: options.reauthTargetUrl } : {}),
    ...(viewerPort > 0 ? { viewerPort } : {}),
    leaseMs,
    logger: reauthLogger
  });
  const admin = createReauthAdminServer({ reauth, port: adminPort, logger });

  // The messenger scope owns a separate interactive reauth loop: its own manager (driving the
  // messenger browser profile), its own loopback admin port, and its own viewer port. It lands
  // on the messenger inbox path by default (the same landing as the messenger session probe),
  // because '/messages/' auto-selects a thread and can send a visible Seen receipt; a Messenger
  // challenge is still resolved interactively without touching the marketplace session.
  // messengerReauthTargetUrl is an opt-in override whose side effects are the operator's
  // responsibility.
  validateServicePort(messengerReauthAdminPort, 'messengerReauthAdminPort');
  validateServicePort(messengerReauthViewerPort, 'messengerReauthViewerPort');
  const messengerReauth = messengerBrowser === undefined
    ? undefined
    : new ReauthManager({
      browser: messengerBrowser,
      runtime: options.messengerReauthRuntime ?? new ProcessReauthRuntime(),
      targetUrl: options.messengerReauthTargetUrl
        ?? new URL(FACEBOOK_MESSENGER_INBOX_PATH, options.messengerBaseUrl ?? options.facebookBaseUrl ?? FACEBOOK_ORIGIN).href,
      ...(messengerReauthViewerPort > 0 ? { viewerPort: messengerReauthViewerPort } : {}),
      leaseMs,
      logger: reauthLogger
    });
  const messengerAdmin = messengerReauth === undefined
    ? undefined
    : createReauthAdminServer({ reauth: messengerReauth, port: messengerReauthAdminPort, logger });

  // Write-action authorization is fail-closed. An explicitly supplied authorizer wins;
  // otherwise the production HMAC grant verifier is installed only when a grant-issuer
  // secret is configured (via the seam or GRANT_ISSUER_SECRET, read here at assembly time
  // rather than at module load) AND durable grant consumption state is available (via the
  // grantConsumptionStore seam or the GRANT_STATE_PATH directory). The verifier requires an
  // explicit store and never falls back to in-memory state, so a configured secret without
  // durable state installs the deny-all authorizer and warns once rather than silently
  // weakening single-use enforcement; a secret-less deployment installs the deny-all
  // authorizer. A set-but-invalid secret fails startup in the verifier constructor.
  const grantIssuerSecret = options.grantIssuerSecret ?? process.env.GRANT_ISSUER_SECRET;
  let authorizer: ActionAuthorizer;
  if (options.authorizer !== undefined) {
    authorizer = options.authorizer;
  } else if (grantIssuerSecret !== undefined && grantIssuerSecret !== '') {
    const grantStatePath = process.env.GRANT_STATE_PATH;
    const durableStore: GrantConsumptionStore | undefined = options.grantConsumptionStore
      ?? (grantStatePath !== undefined && grantStatePath !== ''
        ? new FileGrantConsumptionStore({ dir: grantStatePath })
        : undefined);
    if (durableStore === undefined) {
      logger.error('GRANT_ISSUER_SECRET is set but no durable grant consumption state (GRANT_STATE_PATH) is configured; write actions remain deny-all.');
      authorizer = new DenyAllAuthorizer();
    } else {
      authorizer = new HmacGrantAuthorizer({ secret: grantIssuerSecret, store: durableStore });
    }
  } else {
    authorizer = new DenyAllAuthorizer();
  }
  const active = new Set<{ mcp: Server; transport: StreamableHTTPServerTransport }>();
  let shuttingDown = false;
  const shutdownController = new AbortController();
  let closePromise: Promise<void> | undefined;

  const httpServer = createServer();
  httpServer.on('request', (request, response) => {
    const pathname = getPathname(request);
    if (pathname === '/mcp' && request.headers.origin !== undefined) {
      response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Origin headers are not allowed' }));
      request.resume();
      return;
    }
    if (pathname === '/mcp' && request.method === 'POST') {
      void handleMcpRequest(request, response);
    } else {
      void routeRequest(request, response);
    }
  });
  httpServer.requestTimeout = 10_000;
  httpServer.headersTimeout = 12_000;
  httpServer.keepAliveTimeout = 5_000;

  async function routeRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = getPathname(request);
    if (pathname === '/mcp') {
      response.writeHead(405, { allow: 'POST', 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Method not allowed' }));
      request.resume();
      return;
    }
    if (pathname === '/healthz') {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET', 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Method not allowed' }));
        request.resume();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === SOURCE_OFFER_ROUTE) {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET', 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Method not allowed' }));
        request.resume();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(sourceOffer));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Not found' }));
    request.resume();
  }

  async function handleMcpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Create the connection synchronously, before any await, so the close()
    // snapshot can never miss an in-flight request while its body is still
    // being read. The unconditional 'close' cleanup below covers early exits.
    const mcp = new Server(
      { name: 'marketplace', version: SERVICE_VERSION },
      // The initialization instructions are how a client learns that this service has a source
      // offer; without them the offer is only reachable by a caller who already knows the route.
      { capabilities: { tools: {} }, instructions: buildSourceOfferInstructions(sourceOffer) }
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_REQUEST_BODY_SIZE
    });
    const connection = { mcp, transport };
    active.add(connection);
    let finished = false;
    const cleanup = async (): Promise<void> => {
      if (finished) return;
      finished = true;
      active.delete(connection);
      await Promise.allSettled([mcp.close(), transport.close()]);
    };
    response.once('close', () => void cleanup());

    const accept = request.headers.accept ?? '';
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      response.writeHead(406, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Accept must include application/json and text/event-stream' }));
      request.resume();
      return;
    }
    if (shuttingDown) {
      response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Service shutting down' }));
      request.resume();
      return;
    }
    let body: unknown | typeof BODY_ERROR;
    try {
      body = await readBoundedBody(request, response);
    } catch (error) {
      if (!request.aborted && !response.destroyed) logger.error('Could not read MCP request body:', error);
      return;
    }
    if (body === BODY_ERROR) return;
    if (hasMalformedToolArguments(body)) {
      const requestId = getJsonRpcRequestId(body);
      if (requestId.present) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: requestId.value,
          error: { code: -32602, message: 'Tool arguments must be a JSON object' }
        }));
      } else {
        // A notification has no response slot; acknowledge it and drop it.
        response.writeHead(202).end();
      }
      return;
    }

    try {
      registerMarketplaceTools(mcp, backend, logger, {
        backendName,
        backendTimeoutMs,
        shutdownSignal: shutdownController.signal,
        sessionAssessment: () => toProviderSessionAssessment(browser.getInfo()),
        // Per-surface session states (#147): each surface reports its own profile's assessment,
        // so a Messenger profile that needs re-auth can never hide behind a healthy Marketplace
        // report. 'disabled' marks a surface with no Facebook browser scope at all (fixture
        // marketplace backend, or Messenger turned off), distinct from an unassessed profile.
        marketplaceSessionAssessment: () => selectedBackendKind === 'facebook' && options.backend === undefined
          ? toProviderSessionAssessment(browser.getInfo())
          : 'disabled',
        messengerSessionAssessment: () => messengerBrowser === undefined
          ? 'disabled'
          : toProviderSessionAssessment(messengerBrowser.getInfo()),
        conversations,
        metaConversations,
        messengerTransport,
        shopping,
        ...(shoppingBackendKind === 'ebay' && options.shopping === undefined
          ? { shoppingMarketplaceCurrency: ebayMarketplace(ebayMarketplaceId).currency }
          : {}),
        events,
        threads,
        authorizer,
        ...(options.approvalGrant !== undefined ? { approvalGrant: options.approvalGrant } : {})
      });
      await mcp.connect(transport);
      await transport.handleRequest(request, response, body);
      if (response.writableEnded || response.destroyed) await cleanup();
      else response.once('finish', () => void cleanup());
    } catch (error) {
      logger.error('MCP request failed:', error);
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Internal server error' }));
      }
      await cleanup();
    }
  }

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    shuttingDown = true;
    shutdownController.abort(new Error('Service shutting down'));
    closePromise = (async () => {
      if (backend instanceof FacebookMarketplaceBackend) await backend.close();
      if (conversations instanceof FacebookMessengerBackend) await conversations.close();
       await stopReauthBounded(reauth, logger);
      await stopAdminBounded(admin, 'Reauth admin shutdown failed:', logger);
       if (messengerReauth !== undefined) await stopReauthBounded(messengerReauth, logger);
      if (messengerAdmin !== undefined) await stopAdminBounded(messengerAdmin, 'Messenger reauth admin shutdown failed:', logger);
       const closing = new Promise<void>((resolve, reject) => {
        if (!httpServer.listening) return resolve();
        httpServer.close((error) => error ? reject(error) : resolve());
      });
      httpServer.closeAllConnections();
      await Promise.allSettled([...active].map(async ({ mcp, transport }) => {
        await Promise.allSettled([mcp.close(), transport.close()]);
      }));
      await closing;
      try {
        await browser.close();
      } finally {
        await messengerBrowser?.close();
      }
    })();
    return closePromise;
  };

  return {
    server: httpServer,
    host,
    port,
    browser,
    facebook,
    loginGate,
    reauth,
    admin,
    ...(messengerBrowser !== undefined ? { messengerBrowser } : {}),
    ...(messengerProbe !== undefined ? { messengerProbe } : {}),
    ...(messengerReauth !== undefined ? { messengerReauth } : {}),
    ...(messengerAdmin !== undefined ? { messengerAdmin } : {}),
    shopping,
    events,
    threads,
    ...(metaConversations !== undefined ? { metaConversations } : {}),
    address: () => httpServer.address(),
    close
  };
}

function isConversationBackend(backend: MarketplaceBackend): backend is MarketplaceBackend & ConversationBackend {
  return typeof (backend as Partial<ConversationBackend>).listThreads === 'function' &&
    typeof (backend as Partial<ConversationBackend>).readThread === 'function';
}

function parseHost(value: string | undefined): string {
  const host = value ?? '127.0.0.1';
  if (!host.trim() || host !== host.trim() || /\s/.test(host)) {
    throw new Error('HOST must be a non-empty hostname or IP address');
  }
  return host;
}

export function parseMessengerEnabled(value: string | undefined): boolean {
  return value === '1';
}

/**
 * The 0/1 flag grammar the boolean environment gates share: unset and `0` are false,
 * `1` is true, and anything else fails startup naming the variable. Stated once here
 * so the gates cannot drift on what counts as an acknowledgement or a refusal.
 */
function parseFlagEnv(value: string | undefined, name: string): boolean {
  if (value === undefined || value === '0') return false;
  if (value === '1') return true;
  throw new RangeError(`${name} must be "0" or "1"`);
}

export function parseMessengerProbeOnly(value: string | undefined): boolean {
  return parseFlagEnv(value, 'FACEBOOK_MESSENGER_PROBE_ONLY');
}

export function parseShoppingBackendKind(value: string | undefined): 'fixture' | 'ebay' {
  return parseBackendKindEnv(value, 'SHOPPING_BACKEND', 'ebay');
}

// Resolve the optional eBay buyer destination (#287) from seams or environment; a blank seam
// falls back to the environment instead of masking it. A postal code
// without a country is refused (eBay's deliveryPostalCode filter requires deliveryCountry), and any
// value that fails the shared grammar fails at startup. Error text names only the variable, never
// the address material, so a misconfiguration cannot leak a postal code into logs.
export function resolveEbayDestination(
  options: Pick<ServiceOptions, 'ebayDeliveryCountry' | 'ebayDeliveryPostalCode'>,
  env: NodeJS.ProcessEnv = process.env
): EbayDeliveryDestination | undefined {
  const country = options.ebayDeliveryCountry?.trim() || env.EBAY_DELIVERY_COUNTRY?.trim() || undefined;
  const postalCode = options.ebayDeliveryPostalCode?.trim() || env.EBAY_DELIVERY_POSTAL_CODE?.trim() || undefined;
  if (country === undefined) {
    if (postalCode !== undefined) {
      throw new RangeError('EBAY_DELIVERY_POSTAL_CODE requires EBAY_DELIVERY_COUNTRY (a two-letter ISO 3166-1 alpha-2 code)');
    }
    return undefined;
  }
  try {
    return validateEbayDeliveryDestination(postalCode === undefined ? { country } : { country, postalCode });
  } catch {
    throw new RangeError('EBAY_DELIVERY_COUNTRY must be a two-letter ISO 3166-1 alpha-2 code and EBAY_DELIVERY_POSTAL_CODE a 1-16 character postal code');
  }
}

export function parseEventsBackendKind(value: string | undefined): 'fixture' | 'ticketmaster' {
  return parseBackendKindEnv(value, 'EVENTS_BACKEND', 'ticketmaster');
}

export function parseThreadsBackendKind(value: string | undefined): 'fixture' | 'threads' {
  return parseBackendKindEnv(value, 'THREADS_BACKEND', 'threads');
}

export function parseThreadsLiveValidated(value: string | undefined): boolean {
  return parseFlagEnv(value, 'THREADS_LIVE_VALIDATED');
}

/**
 * Messenger conversation transport selection (#195). Unset or `browser` keeps the shipped
 * browser-backed path — the default — and starts nothing for the experimental transport;
 * `mautrix-meta` is the explicit opt-in and still refuses to start without the separate
 * risk acknowledgement parsed by `parseMautrixMetaRiskAck`.
 */
export function parseMessengerTransport(value: string | undefined): 'browser' | 'mautrix-meta' {
  if (value === undefined || value === 'browser') return 'browser';
  if (value === 'mautrix-meta') return 'mautrix-meta';
  throw new RangeError('MESSENGER_TRANSPORT must be either "browser" or "mautrix-meta"');
}

/**
 * The explicit operator acknowledgement gate for the experimental mautrix-meta transport
 * (#195). Only the literal `1` acknowledges; unset and `0` are not acknowledgements. The
 * acknowledgement means: this transport presents Meta with an unofficial client carrying
 * account risk, per docs/mautrix-meta-transport-evaluation.md §6.
 */
export function parseMautrixMetaRiskAck(value: string | undefined): boolean {
  return parseFlagEnv(value, 'MAUTRIX_META_RISK_ACK');
}

/**
 * Reads the service credential for Musebridge's own mautrix-meta transport service (#195).
 * A non-empty seam wins over the environment value. An empty or whitespace-only value
 * counts as absent, so a blank variable never looks like a configured credential. A value
 * that is not a string is a typed startup failure, not a crash. The value is read at
 * assembly time only, and it is never logged, never returned in tool output, and never
 * persisted.
 */
function readMautrixMetaServiceToken(seam: unknown, env: string | undefined): string | undefined {
  if (seam !== undefined && typeof seam !== 'string') {
    throw new RangeError('MAUTRIX_META_SERVICE_TOKEN must be 1 to 512 printable ASCII characters (0x21 to 0x7E)');
  }
  const candidate = typeof seam === 'string' && seam.trim() !== '' ? seam : env;
  if (candidate === undefined || candidate.trim() === '') return undefined;
  return candidate;
}

function requiredEnv(name: 'EBAY_CLIENT_ID' | 'EBAY_CLIENT_SECRET' | 'TICKETMASTER_API_KEY' | 'THREADS_ACCESS_TOKEN' | 'THREADS_USER_ID' | 'MAUTRIX_META_BASE_URL'): string {
  const value = process.env[name];
  // Whitespace-only is treated as absent: otherwise a blank `THREADS_ACCESS_TOKEN`/`THREADS_USER_ID`
  // would pass here and fail later as a `TypeError` in the client, violating the typed-startup
  // `RangeError` contract (#84 review).
  if (!value || !value.trim()) {
    const when = name === 'TICKETMASTER_API_KEY'
      ? 'EVENTS_BACKEND=ticketmaster'
      : name === 'THREADS_ACCESS_TOKEN' || name === 'THREADS_USER_ID'
        ? 'THREADS_BACKEND=threads'
        : name === 'MAUTRIX_META_BASE_URL'
          ? 'MESSENGER_TRANSPORT=mautrix-meta'
          : 'SHOPPING_BACKEND=ebay';
    throw new RangeError(`${name} is required when ${when}`);
  }
  return value;
}

/**
 * The fixture-or-kind backend selection grammar: unset or `fixture` selects the fixture
 * backend, the named kind selects it, and anything else fails startup naming the variable
 * and both accepted values. Stated once here so the four selections cannot drift on what
 * the default or the accepted values are.
 */
function parseBackendKindEnv<const Kind extends string>(value: string | undefined, name: string, kind: Kind): 'fixture' | Kind {
  if (value === undefined || value === 'fixture') return 'fixture';
  if (value === kind) return kind;
  throw new RangeError(`${name} must be either "fixture" or "${kind}"`);
}

export function parseBackendKind(value: string | undefined): 'fixture' | 'facebook' {
  return parseBackendKindEnv(value, 'MARKETPLACE_BACKEND', 'facebook');
}

export function parseBackendTimeout(value: string | undefined): number {
  if (value === undefined) return 30_000;
  if (!/^\d+$/.test(value)) throw new RangeError('BACKEND_TIMEOUT_MS must be a positive integer below 60000');
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout >= 60_000) {
    throw new RangeError('BACKEND_TIMEOUT_MS must be a positive integer below 60000');
  }
  return timeout;
}

export function parseLoginWaitMs(value: string | undefined): number {
  if (value === undefined) return FACEBOOK_LOGIN_WAIT_DEFAULT_MS;
  if (!/^\d+$/.test(value)) throw new RangeError('FACEBOOK_LOGIN_WAIT_SECONDS must be a positive integer');
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new RangeError('FACEBOOK_LOGIN_WAIT_SECONDS must be a positive integer');
  }
  return seconds * 1_000;
}

function parseConfiguredPort(value: string | undefined, name: string, defaultPort: number): number {
  if (value === undefined) return defaultPort;
  if (!/^\d+$/.test(value)) throw new RangeError(`${name} must be an integer between 0 and 65535`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port > 65_535) throw new RangeError(`${name} must be an integer between 0 and 65535`);
  return port;
}

function parseReauthLease(value: string | undefined): number {
  if (value === undefined) return REAUTH_LEASE_DEFAULT_MS;
  if (!/^\d+$/.test(value)) throw new RangeError(`REAUTH_LEASE_MS must be a positive safe integer no greater than ${REAUTH_LEASE_MAX_MS}`);
  const leaseMs = Number(value);
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || leaseMs > REAUTH_LEASE_MAX_MS) {
    throw new RangeError(`REAUTH_LEASE_MS must be a positive safe integer no greater than ${REAUTH_LEASE_MAX_MS}`);
  }
  return leaseMs;
}

function validateServicePort(port: number, name: string): void {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(`${name} must be an integer between 0 and 65535`);
  }
}

function hasMalformedToolArguments(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || !('method' in body) || body.method !== 'tools/call') return false;
  if (!('params' in body) || typeof body.params !== 'object' || body.params === null || !('arguments' in body.params)) return false;
  const args = body.params.arguments;
  // Batch arrays bypass this pre-check; the SDK validates each item.
  if (args === undefined) return false;
  if (Array.isArray(args) || args === null) return true;
  return typeof args !== 'object';
}

function getJsonRpcRequestId(body: unknown): { present: boolean; value: unknown } {
  if (typeof body !== 'object' || body === null || !('id' in body)) return { present: false, value: undefined };
  return { present: true, value: body.id };
}

function getPathname(request: IncomingMessage): string {
  try {
    return new URL(request.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

async function readBoundedBody(request: IncomingMessage, response: ServerResponse): Promise<unknown | typeof BODY_ERROR> {
  const declaredLength = Number(request.headers['content-length'] ?? 0);
  if (declaredLength > MAX_REQUEST_BODY_SIZE) {
    response.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Request body too large' }));
    request.resume();
    return BODY_ERROR;
  }
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    response.writeHead(415, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Content-Type must be application/json' }));
    request.resume();
    return BODY_ERROR;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_REQUEST_BODY_SIZE) {
      response.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Request body too large' }));
      request.resume();
      return BODY_ERROR;
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' }
    }));
    return BODY_ERROR;
  }
}

export async function listen(service: MarketplaceService): Promise<void> {
  const listeners = [
    listenServer(service.server, service.port, service.host),
    listenServer(service.admin.server, service.admin.port, service.admin.host)
  ];
  if (service.messengerAdmin !== undefined) {
    listeners.push(listenServer(service.messengerAdmin.server, service.messengerAdmin.port, service.messengerAdmin.host));
  }
  const results = await Promise.allSettled(listeners);
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failure) {
    await service.close().catch(() => undefined);
    throw failure.reason;
  }
}

export function installShutdownHandlers(service: MarketplaceService): void {
  const shutdown = async (signal: 'SIGINT' | 'SIGTERM'): Promise<void> => {
    console.log(`Received ${signal}; shutting down Marketplace MCP.`);
    try {
      await service.close();
      process.exitCode = 0;
    } catch (error) {
      console.error('Marketplace MCP shutdown failed:', error);
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

async function listenServer(server: HttpServer, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function stopAdminBounded(admin: ReauthAdminServer, logLabel: string, logger: Pick<Console, 'error'>): Promise<void> {
  await admin.close().catch((error: unknown) => {
    try {
      logger.error(logLabel, error instanceof Error ? error.name : 'UnknownError');
    } catch {
      // Continue the remaining service teardown if logging fails.
    }
  });
}

async function stopReauthBounded(reauth: ReauthManager, logger: Pick<Console, 'error'>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.resolve().then(() => reauth.stop()).catch((error: unknown) => {
        try {
          logger.error('Reauth shutdown failed:', error instanceof Error ? error.name : 'UnknownError');
        } catch {
          // Shutdown remains best-effort if a custom logger fails.
        }
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, REAUTH_SHUTDOWN_TIMEOUT_MS);
      })
    ]);
  } catch {
    // Reauth shutdown must not prevent the remaining service teardown.
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (timedOut) {
    try {
      logger.error('Reauth shutdown exceeded its deadline');
    } catch {
      // Shutdown remains best-effort if a custom logger fails.
    }
  }
}
