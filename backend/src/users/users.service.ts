import { assertWebAppChange } from '../auth/web-app-session';
import { Injectable, NotFoundException, ConflictException, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateUserDto } from './dto/create-user.dto';
import { OperatorCreateUserDto } from './dto/operator-create-user.dto';
import { OperatorUpdateUserDto } from './dto/operator-update-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { User, Prisma, UserRole, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { isEffectiveAdmin } from '../common/workspace/effective-role';
import { MembershipService } from '../common/workspace/membership.service';
import { guardLastOwner } from '../workspaces/last-owner';
import * as bcrypt from 'bcrypt';

/**
 * The public shape of a user as returned by the REST /users surface.
 *
 * SECURITY: `password` (a bcrypt hash), `keycloakId` (the uchub `sub`, which is
 * also `memberships.userKey` — i.e. the value an attacker needs to forge or
 * target a membership row) and `forcePasswordChange` are NEVER serialized to
 * the users API. They remain available on the internal `User` entity for the
 * auth flows that legitimately need them.
 */
export type SafeUser = Omit<User, 'password' | 'keycloakId' | 'forcePasswordChange'> & {
  _count?: unknown;
};

/** Strip credential/identity-linkage fields from a user before serialization. */
export function toSafeUser<T extends Partial<User>>(user: T): SafeUser {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { password: _p, keycloakId: _k, forcePasswordChange: _f, ...safe } = user as any;
  return safe as SafeUser;
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(private prisma: PrismaService) {}

  // ==========================================================
  // WORKSPACE SCOPING
  // ==========================================================
  //
  // The `users` table is deliberately NOT workspace-columned and carries no
  // RLS policy (it is shared identity, not tenant data). Tenancy for users is
  // therefore expressed through `memberships`: a user belongs to a workspace
  // iff an ACTIVE membership row exists whose `userKey` is that user's
  // keycloakId (uchub sub) or, for local non-SSO users, their local id.
  //
  // Every REST path that reads or mutates a user by id MUST first pass through
  // one of the helpers below. Without them, `prisma.user.findUnique({id})` is
  // an unscoped cross-tenant read — which is exactly the defect this fixes.

  /** ACTIVE membership keys (keycloakId or local id) for one workspace. */
  private async membershipKeys(workspaceId: string): Promise<string[]> {
    const rows = await this.prisma.membership.findMany({
      where: { workspaceId, status: MembershipStatus.ACTIVE },
      select: { userKey: true },
    });
    return rows.map((r) => r.userKey);
  }

  /**
   * A Prisma `where` fragment matching exactly the users who hold an ACTIVE
   * membership in `workspaceId`. Returns a never-matching predicate when the
   * workspace has no members, so a caller can never accidentally widen to "all
   * users" via an empty filter.
   */
  private async workspaceUserWhere(workspaceId: string): Promise<Prisma.UserWhereInput> {
    const keys = await this.membershipKeys(workspaceId);
    if (keys.length === 0) {
      // Impossible predicate: no members => no users visible.
      return { id: { in: [] } };
    }
    return { OR: [{ keycloakId: { in: keys } }, { id: { in: keys } }] };
  }

  /**
   * Assert that `userId` is a member of `workspaceId`, else 404.
   *
   * 404 (not 403) is deliberate: a caller outside the workspace must not be
   * able to distinguish "exists elsewhere" from "does not exist", which would
   * turn this into a cross-tenant user-enumeration oracle.
   */
  async assertInWorkspace(workspaceId: string, userId: string): Promise<User> {
    const scope = await this.workspaceUserWhere(workspaceId);
    const user = await this.prisma.user.findFirst({
      where: { AND: [{ id: userId }, scope] },
    });
    if (!user) {
      this.logger.warn(
        `Blocked out-of-workspace user access: user=${userId} workspace=${workspaceId}`,
      );
      throw new NotFoundException(`User with ID ${userId} not found`);
    }
    return user;
  }

  // ==========================================================
  // SHARED-IDENTITY BOUNDARY (account-takeover fix)
  // ==========================================================
  //
  // A workspace admin is a GLOBAL `UserRole.ADMIN` (every Ops-Center org owner
  // gets it on JIT sign-in), but the `users` row they are editing is shared by
  // every workspace that user belongs to. So a workspace-scoped caller may
  // only act on a user who belongs to THEIR workspace and NO other, and never
  // on an instance operator. Anything wider is the operator's job
  // (InstanceOperatorGuard routes).

  /**
   * Ids of every OTHER workspace `target` belongs to. "Belongs" = any
   * non-REVOKED membership: a SUSPENDED member of workspace B is still B's
   * user, and deleting or deactivating them would still damage B.
   */
  async otherWorkspacesOf(
    target: Pick<User, 'id' | 'keycloakId'>,
    workspaceId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.membership.findMany({
      where: {
        userKey: MembershipService.membershipKey(target),
        workspaceId: { not: workspaceId },
        status: { not: MembershipStatus.REVOKED },
      },
      select: { workspaceId: true },
    });
    return rows.map((r) => r.workspaceId);
  }

  /**
   * Assert that `userId` is a member of `workspaceId` (404 otherwise, see
   * assertInWorkspace) AND belongs to no other workspace, the operator
   * workspace included (409 otherwise). Returns the full row on success.
   *
   * 409 (not 404) is fine here: the caller already proved the user is in their
   * own workspace, so "shared elsewhere" leaks nothing about WHICH workspace.
   */
  async assertExclusiveToWorkspace(
    workspaceId: string,
    userId: string,
    operatorWorkspaceId: string,
  ): Promise<User> {
    const target = await this.assertInWorkspace(workspaceId, userId);
    const others = await this.otherWorkspacesOf(target, workspaceId);
    if (others.length > 0) {
      const isOperator = others.includes(operatorWorkspaceId);
      this.logger.warn(
        `Blocked workspace-scoped write to shared user: user=${userId} workspace=${workspaceId} ` +
          `operator=${isOperator} otherWorkspaces=${others.length}`,
      );
      throw new ConflictException(
        isOperator
          ? 'This user is an instance operator; their account cannot be changed from a workspace.'
          : 'This user also belongs to another workspace; only the instance operator can change their account.',
      );
    }
    return target;
  }

  /** Workspace-scoped counterpart of findOne(). */
  async findOneInWorkspace(workspaceId: string, id: string): Promise<SafeUser> {
    const scope = await this.workspaceUserWhere(workspaceId);
    const user = await this.prisma.user.findFirst({
      where: { AND: [{ id }, scope] },
      include: {
        _count: {
          select: {
            createdProjects: { where: { workspaceId } },
            assignedProjects: { where: { workspaceId } },
            comments: { where: { workspaceId } },
          },
        },
      },
    });

    if (!user) {
      this.logger.warn(`Blocked out-of-workspace user read: user=${id} workspace=${workspaceId}`);
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return toSafeUser(user);
  }

  /** Workspace-scoped counterpart of findAll(). */
  async findAllInWorkspace(
    workspaceId: string,
    params?: {
      skip?: number;
      take?: number;
      where?: Prisma.UserWhereInput;
      orderBy?: Prisma.UserOrderByWithRelationInput;
    },
  ): Promise<{ users: SafeUser[]; total: number }> {
    const { skip, take, where, orderBy } = params || {};
    const scope = await this.workspaceUserWhere(workspaceId);
    const scopedWhere: Prisma.UserWhereInput = where ? { AND: [where, scope] } : scope;

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({ skip, take, where: scopedWhere, orderBy }),
      this.prisma.user.count({ where: scopedWhere }),
    ]);

    return { users: users.map(toSafeUser), total };
  }

  /**
   * Count of users holding an ACTIVE membership in `workspaceId`. Used by the
   * dashboard so `totalUsers` reflects the caller's tenant, not the instance.
   */
  async countInWorkspace(workspaceId: string): Promise<number> {
    const scope = await this.workspaceUserWhere(workspaceId);
    return this.prisma.user.count({ where: scope });
  }

  /**
   * Create a user AND seed their ACTIVE membership in the creating admin's
   * workspace. Without the membership the new user would be invisible to every
   * workspace-scoped read (including the list the admin just created them
   * from), so the two writes belong together.
   */
  async createInWorkspace(workspaceId: string, createUserDto: CreateUserDto): Promise<SafeUser> {
    assertWebAppChange();
    // Field-by-field on purpose: a workspace admin never chooses the GLOBAL
    // role (always STAFF), never pre-links an SSO identity, never sets the
    // active flag and never sets a password AT CREATE, even if a caller
    // somehow bypassed the whitelist pipe. The row starts with no credential.
    // A password can follow through POST /users/:id/reset-password while the
    // row is exclusive to the workspace and NOT yet SSO-linked; once linked,
    // only the operator can set one (and the SSO link clears whatever was
    // set before it).
    return this.createMember(workspaceId, {
      email: createUserDto.email,
      username: createUserDto.username,
      firstName: createUserDto.firstName,
      lastName: createUserDto.lastName,
      role: UserRole.STAFF,
    });
  }

  /**
   * Instance-operator create: may choose the global role (incl. ADMIN) and set
   * a password. A password makes it an operator-created local account unless
   * the operator says otherwise, so it keeps password login when SSO-linked.
   */
  async createAsOperator(workspaceId: string, dto: OperatorCreateUserDto): Promise<SafeUser> {
    assertWebAppChange();
    return this.createMember(workspaceId, {
      ...dto,
      role: dto.role ?? UserRole.STAFF,
      localLoginAllowed: dto.localLoginAllowed ?? !!dto.password,
    });
  }

  private async createMember(workspaceId: string, data: OperatorCreateUserDto): Promise<SafeUser> {
    const user = await this.create(data);
    const userKey = user.keycloakId ?? user.id;
    await this.prisma.membership.upsert({
      where: { userKey_workspaceId: { userKey, workspaceId } },
      // POREM-R4-5: an operator create that reactivates a tombstone is an
      // explicit add, so it clears `revokedAt` in the same statement — an
      // ACTIVE row must never carry a stale fence.
      update: { status: MembershipStatus.ACTIVE, revokedAt: null },
      create: {
        userKey,
        workspaceId,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      },
    });
    this.logger.log(`Seeded membership for new user ${user.email} in workspace ${workspaceId}`);
    return toSafeUser(user);
  }

  async create(createUserDto: OperatorCreateUserDto): Promise<User> {
    assertWebAppChange();
    try {
      // Hash password if provided
      const data: any = { ...createUserDto };
      if (data.password) {
        data.password = await bcrypt.hash(data.password, 10);
      }

      const user = await this.prisma.user.create({
        data,
      });

      this.logger.log(`User created: ${user.email}`);
      return user;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new ConflictException('Email or username already exists');
        }
      }
      throw error;
    }
  }

  async findAll(params?: {
    skip?: number;
    take?: number;
    where?: Prisma.UserWhereInput;
    orderBy?: Prisma.UserOrderByWithRelationInput;
  }): Promise<{ users: User[]; total: number }> {
    const { skip, take, where, orderBy } = params || {};

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        skip,
        take,
        where,
        orderBy,
      }),
      this.prisma.user.count({ where }),
    ]);

    return { users, total };
  }

  async findOne(id: string): Promise<User> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            createdProjects: true,
            assignedProjects: true,
            comments: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return user;
  }

  /**
   * Public lookup; internal auth lookups above deliberately retain the full
   * record.
   *
   * `users` has no RLS, so the membership check here IS the tenant boundary.
   * A caller may always read themselves. Anyone else must hold a membership
   * in the caller's workspace: ACTIVE, and the row active, for ordinary
   * callers; any non-REVOKED membership for an effective admin (they
   * administer suspended and deactivated members). Only from the operator
   * workspace is the lookup global. Every refusal is a 404 so the route is
   * not an existence oracle for users of other workspaces.
   */
  async findPublicOne(id: string, caller: User, workspaceId: string, operatorWorkspaceId: string) {
    return this.prisma.withWorkspace(
      workspaceId,
      MembershipService.membershipKey(caller),
      async (tx) => {
        const target = await tx.user.findUnique({ where: { id } });
        if (!target) throw new NotFoundException('User not found');
        // A portal CLIENT may read only their own record, never staff or other
        // customers (same text as not-found).
        if (caller.role === UserRole.CLIENT && caller.id !== id) {
          throw new NotFoundException('User not found');
        }
        const global = isEffectiveAdmin(caller) && workspaceId === operatorWorkspaceId;
        if (caller.id !== id && !global) {
          const member = await tx.membership.findUnique({
            where: {
              userKey_workspaceId: {
                userKey: MembershipService.membershipKey(target),
                workspaceId,
              },
            },
          });
          const visible = isEffectiveAdmin(caller)
            ? !!member && member.status !== MembershipStatus.REVOKED
            : target.isActive && member?.status === MembershipStatus.ACTIVE;
          if (!visible) {
            this.logger.warn(
              `Blocked out-of-workspace user read: user=${id} workspace=${workspaceId}`,
            );
            throw new NotFoundException('User not found');
          }
        }
        // Counts are scoped too: the identity table is global, its related work is not.
        return tx.user.findUnique({
          where: { id },
          select: {
            id: true,
            email: true,
            username: true,
            firstName: true,
            lastName: true,
            role: true,
            isActive: true,
            lastLoginAt: true,
            createdAt: true,
            updatedAt: true,
            forcePasswordChange: true,
            weeklyCapacityHours: true,
            _count: {
              select: {
                createdProjects: { where: { workspaceId } },
                assignedProjects: { where: { workspaceId } },
                comments: { where: { workspaceId } },
              },
            },
          },
        });
      },
    );
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { email },
    });
  }

  async findByKeycloakId(keycloakId: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { keycloakId },
    });
  }

  /** Display fields only (workspace-scoped PATCH /users/:id). */
  async updateProfile(id: string, dto: UpdateUserProfileDto): Promise<User> {
    assertWebAppChange();
    const data: UpdateUserDto = {};
    if (dto.firstName !== undefined) data.firstName = dto.firstName;
    if (dto.lastName !== undefined) data.lastName = dto.lastName;
    return this.update(id, data);
  }

  /** Global account fields (instance-operator PATCH /operator/users/:id). */
  async updateAccount(id: string, dto: OperatorUpdateUserDto): Promise<User> {
    assertWebAppChange();
    const data: UpdateUserDto = {};
    if (dto.email !== undefined) data.email = dto.email;
    if (dto.username !== undefined) data.username = dto.username;
    if (dto.firstName !== undefined) data.firstName = dto.firstName;
    if (dto.lastName !== undefined) data.lastName = dto.lastName;
    if (dto.role !== undefined) data.role = dto.role;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.localLoginAllowed !== undefined) data.localLoginAllowed = dto.localLoginAllowed;
    return this.update(id, data);
  }

  /**
   * Internal write. Not a route body: callers pass an explicit allow-listed
   * shape (see updateProfile / updateAccount / AuthService password flows).
   */
  async update(id: string, updateUserDto: UpdateUserDto): Promise<User> {
    assertWebAppChange();
    try {
      const user = await this.prisma.user.update({
        where: { id },
        data: updateUserDto,
      });

      this.logger.log(`User updated: ${user.email}`);
      return user;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2025') {
          throw new NotFoundException(`User with ID ${id} not found`);
        }
        if (error.code === 'P2002') {
          throw new ConflictException('Email or username already exists');
        }
      }
      throw error;
    }
  }

  /**
   * Delete a user AND tombstone their membership row in the caller's workspace.
   *
   * PO-EXP-2: refuses (409) a user who belongs to any other workspace, from
   * the operator workspace included: the users row is shared identity, and
   * deleting it nulls audit user references and cascades notifications and
   * saved views in every other tenant.
   *
   * `memberships` is keyed by (userKey, workspaceId) and has no FK to `users`
   * (userKey is the uchub sub, not a local id), so deleting the user alone
   * would strand the membership — and a later user with the same keycloakId
   * would silently inherit it.
   *
   * PO-REMOVE-2C: the membership is NOT deleted, it becomes a REVOKED tombstone
   * (keyed by keycloakId, which survives the user delete). Deleting the row
   * made this admin removal undoable: an SSO person whose org is entitled would
   * JIT-recreate both the user and an ACTIVE membership on their next sign-in.
   * The tombstone makes every sign-in / JIT path refuse to re-grant access, so
   * this is a real removal — the same way the members-surface removal is. A
   * pending invitation for that email in this workspace is revoked too, so an
   * old link is not a way back either.
   */
  async removeInWorkspace(workspaceId: string, id: string): Promise<User> {
    assertWebAppChange();
    const target = await this.assertInWorkspace(workspaceId, id);
    // PO-EXP-2 (live route DELETE /users/:id): the users row is shared by
    // every workspace this person belongs to. Hard deletion nulls audit user
    // references and cascades notifications and saved views. The exclusivity
    // rule in the controller already refuses this from a non-operator
    // workspace; the operator path only asserts membership, so the guard
    // lives here, next to the delete: any non-REVOKED membership in another
    // workspace (ACTIVE or SUSPENDED; a REVOKED tombstone is no membership)
    // answers 409 and nothing is written.
    const others = await this.otherWorkspacesOf(target, workspaceId);
    if (others.length > 0) {
      this.logger.warn(
        `Blocked user delete with outside memberships: user=${id} workspace=${workspaceId} ` +
          `otherWorkspaces=${others.length}`,
      );
      throw new ConflictException(
        'This user also belongs to another workspace; remove them there before deleting the account.',
      );
    }
    const userKey = MembershipService.membershipKey(target);
    const email = target.email?.trim().toLowerCase();
    // Last-owner check and the two writes in ONE transaction, behind the
    // owner-row lock, so two owners cannot delete each other at once.
    const user = await guardLastOwner(this.prisma, workspaceId, userKey, 'delete', async (tx) => {
      let deleted: User;
      try {
        deleted = await tx.user.delete({ where: { id } });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new NotFoundException(`User with ID ${id} not found`);
        }
        throw error;
      }
      // POREM-R3-1: the tombstone stamps `revokedAt` with the DATABASE clock in
      // the same statement, so nothing issued before this moment (an old
      // invitation, a replayed provisioning command) can bring the row back.
      // POREM-R4-1/R4-2: the fence moves FORWARD on every removal (no
      // `status <> 'REVOKED'` filter; GREATEST ignores a NULL stamp), and the
      // zone-less column is stamped with the UTC clock.
      // POREM-N1: lock the row in its own statement first, so the stamp is
      // read AFTER any lock wait (an UPDATE that waits on a holder that only
      // locked the row keeps the clock value it read BEFORE the wait; see
      // endWorkspaceMembership). Same order as accept: membership row, then
      // the invitation rows.
      await tx.$queryRaw`SELECT "userKey" FROM memberships
        WHERE "userKey" = ${userKey} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
      await tx.$executeRaw`UPDATE memberships
        SET status = 'REVOKED', "isDefault" = false,
            "revokedAt" = GREATEST("revokedAt", (clock_timestamp() AT TIME ZONE 'UTC'))
        WHERE "userKey" = ${userKey} AND "workspaceId" = ${workspaceId}`;
      if (email) {
        await tx.workspaceInvitation.updateMany({
          where: { workspaceId, email, status: 'pending' },
          data: { status: 'revoked' },
        });
      }
      return deleted;
    });
    this.logger.log(`Deleted user ${user.email}; membership tombstone in workspace ${workspaceId}`);
    return user;
  }

  /**
   * Deactivate a user from a workspace (the caller has already proved the
   * user is exclusive to it). Never the workspace's last usable OWNER: the
   * check and the write share one transaction behind the owner-row lock, so
   * two owners deactivating each other in turn leave one of them refused.
   */
  async deactivateInWorkspace(workspaceId: string, target: User): Promise<User> {
    assertWebAppChange();
    const user = await guardLastOwner(
      this.prisma,
      workspaceId,
      MembershipService.membershipKey(target),
      'deactivate',
      (tx) => tx.user.update({ where: { id: target.id }, data: { isActive: false } }),
    );
    this.logger.log(`User deactivated: ${user.email} (workspace ${workspaceId})`);
    return user;
  }

  async updateLastLogin(id: string): Promise<void> {
    await this.prisma.user.update({
      where: { id },
      data: { lastLoginAt: new Date() },
    });
  }

  async deactivate(id: string): Promise<User> {
    assertWebAppChange();
    return this.update(id, { isActive: false });
  }

  async activate(id: string): Promise<User> {
    assertWebAppChange();
    return this.update(id, { isActive: true });
  }
}
