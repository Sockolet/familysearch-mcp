import {
  formatFact,
  gedcomxTypeName,
  preferredName,
  resourceRefId,
  type GxAtomFeed,
  type GxDocument,
  type GxPerson,
} from './gedcomx.js';

const BASE_URL = 'https://www.familysearch.org';

// Media types for the official /platform API. JSON for /service endpoints.
const FS_JSON = 'application/x-fs-v1+json';
const ATOM_JSON = 'application/x-gedcomx-atom+json';

// Space requests out so bursts (e.g. walking a large tree) don't trip
// FamilySearch's bot protection.
const MIN_REQUEST_INTERVAL_MS = 250;

export class FamilySearchSessionError extends Error {
  constructor(message: string, public statusCode?: number) {
    super(message);
    this.name = 'FamilySearchSessionError';
  }
}

export interface SessionClientOptions {
  sessionId?: string;
  fsAnid?: string;
  cookies?: string;
}

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';

type QueryParams = Record<string, string | number | boolean | undefined>;

interface SearchEntry {
  id?: string;
  title?: string;
  content?: {
    gedcomx?: Omit<GxDocument, 'description'> & {
      description?: string | { title?: string };
    };
  };
}

function summarizeFact(fact?: { date?: { original?: string }; place?: { original?: string } }): string {
  return fact ? `${fact.date?.original || 'Unknown date'} - ${fact.place?.original || 'Unknown place'}` : 'Unknown';
}

/** Accepts "M67N-1Z7", "1:1:M67N-1Z7", or a full ark URL and returns "M67N-1Z7". */
export function normalizeRecordId(value: string): string {
  return value.trim().match(/1:1:([A-Z0-9-]+)/i)?.[1] || value.trim();
}

export class FamilySearchSessionClient {
  private cookies: string;
  private sessionId: string;
  private lastRequest: Promise<void> = Promise.resolve();
  private collectionsCache?: Promise<CollectionSummary[]>;
  private filmCache = new Map<string, FilmImages>();

  constructor(options: SessionClientOptions) {
    this.cookies = options.cookies || buildCookieHeader(options.sessionId, options.fsAnid);
    this.sessionId = options.sessionId || extractCookieValue(this.cookies, 'fssessionid');
  }

  isAuthenticated(): boolean {
    return Boolean(this.cookies);
  }

  setSession(sessionId: string, fsAnid?: string, cookies?: string): void {
    this.cookies = cookies || buildCookieHeader(sessionId, fsAnid);
    this.sessionId = sessionId || extractCookieValue(this.cookies, 'fssessionid');
  }

  private ensureAuthenticated(): void {
    if (!this.cookies) {
      throw new FamilySearchSessionError('Not authenticated. Set a browser session cookie first.');
    }
  }

  private async throttle(): Promise<void> {
    const previous = this.lastRequest;
    let release!: () => void;
    this.lastRequest = new Promise((resolve) => (release = resolve));
    await previous;
    setTimeout(release, MIN_REQUEST_INTERVAL_MS);
  }

  private headers(accept: string): Record<string, string> {
    return {
      Accept: accept,
      // Node's fetch defaults to "*", which makes FamilySearch return empty
      // localized strings (e.g. relationship descriptions).
      'Accept-Language': 'en',
      // /platform and profile endpoints authenticate with the session as a
      // bearer token; /service/tree endpoints accept the cookie alone.
      ...(this.sessionId ? { Authorization: `Bearer ${this.sessionId}` } : {}),
      Cookie: this.cookies,
      Referer: 'https://www.familysearch.org/en/',
      'User-Agent': BROWSER_USER_AGENT,
    };
  }

  private buildSafeUrl(path: string, params?: QueryParams): URL {
    const url = new URL(path.startsWith('http') ? path : `${BASE_URL}${path}`);
    // Absolute URLs can come from API responses; never send the session to another host.
    if (url.protocol !== 'https:' || (url.hostname !== 'familysearch.org' && !url.hostname.endsWith('.familysearch.org'))) {
      throw new FamilySearchSessionError(`Refusing to send session to ${url.origin} (only https://*.familysearch.org)`);
    }
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url;
  }

