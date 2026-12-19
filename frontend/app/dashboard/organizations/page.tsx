'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import {
  getOrganizations,
  getOrganizationStats,
  deleteOrganization,
  type Organization,
  type OrganizationFilters,
  type OrganizationStats,
  getOrganizationTypeBadgeColor,
  getOrganizationTypeLabel,
} from '@/lib/organizations-api';
import { Building2, Users, Briefcase, User, Plus, MoreVertical, Edit, Trash2, Network, Star as StarIcon, CheckSquare as CheckSquareIcon, ToggleLeft, ToggleRight } from 'lucide-react';
import { useStarred } from '@/lib/starred';
import { CreateOrganizationModal } from '@/components/modals/create-organization-modal';
import { EditOrganizationModal } from '@/components/modals/edit-organization-modal';
import { activeBadgeClass, iconWellClass } from '@/lib/badge-styles';
import { projectColorClasses } from '@/lib/project-colors';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { ListToolbar, FilterOption } from '@/components/ui/list-toolbar';
import { compareValues } from '@/lib/list-controls';
import { ExportCsvButton } from '@/components/ui/export-csv-button';
import { BulkActionBar, BulkActionButton, useBulkRunner } from '@/components/ui/bulk-action-bar';
import api from '@/lib/api';
import { logSafeError } from '@/lib/log-safe-error';
import { useEffectiveRole } from '@/hooks/use-effective-role';
import { isManagerOrAdmin } from '@/lib/effective-role';
import {
  actionErrorCopy,
  FORBIDDEN_ADMIN_ONLY_MESSAGE,
} from '@/lib/role-refusal';

const TYPE_OPTIONS: FilterOption[] = [
  { value: 'ALL', label: 'All types' },
  { value: 'AGENCY', label: 'Agencies', dot: 'bg-violet-500' },
  { value: 'BUSINESS', label: 'Businesses', dot: 'bg-emerald-500' },
  { value: 'INDIVIDUAL', label: 'Individuals', dot: 'bg-amber-500' },
];

const ACTIVE_OPTIONS: FilterOption[] = [
  { value: 'ALL', label: 'Active + inactive' },
  { value: 'ACTIVE', label: 'Active only', dot: 'bg-emerald-500' },
  { value: 'INACTIVE', label: 'Inactive only', dot: 'bg-rose-500' },
];

const SORT_OPTIONS = [
  { value: 'name-asc', label: 'Name A–Z' },
  { value: 'name-desc', label: 'Name Z–A' },
  { value: 'createdAt-desc', label: 'Newest first' },
  { value: 'createdAt-asc', label: 'Oldest first' },
  { value: 'updatedAt-desc', label: 'Recently updated' },
];

