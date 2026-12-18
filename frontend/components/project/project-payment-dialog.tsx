"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/components/ui/use-toast";
import api from "@/lib/api";
import { dateOnlyValue } from "@/lib/date-only";
import { paymentChanges, type ProjectPayment } from "@/lib/project-payment";

export function ProjectPaymentDialog({
  project,
  onSaved,
}: {
  project: ProjectPayment;
  onSaved: () => void;
}) {
  const [initial, setInitial] = useState<ProjectPayment | null>(null);
  const [saving, setSaving] = useState(false);
  const { toast } = useToast();

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!initial || initial.id !== project.id) return;
    let changes;
    try {
      changes = paymentChanges(project, new FormData(event.currentTarget), initial);
    } catch (error) {
      toast({
        title: error instanceof Error ? error.message : "Invalid amount",
        variant: "destructive",
      });
      return;
    }
    if (!Object.keys(changes).length) {
      setInitial(null);
      return;
    }
    setSaving(true);
    try {
      await api.patch(`/projects/${project.id}/billing`, changes);
      setInitial(null);
      toast({ title: "Payment updated" });
      onSaved();
    } catch {
      toast({ title: "Could not update payment", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={initial?.id === project.id}
      onOpenChange={(open) => setInitial(open ? { ...project } : null)}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="ml-auto">
          Edit payment
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit payment</DialogTitle>
        </DialogHeader>
        <form onSubmit={save} className="grid gap-4">
          <Label htmlFor="paymentStatus">Payment status</Label>
          <select
            id="paymentStatus"
            name="paymentStatus"
            defaultValue={initial?.paymentStatus ?? ""}
            className="rounded-md border bg-background px-3 py-2 text-sm"
          >
            <option value="" disabled>
              Select payment status
            </option>
            <option value="UNPAID">Unpaid</option>
            <option value="PARTIALLY_PAID">Partially paid</option>
            <option value="PAID">Paid</option>
            <option value="OVERDUE">Overdue</option>
            <option value="CANCELLED">Cancelled</option>
          </select>
          <Label htmlFor="amountPaid">Amount paid</Label>
          <Input
            id="amountPaid"
            name="amountPaid"
            type="number"
            step="any"
            defaultValue={initial?.amountPaid ?? ""}
          />
          <Label htmlFor="paymentDueDate">Payment due date</Label>
          <Input
            id="paymentDueDate"
            name="paymentDueDate"
            type="date"
            defaultValue={dateOnlyValue(initial?.paymentDueDate) ?? ""}
          />
          <Label htmlFor="paymentReceivedDate">Payment received date</Label>
          <Input
            id="paymentReceivedDate"
            name="paymentReceivedDate"
            type="date"
            defaultValue={dateOnlyValue(initial?.paymentReceivedDate) ?? ""}
          />
          <DialogFooter>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving..." : "Save payment"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