  private async request<T>(path: string, params?: QueryParams, accept = 'application/json'): Promise<T> {
    this.ensureAuthenticated();
    const url = this.buildSafeUrl(path, params);

    await this.throttle();
    const response = await fetch(url, { headers: this.headers(accept) });
    return this.parseJson<T>(response, path);
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    this.ensureAuthenticated();
    const url = this.buildSafeUrl(path);

    await this.throttle();
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        ...this.headers('application/json'),
        'Content-Type': 'application/json',
        Origin: BASE_URL,
      },
      body: JSON.stringify(body),
    });
    return this.parseJson<T>(response, path);
  }

  private async parseJson<T>(response: Response, path: string): Promise<T> {
    const text = await response.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      if (response.status === 401 || response.status === 403) {
        throw sessionExpiredError(response.status);
      }
      throw new FamilySearchSessionError(
        `Invalid JSON response (${response.status}) from ${path}: ${text.slice(0, 200)}`,
        response.status,
      );
    }

    if (response.status === 401) {
      throw sessionExpiredError(401);
    }

    if (!response.ok) {
      throw new FamilySearchSessionError(
        `Request failed with status ${response.status}: ${errorDetail(data) || path}`,
        response.status,
      );
    }

    if (
      typeof data === 'object' &&
      data !== null &&
      'status' in data &&
      (data as { status?: string }).status === 'UNAUTHORIZED'
    ) {
      throw sessionExpiredError(401);
    }

    if (
      typeof data === 'object' &&
      data !== null &&
      'error' in data &&
      (data as { error?: string }).error === 'INACTIVE_SESSION'
    ) {
      throw new FamilySearchSessionError('Session expired or inactive. Re-run login-with-browser.', 401);
    }

    return data as T;
  }

  /**
   * Confirms the session belongs to a signed-in user. FamilySearch also issues
   * session cookies to anonymous visitors (and lets them search), so this must
   * hit an endpoint that rejects anonymous sessions.
   */
  async validateSession(): Promise<{ displayName: string; personId: string }> {
    const start = await this.request<{ personId?: string }>('/service/tree/tree-data/user/CURRENT/starting-person-id');
    const user = await this.getPlatformUser().catch(() => undefined);
    return {
      displayName: user?.displayName || user?.contactName || 'FamilySearch user',
      personId: start.personId || user?.personId || '',
    };
  }

  private async getPlatformUser() {
    const data = await this.request<{
      users?: Array<{ displayName?: string; contactName?: string; personId?: string; treeUserId?: string; id?: string }>;
    }>('/platform/users/current', undefined, FS_JSON);
    return data.users?.[0];
  }

  async getCurrentUser() {
    const [user, profile] = await Promise.all([
      this.getPlatformUser(),
      this.request<{ contactInfo?: { methods?: Array<{ method?: string; value?: string }> } }>(
        '/service/user/profile/users/CURRENT',
      ),
    ]);
    return {
      displayName: user?.displayName || 'Unknown',
      fullName: user?.contactName || 'Unknown',
      personId: user?.personId || '',
      email: profile.contactInfo?.methods?.find((m) => m.method === 'EMAIL')?.value || 'Unknown',
      accountId: user?.id || '',
    };
  }

  async searchPersons(params: {
    name?: string;
    birthDate?: string;
    birthPlace?: string;
    deathDate?: string;
    deathPlace?: string;
    gender?: 'MALE' | 'FEMALE';
    limit?: number;
  }) {
    const query: Record<string, string | number> = {
      count: params.limit || 10,
      offset: 0,
      'm.defaultFacets': 'on',
      'm.facetNestCollectionInCategory': 'on',
      'm.queryRequireDefault': 'on',
    };

    if (params.name) {
      const parts = params.name.trim().split(/\s+/);
      if (parts.length > 1) {
        query['q.givenName'] = parts.slice(0, -1).join(' ');
        query['q.surname'] = parts[parts.length - 1];
      } else {
        query['q.givenName'] = params.name;
      }
    }

    if (params.birthDate) query['q.birthLikeDate.from'] = params.birthDate;
    if (params.birthPlace) query['q.birthLikePlace'] = params.birthPlace;
    if (params.deathDate) query['q.deathLikeDate.from'] = params.deathDate;
    if (params.deathPlace) query['q.deathLikePlace'] = params.deathPlace;
    if (params.gender) query['q.sex'] = params.gender === 'MALE' ? 'Male' : 'Female';

    const data = await this.request<{ entries?: SearchEntry[] }>('/service/search/tree/v2/personas', query);

    return (data.entries || []).map((entry) => {
      const person = entry.content?.gedcomx?.persons?.[0];
      return {
        id: entry.id || 'Unknown',
        name: person?.names?.[0]?.nameForms?.[0]?.fullText || entry.title || 'Unknown',
        gender: gedcomxTypeName(person?.gender?.type) || 'Unknown',
        birth: summarizeFact(person?.facts?.find((fact) => fact.type === 'http://gedcomx.org/Birth')),
        death: summarizeFact(person?.facts?.find((fact) => fact.type === 'http://gedcomx.org/Death')),
      };
    });
  }

  /** Person with facts plus parents, siblings, spouses, and children in one document. */
  async getPersonWithFamily(personId: string): Promise<GxDocument> {
    return this.request<GxDocument>(`/platform/tree/persons/${personId}/families`, undefined, FS_JSON);
  }

  async getAncestry(personId: string, generations: number): Promise<GxDocument> {
    return this.request<GxDocument>(
      '/platform/tree/ancestry',
      { person: personId, generations: clamp(generations, 1, 8) },
      FS_JSON,
    );
  }

  async getDescendancy(personId: string, generations: number): Promise<GxDocument> {
    return this.request<GxDocument>(
      '/platform/tree/descendancy',
      { person: personId, generations: clamp(generations, 1, 4) },
      FS_JSON,
    );
  }

  async getSources(personId: string): Promise<GxDocument> {
    return this.request<GxDocument>(`/platform/tree/persons/${personId}/sources`, undefined, FS_JSON);
  }

  async getMemories(personId: string): Promise<GxDocument> {
    return this.request<GxDocument>(`/platform/tree/persons/${personId}/memories`, undefined, FS_JSON);
  }

  async getNotes(personId: string): Promise<GxDocument> {
    return this.request<GxDocument>(`/platform/tree/persons/${personId}/notes`, undefined, FS_JSON);
  }

  async getChanges(personId: string): Promise<GxAtomFeed> {
    return this.request<GxAtomFeed>(`/platform/tree/persons/${personId}/changes`, undefined, ATOM_JSON);
  }

  async getRecord(recordId: string): Promise<{ doc: GxDocument; persona: GxDocument }> {
    const id = normalizeRecordId(recordId);
    const persona = await this.request<GxDocument>(`/platform/records/personas/${id}`, undefined, FS_JSON);

    // A persona response may only include its own person; the full household record
    // (all persons and relationships) sits behind the 1:2 Record sourceDescription.
    const recordUrl = persona.sourceDescriptions?.find((sd) => gedcomxTypeName(sd.resourceType) === 'Record')?.about;
    let fullRecord: GxDocument | undefined;
    if (recordUrl) {
      fullRecord = await this.request<GxDocument>(recordUrl, undefined, FS_JSON).catch(() => undefined);
    }

    const doc = fullRecord?.persons?.length ? fullRecord : persona;
    return { doc, persona };
  }

  // The platform /matches endpoint answers 204 for every person, so pedigree-wide hints come from portrait-pedigree.
  async getResearchSuggestions(personId: string, generations = 4): Promise<string[]> {
    const data = await this.request<{ ancestors?: PedigreeCouple[][]; children?: PedigreeCouple[] }>(
      `/service/tree/tree-data/r9/portrait-pedigree/${personId}`,
      {
        numGenerations: clamp(generations, 1, 8),
        treeId: 'PRIVATE',
        includePhotos: false,
        includeTempleRollupStatus: false,
        includeRecordHints: true,
        includeSpouseAncestry: false,
      },
    );

    const people = new Map<string, PedigreePerson>();
    const coupleLines: string[] = [];
    for (const couple of [...(data.ancestors || []).flat(), ...(data.children || [])]) {
      for (const person of [couple.parent1, couple.parent2]) {
        if (person?.id && !people.has(person.id)) people.set(person.id, person);
      }
      const names = suggestionNames(couple);
      if (names.length) {
        coupleLines.push(`- Couple ${couple.parent1?.name || '?'} & ${couple.parent2?.name || '?'}: ${names.join(', ')}`);
      }
    }

    const lines: string[] = [];
    for (const person of people.values()) {
      const flags = [...(person.hasRecordHints ? ['RECORD_HINTS'] : []), ...suggestionNames(person)];
      if (flags.length) lines.push(`- ${formatPedigreeSummary(person)}: ${flags.join(', ')}`);
    }
    return [...lines, ...coupleLines];
  }

  async getRelationshipToMe(personId: string) {
    const data = await this.request<{
      relationshipDescription?: string;
      generations?: Array<Record<string, RelationshipPathStep | undefined>>;
    }>(`/service/tree/tree-data/user-relationship/v2/person/${personId}`);

    // Each generation has ascending/descending sides and possibly an apex
    // (common ancestor); indexInPath orders the steps from you to the target.
    const steps = (data.generations || [])
      .flatMap((generation) => [generation.ascendingSide, generation.apex, generation.descendingSide])
      .filter((step): step is RelationshipPathStep => Boolean(step?.person))
      .sort((a, b) => (a.indexInPath ?? 0) - (b.indexInPath ?? 0))
      .map((step) => ({
        relation: step.person?.relationshipToPreviousDescription || '',
        name: step.person?.nameConclusion?.details?.fullText || 'Unknown',
        id: step.person?.id || '',
        lifespan: step.person?.lifespan || '',
        commonAncestor: Boolean(step.person?.commonAncestor),
      }));

    return { description: data.relationshipDescription || '', steps };
  }

  async getRecordHints(personId: string) {
    const data = await this.request<{
      matches?: Array<{
        personName?: string;
        collectionTitle?: string;
        recordUrl?: string;
        score?: number;
        confidence?: number;
        events?: Array<{ type?: string; date?: string; place?: string }>;
        relations?: Array<{ name?: string; type?: string }>;
      }>;
    }>(`/service/tree/tree-data/v8/record-matches/${personId}`);
    return data.matches || [];
  }

  async getDataQuality(personId: string) {
    const fetchScores = () =>
      this.request<{
        personScores?: {
          overallDisplayScore?: number;
          completenessScore?: { displayScore?: number };
          consistencyScore?: { displayScore?: number };
          coherenceScore?: { displayScore?: number };
          verifiabilityScore?: { displayScore?: number };
          issues?: QualityIssue[];
        };
      }>(`/service/tree/tree-data/quality/person/${personId}/scores`, { limitScope: false });

    // Scores are computed on demand; the first request may return before
    // they're ready, so give the calculation a moment and retry once.
    let data = await fetchScores();
    if (!data.personScores) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      data = await fetchScores();
    }
    return data.personScores;
  }

  async searchRecords(params: RecordSearchParams) {
    const query: Record<string, string | number> = {
      count: Math.min(params.limit || 10, 100),
      offset: params.offset || 0,
      'm.defaultFacets': 'on',
      'm.facetNestCollectionInCategory': 'on',
      'm.queryRequireDefault': 'on',
    };

    for (const [param, key] of RECORD_SEARCH_PARAMS) {
      const value = params[param];
      if (value !== undefined && value !== '') query[key] = value;
    }
    // Single date parameters map to open-ended "from" bounds when explicit range starts are absent.
    if (params.birthDate && !params.birthYearFrom) query['q.birthLikeDate.from'] = params.birthDate;
    if (params.deathDate && !params.deathYearFrom) query['q.deathLikeDate.from'] = params.deathDate;
    if (params.marriageDate && !params.marriageYearFrom) query['q.marriageLikeDate.from'] = params.marriageDate;
    if (params.exactSurname) query['q.surname.exact'] = 'on';
    if (params.gender) query['q.sex'] = params.gender === 'MALE' ? 'Male' : 'Female';

    const data = await this.request<{ results?: number; entries?: SearchEntry[] }>(
      '/service/search/hr/v2/personas',
      query,
    );

    const records = (data.entries || []).map((entry) => {
      const gedcomx = entry.content?.gedcomx;
      // description ("#src_p_p_123") names the matched persona, who may be a
      // parent or spouse on someone else's record rather than persons[0].
      const descriptionRef = typeof gedcomx?.description === 'string' ? gedcomx.description : '';
      const matchedId = descriptionRef.startsWith('#src_p_') ? descriptionRef.slice('#src_p_'.length) : '';
      const person =
        (matchedId ? gedcomx?.persons?.find((p) => p.id === matchedId) : undefined) ||
        gedcomx?.persons?.find((p) => p.principal) ||
        gedcomx?.persons?.[0];
      const title = (type: string) =>
        gedcomx?.sourceDescriptions?.find((s) => gedcomxTypeName(s.resourceType) === type)?.titles?.[0]?.value;
      const legacyCollection =
        typeof gedcomx?.description === 'object' ? gedcomx.description?.title : undefined;

      return {
        id: entry.id || 'Unknown',
        name: person ? preferredName(person) : entry.title || 'Unknown',
        gender: gedcomxTypeName(person?.gender?.type) || 'Unknown',
        facts: person ? (person.facts || []).map(formatFact).join('; ') : '',
        relatives: person && gedcomx ? describeRelatives(gedcomx, person) : [],
        record: title('Record') || 'Unknown record',
        collection: title('Collection') || legacyCollection || 'Unknown collection',
      };
    });
    return { total: data.results ?? records.length, records };
  }

  async searchFullText(params: { text: string; collectionId?: string; limit?: number; offset?: number }) {
    const data = await this.request<{
      results?: number;
      entries?: Array<{
        id?: string;
        sourceUrl?: string;
        collectionTitle?: string;
        content?: {
          title?: string;
          recordType?: string;
          recordDate?: string;
          recordPlace?: string;
          textDocument?: string;
          highlightTexts?: string[];
        };
      }>;
    }>('/service/search/fulltext/search', {
      'q.text': params.text,
      'f.collectionId': params.collectionId,
      count: params.limit || 10,
      offset: params.offset || 0,
    });

    const documents = (data.entries || []).map((entry) => ({
      id: entry.id || '',
      title: entry.content?.title || 'Untitled document',
      collection: entry.collectionTitle || 'Unknown collection',
      url: entry.sourceUrl || '',
      excerpt: excerpt(entry.content?.textDocument || '', entry.content?.highlightTexts || []),
    }));
    return { total: data.results || 0, documents };
  }

  /** All searchable record collections, fetched once per server session (~3 MB). */
  private loadCollections(): Promise<CollectionSummary[]> {
    this.collectionsCache ??= this.request<{
      entries?: Array<{
        content?: {
          gedcomx?: {
            collections?: Array<{
              id?: string;
              title?: string;
              searchMetadata?: Array<{ recordCount?: number; imageCount?: number; startYear?: number; endYear?: number; region?: string }>;
            }>;
          };
        };
      }>;
    }>('/service/search/hr/v2/collections', { count: 5000, offset: 0 })
      .then((data) =>
        (data.entries || []).map((entry) => {
          const collection = entry.content?.gedcomx?.collections?.[0];
          const meta = collection?.searchMetadata?.[0];
          return {
            id: collection?.id || '',
            title: collection?.title || 'Untitled collection',
            recordCount: meta?.recordCount || 0,
            imageCount: meta?.imageCount || 0,
            startYear: meta?.startYear,
            endYear: meta?.endYear,
            region: meta?.region || '',
          };
        }),
      )
      .catch((error) => {
        this.collectionsCache = undefined;
        throw error;
      });
    return this.collectionsCache;
  }

  async searchCollections(params: { query?: string; year?: number; limit?: number }) {
    // Match at word starts so "kansas" doesn't match "Arkansas" but "marriage" matches "Marriages".
    const patterns = (params.query || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((word) => new RegExp(`(^|[^\\p{L}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu'));
    const matches = (await this.loadCollections()).filter((collection) => {
      const haystack = `${collection.title} ${collection.region.replace(/_/g, ' ')}`;
      const inYears =
        params.year === undefined ||
        ((collection.startYear ?? -Infinity) <= params.year && params.year <= (collection.endYear ?? Infinity));
      return inYears && patterns.every((pattern) => pattern.test(haystack));
    });
    matches.sort((a, b) => b.recordCount - a.recordCount);
    return { total: matches.length, collections: matches.slice(0, params.limit || 20) };
  }

  async searchCatalog(params: { keywords: string; limit?: number; offset?: number }) {
    const data = await this.request<{
      totalHits?: number;
      searchHits?: Array<{
        metadataHit?: {
          metadata?: {
            title?: Array<{ value?: string }>;
            creator?: string[];
            identifier?: { value?: string };
            repositoryCalls?: Array<{ title?: string }>;
          };
        };
      }>;
    }>('/service/search/catalog/v3/search', {
      'q.keywords': params.keywords,
      count: params.limit || 10,
      offset: params.offset || 0,
    });

    const items = (data.searchHits || []).map((hit) => {
      const metadata = hit.metadataHit?.metadata;
      // The site links to /search/catalog/<last path segment>, prefix (e.g. "olib:") included.
      const id = metadata?.identifier?.value?.match(/\/([^/]*)$/)?.[1];
      return {
        title: metadata?.title?.[0]?.value || 'Untitled',
        creators: metadata?.creator || [],
        url: id ? `https://www.familysearch.org/search/catalog/${id}` : '',
        repositories: [...new Set((metadata?.repositoryCalls || []).map((r) => r.title).filter(Boolean))] as string[],
      };
    });
    return { total: data.totalHits || 0, items };
  }

  async searchPlaces(name: string, limit = 10) {
    const data = await this.request<{
      entries?: Array<{
        score?: number;
        content?: {
          gedcomx?: {
            places?: Array<{
              id?: string;
              latitude?: number;
              longitude?: number;
              display?: { fullName?: string; type?: string };
              temporalDescription?: { formal?: string };
            }>;
          };
        };
      }>;
    }>('/platform/places/search', { q: `name:"${name.replace(/"/g, '')}"`, count: limit }, ATOM_JSON);

    return (data.entries || []).map((entry) => {
      const place = entry.content?.gedcomx?.places?.[0];
      return {
        id: place?.id || '',
        name: place?.display?.fullName || 'Unknown',
        type: place?.display?.type || '',
        existed: place?.temporalDescription?.formal?.replace(/\+/g, '') || '',
        coordinates: place?.latitude !== undefined ? `${place.latitude}, ${place.longitude}` : '',
        score: entry.score,
      };
    });
  }

  async interpretDate(text: string) {
    const data = await this.request<{
      dates?: Array<{
        original?: string;
        gedcomx?: string;
        localizedDate?: { value?: string };
        detail?: { simpleDates?: Array<{ isApproximate?: boolean; precision?: string }> };
      }>;
    }>('/service/standards/date/ws/dates/interp', { text });

    return (data.dates || []).map((date) => ({
      original: date.original || text,
      standard: date.localizedDate?.value || 'Unrecognized',
      formal: date.gedcomx || '',
      approximate: Boolean(date.detail?.simpleDates?.some((d) => d.isApproximate)),
      precision: date.detail?.simpleDates?.[0]?.precision || '',
    }));
  }

  /** Image ARKs of a digital film (DGS / image group number), in viewer order. */
  async getFilmImages(film: string): Promise<FilmImages> {
    const { dgsNum } = parseFilmRef(film);
    const cached = this.filmCache.get(dgsNum);
    if (cached) return cached;

    const data = await this.postJson<{
      dgsNum?: string;
      images?: string[];
      catalogs?: Array<{ data?: { display_title?: string; titleno?: string } }>;
    }>('/search/filmdatainfo/film-data', {
      type: 'film-data',
      loggedIn: true,
      sessionId: this.sessionId,
      args: {
        dgsNum,
        locale: 'en',
        state: { imageOrFilmUrl: `/search/film/${dgsNum}`, viewMode: 'i', selectedImageIndex: -1 },
      },
    });

    const arkIds = (data.images || []).map((url) => normalizeImageArk(url));
    if (!arkIds.length) {
      throw new FamilySearchSessionError(
        `Film ${dgsNum} has no images available to this account (not digitized, or restricted).`,
        404,
      );
    }

    const result: FilmImages = {
      dgsNum,
      arkIds,
      catalogs: (data.catalogs || []).map((catalog) => ({
        id: catalog.data?.titleno,
        title: catalog.data?.display_title || 'Untitled catalog entry',
      })),
    };
    this.filmCache.set(dgsNum, result);
    return result;
  }

  /** Film number and access rights of one image. */
  async getImageInfo(image: string): Promise<{ arkId: string; dgsNum?: string; rights?: ImageRights }> {
    const arkId = normalizeImageArk(image);
    const data = await this.postJson<{
      dgsNum?: string;
      meta?: { sourceDescriptions?: Array<{ rights?: string[] }> };
    }>('/search/filmdatainfo/image-data', {
      type: 'image-data',
      args: {
        imageURL: `${BASE_URL}/ark:/61903/${arkId}`,
        locale: 'en',
        state: { imageOrFilmUrl: '', selectedImageIndex: -1, viewMode: 'i' },
      },
    });

    return {
      arkId,
      dgsNum: data.dgsNum,
      rights: parseImageRights(data.meta?.sourceDescriptions?.[0]?.rights),
    };
  }

  /**
   * Resolves an image given either its ARK, or a film plus a 1-based image
   * number (the "Image N of M" the viewer shows).
   */
  async resolveImage(ref: { image?: string; film?: string; index?: number }): Promise<ResolvedImage> {
    if (ref.image) {
      const info = await this.getImageInfo(ref.image);
      const film = info.dgsNum ? await this.getFilmImages(info.dgsNum).catch(() => undefined) : undefined;
      const position = film ? film.arkIds.indexOf(info.arkId) : -1;
      return {
        ...info,
        index: position >= 0 ? position + 1 : undefined,
        total: film?.arkIds.length,
      };
    }

    if (ref.film) {
      const filmRef = parseFilmRef(ref.film);
      const index = ref.index ?? filmRef.index;
      if (!index) {
        throw new FamilySearchSessionError('Give index (the 1-based image number the viewer shows) together with film.');
      }
      const film = await this.getFilmImages(filmRef.dgsNum);
      if (index < 1 || index > film.arkIds.length) {
        throw new FamilySearchSessionError(
          `Film ${film.dgsNum} has ${film.arkIds.length} images; image ${index} is out of range.`,
        );
      }
      const arkId = film.arkIds[index - 1];
      const info = await this.getImageInfo(arkId);
      return { arkId, dgsNum: film.dgsNum, index, total: film.arkIds.length, rights: info.rights };
    }

    throw new FamilySearchSessionError('Provide image (an image ARK or viewer URL), or film plus index.');
  }

  /** Full-resolution JPEG, or a scaled one when width is given. */
  async fetchImage(arkId: string, width?: number): Promise<Buffer> {
    this.ensureAuthenticated();

    const variant = width ? `scale?width=${width}` : '$dist';
    const url = this.buildSafeUrl(`/service/records/storage/deepzoomcloud/dz/v1/${arkId}/${variant}`);
    await this.throttle();
    const response = await fetch(url, {
      headers: this.headers('image/jpeg,image/*;q=0.9,*/*;q=0.5'),
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') || '';

    if (response.ok && contentType.startsWith('image/') && buffer[0] === 0xff && buffer[1] === 0xd8) {
      return buffer;
    }

    const textual = contentType.includes('json') || contentType.startsWith('text');
    const detail = textual
      ? buffer.toString('utf8', 0, 200).replace(/\s+/g, ' ')
      : `${buffer.length} bytes of ${contentType || 'unknown type'}`;
    if (response.status === 401) {
      throw sessionExpiredError(401);
    }
    if (/error\s*15|incapsula|blocked by our security/i.test(detail)) {
      throw new FamilySearchSessionError(
        'Image request blocked by FamilySearch security (error 15). Re-run login-with-browser to refresh cookies.',
        403,
      );
    }
    throw new FamilySearchSessionError(`Image ${arkId} could not be fetched (${response.status}): ${detail}`, response.status);
  }
}

export interface RecordSearchParams {
  givenName?: string;
  surname?: string;
  exactSurname?: boolean;
  gender?: 'MALE' | 'FEMALE';
  birthDate?: string;
  birthYearFrom?: string;
  birthYearTo?: string;
  birthPlace?: string;
  deathDate?: string;
  deathYearFrom?: string;
  deathYearTo?: string;
  deathPlace?: string;
  marriageDate?: string;
  marriageYearFrom?: string;
  marriageYearTo?: string;
  marriagePlace?: string;
  residencePlace?: string;
  anyPlace?: string;
  spouseGivenName?: string;
  spouseSurname?: string;
  fatherGivenName?: string;
  fatherSurname?: string;
  motherGivenName?: string;
  motherSurname?: string;
  recordCountry?: string;
  collectionId?: string;
  limit?: number;
  offset?: number;
}

type StringSearchParam = Exclude<
  keyof RecordSearchParams,
  'exactSurname' | 'gender' | 'birthDate' | 'deathDate' | 'marriageDate' | 'limit' | 'offset'
>;

const RECORD_SEARCH_PARAMS: ReadonlyArray<[StringSearchParam, string]> = [
  ['givenName', 'q.givenName'],
  ['surname', 'q.surname'],
  ['birthYearFrom', 'q.birthLikeDate.from'],
  ['birthYearTo', 'q.birthLikeDate.to'],
  ['birthPlace', 'q.birthLikePlace'],
  ['deathYearFrom', 'q.deathLikeDate.from'],
  ['deathYearTo', 'q.deathLikeDate.to'],
  ['deathPlace', 'q.deathLikePlace'],
  ['marriageYearFrom', 'q.marriageLikeDate.from'],
  ['marriageYearTo', 'q.marriageLikeDate.to'],
  ['marriagePlace', 'q.marriageLikePlace'],
  ['residencePlace', 'q.residencePlace'],
  ['anyPlace', 'q.anyPlace'],
  ['spouseGivenName', 'q.spouseGivenName'],
  ['spouseSurname', 'q.spouseSurname'],
  ['fatherGivenName', 'q.fatherGivenName'],
  ['fatherSurname', 'q.fatherSurname'],
  ['motherGivenName', 'q.motherGivenName'],
  ['motherSurname', 'q.motherSurname'],
  ['recordCountry', 'f.recordCountry'],
  ['collectionId', 'f.collectionId'],
];

function describeRelatives(record: Pick<GxDocument, 'persons' | 'relationships'>, principal: GxPerson): string[] {
  const byId = new Map((record.persons || []).map((p) => [p.id || '', p]));
  const self = principal.id || '';
  return (record.relationships || []).flatMap((rel) => {
    const p1 = resourceRefId(rel.person1);
    const p2 = resourceRefId(rel.person2);
    if (p1 !== self && p2 !== self) return [];
    const other = byId.get(p1 === self ? p2 : p1);
    if (!other) return [];
    const role = rel.type?.endsWith('Couple')
      ? 'Spouse'
      : rel.type?.endsWith('ParentChild')
        ? p2 === self
          ? 'Parent'
          : 'Child'
        : 'Related';
    return [`${role}: ${preferredName(other)}`];
  });
}

interface SuggestionHolder {
  suggestions?: {
    researchSuggestionList?: Array<{ type?: { name?: string } }> | null;
    dataQualityList?: Array<{ type?: { name?: string } }> | null;
  };
}

interface PedigreePerson extends SuggestionHolder {
  id?: string;
  name?: string;
  lifespan?: string;
  fullLifespan?: string;
  hasRecordHints?: boolean;
}

interface PedigreeCouple extends SuggestionHolder {
  parent1?: PedigreePerson;
  parent2?: PedigreePerson;
}

function suggestionNames(holder: SuggestionHolder): string[] {
  return [...(holder.suggestions?.researchSuggestionList || []), ...(holder.suggestions?.dataQualityList || [])]
    .map((suggestion) => suggestion.type?.name)
    .filter((name): name is string => Boolean(name));
}

function formatPedigreeSummary(person?: PedigreePerson): string {
  if (!person?.id) return 'Unknown';
  return `${person.name || 'Unknown'} (${person.fullLifespan || person.lifespan || '?'}) [${person.id}]`;
}

interface RelationshipPathStep {
  indexInPath?: number;
  person?: {
    id?: string;
    lifespan?: string;
    commonAncestor?: boolean;
    relationshipToPreviousDescription?: string;
    nameConclusion?: { details?: { fullText?: string } };
  };
}

export interface QualityIssue {
  issueType?: string;
  scoreType?: string;
  conclusionType?: string;
  conclusionName?: string;
  conclusionOriginalDate?: string;
  sourceName?: string;
  sourceOriginalDate?: string;
  sourceTitle?: string;
}

export interface CollectionSummary {
  id: string;
  title: string;
  recordCount: number;
  imageCount: number;
  startYear?: number;
  endYear?: number;
  region: string;
}

export interface ImageRights {
  restricted: boolean;
  allowDownload: boolean;
  authorized: boolean;
}

export interface FilmImages {
  dgsNum: string;
  arkIds: string[];
  catalogs: Array<{ id?: string; title: string }>;
}

export interface ResolvedImage {
  arkId: string;
  dgsNum?: string;
  /** 1-based position in the film, as the viewer numbers images. */
  index?: number;
  total?: number;
  rights?: ImageRights;
}

/** Accepts an image ARK (3:1:...), an ark:/61903/3:1:... path, or a viewer / image.xml URL. */
export function normalizeImageArk(input: string): string {
  const value = input.trim();
  const match = value.match(/3:1:([A-Z0-9]+(?:-[A-Z0-9]+)+)/i);
  if (match) return `3:1:${match[1].toUpperCase()}`;
  if (/^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(value)) return `3:1:${value.toUpperCase()}`;
  if (/[0-9]:[0-9]:[A-Z0-9]/i.test(value)) {
    throw new FamilySearchSessionError(
      `${value} is not an image ARK (images start with 3:1:; 1:1: is an indexed record).`,
    );
  }
  throw new FamilySearchSessionError(`Could not read an image ARK from "${value}".`);
}

/**
 * Accepts a DGS / image group number, or a /search/film/... or
 * records/images...imageGroupNumbers=... URL. An i= query value (0-based in the
 * viewer URL) becomes the 1-based index.
 */
export function parseFilmRef(input: string): { dgsNum: string; index?: number } {
  const value = input.trim();
  const number =
    value.match(/\/search\/film\/(\d+)/)?.[1] ||
    value.match(/(?:imageGroupNumbers|dgsNum)=(\d+)/)?.[1] ||
    value.match(/^(?:dgs\s*)?(\d{6,9})$/i)?.[1];
  if (!number) {
    throw new FamilySearchSessionError(`Could not read a film (DGS) number from "${value}".`);
  }
  const i = value.match(/[?&]i=(\d+)/)?.[1];
  return { dgsNum: number.padStart(9, '0'), index: i !== undefined ? Number(i) + 1 : undefined };
}

export function parseImageRights(rights?: string[]): ImageRights | undefined {
  const accessControl = rights?.find((right) => right.includes('accessControl?'));
  if (!accessControl) return undefined;
  const params = new URL(accessControl).searchParams;
  return {
    restricted: params.get('restricted') === 'true',
    allowDownload: params.get('allowDownload') === 'true',
    authorized: params.get('authorized') === 'true',
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.trunc(value) || min, min), max);
}