export default function OrganizationsPage() {
  const router = useRouter();
  // PO-ROLE-UI-1 R2: GET /organizations/stats is ADMIN/MANAGER only
  // (organizations.controller.ts), while GET /organizations also allows
  // STAFF. Gate on the EFFECTIVE role (useEffectiveRole, same rule as the
  // backend RolesGuard): STAFF never requests stats, and a refused stats
  // call can no longer blank the list.
  const role = useEffectiveRole();
  const canSeeStats = isManagerOrAdmin(role);
  // PO-ROLE-UI-1 R3: POST /organizations is ADMIN/MANAGER only
  // (organizations.controller.ts:42-43), so New Organization is hidden for
  // effective roles below MANAGER instead of offering a guaranteed 403.
  const canManage = isManagerOrAdmin(role);
  // PO-ROLE-UI-1 R4: PATCH /organizations/:id is ADMIN/MANAGER, DELETE is
  // ADMIN only (organizations.controller.ts:178-179, :207-208). Row Edit /
  // Delete and the bulk Activate / Deactivate / Delete actions are hidden
  // when the EFFECTIVE role cannot perform them; the backend stays the
  // authority and a late 403 still reads as a sentence (lib/role-refusal).
  const canDeleteAdmin = role === 'ADMIN';
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [stats, setStats] = useState<OrganizationStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState<OrganizationFilters>({
    search: '',
    type: undefined,
    isActive: true,
  });
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingOrg, setEditingOrg] = useState<Organization | null>(null);
  const [selectedOrg, setSelectedOrg] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState('name-asc');
  const { starred, toggle: toggleStar } = useStarred('organizations');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const bulkActivate = useBulkRunner({
    op: (id: string) => api.patch(`/organizations/${id}`, { isActive: true }),
    label: 'Activated',
    successMessage: (ok, total) => `Activated ${ok} of ${total} organizations`,
    onAfter: async () => {
      setSelectedIds(new Set());
      await loadData();
    },
  });
  const bulkDeactivate = useBulkRunner({
    op: (id: string) => api.patch(`/organizations/${id}`, { isActive: false }),
    label: 'Deactivated',
    successMessage: (ok, total) => `Deactivated ${ok} of ${total} organizations`,
    onAfter: async () => {
      setSelectedIds(new Set());
      await loadData();
    },
  });
  const bulkDelete = useBulkRunner({
    op: (id: string) => api.delete(`/organizations/${id}`),
    label: 'Deleted',
    successMessage: (ok, total) => `Deleted ${ok} of ${total} organizations`,
    onAfter: async () => {
      setSelectedIds(new Set());
      await loadData();
    },
  });

  useEffect(() => {
    // PO-ROLE-UI-1 P1-b (send-back): on a hard load the FIRST render has no
    // user yet (role undefined, canSeeStats false), and with deps [filters]
    // the load ran once with that stale answer (or never ran the stats for
    // a caller whose role resolves after mount). Depend on the role and skip
    // until it is known - the same shape profitability-section.tsx uses - so
    // the stats request is decided by the RESOLVED role. `loading` stays
    // true meanwhile, so the skeleton holds instead of an empty table.
    if (role === undefined) return;
    loadData();
  }, [filters, role, canSeeStats]);

  async function loadData() {
    setLoading(true);
    try {
      const [orgsData, statsData] = await Promise.all([
        getOrganizations(filters),
        // A 403 (or any stats failure) yields null so the list still
        // renders; only a failing list load blanks the page.
        canSeeStats
          ? getOrganizationStats().catch(() => null)
          : Promise.resolve(null),
      ]);
      setOrganizations(orgsData);
      setStats(statsData);
    } catch (error) {
      console.error('Failed to load organizations:', logSafeError(error));
    } finally {
      setLoading(false);
    }
  }

  function handleSearch(e: React.ChangeEvent<HTMLInputElement>) {
    setFilters({ ...filters, search: e.target.value });
  }

  function handleTypeFilter(type: 'AGENCY' | 'BUSINESS' | 'INDIVIDUAL' | undefined) {
    setFilters({ ...filters, type });
  }

  function handleActiveFilter(isActive: boolean | undefined) {
    setFilters({ ...filters, isActive });
  }

  function handleRowClick(org: Organization) {
    router.push(`/dashboard/organizations/${org.id}`);
  }

  function handleEdit(org: Organization, e: React.MouseEvent) {
    e.stopPropagation();
    setEditingOrg(org);
  }

  async function handleDelete(org: Organization, e: React.MouseEvent) {
    e.stopPropagation();
    if (!confirm(`Delete ${org.name}? This will deactivate the organization (soft delete).`)) {
      return;
    }
    try {
      await deleteOrganization(org.id);
      await loadData();
    } catch (err) {
      console.error('Failed to delete organization:', logSafeError(err));
      // PO-ROLE-UI-1 R4: a 403 is a role refusal, not a hiccup - say so,
      // with no "Please try again" prompt a retry cannot fix.
      // P2 (send-back): DELETE /organizations/:id is ADMIN only, so the
      // refusal names admins, not "managers and admins".
      alert(
        actionErrorCopy(
          err,
          'Failed to delete organization. Please try again.',
          FORBIDDEN_ADMIN_ONLY_MESSAGE,
        ),
      );
    }
  }

  function handleViewHierarchy(org: Organization, e: React.MouseEvent) {
    e.stopPropagation();
    router.push(`/dashboard/organizations/${org.id}?tab=hierarchy`);
  }

  // True when any filter is narrowing the list — drives the empty-state
  // copy + CTA. The default state filter is ACTIVE (not ALL), so an
  // all-inactive book reads as filtered and Clear reveals inactive rows.
  const isFiltered =
    (filters.search ?? '').trim() !== '' ||
    filters.type !== undefined ||
    filters.isActive !== undefined;

  function clearFilters() {
    setFilters({ search: '', type: undefined, isActive: undefined });
  }

  return (
    <div className="p-6 space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold text-foreground">Organizations</h1>
          <p className="text-muted-foreground mt-1">Manage CPA firms, businesses, and individual clients</p>
        </div>
        <div className="flex items-center gap-2">
          <ExportCsvButton
            data={organizations}
            filenameStem="organizations"
            dateField={{ label: 'Created', get: (o) => (o as any).createdAt ?? null }}
            statusField={{
              label: 'Type',
              options: TYPE_OPTIONS.filter((t) => t.value !== 'ALL').map((t) => ({
                value: t.value,
                label: t.label,
              })),
              get: (o) => o.type ?? null,
            }}
            buildHeader={() => ['Name', 'Type', 'Industry', 'Tax ID', 'Active', 'Created']}
            buildRow={(o) => [
              o.name ?? '',
              o.type ?? '',
              (o as any).industry ?? '',
              (o as any).taxId ?? '',
              o.isActive ? 'Yes' : 'No',
              (o as any).createdAt
                ? new Date((o as any).createdAt).toISOString().slice(0, 10)
                : '',
            ]}
          />
          {canManage && (
            <button
              onClick={() => setShowCreateModal(true)}
              className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition-colors"
            >
              <Plus className="h-5 w-5" />
              New Organization
            </button>
          )}
        </div>
      </div>

      {/* Statistics Cards */}
      {stats && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
          <div className="bg-card p-6 rounded-lg border border-border shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-muted-foreground">Total Organizations</p>
                <p className="text-3xl font-bold text-foreground mt-1">{stats.total}</p>
              </div>
              <div className={`p-3 rounded-lg ${iconWellClass("primary")}`}>
                <Building2 className="h-6 w-6" />
              </div>
            </div>
          </div>

          <div className="bg-card p-6 rounded-lg border border-border shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-muted-foreground">Active</p>
                <p className="text-3xl font-bold text-foreground mt-1">{stats.active}</p>
              </div>
              <div className={`p-3 rounded-lg ${iconWellClass("emerald")}`}>
                <Building2 className="h-6 w-6" />
              </div>
            </div>
          </div>

          <div className="bg-card p-6 rounded-lg border border-border shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-muted-foreground">Agencies</p>
                <p className="text-3xl font-bold text-foreground mt-1">{stats.byType.agency}</p>
              </div>
              <div className={`p-3 rounded-lg ${iconWellClass("primary")}`}>
                <Briefcase className="h-6 w-6" />
              </div>
            </div>
          </div>

          <div className="bg-card p-6 rounded-lg border border-border shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-muted-foreground">Businesses</p>
                <p className="text-3xl font-bold text-foreground mt-1">{stats.byType.business}</p>
              </div>
              <div className={`p-3 rounded-lg ${iconWellClass("emerald")}`}>
                <Building2 className="h-6 w-6" />
              </div>
            </div>
          </div>

          <div className="bg-card p-6 rounded-lg border border-border shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-muted-foreground">Individuals</p>
                <p className="text-3xl font-bold text-foreground mt-1">{stats.byType.individual}</p>
              </div>
              <div className={`p-3 rounded-lg ${iconWellClass("violet")}`}>
                <User className="h-6 w-6" />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Toolbar — type / state filters + sort (v1.6.33). */}
      <ListToolbar
        search={{
          value: filters.search ?? '',
          onChange: (v) => setFilters({ ...filters, search: v }),
          placeholder: 'Search by name, tax ID, or industry…',
        }}
        filters={[
          {
            key: 'type',
            label: 'Type',
            value: filters.type ?? 'ALL',
            onChange: (v) => handleTypeFilter(v === 'ALL' ? undefined : (v as 'AGENCY' | 'BUSINESS' | 'INDIVIDUAL')),
            options: TYPE_OPTIONS,
          },
          {
            key: 'active',
            label: 'State',
            value: filters.isActive === undefined ? 'ALL' : filters.isActive ? 'ACTIVE' : 'INACTIVE',
            onChange: (v) => handleActiveFilter(v === 'ALL' ? undefined : v === 'ACTIVE'),
            options: ACTIVE_OPTIONS,
          },
        ]}
        sort={{
          value: sortBy,
          onChange: setSortBy,
          options: SORT_OPTIONS,
        }}
        views={{
          scope: "organizations",
          current: {
            type: filters.type ?? "ALL",
            active:
              filters.isActive === undefined ? "ALL" : filters.isActive ? "ACTIVE" : "INACTIVE",
            sortBy,
          },
          onApply: (state) => {
            if (state.type !== undefined) {
              handleTypeFilter(state.type === "ALL" ? undefined : (state.type as 'AGENCY' | 'BUSINESS' | 'INDIVIDUAL'));
            }
            if (state.active !== undefined) {
              handleActiveFilter(state.active === "ALL" ? undefined : state.active === "ACTIVE");
            }
            if (state.sortBy !== undefined) setSortBy(state.sortBy);
          },
        }}
      />

      <p className="text-xs text-muted-foreground -mt-3">
        {organizations.length} organisation{organizations.length === 1 ? '' : 's'}
      </p>

      {/* Organizations Table */}
      <div className="bg-card rounded-lg border border-border shadow-sm overflow-hidden">
        <table className="w-full">
          <thead className="bg-muted/50 border-b border-border">
            <tr>
              {/* PO-ROLE-UI-1 P3-a (send-back): effective STAFF has no bulk
                  action at all (Activate/Deactivate need MANAGER, Delete
                  needs ADMIN), so the selection column and the bulk bar are
                  hidden instead of offering checkboxes that do nothing. */}
              {canManage && (
              <th className="pl-4 pr-2 py-3 w-10">
                <button
                  type="button"
                  onClick={() => {
                    const allSelected =
                      organizations.length > 0 &&
                      organizations.every((o) => selectedIds.has(o.id));
                    setSelectedIds((prev) => {
                      if (allSelected) return new Set();
                      const next = new Set(prev);
                      organizations.forEach((o) => next.add(o.id));
                      return next;
                    });
                  }}
                  className="h-5 w-5 rounded border border-border hover:border-primary inline-flex items-center justify-center transition-colors"
                  aria-label="Select all visible"
                >
                  {organizations.length > 0 &&
                    organizations.every((o) => selectedIds.has(o.id)) && (
                      <CheckSquareIcon className="h-4 w-4 text-primary" strokeWidth={2.5} />
                    )}
                </button>
              </th>
              )}
              <th className="px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Organization
              </th>
              <th className="px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Type
              </th>
              <th className="hidden md:table-cell px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Industry
              </th>
              <th className="hidden lg:table-cell px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Contacts
              </th>
              <th className="hidden lg:table-cell px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Projects
              </th>
              <th className="px-6 py-3 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Status
              </th>
              <th className="px-6 py-3 text-right text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {loading ? (
              Array.from({ length: 6 }).map((_, i) => (
                <tr key={i}>
                  {canManage && (
                  <td className="pl-4 pr-2 py-4 w-10">
                    <Skeleton className="h-5 w-5 rounded" />
                  </td>
                  )}
                  <td className="px-6 py-4">
                    <div className="flex items-center gap-3">
                      <Skeleton className="h-9 w-9 rounded-lg shrink-0" />
                      <Skeleton className="h-4 w-40" />
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <Skeleton className="h-6 w-20 rounded-full" />
                  </td>
                  <td className="hidden md:table-cell px-6 py-4">
                    <Skeleton className="h-4 w-24" />
                  </td>
                  <td className="hidden lg:table-cell px-6 py-4">
                    <Skeleton className="h-4 w-10" />
                  </td>
                  <td className="hidden lg:table-cell px-6 py-4">
                    <Skeleton className="h-4 w-10" />
                  </td>
                  <td className="px-6 py-4">
                    <Skeleton className="h-6 w-16 rounded-full" />
                  </td>
                  <td className="px-6 py-4">
                    <div className="flex justify-end">
                      <Skeleton className="h-8 w-24" />
                    </div>
                  </td>
                </tr>
              ))
            ) : organizations.length === 0 ? (
              <tr>
                <td colSpan={canManage ? 8 : 7} className="p-0">
                  <EmptyState
                    icon={Building2}
                    iconTone="emerald"
                    title={isFiltered ? 'No organizations match' : 'No organizations yet'}
                    body={
                      isFiltered
                        ? 'Try a different search term, or clear the filters.'
                        : 'Add your first client organization to start tracking projects, contacts, and billing against it.'
                    }
                    action={
                      isFiltered ? (
                        <Button variant="outline" onClick={clearFilters}>
                          Clear filters
                        </Button>
                      ) : canManage ? (
                        <Button onClick={() => setShowCreateModal(true)}>
                          <Plus className="mr-2 h-4 w-4" />
                          New organization
                        </Button>
                      ) : undefined
                    }
                    className="m-4 border-0"
                  />
                </td>
              </tr>
            ) : (
              [...organizations]
                .sort((a, b) => {
                  const [field, dir] = sortBy.split('-') as [string, 'asc' | 'desc'];
                  return compareValues((a as any)[field], (b as any)[field], dir);
                })
                .map((org) => {
                const oc = projectColorClasses(org.id);
                const isSelected = selectedIds.has(org.id);
                return (
                <tr
                  key={org.id}
                  onClick={() => handleRowClick(org)}
                  className={`hover:bg-muted/30 cursor-pointer transition-colors ${isSelected ? 'bg-primary/5' : ''}`}
                >
                  {canManage && (
                  <td className="pl-4 pr-2 py-4 w-10">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleSelected(org.id);
                      }}
                      className="h-5 w-5 rounded border border-border hover:border-primary inline-flex items-center justify-center transition-colors"
                      aria-label={isSelected ? 'Deselect organization' : 'Select organization'}
                    >
                      {isSelected && (
                        <CheckSquareIcon className="h-4 w-4 text-primary" strokeWidth={2.5} />
                      )}
                    </button>
                  </td>
                  )}
                  <td className={`px-6 py-4 border-l-4 ${oc.borderLeft} ${oc.cardWash}`}>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleStar(org.id);
                        }}
                        className="shrink-0 inline-flex h-6 w-6 items-center justify-center rounded hover:bg-muted/60 transition-colors"
                        aria-label={starred.has(org.id) ? 'Unstar organization' : 'Star organization'}
                        title={starred.has(org.id) ? 'Unstar' : 'Star'}
                      >
                        <StarIcon
                          className={`h-4 w-4 ${
                            starred.has(org.id)
                              ? 'fill-amber-400 text-amber-500 dark:text-amber-400'
                              : 'text-muted-foreground/50 hover:text-muted-foreground'
                          }`}
                          strokeWidth={1.75}
                        />
                      </button>
                      <div className={`p-2 rounded-lg ${oc.badgeBg} ${oc.badgeText}`}>
                        <Building2 className="h-5 w-5" />
                      </div>
                      <div>
                        <div className="font-medium text-foreground">{org.name}</div>
                        {org.parentOrg && (
                          <div className="text-sm text-muted-foreground">
                            Parent: {org.parentOrg.name}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <span className={`px-3 py-1 rounded-full text-xs font-medium ${getOrganizationTypeBadgeColor(org.type)}`}>
                      {getOrganizationTypeLabel(org.type)}
                    </span>
                  </td>
                  <td className="hidden md:table-cell px-6 py-4 text-sm text-foreground">
                    {org.industry || 'N/A'}
                  </td>
                  <td className="hidden lg:table-cell px-6 py-4">
                    <div className="flex items-center gap-2 text-sm text-foreground">
                      <Users className="h-4 w-4 text-muted-foreground" />
                      {org._count?.contacts || 0}
                    </div>
                  </td>
                  <td className="hidden lg:table-cell px-6 py-4">
                    <div className="flex items-center gap-2 text-sm text-foreground">
                      <Briefcase className="h-4 w-4 text-muted-foreground" />
                      {org._count?.projects || 0}
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <span className={`px-3 py-1 rounded-full text-xs font-medium ${activeBadgeClass(org.isActive)}`}>
                      {org.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="px-6 py-4 text-right">
                    <div className="flex items-center justify-end gap-2">
                      <button
                        onClick={(e) => handleViewHierarchy(org, e)}
                        className="p-2 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                        title="View Hierarchy"
                        aria-label={`View hierarchy for ${org.name}`}
                      >
                        <Network className="h-4 w-4" />
                      </button>
                      {canManage && (
                        <button
                          onClick={(e) => handleEdit(org, e)}
                          className="p-2 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                          title="Edit"
                          aria-label={`Edit ${org.name}`}
                        >
                          <Edit className="h-4 w-4" />
                        </button>
                      )}
                      {canDeleteAdmin && (
                        <button
                          onClick={(e) => handleDelete(org, e)}
                          className="p-2 text-muted-foreground hover:text-rose-600 hover:bg-rose-500/10 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                          title="Delete"
                          aria-label={`Delete ${org.name}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Modals */}
      {showCreateModal && (
        <CreateOrganizationModal
          isOpen={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          onSuccess={() => {
            setShowCreateModal(false);
            loadData();
          }}
        />
      )}

      {editingOrg && (
        <EditOrganizationModal
          isOpen={!!editingOrg}
          organization={editingOrg}
          onClose={() => setEditingOrg(null)}
          onSuccess={() => {
            setEditingOrg(null);
            loadData();
          }}
        />
      )}

      {canManage && (
      <BulkActionBar
        selectedCount={selectedIds.size}
        entityLabel="organization"
        onClear={() => setSelectedIds(new Set())}
      >
        {canManage && (
          <BulkActionButton
            icon={ToggleRight}
            pending={bulkActivate.pending}
            onClick={() => bulkActivate.run([...selectedIds])}
          >
            Activate
          </BulkActionButton>
        )}
        {canManage && (
          <BulkActionButton
            icon={ToggleLeft}
            pending={bulkDeactivate.pending}
            onClick={() => bulkDeactivate.run([...selectedIds])}
          >
            Deactivate
          </BulkActionButton>
        )}
        {canDeleteAdmin && (
          <BulkActionButton
            icon={Trash2}
            pending={bulkDelete.pending}
            onClick={() => {
              if (
                window.confirm(
                  `Delete ${selectedIds.size} organization${selectedIds.size === 1 ? '' : 's'}? This will deactivate them (soft delete).`,
                )
              ) {
                bulkDelete.run([...selectedIds]);
              }
            }}
            destructive
          >
            Delete
          </BulkActionButton>
        )}
      </BulkActionBar>
      )}
    </div>
  );
}
