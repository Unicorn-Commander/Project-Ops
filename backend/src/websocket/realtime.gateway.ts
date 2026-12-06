import { publicUserPayload } from '../common/serialization/public-user';
import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { ForbiddenException, Logger } from '@nestjs/common';
import { User, UserRole } from '@prisma/client';
import { AuthService } from '../auth/auth.service';
import { ProjectsService } from '../projects/projects.service';
import { ClientPortalService } from '../client-portal/client-portal.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { isGuest } from '../common/workspace/project-visibility';
import { effectiveUserRole } from '../common/workspace/effective-role';
import { redactForGuest } from '../common/workspace/guest-view';
import { OnEvent } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { ProblemDocumentException, WorkspaceLockCode } from '../common/http/problem-document';

/** The stable lock code (`workspace_suspended` / `workspace_archived`), or null. */
function workspaceLockCodeOf(error: unknown): WorkspaceLockCode | null {
  if (!(error instanceof ProblemDocumentException)) return null;
  const code = (error.getResponse() as { code?: unknown }).code;
  return code === 'workspace_suspended' || code === 'workspace_archived' ? code : null;
}

@WebSocketGateway({
  cors: {
    origin: '*',
    credentials: true,
  },
  namespace: '/realtime',
})
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(RealtimeGateway.name);
  private connectedClients = new Map<string, Socket>();

  constructor(
    private jwtService: JwtService,
    private readonly auth: AuthService,
    private readonly workspace: WorkspaceContextService,
    private readonly projects: ProjectsService,
    private readonly portal: ClientPortalService,
    private readonly configService: ConfigService,
  ) {}

  private verifySocketToken(token: string) {
    const webSecret = this.configService.get<string>('PO_SESSION_JWT_SECRET');
    // A web session is signed with a separate key. Shared-key tokens remain
    // valid for socket authentication, but neither path grants H1 here.
    if (webSecret && webSecret !== this.configService.get<string>('JWT_SECRET')) {
      try {
        const payload = this.jwtService.verify(token, {
          secret: webSecret,
          algorithms: ['HS256'],
        });
        if (payload.po_session === true) return payload;
      } catch {
        // The shared-key path retains the existing socket behavior.
      }
    }
    return this.jwtService.verify(token);
  }

  async handleConnection(client: Socket) {
    try {
      // Extract token from handshake
      const token =
        client.handshake.auth.token || client.handshake.headers.authorization?.split(' ')[1];

      if (!token) {
        this.logger.warn(`Client ${client.id} disconnected: No token provided`);
        client.disconnect();
        return;
      }

      // Verify JWT token
      const payload = this.verifySocketToken(token);
      client.data.authClaims = payload;
      client.data.workspaceId = client.handshake.auth.workspaceId ?? payload.workspace_id ?? null;
      const user = await this.freshUser(client);
      client.data.workspaceId = await this.workspace.resolveAuthorized(
        user,
        client.data.workspaceId,
      );
      // A suspended or archived workspace refuses the socket, as it refuses REST.
      await this.workspace.assertWorkspaceOpen(client.data.workspaceId);
      client.data.user = user;

      // Auto-join the per-user room so the timer widget + personal timesheet
      // get realtime updates regardless of which project room they're in.
      if (payload?.sub) {
        client.join(`user:${user.id}`);
      }

      this.connectedClients.set(client.id, client);
      this.logger.log(`Client connected: ${client.id} (User: ${payload.email})`);

      // Send welcome message
      client.emit('connected', {
        message: 'Connected to Project Ops realtime server',
        userId: payload.sub,
      });
    } catch (error) {
      this.logger.error(`Connection error for client ${client.id}:`, error.message);
      const lockCode = workspaceLockCodeOf(error);
      if (lockCode) client.emit('error', { code: lockCode });
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    this.connectedClients.delete(client.id);
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('join-project')
  async handleJoinProject(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { projectId: string; workspaceId?: string },
  ) {
    try {
      const workspaceId = data.workspaceId ?? client.data.workspaceId;
      await this.authorizeProject(client, data.projectId, workspaceId);
      client.data.projectWorkspaces ??= {};
      client.data.projectWorkspaces[data.projectId] = workspaceId;
      await client.join(`project:${data.projectId}`);
      return { event: 'joined-project', data: { projectId: data.projectId } };
    } catch (error) {
      return { event: 'error', data: { code: workspaceLockCodeOf(error) ?? 'forbidden' } };
    }
  }

  @SubscribeMessage('leave-project')
  async handleLeaveProject(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { projectId: string },
  ) {
    await client.leave(`project:${data.projectId}`);
    delete client.data.projectWorkspaces?.[data.projectId];
    return { event: 'left-project', data: { projectId: data.projectId } };
  }

  @SubscribeMessage('project-update')
  async handleProjectUpdate(@ConnectedSocket() client: Socket, @MessageBody() data: any) {
    try {
      const ws = client.data.projectWorkspaces?.[data.projectId] ?? client.data.workspaceId;
      const { user, guest } = await this.authorizeProject(client, data.projectId, ws);
      // A project guest reads the room; announcing project updates is not theirs.
      if (user.role === UserRole.CLIENT || guest) throw new ForbiddenException();
      await this.workspace.assertCanWrite(user, ws);
      await this.emitProject(
        data.projectId,
        'project-updated',
        { projectId: data.projectId },
        client.id,
      );
      return { event: 'project-update-accepted' };
    } catch (error) {
      return { event: 'error', data: { code: workspaceLockCodeOf(error) ?? 'forbidden' } };
    }
  }

  private async freshUser(client: Socket): Promise<User> {
    const claims = client.data.authClaims;
    if (!claims || typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now())
      throw new ForbiddenException();
    return this.auth.validateJwtPayload(claims);
  }

  private async authorizeProject(client: Socket, projectId: string, requestedWorkspaceId?: string) {
    const user = await this.freshUser(client);
    const workspaceId = await this.workspace.resolveAuthorized(
      user,
      requestedWorkspaceId ?? client.data.workspaceId,
    );
    // Closed workspaces admit no room joins or room events, reads included.
    await this.workspace.assertWorkspaceOpen(workspaceId);
    // A workspace GUEST joins a room only through the shared project rule
    // (ProjectsService.findOne: a `project_members` row), whatever their
    // global role is, so the CLIENT branch below never applies to a guest.
    const guest = isGuest(await this.workspace.projectCaller(user, workspaceId));
    // Reuse the existing CLIENT contact/project fence rather than treating a
    // same-workspace project as automatically visible to every portal client.
    if (user.role === UserRole.CLIENT && !guest)
      await this.portal.getProjectDetails(workspaceId, user, projectId);
    else await this.projects.findOne(workspaceId, user, projectId);
    return { user, guest };
  }

  private async emitProject(projectId: string, event: string, data: any, excludeId?: string) {
    const room = `project:${projectId}`;
    for (const client of this.connectedClients.values()) {
      if (client.id === excludeId || !client.rooms.has(room)) continue;
      try {
        const { user, guest } = await this.authorizeProject(
          client,
          projectId,
          client.data.projectWorkspaces?.[projectId],
        );
        if (
          user.role === UserRole.CLIENT &&
          ['comment-created', 'comment-updated'].includes(event) &&
          data?.isInternal !== false
        )
          continue;
        // No addresses and no money for a guest, as on REST and MCP.
        const payload = publicUserPayload(data);
        client.emit(event, guest ? redactForGuest(payload) : payload);
      } catch {
        await client.leave(room);
      }
    }
  }

  private async emitWorkspace(payload: any, event: string, data: any, approversOnly = false) {
    if (typeof payload.workspaceId !== 'string') return; // Never guess a tenant.
    for (const client of this.connectedClients.values()) {
      try {
        const user = await this.freshUser(client);
        await this.workspace.resolveAuthorized(user, payload.workspaceId);
        await this.workspace.assertWorkspaceOpen(payload.workspaceId);
        const owner = user.id === payload.userId || (payload.userIds ?? []).includes(user.id);
        // Approvers are the EFFECTIVE ADMIN / MANAGER of this workspace: the
        // global role raised by the membership row (a workspace OWNER who is
        // STAFF globally approves; a project guest never does, whatever their
        // global role). `user` is fresh from the database, so the membership is
        // read here rather than taken from a request stamp.
        let approver = false;
        try {
          const caller = await this.workspace.projectCaller(user, payload.workspaceId);
          const role = effectiveUserRole(
            caller.role,
            caller.workspaceActive ? caller.workspaceRole : null,
          );
          if (isGuest(caller) || (role !== UserRole.ADMIN && role !== UserRole.MANAGER)) {
            throw new ForbiddenException();
          }
          await this.workspace.assertCanWrite(user, payload.workspaceId);
          approver = true;
        } catch {
          approver = false;
        }
        if (approversOnly ? approver : owner || approver)
          client.emit(event, publicUserPayload(data));
      } catch {
        /* Revoked/foreign sockets never receive the payload. */
      }
    }
  }

  // Event listeners for automatic broadcasts

  @OnEvent('comment.created')
  async handleCommentCreated(payload: any) {
    const room = `project:${payload.projectId}`;
    await this.emitProject(payload.projectId, 'comment-created', payload.comment);
    this.logger.log(`Comment created event broadcasted to ${room}`);
  }

  @OnEvent('comment.updated')
  async handleCommentUpdated(payload: any) {
    const room = `project:${payload.projectId}`;
    await this.emitProject(payload.projectId, 'comment-updated', payload.comment);
    this.logger.log(`Comment updated event broadcasted to ${room}`);
  }

  @OnEvent('comment.deleted')
  async handleCommentDeleted(payload: any) {
    const room = `project:${payload.projectId}`;
    await this.emitProject(payload.projectId, 'comment-deleted', { commentId: payload.commentId });
    this.logger.log(`Comment deleted event broadcasted to ${room}`);
  }

  @OnEvent('project.status-changed')
  async handleProjectStatusChanged(payload: any) {
    const room = `project:${payload.projectId}`;
    await this.emitProject(payload.projectId, 'project-status-changed', payload);
    this.logger.log(`Project status changed event broadcasted to ${room}`);
  }

  @OnEvent('document.uploaded')
  async handleDocumentUploaded(payload: any) {
    const room = `project:${payload.projectId}`;
    await this.emitProject(payload.projectId, 'document-uploaded', payload.document);
    this.logger.log(`Document uploaded event broadcasted to ${room}`);
  }

  // ── Time tracking ────────────────────────────────────────

  @OnEvent('timeEntry.created')
  async handleTimeEntryCreated(payload: any) {
    await this.toProjectAndUser(payload, 'time-entry-created', payload.timeEntry);
  }

  @OnEvent('timeEntry.updated')
  async handleTimeEntryUpdated(payload: any) {
    await this.toProjectAndUser(payload, 'time-entry-updated', payload.timeEntry);
  }

  @OnEvent('timeEntry.stopped')
  async handleTimeEntryStopped(payload: any) {
    await this.toProjectAndUser(payload, 'time-entry-stopped', payload.timeEntry);
  }

  @OnEvent('timeEntry.deleted')
  async handleTimeEntryDeleted(payload: any) {
    await this.toProjectAndUser(payload, 'time-entry-deleted', { id: payload.id });
  }

  @OnEvent('timesheet.submitted')
  async handleTimesheetSubmitted(payload: any) {
    await this.emitWorkspace(payload, 'timesheet-submitted', payload);
    await this.emitWorkspace(payload, 'timesheet-pending', payload, true);
  }
  @OnEvent('timesheet.approved')
  async handleTimesheetApproved(payload: any) {
    await this.emitWorkspace(payload, 'timesheet-approved', payload);
  }
  @OnEvent('timesheet.rejected')
  async handleTimesheetRejected(payload: any) {
    await this.emitWorkspace(payload, 'timesheet-rejected', payload);
  }
  @OnEvent('billing.invoiced')
  async handleBillingInvoiced(payload: any) {
    for (const projectId of payload.projectIds || [])
      await this.emitProject(projectId, 'billing-invoiced', payload.invoice);
  }
  private async toProjectAndUser(payload: any, event: string, data: any) {
    await this.emitWorkspace(
      { ...payload, workspaceId: payload.workspaceId ?? payload.timeEntry?.workspaceId },
      event,
      data,
    );
  }
  async broadcastToProject(projectId: string, event: string, data: any) {
    await this.emitProject(projectId, event, data);
  }
  /** No callers currently exist. A tenant is mandatory; global payload broadcasts are forbidden. */
  async broadcastToAll(event: string, data: any, workspaceId?: string) {
    if (!workspaceId) throw new ForbiddenException('A workspace is required.');
    await this.emitWorkspace({ workspaceId }, event, data, true);
  }

  getConnectedClientsCount(): number {
    return this.connectedClients.size;
  }
}