function sessionExpiredError(status: number): FamilySearchSessionError {
  return new FamilySearchSessionError(
    'FamilySearch session is not signed in or has expired. Run login-with-browser to sign in again.',
    status,
  );
}

function errorDetail(data: unknown): string {
  if (typeof data !== 'object' || data === null) return '';
  const record = data as { message?: string; detail?: string; error?: string; errors?: Array<{ message?: string }> };
  return record.message || record.detail || record.errors?.[0]?.message || record.error || '';
}

/** ~300 characters of document text around the first highlighted term. */
function excerpt(text: string, highlights: string[]): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const lower = clean.toLowerCase();
  const hit = highlights.map((h) => lower.indexOf(h.toLowerCase())).find((index) => index >= 0) ?? 0;
  const start = Math.max(hit - 150, 0);
  return `${start > 0 ? '…' : ''}${clean.slice(start, start + 300)}${start + 300 < clean.length ? '…' : ''}`;
}

export function extractCookieValue(cookieHeader: string, name: string): string {
  return cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1] || '';
}

function buildCookieHeader(sessionId?: string, fsAnid?: string): string {
  const parts: string[] = [];
  if (sessionId) parts.push(`fssessionid=${sessionId}`);
  if (fsAnid) parts.push(`fs_anid=${fsAnid}`);
  return parts.join('; ');
}
