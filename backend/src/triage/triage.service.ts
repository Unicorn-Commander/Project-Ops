/**
 * Project-Ops Triage Agent (PO-owned; registers in Brigade via the MCP manifest).
 *
 * Ingests candidate action items (from Meeting-Ops or ANY source), routes each to
 * the best-fitting project, dedups, and writes a TriageProposal for human review.
 * Items with no good project home get proposedProjectId = null -> the
 * "Unassigned / needs a project" inbox, from which a user assigns them to an
 * existing project or creates a new one (createProjectFromUnassigned).
 *
 * With PROJECT_OPS_USE_ORG_ROUTE OFF, inference runs on local hardware reached
 * from the PO backend on gpu-server over the LAN:
 *   - embeddings + rerank: Infinity (bge-m3 / bge-reranker-v2-m3) on gpu-node-2
 *   - reasoning: Qwen3.6-35B-A3B-Vision on gpu-node-1
 * With the flag ON, all three calls use the org gateway routes `embed` and
 * `batch`; the gateway chooses the target for the org.
 * Thinking stays ON (it materially improves the keep/route judgment); per-item
 * calls keep the token budget bounded so the answer is never starved.
 *
 * Nothing is created in Project-Ops until a human approves a proposal.
 *
 * SUITE TENANCY (Phase 2, B9): every TriageProposal read/write runs inside
 * `WorkspaceContextService.runForUser(user, tx => ..., workspaceId)` so the DB
 * RLS GUC scopes it to the active workspace. All triage-owned DB access goes
 * through the passed `tx`, never `this.prisma`. The project embedding index is
 * cached PER WORKSPACE (keyed by workspaceId) — a global cache would let
 * workspace A's ingest match against workspace B's projects (R5). Additive +
 * inert while PROJECT_OPS_TENANCY_ENABLED is off (membership resolution is a
 * no-op and withWorkspace runs under the BYPASSRLS owner connection).
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { Prisma, TaskPriority, User } from '@prisma/client';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { ucUidOf } from '../common/workspace/workspace.util';
import { MembershipService } from '../common/workspace/membership.service';
import {
  canReadAllProjects,
  isGuest,
  projectReadWhere,
  resolveProjectCaller,
} from '../common/workspace/project-visibility';
import { ProjectsService } from '../projects/projects.service';
import { TasksService } from '../tasks/tasks.service';
import { redactText } from '../common/logging/redact-error';
import {
  TRIAGE_LIST_STATUS_VALUES,
  TriageAction,
  TriageReasonPreset,
  MAX_PROJECT_PROPOSALS,
  type CreateTriageProjectDto,
  type TriageListStatus,
} from './dto/triage-proposals.dto';
import {
  ORG_GATEWAY_KEY_PROVIDER,
  OrgGatewayError,
  type OrgGatewayKeyProvider,
} from './org-gateway.client';

export type CandidateItem = {
  text: string;
  owner?: string | null;
  sourceType?: string;
  /** stable id from the source (e.g. meeting-ops action_items.id) for idempotency */
  sourceActionItemId?: string;
  sourceRef?: Record<string, any>;
};

export type TriageDecision = {
  proposalId: string;
  action: TriageAction;
  targetProjectId?: string;
  reasonPreset?: TriageReasonPreset;
  reason?: string;
  duplicateOfTaskId?: string;
};

export type TriageDecisionResult = {
  id: string;
  ok: boolean;
  taskId?: string;
  error?: string;
};

/** A task created by an approval, held until its transaction commits (PO-TRIAGE-CTX-7). */
type CreatedTask = { id: string; projectId: string; assignedToId?: string | null };

type TriageReviewMetadata = Pick<TriageDecision, 'reasonPreset' | 'reason' | 'duplicateOfTaskId'>;

export type TriageListOptions = {
  status?: TriageListStatus;
  limit?: number;
  offset?: number;
};

/** Max candidate items per ingest call (PO-DOS-1a): each costs an embed + rerank + LLM pass. */
export const MAX_INGEST_ITEMS = 50;
/** Max chars of text per candidate item (PO-DOS-1a), checked before any embed/LLM call. */
export const MAX_ITEM_TEXT_CHARS = 4000;

/** Max chars stored for a proposed task title (PO-INJ-1b). */
export const MAX_PROPOSED_TITLE_CHARS = 200;

/**
 * PO-INJ-1b: proposed titles come from the LLM (or raw item text) and are stored
 * verbatim. Strip ASCII/Unicode control characters (which can smuggle terminal
 * escapes or break downstream rendering) and cap the length before storing.
 */
export function sanitizeTriageTitle(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = String(value)
    .replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, MAX_PROPOSED_TITLE_CHARS);
  // F7: a title that sanitises to empty (e.g. only control/bidi characters)
  // falls back to a stable placeholder rather than storing an empty string.
  return cleaned.length > 0 ? cleaned : 'Untitled';
}

type ProjIndexEntry = {
  id: string;
  number: string;
  title: string;
  vec: number[];
};

/** A workspace-scoped, time-boxed project embedding index cache entry. */
type ProjIndexCacheEntry = {
  entries: ProjIndexEntry[];
  at: number;
};

type OrgRouteContext = {
  orgId: string;
  userId?: string;
};

@Injectable()
export class TriageService {
  private readonly logger = new Logger(TriageService.name);
  /**
   * Project embedding index cache, keyed by workspaceId. MUST be workspace-keyed:
   * the index is the routing candidate set, so a global cache would serve
   * workspace A's projects as candidates for workspace B's items (cross-tenant
   * leak via routing). See blueprint R5.
   */
  private readonly projIndexByWorkspace = new Map<string, ProjIndexCacheEntry>();
  private static readonly INDEX_TTL_MS = 10 * 60 * 1000;
  private static readonly DEDUP_THRESHOLD = 0.82; // within-batch near-dup backstop

