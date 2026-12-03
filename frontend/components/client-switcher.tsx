"use client";

import { Building2, Check, ChevronsUpDown, Inbox } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useClient } from "@/components/client-provider";

/**
 * Header control for narrowing the dashboard (projects, tasks, time, reports)
 * to ONE client. Reads from ClientProvider: the pick is remembered per
 * workspace in localStorage and reflected in the URL as ?client=<id>, and the
 * server enforces tenancy (a foreign id 404s). "All clients" clears the pick.
 * Renders nothing until the client list has loaded — a workspace with no
 * clients (or an empty result) stays out of the way.
 */
export function ClientSwitcher() {
  const { clients, activeClientId, isLoading, setClient } = useClient();

  if (isLoading || clients.length === 0) {
    return null;
  }

  const active = clients.find((c) => c.id === activeClientId) ?? null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="flex max-w-[12rem] items-center gap-2 px-2"
          aria-label="Filter by client"
        >
          {active ? (
            <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <Inbox className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate text-sm font-medium">
            {active ? active.name : "All clients"}
          </span>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel>Clients</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setClient(null)} className="flex items-center justify-between gap-2">
          <span className="truncate text-sm">All clients</span>
          {!activeClientId && <Check className="h-4 w-4 shrink-0 text-primary" />}
        </DropdownMenuItem>
        {clients.map((org) => {
          const isActive = org.id === activeClientId;
          return (
            <DropdownMenuItem
              key={org.id}
              onSelect={() => setClient(org.id)}
              className="flex items-center justify-between gap-2"
            >
              <span className="truncate text-sm">{org.name}</span>
              {isActive && <Check className="h-4 w-4 shrink-0 text-primary" />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
