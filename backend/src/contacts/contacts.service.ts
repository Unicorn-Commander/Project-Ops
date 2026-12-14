import { assertWebAppChange } from '../auth/web-app-session';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { User, WorkspaceRole, MembershipStatus } from '@prisma/client';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { WorkspaceContextService } from '../common/workspace/workspace-context.service';
import { EmailService } from '../email/email.service';
import { AuditService } from '../audit/audit.service';
import { CreateContactDto } from './dto/create-contact.dto';
import { UpdateContactDto } from './dto/update-contact.dto';
import { buildClientInviteUrl, sha256Hex } from './client-invite';
import { CONTACT_READ_SCALAR_SELECT } from '../common/contacts/contact-read-select';
import { Decimal } from '@prisma/client/runtime/library';

/**
 * SUITE TENANCY (Phase 2, B6): every Contact (and Contact→Project) read/write
 * runs inside `WorkspaceContextService.runForUser(user, tx => ..., workspaceId)`
 * so the DB RLS GUC scopes it to the acting user's active workspace. All
 * contacts-owned DB access goes through the passed `tx`, never `this.prisma`.
 *
 * The email-uniqueness pre-flight checks (create + update) run INSIDE the
 * workspace tx, so they are scoped to the active workspace — matching the
 * schema's `@@unique([workspaceId, email])`. Two workspaces may each have a
 * contact with the same email; only a collision WITHIN a workspace is rejected.
 *
 * `findContactProjects` / `getContactStats` run the Contact existence check and
 * the Project rollups in the SAME runForUser callback so both halves observe
 * one consistent workspace scope (and one membership authorization).
 *
 * Additive + inert while PROJECT_OPS_TENANCY_ENABLED is off (membership
 * resolution is a no-op and withWorkspace runs under the BYPASSRLS owner
 * connection, preserving today's behavior).
 *
 * PO-INVTOK-1/2: every Contact read spreads the shared
 * `CONTACT_READ_SCALAR_SELECT` (backend/src/common/contacts/contact-read-select.ts)
 * so the live `invitationToken` never leaves the database; inviteToPortal
 * hands back `{ invitationUrl }` only (no raw token).
 */
@Injectable()
export class ContactsService {
  private readonly logger = new Logger(ContactsService.name);

  constructor(
    private prisma: PrismaService,
    private readonly workspaceContext: WorkspaceContextService,
    private emailService: EmailService,
    private auditService: AuditService,
  ) {}

  /** Hide a foreign organization scalar when the fenced to-one relation is null. */
  private nullForeignOrganizationId<
    T extends {
      organizationId: string | null;
      organization?: unknown;
    },
  >(contact: T): T {
    return contact.organization === null && contact.organizationId !== null
      ? { ...contact, organizationId: null }
      : contact;
  }

  /**
   * PO-MASS-2: a body organizationId must name an organization of THIS
   * workspace. Missing is allowed (contact with no parent org); a foreign id
   * 404s (matching the assertContactInWorkspace pattern in projects.service.ts)
   * so a caller cannot point a contact at another tenant's org.
   */
  private async assertOrganizationInWorkspace(
    tx: WorkspaceTxClient,
    workspaceId: string,
    organizationId: string | null | undefined,
  ): Promise<void> {
    if (organizationId === undefined || organizationId === null) return;
    const target = await tx.organization.findFirst({
      where: { id: organizationId, workspaceId },
      select: { id: true },
    });
    if (!target) {
      throw new NotFoundException(`Organization with ID ${organizationId} not found`);
    }
  }