  /**
   * F88: direct upstream inference calls (embed/rerank/qwen) have no deadline.
   * A wedged LAN model hangs the ingest forever, so every direct fetch carries
   * this timeout (config INFINITY_CALL_TIMEOUT_MS, default 30 s). A timeout is
   * mapped to the SAME error path a network failure takes today: a thrown
   * AbortError rejects the fetch, which the caller logs and turns into the
   * fixed "Triage model unavailable" message (no vendor name, no status).
   */
  private get upstreamTimeoutMs(): number {
    const raw = this.config.get<string | number>('INFINITY_CALL_TIMEOUT_MS', 30_000);
    const value = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(value) && value > 0 ? value : 30_000;
  }

  /** F88: an AbortSignal that aborts after the upstream timeout. */
  private upstreamTimeoutSignal(): AbortSignal {
    return AbortSignal.timeout(this.upstreamTimeoutMs);
  }

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly workspaceContext: WorkspaceContextService,
    private readonly projects: ProjectsService,
    private readonly tasks: TasksService,
    @Optional()
    @Inject(ORG_GATEWAY_KEY_PROVIDER)
    private readonly orgGatewayKeyProvider?: OrgGatewayKeyProvider,
    @Optional() private readonly membership?: MembershipService,
  ) {}

  // ---------- config (env with LAN defaults) ----------
  private get useOrgRoute(): boolean {
    const value = this.config.get<boolean | string>('PROJECT_OPS_USE_ORG_ROUTE', false);
    if (typeof value === 'boolean') return value;
    return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
  }

  private get orgGatewayBaseUrl(): string {
    const value = this.config.get<string>('ORG_GATEWAY_BASE_URL')?.trim();
    if (!value) {
      throw new OrgGatewayError(
        'Project-Ops gateway unavailable: ORG_GATEWAY_BASE_URL is not configured',
      );
    }
    return value.replace(/\/+$/, '');
  }

  private get embedUrl() {
    return this.config.get<string>('INFINITY_EMBEDDINGS_URL', 'http://198.51.100.14:8082');
  }
  private get rerankUrl() {
    return this.config.get<string>('INFINITY_RERANK_URL', 'http://198.51.100.14:8083');
  }
  private get qwenUrl() {
    return this.config.get<string>('QWEN_URL', 'http://198.51.100.68:8088/v1/chat/completions');
  }
  private get qwenModel() {
    return this.config.get<string>('QWEN_MODEL', 'Qwen3.6-35B-A3B-Vision');
  }
  private get embedModel() {
    return this.config.get<string>('INFINITY_EMBED_MODEL', 'BAAI/bge-m3');
  }
  private get rerankModel() {
    return this.config.get<string>('INFINITY_RERANK_MODEL', 'BAAI/bge-reranker-v2-m3');
  }

  /**
   * PO-TRIAGE-RERANK-FB-1: minimum top rerank score to route an item by the
   * reranker when the decision model failed. Unset, empty, non-numeric or
   * outside (0, 1] = OFF (today's behaviour exactly). Calibrate the bar with
   * scripts/triage-rerank-calibrate.ts before turning it on.
   */
  private get rerankFallbackMinScore(): number | null {
    const raw = this.config.get<string | number>('TRIAGE_RERANK_FALLBACK_MIN_SCORE', '');
    const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
    return Number.isFinite(value) && value > 0 && value <= 1 ? value : null;
  }

  // ---------- inference helpers ----------
  private async embed(texts: string[], route?: OrgRouteContext): Promise<number[][]> {
    if (this.useOrgRoute) {
      if (!route)
        throw new OrgGatewayError('Project-Ops gateway unavailable: workspace is missing');
      const data = await this.callOrgRoute('/embeddings', { model: 'embed', input: texts }, route);
      if (!Array.isArray(data?.data)) {
        throw new OrgGatewayError('Project-Ops gateway unavailable: invalid embeddings response');
      }
      const embeddings = data.data.map((entry: any) => entry?.embedding as number[]);
      if (embeddings.some((embedding: unknown) => !Array.isArray(embedding))) {
        throw new OrgGatewayError('Project-Ops gateway unavailable: invalid embeddings response');
      }
      return embeddings;
    }

    let res: Response;
    try {
      res = await fetch(`${this.embedUrl}/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.embedModel, input: texts }),
        signal: this.upstreamTimeoutSignal(),
      });
    } catch {
      // F88: a timeout (AbortError) or a network failure both take this path,
      // the SAME fixed message a network failure produced before the timeout.
      this.logger.error(
        `triage: embeddings upstream failed url=${redactText(this.embedUrl)} (timeout or network)`,
      );
      throw new Error('Triage model unavailable');
    }
    if (!res.ok) {
      this.logger.error(
        `triage: embeddings upstream failed url=${redactText(this.embedUrl)} status=${res.status}`,
      );
      throw new Error('Triage model unavailable');
    }
    const data: any = await res.json();
    return (data.data ?? []).map((d: any) => d.embedding as number[]);
  }

  private async rerank(
    query: string,
    docs: string[],
    topN: number,
    route?: OrgRouteContext,
  ): Promise<{ index: number; score: number }[]> {
    if (this.useOrgRoute) {
      if (!route)
        throw new OrgGatewayError('Project-Ops gateway unavailable: workspace is missing');
      const data = await this.callOrgRoute(
        '/rerank',
        { model: 'embed', query, documents: docs, top_n: topN },
        route,
      );
      if (!Array.isArray(data?.results)) {
        throw new OrgGatewayError('Project-Ops gateway unavailable: invalid rerank response');
      }
      const results = data.results.map((entry: any) => ({
        index: entry?.index,
        score: entry?.relevance_score ?? 0,
      }));
      if (
        results.some(
          (result: { index: unknown }) =>
            !Number.isInteger(result.index) ||
            (result.index as number) < 0 ||
            (result.index as number) >= docs.length,
        )
      ) {
        throw new OrgGatewayError('Project-Ops gateway unavailable: invalid rerank response');
      }
      return results;
    }

    let res: Response;
    try {
      res = await fetch(`${this.rerankUrl}/rerank`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.rerankModel,
          query,
          documents: docs,
          top_n: topN,
        }),
        signal: this.upstreamTimeoutSignal(),
      });
    } catch {
      // F88: a timeout (AbortError) or a network failure both take this path.
      this.logger.error(
        `triage: rerank upstream failed url=${redactText(this.rerankUrl)} (timeout or network)`,
      );
      throw new Error('Triage model unavailable');
    }
    if (!res.ok) {
      this.logger.error(
        `triage: rerank upstream failed url=${redactText(this.rerankUrl)} status=${res.status}`,
      );
      throw new Error('Triage model unavailable');
    }
    const data: any = await res.json();
    return (data.results ?? []).map((r: any) => ({
      index: r.index,
      score: r.relevance_score ?? 0,
    }));
  }

  private async qwenDecide(userMsg: string, route?: OrgRouteContext): Promise<any | null> {
    if (this.useOrgRoute) {
      if (!route)
        throw new OrgGatewayError('Project-Ops gateway unavailable: workspace is missing');
      const data = await this.callOrgRoute(
        '/chat/completions',
        {
          model: 'batch',
          messages: [
            { role: 'system', content: TriageService.SYSTEM },
            { role: 'user', content: userMsg },
          ],
          temperature: 0.1,
          max_tokens: 1800,
        },
        route,
      );
      if (!Array.isArray(data?.choices) || !data.choices[0]?.message) {
        throw new OrgGatewayError('Project-Ops gateway unavailable: invalid decision response');
      }
      const msg = data?.choices?.[0]?.message ?? {};
      const text: string = msg.content || msg.reasoning_content || '';
      return this.firstJsonObject(text);
    }

    let res: Response;
    try {
      res = await fetch(this.qwenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.qwenModel,
          messages: [
            { role: 'system', content: TriageService.SYSTEM },
            { role: 'user', content: userMsg },
          ],
          temperature: 0.1,
          max_tokens: 1800,
        }),
        signal: this.upstreamTimeoutSignal(),
      });
    } catch {
      // F88: a timeout (AbortError) or a network failure both take this path.
      this.logger.error(
        `triage: decision model upstream failed url=${redactText(this.qwenUrl)} (timeout or network)`,
      );
      throw new Error('Triage model unavailable');
    }
    if (!res.ok) {
      this.logger.error(
        `triage: decision model upstream failed url=${redactText(this.qwenUrl)} status=${res.status}`,
      );
      throw new Error('Triage model unavailable');
    }
    const data: any = await res.json();
    const msg = data?.choices?.[0]?.message ?? {};
    // content holds the answer; reasoning_content is the (discarded) thinking trace
    const text: string = msg.content || msg.reasoning_content || '';
    return this.firstJsonObject(text);
  }

  /**
   * Workspace.id is the suite's uc-registry workspace_id. The existing
   * entitlement onboarding path receives Ops-Center org_id and uses that UUID
   * directly as Workspace.id (membership.service.ts:304-309), so the workspace
   * id is the existing org-id mapping for this route. No slug is sent.
   */
  private orgRouteContext(workspaceId: string, user: User): OrgRouteContext {
    const orgId = workspaceId.trim();
    if (!orgId) {
      throw new OrgGatewayError(
        'Project-Ops gateway unavailable: workspace is not mapped to an org',
      );
    }
    const actor = user as User & { __isFederationActor?: boolean };
    const userId = actor.__isFederationActor ? undefined : ucUidOf(user) || undefined;
    return { orgId, userId };
  }

  private async callOrgRoute(
    path: string,
    body: Record<string, unknown>,
    route: OrgRouteContext,
  ): Promise<any> {
    if (!this.orgGatewayKeyProvider) {
      throw new OrgGatewayError('Project-Ops gateway unavailable: key provider is not configured');
    }

    let key: string;
    try {
      const provided = await this.orgGatewayKeyProvider.getKey(route.orgId);
      key = typeof provided?.key === 'string' ? provided.key : '';
    } catch (error) {
      if (error instanceof OrgGatewayError) throw error;
      throw new OrgGatewayError('Project-Ops gateway unavailable: org key lookup failed');
    }
    if (!key) {
      throw new OrgGatewayError('Project-Ops gateway unavailable: org key lookup returned no key');
    }

    let response: Response;
    try {
      // F88: the org-route fetch (embed/rerank/decide through the gateway) has
      // no deadline; a wedged gateway would hang every triage run. Abort after
      // the same upstream timeout as the direct calls (INFINITY_CALL_TIMEOUT_MS,
      // default 30 s). The AbortError is caught below and maps to the SAME
      // "request failed" error path a network failure already takes.
      response = await fetch(`${this.orgGatewayBaseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'X-UC-Org-Id': route.orgId,
          'X-UC-App': 'project-ops',
          'X-UC-Feature': 'triage',
          ...(route.userId ? { 'X-UC-User-Id': route.userId } : {}),
        },
        body: JSON.stringify(body),
        signal: this.upstreamTimeoutSignal(),
      });
    } catch {
      throw new OrgGatewayError('Project-Ops gateway unavailable: request failed');
    }
    if (!response.ok) {
      throw new OrgGatewayError(
        `Project-Ops gateway unavailable: returned status ${response.status}`,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new OrgGatewayError('Project-Ops gateway unavailable: invalid response');
    }
  }

  private failedOrgRouteRun(error: unknown) {
    const message =
      error instanceof OrgGatewayError
        ? error.message
        : 'Project-Ops gateway unavailable: triage run failed';
    this.logger.error(`triage: org route run failed error=${message}`);
    return {
      created: 0,
      skipped: 0,
      proposals: [] as any[],
      status: 'FAILED' as const,
      error: message,
      run: { status: 'FAILED' as const, error: message },
    };
  }

  /** Extract the first balanced {...} that has a "keep" key (tolerates prose/think text around it). */
  private firstJsonObject(s: string): any | null {
    for (let st = 0; st < s.length; st++) {
      if (s[st] !== '{') continue;
      let depth = 0;
      for (let e = st; e < s.length; e++) {
        if (s[e] === '{') depth++;
        else if (s[e] === '}') {
          depth--;
          if (depth === 0) {
            try {
              const v = JSON.parse(s.slice(st, e + 1));
              if (v && typeof v === 'object' && 'keep' in v) return v;
            } catch {
              /* keep scanning */
            }
            break;
          }
        }
      }
    }
    return null;
  }

  private cosine(a: number[], b: number[]): number {
    let s = 0,
      na = 0,
      nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      s += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    return s / (Math.sqrt(na) * Math.sqrt(nb) || 1);
  }

  // ---------- cached project embedding index (per workspace) ----------
  /**
   * Cached project embedding index for the ACTIVE workspace, or null when absent
   * or expired. The cache key is `workspaceId` (R5): the index is the candidate
   * set we route against, so it must never be shared across workspaces. On a
   * miss, the caller loads the project rows through an RLS-scoped tx and
   * `buildProjectIndex` embeds them outside any tx.
   */
  private cachedProjectIndex(workspaceId: string): ProjIndexEntry[] | null {
    const cached = this.projIndexByWorkspace.get(workspaceId);
    if (cached && Date.now() - cached.at < TriageService.INDEX_TTL_MS) return cached.entries;
    return null;
  }

  private async buildProjectIndex(
    workspaceId: string,
    rows: Array<{ id: string; projectNumber: string; title: string; description: string | null }>,
    embed: (texts: string[]) => Promise<number[][]> = (texts) => this.embed(texts),
  ): Promise<ProjIndexEntry[]> {
    const texts = rows.map(
      (r) =>
        `${r.projectNumber}: ${r.title}. ${(r.description ?? '')
          .replace(/\s+/g, ' ')
          .slice(0, 500)}`,
    );
    const vecs = texts.length ? await embed(texts) : [];
    const entries: ProjIndexEntry[] = rows.map((r, i) => ({
      id: r.id,
      number: r.projectNumber,
      title: r.title,
      vec: vecs[i] ?? [],
    }));
    this.projIndexByWorkspace.set(workspaceId, { entries, at: Date.now() });
    this.logger.log(`triage: project index built (${entries.length}) ws=${workspaceId}`);
    return entries;
  }

  private static readonly SYSTEM = [
    'You triage ONE meeting action item into Project-Ops. You get the item, candidate projects (most-relevant first), and similar existing tasks.',
    'keep: true if it is a real trackable task; false ONLY for pure device/computer steps, in-call logistics, chit-chat, or vague non-actionable notes.',
    'project: choose the candidate project NUMBER whose SUBJECT genuinely covers this task. Use "NONE" if none is a real topical home. Do NOT force-fit a task onto a project just because they share a generic word like "meeting", "call", "contact", or "data" (a networking lunch or hotel sales call is NOT a software project -> NONE). But DO route a clear topical match.',
    'dup_of_existing: text of a similar_existing_task it clearly duplicates, else null.',
    'title: clean imperative. pri: LOW|MEDIUM|HIGH|URGENT. Owners are diarized speaker labels; never assign.',
    'Return ONLY a JSON object: {"keep":true,"project":"P-00042","dup_of_existing":null,"title":"...","pri":"HIGH"}',
  ].join('\n');

  private toPriority(p: any): TaskPriority {
    const v = String(p ?? '').toUpperCase();
    if (v === 'MED') return TaskPriority.MEDIUM;
    return (['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(v) ? v : 'MEDIUM') as TaskPriority;
  }

  /**
   * Ingest candidate action items -> create TriageProposal rows.
   * Propose-only: no tasks/projects are created here. Idempotent on
   * (workspaceId, sourceType, sourceActionItemId). Three phases: a short RLS
   * read tx (project rows, already-ingested and in-batch repeat items), the
   * embed/rerank/LLM phase with NO transaction or pool connection held, then a
   * short RLS write tx that inserts with skipDuplicates (ON CONFLICT DO NOTHING).
   */
  async ingestCandidates(
    workspaceId: string,
    user: User,
    items: CandidateItem[],
    opts?: { federationActor?: string | null },
  ) {
    if (!opts?.federationActor) await this.workspaceContext.assertCanWrite(user, workspaceId);
    this.logger.log(`triage: ingest start count=${items?.length ?? 0}`);
    if (items?.length > MAX_INGEST_ITEMS) {
      throw new BadRequestException(`items must contain at most ${MAX_INGEST_ITEMS} entries`);
    }
    if (items?.some((it) => typeof it?.text !== 'string' || it.text.length > MAX_ITEM_TEXT_CHARS)) {
      throw new BadRequestException(`item text must be at most ${MAX_ITEM_TEXT_CHARS} characters`);
    }
    if (!items?.length) {
      this.logger.log('triage: ingest finish created=0 deduped=0 skipped=0');
      return { created: 0, skipped: 0, proposals: [] as any[] };
    }

    let route: OrgRouteContext | undefined;
    if (this.useOrgRoute) {
      try {
        route = this.orgRouteContext(workspaceId, user);
      } catch (error) {
        return this.failedOrgRouteRun(error);
      }
    }

    // PO-DOS-1a: the tx is only for DB work. Embed + rerank + LLM calls run
    // between two short transactions so a slow model never pins a pool
    // connection (read phase -> model phase -> write phase).
    const read = async (tx: WorkspaceTxClient) => {
      const cached = this.cachedProjectIndex(workspaceId);
      const rows = cached
        ? null
        : await tx.project.findMany({
            select: { id: true, projectNumber: true, title: true, description: true },
          });
      // PO-DOS-L1: one query for the whole batch. Up to MAX_INGEST_ITEMS
      // (50) sequential findFirst calls walked the unique index one item at a
      // time inside the read tx; a single findMany with OR over the distinct
      // (sourceType, sourceActionItemId) pairs returns the same rows and the
      // loop below only maps them back to item indices. The result is
      // order- and count-identical: a key matches at most one row by the
      // @@unique([workspaceId, sourceType, sourceActionItemId]) index.
      const existing = new Set<number>();
      const seen = new Set<string>();
      const keyOf = (sourceType: string | null | undefined, sourceActionItemId: string | null) =>
        JSON.stringify([sourceType ?? 'MANUAL', sourceActionItemId]);
      const distinctKeys = new Map<string, { sourceType: string; sourceActionItemId: string }>();
      for (const it of items) {
        if (!it.sourceActionItemId) continue;
        const key = keyOf(it.sourceType, it.sourceActionItemId);
        if (!distinctKeys.has(key)) {
          distinctKeys.set(key, {
            sourceType: it.sourceType ?? 'MANUAL',
            sourceActionItemId: it.sourceActionItemId,
          });
        }
      }
      const foundKeys = new Set<string>();
      if (distinctKeys.size) {
        const found = await tx.triageProposal.findMany({
          where: {
            OR: Array.from(distinctKeys.values()),
          },
          select: {
            id: true,
            sourceType: true,
            sourceActionItemId: true,
          },
        });
        for (const row of found) {
          foundKeys.add(keyOf(row.sourceType, row.sourceActionItemId));
        }
      }
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it.sourceActionItemId) continue;
        // A repeat inside the batch counts as skipped, as it did before the split.
        const key = keyOf(it.sourceType, it.sourceActionItemId);
        if (seen.has(key)) {
          existing.add(i);
          continue;
        }
        seen.add(key);
        if (foundKeys.has(key)) existing.add(i);
      }
      return { cached, rows, existing };
    };

    const decide = async (state: Awaited<ReturnType<typeof read>>) => {
      let embeddingDegraded = false;
      const safeEmbed = async (texts: string[]) => {
        try {
          return await this.embed(texts, route);
        } catch (e) {
          if (this.useOrgRoute) throw e;
          if (!embeddingDegraded) {
            embeddingDegraded = true;
            this.logger.warn(
              `triage: embeddings degraded host=${redactText(this.embedUrl)} error=${(e as Error).message}`,
            );
          }
          return texts.map(() => [] as number[]);
        }
      };

      const index =
        state.cached ?? (await this.buildProjectIndex(workspaceId, state.rows ?? [], safeEmbed));
      const itemVecs = await safeEmbed(items.map((it) => it.text));
      const staged: any[] = [];
      let skipped = 0;
      let deduped = 0;

      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (state.existing.has(i)) {
          skipped++;
          continue;
        }

        const vec = itemVecs[i] ?? [];
        const scored = index
          .map((p) => ({ p, c: this.cosine(vec, p.vec) }))
          .sort((a, b) => b.c - a.c)
          .slice(0, 8);
        let order = scored.map((s) => s.p);
        // PO-TRIAGE-RERANK-FB-1: carry the top rerank score next to `order`
        // (null when rerank degraded or returned nothing). `alternatives`
        // keeps storing number+title only.
        let topRerankScore: number | null = null;
        try {
          const rr = await this.rerank(
            it.text,
            scored.map((s) => `${s.p.number}: ${s.p.title}`),
            Math.min(4, scored.length),
            route,
          );
          order = rr.map((r) => scored[r.index].p);
          topRerankScore = rr.length > 0 ? rr[0].score : null;
        } catch (error) {
          if (this.useOrgRoute) throw error;
          this.logger.warn(`triage: rerank degraded host=${redactText(this.rerankUrl)} item=${i}`);
          order = scored.slice(0, 4).map((s) => s.p);
        }

        const userMsg = JSON.stringify({
          action_item: it.text.slice(0, 300),
          candidate_projects: order.map((p) => `${p.number}: ${p.title}`),
          similar_existing_tasks: [] as string[], // existing-task dedup wired in a follow-up
        });

        let decision: any = null;
        try {
          decision = await this.qwenDecide(userMsg, route);
        } catch (e) {
          if (this.useOrgRoute) throw e;
          this.logger.warn(
            `triage: qwen degraded host=${redactText(this.qwenUrl)} item=${i} error=${(e as Error).message}`,
          );
        }

        if (decision?.dup_of_existing) deduped++;

        const keep = decision ? decision.keep !== false : true;
        const projNumber: string | null =
          decision?.project && decision.project !== 'NONE' ? decision.project : null;
        let proj = projNumber ? index.find((p) => p.number === projNumber) : null;
        const top = order[0];

        // PO-TRIAGE-RERANK-FB-1: when the decision model failed (decision is
        // null; the org-route throws instead, so it stays untouched), the bar
        // is ON, the rerank call itself succeeded (not the cosine-only
        // degraded path) and the top score clears the bar, route by the
        // reranker's top project instead of filing Unassigned. Title and
        // priority keep today's no-model values; keep stays true. Below the
        // bar or degraded: today's behaviour, plus a visible reasoning line.
        let reasoning = decision?.reason ?? null;
        const fallbackBar = this.rerankFallbackMinScore;
        if (!decision && !this.useOrgRoute && fallbackBar !== null) {
          if (topRerankScore !== null && topRerankScore >= fallbackBar && order[0]) {
            proj = order[0];
            reasoning = `Routed by the reranker without the decision model (score ${topRerankScore.toFixed(2)}, bar ${fallbackBar.toFixed(2)}).`;
          } else {
            const scoreText = topRerankScore === null ? 'n/a' : topRerankScore.toFixed(2);
            reasoning = `Decision model unavailable; not routed (top reranker score ${scoreText}, bar ${fallbackBar.toFixed(2)}).`;
          }
        }

        const data = {
          workspaceId,
          rawText: it.text,
          owner: it.owner ?? null,
          sourceType: it.sourceType ?? 'MANUAL',
          sourceActionItemId: it.sourceActionItemId ?? null,
          sourceRef: (it.sourceRef ?? null) as any,
          agentKeep: keep,
          proposedProjectId: proj?.id ?? null,
          proposedTitle: sanitizeTriageTitle(decision?.title ?? it.text.slice(0, 120)),
          proposedPriority: this.toPriority(decision?.pri),
          dedupeNote: decision?.dup_of_existing ?? null,
          matchScore: top ? Number(this.cosine(vec, top.vec).toFixed(4)) : null,
          alternatives: order.map((p) => ({
            number: p.number,
            title: p.title,
          })) as any,
          reasoning,
          status: 'PENDING_REVIEW' as const,
          createdById: user.id,
        };
        staged.push(data);
      }
      return { staged, skipped, deduped };
    };

    const write = async (tx: WorkspaceTxClient, plan: Awaited<ReturnType<typeof decide>>) => {
      const created: any[] = [];
      let skipped = plan.skipped;
      for (const data of plan.staged) {
        // ON CONFLICT DO NOTHING: a concurrent retry may have landed since the
        // read phase; a unique violation would abort the whole tx, so skip instead.
        const id = randomUUID();
        const { count } = await tx.triageProposal.createMany({
          data: [{ ...data, id }],
          skipDuplicates: true,
        });
        if (count === 0) {
          skipped++;
          continue;
        }
        created.push(await tx.triageProposal.findUnique({ where: { id } }));
      }
      this.logger.log(
        `triage: ingest finish created=${created.length} deduped=${plan.deduped} skipped=${skipped}`,
      );
      return { created: created.length, skipped, proposals: created };
    };

    // A trusted federation actor (e.g. Meeting-Ops via a Brigade exchange) is
    // NOT a workspace member by design (least privilege); run in the
    // Brigade-vouched workspace WITHOUT the membership re-check runForUser
    // performs. Every human keeps the full runForUser (D5) path. `user.id` for
    // the actor is the synthetic `federation:<app>` id (stamped on
    // createdById + app.uc_uid for attribution).
    const run = <T>(fn: (tx: WorkspaceTxClient) => Promise<T>) =>
      opts?.federationActor
        ? this.workspaceContext.runInWorkspace(workspaceId, user.id, fn)
        : this.workspaceContext.runForUser(user, fn, workspaceId);
    try {
      const state = await run(read);
      const plan = await decide(state);
      return await run((tx) => write(tx, plan));
    } catch (error) {
      if (this.useOrgRoute && error instanceof OrgGatewayError) {
        return this.failedOrgRouteRun(error);
      }
      throw error;
    }
  }

  /**
   * Which proposals this caller may read. A proposal carries raw meeting text,
   * so it follows the project it is routed to: managers see everything in the
   * workspace; everyone else sees only proposals routed to a project they can
   * read, plus unassigned ones they submitted themselves. The unassigned inbox
   * is hidden from a workspace GUEST: a guest gets the routed clause alone.
   */
  private async proposalReadWhere(
    workspaceId: string,
    user: User,
  ): Promise<Prisma.TriageProposalWhereInput> {
    const caller = await resolveProjectCaller(
      [this.membership, this.workspaceContext],
      user,
      workspaceId,
    );
    if (canReadAllProjects(caller)) return {};
    const routed: Prisma.TriageProposalWhereInput = {
      proposedProject: {
        is: { AND: [projectReadWhere(caller), { workspaceId }] },
      },
    };
    if (isGuest(caller)) return routed;
    return {
      OR: [routed, { proposedProjectId: null, createdById: user.id }],
    };
  }

  /** The "Unassigned / needs a project" inbox: kept, no project, not a dup, still pending. */
  async listInbox(workspaceId: string, user: User) {
    this.requireWorkspaceId(workspaceId);
    const readable = await this.proposalReadWhere(workspaceId, user);
    return this.workspaceContext.runForUser(
      user,
      (tx) =>
        tx.triageProposal.findMany({
          where: {
            AND: [
              {
                status: 'PENDING_REVIEW',
                agentKeep: true,
                proposedProjectId: null,
                dedupeNote: null,
              },
              readable,
              this.proposalWorkspaceFence(workspaceId),
            ],
          },
          orderBy: { createdAt: 'desc' },
        }),
      workspaceId,
    );
  }

  listPending(workspaceId: string, user: User) {
    return this.listProposals(workspaceId, user, { status: 'PENDING_REVIEW' });
  }

  async listProposals(workspaceId: string, user: User, options: TriageListOptions = {}) {
    this.requireWorkspaceId(workspaceId);
    const status = this.resolveListStatus(options.status);
    const readable = await this.proposalReadWhere(workspaceId, user);
    return this.workspaceContext.runForUser(
      user,
      (tx) =>
        tx.triageProposal.findMany({
          where: {
            AND: [status ? { status } : {}, readable, this.proposalWorkspaceFence(workspaceId)],
          },
          orderBy: { createdAt: 'desc' },
          ...(options.offset !== undefined ? { skip: options.offset } : {}),
          ...(options.limit !== undefined ? { take: options.limit } : {}),
          include: {
            proposedProject: { select: { projectNumber: true, title: true } },
          },
        }),
      workspaceId,
    );
  }

  private resolveListStatus(status?: TriageListStatus) {
    if (!status) return undefined;
    if (status === 'PENDING') return 'PENDING_REVIEW' as const;
    if ((TRIAGE_LIST_STATUS_VALUES as readonly string[]).includes(status)) {
      return status as 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'APPLIED' | 'DROPPED';
    }
    throw new BadRequestException(
      `invalid triage status. Valid values: ${TRIAGE_LIST_STATUS_VALUES.join(', ')}`,
    );
  }

  /** Prisma drops undefined filters, so proposal reads fail closed without a workspace. */
  private requireWorkspaceId(workspaceId: string): string {
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
      throw new BadRequestException('workspaceId is required');
    }
    return workspaceId;
  }

  /** Keep unassigned proposals visible while rejecting a foreign project FK. */
  private proposalWorkspaceFence(workspaceId: string): Prisma.TriageProposalWhereInput {
    return {
      workspaceId,
      OR: [{ proposedProjectId: null }, { proposedProject: { workspaceId } }],
    };
  }

  async approve(
    workspaceId: string,
    user: User,
    proposalId: string,
    overrideProjectId?: string,
    metadata: TriageReviewMetadata = {},
  ) {
    // PO-TRIAGE-CTX-7: tasks created inside the tx are announced only after
    // it committed, so a rolled-back approval never fires an automation.
    const created: CreatedTask[] = [];
    const result = await this.workspaceContext.runForUser(
      user,
      (tx) =>
        this.approveInTx(tx, workspaceId, user, proposalId, overrideProjectId, metadata, created),
      workspaceId,
    );
    this.announceCreatedTasks(workspaceId, user, created);
    return result;
  }

  /** Emit `task.created` once per task, after commit. A listener failure never undoes an approval. */
  private announceCreatedTasks(workspaceId: string, user: User, created: CreatedTask[]) {
    for (const task of created) {
      try {
        this.tasks.emitTaskCreated(workspaceId, user, task);
      } catch (error) {
        this.logger.error(
          `triage: task.created emit failed task=${task.id} error=${(error as Error).message}`,
        );
      }
    }
  }

  /**
   * Approve a proposal inside an existing workspace tx. Shared by `approve` and
   * `createProjectFromUnassigned` so both run in ONE workspace-scoped
   * transaction (and one membership authorization).
   *
   * The Task is created via `this.tasks.createInTx(tx, workspaceId, user, dto)`
   * (B2 landed), so it is created inside THIS workspace tx — one transaction,
   * one membership authorization, and the row is stamped with the active
   * workspaceId rather than inheriting a default.
   *
   * PO-TWICE-F3: the PENDING_REVIEW -> APPLIED transition is a CONDITIONAL
   * updateMany({ where: { id, status: 'PENDING_REVIEW' } }), not a
   * check-then-update. A second approver (or a retried decision) who read the
   * row as PENDING_REVIEW but lost the race writes 0 rows and is treated as
   * "already ruled" (the same answer the read-side check gives today), so a
   * double apply never creates a second Task.
   *
   * PO-TWICE-F3 r2: the conditional CLAIM runs BEFORE the Task is created.
   * The claim flips the row to APPLIED with the resolved project but no task
   * yet; a second approver who loses the race sees 0 rows and throws
   * "already ruled" BEFORE any Task row is written, so in `createProjectFromUnassigned`
   * (approveInTx in a loop inside ONE shared transaction with a per-item
   * try/catch) a lost claim can no longer leave an orphan duplicate Task
   * committed with the project. The winner's Task is then created and its id
   * stamped back onto the row in a second update.
   *
   * The read-side check stays for missing rows, non-pending statuses, and the
   * project-resolution guard.
   */
  private async approveInTx(
    tx: WorkspaceTxClient,
    workspaceId: string,
    user: User,
    proposalId: string,
    overrideProjectId?: string,
    metadata: TriageReviewMetadata = {},
    created?: CreatedTask[],
  ) {
    const p = await tx.triageProposal.findUnique({
      where: { id: proposalId },
    });
    if (!p) throw new NotFoundException('proposal not found');
    if (p.status !== 'PENDING_REVIEW') throw new BadRequestException(`proposal is ${p.status}`);
    const projectId = overrideProjectId ?? p.proposedProjectId;
    if (!projectId)
      throw new BadRequestException(
        'no project resolved: assign one or use create-project-from-unassigned',
      );
    // Claim the transition FIRST: only one caller can flip PENDING_REVIEW to
    // APPLIED, and a loser throws here, before this call writes a Task.
    const claim = await tx.triageProposal.updateMany({
      where: { id: proposalId, status: 'PENDING_REVIEW' },
      data: {
        status: 'APPLIED',
        appliedAt: new Date(),
        reviewedById: user.id,
        proposedProjectId: projectId,
        ...(metadata.reasonPreset !== undefined ? { reasonPreset: metadata.reasonPreset } : {}),
        ...(metadata.duplicateOfTaskId !== undefined
          ? { duplicateOfTaskId: metadata.duplicateOfTaskId }
          : {}),
      },
    });
    if (claim.count === 0) {
      // PO-TWICE-F3: the row changed to a terminal status between the read and
      // the write. Treat it as already ruled (same answer as the read-side
      // check) instead of overwriting the winner's row. No Task was created
      // for this lost claim, so a shared-transaction caller (see
      // createProjectFromUnassigned) cannot be left with an orphan Task.
      throw new BadRequestException('proposal is already ruled');
    }
    const task = await this.tasks.createInTx(tx, workspaceId, user, {
      projectId,
      title: p.proposedTitle,
      description: p.rawText,
      priority: p.proposedPriority,
    } as any);
    // Stamp the winner's Task id back onto the row the claim just moved to
    // APPLIED (no status condition: the claim above is the winner's ticket).
    await tx.triageProposal.updateMany({
      where: { id: proposalId },
      data: { createdTaskId: task.id },
    });
    created?.push(task);
    return tx.triageProposal.findUnique({ where: { id: proposalId } });
  }

  async reject(
    workspaceId: string,
    user: User,
    proposalId: string,
    metadata: TriageReviewMetadata = {},
  ) {
    return this.workspaceContext.runForUser(
      user,
      (tx) => this.rejectInTx(tx, user, proposalId, metadata),
      workspaceId,
    );
  }

  private async rejectInTx(
    tx: WorkspaceTxClient,
    user: User,
    proposalId: string,
    metadata: TriageReviewMetadata,
  ) {
    const p = await tx.triageProposal.findUnique({ where: { id: proposalId } });
    if (!p) throw new NotFoundException('proposal not found');
    if (p.status !== 'PENDING_REVIEW') throw new BadRequestException(`proposal is ${p.status}`);

    return tx.triageProposal.update({
      where: { id: proposalId },
      data: {
        status: 'REJECTED',
        reviewedById: user.id,
        rejectionReason: this.formatRejectionReason(metadata),
        reasonPreset: metadata.reasonPreset ?? null,
        duplicateOfTaskId: metadata.duplicateOfTaskId ?? null,
      } as any,
    });
  }

  private formatRejectionReason(metadata: TriageReviewMetadata): string | null {
    const note = metadata.reason?.trim();
    const context = [
      metadata.duplicateOfTaskId ? `Duplicate of task ${metadata.duplicateOfTaskId}` : undefined,
      metadata.reasonPreset ? `Preset: ${metadata.reasonPreset}` : undefined,
    ].filter(Boolean) as string[];
    const parts = [...context, ...(note ? [note] : [])];
    return parts.length ? parts.join(' — ') : null;
  }

  /**
   * Apply independent decisions in input order. Each item uses the existing
   * single-item service path, so a failed proposal transaction cannot roll back
   * a neighbouring approval/rejection.
   */
  async applyDecisions(
    workspaceId: string,
    user: User,
    decisions: TriageDecision[],
  ): Promise<TriageDecisionResult[]> {
    if (!Array.isArray(decisions) || decisions.length === 0) {
      throw new BadRequestException('at least one triage decision is required');
    }
    if (decisions.length > 200) {
      throw new BadRequestException('a maximum of 200 triage decisions is allowed');
    }

    const results: TriageDecisionResult[] = [];
    for (const decision of decisions) {
      try {
        if (decision.action === TriageAction.APPROVE) {
          const proposal = await this.approve(
            workspaceId,
            user,
            decision.proposalId,
            decision.targetProjectId,
            decision,
          );
          results.push({
            id: decision.proposalId,
            ok: true,
            taskId: proposal?.createdTaskId ?? undefined,
          });
        } else if (decision.action === TriageAction.REJECT) {
          await this.reject(workspaceId, user, decision.proposalId, decision);
          results.push({ id: decision.proposalId, ok: true });
        } else {
          throw new BadRequestException('action must be approve or reject');
        }
      } catch (error) {
        results.push({
          id: decision.proposalId,
          ok: false,
          error: this.decisionErrorMessage(error),
        });
      }
    }
    return results;
  }

  async bulk(
    workspaceId: string,
    user: User,
    proposalIds: string[],
    action: TriageAction,
    metadata: Omit<TriageReviewMetadata, 'reason'> & { reason?: string } = {},
  ) {
    return this.applyDecisions(
      workspaceId,
      user,
      proposalIds.map((proposalId) => ({ proposalId, action, ...metadata })),
    );
  }

  private decisionErrorMessage(error: unknown): string {
    if (error instanceof BadRequestException || error instanceof NotFoundException) {
      return error.message;
    }
    return 'failed to apply triage decision';
  }

  /** Create a NEW project from a set of unassigned proposals, then apply them as its tasks. */
  async createProjectFromUnassigned(
    workspaceId: string,
    user: User,
    proposalIds: string[],
    projectInput: Omit<CreateTriageProjectDto, 'proposalIds'>,
  ) {
    if (!proposalIds.length || proposalIds.length > MAX_PROJECT_PROPOSALS) {
      throw new BadRequestException(`Select between 1 and ${MAX_PROJECT_PROPOSALS} proposals`);
    }
    const created: CreatedTask[] = [];
    const result = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // B1 landed: create the Project inside THIS workspace tx via the
        // tx-accepting variant, so the new Project (and its project-number
        // sequence) is scoped to the active workspace and shares the single
        // runForUser/membership authorization with the proposals applied below.
        const { title, clientName, description, priority } = projectInput;
        const project = await this.projects.createInTx(tx, workspaceId, user, {
          title,
          clientName,
          description,
          priority,
        });
        const applied: string[] = [];
        for (const id of proposalIds) {
          // PO-TRIAGE-CTX-R8: every item runs in its own SAVEPOINT. Without it,
          // one database error (a constraint, an RLS check) aborts the whole
          // Postgres transaction while the catch below swallows it: the later
          // items all fail, the COMMIT silently becomes a ROLLBACK, and the
          // tasks already collected in `created` would be announced although
          // they no longer exist. Rolling back to the savepoint undoes only
          // this item and leaves the transaction healthy.
          const collected = created.length;
          await tx.$executeRaw`SAVEPOINT triage_apply_item`;
          try {
            await this.approveInTx(tx, workspaceId, user, id, project.id, {}, created);
            await tx.$executeRaw`RELEASE SAVEPOINT triage_apply_item`;
            applied.push(id);
          } catch (e) {
            created.length = collected; // nothing from this item is announced
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT triage_apply_item`;
            await tx.$executeRaw`RELEASE SAVEPOINT triage_apply_item`;
            this.logger.warn(`apply ${id} -> new project failed: ${(e as Error).message}`);
          }
        }
        if (!applied.length) {
          // Fail inside runForUser so the project and its sequence allocation roll back together.
          throw new BadRequestException('No selected proposal could be applied');
        }
        return {
          projectId: project.id,
          projectNumber: project.projectNumber,
          applied: applied.length,
        };
      },
      workspaceId,
    );
    this.announceCreatedTasks(workspaceId, user, created);
    return result;
  }
}
