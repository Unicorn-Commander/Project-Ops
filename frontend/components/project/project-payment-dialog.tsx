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
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const { toast } = useToast();

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    let changes;
    try {
      changes = paymentChanges(project, new FormData(event.currentTarget));
    } catch (error) {
      toast({
        title: error instanceof Error ? error.message : "Invalid amount",
        variant: "destructive",
      });
      return;
    }
    if (!Object.keys(changes).length) {
      setOpen(false);
      return;
    }
    setSaving(true);
    try {
      await api.patch(`/projects/${project.id}/billing`, changes);
      setOpen(false);
      toast({ title: "Payment updated" });
      onSaved();
    } catch {
      toast({ title: "Could not update payment", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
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
            defaultValue={project.paymentStatus ?? ""}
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
            defaultValue={project.amountPaid ?? ""}
          />
          <Label htmlFor="paymentDueDate">Payment due date</Label>
          <Input
            id="paymentDueDate"
            name="paymentDueDate"
            type="date"
            defaultValue={dateOnlyValue(project.paymentDueDate) ?? ""}
          />
          <Label htmlFor="paymentReceivedDate">Payment received date</Label>
          <Input
            id="paymentReceivedDate"
            name="paymentReceivedDate"
            type="date"
            defaultValue={dateOnlyValue(project.paymentReceivedDate) ?? ""}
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