  /**
   * Load a contact (with relations) inside an existing workspace tx, throwing
   * NotFound if absent. Used by methods that already run within a runForUser
   * callback so they don't open (and re-authorize) a second workspace tx.
   *
   * PO-SCOPE-3: workspaceId is pinned in the where clause (extendedWhereUnique)
   * so a foreign id 404s even if the RLS GUC is missing or misconfigured.
   */
  private async findOneInTx(tx: WorkspaceTxClient, id: string, workspaceId: string) {
    const contact = await tx.contact.findUnique({
      where: { id, workspaceId },
      // PO-INVTOK-1: whitelist scalar select excludes invitationToken.
      select: {
        ...CONTACT_READ_SCALAR_SELECT,
        organization: { where: { workspaceId } },
        createdBy: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
          },
        },
        _count: {
          select: {
            projects: { where: { workspaceId } } as any,
          },
        },
      },
    });

    if (!contact) {
      throw new NotFoundException(`Contact with ID ${id} not found`);
    }

    return this.nullForeignOrganizationId(contact);
  }

  async create(workspaceId: string, user: User, createContactDto: CreateContactDto) {
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // PO-MASS-2: a body organizationId must name an org of THIS workspace.
        await this.assertOrganizationInWorkspace(tx, workspaceId, createContactDto.organizationId);

        // Email-uniqueness pre-flight. Runs INSIDE the workspace tx, so it is
        // scoped to the active workspace (matches @@unique([workspaceId, email]));
        // a contact with the same email in another workspace is not a conflict.
        const existingContact = await tx.contact.findFirst({
          where: { email: createContactDto.email, workspaceId },
        });

        if (existingContact) {
          throw new ConflictException('Contact with this email already exists');
        }

        const contact = await tx.contact.create({
          data: {
            ...createContactDto,
            workspaceId,
            createdById: user.id,
          },
          // PO-INVTOK-2: the read-back uses a scalar select (no
          // invitationToken) so the live token column stays out of the API
          // response, matching the update() / remove() read-backs.
          select: {
            ...CONTACT_READ_SCALAR_SELECT,
            organization: {
              select: {
                id: true,
                name: true,
                type: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
          },
        });

        // Audit logging (workspace-scoped per Phase 2 A1).
        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            action: 'CREATE',
            resource: 'Contact',
            resourceId: contact.id,
            details: {
              contactName: `${contact.firstName} ${contact.lastName}`,
              email: contact.email,
            },
          },
          tx,
        );

        this.logger.log(
          `Contact created: ${contact.firstName} ${contact.lastName} (${contact.email}) by user ${user.id} ws=${workspaceId}`,
        );

        return contact;
      },
      workspaceId,
    );
  }

  async findAll(
    workspaceId: string,
    user: User,
    params?: {
      skip?: number;
      take?: number;
      search?: string;
      isActive?: boolean;
    },
  ) {
    const { skip = 0, take = 50, search, isActive } = params || {};

    // PO-B93-3: pin workspaceId in the where clause. The RLS GUC already
    // fences the query to this workspace, but an explicit filter keeps the
    // intent obvious and protects against RLS misconfiguration.
    const where: any = { workspaceId };

    if (isActive !== undefined) {
      where.isActive = isActive;
    }

    if (search) {
      where.OR = [
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { company: { contains: search, mode: 'insensitive' } },
      ];
    }

    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const [contacts, total] = await Promise.all([
          tx.contact.findMany({
            where,
            skip,
            take,
            // PO-INVTOK-1: whitelist scalar select excludes invitationToken.
            select: {
              ...CONTACT_READ_SCALAR_SELECT,
              organization: {
                where: { workspaceId },
                select: {
                  id: true,
                  name: true,
                  type: true,
                },
              },
              createdBy: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
              _count: {
                select: {
                  projects: { where: { workspaceId } } as any,
                },
              },
            },
            orderBy: {
              createdAt: 'desc',
            },
          }),
          tx.contact.count({ where }),
        ]);

        return {
          data: contacts.map((contact) => this.nullForeignOrganizationId(contact)),
          total,
          skip,
          take,
        };
      },
      workspaceId,
    );
  }

  async findOne(workspaceId: string, user: User, id: string) {
    return this.workspaceContext.runForUser(
      user,
      (tx) => this.findOneInTx(tx, id, workspaceId),
      workspaceId,
    );
  }

  async update(workspaceId: string, user: User, id: string, updateContactDto: UpdateContactDto) {
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // Check if contact exists (workspace-scoped via tx + PO-SCOPE-3 pin).
        await this.findOneInTx(tx, id, workspaceId);

        // PO-MASS-2: a body organizationId must name an org of THIS workspace.
        await this.assertOrganizationInWorkspace(tx, workspaceId, updateContactDto.organizationId);

        // If email is being updated, check for conflicts. Runs INSIDE the
        // workspace tx, so it is scoped to the active workspace (matches
        // @@unique([workspaceId, email])).
        if (updateContactDto.email) {
          const existingContact = await tx.contact.findFirst({
            where: { email: updateContactDto.email, workspaceId },
          });

          if (existingContact && existingContact.id !== id) {
            throw new ConflictException('Contact with this email already exists');
          }
        }

        const contact = await tx.contact.update({
          where: { id, workspaceId },
          data: updateContactDto,
          // PO153-R2-1: the read-back is a read for the caller (PATCH
          // /contacts/:id): whitelist scalar select excludes invitationToken.
          select: {
            ...CONTACT_READ_SCALAR_SELECT,
            organization: {
              select: {
                id: true,
                name: true,
                type: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
              },
            },
          },
        });

        // Audit logging (workspace-scoped per Phase 2 A1).
        // PO-KEY-1: never write the invitation token (raw or hashed) into an
        // audit row. The audited DTO is scrubbed of the credential field so a
        // pasted/misformed payload cannot carry it into the audit log.
        const auditDetails: Record<string, unknown> = { ...updateContactDto };
        delete auditDetails.invitationToken;
        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            action: 'UPDATE',
            resource: 'Contact',
            resourceId: id,
            details: auditDetails,
          },
          tx,
        );

        this.logger.log(
          `Contact updated: ${contact.firstName} ${contact.lastName} (${contact.id}) by user ${user.id} ws=${workspaceId}`,
        );

        return contact;
      },
      workspaceId,
    );
  }

  async remove(workspaceId: string, user: User, id: string) {
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // Check if contact exists (workspace-scoped via tx + PO-SCOPE-3 pin).
        const contact = await this.findOneInTx(tx, id, workspaceId);

        // Soft delete - just set isActive to false. PO153-R2-2: the read-back
        // is a read for the caller (DELETE /contacts/:id): whitelist scalar
        // select excludes invitationToken.
        const deletedContact = await tx.contact.update({
          where: { id, workspaceId },
          data: { isActive: false },
          select: { ...CONTACT_READ_SCALAR_SELECT },
        });

        // Audit logging (workspace-scoped per Phase 2 A1).
        await this.auditService.log(
          {
            workspaceId,
            userId: user.id,
            action: 'DELETE',
            resource: 'Contact',
            resourceId: id,
            details: {
              contactName: `${contact.firstName} ${contact.lastName}`,
              email: contact.email,
            },
          },
          tx,
        );

        this.logger.log(
          `Contact deleted (soft): ${contact.firstName} ${contact.lastName} (${id}) by user ${user.id} ws=${workspaceId}`,
        );

        return deletedContact;
      },
      workspaceId,
    );
  }

  async findContactProjects(
    workspaceId: string,
    user: User,
    id: string,
    params?: { skip?: number; take?: number },
  ) {
    const { skip = 0, take = 50 } = params || {};

    // Contact existence check AND the project rollup run in the SAME workspace
    // tx so both observe one consistent scope (and one membership auth).
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.findOneInTx(tx, id, workspaceId);

        const [projects, total] = await Promise.all([
          tx.project.findMany({
            where: { AND: [{ contactId: id }, { workspaceId }] },
            skip,
            take,
            include: {
              assignedTo: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
              createdBy: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  role: true,
                },
              },
              _count: {
                select: {
                  documents: { where: { workspaceId } } as any,
                  comments: { where: { workspaceId } } as any,
                },
              },
            },
            orderBy: {
              createdAt: 'desc',
            },
          }),
          tx.project.count({ where: { AND: [{ contactId: id }, { workspaceId }] } }),
        ]);

        return {
          data: projects,
          total,
          skip,
          take,
        };
      },
      workspaceId,
    );
  }

  async getContactBillingSummary(workspaceId: string, user: User, id: string) {
    // Contact existence check AND the project billing rollup run in the SAME
    // workspace tx so both observe one consistent scope.
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        await this.findOneInTx(tx, id, workspaceId);

        const projects = await tx.project.findMany({
          where: { AND: [{ contactId: id }, { workspaceId }] },
          select: {
            id: true,
            projectNumber: true,
            title: true,
            billingAmount: true,
            amountPaid: true,
            paymentStatus: true,
            billingDate: true,
            paymentDueDate: true,
            paymentReceivedDate: true,
          },
        });

        // Calculate totals
        let totalBilled = new Decimal(0);
        let totalPaid = new Decimal(0);

        projects.forEach((project) => {
          if (project.billingAmount) {
            totalBilled = totalBilled.add(new Decimal(project.billingAmount.toString()));
          }
          if (project.amountPaid) {
            totalPaid = totalPaid.add(new Decimal(project.amountPaid.toString()));
          }
        });

        const outstanding = totalBilled.minus(totalPaid);

        return {
          totalBilled: totalBilled.toNumber(),
          totalPaid: totalPaid.toNumber(),
          outstanding: outstanding.toNumber(),
          projectsCount: projects.length,
          projects: projects.map((project) => ({
            ...project,
            billingAmount: project.billingAmount
              ? parseFloat(project.billingAmount.toString())
              : null,
            amountPaid: project.amountPaid ? parseFloat(project.amountPaid.toString()) : null,
          })),
        };
      },
      workspaceId,
    );
  }

  async getContactStats(workspaceId: string, user: User) {
    // Contact + their Project rollups run in ONE workspace tx (R0/R4): both the
    // contact set and the per-contact projects must be the active workspace's.
    return this.workspaceContext.runForUser(
      user,
      async (tx) => {
        // Get top 5 contacts by total billing amount. PO-B93-3: pin
        // workspaceId in the where clause (RLS fences the query, but the
        // explicit filter keeps the intent obvious).
        const allContacts = await tx.contact.findMany({
          where: { workspaceId, isActive: true },
          // PO-INVTOK-1: whitelist scalar select excludes invitationToken.
          select: {
            ...CONTACT_READ_SCALAR_SELECT,
            projects: {
              where: { workspaceId },
              select: {
                billingAmount: true,
                amountPaid: true,
              },
            },
          },
        });

        const contactsWithStats = allContacts.map((contact) => {
          let totalBilled = new Decimal(0);
          let totalPaid = new Decimal(0);
          const projectsCount = contact.projects.length;

          contact.projects.forEach((project) => {
            if (project.billingAmount) {
              totalBilled = totalBilled.add(new Decimal(project.billingAmount.toString()));
            }
            if (project.amountPaid) {
              totalPaid = totalPaid.add(new Decimal(project.amountPaid.toString()));
            }
          });

          const outstanding = totalBilled.minus(totalPaid);

          return {
            id: contact.id,
            firstName: contact.firstName,
            lastName: contact.lastName,
            email: contact.email,
            company: contact.company,
            projectsCount,
            totalBilled: totalBilled.toNumber(),
            totalPaid: totalPaid.toNumber(),
            outstanding: outstanding.toNumber(),
          };
        });

        // Sort by total billed (descending) and take top 5
        const topContacts = contactsWithStats
          .sort((a, b) => b.totalBilled - a.totalBilled)
          .slice(0, 5);

        return {
          topContacts,
          totalContacts: allContacts.length,
        };
      },
      workspaceId,
    );
  }

  async inviteToPortal(
    workspaceId: string,
    user: User,
    contactId: string,
  ): Promise<{
    invitationUrl: string;
    emailSent: boolean;
    emailMessage?: string;
  }> {
    assertWebAppChange();
    // Resolve the contact + write the invitation fields inside the workspace tx.
    // Email send (external I/O) happens AFTER the tx, on the returned values.
    const { contact, invitationToken } = await this.workspaceContext.runForUser(
      user,
      async (tx) => {
        const found = await tx.contact.findUnique({
          where: { id: contactId, workspaceId },
        });

        if (!found) {
          throw new NotFoundException(`Contact with ID ${contactId} not found`);
        }

        // Check if contact already has a user account
        if (found.userId) {
          throw new BadRequestException('Contact already has portal access');
        }

        // Generate random 32-character token.
        const token = randomBytes(16).toString('hex');
        const previousToken = found.invitationToken;

        // Update contact with invitation details. invitationSentAt is the
        // issue time the lifetime is derived from, so a re-invite starts a
        // fresh clock along with the fresh token.
        // PO-KEY-1: the column stores sha256(token), never the raw token
        // (same scheme as workspace invitations). The raw token still rides in
        // the emailed link.
        const tokenHash = sha256Hex(token);
        await tx.contact.update({
          where: { id: contactId, workspaceId },
          data: {
            invitationToken: tokenHash,
            invitationSentAt: new Date(),
            portalAccessEnabled: true,
          },
        });

        // Drop the previous provisional membership. Re-invite replaces the
        // token; the old link must stop resolving. The column holds the
        // sha256 of the previous token (post PO-KEY-1) or the raw previous
        // token during the transition window, and the provisional row was
        // written under exactly that value as its userKey, so delete by the
        // stored value directly. deleteMany matches exactly: a re-invite of a
        // legacy invite only kills invite:<oldRaw>, and a re-invite of a
        // hashed one only kills invite:<oldHash>.
        if (previousToken && previousToken !== token) {
          await tx.membership.deleteMany({
            where: { userKey: `invite:${previousToken}`, workspaceId },
          });
        }

        // Provisional control-plane membership binding token → workspace. The
        // memberships table is RLS-OFF, so clientSignup can read this row with
        // no GUC and learn which workspace the (FORCE-RLS) Contact lives in —
        // resolving the chicken-and-egg. Reconciled to the real user key at
        // signup; consumed there so the token can't be replayed. CLIENT →
        // VIEWER (suite role map).
        // PO-KEY-1: the userKey carries the sha256 of the token, never the
        // raw token: memberships is a control-plane table (RLS-OFF) and a
        // database read must not hand out a live portal sign-in.
        await tx.membership.upsert({
          where: {
            userKey_workspaceId: { userKey: `invite:${tokenHash}`, workspaceId },
          },
          update: {},
          create: {
            userKey: `invite:${tokenHash}`,
            workspaceId,
            role: WorkspaceRole.VIEWER,
            status: MembershipStatus.ACTIVE,
            isDefault: true,
          },
        });

        return { contact: found, invitationToken: token };
      },
      workspaceId,
    );

    // Generate invitation URL. The page is /auth/client-signup; the old
    // /auth/contact-signup path only redirects, for mail already sent.
    const frontendUrl = process.env.FRONTEND_URL || 'https://projectops.unicorncommander.ai';
    const invitationUrl = buildClientInviteUrl(frontendUrl, invitationToken);

    // Try to send invitation email (external I/O, outside the workspace tx)
    let emailSent = false;
    let emailMessage: string | undefined;

    try {
      const isConfigured = await this.emailService.isConfigured();

      if (isConfigured) {
        const contactName = `${contact.firstName} ${contact.lastName}`;
        const emailResult = await this.emailService.sendInvitationEmail(
          contact.email,
          contactName,
          invitationUrl,
        );

        emailSent = emailResult.success;
        emailMessage = emailResult.message;

        if (emailSent) {
          this.logger.log(`Invitation email sent to ${contact.email}`);
        } else {
          this.logger.warn(`Failed to send invitation email to ${contact.email}: ${emailMessage}`);
        }
      } else {
        this.logger.warn('Email service not configured. Invitation created but email not sent.');
        emailMessage = 'Email service not configured';
      }
    } catch (error) {
      this.logger.error(`Error sending invitation email to ${contact.email}`, error);
      emailMessage = 'Failed to send email';
    }

    // PO-INVTOK-1: the raw token never crosses the API boundary. The copy-link
    // UI needs the URL only, and the URL already embeds the token server-side
    // (the mail flow sends the same URL to the client).
    return {
      invitationUrl,
      emailSent,
      emailMessage,
    };
  }
}
